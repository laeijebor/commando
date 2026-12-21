import { describe, expect, it } from 'vitest'
import type { ChatItem } from '../shared/agent-chat.js'
import type { AgentStatus, WebPane } from '../shared/protocol.js'
import { chatTurnEnding, chatTurnId, gatherTurnDetails, stableChatTurnId } from './turn-recap-details.js'

const status = (details?: Partial<AgentStatus['details']>): AgentStatus => ({
  paneId: '%4', provider: 'claude', status: 'done', summary: '', source: 'hook', confidence: 'high', reason: '', updatedAt: 100,
  details: { recentActivities: [], checks: [], ...details },
})
const item = (fields: Record<string, unknown>, createdAt: number): ChatItem => ({ id: `i${createdAt}`, turnId: 't', status: 'completed', createdAt, updatedAt: createdAt, ...fields } as ChatItem)
const pane = (fields: Partial<WebPane>): WebPane => ({
  id: 'w-1', url: 'http://127.0.0.1/mock.html', sessionId: '$1', windowId: '@1', anchorPaneId: '%4', placement: 'right',
  engine: 'webkit', openedBy: 'agent', status: 'open', createdAt: 60, ...fields,
} as WebPane)

describe('gatherTurnDetails', () => {
  it('takes a terminal turn\'s totals and final check states from its hook status', () => {
    expect(gatherTurnDetails({
      since: 50,
      status: status({ changes: { fileCount: 4, additions: 31, deletions: 12 }, checks: [{ label: 'tests', status: 'passed', updatedAt: 90 }, { label: 'typecheck', status: 'failed', updatedAt: 91 }] }),
    })).toEqual({ files: { count: 4, additions: 31, deletions: 12 }, checks: [{ label: 'tests', status: 'passed' }, { label: 'typecheck', status: 'failed' }] })
  })
  it('collects a chat turn\'s files, tools and prompt, ignoring subagents, failures and earlier turns', () => {
    const items = [
      item({ kind: 'user_message', text: 'Old question' }, 10),
      item({ kind: 'file_change', toolUseId: 'x', toolName: 'Edit', path: 'old.ts', additions: 9, deletions: 9 }, 20),
      item({ kind: 'user_message', text: 'Make the cards wrap' }, 60),
      item({ kind: 'file_change', toolUseId: 'a', toolName: 'Edit', path: 'src/card.tsx', additions: 4, deletions: 1 }, 61),
      item({ kind: 'file_change', toolUseId: 'b', toolName: 'Edit', path: 'src/card.tsx', additions: 2, deletions: 0 }, 62),
      item({ kind: 'file_change', toolUseId: 'c', toolName: 'Edit', path: 'src/fail.ts', additions: 5, deletions: 0, isError: true }, 63),
      item({ kind: 'file_change', toolUseId: 'd', toolName: 'Edit', path: 'src/sub.ts', additions: 5, deletions: 0, parentToolUseId: 'agent' }, 64),
      item({ kind: 'command', toolUseId: 'e', command: 'npm test' }, 65),
    ]
    expect(gatherTurnDetails({ since: 50, status: status(), items })).toEqual({
      prompt: 'Make the cards wrap', tools: 4,
      files: { count: 1, additions: 6, deletions: 1, paths: [{ path: 'src/card.tsx', additions: 6, deletions: 1 }] },
    })
  })
  it('finds a chat turn by the previous record\'s turn id after a resume rebuilt every time', () => {
    // The resumed host stamped the whole history at 500, after the previous record ended at 100.
    const rebuilt = (fields: Record<string, unknown>, turnId: string, id: string) => ({ ...item(fields, 500), id, turnId } as ChatItem)
    const items = [
      rebuilt({ kind: 'user_message', text: 'Old question' }, 'turn-1', 'u1'),
      rebuilt({ kind: 'file_change', toolUseId: 'x', toolName: 'Edit', path: 'old.ts', additions: 9, deletions: 9 }, 'turn-1', 'f1'),
      rebuilt({ kind: 'user_message', text: 'Make the cards wrap' }, 'turn-2', 'u2'),
      rebuilt({ kind: 'file_change', toolUseId: 'a', toolName: 'Edit', path: 'src/card.tsx', additions: 4, deletions: 1 }, 'turn-2', 'f2'),
    ]
    expect(gatherTurnDetails({ since: 100, previousTurnId: 'turn-1', status: status(), items })).toEqual({
      prompt: 'Make the cards wrap', tools: 1,
      files: { count: 1, additions: 4, deletions: 1, paths: [{ path: 'src/card.tsx', additions: 4, deletions: 1 }] },
    })
    // Without the previous turn's id, times are all there is, and the history counts again.
    expect(gatherTurnDetails({ since: 100, status: status(), items }).files?.count).toBe(2)
  })
  it('takes only the new work when it resumed inside the previous record\'s turn', () => {
    const items = [
      { ...item({ kind: 'user_message', text: 'Run the slow suite' }, 10), turnId: 'turn-1' },
      { ...item({ kind: 'command', toolUseId: 'a', command: 'npm run slow &' }, 20), turnId: 'turn-1' },
      // The background job woke the agent after the previous record ended at 30.
      { ...item({ kind: 'command', toolUseId: 'b', command: 'cat slow.log' }, 40), turnId: 'turn-1' },
    ] as ChatItem[]
    expect(gatherTurnDetails({ since: 30, previousTurnId: 'turn-1', status: status(), items })).toEqual({ tools: 1 })
  })
  it('keeps the PRs, agent tiles, screenshots and asks of this turn only', () => {
    const details = gatherTurnDetails({
      since: 50, status: status(),
      prs: [
        { repo: 'acme/app', number: 253, at: 70 },
        { repo: 'acme/app', number: 200, at: 10 },
        { repo: 'acme/app', number: 248, at: 10, impact: 'pushed', impactedAt: 80 },
        { repo: 'acme/app', number: 247, at: 10, created: false, impact: 'commented', impactedAt: 75 },
        { repo: 'acme/app', number: 240, at: 10, created: false, impact: 'commented', impactedAt: 20 },
      ],
      webPanes: [
        pane({ id: 'w-1', title: 'Proposal', content: { kind: 'canvas', artifactId: 'a', manifest: 'm' } }),
        pane({ id: 'w-2', openedBy: 'user' }),
        pane({ id: 'w-3', anchorPaneId: '%9' }),
        pane({ id: 'w-4', createdAt: 40 }),
        pane({ id: 'w-5' }),
      ],
      brief: {
        screenshots: [
          { id: '0123456789abcdef', dir: '/s', topic: 'Login', imageCount: 3, otherCount: 0, bytes: 1, updatedAt: 70, preview: [] },
          { id: 'fedcba9876543210', dir: '/t', topic: 'Old', imageCount: 1, otherCount: 0, bytes: 1, updatedAt: 30, preview: [] },
        ],
        asks: [
          { key: 'next', question: 'Which next?', options: [], askedAt: 90 },
          { key: 'old', question: 'Still open from before', options: [], askedAt: 20 },
        ],
      },
    })
    expect(details).toEqual({
      prs: [{ repo: 'acme/app', number: 253, relation: 'created' }, { repo: 'acme/app', number: 248, relation: 'pushed' }, { repo: 'acme/app', number: 247, relation: 'commented' }],
      tiles: [{ id: 'w-1', title: 'Proposal', kind: 'canvas' }, { id: 'w-5', title: 'http://127.0.0.1/mock.html', kind: 'page' }],
      screenshots: [{ folderId: '0123456789abcdef', topic: 'Login', imageCount: 3 }],
      asks: [{ key: 'next', question: 'Which next?' }],
    })
  })
})

describe('chat turn ids', () => {
  const uuid = 'turn-0b6c7f2e-1d1e-4c55-9a43-5d7e3c2b1a00'
  it.each([
    ['claude', uuid, uuid],
    ['deepseek', uuid, uuid],
    // Claude's fallback when an entry has no uuid is a time and a counter: not the same after a replay.
    ['claude', 'turn-1700000000000-3', undefined],
    ['codex', '019a6f1c-5d2e-7c3b-9a10-1b2c3d4e5f60', '019a6f1c-5d2e-7c3b-9a10-1b2c3d4e5f60'],
    ['codex', 'codex-start', undefined],
    ['muse', '0199a4b2-7c1d-7e2f-8a3b-4c5d6e7f8091', '0199a4b2-7c1d-7e2f-8a3b-4c5d6e7f8091'],
    ['muse', 'muse-start', undefined],
    ['cursor', 'turn-1', undefined],
    ['cursor', 'history-1', undefined],
    ['opencode', 'anything', undefined],
  ])('%s %s → %s', (provider, turnId, expected) => expect(stableChatTurnId(provider, turnId)).toBe(expected))

  it('takes the last main-agent item that existed when the turn ended', () => {
    const items = [
      { ...item({ kind: 'user_message', text: 'Ask' }, 10), turnId: uuid },
      { ...item({ kind: 'command', toolUseId: 's', command: 'ls', parentToolUseId: 'agent' }, 15), turnId: 'turn-0b6c7f2e-1d1e-4c55-9a43-5d7e3c2b1a01' },
      { ...item({ kind: 'user_message', text: 'Next ask' }, 30), turnId: 'turn-0b6c7f2e-1d1e-4c55-9a43-5d7e3c2b1a02' },
    ] as ChatItem[]
    expect(chatTurnId('claude', items, 20)).toBe(uuid)
    expect(chatTurnId('cursor', items, 20)).toBeUndefined()
  })

  it('leaves out chat items created after the turn ended', () => {
    const items = [
      item({ kind: 'user_message', text: 'Make the cards wrap' }, 60),
      item({ kind: 'command', toolUseId: 'a', command: 'npm test' }, 65),
      item({ kind: 'user_message', text: 'Next turn' }, 80),
      item({ kind: 'command', toolUseId: 'b', command: 'npm run e2e' }, 81),
    ]
    expect(gatherTurnDetails({ since: 50, until: 70, status: status(), items })).toEqual({ prompt: 'Make the cards wrap', tools: 1 })
  })
})

describe('chatTurnEnding', () => {
  const at = (turnId: string, fields: Record<string, unknown>, createdAt: number) => item({ id: `${turnId}-${createdAt}`, turnId, ...fields }, createdAt)
  const reply = (turnId: string, text: string, createdAt: number) => at(turnId, { kind: 'assistant_message', text }, createdAt)

  it("gives the turn's last main-agent reply, never an earlier turn's", () => {
    const first = [at('t1', { kind: 'user_message', text: 'One' }, 1), reply('t1', 'First answer', 2)]
    expect(chatTurnEnding([...first, at('t2', { kind: 'user_message', text: 'Two' }, 3), reply('t2', 'Draft', 4), reply('t2', 'Second answer', 5),
      at('t2', { kind: 'assistant_message', text: 'Subagent answer', parentToolUseId: 'agent-1' }, 6)])).toEqual({ reply: 'Second answer', compacted: false })
    // A turn with no reply (an error, say) has none.
    expect(chatTurnEnding([...first, at('t2', { kind: 'user_message', text: 'Two' }, 3), at('t2', { kind: 'notice', level: 'error', text: 'Model not supported' }, 4)])).toEqual({ compacted: false })
    // A tile-event card borrows the previous turn's id, and doesn't make that turn current.
    expect(chatTurnEnding([...first, at('t1', { kind: 'user_message', text: '', tileEvents: [{ id: '1' }] }, 3)]).reply).toBe('First answer')
    expect(chatTurnEnding(undefined)).toEqual({ compacted: false })
  })

  it('names a turn that only compacted the conversation, but not one that compacted on the way to a reply', () => {
    const before = [at('t1', { kind: 'user_message', text: 'One' }, 1), reply('t1', 'First answer', 2)]
    // Claude's /compact, and Codex's compaction turn (which has no message of its own).
    expect(chatTurnEnding([...before, at('t2', { kind: 'user_message', text: '/compact' }, 3), at('t2', { kind: 'notice', level: 'info', text: 'Conversation compacted' }, 4)]))
      .toEqual({ compacted: true })
    expect(chatTurnEnding([...before, at('t2', { kind: 'tool', toolUseId: 'c', toolName: 'contextCompaction', title: 'contextCompaction' }, 3)]).compacted).toBe(true)
    // Compacting mid-turn, then answering or working, is a turn like any other.
    expect(chatTurnEnding([...before, at('t2', { kind: 'user_message', text: 'Two' }, 3), at('t2', { kind: 'notice', level: 'info', text: 'Conversation compacted' }, 4), reply('t2', 'Second answer', 5)]))
      .toEqual({ reply: 'Second answer', compacted: false })
    expect(chatTurnEnding([...before, at('t2', { kind: 'notice', level: 'info', text: 'Conversation compacted' }, 3), at('t2', { kind: 'command', toolUseId: 'x', command: 'npm test' }, 4)]).compacted).toBe(false)
  })

  it.each([
    ['a subagent', { kind: 'subagent', toolUseId: 's', agentId: 'agent-1', description: 'Explore', status: 'completed' }],
    ['a plan', { kind: 'plan', toolUseId: 'p', text: 'Plan: do it' }],
    ['an error notice', { kind: 'notice', level: 'error', text: 'Codex stopped: rate limited' }],
    ['a request', { kind: 'request', requestId: 'r', requestKind: 'approval', toolName: 'Bash', title: 'Allow Bash?', detail: '' }],
    ['a todo list', { kind: 'todo_list', todos: [] }],
  ])('keeps the card of a turn that compacted and also had %s', (_name, fields) => {
    const turn = [at('t2', { kind: 'user_message', text: '/compact' }, 3), at('t2', { kind: 'notice', level: 'info', text: 'Conversation compacted' }, 4), at('t2', fields, 5)]
    expect(chatTurnEnding([at('t1', { kind: 'user_message', text: 'One' }, 1), reply('t1', 'First answer', 2), ...turn]).compacted).toBe(false)
  })
})
