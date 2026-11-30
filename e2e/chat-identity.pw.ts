import { expect, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatSessionInfo, ChatState } from '../shared/agent-chat'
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

const FIXTURES: Array<{ name: string; session: Pick<ChatSessionInfo, 'provider' | 'sessionId' | 'configDir'> }> = [
  { name: 'Instant Lobby', session: { provider: 'cursor', sessionId: 'bc-1234' } },
  { name: 'Home page jank', session: { provider: 'claude', configDir: '/home/a/.claudew' } },
  { name: 'Generative UI', session: { provider: 'claude', configDir: '/home/a/.claudep' } },
]

const panes: TmuxPane[] = FIXTURES.map((fixture, index) => ({
  id: `%${index + 1}`, targetId: `550e8400-e29b-41d4-a716-44665544001${index}`,
  index: 0, windowId: `@${index + 1}`, sessionId: `$${index + 1}`, title: fixture.name, command: 'node', path: '/tmp/chat-identity',
  active: true, dead: false, width: 80, height: 24, cursorX: 0, cursorY: 0,
  alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
  cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 23,
  wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
  keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
}))
const snapshot: CommandoSnapshot = {
  revision: 1, capturedAt: Date.now(), ports: [], panes,
  sessions: FIXTURES.map((fixture, index) => ({ id: `$${index + 1}`, name: fixture.name, attached: true, activeWindowId: `@${index + 1}`, windowIds: [`@${index + 1}`] })),
  windows: panes.map((pane, index) => ({ id: pane.windowId, index: 0, sessionId: pane.sessionId, name: 'node', active: true, layout: `dbde,80x24,0,0,${index + 1}`, paneIds: [pane.id] })),
}
const chats: ChatState[] = panes.map((pane, index) => ({
  paneId: pane.id, targetId: pane.targetId, hostConnected: true, items: [],
  session: { paneId: pane.id, cwd: pane.path, status: 'idle', hostPid: 1, hostVersion: 1, ...FIXTURES[index].session },
}))

for (const host of ['local', 'studio'] as const) {
  test(`names each chat's agent, account and location on ${host === 'local' ? 'this Mac' : 'another Mac'}`, async ({ page }, testInfo) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
    await page.addInitScript((active) => { localStorage.setItem('commando.active-host', active) }, host)
    await page.routeWebSocket((url) => url.pathname.endsWith('/ws'), (socket) => {
      socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
      socket.send(JSON.stringify({ type: 'chat_snapshot', chats }))
    })
    await page.route((url) => /^(\/h\/studio)?\/api\//.test(url.pathname), async (route) => {
      const path = new URL(route.request().url()).pathname.replace(/^\/h\/studio/, '')
      let json: unknown
      if (path === '/api/auth/bootstrap') json = { enabled: false, needsOwner: false, ownerEmail: null }
      else if (path === '/api/snapshot') json = snapshot
      else if (path === '/api/hosts') json = { hosts: [{ id: 'studio', name: 'Mac Studio', baseUrl: 'http://studio.test', addedAt: 1, health: { state: 'online', checkedAt: 1 } }] }
      else if (path === '/api/tmux/claude-profiles') json = { profiles: [{ name: 'claudew', configDir: '/home/a/.claudew' }, { name: 'claudep', configDir: '/home/a/.claudep', label: 'Personal' }] }
      else if (path === '/api/session-management/preferences') json = { preferences: { version: 1, groups: [], ungroupedSessionIds: snapshot.sessions.map((session) => session.id) } }
      else if (path === '/api/session-management/archives') json = { archives: [] }
      else if (path === '/api/git/summary') json = { isRepo: false }
      else { await route.abort(); return }
      await route.fulfill({ json })
    })
    await page.goto(`${baseUrl}/#token=chat-identity-fixture`)

    const here = host === 'local' ? 'This Mac' : 'Mac Studio'
    const row = (name: string) => page.locator('.managed-session', { hasText: name })
    const open = (name: string) => row(name).locator('.managed-session-main').click()
    const marker = (name: string) => row(name).locator('.session-location')

    await open('Instant Lobby')
    await expect(page.getByRole('group', { name: 'Cursor, running on Cursor Cloud' })).toBeVisible()
    await expect(marker('Instant Lobby')).toHaveAttribute('aria-label', 'Instant Lobby runs on Cursor Cloud')
    await page.screenshot({ path: testInfo.outputPath('1-cursor-cloud.png') })

    await open('Home page jank')
    await expect(page.getByRole('group', { name: `Claude · claudew, running on ${here}` })).toBeVisible()
    if (host === 'local') await expect(marker('Home page jank')).toHaveCount(0)
    else await expect(marker('Home page jank')).toHaveAttribute('aria-label', 'Home page jank runs on Mac Studio')
    await page.screenshot({ path: testInfo.outputPath('2-claude.png') })

    // The Settings label replaces the folder name once the profiles load.
    await open('Generative UI')
    const badge = page.getByRole('group', { name: `Claude · Personal, running on ${here}` })
    await expect(badge).toBeVisible()
    // A narrow window keeps the location readable.
    await page.setViewportSize({ width: 760, height: 900 })
    await expect(badge.locator('.chat-identity-where')).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('3-narrow.png') })
    expect(errors).toEqual([])
  })
}
