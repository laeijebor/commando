import { expect, test, type Locator } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatItem, ChatState } from '../shared/agent-chat'
import type { CommandoSnapshot, TmuxPane } from '../shared/protocol'
import type { TurnRecord } from '../shared/turn-recap'

// Real cockpit and CSS; daemon traffic is fulfilled locally.
const port = Number(process.env.COMMANDO_E2E_VITE_PORT ?? 5296)
const baseUrl = `http://127.0.0.1:${port}`
const shots = process.env.COMMANDO_E2E_SHOTS
let vite: ViteDevServer
test.beforeAll(async () => {
  vite = await createServer({ server: {
    host: '127.0.0.1', port, strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:9', '/ws': { target: 'ws://127.0.0.1:9', ws: true } },
  } })
  await vite.listen()
})
test.afterAll(async () => { await vite?.close() })

/** Whether `first` comes before `second` in the document. */
const precedes = async (first: Locator, second: Locator) => first.evaluate((node, other) => Boolean(node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING), await second.elementHandle())

test('a card follows each finished turn with a record, expands to its files and opens what its chips name', async ({ page }, testInfo) => {
  test.setTimeout(240_000)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await page.setViewportSize({ width: 1300, height: 1000 })
  const shot = (name: string) => page.screenshot({ path: shots ? `${shots}/${name}.png` : testInfo.outputPath(`${name}.png`) })
  const pane: TmuxPane = {
    id: '%31', targetId: '550e8400-e29b-41d4-a716-446655440031',
    index: 0, windowId: '@6', sessionId: '$7', title: 'turn-card-fixture', command: 'node', path: '/tmp/turn-card-fixture',
    active: true, dead: false, width: 120, height: 40, cursorX: 0, cursorY: 0,
    alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
    cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 39,
    wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
    keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
  }
  const snapshot: CommandoSnapshot = {
    revision: 1, capturedAt: Date.now(), ports: [], panes: [pane],
    sessions: [{ id: '$7', name: 'turn-card-fixture', attached: true, activeWindowId: '@6', windowIds: ['@6'] }],
    windows: [{ id: '@6', index: 0, sessionId: '$7', name: 'turn-card-fixture', active: true, layout: 'dbde,120x40,0,0,31', paneIds: ['%31'] }],
  }
  const now = Date.now()
  const at = (minutesAgo: number) => now - minutesAgo * 60_000
  const item = (id: string, turnId: string, minutesAgo: number, fields: Record<string, unknown>): ChatItem =>
    ({ id, turnId, status: 'completed', createdAt: at(minutesAgo), updatedAt: at(minutesAgo), ...fields } as ChatItem)
  const conversation = { provider: 'claude' as const, id: 'conv-current' }
  const chat: ChatState = {
    paneId: pane.id, targetId: pane.targetId, hostConnected: true,
    session: { paneId: pane.id, provider: 'claude', cwd: pane.path, status: 'running', hostPid: 1, hostVersion: 1, sessionId: conversation.id },
    items: [
      item('u1', 't1', 120, { kind: 'user_message', text: 'These resource card notes get cut off; can they wrap?' }),
      item('c1', 't1', 110, { kind: 'file_change', toolUseId: 'tool-1', toolName: 'Edit', path: `${pane.path}/src/chat/ResourceChip.tsx`, additions: 40, deletions: 3 }),
      item('a1', 't1', 95, { kind: 'assistant_message', text: 'Card notes now wrap in full, and I opened #253 with the change.' }),
      item('u2', 't2', 80, { kind: 'user_message', text: 'Great, can we get these all merged please?' }),
      item('c2', 't2', 70, { kind: 'command', toolUseId: 'tool-2', command: 'gh pr merge 247 --squash' }),
      item('a2', 't2', 38, { kind: 'assistant_message', text: 'All three PRs are merged and next is promoted to main.' }),
      item('u3', 't3', 30, { kind: 'user_message', text: 'What else would be useful?' }),
      item('a3', 't3', 25, { kind: 'assistant_message', text: 'A turn recap in the chat and Details would help most.' }),
      item('u4', 't4', 5, { kind: 'user_message', text: 'Build the turn card' }),
      item('a4', 't4', 1, { kind: 'assistant_message', status: 'running', text: 'Reading the timeline…' }),
    ],
  }
  const base = { targetId: pane.targetId, paneId: pane.id, outcomeSource: 'model' as const, kind: 'done' as const, agentSession: conversation }
  const records: TurnRecord[] = [
    { ...base, turnKey: String(at(94)), outcome: 'Card notes now wrap in full; opened #253', startedAt: at(120), endedAt: at(94), tools: 6,
      prompt: 'These resource card notes get cut off; can they wrap?',
      files: { count: 3, additions: 61, deletions: 8, paths: [
        { path: `${pane.path}/src/chat/ResourceChip.tsx`, additions: 40, deletions: 3 },
        { path: `${pane.path}/src/chat/chat.css`, additions: 12, deletions: 5 },
        { path: `${pane.path}/e2e/chat-resource-cards.pw.ts`, additions: 9, deletions: 0 },
      ] },
      prs: [{ repo: 'acme/commando', number: 253, relation: 'created' }],
      checks: [{ label: 'tests', status: 'passed' }, { label: 'e2e', status: 'failed' }] },
    // Records name their chat turn; the one above predates that and goes by time.
    { ...base, turnId: 't2', turnKey: String(at(37)), outcome: 'Merged all three generative-UI PRs and promoted next to main', startedAt: at(80), endedAt: at(37), tools: 9,
      prs: [247, 248, 253].map((number) => ({ repo: 'acme/commando', number, relation: 'pushed' as const })),
      checks: [{ label: 'typecheck', status: 'passed' }, { label: 'tests', status: 'passed' }] },
    // Named for a turn no longer loaded: no card, rather than a guess by time.
    { ...base, turnId: 't0', turnKey: String(at(26.5)), outcome: 'From a turn that scrolled out', endedAt: at(26.5) },
    // Another conversation's turn never shows in this chat.
    { ...base, agentSession: { provider: 'claude', id: 'conv-earlier' }, turnKey: String(at(26)), outcome: 'From an earlier conversation', endedAt: at(26) },
  ]
  // The PRs this pane opened or touched, as the daemon lists them; their Quick Look tabs open from the chips.
  const isoNow = new Date(now).toISOString()
  const pr = (number: number, state: string) => ({ repo: 'acme/commando', number, title: `Generative UI #${number}`, url: `https://github.com/acme/commando/pull/${number}`,
    state, isDraft: false, createdAt: isoNow, updatedAt: isoNow, additions: 10, deletions: 2, checks: null, conflicting: false,
    unresolvedThreads: 0, threadsTruncated: false, reviewDecision: null })
  const paneList = { targetId: pane.targetId, totalCount: 1, truncated: false, fetchedAt: now, pullRequests: [pr(253, 'open')],
    impacted: [247, 248].map((number) => ({ ...pr(number, 'merged'), relation: 'pushed', impactedAt: at(40) })) }
  const resourceRequests: Array<{ path: string; body: unknown }> = []
  let socketSend: ((message: unknown) => void) | undefined
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socketSend = (message) => socket.send(JSON.stringify(message))
    socketSend({ type: 'snapshot', snapshot })
    socketSend({ type: 'chat_snapshot', chats: [chat] })
    socketSend({ type: 'turn_record_snapshot', records })
  })
  await page.route('**/api/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    let json: unknown
    if (path === '/api/auth/bootstrap') json = { enabled: false, needsOwner: false, ownerEmail: null }
    else if (path === '/api/snapshot') json = snapshot
    else if (path === '/api/session-management/preferences') json = { preferences: { version: 1, groups: [], ungroupedSessionIds: ['$7'] } }
    else if (path === '/api/session-management/archives') json = { archives: [] }
    else if (path === '/api/git/summary') json = { isRepo: false }
    else if (path === '/api/prs/pane') json = { list: paneList }
    else if (path === '/api/prs/details') json = { details: { body: 'Wraps resource card notes.', conversation: [], checks: [] } }
    else if (path.startsWith('/api/pane-management/panes/') && path.endsWith('/resource')) {
      resourceRequests.push({ path, body: request.postDataJSON() })
      json = { ok: true, performed: 'editor' }
    } else { await route.abort(); return }
    await route.fulfill({ json })
  })
  await page.goto(`${baseUrl}/#token=turn-card-fixture`)

  const timeline = page.getByTestId('chat-timeline')
  const cards = timeline.getByRole('region', { name: /^Turn recap:/ })
  const reply = (text: string) => timeline.getByText(text, { exact: true })
  const prompt = (text: string) => timeline.getByText(text, { exact: true })
  await expect(cards).toHaveCount(2)
  const first = cards.nth(0), second = cards.nth(1)
  await expect(first).toHaveAttribute('aria-label', 'Turn recap: Card notes now wrap in full; opened #253')
  await expect(second).toHaveAttribute('aria-label', 'Turn recap: Merged all three generative-UI PRs and promoted next to main')
  // Each card sits after its turn's last reply and before the next prompt.
  expect(await precedes(reply('Card notes now wrap in full, and I opened #253 with the change.'), first)).toBe(true)
  expect(await precedes(first, prompt('Great, can we get these all merged please?'))).toBe(true)
  expect(await precedes(reply('All three PRs are merged and next is promoted to main.'), second)).toBe(true)
  expect(await precedes(second, prompt('What else would be useful?'))).toBe(true)
  // t3's record hasn't arrived, the running turn t4 has none, and another conversation's never shows.
  await expect(timeline.getByText('From a turn that scrolled out')).toHaveCount(0)
  await expect(timeline.getByText('From an earlier conversation')).toHaveCount(0)
  await expect(first).toContainText('26m · 6 tools')
  await expect(first.getByText(/3 files/)).toHaveText('3 files +61 −8')
  await expect(second.getByRole('button', { name: '3 PRs pushed' })).toBeVisible()
  await first.scrollIntoViewIfNeeded()
  await shot('1-collapsed')

  // Clicking the card lists its files.
  await first.click({ position: { x: 300, y: 12 } })
  const files = first.getByRole('list', { name: 'Files changed' })
  await expect(files.getByRole('listitem')).toHaveText(['src/chat/ResourceChip.tsx+40−3', 'src/chat/chat.css+12−5', 'e2e/chat-resource-cards.pw.ts+9−0'])
  await shot('2-expanded-files')

  // A file opens through the pane's resource action.
  await files.getByRole('button', { name: 'src/chat/chat.css' }).click()
  await expect.poll(() => resourceRequests.length).toBe(1)
  expect(resourceRequests[0]).toEqual({ path: `/api/pane-management/panes/${encodeURIComponent(pane.id)}/resource`, body: { path: `${pane.path}/src/chat/chat.css`, action: 'editor' } })

  // The PR chip opens the PR in the pane's side panel.
  await first.getByRole('button', { name: '#253 opened' }).click()
  await expect(page.getByRole('tab', { name: '#253 open' })).toHaveAttribute('aria-selected', 'true')
  await shot('3-pr-opened')

  // The grouped PR chip expands the card to list each PR.
  await second.getByRole('button', { name: '3 PRs pushed' }).click()
  await expect(second.getByRole('button', { name: /#248 pushed/ })).toBeVisible()

  // A record arriving for t3 adds its card after t3's reply, and still none on the running turn.
  socketSend?.({ type: 'turn_record', record: { ...base, turnId: 't3', turnKey: String(at(24)), outcome: 'Suggested a turn recap for chat and Details', startedAt: at(30), endedAt: at(24), tools: 2,
    asks: [{ key: 'pick', question: 'Which should I build first?' }] } satisfies TurnRecord })
  await expect(cards).toHaveCount(3)
  const third = cards.nth(2)
  expect(await precedes(reply('A turn recap in the chat and Details would help most.'), third)).toBe(true)
  expect(await precedes(third, prompt('Build the turn card'))).toBe(true)
  expect(await precedes(third, reply('Reading the timeline…'))).toBe(true)
  await third.scrollIntoViewIfNeeded()
  await shot('4-record-arrived')
  expect(errors).toEqual([])
})
