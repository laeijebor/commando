import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatItem, ChatSessionInfo } from '../shared/agent-chat.js'
import type { AgentStatus, TmuxPane } from '../shared/protocol.js'
import { AgentStatusRegistry } from './agent-status-registry.js'
import { createCommanderStatusObserver } from './commander-observer.js'
import { TurnBriefs } from './turn-briefs.js'
import { gatherTurnDetails } from './turn-recap-details.js'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'commander-observer-')); dirs.push(dir)
  const changed = vi.fn(), spawn = vi.fn()
  const briefs = new TurnBriefs({ statePath: join(dir, 'briefs.json'), port: 4400, env: {}, commanderTarget: () => null, changed, spawn })
  const observe = vi.spyOn(briefs, 'observe'), remove = vi.spyOn(briefs, 'remove')
  const stalls = { observe: vi.fn(async () => {}), check: vi.fn(async () => {}) }, relays = { flush: vi.fn(async () => {}) }
  const items: ChatItem[] = [
    { kind: 'assistant_message', id: 'main', text: 'Parent final answer', turnId: 'turn' } as ChatItem,
    { kind: 'assistant_message', id: 'sub', text: 'Subagent answer', turnId: 'turn', parentToolUseId: 'tool' } as ChatItem,
  ]
  const error = vi.fn()
  const observer = createCommanderStatusObserver({ pane: () => ({ id: '%1', targetId: 'target', title: 'Pane' } as TmuxPane),
    owns: () => true, items: () => items, finalMessage: () => 'Terminal final', sessionBrief: () => undefined,
    chatSession: () => ({ title: 'Chat', configDir: '/profile' } as ChatSessionInfo), briefs, stalls, relays, error })
  const status = (status: AgentStatus['status'], time: number): AgentStatus => ({ paneId: '%1', status, updatedAt: time, ...(status === 'done' ? { settledAt: time } : {}) } as AgentStatus)
  return { observer, status, briefs, observe, remove, stalls, relays, error, changed, spawn }
}
it('observes briefs and stalls, flushes relays on done, removes panes, and ignores subagent final messages', async () => {
  const s = await setup()
  s.observer({ type: 'upsert', status: s.status('working', 1) })
  const done = s.status('done', 2)
  s.observer({ type: 'upsert', status: done })
  expect(s.stalls.observe).toHaveBeenLastCalledWith('target', done)
  expect(s.observe).toHaveBeenLastCalledWith(expect.objectContaining({ finalMessage: 'Parent final answer', title: 'Chat', configDir: '/profile', restored: false }))
  expect(s.briefs.get('target')).toMatchObject({ turnKey: '2', text: 'Parent final answer' })
  expect(s.relays.flush).toHaveBeenCalledTimes(2); expect(s.stalls.check).toHaveBeenCalledTimes(2)
  s.observer({ type: 'remove', paneId: '%1' })
  expect(s.remove).toHaveBeenCalledExactlyOnceWith('%1')
  s.observer({ type: 'upsert', status: s.status('done', 3) }) // Removed state starts with a baseline.
  expect(s.changed).toHaveBeenCalledTimes(1)
  s.observer(null); expect(s.relays.flush).toHaveBeenCalledTimes(4)
  expect(s.error).not.toHaveBeenCalled()
  await s.briefs.saved()
})
it('passes restored changes through as baselines, then briefs a genuinely new turn', async () => {
  const s = await setup()
  s.observer({ type: 'upsert', status: s.status('working', 1) })
  s.observer({ type: 'upsert', status: s.status('done', 2) }, true)
  expect(s.observe).toHaveBeenLastCalledWith(expect.objectContaining({ restored: true }))
  expect(s.changed).not.toHaveBeenCalled(); expect(s.spawn).not.toHaveBeenCalled()
  s.observer({ type: 'upsert', status: s.status('done', 3) })
  expect(s.changed).not.toHaveBeenCalled()
  s.observer({ type: 'upsert', status: s.status('working', 4) })
  s.observer({ type: 'upsert', status: s.status('done', 5) })
  expect(s.briefs.get('target')?.turnKey).toBe('5')
  await s.briefs.saved()
})

describe('a chat turn recaps its own reply', () => {
  async function chat(provider: 'codex' | 'claude' = 'codex') {
    const dir = await mkdtemp(join(tmpdir(), 'commander-observer-')); dirs.push(dir)
    const items: ChatItem[] = []
    const briefs = new TurnBriefs({ statePath: join(dir, 'briefs.json'), port: 4400, env: {}, commanderTarget: () => null, changed: vi.fn(), spawn: vi.fn(), chatItems: () => items,
      details: (turn, window) => gatherTurnDetails({ status: turn.status, ...window }) })
    const registry = new AgentStatusRegistry()
    const observer = createCommanderStatusObserver({ pane: () => ({ id: '%1', targetId: 'target', title: 'Pane' } as TmuxPane),
      owns: () => true, items: () => items, finalMessage: (id) => registry.finalMessage(id), sessionBrief: () => undefined,
      chatSession: () => undefined, briefs, stalls: { observe: vi.fn(async () => {}), check: vi.fn(async () => {}) }, relays: { flush: vi.fn(async () => {}) }, error: vi.fn() })
    const host = (status: 'working' | 'done', at: number) => observer(registry.applyChatHost('%1', { provider, status, sessionId: 'thread-aaaaaaaa' }, at))
    const add = (item: Partial<ChatItem> & Pick<ChatItem, 'id' | 'turnId' | 'kind'>, at: number) => items.push({ status: 'completed', createdAt: at, updatedAt: at, ...item } as ChatItem)
    const turn = (n: number, at: number, reply?: string) => {
      host('working', at)
      add({ id: `u${n}`, turnId: `t${n}`, kind: 'user_message', text: `Ask ${n}` } as ChatItem, at + 1)
      if (reply) add({ id: `a${n}`, turnId: `t${n}`, kind: 'assistant_message', text: reply } as ChatItem, at + 2)
      host('done', at + 5)
    }
    // Codex's notify bridge reports the turn after the chat host has ended it.
    const notify = (reply: string, at: number) => observer(registry.applyCodexEvent('%1', { type: 'agent-turn-complete', 'thread-id': 'thread-aaaaaaaa', 'last-assistant-message': reply }, at, 'node'))
    const outcomes = async () => { await briefs.saved(); return briefs.recordsFor(['target']).map((record) => record.outcome).reverse() }
    return { briefs, items, add, host, turn, notify, outcomes }
  }

  it("isn't the previous turn's answer when Codex's notify lands after the chat host ends the turn", async () => {
    const s = await chat()
    s.turn(1, 10, 'Answer one is alpha.'); s.notify('Answer one is alpha.', 16)
    s.turn(2, 20, 'Answer two is bravo.'); s.notify('Answer two is bravo.', 26)
    s.turn(3, 30, 'Answer three is charlie.')
    expect(await s.outcomes()).toEqual(['Answer one is alpha.', 'Answer two is bravo.', 'Answer three is charlie.'])
    expect(s.briefs.get('target')?.text).toBe('Answer three is charlie.')
  })

  it("doesn't borrow an earlier reply for a turn that gave none", async () => {
    const s = await chat()
    s.turn(1, 10, 'Answer one is alpha.'); s.notify('Answer one is alpha.', 16)
    s.turn(2, 20)
    expect((await s.outcomes())[1]).not.toContain('alpha')
  })

  it.each([
    ['a reply of its own', 'Answer two is bravo.', { outcome: 'Answer two is bravo.', kind: 'done' }],
    ['no reply', undefined, { kind: 'done' }],
  ])("doesn't let turn 1's late notify recap a queued follow-up with %s", async (_name, reply, expected) => {
    const s = await chat()
    s.turn(1, 10, 'Two ways to do this.\n🟡 Pick the plan or the quick fix.')
    // The queued message starts turn 2 at once; turn 1's notify lands after it started.
    s.host('working', 16)
    s.notify('Two ways to do this.\n🟡 Pick the plan or the quick fix.', 17)
    s.add({ id: 'u2', turnId: 't2', kind: 'user_message', text: 'Ask 2' } as ChatItem, 18)
    if (reply) s.add({ id: 'a2', turnId: 't2', kind: 'assistant_message', text: reply } as ChatItem, 19)
    s.host('done', 25)
    await s.briefs.saved()
    const second = s.briefs.recordsFor(['target'])[0]!
    expect(second).toMatchObject({ turnKey: '25', ...expected })
    expect(second.outcome).not.toContain('Pick the plan')
  })

  it('reads a 🟡 last line of the reply as the outcome and a question for the user', async () => {
    const s = await chat('claude')
    s.turn(1, 10, 'Two ways to do this.\n🟡 Pick the plan or the quick fix.')
    await s.briefs.saved()
    expect(s.briefs.recordsFor(['target'])[0]).toMatchObject({ outcome: 'Pick the plan or the quick fix.', kind: 'needs_you' })
  })

  it.each(['codex', 'claude'] as const)('gives a %s turn that only compacted the conversation no recap, and keeps it out of the next one', async (provider) => {
    const s = await chat(provider)
    s.turn(1, 10, 'Answer one is alpha.')
    s.host('working', 20)
    s.add({ id: 'compact', turnId: 't2', kind: 'user_message', text: '/compact' } as ChatItem, 21)
    s.add({ id: 'compacted', turnId: 't2', kind: 'notice', level: 'info', text: 'Conversation compacted' } as ChatItem, 22)
    s.host('done', 25)
    expect(s.briefs.get('target')?.text).toBe('Answer one is alpha.')
    s.turn(3, 30, 'Answer three is charlie.')
    await s.briefs.saved()
    expect(s.briefs.recordsFor(['target']).map(({ outcome, prompt }) => ({ outcome, prompt })).reverse()).toEqual([
      { outcome: 'Answer one is alpha.', prompt: 'Ask 1' },
      { outcome: 'Answer three is charlie.', prompt: 'Ask 3' },
    ])
  })
})
