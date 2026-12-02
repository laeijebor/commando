import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import type { ChatState } from '../shared/agent-chat'
import type { AgentStatus, CommandoSnapshot, SessionBrief, TmuxPane } from '../shared/protocol'
import type { TurnRecord } from '../shared/turn-recap'

// Real cockpit and CSS; daemon traffic is fulfilled locally.
const port = Number(process.env.COMMANDO_E2E_VITE_PORT ?? 5299)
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

const pane = (index: number, title: string, command = 'claude'): TmuxPane => ({
  id: `%${index}`, targetId: `550e8400-e29b-41d4-a716-4466554400${String(index).padStart(2, '0')}`,
  index: 0, windowId: `@${index}`, sessionId: `$${index}`, title, command, path: `/tmp/${title}`,
  active: true, dead: false, width: 120, height: 40, cursorX: 0, cursorY: 0,
  alternateSavedX: 0, alternateSavedY: 0, alternateOn: false, cursorVisible: true,
  cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 39,
  wrapFlag: true, originFlag: false, insertFlag: false, keypadFlag: false,
  keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
})

test('Today: nav entry, sessions across groups, expand, answer a question, switch the window', async ({ page }, testInfo) => {
  test.setTimeout(300_000)
  const shots = process.env.TODAY_DIGEST_SHOTS
  const shot = (name: string) => shots ? join(shots, name) : testInfo.outputPath(name)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  await page.setViewportSize({ width: 1440, height: 960 })

  const names = ['DO Cost analysis', 'Cath requests', 'iPad performance', 'Tournament-k', 'Quick open chats', 'Clean up', 'Help Scout']
  const panes = names.map((name, index) => pane(index + 1, name.toLowerCase().replace(/\s+/g, '-'), index === 0 ? 'node' : 'claude'))
  const [cost, cath, ipad, tournament, palette, cleanup, helpScout] = panes as [TmuxPane, TmuxPane, TmuxPane, TmuxPane, TmuxPane, TmuxPane, TmuxPane]
  const snapshot: CommandoSnapshot = {
    revision: 1, capturedAt: Date.now(), ports: [], panes,
    sessions: panes.map((entry, index) => ({ id: entry.sessionId, name: names[index]!, attached: index === 0, activeWindowId: entry.windowId, windowIds: [entry.windowId] })),
    windows: panes.map((entry, index) => ({ id: entry.windowId, index: 0, sessionId: entry.sessionId, name: names[index]!, active: true, layout: `dbde,120x40,0,0,${index + 1}`, paneIds: [entry.id] })),
  }
  // Turns sit minutes before now; the fixture keeps them after midnight so "Today" holds them all.
  const now = Date.now()
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const ago = (minutes: number) => Math.max(midnight + 60_000, now - minutes * 60_000)
  const record = (target: TmuxPane, turnKey: string, minutesAgo: number, fields: Partial<TurnRecord> = {}): TurnRecord => ({
    targetId: target.targetId, paneId: target.id, turnKey, outcome: `Outcome ${turnKey}`, outcomeSource: 'model', kind: 'done', endedAt: ago(minutesAgo), ...fields,
  })
  const repo = 'acme/app'
  const records: TurnRecord[] = [
    record(cost, 'cost-3', 7, { kind: 'needs_you', outcome: 'PR #33201 is green with no open review comments. Fix #1 needs your call; I recommend the WITHOUT ROWID rebuild.',
      prompt: 'Auto-fix CI & address comments for #33201', asks: [{ key: 'fix-design', question: 'Which design for fix #1 (event-log dedupe rows)?' }] }),
    record(cost, 'cost-2', 16, { kind: 'needs_you', outcome: 'Cost analysis for DO writes is done. Pick the design; the PR starts after your pick.', tools: 70,
      prompt: 'Are we opening a PR for 1? I would like to see evidence that behaviour is unchanged', prs: [{ repo, number: 33201, relation: 'created' }], checks: [{ label: 'tests', status: 'passed' }] }),
    record(cost, 'cost-1', 90, { outcome: 'Cost analysis written; LRU ring on state capped at about an hour chosen.',
      prompt: 'Yeah number 1 sounds good - keep an LRU ring on the state object', files: { count: 1, additions: 114, deletions: 0 },
      tiles: [{ id: 'w-1a2b3c4d', title: 'DO write cost deck', kind: 'canvas' }] }),
    record(cost, 'cost-0', 150, { outcome: 'Very little needs to move out of the Durable Objects.', prompt: 'Also can we look at storage costs?' }),
    record(cost, 'cost-old', 200, { outcome: 'Storage pricing checked in BigQuery.' }),
    record(cath, 'cath-2', 6, { kind: 'needs_you', outcome: 'Both PRs pass CI. #751 waits on the Codex re-review; #752 should merge after the app update. Your call on timing.',
      prompt: 'Auto-fix CI & address comments for #751', prs: [{ repo, number: 751, relation: 'created' }, { repo, number: 752, relation: 'created' }],
      checks: [{ label: 'tests', status: 'passed' }, { label: 'build', status: 'passed' }, { label: 'typecheck', status: 'passed' }] }),
    record(cath, 'cath-1', 75, { outcome: 'Screenshots added to PR #750 and before/after shots to merged PR #749.', prompt: 'Can you add screenshots to the PR?' }),
    record(ipad, 'ipad-1', 120, { kind: 'stalled', outcome: 'Retracted the iPad leak claim; the idle-CPU profile is blocked: the Xcode install is incomplete.',
      prompt: 'Sign the iPad into a staging test account', files: { count: 11, additions: 762, deletions: 0 }, checks: [{ label: 'build', status: 'passed' }] }),
    record(tournament, 'tk-1', 30, { outcome: 'Translations for #32941 synced and pushed; CI pending on five open PRs.', prs: [{ repo, number: 32941, relation: 'pushed' }], checks: [{ label: 'tests', status: 'passed' }] }),
    record(palette, 'palette-2', 4, { outcome: 'Merged PR #267 on GitHub; the ⌘P palette changes are on local main.', prompt: 'Merge it anyway', prs: [{ repo, number: 267, relation: 'pushed' }] }),
    record(palette, 'palette-1', 20, { outcome: '⌘P fixes done: cached list loads instantly and Enter jumps to or opens a session.', tools: 122,
      prompt: 'It takes ages for this list to load. Could we keep it cached?', prs: [{ repo, number: 267, relation: 'created' }],
      files: { count: 2, additions: 174, deletions: 4 }, checks: [{ label: 'typecheck', status: 'passed' }, { label: 'tests', status: 'passed' }, { label: 'lint', status: 'passed' }] }),
    record(cleanup, 'cleanup-1', 50, { outcome: 'Killed the stuck tmux-resurrect saves and patched the save script to run one save at a time.', files: { count: 3, additions: 131, deletions: 7 } }),
    record(helpScout, 'help-1', 180, { outcome: 'Restaurant food search now runs on D1 in prod and works end to end.', checks: [{ label: 'tests', status: 'passed' }] }),
    // Yesterday's turn never counts.
    { ...record(helpScout, 'help-yesterday', 0), endedAt: midnight - 3 * 3_600_000, outcome: 'Yesterday: deployed fitliness-database' },
  ]
  const ask = { key: 'fix-design', question: 'Which design for fix #1 (event-log dedupe rows)?', options: ['Rebuild now', 'Ring with shadow mode first', 'Both'], recommend: 0, askedAt: ago(16) }
  const brief = (target: TmuxPane, index: number, fields: Partial<SessionBrief> = {}): SessionBrief => ({
    paneId: target.id, targetId: target.targetId, sessionId: target.sessionId, sessionName: names[index]!, state: 'done',
    headline: '', headlineSource: 'hook', updates: [], updatedAt: now, ...fields,
  })
  const costBrief = brief(cost, 0, { asks: [ask] })
  const briefs = [costBrief, ...panes.slice(1).map((target, index) => brief(target, index + 1))]
  const status = (target: TmuxPane, kind: AgentStatus['status'], summary: string, provider: AgentStatus['provider'] = 'claude', settledAt?: number): AgentStatus => ({
    paneId: target.id, provider, status: kind, summary, source: 'hook', confidence: 'high', reason: 'hook', updatedAt: now, ...(settledAt ? { settledAt } : {}),
  })
  // Each agent last settled with its newest turn, so that turn's needs-you or stop is current.
  const settledWith = (key: string) => records.find((entry) => entry.turnKey === key)!.endedAt
  const statuses = [
    status(cost, 'done', 'Waiting on your pick', 'claude', settledWith('cost-3')),
    status(cath, 'done', 'Done', 'claude', settledWith('cath-2')),
    status(ipad, 'done', 'Done', 'claude', settledWith('ipad-1')),
    status(tournament, 'working', '#32942 journey image is in its PR; fixing the Bugbot bug on #32945', 'codex'),
    status(palette, 'done', 'Done'),
  ]
  const chat: ChatState = {
    paneId: cost.id, targetId: cost.targetId, hostConnected: true,
    session: { paneId: cost.id, provider: 'claude', cwd: cost.path, status: 'idle', hostPid: 1, hostVersion: 1 },
    items: [],
  }
  const sent: Array<Record<string, unknown>> = []
  await page.routeWebSocket((url) => url.pathname === '/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', snapshot }))
    socket.send(JSON.stringify({ type: 'agent_status_snapshot', statuses }))
    socket.send(JSON.stringify({ type: 'chat_snapshot', chats: [chat] }))
    socket.send(JSON.stringify({ type: 'session_brief_snapshot', briefs }))
    socket.send(JSON.stringify({ type: 'turn_record_snapshot', records }))
    socket.onMessage((data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>
      if (message.type !== 'chat_send') return
      sent.push(message)
      // The daemon closes the ask once the host takes the answer.
      setTimeout(() => socket.send(JSON.stringify({ type: 'session_brief', brief: { ...costBrief, asks: [] } })), 600)
    })
  })
  const prs = (number: number, state: 'open' | 'merged') => ({ repo, number, title: `PR ${number}`, url: `https://github.com/${repo}/pull/${number}`,
    state, isDraft: false, createdAt: '2026-12-01', updatedAt: '2026-12-02', additions: 1, deletions: 0,
    checks: null, conflicting: false, unresolvedThreads: 0, threadsTruncated: false, reviewDecision: null })
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    let json: unknown
    if (path === '/api/auth/bootstrap') json = { enabled: false, needsOwner: false, ownerEmail: null }
    else if (path === '/api/snapshot') json = snapshot
    else if (path === '/api/session-management/preferences') json = { preferences: { version: 1, groups: [], ungroupedSessionIds: panes.map((entry) => entry.sessionId) } }
    else if (path === '/api/session-management/archives') json = { archives: [] }
    else if (path === '/api/git/summary') json = { isRepo: false }
    else if (path === '/api/prs/pane') {
      const target = panes.find((entry) => entry.id === url.searchParams.get('paneId'))
      json = { list: { targetId: target?.targetId ?? '', totalCount: 1, truncated: false, fetchedAt: now,
        pullRequests: target === palette ? [prs(267, 'merged')] : target === cost ? [prs(33201, 'open')] : [] } }
    }
    else { await route.abort(); return }
    await route.fulfill({ json })
  })
  // The last look was 40 minutes ago.
  const lastLook = now - 40 * 60_000
  await page.addInitScript((at) => { if (!sessionStorage.getItem('today-seeded')) { localStorage.setItem('commando.today-digest.last-look', String(at)); sessionStorage.setItem('today-seeded', '1') } }, lastLook)
  await page.goto(`${baseUrl}/#token=today-digest-fixture`)

  // The nav entry sits under Workspace with amber and purple counts.
  const nav = page.getByRole('navigation', { name: 'Commando areas' })
  const today = nav.getByRole('button', { name: /^Today/ })
  await expect(today).toHaveAccessibleName('Today, 3 need you, 1 open questions', { timeout: 60_000 })
  const order = await nav.getByRole('button').evaluateAll((buttons) => buttons.map((button) => button.querySelector('span')?.textContent))
  expect(order.slice(0, 3)).toEqual(['Workspace', 'Today', 'Panes & tiles'])
  await nav.screenshot({ path: shot('0-nav.png') })
  await today.click()
  await expect(today).toHaveAttribute('aria-current', 'page')

  const digest = page.getByRole('region', { name: 'Today' })
  const strip = digest.getByRole('group', { name: 'Filter the digest' })
  await expect(strip.getByRole('button', { name: /turns today/ })).toHaveText(/^13/)
  await expect(strip.getByRole('button', { name: /PRs opened/ })).toHaveText(/^4/)
  await expect(strip.getByRole('button', { name: /PRs now merged/ })).toHaveText(/^1/)
  await expect(digest.getByText(/closed panes aren’t included/)).toBeVisible()
  await expect(strip.getByRole('button', { name: /need you/ })).toHaveText(/^3/)
  const needs = digest.getByRole('region', { name: 'Needs you' })
  await expect(needs.getByRole('article', { name: /:/ })).toHaveCount(3)
  await expect(needs.getByRole('article', { name: /:/ }).first()).toHaveAccessibleName('Cath requests: needs you')
  await expect(needs.getByRole('article', { name: 'DO Cost analysis: ◆ 1 question' })).toBeVisible()
  await expect(needs.getByRole('article', { name: 'iPad performance: stopped' })).toContainText('stopped')
  await expect(digest.getByRole('region', { name: 'Active' }).getByRole('article')).toHaveAccessibleName('Tournament-k: working')
  const finished = digest.getByRole('region', { name: 'Finished' })
  await expect(finished.getByRole('article')).toHaveCount(3)
  await expect(finished.getByRole('article').first()).toContainText('#267 merged')
  await expect(digest.getByText('Yesterday: deployed fitliness-database')).toHaveCount(0)
  await page.mouse.move(0, 0)
  await page.screenshot({ path: shot('1-today.png') })

  // Expanding lists the session's turns in the Recap's format.
  const costCard = needs.getByRole('article', { name: /^DO Cost analysis/ })
  await costCard.getByRole('button', { name: /^DO Cost analysis/ }).click()
  const turns = costCard.getByLabel('Turns in DO Cost analysis')
  await expect(turns.getByRole('article')).toHaveCount(4)
  await expect(turns.getByRole('article').first()).toHaveAccessibleName(/^Waiting on you: PR #33201 is green/)
  await expect(turns.getByRole('article').nth(1).getByRole('button', { name: '#33201 opened' })).toBeVisible()
  await expect(turns.getByRole('button', { name: '1 earlier turn · show' })).toBeVisible()
  await page.mouse.move(0, 0)
  await page.screenshot({ path: shot('2-expanded.png') })
  await costCard.screenshot({ path: shot('2b-expanded-card.png') })

  // The question is answered in place and goes to that chat as an ask answer.
  const questions = costCard.getByRole('group', { name: 'Questions from DO Cost analysis' })
  await questions.getByRole('button', { name: 'Rebuild now (recommended)' }).click()
  await expect(questions.getByRole('status')).toHaveText('Sent “Rebuild now”')
  await costCard.screenshot({ path: shot('3-answer-sent.png') })
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({ paneId: cost.id, text: 'Re: Which design for fix #1 (event-log dedupe rows)? → Rebuild now', answersAsk: 'fix-design' })
  // Once the daemon closes it, the session no longer counts a question.
  await expect(needs.getByRole('article', { name: 'DO Cost analysis: needs you' })).toBeVisible()
  await expect(today).toHaveAccessibleName('Today, 3 need you')

  // Since last look: only what happened in the last 40 minutes, under its divider.
  const window = digest.getByRole('group', { name: 'Time window' })
  await window.getByRole('button', { name: 'Since last look' }).click()
  await expect(window.getByRole('button', { name: 'Since last look' })).toHaveAttribute('aria-pressed', 'true')
  const lookLabel = new Date(lastLook).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  await expect(digest.getByRole('separator', { name: `New since ${lookLabel}` })).toBeVisible()
  await expect(strip.getByRole('button', { name: /new turns/ })).toHaveText(/^6/)
  await expect(digest.getByRole('region', { name: 'Finished' }).getByRole('article')).toHaveCount(1)
  await expect(needs.getByRole('article', { name: /^iPad performance/ })).toContainText('no new turns')
  await page.mouse.move(0, 0)
  await page.screenshot({ path: shot('4-since-last-look.png') })

  // Open pane jumps to it in Workspace.
  await needs.getByRole('article', { name: /^Cath requests/ }).hover()
  await needs.getByRole('article', { name: /^Cath requests/ }).getByRole('button', { name: 'Open pane' }).click()
  await expect(nav.getByRole('button', { name: 'Workspace' })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.workspace-context h1[title^="Window"]')).toHaveText('Cath requests')
  expect(errors).toEqual([])
})
