import { expect, test, type Page } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatItem, ChatState } from '../shared/agent-chat'
import type { AgentStatus, CommandoSnapshot, TmuxPane } from '../shared/protocol'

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

const now = Date.now()
const at = (minutesAgo: number) => now - minutesAgo * 60_000
const MAIN = '550e8400-e29b-41d4-a716-446655440095'
const agents = [
  { n: 95, name: 'checkout-performance', title: 'Checkout performance' },
  { n: 111, name: 'granular-subscriptions', title: 'Granular subscriptions' },
  { n: 112, name: 'component-reuse', title: 'Component reuse' },
  { n: 113, name: 'engine-timers', title: 'Engine timers' },
  { n: 114, name: 'animations-off', title: 'Animations off' },
]
const pane = ({ n, title }: typeof agents[number]): TmuxPane => ({
  id: `%${n}`, targetId: n === 95 ? MAIN : `550e8400-e29b-41d4-a716-446655440${n}`, ...(n === 95 ? {} : { openedBy: MAIN, chatTitle: title }),
  index: 0, windowId: `@${n}`, sessionId: `$${n}`, title, command: 'node', path: `/tmp/opened-chats/${n}`,
  active: true, dead: false, width: 80, height: 24, cursorX: 0, cursorY: 0,
  alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
  cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 23,
  wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
  keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
})
const snapshot: CommandoSnapshot = {
  revision: 1, capturedAt: now, ports: [], panes: agents.map(pane),
  sessions: agents.map(({ n, name }) => ({ id: `$${n}`, name, attached: n === 95, activeWindowId: `@${n}`, windowIds: [`@${n}`] })),
  windows: agents.map(({ n, name }) => ({ id: `@${n}`, index: 0, sessionId: `$${n}`, name, active: true, layout: `dbde,80x24,0,0,${n}`, paneIds: [`%${n}`] })),
}
const say = (id: string, text: string, minutes: number): ChatItem => ({ id, turnId: 't1', kind: 'assistant_message', status: 'completed', text, createdAt: at(minutes), updatedAt: at(minutes) })
const ask = (id: string, text: string, minutes: number): ChatItem => ({ id, turnId: 't1', kind: 'user_message', status: 'completed', text, createdAt: at(minutes), updatedAt: at(minutes) })
const run = (id: string, command: string, minutes: number): ChatItem => ({ id, turnId: 't1', kind: 'command', toolUseId: id, command, output: '', status: 'completed', createdAt: at(minutes), updatedAt: at(minutes) } as unknown as ChatItem)
const chat = (n: number, status: ChatState['session']['status'], items: ChatItem[]): ChatState => ({
  paneId: `%${n}`, targetId: pane(agents.find((agent) => agent.n === n)!).targetId, hostConnected: true, items,
  session: { paneId: `%${n}`, sessionId: `thread-${n}`, provider: 'codex', cwd: `/tmp/opened-chats/${n}`, status, hostPid: 1, hostVersion: 99, model: 'gpt-6.3-astra', permissionMode: 'bypassPermissions' },
})
const status = (n: number, kind: AgentStatus['status'], minutes: number): AgentStatus => ({
  paneId: `%${n}`, provider: 'codex', status: kind, summary: '', source: 'hook', confidence: 'high', reason: '', updatedAt: at(minutes), ...(kind === 'done' ? { settledAt: at(minutes) } : {}),
})

async function mount(page: Page): Promise<Array<Record<string, unknown>>> {
  const sent: Array<Record<string, unknown>> = []
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'chat_snapshot', chats: [
      chat(95, 'idle', [ask('u', 'Try each idea as its own experiment', 14), say('a', "**Four investigations running**\n\nI've confirmed all four independent agents are working.\n\n| Investigation | Objective |\n|---|---|\n| **Engine timers** | Reduce repeated processing when feedback expires. |\n| **Component reuse** | Preserve mounted components between screens. |\n| **Granular subscriptions** | Keep unchanged parts of the tree frozen. |\n| **Animations off** | Measure how much animation work costs. |\n\nEach has a separate worktree and instructions to benchmark against comparable controls.", 2),
        { id: 'sub', turnId: 't1', kind: 'subagent', toolUseId: 'sub', description: 'review412', subagentType: 'gpt-6.3-astra high', state: 'completed', status: 'completed', background: true, agentId: 'thread-sub', createdAt: at(6), updatedAt: at(3) } as ChatItem]),
      chat(111, 'running', [ask('u', 'Introduce granular subscriptions and benchmark them', 11), run('c1', 'rg -n observer src', 10), run('c2', 'npm test', 9)]),
      chat(112, 'waiting', [ask('u', 'Preserve mounted components', 11), run('c1', 'git diff --stat', 10)]),
      chat(113, 'running', [ask('u', 'Reduce repeated processing when feedback expires', 12), run('c1', 'rg -n setTimeout src', 11), say('a', 'The timer callback runs **212 ms late** at the median. I have three repeated passes to remove; the first one batches the expiry updates.', 8), run('c2', 'npm test -- timers', 7), run('c3', 'node bench/timers.mjs', 4)]),
      chat(114, 'idle', [ask('u', 'Measure with animations off', 12), say('a', 'Animations cost about 40 ms per transition.', 5)]),
    ] }))
    socket.send(JSON.stringify({ type: 'agent_status_snapshot', statuses: [status(95, 'done', 2), status(111, 'working', 11), { ...status(112, 'needs_input', 1), summary: 'Allow Bash: npm run bench?' }, status(113, 'working', 12), status(114, 'done', 5)] }))
    socket.onMessage((data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>
      if (message.type === 'chat_send' || message.type === 'mark_panes_seen') sent.push(message)
    })
  })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    let json: unknown
    if (path === '/api/auth/bootstrap') json = { enabled: false, needsOwner: false, ownerEmail: null }
    else if (path === '/api/snapshot') json = snapshot
    else if (path === '/api/session-management/preferences') json = { preferences: { version: 1, groups: [], ungroupedSessionIds: agents.map(({ n }) => `$${n}`) } }
    else if (path === '/api/session-management/archives') json = { archives: [] }
    else if (path === '/api/git/summary') json = { isRepo: false }
    else { await route.abort(); return }
    await route.fulfill({ json })
  })
  await page.goto(`${baseUrl}/#token=opened-chats-fixture`)
  return sent
}

test('lists the chats a chat opened, and shows one in its place with its own composer', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await page.setViewportSize({ width: 1180, height: 860 })
  const sent = await mount(page)
  const list = page.getByTestId('agent-switcher')
  await expect(list).toContainText('viewing Main · 2 running · 1 needs you')
  // Every row fits without scrolling.
  expect(await list.getByRole('listbox').evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(0)
  await page.screenshot({ path: testInfo.outputPath('opened-chats-list.png') })

  const before = await list.boundingBox()
  await list.getByRole('option', { name: /Engine timers/ }).click()
  await expect(page.getByTestId('opened-chat-header')).toContainText('engine-timers · running')
  await expect(page.getByText('212 ms late')).toBeVisible()
  await expect(page.getByText('Four investigations running')).toHaveCount(0)
  // The list stays directly above a composer at the bottom of the pane.
  const box = (await list.boundingBox())!
  expect(Math.abs(box.y - before!.y)).toBeLessThan(80)
  const composer = page.getByRole('textbox', { name: 'Message Codex' })
  await expect(composer).toBeFocused()
  expect((await composer.boundingBox())!.y).toBeGreaterThan(box.y)
  expect((await composer.boundingBox())!.y).toBeLessThan(860)
  await page.screenshot({ path: testInfo.outputPath('opened-chat-in-place.png') })

  await composer.fill('Try the mid-range phone too')
  await composer.press('Enter')
  await expect.poll(() => sent.find((message) => message.type === 'chat_send')).toMatchObject({ paneId: '%113', text: 'Try the mid-range phone too' })

  await list.getByRole('option', { name: /Animations off/ }).click()
  await expect(page.getByText('Animations cost about 40 ms')).toBeVisible()
  await expect.poll(() => sent.some((message) => message.type === 'mark_panes_seen' && (message.paneIds as string[]).includes('%114'))).toBe(true)
  await composer.press('Escape')
  await expect(page.getByText('Four investigations running')).toBeVisible()
  await expect(composer).toBeFocused()
  expect(errors).toEqual([])
})
