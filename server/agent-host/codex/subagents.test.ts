import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseChatItem, type ChatItem } from '../../../shared/agent-chat.js'
import { CodexItemMapper } from './items.js'
import type { RpcNotification } from './protocol.js'
import { agentLabel, codexRelayPrompt, codexStopNote, CodexSubagentThreads, interleaveSubagentItems, parseCodexRelay, parseCodexStopNote, readSubagentTranscript } from './subagents.js'

/** A real codex-cli 0.177.4 stream: two sub-agents, one stopped with turn/interrupt, then a relay through main. */
const fixture = JSON.parse(readFileSync(new URL('../fixtures/codex-subagents.json', import.meta.url), 'utf8')) as RpcNotification[]
const MAIN = (fixture[0]!.params as { thread: { id: string } }).thread.id
const A = '01a27449-5f6a-7033-86b9-71d73f778334'
const B = '01a27449-6659-7e31-af93-4951945042b4'

/** What the session does with each notification: the chat's thread to its mapper, others to their sub-agent. */
function router() {
  let now = 1000
  const main = new CodexItemMapper(() => now++)
  const threads = new CodexSubagentThreads(main, (parent) => new CodexItemMapper(() => now++, undefined, parent))
  const route = (message: RpcNotification): ChatItem[] => {
    const threadId = (message.params as { threadId?: string }).threadId
    const items = threadId && threadId !== MAIN ? threads.notification(message) : main.notification(message)
    threads.track(items)
    return items
  }
  const all = () => [...main.list(), ...threads.list()]
  return { main, threads, route, all }
}
const cards = (items: ChatItem[]) => items.filter((item): item is Extract<ChatItem, { kind: 'subagent' }> => item.kind === 'subagent')

describe('Codex sub-agents', () => {
  it('maps a recorded sub-agent stream to cards with nested items, state, tokens and last tool', () => {
    const { route, all } = router()
    for (const message of fixture) route(message)
    const items = all()
    const [a, b] = cards(items)
    expect(a).toMatchObject({ description: 'agent_a', agentId: A, background: true, subagentType: 'gpt-6-luna low', state: 'stopped', status: 'interrupted' })
    expect(b).toMatchObject({ description: 'agent_b', agentId: B, background: true, state: 'completed', status: 'completed', summary: 'beta', output: 'beta', lastToolName: 'shell' })
    expect(b!.totalTokens).toBeGreaterThan(0)
    // B's own work nests under its card and stays out of main's timeline.
    const own = items.filter((item) => item.parentToolUseId === b!.id)
    expect(own.map((item) => item.kind)).toEqual(['command', 'assistant_message'])
    expect(own[0]).toMatchObject({ command: "/bin/zsh -lc 'sleep 8 && echo beta'", output: 'beta\n', status: 'completed' })
    expect(items.filter((item) => item.parentToolUseId === a!.id)).toEqual([])
    // Main's collab calls: three waits and the relayed message.
    const tools = items.filter((item) => item.kind === 'tool' && !item.parentToolUseId).map((item) => item.kind === 'tool' && item.title)
    expect(tools).toEqual(['Wait for sub-agents', 'Wait for sub-agents', 'Wait for sub-agents', 'Message agent_b'])
    for (const item of items) expect(parseChatItem(item)).not.toBeNull()
  })

  it('keeps a sub-agent running after the turn that spawned it ends', () => {
    const { route, all } = router()
    // Up to B's command starting: both spawned, A stopped, B at work.
    const until = fixture.findIndex((message) => message.method === 'item/started' && (message.params as { threadId: string; item: { type: string } }).threadId === B && (message.params as { item: { type: string } }).item.type === 'commandExecution')
    for (const message of fixture.slice(0, until + 1)) route(message)
    const mainTurn = (fixture.find((message) => message.method === 'turn/started')!.params as { turn: { id: string } }).turn.id
    route({ method: 'turn/completed', params: { threadId: MAIN, turn: { id: mainTurn, status: 'completed', items: [] } } })
    const b = cards(all()).find((card) => card.agentId === B)
    expect(b).toMatchObject({ state: 'running', status: 'running' })
    expect(all().find((item) => item.parentToolUseId === b!.id)).toMatchObject({ kind: 'command', status: 'running' })
  })

  it('maps older collabAgentToolCall spawns and waits, with prompt and reported states', () => {
    const { main } = router()
    const notify = (method: string, item: Record<string, unknown>) => main.notification({ method, params: { threadId: MAIN, turnId: 't1', item } })
    const spawn = { type: 'collabAgentToolCall', id: 'spawn-1', tool: 'spawnAgent', status: 'completed', senderThreadId: MAIN, receiverThreadIds: ['child-1'], prompt: 'Count the files\nin src', model: 'gpt-x', reasoningEffort: 'low', agentsStates: { 'child-1': { status: 'pendingInit', message: null } } }
    notify('item/completed', spawn)
    expect(main.subagent('child-1')).toMatchObject({ kind: 'subagent', description: 'Count the files', prompt: 'Count the files\nin src', state: 'running', background: true, subagentType: 'gpt-x low' })
    notify('item/completed', { type: 'collabAgentToolCall', id: 'wait-1', tool: 'wait', status: 'completed', senderThreadId: MAIN, receiverThreadIds: ['child-1'], prompt: null, model: null, reasoningEffort: null, agentsStates: { 'child-1': { status: 'completed', message: '42 files' } } })
    expect(main.subagent('child-1')).toMatchObject({ state: 'completed', status: 'completed', summary: '42 files', output: '42 files' })
    expect(main.list().at(-1)).toMatchObject({ kind: 'tool', title: 'Wait for Count the files', toolName: 'wait' })
    // Closing a finished agent leaves how it ended.
    notify('item/completed', { type: 'collabAgentToolCall', id: 'close-1', tool: 'closeAgent', status: 'completed', senderThreadId: MAIN, receiverThreadIds: ['child-1'], prompt: null, model: null, reasoningEffort: null, agentsStates: { 'child-1': { status: 'shutdown', message: null } } })
    expect(main.subagent('child-1')).toMatchObject({ state: 'completed' })
  })

  it('settles replayed cards with their turn, unless a later activity said how they ended', () => {
    const mapper = new CodexItemMapper()
    const started = (id: string, thread: string, path: string) => ({ type: 'subAgentActivity', id, kind: 'started', agentThreadId: thread, agentPath: path, model: null, reasoningEffort: null })
    mapper.replay({ id: 't1', status: 'completed', items: [started('s1', 'c1', '/root/one'), started('s2', 'c2', '/root/one/two')] })
    mapper.replay({ id: 't2', status: 'completed', items: [{ type: 'subAgentActivity', id: 'subagent-completed-x', kind: 'interrupted', agentThreadId: 'c1', agentPath: '/root/one', model: null, reasoningEffort: null }] })
    expect(mapper.subagent('c1')).toMatchObject({ state: 'stopped' })
    expect(mapper.subagent('c2')).toMatchObject({ state: 'completed', description: 'one/two' })
    // The completion activity adds no row of its own.
    expect(mapper.list().filter((item) => item.turnId === 't2')).toEqual([])
  })

  it('round-trips the relay prompt and the stop note, and labels agent paths', () => {
    const target = { agentId: 'child-1', label: 'agent_b' }
    expect(parseCodexRelay(codexRelayPrompt('Use the\nstaging DB', target))).toEqual({ text: 'Use the\nstaging DB', relayTo: target })
    expect(parseCodexRelay('Use the staging DB')).toBeNull()
    expect(parseCodexStopNote(codexStopNote('agent_b', 'child-1'))).toBe('agent_b')
    expect(agentLabel('/root/agent_b')).toBe('agent_b')
    expect(agentLabel('/root')).toBeUndefined()
    const mapper = new CodexItemMapper()
    mapper.expectUser('Use the staging DB', [], false)
    mapper.notification({ method: 'item/completed', params: { turnId: 't', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: codexRelayPrompt('Use the staging DB', target) }] } } })
    mapper.notification({ method: 'item/completed', params: { turnId: 't', item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: codexStopNote('agent_b', 'child-1') }] } } })
    expect(mapper.list()).toMatchObject([
      { kind: 'user_message', text: 'Use the staging DB', relayTo: target },
      { kind: 'notice', level: 'info', text: 'Stopped sub-agent agent_b' },
    ])
  })

  it('reads a transcript across pages and reports an empty one', async () => {
    // Newest first, as asked for.
    const pages: Record<string, unknown> = {
      first: { data: [{ id: 't2', status: 'completed', items: [{ type: 'agentMessage', id: 'm2', text: 'two' }] }], nextCursor: 'next' },
      next: { data: [{ id: 't1', status: 'completed', items: [{ type: 'agentMessage', id: 'm1', text: 'one' }] }], nextCursor: null },
    }
    const request = async (_method: string, params: { cursor?: string }) => pages[params.cursor ?? 'first']
    const replay = (turns: Parameters<CodexItemMapper['replay']>[0][]) => { const mapper = new CodexItemMapper(); return turns.flatMap((turn) => mapper.replay(turn)) }
    const transcript = await readSubagentTranscript(request, 'c1', replay, 100)
    expect(transcript.items.map((item) => item.kind === 'assistant_message' && item.text)).toEqual(['one', 'two'])
    expect(transcript.items.every((item) => !item.parentToolUseId)).toBe(true)
    expect(await readSubagentTranscript(async () => ({ data: [], nextCursor: null }), 'c1', replay, 100)).toMatchObject({ items: [], error: expect.stringContaining('any of this sub-agent') })
  })
  it('lists each item of a transcript once, at its latest, when a shell outlived its turn', async () => {
    const exec = { type: 'commandExecution', id: 'exec-1', command: 'npm run dev', cwd: '/w', processId: '4242', source: 'unifiedExecStartup', commandActions: [], status: 'failed', exitCode: -1, aggregatedOutput: 'tick 1\ntick 2\n', completedAtMs: 108_000, durationMs: 8000 }
    const request = async () => ({ data: [{ id: 't1', status: 'completed', completedAt: 100, items: [exec, { type: 'agentMessage', id: 'm1', text: 'started it' }] }], nextCursor: null })
    const replay = (shells: boolean) => (turns: Parameters<CodexItemMapper['replay']>[0][]) => { const mapper = new CodexItemMapper(); return turns.flatMap((turn) => mapper.replay(turn, { shells })) }
    const { items } = await readSubagentTranscript(request, 'c1', replay(true), 100)
    expect(items.map((item) => [item.id, item.kind, item.status])).toEqual([
      ['codex:t1:exec-1', 'subagent', 'interrupted'],
      ['codex:t1:m1', 'assistant_message', 'completed'],
      ['codex:t1:exec-1:output', 'command', 'interrupted'],
    ])
    expect(items[0]).toMatchObject({ shell: true, state: 'stopped', summary: 'tick 2' })
    // As the session reads one: the shell stays an inline command, its full output in view.
    const inline = await readSubagentTranscript(request, 'c1', replay(false), 100)
    expect(inline.items.map((item) => [item.id, item.kind])).toEqual([['codex:t1:exec-1', 'command'], ['codex:t1:m1', 'assistant_message']])
    expect(inline.items[0]).toMatchObject({ output: 'tick 1\ntick 2\n' })
  })
  it('keeps the newest turns and the final answer of a transcript longer than the limit', async () => {
    // 12 turns of 3 items each, served newest first in pages of 5 turns.
    const turn = (n: number) => ({ id: `t${n}`, status: 'completed', items: [
      { type: 'userMessage', id: `u${n}`, content: [{ type: 'text', text: `ask ${n}`, text_elements: [] }] },
      { type: 'commandExecution', id: `c${n}`, command: `step ${n}`, cwd: '/w', status: 'completed', aggregatedOutput: '' },
      { type: 'agentMessage', id: `m${n}`, text: n === 12 ? 'Final answer' : `reply ${n}` },
    ] })
    const newestFirst = Array.from({ length: 12 }, (_, index) => turn(12 - index))
    const requests: { cursor?: string; sortDirection: string }[] = []
    const request = async (_method: string, params: { cursor?: string; sortDirection: string }) => {
      requests.push(params)
      const start = Number(params.cursor ?? 0)
      return { data: newestFirst.slice(start, start + 5), nextCursor: start + 5 < newestFirst.length ? String(start + 5) : null }
    }
    const replay = (turns: Parameters<CodexItemMapper['replay']>[0][]) => { const mapper = new CodexItemMapper(); return turns.flatMap((entry) => mapper.replay(entry)) }
    const transcript = await readSubagentTranscript(request, 'c1', replay, 20)
    const replies = transcript.items.flatMap((item) => item.kind === 'assistant_message' ? [item.text] : [])
    expect(transcript.items.length).toBeLessThanOrEqual(20)
    expect(replies.at(-1)).toBe('Final answer')
    expect(replies).toContain('reply 6')
    expect(replies).not.toContain('reply 1')
    // Two pages hold enough; the oldest is never read.
    expect(requests).toEqual([{ threadId: 'c1', limit: 50, sortDirection: 'desc', itemsView: 'full' }, { threadId: 'c1', cursor: '5', limit: 50, sortDirection: 'desc', itemsView: 'full' }])
  })
  it('reads back labels with quotes or line breaks in them', () => {
    const relayed = parseCodexRelay(codexRelayPrompt('Check "x"', { agentId: 'child-1', label: 'Find the "slow" test\nnow' }))
    expect(relayed).toEqual({ text: 'Check "x"', relayTo: { agentId: 'child-1', label: "Find the 'slow' test now" } })
    expect(parseCodexStopNote(codexStopNote('say "hi"', 'child-1'))).toBe("say 'hi'")
    // Text written before labels were cleaned still reads back.
    expect(parseCodexStopNote('The user stopped your sub-agent "a "b" c" (thread child-1) from Commando. Don\'t wait for it; carry on without its result.')).toBe('a "b" c')
    expect(parseCodexRelay(codexRelayPrompt('Hi', { agentId: 'child-1', label: '' }))?.relayTo.label).toBe('sub-agent')
  })
  it('numbers each sub-agent\'s notices apart from main\'s', () => {
    const ids = [new CodexItemMapper(), new CodexItemMapper(Date.now, undefined, 'spawn-1'), new CodexItemMapper(Date.now, undefined, 'spawn-1')]
      .map((mapper) => mapper.notice('info', 'Hello')[0]!.id)
    expect(new Set(ids).size).toBe(3)
    expect(ids[0]).toBe('codex-notice-1')
  })
  it('weaves sub-agent items into main\'s by creation time and keeps only recent finished sub-agents', () => {
    const item = (id: string, createdAt: number) => ({ id, createdAt }) as ChatItem
    expect(interleaveSubagentItems([item('m1', 1), item('m2', 5), item('m3', 9)], [item('s1', 3), item('s2', 6), item('s3', 12)]).map(({ id }) => id))
      .toEqual(['m1', 's1', 'm2', 's2', 'm3', 's3'])

    let now = 1
    const main = new CodexItemMapper(() => now++)
    const threads = new CodexSubagentThreads(main, (parent) => new CodexItemMapper(() => now++, undefined, parent))
    const spawn = (n: number) => threads.track(main.notification({ method: 'item/started', params: { turnId: 'turn-1', item: { type: 'subAgentActivity', id: `spawn-${n}`, kind: 'started', agentThreadId: `child-${n}`, agentPath: `/root/a${n}` } } }))
    const message = (n: number) => threads.notification({ method: 'item/completed', params: { threadId: `child-${n}`, turnId: `t${n}`, item: { type: 'agentMessage', id: `msg-${n}`, text: `reply ${n}` } } })
    spawn(0)
    threads.notification({ method: 'turn/started', params: { threadId: 'child-0', turn: { id: 't0' } } })
    message(0)
    for (let n = 1; n <= 25; n++) {
      spawn(n)
      threads.notification({ method: 'turn/started', params: { threadId: `child-${n}`, turn: { id: `t${n}` } } })
      message(n)
      threads.notification({ method: 'turn/completed', params: { threadId: `child-${n}`, turn: { id: `t${n}`, status: 'completed' } } })
    }
    const replies = threads.list().flatMap((entry) => entry.kind === 'assistant_message' ? [entry.text] : [])
    // The running sub-agent stays; of the finished ones, the latest 19 do.
    expect(replies).toHaveLength(20)
    expect(replies[0]).toBe('reply 0')
    expect(replies.at(-1)).toBe('reply 25')
    expect(replies).not.toContain('reply 6')
  })
})

describe('Codex sub-agent mappers', () => {
  it('keeps a finished sub-agent\'s items while its background shell runs, past the mapper limit', () => {
    let now = 1000
    const main = new CodexItemMapper(() => now++)
    const threads = new CodexSubagentThreads(main, (parent) => new CodexItemMapper(() => now++, undefined, parent))
    const child = (method: string, threadId: string, params: Record<string, unknown> = {}) => threads.notification({ method, params: { threadId, ...params } })
    const turnOf = (id: string, status = 'inProgress') => ({ id, status, items: [], error: null })
    const exec = { type: 'commandExecution', id: 'exec-1', command: 'npm run dev', cwd: '/tmp', processId: '4242', source: 'unifiedExecStartup', status: 'inProgress', commandActions: [], aggregatedOutput: null }
    for (let index = 0; index < 22; index++) {
      const agentThreadId = `child-${index}`
      threads.track(main.notification({ method: 'item/started', params: { threadId: 'main', turnId: 'turn-1', item: { type: 'subAgentActivity', id: `spawn-${index}`, kind: 'started', agentThreadId, agentPath: `/root/w${index}` } } }))
      child('turn/started', agentThreadId, { turn: turnOf(`t-${index}`) })
      if (index === 0) child('item/started', agentThreadId, { turnId: 't-0', item: exec })
      child('turn/completed', agentThreadId, { turn: turnOf(`t-${index}`, 'completed') })
    }
    const shell = () => threads.list().find((item) => item.kind === 'subagent' && item.shell)
    expect(shell()).toMatchObject({ agentId: '4242', state: 'running' })
    // Its output and end still reach the card.
    child('item/commandExecution/outputDelta', 'child-0', { turnId: 't-0', itemId: 'exec-1', delta: 'ready\n' })
    expect(shell()).toMatchObject({ summary: 'ready' })
    expect(threads.endShell(shell()!.id)).toEqual(expect.arrayContaining([expect.objectContaining({ shell: true, state: 'stopped' })]))
  })
})
