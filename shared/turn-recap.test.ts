import { describe, expect, it } from 'vitest'
import { boundTurnDetails, clipLine, firstSentence, parseTurnRecord, type TurnRecord } from './turn-recap.js'

const record: TurnRecord = {
  targetId: 'target', paneId: '%3', turnKey: '1700', outcome: 'Merged #248', outcomeSource: 'model', kind: 'done',
  prompt: 'Merge it please', startedAt: 1000, endedAt: 1700, tools: 9,
  files: { count: 1, additions: 3, deletions: 1, paths: [{ path: 'src/a.ts', additions: 3, deletions: 1 }] },
  checks: [{ label: 'tests', status: 'passed' }], prs: [{ repo: 'acme/app', number: 248, relation: 'commented' }],
  tiles: [{ id: 'w-1', title: 'Proposal', kind: 'canvas' }], screenshots: [{ folderId: '0123456789abcdef', topic: 'Login', imageCount: 4 }],
  asks: [{ key: 'pick', question: 'Which one next?' }], turnId: 'turn-0b6c7f2e-1d1e-4c55-9a43-5d7e3c2b1a00',
}

describe('firstSentence', () => {
  it.each([
    ['All five PRs are merged. Then I promoted next.', 'All five PRs are merged.'],
    ['## Done\nRest', 'Done'],
    ['\n\n- Fixed the e.g. case in v1.2 today', 'Fixed the e.g. case in v1.2 today'],
    ['Is it done? Yes', 'Is it done?'],
    ['', ''],
  ])('%j → %j', (input, expected) => expect(firstSentence(input)).toBe(expected))
  it('clips long lines at a word with an ellipsis', () => {
    const clipped = firstSentence('word '.repeat(60))
    expect(clipped.length).toBeLessThanOrEqual(160)
    expect(clipped.endsWith('word…')).toBe(true)
    expect(clipLine('a\u0007b\n c', 20)).toBe('a b c')
  })
})

describe('parseTurnRecord', () => {
  it('round-trips a full record and a minimal one', () => {
    expect(parseTurnRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
    const minimal = { targetId: 't', paneId: '%1', turnKey: '1', outcome: 'Done', outcomeSource: 'fallback', kind: 'stalled', endedAt: 1 }
    expect(parseTurnRecord(minimal)).toEqual(minimal)
  })
  it.each([
    ['a long outcome', { outcome: 'x'.repeat(161) }],
    ['a bad kind', { kind: 'waiting' }],
    ['a bad pane id', { paneId: '3' }],
    ['a control character', { prompt: 'a\u0001b' }],
    ['too many checks', { checks: Array.from({ length: 9 }, () => ({ label: 'x', status: 'passed' })) }],
    ['a bad PR repo', { prs: [{ repo: 'nope', number: 1, relation: 'created' }] }],
    ['a bad tile kind', { tiles: [{ id: 'w', title: 'x', kind: 'iframe' }] }],
    ['a bad screenshot folder', { screenshots: [{ folderId: 'xyz', topic: 'x', imageCount: 1 }] }],
    ['negative counts', { files: { count: -1, additions: 0, deletions: 0 } }],
    ['a turn id with spaces', { turnId: 'turn 1' }],
    ['an overlong turn id', { turnId: 't'.repeat(129) }],
    ['a non-string turn id', { turnId: 7 }],
  ])('rejects %s', (_name, patch) => expect(parseTurnRecord({ ...record, ...patch })).toBeNull())
})

describe('boundTurnDetails', () => {
  it('clips strings, caps lists and drops empty ones', () => {
    const bounded = boundTurnDetails({
      prompt: `Please\n${'look '.repeat(80)}`, tools: 0, files: { count: 0, additions: 0, deletions: 0 },
      checks: Array.from({ length: 12 }, (_, index) => ({ label: `check ${index}`, status: 'passed' as const })),
      prs: [], asks: [{ key: 'k', question: 'q'.repeat(400) }],
    })
    expect(bounded.prompt!.length).toBeLessThanOrEqual(240)
    expect(bounded.prompt!.startsWith('Please look')).toBe(true)
    expect(bounded.checks).toHaveLength(8)
    expect(bounded.asks![0]!.question.length).toBe(240)
    expect(bounded).not.toHaveProperty('tools')
    expect(boundTurnDetails({ turnId: 'turn-1' }).turnId).toBe('turn-1')
    expect(boundTurnDetails({ turnId: 'turn\n1' })).not.toHaveProperty('turnId')
    expect(bounded).not.toHaveProperty('files')
    expect(bounded).not.toHaveProperty('prs')
    expect(parseTurnRecord({ ...record, ...bounded, files: undefined, prs: undefined, tools: undefined, tiles: undefined, screenshots: undefined })).not.toBeNull()
  })
})

describe('turn conversations', () => {
  it('keeps real conversation ids only and rejects a malformed one', async () => {
    const { turnAgentSession } = await import('./turn-recap.js')
    expect(turnAgentSession('claude', 'd227943a-841a-4dfa')).toEqual({ provider: 'claude', id: 'd227943a-841a-4dfa' })
    expect(turnAgentSession('codex', 'codex:%3')).toBeUndefined()
    expect(turnAgentSession('unknown', 'session-1234')).toBeUndefined()
    expect(parseTurnRecord({ ...record, agentSession: { provider: 'claude', id: 'session-1234' } })?.agentSession).toEqual({ provider: 'claude', id: 'session-1234' })
    expect(parseTurnRecord({ ...record, agentSession: { provider: 'claude', id: 'x' } })).toBeNull()
  })
  it('keeps a long path\'s file name', () => {
    const path = `/Users/me/${'deep/'.repeat(60)}ResourceChip.tsx`
    const [file] = boundTurnDetails({ files: { count: 1, additions: 1, deletions: 0, paths: [{ path, additions: 1, deletions: 0 }] } }).files!.paths!
    expect(file!.path.length).toBe(160)
    expect(file!.path.startsWith('…')).toBe(true)
    expect(file!.path.endsWith('/ResourceChip.tsx')).toBe(true)
  })
})
