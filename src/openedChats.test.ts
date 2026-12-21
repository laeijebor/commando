import { describe, expect, it } from 'vitest'
import type { AgentStatus, TmuxPane } from '../shared/protocol'
import { openedChatsByParent } from './openedChats'

const pane = (id: string, openedBy?: string) => ({ id, targetId: `target-${id}`, title: `Pane ${id}`, sessionId: '$1', index: 0, ...(openedBy ? { openedBy } : {}) }) as TmuxPane
const status = (paneId: string, overrides: Partial<AgentStatus> = {}): AgentStatus => ({ paneId, provider: 'codex', status: 'done', source: 'hook', summary: '', confidence: 'high', reason: '', updatedAt: 100, settledAt: 100, ...overrides })
const build = (panes: TmuxPane[], statuses: AgentStatus[]) => openedChatsByParent({
  snapshot: { panes, sessions: [{ id: '$1', name: 'Work', windowIds: [], activeWindowId: null, attached: true }] },
  agentStatuses: Object.fromEntries(statuses.map((entry) => [entry.paneId, entry])), paneBriefs: {}, paneSeen: {}, turnBriefs: {}, chats: {}, relays: {}, now: 1_000,
})

describe('openedChatsByParent', () => {
  it('groups live chats under the chat that opened them, oldest first whatever their state', () => {
    const opened = build(
      [pane('%1'), pane('%10', 'target-%1'), pane('%9', 'target-%1'), pane('%11', 'target-%2'), pane('%12')],
      [status('%1'), status('%9', { status: 'working', settledAt: undefined }), status('%10', { status: 'needs_input' }), status('%11'), status('%12')],
    )
    expect(opened.get('target-%1')?.map(({ row, group }) => [row.paneId, group])).toEqual([['%9', 'working'], ['%10', 'needs_you']])
    expect(opened.get('target-%2')?.map(({ row }) => row.paneId)).toEqual(['%11'])
    expect(opened.size).toBe(2)
  })

  it('leaves out panes without an agent, and is empty with nothing opened', () => {
    expect(build([pane('%1'), pane('%2', 'target-%1')], [status('%1')]).size).toBe(0)
    expect(build([pane('%1')], [status('%1')]).size).toBe(0)
  })
})
