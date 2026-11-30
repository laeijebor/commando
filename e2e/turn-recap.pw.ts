import { expect, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { CommandoSnapshot, SessionBrief, TmuxPane } from '../shared/protocol'
import type { TurnRecord } from '../shared/turn-recap'

// Real cockpit and CSS; daemon traffic is fulfilled locally.
const port = Number(process.env.COMMANDO_E2E_VITE_PORT ?? 5298)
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

test('Details leads with the turn recap: running turn, chips, folded events and earlier turns', async ({ page }, testInfo) => {
  test.setTimeout(240_000)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await page.setViewportSize({ width: 1500, height: 1000 })
  const pane: TmuxPane = {
    id: '%21', targetId: '550e8400-e29b-41d4-a716-446655440021',
    index: 0, windowId: '@4', sessionId: '$5', title: 'recap-fixture', command: 'claude', path: '/tmp/turn-recap-fixture',
    active: true, dead: false, width: 120, height: 40, cursorX: 0, cursorY: 0,
    alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
    cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 39,
    wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
    keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
  }
  const snapshot: CommandoSnapshot = {
    revision: 1, capturedAt: Date.now(), ports: [], panes: [pane],
    sessions: [{ id: '$5', name: 'recap-fixture', attached: true, activeWindowId: '@4', windowIds: ['@4'] }],
    windows: [{ id: '@4', index: 0, sessionId: '$5', name: 'recap-fixture', active: true, layout: 'dbde,120x40,0,0,21', paneIds: ['%21'] }],
  }
  // Today's turns are minutes old; earlier ones sit at fixed times on earlier days.
  const now = Date.now()
  const minutesAgo = (minutes: number) => now - minutes * 60_000
  const daysAgo = (days: number, hours: number, minutes: number) => { const date = new Date(now); date.setDate(date.getDate() - days); date.setHours(hours, minutes, 0, 0); return date.getTime() }
  const base = { targetId: pane.targetId, paneId: pane.id, outcomeSource: 'model' as const, kind: 'done' as const }
  const turns: TurnRecord[] = [
    { ...base, turnKey: 't9', outcome: 'Suggested what to build next; waiting on your pick of three options', endedAt: minutesAgo(20), startedAt: minutesAgo(30),
      prompt: 'Great - what else do we think would be useful?', asks: [{ key: 'next-pick', question: 'Which should I build next?' }] },
    { ...base, turnKey: 't8', outcome: 'Merged all five generative-UI PRs and promoted next to main', endedAt: daysAgo(1, 11, 32), startedAt: daysAgo(1, 10, 50),
      prompt: 'Great - can we get these all merged please, then merge next into main', tools: 9,
      prs: [{ repo: 'acme/commando', number: 248, relation: 'commented' }, { repo: 'acme/commando', number: 247, relation: 'commented' }],
      checks: [{ label: 'typecheck', status: 'passed' }, { label: 'tests', status: 'passed' }, { label: 'e2e', status: 'passed' }] },
    { ...base, turnKey: 't7', outcome: 'Card notes now wrap in full; opened #253', endedAt: daysAgo(2, 16, 2), startedAt: daysAgo(2, 15, 20),
      prompt: 'These previews/descriptions are really nice, but they get cut off.',
      files: { count: 4, additions: 62, deletions: 8, paths: [
        { path: 'src/chat/ResourceChip.tsx', additions: 40, deletions: 3 }, { path: 'src/chat/chat.css', additions: 12, deletions: 5 },
        { path: 'e2e/chat-resource-cards.pw.ts', additions: 9, deletions: 0 }, { path: 'src/chat/ChatTimeline.tsx', additions: 1, deletions: 0 },
      ] },
      prs: [{ repo: 'acme/commando', number: 253, relation: 'created' }], checks: [{ label: 'tests', status: 'passed' }, { label: 'e2e', status: 'failed' }],
      tiles: [{ id: 'w-1a2b3c4d', title: 'Resource card mock', kind: 'canvas' }],
      screenshots: [{ folderId: '0123456789abcdef', topic: 'Resource cards', imageCount: 4 }] },
    { ...base, turnKey: 't6', outcome: '#248: protected inline embeds from registry eviction; Codex review clean', endedAt: daysAgo(2, 13, 40),
      prompt: 'Auto-fix CI & address comments for #248', prs: [{ repo: 'acme/commando', number: 248, relation: 'pushed' }],
      files: { count: 2, additions: 18, deletions: 6 } },
    { ...base, turnKey: 't5', outcome: 'Stopped: the dev server would not start on port 5173', kind: 'stalled', outcomeSource: 'fallback', endedAt: daysAgo(2, 11, 5),
      prompt: 'Run the app and check the cards' },
    ...Array.from({ length: 4 }, (_, index): TurnRecord => ({
      ...base, turnKey: `t${4 - index}`, outcome: `Earlier work item ${4 - index} finished`, endedAt: daysAgo(3, 9 + index, 0), prompt: `Earlier ask ${4 - index}`,
    })),
  ]
  const update = (id: string, createdAt: number, text: string, fields: Partial<SessionBrief['updates'][number]> = {}) => ({
    id, paneId: pane.id, kind: 'check' as const, text, source: 'hook' as const, createdAt, ...fields,
  })
  const brief: SessionBrief = {
    paneId: pane.id, targetId: pane.targetId, sessionId: '$5', sessionName: 'recap-fixture', state: 'working',
    title: 'Generative UI follow-ups', titleSource: 'generated',
    headline: 'Proposing a turn recap for chat and Details', headlineSource: 'hook', updatedAt: now,
    asks: [{ key: 'next-pick', question: 'Which should I build next?', options: ['Turn recap', 'Board items'], askedAt: minutesAgo(21) }],
    references: [{ kind: 'session', value: 'claude --resume d227943a-841a-4dfa-94c7-afe2e0774487' }],
    screenshots: [{ id: '0123456789abcdef', dir: '/tmp/turn-recap-fixture/shots', topic: 'Resource cards', imageCount: 4, otherCount: 0, bytes: 10, updatedAt: daysAgo(2, 15, 50), preview: [] }],
    updates: [
      update('u-live-check', now - 20_000, 'typecheck: running'),
      update('u-live-decision', now - 40_000, 'Recommend the Haiku brief with a first-sentence fallback', { kind: 'decision', source: 'agent' }),
      update('u-live-prompt', now - 90_000, 'Could we also make the turn-change card items into Board items?', { kind: 'note', author: 'user' }),
      update('u9-prompt', minutesAgo(30), 'Great - what else do we think would be useful?', { kind: 'note', author: 'user' }),
      update('u8-done', daysAgo(1, 11, 31), 'Task completed: merge #248 stack'),
      update('u8-tests', daysAgo(1, 11, 20), 'tests: passed'),
      update('u8-tests-run', daysAgo(1, 11, 10), 'tests: running'),
      update('u8-typecheck', daysAgo(1, 11, 5), 'typecheck: passed'),
      update('u7-tests', daysAgo(2, 15, 55), 'tests: passed'),
      update('u7-shots', daysAgo(2, 15, 50), 'Published Resource cards · 4 images', { kind: 'screenshots', source: 'agent', screenshotFolderId: '0123456789abcdef' }),
      update('u7-decision', daysAgo(2, 15, 30), 'Wrap notes instead of truncating; keep the title on one line', { kind: 'decision', source: 'agent' }),
    ],
  }
  const prList = { targetId: pane.targetId, totalCount: 1, truncated: false, fetchedAt: now,
    pullRequests: [{ repo: 'acme/commando', number: 253, title: 'Wrap resource card notes', url: 'https://github.com/acme/commando/pull/253',
      state: 'open', isDraft: false, createdAt: '2026-11-28', updatedAt: '2026-11-28', additions: 62, deletions: 8,
      checks: null, conflicting: false, unresolvedThreads: 0, threadsTruncated: false, reviewDecision: null }],
    impacted: [248, 247].map((number) => ({ repo: 'acme/commando', number, title: `Generative UI #${number}`, url: `https://github.com/acme/commando/pull/${number}`,
      state: 'merged', isDraft: false, createdAt: '2026-11-25', updatedAt: '2026-11-29', additions: 10, deletions: 2,
      checks: null, conflicting: false, unresolvedThreads: 0, threadsTruncated: false, reviewDecision: null, relation: 'commented', impactedAt: daysAgo(1, 11, 30) })),
  }
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'agent_status_snapshot', statuses: [{ paneId: pane.id, provider: 'claude', status: 'working', summary: 'Claude is working', source: 'hook', confidence: 'high', reason: 'hook', updatedAt: now }] }))
    socket.send(JSON.stringify({ type: 'session_brief_snapshot', briefs: [brief] }))
    socket.send(JSON.stringify({ type: 'turn_record_snapshot', records: turns }))
  })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    let json: unknown
    if (path === '/api/auth/bootstrap') json = { enabled: false, needsOwner: false, ownerEmail: null }
    else if (path === '/api/snapshot') json = snapshot
    else if (path === '/api/session-management/preferences') json = { preferences: { version: 1, groups: [], ungroupedSessionIds: ['$5'] } }
    else if (path === '/api/session-management/archives') json = { archives: [] }
    else if (path === '/api/git/summary') json = { isRepo: false }
    else if (path === '/api/prs/pane') json = { list: prList }
    else if (path.startsWith('/api/boards/') && !path.includes('/thumbs/')) json = { targetId: pane.targetId, rev: 1, items: [], groups: [], placements: {}, links: [] }
    else { await route.abort(); return }
    await route.fulfill({ json })
  })
  await page.goto(`${baseUrl}/#token=turn-recap-fixture`)

  const openBoard = page.getByRole('button', { name: 'Open Board' })
  const boardTab = page.getByRole('tablist', { name: /^Tabs for / }).getByRole('tab', { name: 'Board' })
  await expect(openBoard.or(boardTab).first()).toBeVisible({ timeout: 60_000 })
  await (await openBoard.isVisible() ? openBoard : boardTab).click()
  const board = page.getByRole('region', { name: /^Board for / })
  await board.getByRole('button', { name: 'Details', exact: true }).click()
  const details = board.locator('.board-details')
  const recap = details.getByRole('region', { name: /^Recap for / })
  await expect(recap).toBeVisible()

  // Recap sits first in Details; notes, terms and PRs follow it.
  const order = await details.evaluate((root) => [...root.querySelectorAll('.turn-recap, .pane-worklog-note, .pane-worklog-references, .pane-worklog-prs')].map((node) => node.className.split(' ')[0]))
  expect(order[0]).toBe('turn-recap')
  expect(order.slice(1)).toEqual(expect.arrayContaining(['pane-worklog-note', 'pane-worklog-references']))
  await expect(recap.locator('header small')).toHaveText('10 turns')

  const articles = recap.getByRole('article')
  await expect(articles).toHaveCount(5)
  const running = articles.nth(0)
  await expect(running).toHaveAccessibleName('Working: Proposing a turn recap for chat and Details')
  await expect(running).toHaveClass(/is-running/)
  await expect(running).toContainText('You: Could we also make the turn-change card items into Board items?')
  await expect(running).toContainText('typecheck …')
  await expect(running).toContainText('Recommend the Haiku brief')
  // A newer turn started, so the question is not "waiting" any more.
  await expect(articles.nth(1)).toContainText('1 question')
  await expect(recap.getByRole('heading', { name: 'Today' })).toBeVisible()
  await expect(recap.getByRole('heading', { name: 'Yesterday' })).toBeVisible()
  const merged = articles.nth(2)
  await expect(merged).toContainText('Merged all five generative-UI PRs')
  for (const chip of ['#248 merged', '#247 merged']) await expect(merged.getByRole('button', { name: chip })).toBeVisible()
  for (const chip of ['typecheck ✓', 'tests ✓', 'e2e ✓']) await expect(merged.getByText(chip, { exact: true })).toBeVisible()
  const cards = articles.nth(3)
  await expect(cards.getByRole('button', { name: '#253 opened' })).toBeVisible()
  await expect(cards.getByText(/4 files/)).toContainText('+62')
  await expect(cards.getByText('e2e ✗', { exact: true })).toBeVisible()
  await expect(cards.getByText('Resource card mock')).toBeVisible()
  await expect(cards.getByRole('button', { name: 'Resource cards · 4 images' })).toBeVisible()
  await expect(cards).toContainText('Wrap notes instead of truncating')
  // Lifecycle rows are folded until asked for.
  await expect(recap.getByText('tests: running')).toHaveCount(0)
  await expect(recap.getByText('Task completed: merge #248 stack')).toHaveCount(0)
  await expect(recap.getByRole('button', { name: '5 earlier turns · show' })).toBeVisible()
  await details.screenshot({ path: testInfo.outputPath('1-recap.png') })
  await recap.screenshot({ path: testInfo.outputPath('1b-recap-section.png') })

  await recap.getByRole('button', { name: 'Show events' }).click()
  await expect(recap.getByRole('button', { name: 'Show events' })).toHaveAttribute('aria-pressed', 'true')
  await expect(merged.getByText('tests: running')).toBeVisible()
  await expect(merged.getByText('Task completed: merge #248 stack')).toBeVisible()
  await expect(running.getByText('typecheck: running')).toBeVisible()
  // A screenshot row opens its folder and keeps the row's full width.
  const shotsRow = cards.getByRole('button', { name: /Published Resource cards/ })
  expect((await shotsRow.boundingBox())!.width).toBeGreaterThan(200)
  await recap.screenshot({ path: testInfo.outputPath('2-show-events.png') })

  await recap.getByRole('button', { name: '5 earlier turns · show' }).click()
  await expect(articles).toHaveCount(10)
  await expect(recap.getByText('Earlier work item 1 finished')).toBeVisible()
  await expect(articles.filter({ hasText: 'Stopped: the dev server' })).toHaveClass(/is-stalled/)
  await recap.screenshot({ path: testInfo.outputPath('3-earlier-turns.png') })

  // The waiting state: the agent finished its turn asking a question that is still open.
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'session_brief_snapshot', briefs: [{ ...brief, state: 'done', updates: brief.updates.filter((entry) => !entry.id.startsWith('u-live')) }] }))
    socket.send(JSON.stringify({ type: 'turn_record_snapshot', records: turns }))
  })
  await page.reload()
  await expect(openBoard.or(boardTab).first()).toBeVisible({ timeout: 60_000 })
  if (await openBoard.isVisible()) await openBoard.click()
  if (!await details.isVisible()) await board.getByRole('button', { name: 'Details', exact: true }).click()
  const waiting = recap.getByRole('article').first()
  await expect(waiting).toHaveAccessibleName(/^Waiting on you: Suggested what to build next/)
  await expect(waiting).toHaveClass(/is-waiting/)
  await recap.screenshot({ path: testInfo.outputPath('4-waiting.png') })
  expect(errors).toEqual([])
})
