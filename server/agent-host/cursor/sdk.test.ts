import { describe, expect, it, vi } from 'vitest'
import type { ConversationTurn } from '@cursor/sdk'
import { MAX_CHAT_ITEMS } from '../../../shared/agent-chat.js'
import { cursorHistory, extractCloudGit } from './sdk.js'
import { CursorItemMapper } from './items.js'

const turn = (text: string): ConversationTurn => ({ type: 'agentConversationTurn', turn: { userMessage: { text }, steps: [] } })
describe('cursorHistory', () => {
  it('reads runs and conversations newest first, then returns turns oldest first with a skipped count', async () => {
    const order: string[] = []
    const read = vi.fn(async (_id: string, options: { cursor?: string }) => options.cursor ? {
      items: [{ createdAt: 2, conversation: async () => { order.push('bad'); throw new Error('unreadable') } },
        { createdAt: 3, conversation: async () => { order.push('new'); return [turn('new-1'), turn('new-2')] } }],
    } : {
      items: [{ createdAt: 1, conversation: async () => { order.push('old'); return [turn('old')] } }], nextCursor: 'next',
    })
    const log = vi.fn()
    expect(await cursorHistory(read, 'agent', '/workspace', log)).toEqual({ turns: [turn('old'), turn('new-1'), turn('new-2')], skipped: 1 })
    expect(order).toEqual(['new', 'bad', 'old'])
    expect(read.mock.calls).toEqual([['agent', { runtime: 'local', cwd: '/workspace', limit: 100 }], ['agent', { runtime: 'local', cwd: '/workspace', limit: 100, cursor: 'next' }]])
    expect(log).toHaveBeenCalledWith("Couldn't load a Cursor run: unreadable")
  })
  it('scans oldest-first metadata pages but stops reading conversations when the newest items fill the window', async () => {
    const old = vi.fn(async () => [turn('old')])
    const newest = Array.from({ length: MAX_CHAT_ITEMS + 4 }, (_, i) => turn(String(i)))
    const read = vi.fn(async (_id: string, options: { cursor?: string }) => options.cursor
      ? { items: [{ createdAt: 2, conversation: async () => newest }] }
      : { items: [{ createdAt: 1, conversation: old }], nextCursor: 'newer' })
    expect(await cursorHistory(read, 'agent', '/w')).toEqual({ turns: newest.slice(-MAX_CHAT_ITEMS), skipped: 0 })
    expect(read).toHaveBeenCalledTimes(2)
    expect(old).not.toHaveBeenCalled()
  })
  it('bounds history by mapped items rather than the number of turns', async () => {
    const full: ConversationTurn = { type: 'agentConversationTurn', turn: { steps: Array.from({ length: MAX_CHAT_ITEMS }, () => ({ type: 'assistantMessage', message: { text: 'message' } })) } }
    const old = vi.fn(async () => [turn('old')])
    const read = vi.fn(async () => ({ items: [{ createdAt: 2, conversation: async () => [turn('older in run'), full] }, { createdAt: 1, conversation: old }] }))
    expect(await cursorHistory(read, 'agent', '/w')).toEqual({ turns: [full], skipped: 0 })
    expect(old).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
  })
  it('logs failures from plain SDK errors and counts every skipped run', async () => {
    const log = vi.fn()
    const result = await cursorHistory(async () => ({ items: [
      { conversation: async () => { throw { message: 'plain SDK error' } } },
      { conversation: async () => { throw new Error('second failure') } },
    ] }), 'agent', '/w', log)
    expect(result).toEqual({ turns: [], skipped: 2 })
    expect(log).toHaveBeenCalledWith("Couldn't load a Cursor run: plain SDK error")
    expect(log).toHaveBeenCalledWith("Couldn't load a Cursor run: second failure")
  })
  it('rejects repeated cursors rather than looping forever', async () => {
    await expect(cursorHistory(async () => ({ items: [], nextCursor: 'same' }), 'agent', '/w')).rejects.toThrow('repeated')
  })
  // Shapes as the SDK returns them: run conversations drop the opening prompt but keep a
  // steer's, while messages are protobuf turns ({ turn: { case, value } }), one per prompt.
  const reply = (text: string, extra = 0): ConversationTurn => ({ type: 'agentConversationTurn', turn: { steps: [{ type: 'assistantMessage', message: { text } }, ...Array.from({ length: extra }, () => ({ type: 'thinkingMessage' as const, message: { text: '' } }))] } })
  const steered = (prompt: string, text: string): ConversationTurn => ({ type: 'agentConversationTurn', turn: { userMessage: { text: prompt }, steps: [{ type: 'assistantMessage', message: { text } }] } })
  const prompt = (index: number, text: string, steps = 1) => ({ type: 'user' as const, uuid: `agent:${index}`, message: { turn: { case: 'agentConversationTurn', value: { userMessage: { text }, steps: Array.from({ length: steps }, () => ({})) } } } })
  const runs = (...conversations: (ConversationTurn[] | { status: 'finished' | 'cancelled'; turns: ConversationTurn[] })[]) => async () => ({ items: conversations.map((entry, index) => {
    const { status, turns } = Array.isArray(entry) ? { status: 'finished' as const, turns: entry } : entry
    return { createdAt: index, status, conversation: async () => turns }
  }) })
  const users = (turns: ConversationTurn[]) => {
    const mapper = new CursorItemMapper()
    turns.forEach((entry) => mapper.replay(entry))
    return mapper.list().flatMap((entry) => entry.kind === 'user_message' ? [entry.text] : entry.kind === 'assistant_message' ? [`> ${entry.text}`] : [])
  }
  it("backfills each run's opening prompt when a steer adds its own turn", async () => {
    const result = await cursorHistory(runs([reply('first'), steered('Steer', 'steered')], [reply('second')]), 'agent', '/w', undefined,
      async () => [prompt(0, 'First'), prompt(1, 'Steer'), prompt(2, 'Second')])
    expect(users(result.turns)).toEqual(['First', '> first', 'Steer', '> steered', 'Second', '> second'])
  })
  it('restores the opening prompt when a steer folds the opening turn into the steered one', async () => {
    const result = await cursorHistory(runs([reply('before')], [steered('Steer', 'both')], [reply('after')]), 'agent', '/w', undefined,
      async () => [prompt(0, 'Before'), prompt(1, 'Opening', 0), prompt(2, 'Steer'), prompt(3, 'After')])
    expect(users(result.turns)).toEqual(['Before', '> before', 'Opening', 'Steer', '> both', 'After', '> after'])
  })
  it('accepts a cancelled run that saved fewer steps than its message, and one that saved no turn', async () => {
    const result = await cursorHistory(runs([reply('first')], { status: 'cancelled', turns: [reply('partial', 12)] }, { status: 'cancelled', turns: [] }), 'agent', '/w', undefined,
      async () => [prompt(0, 'First'), prompt(1, 'Partial', 15), prompt(2, 'Cancelled', 0)])
    expect(users(result.turns)).toEqual(['First', '> first', 'Partial', '> partial', 'Cancelled'])
  })
  it.each([
    { name: 'a steer does not match its message', read: runs([reply('old')], [steered('Steer', 'new')]), messages: [prompt(0, 'Old'), prompt(1, 'Opening', 0), prompt(2, 'Other')], expected: ['> old', 'Steer', '> new'] },
    { name: 'a finished run does not match its prompt', read: runs([reply('a')], [], [reply('c')]), messages: [prompt(0, 'A'), prompt(1, 'C')], expected: ['> a', 'C', '> c'] },
  ])('stops backfilling when $name instead of mislabelling older turns', async ({ read, messages, expected }) => {
    const log = vi.fn()
    expect(users((await cursorHistory(read, 'agent', '/w', log, async () => messages)).turns)).toEqual(expected)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Cursor history prompts stop here'))
  })
  it('reads messages in one call, ignoring other entries, and accepts their JSON form', async () => {
    const json = (index: number, text: string) => ({ type: 'user' as const, uuid: `agent:${index}`, message: { agentConversationTurn: { userMessage: { text }, steps: [{}] } } })
    const messages = vi.fn(async () => [json(0, 'First'), { type: 'assistant' as const, uuid: 'agent:1', message: {} }, { ...json(0, 'Another agent'), uuid: 'other:7' }, json(1, 'Second')])
    const result = await cursorHistory(runs([reply('1')], [reply('2')]), 'agent', '/w', undefined, messages)
    expect(messages.mock.calls).toEqual([['agent', { runtime: 'local', cwd: '/w' }]])
    expect(users(result.turns)).toEqual(['First', '> 1', 'Second', '> 2'])
  })
  it('stops backfilling past a run it could not read', async () => {
    const read = async () => ({ items: [
      { createdAt: 1, status: 'finished' as const, conversation: async () => [reply('old')] },
      { createdAt: 2, status: 'finished' as const, conversation: async (): Promise<ConversationTurn[]> => { throw new Error('unreadable') } },
      { createdAt: 3, status: 'finished' as const, conversation: async () => [reply('new')] },
    ] })
    const result = await cursorHistory(read, 'agent', '/w', undefined, async () => [prompt(0, 'Old'), prompt(1, 'Lost'), prompt(2, 'New')])
    expect(result.skipped).toBe(1)
    expect(users(result.turns)).toEqual(['> old', 'New', '> new'])
  })
  it('logs a messages failure and replays without prompts', async () => {
    const log = vi.fn()
    expect(await cursorHistory(runs([reply('Reply')]), 'agent', '/w', log, async () => { throw new Error('messages unavailable') })).toEqual({ turns: [reply('Reply')], skipped: 0 })
    expect(log).toHaveBeenCalledWith("Couldn't load Cursor user messages: messages unavailable")
  })
  it('reads cloud run history without cwd or local listMessages and extracts latest git PR metadata', async () => {
    const read = vi.fn(async (_id: string, options: { cursor?: string }) => options.cursor ? {
      items: [{
        createdAt: 2,
        git: { branches: [{ repoUrl: 'https://github.com/acme/widget', branch: 'cursor/fix', prUrl: 'https://github.com/acme/widget/pull/42' }] },
        conversation: async () => [steered('Follow up', 'Opened PR')],
      }],
    } : {
      items: [{
        createdAt: 1,
        git: { branches: [{ repoUrl: 'https://github.com/acme/widget', branch: 'cursor/old' }] },
        conversation: async () => [steered('Start', 'Working')],
      }],
      nextCursor: 'page-2',
    })
    const messages = vi.fn()
    const result = await cursorHistory(read, 'bc-123', '/unused', undefined, messages, 'cloud')
    expect(messages).not.toHaveBeenCalled()
    expect(read.mock.calls).toEqual([
      ['bc-123', { runtime: 'cloud', limit: 100 }],
      ['bc-123', { runtime: 'cloud', limit: 100, cursor: 'page-2' }],
    ])
    expect(users(result.turns)).toEqual(['Start', '> Working', 'Follow up', '> Opened PR'])
    expect(result.cloud).toEqual({
      repo: 'https://github.com/acme/widget',
      branch: 'cursor/fix',
      prUrl: 'https://github.com/acme/widget/pull/42',
    })
    expect(extractCloudGit(undefined)).toBeUndefined()
    expect(extractCloudGit({ branches: [] })).toBeUndefined()
  })
})
