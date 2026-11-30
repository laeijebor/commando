import { describe, expect, it } from 'vitest'

import type { ChatItem } from '../../shared/agent-chat'
import { deriveTimelineRows, mergeActivityRows } from '../../shared/chat-timeline'
import type { TurnRecord } from '../../shared/turn-recap'
import { conversationRecords, mergeTurnRecords, recordsByChatTurn, turnCardRows } from './turnCards'

const base = (id: string, turnId: string, createdAt: number) => ({ id, turnId, status: 'completed' as const, createdAt, updatedAt: createdAt })
const user = (id: string, turnId: string, at: number, text = id): ChatItem => ({ ...base(id, turnId, at), kind: 'user_message', text })
const reply = (id: string, turnId: string, at: number, extra: Partial<ChatItem> = {}): ChatItem => ({ ...base(id, turnId, at), kind: 'assistant_message', text: id, ...extra } as ChatItem)
const command = (id: string, turnId: string, at: number, extra: Partial<ChatItem> = {}): ChatItem => ({
  ...base(id, turnId, at), kind: 'command', command: 'npm test', output: '', ...extra,
} as ChatItem)
const record = (endedAt: number, fields: Partial<TurnRecord> = {}): TurnRecord => ({
  targetId: 'target', paneId: '%1', turnKey: String(endedAt), outcome: `Ended at ${endedAt}`, outcomeSource: 'model', kind: 'done', endedAt, ...fields,
})
const keys = (matched: Map<string, TurnRecord>) => Object.fromEntries([...matched].map(([turnId, value]) => [turnId, value.turnKey]))

describe('recordsByChatTurn', () => {
  const items = [
    user('u1', 't1', 100), reply('a1', 't1', 110),
    user('u2', 't2', 200), command('c2', 't2', 210), reply('a2', 't2', 220),
    user('u3', 't3', 300), reply('a3', 't3', 310),
  ]

  it('gives each record the newest turn that had started when it ended', () => {
    expect(keys(recordsByChatTurn(items, [record(230), record(120), record(320)]))).toEqual({ t1: '120', t2: '230', t3: '320' })
  })

  it('leaves turns without a record, and records older than the loaded turns, without a card', () => {
    expect(keys(recordsByChatTurn(items, [record(50), record(230)]))).toEqual({ t2: '230' })
  })

  it('matches a record by the chat turn it names, whatever the times say', () => {
    // A resumed host stamped every item at 900, after all of these records ended.
    const resumed = items.map((item) => ({ ...item, createdAt: 900, updatedAt: 900 }))
    const named = [record(120, { turnId: 't1' }), record(230, { turnId: 't2' }), record(320, { turnId: 't3' })]
    expect(keys(recordsByChatTurn(resumed, named))).toEqual({ t1: '120', t2: '230', t3: '320' })
    // By time alone every record would land nowhere.
    expect(recordsByChatTurn(resumed, named.map(({ turnId: _turnId, ...rest }) => rest)).size).toBe(0)
  })

  it("places a Cursor record by time, since Cursor's turn ids restart with the host", () => {
    // A new host's first turn reuses `turn-1`; the old record must not land on it.
    const cursor = { agentSession: { provider: 'cursor' as const, id: 'conv-cursor' } }
    const fresh = [user('u9', 'turn-1', 1000), reply('a9', 'turn-1', 1010)]
    expect(keys(recordsByChatTurn([...items, ...fresh], [record(230, { ...cursor, turnId: 'turn-1' })]))).toEqual({ t2: '230' })
  })

  it("gives a record naming a turn that isn't loaded no card, rather than guessing by time", () => {
    expect(keys(recordsByChatTurn(items, [record(230, { turnId: 'gone' })]))).toEqual({})
  })

  it('keeps a card on a turn that finished once and is working again', () => {
    // The agent settled at 305, then a background job woke it in the same turn.
    expect(keys(recordsByChatTurn(items, [record(230), record(305, { turnId: 't3' })]))).toEqual({ t2: '230', t3: '305' })
  })

  it('merges the records that end in one chat turn into one card keyed by the first', () => {
    const merged = recordsByChatTurn(items, [record(320, { turnId: 't3', tools: 2 }), record(340, { turnId: 't3', tools: 3 })]).get('t3')
    expect(merged).toMatchObject({ turnKey: '320', endedAt: 340, outcome: 'Ended at 340', tools: 5 })
  })

  it("ignores subagent items and tile-event cards when finding where turns start", () => {
    const withExtras: ChatItem[] = [
      user('u1', 't1', 100), reply('a1', 't1', 110),
      // A subagent's item carries a turn id of its own creation time; it starts nothing.
      command('sub', 'sub-turn', 150, { parentToolUseId: 'agent-1' }),
      { ...user('tile-event-1', 'tile-turn-1', 160, ''), tileEvents: [{ id: '1' }] } as unknown as ChatItem,
      user('u2', 't2', 200), reply('a2', 't2', 210),
    ]
    expect(keys(recordsByChatTurn(withExtras, [record(170), record(220)]))).toEqual({ t1: '170', t2: '220' })
  })

  it('is empty without records', () => {
    expect(recordsByChatTurn(items, undefined).size).toBe(0)
    expect(recordsByChatTurn(items, []).size).toBe(0)
  })
})

describe('turnCardRows', () => {
  it("puts the card after the turn's last agent row, past a tile card the user sent after it", () => {
    const items: ChatItem[] = [
      user('u1', 't1', 100), command('c1', 't1', 105), reply('a1', 't1', 110), command('c1b', 't1', 115),
      { ...user('tile-event-x', 't1', 120, ''), tileEvents: [{ id: 'x' }] } as unknown as ChatItem,
      user('u2', 't2', 200), reply('a2', 't2', 210),
    ]
    const rows = mergeActivityRows(deriveTimelineRows(items))
    const first = record(130), second = record(220)
    const cards = turnCardRows(rows, new Map([['t1', first], ['t2', second]]))
    // Rows: u1, activity(c1), a1, activity(c1b), tile card, u2, a2.
    expect([...cards]).toEqual([[3, first], [6, second]])
  })

  it("falls back to the turn's last row when the agent left none", () => {
    const rows = mergeActivityRows(deriveTimelineRows([user('u1', 't1', 100)]))
    const only = record(110)
    expect([...turnCardRows(rows, new Map([['t1', only]]))]).toEqual([[0, only]])
  })
})

describe('conversationRecords', () => {
  const mine = record(100, { agentSession: { provider: 'claude', id: 'conv-2' } })
  const earlier = record(50, { agentSession: { provider: 'claude', id: 'conv-1' } })
  const otherProvider = record(60, { agentSession: { provider: 'codex', id: 'conv-2' } })
  const unnamed = record(40)

  it("keeps only the current conversation's records, and older ones that name none", () => {
    expect(conversationRecords([mine, earlier, otherProvider, unnamed], { provider: 'claude', sessionId: 'conv-2' })).toEqual([mine, unnamed])
  })

  it('shows none that name a conversation until the chat has one', () => {
    expect(conversationRecords([mine, unnamed], { provider: 'claude' })).toEqual([unnamed])
  })

  it('keeps the same list when nothing is filtered, so the timeline can skip work', () => {
    const list = [mine, unnamed]
    expect(conversationRecords(list, { provider: 'claude', sessionId: 'conv-2' })).toBe(list)
  })
})

describe('mergeTurnRecords', () => {
  const first = record(100, {
    prompt: 'Run the slow suite', startedAt: 10, tools: 4, turnId: 't1', outcome: 'Started the slow suite in the background',
    files: { count: 3, additions: 10, deletions: 2, paths: [{ path: 'a.ts', additions: 6, deletions: 1 }, { path: 'b.ts', additions: 4, deletions: 1 }] },
    checks: [{ label: 'tests', status: 'running' }, { label: 'typecheck', status: 'passed' }],
    prs: [{ repo: 'acme/app', number: 7, relation: 'created' }], tiles: [{ id: 'w-1', title: 'Mock', kind: 'canvas' }],
    screenshots: [{ folderId: '0123456789abcdef', topic: 'Login', imageCount: 2 }], asks: [{ key: 'k1', question: 'Ship it?' }],
  })
  const second = record(200, {
    startedAt: 150, tools: 2, turnId: 't1', kind: 'needs_you', outcome: 'The slow suite passed; one flaky test retried',
    files: { count: 2, additions: 5, deletions: 0, paths: [{ path: 'a.ts', additions: 2, deletions: 0 }, { path: 'c.ts', additions: 3, deletions: 0 }] },
    checks: [{ label: 'tests', status: 'passed' }, { label: 'e2e', status: 'failed' }],
    prs: [{ repo: 'acme/app', number: 7, relation: 'pushed' }, { repo: 'acme/app', number: 8, relation: 'commented' }],
    screenshots: [{ folderId: '0123456789abcdef', topic: 'Login', imageCount: 5 }], asks: [{ key: 'k2', question: 'Retry the flake?' }],
  })

  it('adds up the work, joins the lists and leads with the newest outcome', () => {
    expect(mergeTurnRecords([first, second])).toEqual({
      targetId: 'target', paneId: '%1', turnKey: '100', turnId: 't1', outcomeSource: 'model',
      outcome: 'The slow suite passed; one flaky test retried', kind: 'needs_you',
      prompt: 'Run the slow suite', startedAt: 10, endedAt: 200, tools: 6,
      // a.ts is counted once; one file of the first part was never listed.
      files: { count: 4, additions: 15, deletions: 2, paths: [
        { path: 'a.ts', additions: 8, deletions: 1 }, { path: 'b.ts', additions: 4, deletions: 1 }, { path: 'c.ts', additions: 3, deletions: 0 },
      ] },
      checks: [{ label: 'tests', status: 'passed' }, { label: 'typecheck', status: 'passed' }, { label: 'e2e', status: 'failed' }],
      prs: [{ repo: 'acme/app', number: 7, relation: 'created' }, { repo: 'acme/app', number: 8, relation: 'commented' }],
      tiles: [{ id: 'w-1', title: 'Mock', kind: 'canvas' }],
      screenshots: [{ folderId: '0123456789abcdef', topic: 'Login', imageCount: 5 }],
      asks: [{ key: 'k1', question: 'Ship it?' }, { key: 'k2', question: 'Retry the flake?' }],
    })
  })

  it('returns the same object for the same parts, and a lone record as itself', () => {
    expect(mergeTurnRecords([first, second])).toBe(mergeTurnRecords([first, second]))
    expect(mergeTurnRecords([second])).toBe(second)
  })
})
