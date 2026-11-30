import { describe, expect, it } from 'vitest'
import type { SessionBriefUpdate } from '../shared/protocol'
import type { TurnRecord } from '../shared/turn-recap'
import { buildRecap, recapDay, turnRecordsByTarget, upsertTurnRecord, type RecapItem } from './turnRecapItems'

// Times are in seconds here; the fixtures turn them into the daemon's milliseconds.
const record = (turnKey: string, endedAt: number, fields: Partial<TurnRecord> = {}): TurnRecord => ({
  targetId: 'target', paneId: '%1', turnKey, outcome: `Outcome ${turnKey}`, outcomeSource: 'model', kind: 'done', ...fields,
  endedAt: endedAt * 1000, ...(fields.startedAt !== undefined ? { startedAt: fields.startedAt * 1000 } : {}),
})
let id = 0
const update = (createdAt: number, text: string, fields: Partial<SessionBriefUpdate> = {}): SessionBriefUpdate => ({
  id: `u${++id}`, paneId: '%1', kind: 'note', text, source: 'hook', ...fields, createdAt: createdAt * 1000,
})
const summary = (items: RecapItem[]) => items.map((item) => item.kind === 'turn'
  ? { turn: item.turn.key, status: item.turn.status, prompt: item.turn.prompt, events: item.turn.events.map((event) => event.text), notes: item.turn.notes.map((note) => note.text) }
  : { row: item.update.text })

describe('buildRecap', () => {
  const records = [record('100', 100, { startedAt: 60, prompt: 'Fix the tests' }), record('200', 200, { startedAt: 150 })]
  const updates = [
    update(10, 'From before the history'),
    update(60, 'Fix the tests', { author: 'user' }),
    update(70, 'tests: running', { kind: 'check' }),
    update(90, 'tests: passed', { kind: 'check' }),
    update(95, 'Chose the smaller fix', { kind: 'decision', source: 'agent' }),
    update(150, 'Now ship it', { author: 'user' }),
    update(180, 'Task completed: ship', { kind: 'check' }),
    update(210, 'Outcome 200'),
  ]
  it('folds lifecycle rows into their turns, keeps agent posts visible and older rows on their own', () => {
    expect(summary(buildRecap({ records, updates, state: 'done', headline: 'Idle' }))).toEqual([
      { turn: '200', status: 'done', prompt: 'Now ship it', events: ['Outcome 200', 'Task completed: ship', 'Now ship it'], notes: [] },
      { turn: '100', status: 'done', prompt: 'Fix the tests', events: ['tests: passed', 'tests: running', 'Fix the tests'], notes: ['Chose the smaller fix'] },
      { row: 'From before the history' },
    ])
  })
  it('puts a running turn on top from its prompt, with live check states', () => {
    const items = buildRecap({ records, headline: 'Running the e2e suite', state: 'working', updates: [
      ...updates, update(300, 'Add an e2e', { author: 'user' }), update(310, 'e2e: running', { kind: 'check' }),
      update(320, 'typecheck: passed', { kind: 'check' }), update(330, 'e2e: failed', { kind: 'check' }),
    ] })
    expect(summary(items)[0]).toEqual({ turn: 'live', status: 'running', prompt: 'Add an e2e', events: ['e2e: failed', 'typecheck: passed', 'e2e: running', 'Add an e2e'], notes: [] })
    expect(items[0]!.kind === 'turn' && items[0]!.turn.outcome).toBe('Running the e2e suite')
    expect(items[0]!.kind === 'turn' && items[0]!.turn.liveChecks).toEqual([{ label: 'e2e', status: 'failed' }, { label: 'typecheck', status: 'passed' }])
    // The wrap-up after the last turn stays with it.
    expect(summary(items)[1]).toMatchObject({ turn: '200', events: ['Outcome 200', 'Task completed: ship', 'Now ship it'] })
  })
  it('marks the latest turn waiting on the user, but not an older one or one whose ask was answered', () => {
    const asking = [record('100', 100, { kind: 'needs_you' }), record('200', 200, { asks: [{ key: 'pick', question: 'Which?' }] })]
    const statuses = (openAsks: string[], state: 'done' | 'needs_input' = 'done') => buildRecap({ records: asking, updates: [], state, headline: 'Asked', openAsks: new Set(openAsks) })
      .map((item) => item.kind === 'turn' ? item.turn.status : 'row')
    expect(statuses(['pick'])).toEqual(['waiting', 'done'])
    expect(statuses([])).toEqual(['done', 'done'])
    expect(statuses([], 'needs_input')).toEqual(['waiting', 'done', 'done'])
  })
  it('keeps every update somewhere when there are no turns yet', () => {
    expect(summary(buildRecap({ records: [], updates: updates.slice(0, 3), state: 'stale', headline: 'x' }))).toEqual([
      { row: 'tests: running' }, { row: 'Fix the tests' }, { row: 'From before the history' },
    ])
  })
  it('folds a published screenshot row into its chip', () => {
    const shots = record('100', 100, { screenshots: [{ folderId: '0123456789abcdef', topic: 'Login', imageCount: 2 }] })
    const items = buildRecap({ records: [shots], state: 'done', headline: '', updates: [
      update(90, 'Published Login · 2 images', { kind: 'screenshots', source: 'agent', screenshotFolderId: '0123456789abcdef' }),
      update(95, 'Published Other · 1 images', { kind: 'screenshots', source: 'agent', screenshotFolderId: 'fedcba9876543210' }),
    ] })
    expect(summary(items)).toEqual([{ turn: '100', status: 'done', prompt: undefined, events: ['Published Login · 2 images'], notes: ['Published Other · 1 images'] }])
  })
})

describe('turn record state', () => {
  it('groups by target newest first, revises by turn key and caps the history', () => {
    let state = turnRecordsByTarget([record('1', 1), record('2', 2), { ...record('9', 9), targetId: 'other' }])
    expect(state.target!.map((item) => item.turnKey)).toEqual(['2', '1'])
    state = upsertTurnRecord(state, { ...record('1', 1), outcome: 'Revised', outcomeSource: 'model' })
    expect(state.target!.map((item) => item.outcome)).toEqual(['Outcome 2', 'Revised'])
    for (let time = 3; time < 60; time++) state = upsertTurnRecord(state, record(String(time), time))
    expect(state.target).toHaveLength(50)
    expect(state.other).toHaveLength(1)
  })
})

it('labels days', () => {
  const now = new Date(2026, 10, 30, 12).getTime()
  expect(recapDay(new Date(2026, 10, 30, 1).getTime(), now)).toBe('Today')
  expect(recapDay(new Date(2026, 10, 29, 23).getTime(), now)).toBe('Yesterday')
  expect(recapDay(new Date(2026, 10, 27, 9).getTime(), now)).toBe('27 Nov')
  expect(recapDay(new Date(2025, 10, 27, 9).getTime(), now)).toBe('27 Nov 2025')
})
