import { expect, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatItem, ChatState } from '../shared/agent-chat'
import { tileEventMarker, type ChatAutofixEvent } from '../shared/chat-tile-events'
import type { CommandoSnapshot, TmuxPane } from '../shared/protocol'

// Real cockpit and CSS; daemon traffic is fulfilled locally.
const port = Number(process.env.COMMANDO_E2E_VITE_PORT ?? 5297)
const baseUrl = `http://127.0.0.1:${port}`
let vite: ViteDevServer
test.beforeAll(async () => {
  vite = await createServer({ server: {
    host: '127.0.0.1', port, strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:9', '/ws': { target: 'ws://127.0.0.1:9', ws: true } },
  } })
  await vite.listen()
})
test.afterAll(async () => { await vite?.close() })

test('auto-fix rounds read as Commando’s after a resume, and arrows step between your messages', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await page.setViewportSize({ width: 1300, height: 900 })
  const pane: TmuxPane = {
    id: '%12', targetId: '550e8400-e29b-41d4-a716-446655440012',
    index: 0, windowId: '@2', sessionId: '$3', title: 'chat-fixture', command: 'node', path: '/tmp/chat-autofix-fixture',
    active: true, dead: false, width: 80, height: 24, cursorX: 0, cursorY: 0,
    alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
    cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 23,
    wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
    keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
  }
  const snapshot: CommandoSnapshot = {
    revision: 1, capturedAt: Date.now(), ports: [], panes: [pane],
    sessions: [{ id: '$3', name: 'chat-fixture', attached: true, activeWindowId: '@2', windowIds: ['@2'] }],
    windows: [{ id: '@2', index: 0, sessionId: '$3', name: 'chat-fixture', active: true, layout: 'dbde,80x24,0,0,12', paneIds: ['%12'] }],
  }
  const at = Date.now() - 3_600_000
  const sessionId = '6048d0e1-5543-4a40-b166-f78eaa39e1f7'
  const prompt = (number: number, round: number) => [
    `Auto-fix CI & address comments for Save-All/Save-All#${number}: https://github.com/Save-All/Save-All/pull/${number}`,
    'New review/issue comments (quoted GitHub feedback):',
    '- cursor[bot]: ### Warm failure latch survives account switch',
    `Fix the failing CI and address the new comments, then push the changes. This is fix round ${round}/5.`,
  ].join('\n')
  // Recorded while the chat ran in %26, before a restart resumed it into %12.
  const event: ChatAutofixEvent = {
    id: 'te-a5cc3875-f2e', kind: 'autofix', paneId: '%26', sessionId, at: at + 5_000, repo: 'Save-All/Save-All', number: 33130,
    url: 'https://github.com/Save-All/Save-All/pull/33130', round: 2, maxRounds: 5, failingChecks: [],
    comments: [{ author: 'cursor[bot]', body: '### Warm failure latch survives account switch\n\n**Medium Severity**', url: 'https://github.com/c/1' }],
  }
  const filler = Array.from({ length: 14 }, (_, index) => `Paragraph ${index + 1} of the reply, long enough to need scrolling.`).join('\n\n')
  const base = { status: 'completed' as const }
  const items: ChatItem[] = [
    { ...base, id: 'u1', kind: 'user_message', text: 'First thing I typed', turnId: 't1', createdAt: at, updatedAt: at },
    { ...base, id: 'a1', kind: 'assistant_message', text: filler, turnId: 't1', createdAt: at + 1_000, updatedAt: at + 1_000 },
    { ...base, id: 'u2', kind: 'user_message', text: `${prompt(33130, 2)}\n${tileEventMarker([event.id])}`, turnId: 't2', createdAt: at + 6_000, updatedAt: at + 6_000 },
    { ...base, id: 'a2', kind: 'assistant_message', text: filler, turnId: 't2', createdAt: at + 7_000, updatedAt: at + 7_000 },
    { ...base, id: 'u3', kind: 'user_message', text: 'Second thing I typed', turnId: 't3', createdAt: at + 8_000, updatedAt: at + 8_000 },
    { ...base, id: 'a3', kind: 'assistant_message', text: filler, turnId: 't3', createdAt: at + 9_000, updatedAt: at + 9_000 },
    // Its card is no longer on record.
    { ...base, id: 'u4', kind: 'user_message', text: `${prompt(33131, 3)}\n${tileEventMarker(['te-gone'])}`, turnId: 't4', createdAt: at + 10_000, updatedAt: at + 10_000 },
    { ...base, id: 'a4', kind: 'assistant_message', text: filler, turnId: 't4', createdAt: at + 11_000, updatedAt: at + 11_000 },
    { ...base, id: 'u5', kind: 'user_message', text: 'Third thing I typed', turnId: 't5', createdAt: at + 12_000, updatedAt: at + 12_000 },
    { ...base, id: 'a5', kind: 'assistant_message', text: filler, turnId: 't5', createdAt: at + 13_000, updatedAt: at + 13_000 },
  ]
  const chat: ChatState = {
    paneId: pane.id, targetId: pane.targetId, items, hostConnected: true,
    session: { paneId: pane.id, provider: 'claude', cwd: pane.path, status: 'idle', hostPid: 1, hostVersion: 1, sessionId },
  }
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'chat_snapshot', chats: [chat] }))
    socket.send(JSON.stringify({ type: 'chat_tile_events', paneId: '%26', events: [event] }))
    socket.onMessage(() => {})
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
  await page.goto(`${baseUrl}/#token=chat-autofix-fixture`)
  const timeline = page.getByTestId('chat-timeline')
  await expect(timeline.getByTestId('autofix-card')).toHaveCount(1)
  await expect(timeline.getByTestId('commando-prompt-card')).toHaveCount(1)
  await expect(timeline.getByText(/Auto-fix CI & address comments/)).toHaveCount(0)
  await expect(timeline.locator('[data-user-message]')).toHaveCount(3)

  // Pinned to the end: only the way up.
  const up = page.getByRole('button', { name: 'Previous message you sent' })
  const down = page.getByRole('button', { name: 'Next message you sent' })
  await expect(up).toBeVisible()
  await expect(down).toBeHidden()
  await page.screenshot({ path: testInfo.outputPath('end.png') })

  const topOf = (id: string) => timeline.evaluate((element, id) => {
    const node = element.querySelector(`[data-chat-item-id="${id}"]`)!
    return node.getBoundingClientRect().top - element.getBoundingClientRect().top
  }, id)
  const settlesAt = (id: string) => expect.poll(async () => Math.round(await topOf(id)), { timeout: 5_000 })
  // The latest message is already on screen, so up goes to the one above the view,
  // then past the auto-fix rounds (not typed by the user) to the first.
  await up.click()
  await settlesAt('u3').toBe(12)
  await up.click()
  await settlesAt('u1').toBe(12)
  await expect(up).toBeHidden()
  await down.click()
  await settlesAt('u3').toBe(12)
  await timeline.getByTestId('autofix-card-toggle').click()
  await page.screenshot({ path: testInfo.outputPath('middle.png') })
  expect(errors).toEqual([])
})
