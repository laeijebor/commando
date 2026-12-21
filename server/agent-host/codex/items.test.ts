import { describe, expect, it } from 'vitest'
import { CodexItemMapper } from './items.js'
import { parseChatItem } from '../../../shared/agent-chat.js'
import { requestKey } from './protocol.js'

const threadId = 'thread-123'
const turnId = 'turn-123'
const agent = { type: 'agentMessage', id: 'a', text: '', phase: null, memoryCitation: null, delivery: null, questions: null }
const command = { type: 'commandExecution', id: 'c', pluginId: null, scriptPath: null, command: 'printf hello', cwd: '/tmp', processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }
const file = { type: 'fileChange', id: 'f', status: 'inProgress', changes: [{ path: '/tmp/a.ts', kind: { type: 'update', move_path: null }, diff: '@@\n-old\n+new\n+extra' }] }
const question = { id: 'q-id', header: 'Choice', question: 'Which one?', isOther: true, isSecret: false, options: [{ label: 'A', description: 'First' }] }
function harness() {
  let now = 100
  const mapper = new CodexItemMapper(() => now++)
  const notify = (method: string, params: Record<string, unknown>) => mapper.notification({ method, params: { threadId, turnId, ...params } })
  return { mapper, notify }
}

describe('CodexItemMapper', () => {
  it('keeps steered user text and image refs on the completed upsert', () => {
    const { mapper, notify } = harness()
    const images = [{ id: `${'a'.repeat(64)}.png`, name: 'shot.png' }]
    mapper.expectUser('Look', images, true)
    const item = { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'Look' }, { type: 'localImage', path: '/tmp/staged.png' }] }
    notify('item/started', { item })
    notify('item/completed', { item })
    expect(mapper.list()).toHaveLength(1)
    expect(parseChatItem(mapper.list()[0])).toMatchObject({
      kind: 'user_message', status: 'completed', text: 'Look', images, steered: true,
    })
  })

  it('upserts streaming assistant, reasoning summaries and user turns with stable ids/timestamps', () => {
    const { mapper, notify } = harness()
    mapper.expectUser('Hi', [], true)
    const user = { type: 'userMessage', id: 'u', clientId: null, content: [{ type: 'text', text: 'Hi', text_elements: [] }] }
    notify('item/started', { item: user })
    notify('item/completed', { item: user })
    const started = notify('item/started', { item: agent })[0]!
    notify('item/agentMessage/delta', { itemId: 'a', delta: 'Hello ' })
    notify('item/agentMessage/delta', { itemId: 'a', delta: 'there' })
    const end = notify('item/completed', { item: { ...agent, text: 'Hello there' } })[0]!
    expect(end).toMatchObject({ id: started.id, createdAt: started.createdAt, turnId, kind: 'assistant_message', text: 'Hello there', status: 'completed' })
    expect(end.updatedAt).toBeGreaterThan(started.updatedAt)
    notify('item/started', { item: { type: 'reasoning', id: 'r', summary: [], content: [] } })
    notify('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: 'Think' })
    notify('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: ' carefully' })
    notify('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 1, delta: 'Then act' })
    notify('item/reasoning/textDelta', { itemId: 'r', contentIndex: 0, delta: 'raw hidden reasoning' })
    expect(mapper.list().at(-1)).toMatchObject({ kind: 'reasoning', text: 'Think carefully\n\nThen act' })
    expect(mapper.list()[0]).toMatchObject({ kind: 'user_message', text: 'Hi', steered: true })
    expect(mapper.list().every((item) => parseChatItem(item))).toBe(true)
  })
  it('streams command output with approval, then resolves and completes once', () => {
    const { mapper, notify } = harness()
    notify('item/started', { item: command })
    mapper.request({ id: 3, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'c', kind: 'command', startedAtMs: 100, environmentId: null, command: command.command, cwd: '/tmp' } })
    notify('item/commandExecution/outputDelta', { itemId: 'c', delta: 'hel' })
    notify('item/commandExecution/outputDelta', { itemId: 'c', delta: 'lo' })
    mapper.resolveRequest(requestKey(3), { kind: 'approval', decision: 'allow' })
    notify('serverRequest/resolved', { requestId: 3 })
    notify('item/completed', { item: { ...command, status: 'completed', aggregatedOutput: 'hello', exitCode: 0, durationMs: 5 } })
    expect(mapper.list()).toMatchObject([{ kind: 'command', cwd: '/tmp', output: 'hello', status: 'completed' }, { kind: 'request', status: 'completed', answer: { decision: 'allow' } }])
    expect(parseChatItem(mapper.list()[0])).toMatchObject({ kind: 'command', cwd: '/tmp', output: 'hello', status: 'completed' })
    expect(notify('item/started', { item: command })).toEqual([])
  })
  it('updates multi-file patches, counts hunks without headers and marks failures', () => {
    const { mapper, notify } = harness()
    notify('item/started', { item: file })
    const changes = [{ ...file.changes[0], diff: '--- a\n+++ b\n@@\n-old\n+new' }, { path: '/tmp/b.ts', kind: { type: 'add' }, diff: '+second' }]
    notify('item/fileChange/patchUpdated', { itemId: 'f', changes })
    notify('item/completed', { item: { ...file, status: 'failed', changes } })
    expect(mapper.list()).toMatchObject([{ kind: 'file_change', path: '/tmp/a.ts', additions: 1, deletions: 1, status: 'failed', isError: true }, { path: '/tmp/b.ts', additions: 1, deletions: 0, status: 'failed' }])
  })
  it('maps questions and cancels pending requests and running items on interrupt', () => {
    const { mapper, notify } = harness()
    notify('item/started', { item: agent })
    mapper.request({ id: 'question', method: 'item/tool/requestUserInput', params: { threadId, turnId, itemId: 'q', questions: [question], isBlocking: true, autoResolutionMs: null } })
    expect(mapper.list().at(-1)).toMatchObject({ kind: 'request', requestKind: 'question', questions: [{ question: 'Which one?', options: [{ label: 'A' }], multiSelect: false }] })
    notify('turn/completed', { turn: { id: turnId, items: [], itemsView: 'full', status: 'interrupted', error: null, startedAt: 1, completedAt: 2, durationMs: 1000 } })
    expect(mapper.list().every((item) => item.status === 'interrupted')).toBe(true)
    expect(mapper.list().at(-1)).toMatchObject({ answer: { kind: 'cancelled' } })
  })
  it('maps plans, tools, errors and warnings and tolerates new/malformed item types', () => {
    const { mapper, notify } = harness()
    notify('turn/plan/updated', { explanation: null, plan: [{ step: 'Build', status: 'inProgress' }] })
    notify('item/completed', { item: { type: 'futureTool', id: 'future', strange: 'data' } })
    notify('item/completed', { item: { type: 'webSearch', id: 'web', query: 'app server', action: null, results: null } })
    notify('error', { error: { message: 'Oops', codexErrorInfo: null, additionalDetails: null }, willRetry: false })
    notify('warning', { message: 'Careful' })
    expect(notify('item/started', { item: null })).toEqual([])
    expect(mapper.list()).toMatchObject([{ kind: 'todo_list', todos: [{ content: 'Build', status: 'in_progress' }] }, { kind: 'tool', title: 'futureTool' }, { kind: 'tool', title: 'Search: app server' }, { kind: 'notice', level: 'error', text: 'Oops' }, { kind: 'notice', level: 'info', text: 'Careful' }])
    expect(mapper.list().every((item) => parseChatItem(item))).toBe(true)
  })
  it('replays history under the live ids without duplicating final messages', () => {
    const { mapper, notify } = harness()
    mapper.replay({ id: turnId, status: 'completed', items: [{ ...agent, text: 'History' }, { ...command, status: 'completed', aggregatedOutput: 'hello' }] })
    notify('item/completed', { item: { ...agent, text: 'History' } })
    expect(mapper.list()).toHaveLength(2)
    expect(mapper.list().every((item) => item.turnId === turnId && item.status === 'completed')).toBe(true)
  })
})

it('keeps long file paths within the existing wire id limit', () => {
  const { mapper, notify } = harness()
  const path = `/tmp/${'long-folder/'.repeat(30)}file.ts`
  notify('item/completed', { item: { ...file, status: 'completed', changes: [{ path, kind: { type: 'add' }, diff: '+content' }] } })
  expect(parseChatItem(mapper.list()[0])).toMatchObject({ kind: 'file_change', path })
})

describe('Codex function call outputs', () => {
  it("never keeps request_user_input's answers, and shows other outputs without the raw item", () => {
    const { mapper, notify } = harness()
    notify('item/completed', { item: { type: 'functionCallOutput', id: 'answers', name: 'request_user_input', namespace: null, output: { answers: { token: { answers: ['sk-live-123'] } } } } })
    notify('item/completed', { item: { type: 'functionCallOutput', id: 'other', name: 'lookup', namespace: null, output: 'found it' } })
    expect(JSON.stringify(mapper.list())).not.toContain('sk-live-123')
    expect(mapper.list()).toMatchObject([
      { kind: 'tool', toolName: 'request_user_input', title: 'request_user_input', status: 'completed' },
      { kind: 'tool', toolName: 'lookup', output: '"found it"' },
    ])
    expect(mapper.list()[0]).not.toHaveProperty('output')
    expect(mapper.list()[0]).not.toHaveProperty('detail')
  })
})

describe('Codex compaction', () => {
  it('shows a contextCompaction item as the notice Claude shows for its compact boundary', () => {
    const { mapper, notify } = harness()
    const item = { type: 'contextCompaction', id: 'cc' }
    expect(notify('item/started', { item })).toMatchObject([{ kind: 'notice', level: 'info', text: 'Compacting the conversation…', status: 'running' }])
    expect(notify('item/completed', { item })).toMatchObject([{ kind: 'notice', level: 'info', text: 'Conversation compacted', status: 'completed' }])
    expect(mapper.list()).toHaveLength(1)
    expect(parseChatItem(mapper.list()[0])).not.toBeNull()
    // The deprecated notification adds nothing once the item is there.
    expect(notify('thread/compacted', {})).toEqual([])
  })
  it('falls back to thread/compacted, which a later item updates rather than repeats', () => {
    const { mapper, notify } = harness()
    expect(notify('thread/compacted', {})).toMatchObject([{ kind: 'notice', text: 'Conversation compacted' }])
    notify('item/completed', { item: { type: 'contextCompaction', id: 'cc' } })
    expect(mapper.list()).toHaveLength(1)
  })
  it('replays a compaction turn with its notice', () => {
    const mapper = new CodexItemMapper()
    expect(mapper.replay({ id: 't', status: 'completed', items: [{ type: 'contextCompaction', id: 'cc' }] })).toMatchObject([{ kind: 'notice', text: 'Conversation compacted', status: 'completed' }])
  })
  it('forgets everything on clear', () => {
    const { mapper, notify } = harness()
    notify('item/completed', { item: { ...agent, text: 'Old' } })
    mapper.clear()
    expect(mapper.list()).toEqual([])
  })
})

describe('CodexItemMapper background shells', () => {
  const exec = { ...command, id: 'exec-1', command: "/bin/zsh -lc 'npm run dev'", processId: '4242', source: 'unifiedExecStartup', commandActions: [{ type: 'unknown', command: 'npm run dev' }] }
  const card = (mapper: CodexItemMapper) => mapper.list().find((item) => item.kind === 'subagent')
  const output = (mapper: CodexItemMapper) => mapper.list().find((item) => item.kind === 'command')
  function backgrounded() {
    const result = harness()
    result.notify('item/started', { item: exec })
    result.notify('item/commandExecution/outputDelta', { itemId: 'exec-1', delta: 'compiling\r\n' })
    result.notify('turn/completed', { turn: { id: turnId, status: 'completed', items: [] } })
    return result
  }
  it('turns a unified-exec command still running at its turn\'s end into a background shell card in its place', () => {
    const { mapper } = backgrounded()
    expect(mapper.list().map((item) => item.id)).toEqual([`codex:${turnId}:exec-1`, `codex:${turnId}:exec-1:output`])
    expect(parseChatItem(card(mapper))).toMatchObject({
      kind: 'subagent', status: 'running', state: 'running', shell: true, background: true, subagentType: 'shell',
      agentId: '4242', toolUseId: 'exec-1', description: 'npm run dev', summary: 'compiling',
    })
    expect(output(mapper)).toMatchObject({ status: 'running', parentToolUseId: `codex:${turnId}:exec-1`, command: "/bin/zsh -lc 'npm run dev'", output: 'compiling\r\n' })
  })
  it('streams output after the turn and ends the card when the process ends', () => {
    const { mapper, notify } = backgrounded()
    const updates = notify('item/commandExecution/outputDelta', { itemId: 'exec-1', delta: 'ready on :5173\r\n' })
    expect(updates.map((item) => item.kind)).toEqual(['command', 'subagent'])
    expect(card(mapper)).toMatchObject({ summary: 'ready on :5173' })
    expect(output(mapper)).toMatchObject({ output: 'compiling\r\nready on :5173\r\n' })
    // A later turn ending leaves it running.
    notify('turn/started', { turn: { id: 'turn-2' } })
    notify('turn/completed', { turn: { id: 'turn-2', status: 'completed', items: [] } })
    expect(card(mapper)).toMatchObject({ state: 'running' })
    // Terminated: Codex fails the item with exit code -1.
    notify('item/completed', { item: { ...exec, status: 'failed', exitCode: -1, durationMs: 9000, aggregatedOutput: 'compiling\r\nready on :5173\r\n' } })
    expect(card(mapper)).toMatchObject({ kind: 'subagent', state: 'stopped', status: 'interrupted', durationMs: 9000, summary: 'ready on :5173' })
    expect(output(mapper)).toMatchObject({ status: 'interrupted', output: 'compiling\r\nready on :5173\r\n' })
    expect(notify('item/commandExecution/outputDelta', { itemId: 'exec-1', delta: 'late\n' })).toEqual([])
  })
  it('keeps a shell running when its turn is settled twice (interrupt, then turn/completed)', () => {
    const { mapper, notify } = harness()
    notify('item/started', { item: exec })
    // turn/interrupt leaves the process running (codex-cli 0.177.4): its output goes on under the old turn.
    mapper.settle(turnId, 'interrupted')
    notify('turn/completed', { turn: { id: turnId, status: 'interrupted', items: [] } })
    notify('item/commandExecution/outputDelta', { itemId: 'exec-1', delta: 'tick 8\n' })
    expect(card(mapper)).toMatchObject({ state: 'running', summary: 'tick 8' })
    expect(output(mapper)).toMatchObject({ status: 'running' })
    // Closing the chat ends it with the app-server.
    mapper.settle(undefined, 'interrupted')
    expect(card(mapper)).toMatchObject({ state: 'stopped' })
    expect(output(mapper)).toMatchObject({ status: 'interrupted' })
  })
  it('keeps a shell running when turn/completed lists it still in progress', () => {
    const { mapper, notify } = harness()
    notify('item/started', { item: exec })
    notify('turn/completed', { turn: { id: turnId, status: 'completed', items: [{ ...exec, status: 'inProgress', aggregatedOutput: null }] } })
    expect(card(mapper)).toMatchObject({ state: 'running', shell: true })
    notify('item/commandExecution/outputDelta', { itemId: 'exec-1', delta: 'tick 2\n' })
    expect(card(mapper)).toMatchObject({ state: 'running', summary: 'tick 2' })
    expect(output(mapper)).toMatchObject({ status: 'running', output: 'tick 2\n' })
  })
  it('keeps a shell an interrupt already backgrounded running when turn/completed lists it in progress', () => {
    const { mapper, notify } = harness()
    notify('item/started', { item: exec })
    mapper.settle(turnId, 'interrupted')
    notify('turn/completed', { turn: { id: turnId, status: 'interrupted', items: [{ ...exec, status: 'inProgress', aggregatedOutput: null }] } })
    expect(card(mapper)).toMatchObject({ state: 'running' })
    notify('item/commandExecution/outputDelta', { itemId: 'exec-1', delta: 'tick 8\n' })
    expect(output(mapper)).toMatchObject({ status: 'running', output: 'tick 8\n' })
    // Its real completion still ends it.
    notify('item/completed', { item: { ...exec, status: 'failed', exitCode: -1 } })
    expect(card(mapper)).toMatchObject({ state: 'stopped' })
  })
  it('leaves commands that end within their turn, or that are not unified-exec starts, as commands', () => {
    const { mapper, notify } = harness()
    notify('item/started', { item: exec })
    notify('item/completed', { item: { ...exec, status: 'completed', exitCode: 0 } })
    notify('item/started', { item: { ...command, id: 'plain', processId: '7' } })
    notify('turn/completed', { turn: { id: turnId, status: 'completed', items: [] } })
    expect(mapper.list().map((item) => [item.kind, item.status])).toEqual([['command', 'completed'], ['command', 'completed']])
  })
  it('ends a shell Codex no longer has', () => {
    const { mapper } = backgrounded()
    expect(mapper.endShell(`codex:${turnId}:exec-1`).map((item) => item.status)).toEqual(['interrupted', 'interrupted'])
    expect(card(mapper)).toMatchObject({ state: 'stopped' })
    expect(mapper.endShell(`codex:${turnId}:exec-1`)).toEqual([])
  })
  it('replays a command that outlived its turn as an ended shell card', () => {
    const mapper = new CodexItemMapper()
    mapper.replay({ id: 'old', status: 'completed', completedAt: 100, items: [
      { ...exec, status: 'failed', exitCode: -1, aggregatedOutput: 'tick 1\r\ntick 2\r\n', completedAtMs: 108_000, durationMs: 8000 },
      { ...exec, id: 'quick', status: 'completed', exitCode: 0, aggregatedOutput: 'ok', completedAtMs: 99_000 },
    ] })
    expect(mapper.list().map((item) => [item.id, item.kind, item.status])).toEqual([
      ['codex:old:exec-1', 'subagent', 'interrupted'],
      ['codex:old:quick', 'command', 'completed'],
      ['codex:old:exec-1:output', 'command', 'interrupted'],
    ])
    expect(card(mapper)).toMatchObject({ state: 'stopped', shell: true, summary: 'tick 2', agentId: '4242', durationMs: 8000 })
    expect(mapper.list().find((item) => item.id === 'codex:old:exec-1:output')).toMatchObject({ output: 'tick 1\r\ntick 2\r\n', status: 'interrupted' })
  })
  it('leaves a command that outlived its turn inline, with its full output, when asked to', () => {
    const mapper = new CodexItemMapper()
    mapper.replay({ id: 'old', status: 'completed', completedAt: 100, items: [
      { ...exec, status: 'failed', exitCode: -1, aggregatedOutput: 'tick 1\ntick 2\n', completedAtMs: 108_000, durationMs: 8000 },
    ] }, { shells: false })
    expect(mapper.list()).toMatchObject([{ id: 'codex:old:exec-1', kind: 'command', output: 'tick 1\ntick 2\n' }])
    expect(mapper.list().some((item) => item.kind === 'subagent' || item.parentToolUseId)).toBe(false)
  })
})
