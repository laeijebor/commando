import { expect, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatState } from '../shared/agent-chat'
import type { CommandoSnapshot, TmuxPane } from '../shared/protocol'

// Real cockpit and CSS; daemon traffic is fulfilled locally.
const port = Number(process.env.COMMANDO_E2E_VITE_PORT ?? 5293)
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

test('selecting chat text copies it and offers an editable inline reply', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  const pane: TmuxPane = {
    id: '%12', targetId: '550e8400-e29b-41d4-a716-446655440012',
    index: 0, windowId: '@2', sessionId: '$3', title: 'chat-fixture', command: 'node', path: '/tmp/chat-select-fixture',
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
    session: { paneId: pane.id, provider: 'claude', cwd: pane.path, status: 'idle', hostPid: 1, hostVersion: 1 },
    items: [
      { ...base, id: 'u1', kind: 'user_message', text: 'Where does the daemon listen?' },
      { ...base, id: 'a1', kind: 'assistant_message', text: 'The daemon listens on port 4310 by default.' },
      { ...base, id: 'p1', kind: 'plan', toolUseId: 'plan-1', text: 'Move the daemon to port 4410.' },
    ],
  }
  const sent: string[] = []
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'chat_snapshot', chats: [chat] }))
    socket.onMessage(raw => {
      const message = JSON.parse(raw.toString())
      if (message.type === 'chat_send') sent.push(message.text)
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
  await page.goto(`${baseUrl}/#token=chat-select-fixture`)

  const chatPane = page.getByTestId('chat-pane')
  const answer = chatPane.getByText('The daemon listens on port 4310 by default.')
  await expect(answer).toBeVisible({ timeout: 15000 })
  const box = (await answer.boundingBox())!
  await page.mouse.move(box.x + 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 })
  await page.mouse.up()

  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain('daemon listens on port 4310')
  await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('daemon listens on port 4310')
  await page.screenshot({ path: testInfo.outputPath('selected.png') })

  // A button pressed while that selection stands doesn't copy it again over the button's own copy.
  await chatPane.getByRole('button', { name: 'Copy plan' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Move the daemon to port 4410.\n')
  await page.waitForTimeout(100)
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Move the daemon to port 4410.\n')

  // Clicking without dragging still hands the caret to the composer.
  await answer.click()
  await expect(chatPane.locator('textarea[data-chat-composer]')).toBeFocused()

  // Your own messages copy too; a double-click takes a word.
  const question = chatPane.getByText('Where does the daemon listen?')
  const questionBox = (await question.boundingBox())!
  await page.mouse.dblclick(questionBox.x + questionBox.width * 0.55, questionBox.y + questionBox.height / 2)
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('daemon')

  // Selecting draft text in the composer leaves the clipboard alone.
  const composer = chatPane.locator('textarea[data-chat-composer]')
  await composer.fill('draft words here')
  await composer.dblclick()
  await expect(composer).toBeFocused()
  await page.waitForTimeout(100)
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('daemon')
  // Reply preserves the draft and inserts at its last caret.
  await composer.fill('Could you confirm this?')
  await composer.evaluate(input => (input as HTMLTextAreaElement).setSelectionRange(18, 18))
  const reply = async () => {
    await page.mouse.move(box.x + 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 })
    await page.mouse.up()
    await page.getByRole('menuitem', { name: 'Reply' }).click()
  }
  await reply()
  const editor = chatPane.locator('[contenteditable=true][data-chat-composer]')
  const pill = editor.locator('.chat-reply-pill')
  await expect(editor).toBeFocused()
  await expect(pill).toContainText('daemon listens on port 4310')
  await expect(editor).toHaveText(/Could you confirm .*this\?/)
  await editor.press('End')
  await editor.pressSequentially(' Please check.')
  await page.evaluate(() => navigator.clipboard.writeText('paste over my draft'))
  await editor.dblclick({ position: { x: 30, y: 18 } })
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString().trim())).toBe('Could')
  await page.waitForTimeout(100)
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('paste over my draft')
  await editor.press('Home')
  await editor.press('ArrowRight')
  await expect.poll(() => page.evaluate(() => window.getSelection()?.focusOffset)).toBe(1)
  await editor.press('Shift+Home')
  await editor.press('Shift+End')
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toMatch(/^ould you confirm .*Please check\.$/s)
  await editor.press('End')
  await page.screenshot({ path: testInfo.outputPath('reply.png') })
  await reply()
  await expect(pill).toHaveCount(2)
  await editor.getByRole('button', { name: 'Remove reply' }).last().click()
  await expect(pill).toHaveCount(1)
  await pill.dragTo(editor, { targetPosition: { x: 12, y: 18 } })
  await expect.poll(() => editor.evaluate(node => node.firstChild?.nodeName)).toBe('SPAN')
  await editor.press('Enter')
  await expect.poll(() => sent).toEqual(['⟦Reply: The daemon listens on port 4310 by default.⟧ Could you confirm this? Please check.'])
  await expect(composer).toBeFocused()
  await composer.fill('Keep my text')
  await reply()
  await editor.getByRole('button', { name: 'Remove reply' }).click()
  await expect(editor).toHaveText('Keep my text')
  await expect(editor).toBeFocused()
  for (const key of ['Backspace', 'Delete']) {
    if (key === 'Delete') {
      await page.mouse.dblclick(questionBox.x + questionBox.width * 0.55, questionBox.y + questionBox.height / 2)
      await page.getByRole('menuitem', { name: 'Reply' }).click()
    } else await reply()
    await pill.click({ position: { x: key === 'Delete' ? 22 : 80, y: 10 } })
    await expect(pill).toHaveClass(/ProseMirror-selectednode/)
    await editor.press(key)
    await expect(editor).toHaveText('Keep my text')
    await expect(editor).toBeFocused()
  }
  await editor.press('ControlOrMeta+z')
  await expect(pill).toHaveAttribute('title', 'daemon')
  await editor.press('Home')
  await editor.press('Shift+End')
  await editor.press('Delete')
  await expect(editor).toHaveText('')
  await editor.press('ControlOrMeta+z')
  await expect(pill).toHaveCount(1)
  await expect(editor).toContainText('Keep my text')
  expect(errors).toEqual([])
})
