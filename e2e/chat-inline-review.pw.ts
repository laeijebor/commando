import { mkdirSync, readFileSync } from 'node:fs'
import { expect as baseExpect, test, type Locator, type Page } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatItem, ChatReplyEmbed, ChatState } from '../shared/agent-chat'
import type { CommandoSnapshot, TmuxPane } from '../shared/protocol'
import { sha256Hex } from '../shared/pr-diagram'

// Real cockpit, CSS, Mermaid and sandboxed frames; daemon traffic and the artifact route are fulfilled locally.
const port = Number(process.env.COMMANDO_E2E_VITE_PORT ?? 5297)
const baseUrl = `http://127.0.0.1:${port}`
const screenshots = process.env.COMMANDO_E2E_SCREENSHOT_DIR
let vite: ViteDevServer
test.beforeAll(async () => {
  vite = await createServer({ server: {
    host: '127.0.0.1', port, strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:9', '/ws': { target: 'ws://127.0.0.1:9', ws: true } },
  } })
  await vite.listen()
})
test.afterAll(async () => { await vite?.close() })

// Frames load in their own processes; give them time on a busy machine.
const expect = baseExpect.configure({ timeout: 20_000 })
const relayScript = readFileSync(new URL('../server/static/embed-frame.js', import.meta.url))
const fixture = (name: string) => readFileSync(new URL(`./fixtures/inline-frames/${name}`, import.meta.url))
const cwd = '/tmp/chat-inline-review'
const mockup: ChatReplyEmbed = {
  src: '.redline/settings/Accounts.html', kind: 'html', path: `${cwd}/.redline/settings/Accounts.html`,
  url: '/redline/artifacts/0123456789abcdef/settings/Accounts.html',
}

const mermaidSource = 'flowchart LR\n  A[Settings] --> B[Connect] --> C[OAuth] --> D[Synced]'

/** A point on a box as the rounded percentages the message carries. */
const percentAt = (box: { x: number; y: number; width: number; height: number }, x: number, y: number) =>
  [Math.round(((x - box.x) / box.width) * 100), Math.round(((y - box.y) / box.height) * 100)]

async function openChat(page: Page, text: string, embeds: ChatReplyEmbed[]) {
  const pane: TmuxPane = {
    id: '%12', targetId: '550e8400-e29b-41d4-a716-446655440012',
    index: 0, windowId: '@2', sessionId: '$3', title: 'chat-fixture', command: 'node', path: cwd,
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
  const now = Date.now()
  const base = { turnId: 't1', status: 'completed' as const, createdAt: now, updatedAt: now }
  const chat: ChatState = {
    paneId: pane.id, targetId: pane.targetId, hostConnected: true,
    session: { paneId: pane.id, provider: 'claude', cwd, status: 'idle', hostPid: 1, hostVersion: 1 },
    items: [
      { ...base, id: 'u1', kind: 'user_message', text: 'Mock up the connected-accounts screen' },
      { ...base, id: 'a1', kind: 'assistant_message', text, embeds },
    ],
  }
  const sent: { type: string; text?: string }[] = []
  const state = { current: chat }
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'chat_snapshot', chats: [state.current] }))
    socket.onMessage((data) => { try { sent.push(JSON.parse(String(data))) } catch { /* not JSON */ } })
  })
  // Like the daemon's artifact route: a page asked for with ?chat-embed=1 gets the real relay.
  await page.route('**/redline/artifacts/**', async (route) => {
    const url = new URL(route.request().url())
    const html = fixture(url.pathname.split('/').at(-1)!).toString('utf8')
    const body = url.searchParams.get('chat-embed') === '1' ? html.replace(/<\/body>/i, '<script src="/redline/embed-frame.js"></script></body>') : html
    await route.fulfill({ body, contentType: 'text/html; charset=utf-8' })
  })
  await page.route('**/redline/embed-frame.js', (route) => route.fulfill({ body: relayScript, contentType: 'text/javascript; charset=utf-8' }))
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
  await page.goto(`${baseUrl}/#token=chat-inline-review`)
  return { chat, base, sent, state }
}

test('pins comments on a mock-up and a diagram, sends them and keeps them as sent after a reload', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1100, height: 1000 })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  const { chat, base, sent, state } = await openChat(page, [
    "Here's the connected-accounts screen:",
    '',
    '![Connected accounts](.redline/settings/Accounts.html)',
    '',
    'And how an account connects:',
    '',
    '```mermaid',
    mermaidSource,
    '```',
  ].join('\n'), [mockup])

  const chatPane = page.getByTestId('chat-pane')
  const embed = chatPane.getByRole('figure', { name: 'Connected accounts' })
  const diagram = chatPane.getByRole('figure', { name: 'Flowchart' })
  const frame = page.frameLocator('iframe[title="Connected accounts"]')
  await expect(frame.getByRole('button', { name: 'Connect' })).toBeVisible()
  await expect(diagram.locator('svg[id^="mermaid"]')).toBeVisible()
  const shot = async (name: string, target: Locator = chatPane) => {
    await target.screenshot({ path: testInfo.outputPath(name) })
    if (screenshots) {
      mkdirSync(screenshots, { recursive: true })
      await target.screenshot({ path: `${screenshots}/${name}` })
    }
  }

  // Comment mode on the mock-up: a capture layer over the live frame, so a click pins instead of pressing Connect.
  await embed.scrollIntoViewIfNeeded()
  await embed.getByRole('button', { name: 'Comment on this' }).click()
  await expect(embed.getByText('Click to pin a comment')).toBeVisible()
  const stage = (await embed.locator('.chat-embed-stage').boundingBox())!
  const connect = (await frame.getByRole('button', { name: 'Connect' }).boundingBox())!
  // Whole pixels, as the click event reports them.
  const first = { x: Math.round(connect.x + connect.width / 2), y: Math.round(connect.y + connect.height / 2) }
  await shot('chat-inline-review-mode.png', embed)
  await page.mouse.click(first.x, first.y)
  const composer = embed.getByRole('dialog', { name: 'Comment 1' })
  await expect(composer.getByRole('textbox', { name: 'Comment' })).toBeFocused()
  // The relay names the element under the pin, shown to the user before it is sent.
  await expect(composer).toContainText('Near the element labelled “Connect”')
  await composer.getByRole('textbox', { name: 'Comment' }).fill('Make this button secondary')
  await shot('chat-inline-review-composer.png', embed)
  await page.keyboard.press('Enter')
  await expect(composer).toHaveCount(0)
  await expect(frame.getByRole('button', { name: 'Connect' })).toBeVisible()
  const second = { x: Math.round(stage.x + stage.width * 0.7), y: Math.round(stage.y + stage.height * 0.2) }
  await page.mouse.click(second.x, second.y)
  await page.keyboard.type('Too much padding here')
  await page.keyboard.press('Enter')
  await expect(embed.getByRole('button', { name: /^Comment \d/ })).toHaveCount(2)
  await embed.getByRole('button', { name: /^Send 2 comments/ }).click()
  const [cx, cy] = percentAt(stage, first.x, first.y)
  const [px, py] = percentAt(stage, second.x, second.y)
  const embedMessage = [
    'Comments on Accounts.html (.redline/settings/Accounts.html):',
    `1. (at ${cx}% across, ${cy}% down, near the element labelled "Connect") Make this button secondary`,
    `2. (at ${px}% across, ${py}% down) Too much padding here`,
  ].join('\n')
  await expect.poll(() => sent.filter((message) => message.type === 'chat_send').map((message) => message.text)).toEqual([embedMessage])
  await expect(embed.getByTestId('chat-review-sent-pin')).toHaveCount(2)

  // One comment on the Mermaid diagram, sent with Cmd+Enter straight from its note.
  await diagram.scrollIntoViewIfNeeded()
  await diagram.hover()
  await diagram.getByRole('button', { name: 'Comment on this' }).click()
  const drawing = (await diagram.locator('svg[id^="mermaid"]').boundingBox())!
  const point = { x: Math.round(drawing.x + drawing.width * 0.23), y: Math.round(drawing.y + drawing.height * 0.43) }
  await page.mouse.click(point.x, point.y)
  await page.keyboard.type('Name this step "Open settings"')
  await shot('chat-inline-review-diagram-composer.png', diagram)
  await page.keyboard.press('ControlOrMeta+Enter')
  const [dx, dy] = percentAt(drawing, point.x, point.y)
  const diagramMessage = `Comments on Flowchart (mermaid flowchart · ${sha256Hex(mermaidSource).slice(0, 4)}):\n1. (at ${dx}% across, ${dy}% down) Name this step "Open settings"`
  await expect.poll(() => sent.filter((message) => message.type === 'chat_send').map((message) => message.text)).toEqual([embedMessage, diagramMessage])
  await expect(diagram.getByTestId('chat-review-sent-pin')).toHaveCount(1)
  await expect(diagram).toHaveAttribute('aria-label', 'Flowchart')

  // The daemon echoes both messages; a reload derives the sent pins from the transcript alone.
  const later = Date.now() + 1000
  const echo = (id: string, message: string): ChatItem => ({ ...base, id, turnId: id, kind: 'user_message', text: message, createdAt: later, updatedAt: later })
  state.current = { ...chat, items: [...chat.items, echo('u2', embedMessage), echo('u3', diagramMessage)] }
  await page.reload()
  await expect(frame.getByRole('button', { name: 'Connect' })).toBeVisible()
  await expect(embed.getByTestId('chat-review-sent-pin')).toHaveCount(2)
  await expect(embed.getByRole('img', { name: 'Sent comment 1: Make this button secondary' })).toBeVisible()
  await expect(diagram.getByTestId('chat-review-sent-pin')).toHaveCount(1)
  await diagram.scrollIntoViewIfNeeded()
  await shot('chat-inline-review-diagram-sent.png', diagram)
  await embed.scrollIntoViewIfNeeded()
  await shot('chat-inline-review-sent.png', embed)
  await embed.getByRole('button', { name: 'Hide sent comments' }).click()
  await expect(embed.getByTestId('chat-review-sent-pin')).toHaveCount(0)
  // Existing actions still work alongside: Maximise and its Esc.
  await embed.getByRole('button', { name: 'Maximise' }).click()
  await expect(embed).toHaveAttribute('data-maximised', '')
  await page.keyboard.press('Escape')
  await expect(embed).not.toHaveAttribute('data-maximised', '')
  expect(errors).toEqual([])
})

test('comments on a canvas frame from its maximised view, and Esc leaves comment mode before the view', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  const board: ChatReplyEmbed = {
    src: '.canvas/settings', kind: 'canvas', path: `${cwd}/.canvas/settings`, url: '/redline/artifacts/fedcba9876543210/', title: 'Settings board', frames: [
      { id: 'list', title: 'Accounts · list', url: '/redline/artifacts/fedcba9876543210/Accounts.html', w: 1280, h: 800 },
      { id: 'teal', title: 'Accounts · teal', url: '/redline/artifacts/fedcba9876543210/Teal.html', w: 390, h: 844 },
    ],
  }
  const { sent } = await openChat(page, 'Three variants:\n\n![Settings board](.canvas/settings)', [board])
  const block = page.getByTestId('chat-pane').getByRole('figure', { name: 'Settings board' })
  await expect(block.getByRole('button', { name: 'Open frame 1: Accounts · list' })).toBeVisible()

  // Comment on the strip opens the first frame, in comment mode.
  await block.getByRole('button', { name: 'Comment on this' }).click()
  await expect(block).toHaveAttribute('data-maximised', '')
  const capture = block.getByRole('button', { name: 'Pin a comment on Accounts · list' })
  await expect(capture).toBeFocused()
  const screen = (await block.locator('.chat-embed-canvas-screen').boundingBox())!
  const layer = (await capture.boundingBox())!
  expect([layer.x, layer.y, layer.width, layer.height].map(Math.round)).toEqual([screen.x, screen.y, screen.width, screen.height].map(Math.round))

  // Esc closes an empty note, then leaves comment mode; the frame stays maximised until the next Esc.
  await capture.click({ position: { x: Math.round(layer.width * 0.3), y: Math.round(layer.height * 0.3) } })
  await expect(block.getByRole('textbox', { name: 'Comment' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(block.getByRole('textbox', { name: 'Comment' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(capture).toHaveCount(0)
  await expect(block).toHaveAttribute('data-maximised', '')
  await page.keyboard.press('Escape')
  await expect(block).not.toHaveAttribute('data-maximised', '')

  // On the second frame, the message names the board, the frame and its file.
  await block.getByRole('button', { name: 'Open frame 2: Accounts · teal' }).click()
  await block.getByRole('button', { name: 'Comment on this' }).click()
  await block.getByRole('button', { name: 'Pin a comment on Accounts · teal' }).click({ position: { x: 20, y: 20 } })
  await page.keyboard.type('Less teal')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect.poll(() => sent.find((message) => message.type === 'chat_send')?.text?.split('\n')[0])
    .toBe('Comments on Settings board › Accounts · teal (.canvas/settings/Teal.html):')
  await expect(block.getByTestId('chat-review-sent-pin')).toHaveCount(1)
  expect(errors).toEqual([])
})
