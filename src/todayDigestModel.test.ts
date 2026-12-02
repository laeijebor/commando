// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStatus, SessionAsk, SessionBrief, TmuxPane } from '../shared/protocol'
import type { TurnRecord } from '../shared/turn-recap'
import {
  aggregateTurnDetails, buildTodayDigest, digestDuration, digestWindowStart, matchesDigestFilter, startOfLocalDay,
  storeDigestLastLook, storedDigestLastLook, todayAttention, withMergedPrs, type DigestInput,
} from './todayDigestModel'
import { turnRecordsByTarget } from './turnRecapItems'

// 2 Dec 2026, 14:00 local time.
const NOW = new Date(2026, 11, 2, 14, 0).getTime()
const MIDNIGHT = new Date(2026, 11, 2, 0, 0).getTime()
const at = (hours: number, minutes = 0, day = 2) => new Date(2026, 11, day, hours, minutes).getTime()

const pane = (index: number, fields: Partial<TmuxPane> = {}): TmuxPane => ({
  id: `%${index}`, targetId: `target-${index}`, index: 0, windowId: `@${index}`, sessionId: `$${index}`, title: `pane ${index}`, command: 'claude',
  path: '/tmp', active: false, dead: false, width: 80, height: 24, cursorX: 0, cursorY: 0, alternateSavedX: 0, alternateSavedY: 0,
  alternateOn: false, cursorVisible: true, cursorShape: 'block', cursorBlinking: false, scrollRegionUpper: 0, scrollRegionLower: 23,
  wrapFlag: false, originFlag: false, insertFlag: false, keypadFlag: false, keypadCursorFlag: false, mouseAnyFlag: false, mouseSgrFlag: false, paneTabs: [],
  ...fields,
} as TmuxPane)
const turn = (index: number, turnKey: string, endedAt: number, fields: Partial<TurnRecord> = {}): TurnRecord => ({
  targetId: `target-${index}`, paneId: `%${index}`, turnKey, outcome: `Outcome ${turnKey}`, outcomeSource: 'model', kind: 'done', endedAt, ...fields,
})
const brief = (index: number, fields: Partial<SessionBrief> = {}): SessionBrief => ({
  paneId: `%${index}`, targetId: `target-${index}`, sessionId: `$${index}`, sessionName: `session ${index}`, state: 'done',
  headline: `Headline ${index}`, headlineSource: 'hook', updates: [], updatedAt: NOW, ...fields,
})
const status = (index: number, kind: AgentStatus['status'], fields: Partial<AgentStatus> = {}): AgentStatus => ({
  paneId: `%${index}`, provider: 'claude', status: kind, summary: `Status ${index}`, source: 'hook', confidence: 'high', reason: 'hook', updatedAt: NOW, ...fields,
})
/** The agent settled when `turn` ended, so that turn is its latest. */
const settled = (index: number, endedAt: number) => status(index, 'done', { settledAt: endedAt })
const ask = (key: string, askedAt: number, fields: Partial<SessionAsk> = {}): SessionAsk => ({ key, question: `Question ${key}?`, options: ['Yes', 'No'], askedAt, ...fields })

const input = (fields: Partial<DigestInput> & { turns?: TurnRecord[]; count?: number }): DigestInput => {
  const count = fields.count ?? 6
  const panes = fields.panes ?? Array.from({ length: count }, (_, index) => pane(index + 1))
  return {
    records: fields.records ?? turnRecordsByTarget(fields.turns ?? []),
    briefs: fields.briefs ?? {},
    statuses: fields.statuses ?? {},
    panes,
    sessions: fields.sessions ?? panes.map((entry) => ({ id: entry.sessionId, name: `session ${entry.id.slice(1)}`, attached: false, activeWindowId: null, windowIds: [] })),
    since: fields.since ?? MIDNIGHT,
    ...(fields.isMerged ? { isMerged: fields.isMerged } : {}),
  }
}
const names = (digest: ReturnType<typeof buildTodayDigest>) => Object.fromEntries(digest.groups.map((group) => [group.id, group.sessions.map((session) => session.name)]))

describe('time windows', () => {
  it('Today starts at local midnight', () => {
    expect(startOfLocalDay(NOW)).toBe(MIDNIGHT)
    expect(digestWindowStart('today', NOW, at(9))).toBe(MIDNIGHT)
    // Just after midnight, yesterday evening is already outside.
    expect(digestWindowStart('today', at(0, 5))).toBe(MIDNIGHT)
    expect(digestWindowStart('today', at(23, 59, 1))).toBe(new Date(2026, 11, 1).getTime())
  })
  it('Since last look starts at the last look, or midnight without one, never in the future', () => {
    expect(digestWindowStart('since_last_look', NOW, at(18, 40, 1))).toBe(at(18, 40, 1))
    expect(digestWindowStart('since_last_look', NOW, at(9))).toBe(at(9))
    expect(digestWindowStart('since_last_look', NOW, null)).toBe(MIDNIGHT)
    expect(digestWindowStart('since_last_look', NOW, NOW + 60_000)).toBe(NOW)
  })
  it('keeps turns ending at or after the start and drops last night’s', () => {
    const digest = buildTodayDigest(input({ count: 1, turns: [turn(1, 'late', at(23, 50, 1)), turn(1, 'early', at(0, 30)), turn(1, 'edge', MIDNIGHT)] }))
    expect(digest.groups[2]!.sessions[0]!.turns.map((entry) => entry.turnKey)).toEqual(['early', 'edge'])
    expect(digest.counts.turns).toBe(2)
  })
  it('a finished session with nothing since the last look drops out; one waiting on you stays', () => {
    const turns = [turn(1, 'a', at(9)), turn(2, 'b', at(10), { kind: 'needs_you' }), turn(3, 'c', at(13))]
    const digest = buildTodayDigest(input({ count: 3, turns, since: at(12), statuses: { '%2': settled(2, at(10)) } }))
    expect(names(digest)).toEqual({ needs: ['session 2'], active: [], done: ['session 3'] })
    expect(digest.groups[0]!.sessions[0]!.turns).toEqual([])
    expect(digest.counts.turns).toBe(1)
  })
  it('stores the last look per host', () => {
    storeDigestLastLook(at(9))
    storeDigestLastLook(at(10), 'mini')
    expect(storedDigestLastLook()).toBe(at(9))
    expect(storedDigestLastLook('mini')).toBe(at(10))
    window.localStorage.setItem('commando.today-digest.last-look', 'nonsense')
    expect(storedDigestLastLook()).toBeNull()
  })
  afterEach(() => window.localStorage.clear())
})

describe('grouping and sorting', () => {
  const turns = [
    turn(1, 'one', at(13, 50), { kind: 'needs_you' }),
    turn(2, 'two', at(9)),
    turn(3, 'three', at(11), { kind: 'stalled' }),
    turn(4, 'four', at(12)),
    turn(5, 'five', at(13)),
    turn(6, 'six', at(10)),
  ]
  const digest = buildTodayDigest(input({
    turns,
    briefs: { '%2': brief(2, { asks: [ask('q', at(8, 30))] }) },
    statuses: { '%1': settled(1, at(13, 50)), '%3': settled(3, at(11)), '%4': status(4, 'working', { summary: 'Running the e2e suite', updatedAt: at(13, 59) }), '%5': status(5, 'done'), '%6': status(6, 'needs_input') },
  }))
  it('puts open asks, needs-you, permission prompts and stopped turns in Needs you, newest wait first', () => {
    expect(names(digest).needs).toEqual(['session 6', 'session 1', 'session 3', 'session 2'])
    expect(digest.groups[0]!.sessions.map((session) => session.state)).toEqual(['needs', 'needs', 'stalled', 'ask'])
    // An open ask waits from when it was asked, not from the turn before it.
    expect(digest.groups[0]!.sessions.map((session) => session.waitingSince)).toEqual([NOW, at(13, 50), at(11), at(8, 30)])
  })
  it('an ask raised mid-turn waits from its own time, the earliest open one', () => {
    const digest = buildTodayDigest(input({ count: 1, turns: [turn(1, 'a', at(9))], briefs: { '%1': brief(1, { asks: [ask('late', at(13, 58)), ask('early', at(13, 30))] }) } }))
    expect(digest.groups[0]!.sessions[0]!.waitingSince).toBe(at(13, 30))
  })
  it('trusts a turn’s needs-you or stop only while it is the agent’s latest settle, like Commander', () => {
    const turns = [turn(1, 'a', at(9), { kind: 'needs_you' }), turn(2, 'b', at(9), { kind: 'stalled' }), turn(3, 'c', at(9), { kind: 'needs_you' })]
    const digest = buildTodayDigest(input({ count: 3, turns, statuses: {
      // Settled again later without a new record; never settled; settled with this turn's recap.
      '%1': settled(1, at(12)), '%3': status(3, 'done', { details: { recap: { completedAt: at(9) } } as never }),
    } }))
    expect(names(digest)).toEqual({ needs: ['session 3'], active: [], done: ['session 1', 'session 2'] })
    expect(todayAttention(input({ count: 3, turns, statuses: { '%1': settled(1, at(12)) } }))).toEqual({ needYou: 0, questions: 0 })
    // A failed agent counts as stopped whatever its records say.
    expect(buildTodayDigest(input({ count: 1, turns: [turn(1, 'x', at(9))], statuses: { '%1': status(1, 'failed') } })).groups[0]!.sessions[0]!.state).toBe('stalled')
  })
  it('the nav badge agrees with the page', () => {
    expect(todayAttention(input({ turns, briefs: { '%2': brief(2, { asks: [ask('q', at(8, 30))] }) },
      statuses: { '%1': settled(1, at(13, 50)), '%3': settled(3, at(11)), '%6': status(6, 'needs_input') } })))
      .toEqual({ needYou: digest.counts.needYou, questions: digest.counts.questions })
  })
  it('a permission prompt mid-turn waits from when it came up, with the live line', () => {
    const paused = digest.groups[0]!.sessions[0]!
    expect(paused.outcome).toBe('Status 6')
    const answered = buildTodayDigest(input({ count: 1, turns: [turn(1, 'n', at(13))], statuses: { '%1': status(1, 'needs_input', { updatedAt: at(12) }) } }))
    expect(answered.groups[0]!.sessions[0]).toMatchObject({ waitingSince: at(13), outcome: 'Outcome n' })
  })
  it('working sessions are Active with their live line; the rest Finished, newest first', () => {
    expect(names(digest).active).toEqual(['session 4'])
    expect(digest.groups[1]!.sessions[0]!.outcome).toBe('Running the e2e suite')
    expect(names(digest).done).toEqual(['session 5'])
    expect(digest.groups[2]!.sessions[0]!.outcome).toBe('Outcome five')
  })
  it('a working agent wins over its previous turn needing you, an open ask over working', () => {
    const working = buildTodayDigest(input({ count: 2, turns: [turn(1, 'n', at(9), { kind: 'needs_you' }), turn(2, 'm', at(9))],
      statuses: { '%1': status(1, 'working', { settledAt: at(9) }), '%2': status(2, 'working') }, briefs: { '%2': brief(2, { asks: [ask('k', at(9))] }) } }))
    expect(working.groups.map((group) => group.sessions.map((session) => session.state))).toEqual([['ask'], ['working'], []])
  })
  it('an exited agent no longer waits on you', () => {
    const digest = buildTodayDigest(input({ count: 1, turns: [turn(1, 'n', at(9), { kind: 'needs_you' })], briefs: { '%1': brief(1, { agentSessionEnded: true }) }, statuses: { '%1': settled(1, at(9)) } }))
    expect(names(digest)).toEqual({ needs: [], active: [], done: ['session 1'] })
  })
  it('skips empty panes and a brief left by another pane with the same id', () => {
    const digest = buildTodayDigest(input({ panes: [pane(1, { empty: true }), pane(2)], turns: [turn(1, 'a', at(9)), turn(2, 'b', at(9))],
      briefs: { '%2': brief(2, { targetId: 'old-target', asks: [ask('stale', at(8))] }) } }))
    expect(names(digest)).toEqual({ needs: [], active: [], done: ['session 2'] })
  })
})

describe('conversations', () => {
  const current = { provider: 'claude' as const, id: 'current-session' }
  const earlier = { provider: 'claude' as const, id: 'earlier-session' }
  const pr = { repo: 'acme/app', number: 4, relation: 'created' as const }
  it('counts every conversation’s turns in the window: a /clear keeps the morning’s work', () => {
    const digest = buildTodayDigest(input({ count: 1,
      turns: [turn(1, 'old', at(9), { agentSession: earlier, prs: [pr] }), turn(1, 'new', at(11), { agentSession: current })],
      briefs: { '%1': brief(1, { agentSession: current, earlierSessions: [{ agentSession: earlier, headline: 'Earlier', endedAt: at(10), updates: [] } as never] }) } }))
    const session = digest.groups[2]!.sessions[0]!
    expect(session.turns.map((entry) => entry.turnKey)).toEqual(['new', 'old'])
    expect(session.latest?.turnKey).toBe('new')
    expect(digest.counts).toMatchObject({ turns: 2, prsOpened: 1 })
  })
  it('only the current conversation decides what the pane needs: an earlier one’s question is over', () => {
    const digest = buildTodayDigest(input({ count: 1,
      turns: [turn(1, 'old', at(9), { agentSession: earlier, kind: 'needs_you', prs: [pr] })],
      briefs: { '%1': brief(1, { agentSession: { provider: 'claude', id: 'fresh-session' } }) }, statuses: { '%1': settled(1, at(9)) } }))
    expect(names(digest)).toEqual({ needs: [], active: [], done: ['session 1'] })
    expect(digest.groups[2]!.sessions[0]).toMatchObject({ outcome: 'Outcome old', outcomeAt: at(9) })
    expect(digest.groups[2]!.sessions[0]!.latest).toBeUndefined()
  })
})

describe('counts and chips', () => {
  const pr = (number: number, relation: 'created' | 'pushed' | 'commented') => ({ repo: 'Acme/App', number, relation })
  const turns = [
    turn(1, 'b', at(12), { prs: [pr(2, 'pushed'), pr(1, 'commented')], checks: [{ label: 'tests', status: 'passed' }], files: { count: 1, additions: 3, deletions: 1, paths: [{ path: 'a.ts', additions: 3, deletions: 1 }] } }),
    turn(1, 'a', at(10), { prs: [pr(1, 'created')], checks: [{ label: 'tests', status: 'failed' }, { label: 'lint', status: 'passed' }], files: { count: 2, additions: 5, deletions: 0, paths: [{ path: 'a.ts', additions: 2, deletions: 0 }, { path: 'b.ts', additions: 3, deletions: 0 }] } }),
    turn(2, 'c', at(11), { prs: [pr(1, 'pushed'), pr(3, 'created')] }),
    turn(3, 'd', at(9, 30), { kind: 'needs_you', prs: [pr(9, 'commented')] }),
  ]
  // #9 was only commented on, so its merge isn't this window's work.
  const digest = buildTodayDigest(input({ count: 3, turns, isMerged: (_pane, repo, number) => repo === 'Acme/App' && (number === 2 || number === 9),
    briefs: { '%3': brief(3, { asks: [ask('x', at(9)), ask('y', at(9, 10))] }) } }))
  it('counts turns, sessions, PRs opened and merged once each, needs-you and open questions', () => {
    expect(digest.counts).toEqual({ turns: 4, sessions: 3, prsOpened: 2, prsMerged: 1, needYou: 1, questions: 2 })
  })
  it('folds a session’s turns into one chip set', () => {
    const session = digest.groups[2]!.sessions.find((entry) => entry.paneId === '%1')!
    expect(session.chips.prs).toEqual([pr(2, 'pushed'), pr(1, 'created')])
    expect(session.chips.checks).toEqual([{ label: 'tests', status: 'passed' }, { label: 'lint', status: 'passed' }])
    expect(session.chips.files).toEqual({ count: 2, additions: 8, deletions: 1, paths: [{ path: 'a.ts', additions: 5, deletions: 1 }, { path: 'b.ts', additions: 3, deletions: 0 }] })
    expect(session.prsOpened).toEqual(['acme/app#1'])
    expect(session.prsMerged).toEqual(['acme/app#2'])
  })
  it('counts only PRs opened or pushed to as merged, and marks them later from the PR lists', () => {
    const unmarked = buildTodayDigest(input({ count: 3, turns }))
    expect(unmarked.counts.prsMerged).toBe(0)
    expect(unmarked.groups[2]!.sessions.find((entry) => entry.paneId === '%1')!.prsWorked).toEqual([{ repo: 'Acme/App', number: 2 }, { repo: 'Acme/App', number: 1 }])
    const marked = withMergedPrs(unmarked, (_pane, _repo, number) => number === 3 || number === 9)
    expect(marked.counts.prsMerged).toBe(1)
    expect(marked.groups.flatMap((group) => group.sessions).flatMap((session) => session.prsMerged)).toEqual(['acme/app#3'])
  })
  it('sums file totals when a turn did not name its files, and lists open asks as a chip', () => {
    expect(aggregateTurnDetails([turn(1, 'x', 1, { files: { count: 2, additions: 1, deletions: 1 } }), turn(1, 'y', 0, { files: { count: 1, additions: 1, deletions: 0, paths: [{ path: 'a', additions: 1, deletions: 0 }] } })], [ask('k', 1)]))
      .toEqual({ files: { count: 3, additions: 2, deletions: 1 }, asks: [{ key: 'k', question: 'Question k?' }] })
  })
  it('filters by the strip’s stats', () => {
    const all = digest.groups.flatMap((group) => group.sessions)
    expect(all.filter((session) => matchesDigestFilter(session, 'needs')).map((session) => session.paneId)).toEqual(['%3'])
    expect(all.filter((session) => matchesDigestFilter(session, 'asks')).map((session) => session.paneId)).toEqual(['%3'])
    expect(all.filter((session) => matchesDigestFilter(session, 'prs_opened')).map((session) => session.paneId).sort()).toEqual(['%1', '%2'])
    expect(all.filter((session) => matchesDigestFilter(session, 'prs_merged')).map((session) => session.paneId)).toEqual(['%1'])
    expect(all.filter((session) => matchesDigestFilter(session, null))).toHaveLength(3)
  })
})

it('formats waits', () => {
  expect([20_000, 6 * 60_000, 60 * 60_000, (5 * 60 + 51) * 60_000, 26 * 3_600_000, 48 * 3_600_000].map(digestDuration))
    .toEqual(['now', '6m', '1h', '5h 51m', '1d 2h', '2d'])
})
