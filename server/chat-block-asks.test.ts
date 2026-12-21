import { describe, expect, it } from 'vitest'
import type { ChatItem } from '../shared/agent-chat.js'
import { askAnswersText, blockAskId, blockAskKey, isAnswerableAskKey } from '../shared/session-asks.js'
import { blockAskSettledBy, chatBlockAsks } from './chat-block-asks.js'

const fence = (json: unknown) => `Pick one:\n\n\`\`\`commando-ui\n${JSON.stringify(json)}\n\`\`\`\n`
const storage = { component: 'choice', id: 'archive-storage', prompt: 'Archive storage', options: ['SQLite', 'JSONL'] }
const targets = { component: 'choice', id: 'targets', prompt: 'Targets', options: ['iOS', 'Android', 'Web'], multiple: true }
const ship = { component: 'approve', prompt: 'Ship the migration', approveLabel: 'Ship it', rejectLabel: 'Hold' }

let clock = 0
const reply = (id: string, text: string, overrides: Partial<ChatItem> = {}): ChatItem => ({
  id, turnId: 't', status: 'completed', createdAt: ++clock, updatedAt: clock, kind: 'assistant_message', text, ...overrides,
} as ChatItem)
const user = (id: string, text: string, overrides: Partial<ChatItem> = {}): ChatItem => ({
  id, turnId: 't', status: 'completed', createdAt: ++clock, updatedAt: clock, kind: 'user_message', text, ...overrides,
} as ChatItem)

describe('chatBlockAsks', () => {
  it('turns the latest replies\' choice and approve blocks into ui-keyed asks, skipping read-only blocks', () => {
    const items = [
      user('u1', 'go'),
      reply('a1', fence([storage, { component: 'checklist', items: [{ label: 'x' }] }])),
      reply('a2', `${fence(targets)}\n${fence(ship)}`),
    ]
    const asks = chatBlockAsks(items)
    expect(asks.map((ask) => ask.key)).toEqual(['ui:archive-storage', 'ui:targets', expect.stringMatching(/^ui:#[a-z0-9]+$/)])
    expect(asks[0]).toEqual({ key: 'ui:archive-storage', question: 'Archive storage', options: ['SQLite', 'JSONL'], askedAt: items[1]!.createdAt, block: { itemId: 'a1', component: 'choice' } })
    expect(asks[1]).toMatchObject({ multiple: true, options: ['iOS', 'Android', 'Web'], block: { itemId: 'a2', component: 'choice' } })
    expect(asks[2]).toMatchObject({ question: 'Ship the migration', options: ['Ship it', 'Hold'], block: { itemId: 'a2', component: 'approve' } })
    expect(asks.every((ask) => isAnswerableAskKey(ask.key))).toBe(true)
  })

  it('leaves out subagent replies, replies still streaming, unclosed fences and invalid blocks', () => {
    expect(chatBlockAsks([reply('a', fence(storage), { parentToolUseId: 'tool-1' })])).toEqual([])
    expect(chatBlockAsks([reply('a', fence(storage), { status: 'running' })])).toEqual([])
    expect(chatBlockAsks([reply('a', `\`\`\`commando-ui\n${JSON.stringify(storage)}`)])).toEqual([])
    expect(chatBlockAsks([reply('a', fence({ component: 'choice', prompt: 'One option', options: ['only'] }))])).toEqual([])
  })

  it('closes a block once a later user message or a queued one holds its answer, alone or as one line of a batch', () => {
    const items = [reply('a', `${fence(storage)}${fence(targets)}${fence(ship)}`)]
    expect(chatBlockAsks([...items, user('u', 'Archive storage: JSONL')]).map((ask) => ask.key)).toEqual(['ui:targets', expect.any(String)])
    const batch = askAnswersText([
      { ask: { question: 'Deploy?' }, answer: 'Yes' },
      { ask: { question: 'Targets', options: targets.options, block: { itemId: 'a', component: 'choice' } }, answer: 'iOS, Web' },
      { ask: { question: 'Ship the migration', options: ['Ship it', 'Hold'], block: { itemId: 'a', component: 'approve' } }, answer: 'Hold' },
    ])
    expect(batch).toBe('Re: Deploy? → Yes\nTargets: iOS, Web\nRejected: Ship the migration')
    expect(chatBlockAsks(items, [batch]).map((ask) => ask.key)).toEqual(['ui:archive-storage'])
  })

  it('keeps unanswered blocks open past a partial answer until the agent replies again', () => {
    const items = [user('u0', 'go'), reply('a', `${fence(storage)}${fence(targets)}`), user('u1', 'Archive storage: SQLite')]
    expect(chatBlockAsks(items).map((ask) => ask.key)).toEqual(['ui:targets'])
    expect(chatBlockAsks([...items, reply('b', 'On it.')])).toEqual([])
  })

  it('closes a block a send named, for that reply only', () => {
    const items = [reply('a', fence(storage))]
    expect(chatBlockAsks(items, [], new Set([blockAskId('a', 'ui:archive-storage')]))).toEqual([])
    expect(chatBlockAsks(items, [], new Set([blockAskId('older', 'ui:archive-storage')]))).toHaveLength(1)
  })

  it('keys a block by its id when it fits a key, else by a stable hash, and keeps the later of two repeated blocks', () => {
    const spaced = { ...storage, id: 'archive storage' } as const
    expect(blockAskKey({ ...storage, multiple: false } as never)).toBe('ui:archive-storage')
    expect(blockAskKey({ ...spaced, multiple: false } as never)).toMatch(/^ui:#[a-z0-9]+$/)
    expect(blockAskKey({ ...spaced, multiple: false } as never)).toBe(blockAskKey({ ...spaced, multiple: false } as never))
    const items = [user('u', 'go'), reply('a', fence(storage)), reply('b', fence(storage))]
    expect(chatBlockAsks(items)).toEqual([expect.objectContaining({ key: 'ui:archive-storage', block: { itemId: 'b', component: 'choice' } })])
  })

  it('tells whether a sent text holds a block ask\'s own answer', () => {
    const [choice, multi, approve] = chatBlockAsks([reply('a', `${fence(storage)}${fence(targets)}${fence(ship)}`)])
    expect(blockAskSettledBy(choice!, 'Re: Deploy? → Yes\nArchive storage: SQLite')).toBe(true)
    expect(blockAskSettledBy(choice!, 'Re: Archive storage → whichever')).toBe(false)
    expect(blockAskSettledBy(multi!, 'Targets: iOS, Web')).toBe(true)
    expect(blockAskSettledBy(approve!, 'Rejected: Ship the migration')).toBe(true)
    expect(blockAskSettledBy(approve!, 'Re: Ship the migration → later')).toBe(false)
  })
})
