import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatItem, ChatState } from '../shared/agent-chat'
import type { CommandoSnapshot, SessionAsk, SessionBrief, TmuxPane } from '../shared/protocol'
import { chatBlockAsks } from '../server/chat-block-asks'
import { withBlockAsks } from '../server/session-brief-sims'

// Real cockpit and CSS; daemon traffic is fulfilled locally, with the daemon's own block-ask derivation.
const port = Number(process.env.COMMANDO_E2E_VITE_PORT ?? 5294)
const baseUrl = `http://127.0.0.1:${port}`
const shots = resolve(process.env.COMMANDO_E2E_SHOTS ?? '.redline/one-question')
let vite: ViteDevServer
test.beforeAll(async () => {
  mkdirSync(shots, { recursive: true })
  vite = await createServer({ server: {
    host: '127.0.0.1', port, strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:9', '/ws': { target: 'ws://127.0.0.1:9', ws: true } },
  } })
  await vite.listen()
})
test.afterAll(async () => { await vite?.close() })

test('lists a reply\'s choice blocks with the agent\'s asks, answers them all in one message, and settles the blocks', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  const pane: TmuxPane = {
    id: '%14', targetId: '550e8400-e29b-41d4-a716-446655440016',
    index: 0, windowId: '@2', sessionId: '$3', title: 'block-asks', command: 'node', path: '/tmp/block-asks-fixture',
    active: true, dead: false, width: 80, height: 24, cursorX: 0, cursorY: 0,
    alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
    cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 23,
    wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
    keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
  }
  const snapshot: CommandoSnapshot = {
    revision: 1, capturedAt: Date.now(), ports: [], panes: [pane],
    sessions: [{ id: '$3', name: 'block-asks', attached: true, activeWindowId: '@2', windowIds: ['@2'] }],
    windows: [{ id: '@2', index: 0, sessionId: '$3', name: 'block-asks', active: true, layout: 'dbde,80x24,0,0,14', paneIds: ['%14'] }],
  }
  const now = Date.now()
  const at = (minutesAgo: number) => now - minutesAgo * 60_000
  const fence = (json: unknown) => `\`\`\`commando-ui\n${JSON.stringify(json)}\n\`\`\``
  const reply = [
    'The archive plan is ready; two calls before I build it.',
    fence({ component: 'choice', id: 'archive-storage', prompt: 'Archive storage', options: ['SQLite in ~/.commando (recommended)', 'JSONL per session'] }),
    fence({ component: 'choice', id: 'archive-targets', prompt: 'Archive which chats', options: ['Main chats', 'Asides', 'Subagent transcripts'], multiple: true }),
  ].join('\n\n')
  let items: ChatItem[] = [
    { id: 'u1', kind: 'user_message', turnId: 't1', status: 'completed', text: 'Plan chat archiving', createdAt: at(20), updatedAt: at(20) },
    { id: 'a1', kind: 'assistant_message', turnId: 't1', status: 'completed', text: reply, createdAt: at(14), updatedAt: at(14) },
  ]
  const chat: ChatState = {
    paneId: pane.id, targetId: pane.targetId, hostConnected: true,
    session: { paneId: pane.id, provider: 'claude', cwd: pane.path, status: 'idle', hostPid: 1, hostVersion: 1 },
    items,
  }
  let agentAsks: SessionAsk[] = [
    { key: 'retention', question: 'Keep archives for how long?', context: 'Older archives are pruned on daemon start.', options: ['30 days', '90 days', 'Forever'], recommend: 1, askedAt: at(15) },
  ]
  const brief: SessionBrief = {
    paneId: pane.id, targetId: pane.targetId, sessionId: '$3', sessionName: 'block-asks', state: 'done',
    headline: 'Archive plan', headlineSource: 'agent', updates: [], updatedAt: now,
  }
  const clientBrief = (): SessionBrief => withBlockAsks({ ...brief, ...(agentAsks.length ? { asks: agentAsks } : {}) }, chatBlockAsks(items))
  const sent: Array<Record<string, unknown>> = []
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'chat_snapshot', chats: [chat] }))
    socket.send(JSON.stringify({ type: 'session_brief_snapshot', briefs: [clientBrief()] }))
    socket.onMessage((data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>
      if (message.type !== 'chat_send') return
      sent.push(message)
      // The host echoes the message; the daemon closes the agent asks the send named and works the block asks out again.
      const echoed: ChatItem = { id: `u${sent.length + 1}`, kind: 'user_message', turnId: `t${sent.length + 1}`, status: 'completed', text: String(message.text), createdAt: Date.now(), updatedAt: Date.now() }
      items = [...items, echoed]
      const answered = new Set([message.answersAsk].flat())
      agentAsks = agentAsks.filter((ask) => !answered.has(ask.key))
      socket.send(JSON.stringify({ type: 'chat_items', paneId: pane.id, items: [echoed] }))
      socket.send(JSON.stringify({ type: 'session_brief', brief: clientBrief() }))
    })
  })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    let json: unknown
    if (path === '/api/auth/bootstrap') json = { enabled: false, needsOwner: false, ownerEmail: null }
    else if (path === '/api/snapshot') json = snapshot
    else if (path === '/api/session-management/preferences') json = { preferences: { version: 1, groups: [], ungroupedSessionIds: ['$3'] } }
    else if (path === '/api/session-management/archives') json = { archives: [] }
    else if (path === '/api/git/summary') json = { isRepo: false }
    else { await route.abort(); return }
    await route.fulfill({ json })
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${baseUrl}/#token=block-asks-fixture`)

  const tray = page.getByTestId('ask-tray')
  const head = tray.getByRole('button', { name: /^Waiting on you/ })
  const timeline = page.getByTestId('chat-timeline')
  // The agent's ask and both blocks wait together, and the sidebar counts all three.
  await expect(head).toHaveAttribute('aria-expanded', 'true')
  await expect(head).toContainText('3')
  await expect(tray.getByRole('heading')).toHaveText(['Keep archives for how long?', 'Archive storage', 'Archive which chats'])
  const indicator = page.locator('.managed-session .session-indicator.asks')
  await expect(indicator).toBeVisible()
  await expect(indicator).toHaveAttribute('title', /3 questions waiting on you/)
  // Each block points at the tray rather than repeat itself.
  await expect(timeline.getByTestId('commando-ui-also-waiting')).toHaveCount(2)
  await page.mouse.move(0, 0)
  await page.screenshot({ path: `${shots}/1-tray-and-blocks.png` })

  // Single-select replaces its pick; multi-select toggles several.
  await tray.getByRole('button', { name: '90 days (recommended)' }).click()
  await tray.getByRole('button', { name: 'JSONL per session' }).click()
  await tray.getByRole('button', { name: 'SQLite in ~/.commando (recommended)' }).click()
  await tray.getByRole('button', { name: 'Subagent transcripts' }).click()
  await tray.getByRole('button', { name: 'Main chats' }).click()
  await tray.getByRole('button', { name: 'Asides' }).click()
  await tray.getByRole('button', { name: 'Asides' }).click()
  await expect(tray.getByRole('button', { name: 'JSONL per session' })).toHaveAttribute('aria-pressed', 'false')
  await expect(tray.getByRole('button', { name: 'Main chats' })).toHaveAttribute('aria-pressed', 'true')
  await expect(tray.getByRole('button', { name: 'Subagent transcripts' })).toHaveAttribute('aria-pressed', 'true')
  await expect(tray.getByText('3 of 3 answered')).toBeVisible()
  expect(sent).toHaveLength(0)
  await page.mouse.move(0, 0)
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${shots}/2-picked.png` })

  await tray.getByRole('button', { name: 'Send 3 answers' }).click()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({
    paneId: pane.id,
    text: 'Re: Keep archives for how long? → 90 days\nArchive storage: SQLite in ~/.commando (recommended)\nArchive which chats: Main chats, Subagent transcripts',
    answersAsk: ['retention', 'ui:archive-storage', 'ui:archive-targets'],
  })
  // Everything closed: the tray and sidebar mark go, and the blocks read as answered.
  await expect(tray).toHaveCount(0)
  await expect(indicator).toHaveCount(0)
  await expect(timeline.getByTestId('commando-ui-settled')).toHaveText(['Sent · SQLite in ~/.commando (recommended)', 'Sent · Main chats, Subagent transcripts'])
  await expect(timeline.getByTestId('commando-ui-also-waiting')).toHaveCount(0)
  await page.screenshot({ path: `${shots}/3-all-answered.png` })
  expect(errors).toEqual([])
})

test('closes a block answered inline in the tray and the sidebar too', async ({ page }) => {
  const pane: TmuxPane = {
    id: '%15', targetId: '550e8400-e29b-41d4-a716-446655440017',
    index: 0, windowId: '@3', sessionId: '$4', title: 'block-inline', command: 'node', path: '/tmp/block-inline-fixture',
    active: true, dead: false, width: 80, height: 24, cursorX: 0, cursorY: 0,
    alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
    cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 23,
    wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
    keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
  }
  const snapshot: CommandoSnapshot = {
    revision: 1, capturedAt: Date.now(), ports: [], panes: [pane],
    sessions: [{ id: '$4', name: 'block-inline', attached: true, activeWindowId: '@3', windowIds: ['@3'] }],
    windows: [{ id: '@3', index: 0, sessionId: '$4', name: 'block-inline', active: true, layout: 'dbde,80x24,0,0,15', paneIds: ['%15'] }],
  }
  let items: ChatItem[] = [
    { id: 'u1', kind: 'user_message', turnId: 't1', status: 'completed', text: 'Ready to migrate?', createdAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000 },
    { id: 'a1', kind: 'assistant_message', turnId: 't1', status: 'completed', createdAt: Date.now() - 30_000, updatedAt: Date.now() - 30_000,
      text: 'The migration is staged.\n\n```commando-ui\n{"component":"approve","prompt":"Ship the migration","approveLabel":"Ship it","rejectLabel":"Hold"}\n```' },
  ]
  const chat: ChatState = {
    paneId: pane.id, targetId: pane.targetId, hostConnected: true,
    session: { paneId: pane.id, provider: 'claude', cwd: pane.path, status: 'idle', hostPid: 1, hostVersion: 1 }, items,
  }
  // No stored brief: the daemon makes one for the block's ask.
  const clientBrief = (): SessionBrief => withBlockAsks({
    paneId: pane.id, targetId: pane.targetId, sessionId: '$4', sessionName: 'block-inline', state: 'unknown', headline: 'Pane worklog', headlineSource: 'hook', updates: [], updatedAt: 0,
  }, chatBlockAsks(items))
  const sent: Array<Record<string, unknown>> = []
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'chat_snapshot', chats: [chat] }))
    socket.send(JSON.stringify({ type: 'session_brief_snapshot', briefs: [clientBrief()] }))
    socket.onMessage((data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>
      if (message.type !== 'chat_send') return
      sent.push(message)
      const echoed: ChatItem = { id: 'u2', kind: 'user_message', turnId: 't2', status: 'completed', text: String(message.text), createdAt: Date.now(), updatedAt: Date.now() }
      items = [...items, echoed]
      socket.send(JSON.stringify({ type: 'chat_items', paneId: pane.id, items: [echoed] }))
      socket.send(JSON.stringify({ type: 'session_brief', brief: clientBrief() }))
    })
  })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    let json: unknown
    if (path === '/api/auth/bootstrap') json = { enabled: false, needsOwner: false, ownerEmail: null }
    else if (path === '/api/snapshot') json = snapshot
    else if (path === '/api/session-management/preferences') json = { preferences: { version: 1, groups: [], ungroupedSessionIds: ['$4'] } }
    else if (path === '/api/session-management/archives') json = { archives: [] }
    else if (path === '/api/git/summary') json = { isRepo: false }
    else { await route.abort(); return }
    await route.fulfill({ json })
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${baseUrl}/#token=block-inline-fixture`)

  const tray = page.getByTestId('ask-tray')
  const timeline = page.getByTestId('chat-timeline')
  await expect(tray.getByRole('group', { name: 'Ship the migration' })).toContainText('Ship itHold')
  await expect(page.locator('.managed-session .session-indicator.asks')).toBeVisible()
  await timeline.getByRole('button', { name: 'Ship it' }).click()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({ text: 'Approved: Ship the migration' })
  await expect(tray).toHaveCount(0)
  await expect(page.locator('.managed-session .session-indicator.asks')).toHaveCount(0)
  await expect(timeline.getByTestId('commando-ui-settled')).toHaveText('Sent · Ship it')
  await page.screenshot({ path: `${shots}/4-answered-inline.png` })
})
