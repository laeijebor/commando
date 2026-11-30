import { describe, expect, it } from 'vitest'

import type { ChatItem } from '../../shared/agent-chat'
import { deriveTimelineRows, mergeActivityRows } from '../../shared/chat-timeline'
import type { TurnRecord } from '../../shared/turn-recap'
import { conversationRecords, recordsByChatTurn, turnCardRows } from './turnCards'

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
    expect(keys(recordsByChatTurn(items, [record(230), record(120), record(320)], false))).toEqual({ t1: '120', t2: '230', t3: '320' })
  })

  it('leaves turns without a record, and records older than the loaded turns, without a card', () => {
    expect(keys(recordsByChatTurn(items, [record(50), record(230)], false))).toEqual({ t2: '230' })
  })

  it('never cards the running turn, nor moves its record onto an earlier turn', () => {
    // Work that settled mid-turn (then resumed) recorded a turn that is running again.
    expect(keys(recordsByChatTurn(items, [record(230), record(305)], true))).toEqual({ t2: '230' })
    expect(keys(recordsByChatTurn(items, [record(230), record(305)], false))).toEqual({ t2: '230', t3: '305' })
  })

  it('keeps the newer record when two end in one chat turn', () => {
    expect(keys(recordsByChatTurn(items, [record(320), record(340)], false))).toEqual({ t3: '340' })
  })

  it("ignores subagent items and tile-event cards when finding where turns start", () => {
    const withExtras: ChatItem[] = [
      user('u1', 't1', 100), reply('a1', 't1', 110),
      // A subagent's item carries a turn id of its own creation time; it starts nothing.
      command('sub', 'sub-turn', 150, { parentToolUseId: 'agent-1' }),
      { ...user('tile-event-1', 'tile-turn-1', 160, ''), tileEvents: [{ id: '1' }] } as unknown as ChatItem,
      user('u2', 't2', 200), reply('a2', 't2', 210),
    ]
    expect(keys(recordsByChatTurn(withExtras, [record(170), record(220)], false))).toEqual({ t1: '170', t2: '220' })
  })

  it('is empty without records', () => {
    expect(recordsByChatTurn(items, undefined, false).size).toBe(0)
    expect(recordsByChatTurn(items, [], false).size).toBe(0)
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
