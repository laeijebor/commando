import { expect, test, type Page } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatState } from '../shared/agent-chat'
import type { CommandoSnapshot, SessionBrief, TmuxPane } from '../shared/protocol'

// Real cockpit and CSS; daemon traffic is fulfilled locally.
const port = Number(process.env.COMMANDO_E2E_VITE_PORT ?? 5294)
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

const pane: TmuxPane = {
  id: '%12', targetId: '550e8400-e29b-41d4-a716-446655440014',
  index: 0, windowId: '@2', sessionId: '$3', title: 'asks-fixture', command: 'node', path: '/tmp/chat-asks-fixture',
  active: true, dead: false, width: 80, height: 24, cursorX: 0, cursorY: 0,
  alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
  cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 23,
  wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
  keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
}
const snapshot: CommandoSnapshot = {
  revision: 1, capturedAt: Date.now(), ports: [], panes: [pane],
  sessions: [{ id: '$3', name: 'asks-fixture', attached: true, activeWindowId: '@2', windowIds: ['@2'] }],
  windows: [{ id: '@2', index: 0, sessionId: '$3', name: 'asks-fixture', active: true, layout: 'dbde,80x24,0,0,12', paneIds: ['%12'] }],
}

/** Serves the cockpit one pane with `chat` and `brief`; returns the chat sends it receives. */
async function mount(page: Page, chat: ChatState, brief: SessionBrief): Promise<Array<Record<string, unknown>>> {
  const sent: Array<Record<string, unknown>> = []
  let open = brief.asks ?? []
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'chat_snapshot', chats: [chat] }))
    socket.send(JSON.stringify({ type: 'session_brief_snapshot', briefs: [brief] }))
    socket.onMessage((data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>
      if (message.type !== 'chat_send') return
      sent.push(message)
      // The daemon closes the ask once the host takes the answer.
      const answered = new Set([message.answersAsk].flat())
      open = open.filter((ask) => !answered.has(ask.key))
      socket.send(JSON.stringify({ type: 'session_brief', brief: { ...brief, asks: open } }))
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
  await page.goto(`${baseUrl}/#token=chat-asks-fixture`)
  return sent
}

test('pins open asks above the composer, marks the sidebar, and answers them all in one message', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  const now = Date.now()
  const at = (minutesAgo: number) => now - minutesAgo * 60_000
  const filler = Array.from({ length: 8 }, (_, index) => ({
    id: `later-${index}`, kind: 'assistant_message' as const, turnId: `t${index + 2}`, status: 'completed' as const,
    text: `Later turn ${index + 1}: checked the watcher and CI again; nothing new to report.\n\n${'More detail. '.repeat(30)}`,
    createdAt: at(10 - index), updatedAt: at(10 - index),
  }))
  const chat: ChatState = {
    paneId: pane.id, targetId: pane.targetId, hostConnected: true,
    session: { paneId: pane.id, provider: 'claude', cwd: pane.path, status: 'idle', hostPid: 1, hostVersion: 1 },
    items: [
      { id: 'u1', kind: 'user_message', turnId: 't1', status: 'completed', text: 'Work through the review comments on #31226 and #31225', createdAt: at(20), updatedAt: at(20) },
      { id: 'a1', kind: 'assistant_message', turnId: 't1', status: 'completed', createdAt: at(14), updatedAt: at(14),
        text: 'The two remaining #31226 comments are one-line nits. I can push them as a round 4, or leave them. #31225 asks for mocked driver tests, which I think widen the scope.' },
      ...filler,
    ],
  }
  const brief: SessionBrief = {
    paneId: pane.id, targetId: pane.targetId, sessionId: '$3', sessionName: 'asks-fixture', state: 'done',
    headline: 'Round 3 done', headlineSource: 'agent', updates: [], updatedAt: now,
    asks: [
      { key: 'push-31226', question: 'Push the two small #31226 fixes as an extra round?', context: 'Both are one-line CodeRabbit nits (rename a variable, tighten a null check). Round 3 of 5 has been used.',
        why: 'Pushing costs one more review loop (~10 min). Leaving them means the nits stay open on the PR; neither affects behaviour.',
        options: ['Push as round 4', 'Leave them'], recommend: 0, askedAt: at(15) },
      { key: 'decline-31225', question: 'Resolve the #31225 request for mocked driver tests as declined?', context: 'Declining keeps the PR to its scope; I would reply with the reasoning.',
        options: ['Decline', 'Add the tests'], recommend: 0, link: 'https://github.com/acme/widgets/pull/31225', askedAt: at(15) },
    ],
  }
  const sent = await mount(page, chat, brief)

  const tray = page.getByTestId('ask-tray')
  const head = tray.getByRole('button', { name: /^Waiting on you/ })
  // Open by default, and the sidebar shows the session has questions waiting.
  await expect(head).toHaveAttribute('aria-expanded', 'true')
  await expect(head).toContainText('2')
  const indicator = page.locator('.managed-session .session-indicator.asks')
  await expect(indicator).toBeVisible()
  await expect(indicator).toHaveAttribute('title', /2 questions waiting on you/)
  await expect(tray.getByRole('heading', { name: 'Resolve the #31225 request for mocked driver tests as declined?' })).toBeVisible()
  await tray.getByRole('button', { name: 'Why it matters' }).click()
  await expect(tray.getByText('Pushing costs one more review loop')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('1-open.png') })

  await head.click()
  await expect(head).toHaveAttribute('aria-expanded', 'false')
  await expect(head).toContainText('Push the two small #31226 fixes')
  await page.screenshot({ path: testInfo.outputPath('2-collapsed.png') })
  await head.click()

  // The reply where the agent asked has scrolled away; the tray jumps back to it.
  const marker = page.getByRole('button', { name: 'Asked you 2 things: see Waiting on you' })
  await expect(marker).not.toBeInViewport()
  await tray.getByRole('button', { name: /Jump to where I asked/ }).first().click()
  await expect(marker).toBeInViewport()
  await page.screenshot({ path: testInfo.outputPath('3-jumped.png') })

  // Picking doesn't send; one Send answers both in a single message.
  await tray.getByRole('button', { name: 'Push as round 4 (recommended)' }).click()
  await tray.getByRole('button', { name: 'Add the tests' }).click()
  await expect(tray.getByText('2 of 2 answered')).toBeVisible()
  expect(sent).toHaveLength(0)
  // Settled, with the pointer away from the buttons.
  await page.mouse.move(0, 0)
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('4-picked.png') })
  await tray.getByRole('button', { name: 'Send 2 answers' }).click()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({
    paneId: pane.id,
    text: 'Re: Push the two small #31226 fixes as an extra round? → Push as round 4\nRe: Resolve the #31225 request for mocked driver tests as declined? → Add the tests',
    answersAsk: ['push-31226', 'decline-31225'],
  })
  await expect(tray).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Asked you/ })).toHaveCount(0)
  await expect(indicator).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('5-all-answered.png') })
  expect(errors).toEqual([])
})

test('lets the user pick several options of an agent ask that takes them, and sends them as one answer', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  const now = Date.now()
  const chat: ChatState = {
    paneId: pane.id, targetId: pane.targetId, hostConnected: true,
    session: { paneId: pane.id, provider: 'claude', cwd: pane.path, status: 'idle', hostPid: 1, hostVersion: 1 },
    items: [
      { id: 'u1', kind: 'user_message', turnId: 't1', status: 'completed', text: 'Read the tournament next steps note', createdAt: now - 120_000, updatedAt: now - 120_000 },
      { id: 'a1', kind: 'assistant_message', turnId: 't1', status: 'completed', text: 'The note has six commitments. Which should I start on?', createdAt: now - 60_000, updatedAt: now - 60_000 },
    ],
  }
  const question = 'Which tournament next steps should I start on?'
  const brief: SessionBrief = {
    paneId: pane.id, targetId: pane.targetId, sessionId: '$3', sessionName: 'asks-fixture', state: 'done',
    headline: 'Read the note', headlineSource: 'agent', updates: [], updatedAt: now,
    asks: [{
      key: 'next-steps', question, context: 'Tournament next steps note (9 Dec meeting): six commitments.',
      options: ['Padlock leaderboard unlock', 'Lobby fallback: ship current curve', 'Solo stats restart on cohort 3', 'Scheduled school tournament prototype'],
      recommend: 0, multiple: true, askedAt: now - 60_000,
    }],
  }
  const sent = await mount(page, chat, brief)
  const tray = page.getByTestId('ask-tray')
  await expect(tray.getByText('Pick any')).toBeVisible()
  await tray.getByRole('button', { name: 'Padlock leaderboard unlock (recommended)' }).click()
  await tray.getByRole('button', { name: 'Solo stats restart on cohort 3' }).click()
  await tray.getByRole('button', { name: 'Lobby fallback: ship current curve' }).click()
  for (const name of ['Padlock leaderboard unlock (recommended)', 'Solo stats restart on cohort 3', 'Lobby fallback: ship current curve']) {
    await expect(tray.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true')
  }
  await expect(tray.getByText('3 picked')).toBeVisible()
  expect(sent).toHaveLength(0)
  await page.mouse.move(0, 0)
  await page.waitForTimeout(400)
  await tray.screenshot({ path: testInfo.outputPath('multi-picked.png') })
  await tray.getByRole('button', { name: 'Send answer' }).click()
  await expect.poll(() => sent.length).toBe(1)
  // In option order, whatever order they were picked in.
  expect(sent[0]).toMatchObject({
    text: `Re: ${question} → Padlock leaderboard unlock, Lobby fallback: ship current curve, Solo stats restart on cohort 3`,
    answersAsk: 'next-steps',
  })
  await expect(tray).toHaveCount(0)
  expect(errors).toEqual([])
})

test('answers some asks by picking and others by typing a reply with a pasted image, in one message', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  const now = Date.now()
  const chat: ChatState = {
    paneId: pane.id, targetId: pane.targetId, hostConnected: true,
    // A host that takes images, so a reply can carry one.
    session: { paneId: pane.id, provider: 'claude', cwd: pane.path, status: 'idle', hostPid: 1, hostVersion: 3 },
    items: [
      { id: 'u1', kind: 'user_message', turnId: 't1', status: 'completed', text: 'Plan the rival school voting feature', createdAt: now - 3_600_000, updatedAt: now - 3_600_000 },
      { id: 'a1', kind: 'assistant_message', turnId: 't1', status: 'completed', text: 'The plan is on the slide. Four calls before I start.', createdAt: now - 2_220_000, updatedAt: now - 2_220_000 },
    ],
  }
  const asks = [
    { key: 'change-vote', question: 'Where can someone change their vote?', context: 'Rival school voting: votes can change any time, but the interstitial only shows occasionally.',
      options: ['Change vote button on the results screen', 'A rival section on the school profile page', 'Only when the interstitial shows again'], recommend: 0, askedAt: now - 2_220_000 },
    { key: 'interstitial', question: 'How often does the vote interstitial show?', context: 'Tracked as a ProductAsk on the user profile.',
      options: ['Until they vote; after Skip, again in 7 days', 'Once ever, vote or skip', 'Every week, even after voting'], recommend: 0, askedAt: now - 2_220_000 },
    { key: 'user-count', question: 'Which user count do we show per school?', context: 'The backend already caches weekly and monthly active users per school.',
      options: ['Monthly active users', 'Everyone who ever listed the school', 'Weekly active users'], recommend: 0, askedAt: now - 2_220_000 },
    { key: 'build-stack', question: 'Shall I build the six-PR stack?', context: 'ADR, school worker, vote API, XP stamp, app, cleanup.',
      options: ['Yes, build it with subagents', 'Write the ADR first, then decide', 'Not yet'], recommend: 0, askedAt: now - 2_220_000 },
  ]
  const brief: SessionBrief = {
    paneId: pane.id, targetId: pane.targetId, sessionId: '$3', sessionName: 'asks-fixture', state: 'done',
    headline: 'Plan ready', headlineSource: 'agent', updates: [], updatedAt: now, asks,
  }
  const imageId = `${'a'.repeat(64)}.png`
  const sent = await mount(page, chat, brief)
  // After mount's catch-all, so this route wins.
  await page.route('**/api/chat/images', (route) => route.fulfill({ json: { image: { id: imageId } } }))
  const tray = page.getByTestId('ask-tray')
  const composer = page.getByRole('textbox', { name: 'Message Claude' })

  await tray.getByRole('button', { name: 'Change vote button on the results screen (recommended)' }).click()
  await tray.getByRole('button', { name: 'Until they vote; after Skip, again in 7 days (recommended)' }).click()
  await page.mouse.move(0, 0)
  await page.waitForTimeout(300)
  await tray.screenshot({ path: testInfo.outputPath('inline-1-picked.png') })

  // Reply… opens a box under its own ask; the composer is left alone.
  const replyButtons = tray.getByRole('button', { name: 'Reply…' })
  await replyButtons.nth(2).click()
  const countReply = tray.getByRole('textbox', { name: 'Reply to “Which user count do we show per school?”' })
  await expect(countReply).toBeFocused()
  await page.mouse.move(0, 0)
  await page.waitForTimeout(300)
  await tray.screenshot({ path: testInfo.outputPath('inline-1b-reply-open.png') })
  await countReply.fill('Monthly, but label it "active this month" so it reads as a live number')
  await expect(composer).toHaveValue('')

  // That ask's Reply… made way for its box, so the stack's is now the third.
  await replyButtons.nth(2).click()
  const stackReply = tray.getByRole('textbox', { name: 'Reply to “Shall I build the six-PR stack?”' })
  await stackReply.fill('Yes, but fold the cleanup PR into the app one, like this sketch')
  // Paste a screenshot into the reply.
  await stackReply.evaluate((node) => {
    const canvas = document.createElement('canvas')
    canvas.width = 120
    canvas.height = 80
    const context = canvas.getContext('2d')!
    context.fillStyle = '#7c3aed'
    context.fillRect(0, 0, 120, 80)
    context.fillStyle = '#fff'
    context.fillRect(12, 12, 96, 20)
    return new Promise<void>((resolve) => canvas.toBlob((blob) => {
      const data = new DataTransfer()
      data.items.add(new File([blob!], 'sketch.png', { type: 'image/png' }))
      node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      resolve()
    }, 'image/png'))
  })
  await expect(tray.getByRole('button', { name: 'Open sketch.png' })).toBeVisible()
  await expect(tray.getByLabel('Uploading')).toHaveCount(0)
  await expect(tray.getByRole('alert')).toHaveCount(0)
  await expect(tray.getByText('4 of 4 answered')).toBeVisible()
  await page.mouse.move(0, 0)
  await tray.getByRole('list').evaluate((list) => { list.scrollTop = list.scrollHeight })
  await page.waitForTimeout(300)
  await tray.screenshot({ path: testInfo.outputPath('inline-2-typed.png') })
  expect(sent).toHaveLength(0)

  await tray.getByRole('button', { name: 'Send 4 answers' }).click()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({
    text: [
      'Re: Where can someone change their vote? → Change vote button on the results screen',
      'Re: How often does the vote interstitial show? → Until they vote; after Skip, again in 7 days',
      'Re: Which user count do we show per school? → Monthly, but label it "active this month" so it reads as a live number',
      'Re: Shall I build the six-PR stack? → Yes, but fold the cleanup PR into the app one, like this sketch [image 1]',
    ].join('\n'),
    images: [{ id: imageId, name: 'sketch.png' }],
    answersAsk: ['change-vote', 'interstitial', 'user-count', 'build-stack'],
  })
  await expect(tray).toHaveCount(0)
  expect(errors).toEqual([])
})
