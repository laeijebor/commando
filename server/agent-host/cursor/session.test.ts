import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions, AgentUsage, ModelListItem, RunResult, SDKAgentInfo, SDKUserMessage, SendOptions, SteerAckOutcome } from '@cursor/sdk'
import { MAX_CHAT_IMAGES, MAX_CHAT_ITEMS, MAX_QUEUED_MESSAGES, parseChatSessionInfo } from '../../../shared/agent-chat.js'
import type { AgentSessionSpec } from '../session.js'
import { CURSOR_SETTING_SOURCES, CursorChatSession, cursorImageMime, cursorModels, cursorModelSelection, cursorPermissions, isCursorAuthError, normalizeCloudRepoUrl } from './session.js'
import type { CursorMcpCli, CursorMcpLoginProcess } from './mcp.js'
import type { CursorAgent, CursorHistory, CursorRun, CursorSdk } from './sdk.js'

const models: ModelListItem[] = [
  { id: 'auto', displayName: 'Auto', description: 'Automatic' },
  { id: 'test-model', displayName: 'Test', parameters: [
    { id: 'reasoning_effort', values: [{ value: 'low' }, { value: 'high' }, { value: 'extreme' }] },
    { id: 'fast', values: [{ value: 'true' }, { value: 'false' }] },
  ] },
]
const liveModels: ModelListItem[] = [
  { id: 'auto-smart', displayName: 'Auto', parameters: [{ id: 'optimize_for', values: [{ value: 'intelligence' }, { value: 'balanced' }, { value: 'cost' }] }] },
  { id: 'default', displayName: 'Auto' },
  { id: 'gpt-5.5', displayName: 'GPT-5.5', parameters: [
    { id: 'reasoning', values: ['none', 'low', 'medium', 'high', 'extra-high'].map((value) => ({ value })) },
    { id: 'fast', values: [{ value: 'false' }, { value: 'true' }] },
  ] },
]
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
class FakeRun implements CursorRun {
  readonly done = deferred<RunResult>()
  wait = vi.fn(() => this.done.promise)
  cancel = vi.fn(async () => { this.finish('cancelled') })
  steer = vi.fn(async (_text: string): Promise<SteerAckOutcome> => 'complete_delivered')
  finish(status: RunResult['status'] = 'finished', error?: RunResult['error'], extra?: RunResult['usage'] | RunResult['git']) {
    const git = extra && 'branches' in extra ? extra : undefined
    const usage = extra && !('branches' in extra) ? extra : undefined
    this.done.resolve({ id: 'run', status, error, ...(usage ? { usage } : {}), ...(git ? { git } : {}) })
  }
}
class FakeSdk implements CursorSdk {
  readonly runs: FakeRun[] = []
  readonly sends: { message: SDKUserMessage; options: SendOptions }[] = []
  readonly loginResult = deferred<{ email?: string }>()
  loginOptions?: Parameters<CursorSdk['login']>[0]
  agent: CursorAgent = {
    agentId: 'agent-123',
    send: async (message, options) => {
      this.sends.push({ message, options })
      const run = new FakeRun()
      this.runs.push(run)
      return run
    },
    reload: vi.fn(async () => undefined),
    close: vi.fn(),
  }
  authStatus = vi.fn(async (): ReturnType<CursorSdk['authStatus']> => ({ status: 'logged-in' }))
  login = vi.fn((options: Parameters<CursorSdk['login']>[0]) => {
    this.loginOptions = options
    options.signal.addEventListener('abort', () => this.loginResult.reject(new Error('aborted')), { once: true })
    return this.loginResult.promise
  })
  listModels = vi.fn(async () => models)
  create = vi.fn(async (_options: AgentOptions) => this.agent)
  resume = vi.fn(async (_id: string, _options: AgentOptions) => this.agent)
  history = vi.fn(async (_id: string, _cwd: string, _runtime?: 'local' | 'cloud'): Promise<CursorHistory> => ({ turns: [], skipped: 0 }))
  getAgent = vi.fn(async (agentId: string): Promise<SDKAgentInfo> => ({
    agentId,
    name: 'Cloud Agent',
    summary: '',
    lastModified: Date.now(),
    runtime: 'cloud',
  }))
  delta(update: unknown, index = this.sends.length - 1) { this.sends[index].options.onDelta?.({ update: update as Parameters<NonNullable<SendOptions['onDelta']>>[0]['update'] }) }
}
function harness(
  spec: Partial<AgentSessionSpec> = {},
  mcpCli: CursorMcpCli | null = null,
  resolveRepoUrl?: (cwd: string) => Promise<string | undefined>,
) {
  const sdk = new FakeSdk()
  const session = new CursorChatSession({ paneId: '%3', cwd: '/tmp', permissionMode: 'bypassPermissions', env: {}, ...spec }, sdk, mcpCli, resolveRepoUrl)
  return { session, sdk }
}
async function running(spec: Partial<AgentSessionSpec> = {}) {
  const result = harness(spec)
  await result.session.start()
  result.session.send('Hello')
  await tick()
  return result
}

describe('Cursor helpers', () => {
  it('always declares sandbox policy and rejects unsupported modes', () => {
    expect(cursorPermissions('bypassPermissions')).toEqual({ sandboxOptions: { enabled: false } })
    expect(cursorPermissions('default')).toEqual({ sandboxOptions: { enabled: true } })
    expect(cursorPermissions('auto')).toEqual({ sandboxOptions: { enabled: false }, autoReview: true })
    expect(cursorPermissions('plan')).toEqual(cursorPermissions('default'))
    expect(cursorPermissions('plan', 'default')).toEqual(cursorPermissions('default'))
    expect(cursorPermissions('plan', 'auto')).toEqual(cursorPermissions('auto'))
    expect(cursorPermissions('plan', 'bypassPermissions')).toEqual(cursorPermissions('bypassPermissions'))
    for (const mode of ['acceptEdits', 'dontAsk'] as const) expect(() => cursorPermissions(mode)).toThrow('does not support')
    expect(cursorPermissions('plan', 'plan')).toEqual(cursorPermissions('default'))
  })
  it('maps model capabilities and emits only declared parameter values', () => {
    expect(cursorModels([...models, { id: 'bad id', displayName: 'Bad' }])).toEqual([
      { value: 'auto', resolvedModel: 'auto', displayName: 'Auto', description: 'Automatic', efforts: [] },
      { value: 'test-model', resolvedModel: 'test-model', displayName: 'Test', efforts: ['low', 'high'], supportsFast: true },
    ])
    expect(cursorModelSelection(models[1], 'high', true)).toEqual({ id: 'test-model', params: [{ id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'true' }] })
    expect(cursorModelSelection(models[1], 'medium', false)).toEqual({ id: 'test-model', params: [{ id: 'fast', value: 'false' }] })
    expect(cursorModelSelection(models[0], 'high', true)).toEqual({ id: 'auto' })
    for (const id of ['effort', 'reasoning']) expect(cursorModels([{ id: 'm', displayName: 'M', parameters: [{ id, values: [{ value: 'max' }] }] }])[0].efforts).toEqual(['max'])
  })
  it('maps live model names and extra-high effort without forwarding unrelated parameters', () => {
    expect(cursorModels(liveModels)).toMatchObject([
      { value: 'auto-smart', displayName: 'Auto (auto-smart)', efforts: [] },
      { value: 'default', displayName: 'Auto', efforts: [] },
      { value: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'], supportsFast: true },
    ])
    expect(cursorModelSelection(liveModels[0], 'high', true)).toEqual({ id: 'auto-smart' })
    expect(cursorModelSelection(liveModels[2], 'xhigh', true)).toEqual({ id: 'gpt-5.5', params: [{ id: 'reasoning', value: 'extra-high' }, { id: 'fast', value: 'true' }] })
    for (const id of ['effort', 'reasoning_effort', 'reasoning']) {
      const option = { id: 'm', displayName: 'M', parameters: [{ id, values: ['minimal', 'none', 'extra-high', 'xhigh'].map((value) => ({ value })) },
        ...['context', 'thinking', 'optimize_for'].map((id) => ({ id, values: [{ value: 'high' }] }))] }
      expect(cursorModels([option])[0].efforts).toEqual(['xhigh'])
      expect(cursorModelSelection(option, 'xhigh')).toEqual({ id: 'm', params: [{ id, value: 'xhigh' }] })
    }
  })
  it.each([{ name: 'AuthenticationError' }, { code: 'unauthenticated' }, new Error('[unknown] Invalid User API Key'), new Error('Invalid API key'), new Error('API key is required'), { status: 'error', error: { code: 'unauthenticated' } }])('recognizes auth rejection %j', (error) => {
    expect(isCursorAuthError(error)).toBe(true)
    expect(isCursorAuthError(new Error('Rate limit'))).toBe(false)
  })
  it.each(['unauthenticated', 'NOT_LOGGED_IN', 'INVALID_AUTH_ID', 'AGENT_REQUIRES_LOGIN', 'AUTH_TOKEN_NOT_FOUND', 'AUTH_TOKEN_EXPIRED', 'UNAUTHORIZED', 'BAD_API_KEY', 'BAD_USER_API_KEY'])('recognizes plain and nested auth code %s case-insensitively', (code) => {
    expect(isCursorAuthError({ code, message: 'Session expired' })).toBe(true)
    expect(isCursorAuthError({ status: 'error', error: { code, message: 'Session expired' } })).toBe(true)
    expect(isCursorAuthError({ status: 'error', error: { code: code.toLowerCase(), message: 'Session expired' } })).toBe(true)
  })
  it('sniffs supported image magic bytes', () => {
    expect(cursorImageMime(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe('image/png')
    expect(cursorImageMime(Buffer.from([255, 216, 255]))).toBe('image/jpeg')
    expect(cursorImageMime(Buffer.from('GIF89a'))).toBe('image/gif')
    expect(cursorImageMime(Buffer.from('RIFF1234WEBP'))).toBe('image/webp')
    expect(cursorImageMime(Buffer.from('<svg/>'))).toBeUndefined()
  })
})

describe('CursorChatSession', () => {
  it('creates lazily with the first prompt and the model selected after readiness', async () => {
    const { session, sdk } = harness()
    sdk.listModels.mockResolvedValue(liveModels)
    await session.start()
    expect(session.snapshot().session).toMatchObject({ status: 'idle', selectedModel: 'default' })
    expect(session.snapshot().session.sessionId).toBeUndefined()
    expect(sdk.create).not.toHaveBeenCalled()
    await session.configure({ model: 'gpt-5.5', effort: 'xhigh', fast: true })
    const prompt = `  ${'A'.repeat(100)}  `
    session.send(prompt); await tick()
    const model = { id: 'gpt-5.5', params: [{ id: 'reasoning', value: 'extra-high' }, { id: 'fast', value: 'true' }] }
    expect(sdk.create).toHaveBeenCalledWith({ name: 'A'.repeat(80), model, disallowedTools: ['askQuestion'], local: { cwd: '/tmp', settingSources: [...CURSOR_SETTING_SOURCES], sandboxOptions: { enabled: false } } })
    expect(sdk.sends[0]).toMatchObject({ message: { text: 'A'.repeat(100) }, options: { model } })
    expect(session.snapshot().session.sessionId).toBe('agent-123')
    session.close()
  })
  it.each([
    { requested: 'auto-smart', list: liveModels, selected: 'auto-smart' },
    { requested: 'missing', list: liveModels, selected: 'default' },
    { requested: undefined, list: models, selected: 'auto' },
    { requested: undefined, list: [liveModels[2]], selected: 'gpt-5.5' },
  ])('selects $selected from the available models', async ({ requested, list, selected }) => {
    const { session, sdk } = harness({ model: requested })
    sdk.listModels.mockResolvedValue(list)
    await session.start()
    expect(session.snapshot().session.selectedModel).toBe(selected)
    expect(sdk.create).not.toHaveBeenCalled()
    session.close()
  })
  it('shows the turn as running while the agent is created, and idle again if creation fails', async () => {
    const { session, sdk } = harness()
    await session.start()
    const created = deferred<CursorAgent>()
    sdk.create.mockReturnValueOnce(created.promise)
    session.send('First'); await tick()
    expect(session.snapshot().session.status).toBe('running')
    created.reject(new Error('create failed')); await tick()
    expect(session.snapshot().session.status).toBe('idle')
    session.close()
  })
  it('can retry failed lazy creation without losing readiness', async () => {
    const { session, sdk } = harness()
    await session.start()
    sdk.create.mockRejectedValueOnce(new Error('create failed'))
    session.send('First'); await tick()
    expect(session.snapshot().session.status).toBe('idle')
    expect(session.snapshot().session.sessionId).toBeUndefined()
    session.send('Retry'); await tick()
    expect(sdk.create).toHaveBeenCalledTimes(2)
    expect(sdk.create.mock.calls[1][0].name).toBe('Retry')
    expect(sdk.sends[0].message.text).toBe('Retry')
    session.close()
  })
  it('starts logged out, exposes browser login, then becomes ready without retaining credentials', async () => {
    const { session, sdk } = harness({ initialPrompt: 'Start' })
    sdk.authStatus.mockResolvedValue({ status: 'logged-out' })
    const commands = vi.fn()
    session.on('commands', commands)
    await session.start()
    expect(session.snapshot().session).toMatchObject({ status: 'idle', models: [], login: { state: 'required', reason: 'Cursor needs you to log in before this chat can start.' } })
    expect(sdk.create).not.toHaveBeenCalled()
    session.send('No'); await tick()
    expect(sdk.sends).toHaveLength(0)
    expect(session.queued).toHaveLength(0)
    session.send(' /login '); await tick()
    expect(session.snapshot().session.login).toEqual({ state: 'pending' })
    sdk.loginOptions!.onLoginUrl('https://cursor.com/login')
    expect(session.snapshot().session.login).toEqual({ state: 'pending', url: 'https://cursor.com/login' })
    session.send('Still no')
    sdk.loginResult.resolve({ email: 'user@example.com', apiKey: 'secret' } as { email: string })
    await tick()
    expect(session.snapshot().session).toMatchObject({ status: 'running', sessionId: 'agent-123', selectedModel: 'auto', models: cursorModels(models) })
    expect(session.snapshot().session.login).toBeUndefined()
    expect(JSON.stringify(session.snapshot())).not.toContain('secret')
    expect(sdk.sends[0].message.text).toBe('Start')
    expect(commands).toHaveBeenCalledWith(session.commands)
    expect('tui' in session).toBe(false)
    session.close()
  })
  it('uses an explicit key without calling auth status and selects the requested model', async () => {
    const { session, sdk } = harness({ env: { CURSOR_API_KEY: 'secret' }, model: 'test-model', effort: 'high', fast: true })
    await session.start()
    expect(sdk.authStatus).not.toHaveBeenCalled()
    expect(sdk.create).not.toHaveBeenCalled()
    expect(session.snapshot().session.sessionId).toBeUndefined()
    session.send('Hello'); await tick()
    expect(sdk.create).toHaveBeenCalledWith({ name: 'Hello', model: { id: 'test-model', params: [{ id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'true' }] }, disallowedTools: ['askQuestion'], local: { cwd: '/tmp', settingSources: [...CURSOR_SETTING_SOURCES], sandboxOptions: { enabled: false } } })
    expect(parseChatSessionInfo(session.snapshot().session)).not.toBeNull()
    session.close()
  })
  it.each([false, true])('serializes a send immediately after browser login behind readiness (existing agent: %s)', async (existing) => {
    const { session, sdk } = harness({ model: 'test-model', ...(existing ? { resume: 'old-agent' } : {}) })
    if (!existing) sdk.authStatus.mockResolvedValue({ status: 'logged-out' })
    await session.start()
    const readModels = deferred<ModelListItem[]>()
    sdk.listModels.mockReturnValueOnce(readModels.promise)
    session.send('/login'); await tick()
    sdk.loginResult.resolve({ email: 'user@example.com' })
    session.send('Right after login')
    await tick()
    expect(session.snapshot().session.login).toEqual({ state: 'pending' })
    expect(sdk.sends).toHaveLength(0)
    expect(session.snapshot().items.some((item) => item.kind === 'notice' && item.text.startsWith('Logged in'))).toBe(false)
    readModels.resolve(models); await tick()
    expect(session.snapshot().session.login).toBeUndefined()
    expect(sdk.sends).toHaveLength(1)
    expect(sdk.sends[0]).toMatchObject({ message: { text: 'Right after login' }, options: { model: { id: 'test-model' } } })
    expect(session.snapshot().items.some((item) => item.kind === 'notice' && item.level === 'error')).toBe(false)
    session.close()
  })
  it('streams deltas into one assistant message, then a command and another step', async () => {
    const { session, sdk } = await running()
    sdk.delta({ type: 'text-delta', text: 'Hi' }); sdk.delta({ type: 'text-delta', text: ' there' })
    expect(session.snapshot().items.filter((item) => item.kind === 'assistant_message')).toMatchObject([{ text: 'Hi there' }])
    sdk.delta({ type: 'tool-call-completed', callId: 's', toolCall: { type: 'shell', args: { command: 'pwd' }, result: { status: 'success', value: { stdout: '/tmp', stderr: '' } } } })
    sdk.delta({ type: 'text-delta', text: 'Done' })
    sdk.runs[0].finish(); await tick()
    expect(session.snapshot().items.filter((item) => item.kind === 'command')).toMatchObject([{ command: 'pwd', output: '/tmp', status: 'completed' }])
    expect(session.snapshot().session.status).toBe('idle')
    session.close()
  })
  it('shows delivered steers and puts reverted steers at the front of the queue', async () => {
    const { session, sdk } = await running()
    session.send('Steer'); await tick()
    expect(sdk.runs[0].steer).toHaveBeenCalledWith('Steer')
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'user_message', text: 'Steer', steered: true })
    session.send('Queued', [], { delivery: 'queue' }); await tick()
    sdk.runs[0].steer.mockResolvedValue('revert_to_followup')
    session.send('Reverted'); await tick()
    expect(session.queued.map((entry) => entry.text)).toEqual(['Reverted', 'Queued'])
    sdk.runs[0].finish(); await tick()
    expect(sdk.sends[1].message.text).toBe('Reverted\n\nQueued')
    expect(session.queued).toEqual([])
    session.close()
  })
  it('steers the whole queue in as one message', async () => {
    const { session, sdk } = await running()
    session.send('First', [], { delivery: 'queue' }); session.send('Second', [], { delivery: 'queue' }); await tick()
    session.updateQueue({ action: 'steer_all' }); await tick()
    expect(sdk.runs[0].steer).toHaveBeenCalledWith('First\n\nSecond')
    expect(session.queued).toEqual([])
    session.close()
  })
  it('keeps queue order when Steer all takes a batch with images, which Cursor cannot steer', async () => {
    const { session, sdk } = await running()
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `${i}.png` }))
    session.send('First', six, { delivery: 'queue' }); session.send('Second', six, { delivery: 'queue' }); await tick()
    session.updateQueue({ action: 'steer_all' }); await tick()
    expect(sdk.runs[0].steer).not.toHaveBeenCalled()
    expect(session.queued.map((entry) => entry.text)).toEqual(['First', 'Second'])
    session.close()
  })
  it('queues when steer is absent and supports editing, removing and bounded queues', async () => {
    const { session, sdk } = await running()
    sdk.runs[0].steer = undefined as never
    session.send('First'); await tick()
    const id = session.queued[0].id
    session.updateQueue({ action: 'edit', id, text: 'Edited' })
    for (let i = 1; i <= MAX_QUEUED_MESSAGES; i++) session.send(String(i), [], { delivery: 'queue' })
    await tick()
    expect(session.queued).toHaveLength(MAX_QUEUED_MESSAGES)
    session.updateQueue({ action: 'remove', id })
    expect(session.queued).toHaveLength(MAX_QUEUED_MESSAGES - 1)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', text: 'The message queue is full.' })
    session.close()
  })
  it('interrupts pending steering without waiting for its acknowledgement first', async () => {
    const { session, sdk } = await running()
    const steer = deferred<SteerAckOutcome>()
    sdk.runs[0].steer.mockReturnValue(steer.promise)
    sdk.runs[0].cancel.mockImplementation(async () => { steer.resolve('revert_to_followup'); sdk.runs[0].finish('cancelled') })
    session.send('Steer'); await tick()
    await session.interrupt()
    expect(sdk.runs[0].cancel).toHaveBeenCalledTimes(1)
    session.close()
  })
  it('interrupts active runs, settles items and drops named queued messages', async () => {
    const { session, sdk } = await running()
    sdk.delta({ type: 'text-delta', text: 'Working' })
    session.send('Drop', [], { delivery: 'queue' }); await tick()
    await session.interrupt(session.queued.map((entry) => entry.id)); await tick()
    expect(sdk.runs[0].cancel).toHaveBeenCalledTimes(1)
    expect(session.snapshot().items.at(-1)).toMatchObject({ text: 'Working', status: 'interrupted' })
    expect(session.queued).toEqual([])
    session.close()
  })
  it('re-resumes stale permission options on the next send and keeps model switches sticky', async () => {
    const { session, sdk } = await running({ permissionMode: 'default' })
    await session.configure({ model: 'test-model', effort: 'high', fast: true, permissionMode: 'auto' })
    expect(sdk.resume).not.toHaveBeenCalled()
    sdk.runs[0].finish(); await tick()
    session.send('Next'); await tick()
    expect(sdk.agent.close).toHaveBeenCalledTimes(1)
    expect(sdk.resume).toHaveBeenCalledWith('agent-123', { model: cursorModelSelection(models[1], 'high', true), disallowedTools: ['askQuestion'], local: { cwd: '/tmp', settingSources: [...CURSOR_SETTING_SOURCES], sandboxOptions: { enabled: false }, autoReview: true } })
    expect(sdk.sends[1].options.model).toEqual(cursorModelSelection(models[1], 'high', true))
    await session.configure({ effort: 'medium' })
    await session.configure({ model: 'unknown' })
    await session.configure({ permissionMode: 'acceptEdits' })
    expect(session.snapshot().session).toMatchObject({ effort: 'high', permissionMode: 'auto', selectedModel: 'test-model' })
    sdk.runs[1].finish(); await tick()
    session.send('Again'); await tick()
    expect(sdk.sends[2].options.model).toEqual(sdk.sends[1].options.model)
    expect(sdk.resume).toHaveBeenCalledTimes(1)
    session.close()
  })
  it('sends plan mode and maps createPlan, then Implement leaves plan mode', async () => {
    const { session, sdk } = harness({ permissionMode: 'plan', prePlanPermissionMode: 'bypassPermissions' })
    await session.start()
    session.send('Plan'); await tick()
    expect(sdk.sends[0].options.mode).toBe('plan')
    expect(sdk.create.mock.calls[0][0].local).toEqual({ cwd: '/tmp', settingSources: [...CURSOR_SETTING_SOURCES], sandboxOptions: { enabled: false } })
    expect(session.snapshot().session.prePlanPermissionMode).toBe('bypassPermissions')
    sdk.delta({ type: 'tool-call-completed', callId: 'p', toolCall: { type: 'createPlan', args: { plan: '# Plan\nDo this' } } })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'plan', text: '# Plan\nDo this' })
    sdk.runs[0].finish(); await tick()
    session.send('Implement', [], { permissionMode: 'bypassPermissions' }); await tick()
    expect(sdk.sends[1].options.mode).toBe('agent')
    expect(session.snapshot().session.prePlanPermissionMode).toBeUndefined()
    expect(sdk.resume).toHaveBeenCalledWith('agent-123', expect.objectContaining({ local: { cwd: '/tmp', settingSources: [...CURSOR_SETTING_SOURCES], sandboxOptions: { enabled: false } } }))
    session.close()
  })
  it('requests a restart with current settings when an unsandboxed chat switches to sandboxing', async () => {
    const { session, sdk } = await running()
    sdk.runs[0].finish(); await tick()
    const restart = vi.fn(() => expect(session.snapshot().session.permissionMode).toBe('default'))
    session.on('restart', restart)
    await session.configure({ permissionMode: 'default' })
    expect(restart).toHaveBeenCalledTimes(1)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'info', text: "Restarting this chat so Cursor's sandbox can turn on." })
    expect(sdk.resume).not.toHaveBeenCalled()
    await session.configure({ permissionMode: 'default' })
    expect(restart).toHaveBeenCalledTimes(1)
    // A send before the restart happens is refused and asks for the restart again.
    session.send('Blocked if restart failed'); await tick()
    expect(sdk.sends).toHaveLength(1)
    expect(sdk.resume).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledTimes(2)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: "Message not sent: Cursor's sandbox can't turn on until this chat restarts; it restarts when idle, then send this again (or switch to Full access)" })
    session.close()
  })
  it('refuses to turn the sandbox on mid-turn or with queued messages, since the restart would drop them', async () => {
    const { session, sdk } = await running()
    const restart = vi.fn()
    session.on('restart', restart)
    await session.configure({ permissionMode: 'default' })
    expect(session.snapshot().session.permissionMode).toBe('bypassPermissions')
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: expect.stringContaining('switch once this turn has finished and nothing is queued') })
    session.send('Later', [], { delivery: 'queue' }); await tick()
    sdk.runs[0].finish(); await tick()
    expect(sdk.sends.map((send) => send.message.text)).toEqual(['Hello', 'Later'])
    expect(restart).not.toHaveBeenCalled()
    session.hostNotice('error', 'Restart failed: no pane')
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: 'Restart failed: no pane' })
    session.close()
  })
  it('allows sandboxing before any unsandboxed run and requests restart after one runs', async () => {
    const { session, sdk } = harness()
    const restart = vi.fn()
    session.on('restart', restart)
    await session.start()
    await session.configure({ permissionMode: 'default' })
    expect(restart).not.toHaveBeenCalled()
    session.send('Sandboxed'); await tick()
    expect(sdk.create.mock.calls[0][0].local?.sandboxOptions?.enabled).toBe(true)
    sdk.runs[0].finish(); await tick()
    await session.configure({ permissionMode: 'bypassPermissions' })
    session.send('Full access'); await tick()
    expect(sdk.sends).toHaveLength(2)
    sdk.runs[1].finish(); await tick()
    await session.configure({ permissionMode: 'default' })
    expect(restart).toHaveBeenCalledTimes(1)
    session.close()
  })
  it('keeps plan mode on its pre-plan policy and does not restart for unsandboxed modes', async () => {
    const { session, sdk } = await running()
    const restart = vi.fn()
    session.on('restart', restart)
    await session.configure({ permissionMode: 'plan' })
    expect(session.snapshot().session.prePlanPermissionMode).toBe('bypassPermissions')
    expect(restart).not.toHaveBeenCalled()
    sdk.runs[0].finish(); await tick()
    session.send('Plan'); await tick()
    expect(sdk.sends[1].options.mode).toBe('plan')
    expect(sdk.resume.mock.calls[0][1].local?.sandboxOptions?.enabled).toBe(false)
    expect(restart).not.toHaveBeenCalled()
    session.close()
  })
  it('starts a plan without pre-plan mode sandboxed', async () => {
    const { session, sdk } = await running({ permissionMode: 'plan' })
    expect(sdk.create.mock.calls[0][0].local?.sandboxOptions?.enabled).toBe(true)
    expect(sdk.sends[0].options.mode).toBe('plan')
    session.close()
  })
  it('becomes idle after a per-send sandbox switch is blocked so the host can restart', async () => {
    const { session, sdk } = await running()
    sdk.runs[0].finish(); await tick()
    const idle = vi.fn()
    session.on('session', (info) => { if (info.status === 'idle' && !session.busy) idle() })
    const restart = vi.fn()
    session.on('restart', restart)
    session.send('Switch', [], { permissionMode: 'default' }); await tick()
    expect(restart).toHaveBeenCalled()
    expect(idle).toHaveBeenCalled()
    expect(sdk.sends).toHaveLength(1)
    session.close()
  })
  it('replays resumed history and retains only the newest items', async () => {
    const { session, sdk } = harness({ resume: 'old-agent' })
    sdk.history.mockResolvedValue({ skipped: 0, turns: Array.from({ length: MAX_CHAT_ITEMS + 1 }, (_, i) => ({ type: 'agentConversationTurn', turn: { steps: [{ type: 'assistantMessage', message: { text: String(i) } }] } })) })
    await session.start()
    expect(sdk.resume).toHaveBeenCalledWith('old-agent', expect.objectContaining({ disallowedTools: ['askQuestion'], local: { cwd: '/tmp', settingSources: [...CURSOR_SETTING_SOURCES], sandboxOptions: { enabled: false } } }))
    expect(sdk.history).toHaveBeenCalledWith('agent-123', '/tmp')
    expect(session.snapshot().items).toHaveLength(MAX_CHAT_ITEMS)
    expect(session.snapshot().items[0]).toMatchObject({ text: '1' })
    session.close()
  })
  it('requires login after a mid-run auth failure and requeues the input until login succeeds', async () => {
    const { session, sdk } = await running()
    session.send('Follow-up', [], { delivery: 'queue' }); await tick()
    sdk.runs[0].finish('error', { code: 'AUTH_TOKEN_EXPIRED', message: 'Session expired' }); await tick()
    expect(session.snapshot().session.login).toMatchObject({ state: 'required', reason: expect.stringContaining('saved login') })
    expect(session.queued.map((entry) => entry.text)).toEqual(['Hello', 'Follow-up'])
    session.send('Blocked'); expect(session.queued).toHaveLength(2)
    session.send('/login'); await tick()
    sdk.loginResult.resolve({}); await tick()
    expect(sdk.sends[1].message.text).toBe('Hello\n\nFollow-up')
    expect(session.queued).toEqual([])
    expect(sdk.create).toHaveBeenCalledTimes(1)
    expect(sdk.listModels).toHaveBeenCalledTimes(2)
    session.close()
  })
  it('keeps history failures informational and the resumed agent usable', async () => {
    const { session, sdk } = harness({ resume: 'old-agent' })
    sdk.history.mockRejectedValue(new Error('history unavailable'))
    await session.start()
    expect(session.snapshot().session.status).toBe('idle')
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'info', text: "Couldn't load this chat's earlier messages: history unavailable" })
    session.send('Continue'); await tick()
    expect(sdk.sends[0].message.text).toBe('Continue')
    session.close()
  })
  it('reports skipped history once and never replays history after re-login recreates the handle', async () => {
    const { session, sdk } = harness({ resume: 'old-agent' })
    sdk.history.mockResolvedValue({ skipped: 2, turns: [{ type: 'agentConversationTurn', turn: { steps: [{ type: 'assistantMessage', message: { text: 'Earlier' } }] } }] })
    await session.start()
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'info', text: "2 earlier Cursor turns couldn't be loaded." })
    await session.configure({ permissionMode: 'default' })
    sdk.resume.mockRejectedValueOnce({ code: 'AUTH_TOKEN_EXPIRED', message: 'Session expired' })
    session.send('Continue'); await tick()
    session.send('/login'); await tick()
    sdk.loginResult.resolve({}); await tick()
    expect(sdk.history).toHaveBeenCalledTimes(1)
    expect(sdk.resume).toHaveBeenCalledTimes(3)
    expect(session.snapshot().items.filter((item) => item.kind === 'assistant_message' && item.text === 'Earlier')).toHaveLength(1)
    expect(sdk.sends[0].message.text).toBe('Continue')
    session.close()
  })
  it.each([false, true])('removes rejected environment keys after login and still redacts them (shared env: %s)', async (shared) => {
    vi.stubEnv('CURSOR_API_KEY', 'rejected-test-key')
    const env = shared ? process.env : { CURSOR_API_KEY: 'rejected-test-key' }
    const { session, sdk } = harness({ env })
    try {
      sdk.listModels.mockRejectedValueOnce({ code: 'BAD_USER_API_KEY', message: 'Rejected' })
      await session.start()
      expect(session.snapshot().session.login?.state).toBe('required')
      session.send('/login'); await tick()
      sdk.loginResult.resolve({}); await tick()
      expect(process.env.CURSOR_API_KEY).toBeUndefined()
      expect(env.CURSOR_API_KEY).toBeUndefined()
      expect(session.snapshot().session.login).toBeUndefined()
      sdk.agent.send = async () => { throw new Error('Network error for rejected-test-key') }
      session.send('Check redaction'); await tick()
      expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: 'Message not sent: Network error for [redacted]' })
      expect(JSON.stringify(session.snapshot())).not.toContain('rejected-test-key')
    } finally { session.close(); await tick(); vi.unstubAllEnvs() }
  })
  it.each(['send', 'login'])('retries a startup failure without an agent on the next %s', async (retry) => {
    const { session, sdk } = harness()
    sdk.listModels.mockRejectedValueOnce(new Error('disk unavailable'))
    await session.start()
    expect(session.snapshot().session.status).toBe('idle')
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: "Couldn't start Cursor: disk unavailable. Sending a message retries." })
    session.send(retry === 'send' ? 'Retry' : '/login'); await tick()
    if (retry === 'login') { sdk.loginResult.resolve({}); await tick(); session.send('Retry'); await tick() }
    expect(sdk.create).toHaveBeenCalledTimes(1)
    expect(sdk.sends[0].message.text).toBe('Retry')
    expect(session.snapshot().session.status).toBe('running')
    session.close()
  })
  it('recovers a ready failure after browser login on the next send', async () => {
    const { session, sdk } = harness()
    sdk.authStatus.mockResolvedValue({ status: 'logged-out' })
    await session.start()
    sdk.listModels.mockRejectedValueOnce(new Error('disk unavailable'))
    session.send('/login'); await tick()
    sdk.authStatus.mockResolvedValue({ status: 'logged-in' })
    sdk.loginResult.resolve({}); await tick()
    expect(session.snapshot().session.status).toBe('idle')
    expect(session.snapshot().session.login).toBeUndefined()
    session.send('Retry ready'); await tick()
    expect(sdk.create).toHaveBeenCalledTimes(1)
    expect(sdk.sends[0].message.text).toBe('Retry ready')
    session.close()
  })
  it('keeps the existing agent usable when reloading models after login fails', async () => {
    const { session, sdk } = harness({ resume: 'old-agent' })
    await session.start()
    sdk.listModels.mockRejectedValueOnce(new Error('models unavailable'))
    session.send('/login'); await tick()
    sdk.loginResult.resolve({}); await tick()
    expect(session.snapshot().session.status).toBe('idle')
    expect(session.snapshot().session.login).toBeUndefined()
    expect(session.snapshot().items.some((item) => item.kind === 'notice' && item.level === 'error' && item.text.includes('models unavailable'))).toBe(true)
    session.send('Continue'); await tick()
    expect(sdk.sends[0].message.text).toBe('Continue')
    expect(sdk.resume).toHaveBeenCalledTimes(1)
    expect(sdk.create).not.toHaveBeenCalled()
    expect(sdk.listModels).toHaveBeenCalledTimes(2)
    session.close()
  })
  it('handles rejected explicit keys without emitting them', async () => {
    const { session, sdk } = harness({ env: { CURSOR_API_KEY: 'secret-key' } })
    sdk.listModels.mockRejectedValue(new Error('Invalid API key secret-key'))
    await session.start()
    expect(session.snapshot().session.login?.reason).toBe('CURSOR_API_KEY was rejected by Cursor; unset it or replace it, then log in.')
    expect(JSON.stringify(session.snapshot())).not.toContain('secret-key')
    expect(sdk.create).not.toHaveBeenCalled()
    session.close()
  })
  it('cancels a pending login quietly and reports login and ordinary startup failures', async () => {
    const { session, sdk } = harness()
    sdk.authStatus.mockResolvedValue({ status: 'logged-out' })
    await session.start()
    session.send('/login'); await tick()
    session.send('/login cancel'); await tick()
    expect(sdk.loginOptions!.signal.aborted).toBe(true)
    expect(session.snapshot().session.login?.state).toBe('required')
    expect(session.snapshot().items.filter((item) => item.kind === 'notice' && item.level === 'error')).toHaveLength(0)
    session.close()
    const other = harness()
    other.sdk.listModels.mockRejectedValue(new Error('disk failed'))
    await other.session.start()
    expect(other.session.snapshot().session).toMatchObject({ status: 'idle', error: 'disk failed' })
    other.session.close()
    const failed = harness()
    failed.sdk.authStatus.mockResolvedValue({ status: 'logged-out' })
    await failed.session.start()
    failed.session.send('/login'); await tick()
    failed.sdk.loginResult.reject(new Error('login failed')); await tick()
    expect(failed.session.snapshot().session.login).toEqual({ state: 'required', reason: 'login failed' })
    failed.session.close()
  })
  it('reads and sniffs images, queues them without steering and rejects unsupported input', async () => {
    const read = vi.fn(async () => Buffer.from('GIF89a'))
    const { session, sdk } = await running({ images: { read } as unknown as AgentSessionSpec['images'] })
    const images = [{ id: 'test.png' }]
    session.send('Picture', images); await tick()
    expect(sdk.runs[0].steer).not.toHaveBeenCalled()
    sdk.runs[0].finish(); await tick()
    expect(sdk.sends[1].message.images).toEqual([{ data: Buffer.from('GIF89a').toString('base64'), mimeType: 'image/gif' }])
    sdk.runs[1].finish(); await tick()
    read.mockResolvedValue(Buffer.from('svg'))
    session.send('Bad', images); await tick()
    expect(sdk.sends).toHaveLength(2)
    session.send('Many', Array.from({ length: MAX_CHAT_IMAGES + 1 }, () => images[0])); await tick()
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', text: 'Message not sent: Too many images' })
    session.close()
  })
  it('sends a video as a note after the text, without reading it as an image', async () => {
    const video = `${'e'.repeat(64)}.mov`
    const read = vi.fn()
    const stage = vi.fn(async (id: string, folder: string) => `/sessions/${folder}/${id}`)
    const { session, sdk } = await running({ images: { read, stage } as unknown as AgentSessionSpec['images'] })
    sdk.runs[0].finish(); await tick()
    session.send('Watch', [{ id: video, name: 'clip.mov' }]); await tick()
    expect(read).not.toHaveBeenCalled()
    const message = sdk.sends.at(-1)!.message
    expect(message.images).toBeUndefined()
    expect(message.text).toMatch(new RegExp(`^Watch\\n\\n\\[Attached video "clip\\.mov" is saved at: /sessions/[0-9a-f-]{36}/${video}\\]$`))
    expect(session.snapshot().items.filter((item) => item.kind === 'user_message').at(-1)).toMatchObject({ text: 'Watch', images: [{ id: video, name: 'clip.mov' }] })
    session.close()
  })
  it('closes once after cancellation, rejects unsupported controls and never answers', async () => {
    const { session, sdk } = await running()
    expect(session.answer('x', { kind: 'approval', decision: 'allow' })).toBe(false)
    await expect(session.controlTask('stop', 'a', 't')).rejects.toThrow('not available')
    expect(await session.subagentTranscript('a')).toMatchObject({ items: [], error: 'No saved transcript is available for this Cursor subagent.' })
    const closed = vi.fn()
    session.on('closed', closed)
    session.close(); session.close(); await tick()
    expect(sdk.runs[0].cancel).toHaveBeenCalledTimes(1)
    expect(sdk.agent.close).toHaveBeenCalledTimes(1)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(session.snapshot().session.status).toBe('closed')
  })

  it('manages MCP servers via reload and requests restart when auth changes after executor start', async () => {
    const loginDone = deferred<{ ok: boolean; error?: string }>()
    const cancel = vi.fn()
    const cli: CursorMcpCli = {
      run: vi.fn(async (args) => {
        if (args[1] === 'list') return { stdout: 'linear: requires_authentication\n', stderr: '', exitCode: 0 }
        return { stdout: '', stderr: '', exitCode: 0 }
      }),
      startLogin: vi.fn(async (): Promise<CursorMcpLoginProcess> => ({
        authUrl: Promise.resolve('https://mcp.linear.app/oauth/authorize'),
        done: loginDone.promise,
        cancel,
      })),
    }
    // Before an agent executor has been created, auth changes do not need a host restart.
    const beforeExec = harness({}, cli)
    const beforeRestart = vi.fn()
    beforeExec.session.on('restart', beforeRestart)
    await beforeExec.session.start()
    const authResult = await beforeExec.session.mcp({ action: 'authenticate', server: 'linear' })
    expect(authResult.authUrl).toBe('https://mcp.linear.app/oauth/authorize')
    loginDone.resolve({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(beforeRestart).not.toHaveBeenCalled()
    beforeExec.session.close()

    // Once an agent executor has started, reconnect reloads it and auth completion triggers a restart.
    const secondDone = deferred<{ ok: boolean; error?: string }>()
    vi.mocked(cli.startLogin).mockResolvedValueOnce({
      authUrl: Promise.resolve('https://mcp.linear.app/oauth/authorize?two=1'),
      done: secondDone.promise,
      cancel: vi.fn(),
    })
    const { session, sdk } = harness({}, cli)
    const restart = vi.fn()
    session.on('restart', restart)
    await session.start()
    session.send('Hi'); await tick()
    sdk.runs[0].finish(); await tick()

    await session.mcp({ action: 'reconnect', server: 'linear' })
    expect(sdk.agent.reload).toHaveBeenCalledTimes(1)

    const secondAuth = await session.mcp({ action: 'authenticate', server: 'linear' })
    expect(secondAuth.authUrl).toBe('https://mcp.linear.app/oauth/authorize?two=1')
    secondDone.resolve({ ok: true })
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1))
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', text: expect.stringContaining('MCP credentials updated for linear') })
    session.close()
  })

  const tempDirs: string[] = []
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('discovers slash commands and skills on start (logged-out and ready) and emits them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'commando-cursor-session-cmds-'))
    tempDirs.push(root)
    const cwd = join(root, 'repo')
    const home = join(root, 'home')
    await mkdir(join(cwd, '.cursor', 'commands'), { recursive: true })
    await mkdir(join(home, '.cursor', 'skills', 'helper'), { recursive: true })
    await writeFile(join(cwd, '.cursor', 'commands', 'ship.md'), '---\ndescription: Ship release\n---\n')
    await writeFile(join(home, '.cursor', 'skills', 'helper', 'SKILL.md'), '---\ndescription: Home helper\n---\n')

    const { session, sdk } = harness({ cwd, env: { HOME: home } })
    sdk.authStatus.mockResolvedValue({ status: 'logged-out' })
    const emitted: unknown[] = []
    session.on('commands', (list) => emitted.push(list))
    await session.start()
    await vi.waitFor(() => expect(session.commands.map((c) => c.name)).toEqual(['login', 'clear', 'helper', 'ship']))
    expect(emitted.at(-1)).toEqual(session.commands)
    session.close()
  })

  it('handles /clear when idle by resetting the conversation and replacing the timeline, and refuses while busy', async () => {
    const { session, sdk } = await running()
    const itemEvents: Array<{ items: unknown[]; replace?: true }> = []
    session.on('items', (items, replace) => itemEvents.push({ items, replace }))

    // Refused while a turn is running.
    session.send('/clear')
    expect(itemEvents.at(-1)).toMatchObject({
      replace: undefined,
      items: [{ kind: 'notice', level: 'error', text: 'Finish or stop the current turn before clearing the conversation.' }],
    })
    expect(sdk.agent.close).not.toHaveBeenCalled()

    sdk.runs[0].finish(); await tick()
    expect(session.snapshot().session.sessionId).toBe('agent-123')
    expect(session.snapshot().session.title).toBe('Hello')

    // Clears conversation when idle.
    session.send('/clear')
    expect(sdk.agent.close).toHaveBeenCalledTimes(1)
    expect(session.snapshot().session.sessionId).toBeUndefined()
    expect(session.snapshot().session.title).toBeUndefined()
    expect(session.snapshot().items).toMatchObject([{ kind: 'notice', level: 'info', text: 'Context cleared: Cursor starts a new conversation from here' }])
    expect(itemEvents.at(-1)).toMatchObject({
      replace: true,
      items: [{ kind: 'notice', level: 'info', text: 'Context cleared: Cursor starts a new conversation from here' }],
    })

    // Next send starts a fresh agent instead of resuming the cleared one.
    session.send('Fresh start'); await tick()
    expect(sdk.create).toHaveBeenCalledTimes(2)
    expect(sdk.resume).not.toHaveBeenCalled()
    session.close()
  })

  it('passes readableDirectories deduplicated with cwd as local.dirs', async () => {
    const { session, sdk } = harness({ cwd: '/repo', readableDirectories: ['/plans', '/repo', '/shared'] })
    await session.start()
    session.send('Check dirs'); await tick()
    expect(sdk.create.mock.calls[0][0].local?.dirs).toEqual(['/repo', '/plans', '/shared'])
    session.close()
  })

  it('loads subagent transcripts from conversationSteps or safe JSONL files and rejects unsafe paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'commando-cursor-subagent-'))
    tempDirs.push(root)
    const cwd = join(root, 'repo')
    const home = join(root, 'home')
    const outside = join(root, 'outside')
    const projectsDir = join(home, '.cursor', 'projects', 'repo', 'agent-transcripts', 'subagents')
    await mkdir(cwd, { recursive: true })
    await mkdir(projectsDir, { recursive: true })
    await mkdir(outside, { recursive: true })

    const safeTranscript = join(projectsDir, 'sub-file.jsonl')
    await writeFile(safeTranscript, [
      JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: 'Inspect code' }] } }),
      JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'Looks good' }] } }),
    ].join('\n'))
    const unsafeTranscript = join(outside, 'secret.jsonl')
    await writeFile(unsafeTranscript, JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'secret' }] } }))

    const { session, sdk } = await running({ cwd, env: { HOME: home } })
    // 1. Subagent with inline conversationSteps
    sdk.delta({
      type: 'tool-call-completed',
      callId: 't-steps',
      toolCall: {
        type: 'task',
        args: { description: 'Steps agent', prompt: 'Do work' },
        result: {
          status: 'success',
          value: {
            agentId: 'sub-steps',
            conversationSteps: [{ type: 'assistantMessage', message: { text: 'From steps' } }],
          },
        },
      },
    })
    // 2. Subagent with safe transcriptPath inside ~/.cursor/projects
    sdk.delta({
      type: 'tool-call-completed',
      callId: 't-file',
      toolCall: {
        type: 'task',
        args: { description: 'File agent', prompt: 'Do work' },
        result: { status: 'success', value: { agentId: 'sub-file', transcriptPath: safeTranscript } },
      },
    })
    // 3. Subagent with unsafe transcriptPath outside ~/.cursor/projects and cwd
    sdk.delta({
      type: 'tool-call-completed',
      callId: 't-unsafe',
      toolCall: {
        type: 'task',
        args: { description: 'Unsafe agent', prompt: 'Do work' },
        result: { status: 'success', value: { agentId: 'sub-unsafe', transcriptPath: unsafeTranscript } },
      },
    })

    const fromSteps = await session.subagentTranscript('sub-steps')
    expect(fromSteps.error).toBeUndefined()
    expect(fromSteps.items).toMatchObject([{ kind: 'assistant_message', text: 'From steps' }])

    const fromFile = await session.subagentTranscript('sub-file')
    expect(fromFile.error).toBeUndefined()
    expect(fromFile.items).toMatchObject([
      { kind: 'user_message', text: 'Inspect code' },
      { kind: 'assistant_message', text: 'Looks good' },
    ])

    const fromUnsafe = await session.subagentTranscript('sub-unsafe')
    expect(fromUnsafe).toEqual({ items: [], error: 'No saved transcript is available for this Cursor subagent.' })
    session.close()
  })

  it('accumulates turn-ended and RunResult usage across turns without double-counting', async () => {
    const { session, sdk } = await running()

    // Turn 1 emits turn-ended delta during streaming, then resolves with RunResult.usage.
    sdk.delta({
      type: 'turn-ended',
      usage: { inputTokens: 1_000, outputTokens: 250, cacheReadTokens: 300, cacheWriteTokens: 50, reasoningTokens: 100 },
    })
    expect(session.snapshot().session.sessionUsage).toMatchObject({
      inputTokens: 1_000,
      outputTokens: 250,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      reasoningTokens: 100,
      totalTokens: 1_600,
    })

    // Finalizing the same run with RunResult.usage replaces the in-flight delta instead of double-counting.
    sdk.runs[0].finish('finished', undefined, {
      inputTokens: 1_000,
      outputTokens: 250,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      reasoningTokens: 100,
      totalTokens: 1_600,
    })
    await tick()
    expect(session.snapshot().session.sessionUsage).toMatchObject({
      inputTokens: 1_000,
      outputTokens: 250,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      reasoningTokens: 100,
      totalTokens: 1_600,
    })

    // Turn 2 reports usage only via RunResult.usage and adds cumulatively to Turn 1.
    session.send('Second turn'); await tick()
    sdk.runs[1].finish('finished', undefined, {
      inputTokens: 500,
      outputTokens: 150,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 650,
    })
    await tick()
    expect(session.snapshot().session.sessionUsage).toMatchObject({
      inputTokens: 1_500,
      outputTokens: 400,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      reasoningTokens: 100,
      totalTokens: 2_250,
    })
    expect(session.snapshot().session.contextUsage).toBeUndefined()
    expect(parseChatSessionInfo(session.snapshot().session)?.sessionUsage).toEqual(session.snapshot().session.sessionUsage)
    session.close()
  })

  it('refreshes authoritative server totals and billed cost via agent.getUsage() after a completed turn', async () => {
    const { session, sdk } = await running()
    const getUsage = vi.fn(async (): Promise<AgentUsage> => ({
      usage: {
        inputTokens: 10_000,
        outputTokens: 2_500,
        cacheReadTokens: 1_200,
        cacheWriteTokens: 500,
        reasoningTokens: 800,
        totalTokens: 14_200,
      },
      cost: { chargedCents: 4.2, rawCostCents: 5.5 },
      runs: [],
    }))
    sdk.agent.getUsage = getUsage

    sdk.runs[0].finish('finished', undefined, {
      inputTokens: 9_800,
      outputTokens: 2_400,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 12_200,
    })
    await vi.waitFor(() => expect(getUsage).toHaveBeenCalledTimes(1))
    await tick()

    expect(session.snapshot().session.sessionUsage).toMatchObject({
      inputTokens: 10_000,
      outputTokens: 2_500,
      cacheReadTokens: 1_200,
      cacheWriteTokens: 500,
      reasoningTokens: 800,
      totalTokens: 14_200,
      chargedCents: 4.2,
      rawCostCents: 5.5,
    })
    expect(parseChatSessionInfo(session.snapshot().session)?.sessionUsage).toEqual(session.snapshot().session.sessionUsage)
    session.close()
  })

  it('ignores agent.getUsage() failures and eventual-consistency zero totals without breaking the turn', async () => {
    const { session, sdk } = await running()
    const getUsage = vi.fn()
      .mockRejectedValueOnce(new Error('usage backend unavailable'))
      .mockResolvedValueOnce({
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
        cost: { chargedCents: 0, rawCostCents: 9.5 },
        runs: [],
      })
    sdk.agent.getUsage = getUsage

    sdk.runs[0].finish('finished', undefined, {
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 1_000,
    })
    await vi.waitFor(() => expect(getUsage).toHaveBeenCalledTimes(1))
    await tick()

    expect(session.snapshot().session.status).toBe('idle')
    expect(session.snapshot().session.sessionUsage).toMatchObject({ inputTokens: 800, outputTokens: 200, totalTokens: 1_000 })
    expect(session.snapshot().items.some((item) => item.kind === 'notice' && item.level === 'error')).toBe(false)

    // Turn 2: server returns 0 tokens (lagging billing events) with plan-included cost -> keep local tokens, attach cost.
    session.send('Second'); await tick()
    sdk.runs[1].finish('finished', undefined, {
      inputTokens: 400,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 500,
    })
    await vi.waitFor(() => expect(getUsage).toHaveBeenCalledTimes(2))
    await tick()

    expect(session.snapshot().session.sessionUsage).toMatchObject({
      inputTokens: 1_200,
      outputTokens: 300,
      totalTokens: 1_500,
      chargedCents: 0,
      rawCostCents: 9.5,
    })
    session.close()
  })

  it('resets sessionUsage on /clear and discards any in-flight getUsage() from before the clear', async () => {
    const { session, sdk } = await running()
    const pendingUsage = deferred<AgentUsage>()
    sdk.agent.getUsage = vi.fn(() => pendingUsage.promise)

    sdk.delta({ type: 'turn-ended', usage: { inputTokens: 2_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 } })
    sdk.runs[0].finish()
    await tick()
    expect(session.snapshot().session.sessionUsage).toMatchObject({ totalTokens: 2_500 })

    // Clear while getUsage() is still pending.
    session.send('/clear')
    expect(session.snapshot().session.sessionUsage).toBeUndefined()

    // Resolving the stale getUsage() must NOT resurrect pre-clear usage.
    pendingUsage.resolve({
      usage: { inputTokens: 2_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2_500 },
      cost: { chargedCents: 3, rawCostCents: 3 },
      runs: [],
    })
    await tick()
    expect(session.snapshot().session.sessionUsage).toBeUndefined()

    // Next turn accumulates cleanly from zero.
    sdk.agent.getUsage = undefined
    session.send('Fresh turn'); await tick()
    sdk.runs[1].finish('finished', undefined, {
      inputTokens: 300,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 400,
    })
    await tick()
    expect(session.snapshot().session.sessionUsage).toMatchObject({ inputTokens: 300, outputTokens: 100, totalTokens: 400 })
    expect(session.snapshot().session.sessionUsage?.chargedCents).toBeUndefined()
    session.close()
  })

  describe('Cursor cloud runtime', () => {
    it('normalizes shorthand, SSH, and HTTPS git repository URLs', () => {
      expect(normalizeCloudRepoUrl('acme/widget')).toBe('https://github.com/acme/widget')
      expect(normalizeCloudRepoUrl('git@github.com:acme/widget.git')).toBe('https://github.com/acme/widget')
      expect(normalizeCloudRepoUrl('ssh://git@github.com/acme/widget.git')).toBe('https://github.com/acme/widget')
      expect(normalizeCloudRepoUrl('https://github.com/acme/widget.git')).toBe('https://github.com/acme/widget')
    })

    it('creates a cloud agent without local options or disallowedTools and extracts PR/branch metadata', async () => {
      const { session, sdk } = harness({
        cloud: { repo: 'acme/widget', ref: 'main', autoCreatePr: true },
      })
      sdk.agent = { ...sdk.agent, agentId: 'bc-cloud-123' }
      await session.start()
      expect(session.snapshot().session.runtime).toBe('cloud')
      expect(session.snapshot().session.cloud).toEqual({
        repo: 'https://github.com/acme/widget',
        ref: 'main',
        autoCreatePr: true,
      })
      expect(parseChatSessionInfo(session.snapshot().session)?.cloud).toEqual({
        repo: 'https://github.com/acme/widget',
        ref: 'main',
        autoCreatePr: true,
      })

      session.send('Fix tests'); await tick()
      expect(sdk.create).toHaveBeenCalledTimes(1)
      const createOpts = sdk.create.mock.calls[0][0]
      expect(createOpts.local).toBeUndefined()
      expect(createOpts.disallowedTools).toBeUndefined()
      expect(createOpts.cloud).toEqual({
        repos: [{ url: 'https://github.com/acme/widget', startingRef: 'main' }],
        autoCreatePR: true,
      })

      // Streams deltas and captures branch + PR URL when the run finishes.
      sdk.delta({ type: 'text-delta', text: 'Opening a PR now.' })
      expect(session.snapshot().items.some((item) => item.kind === 'assistant_message' && item.text === 'Opening a PR now.')).toBe(true)
      sdk.runs[0].finish('finished', undefined, {
        branches: [{
          repoUrl: 'https://github.com/acme/widget',
          branch: 'cursor/fix-tests',
          prUrl: 'https://github.com/acme/widget/pull/99',
        }],
      })
      await tick()
      expect(session.snapshot().session.cloud).toEqual({
        repo: 'https://github.com/acme/widget',
        ref: 'main',
        branch: 'cursor/fix-tests',
        prUrl: 'https://github.com/acme/widget/pull/99',
        autoCreatePr: true,
      })
      session.close()
    })

    it('falls back to resolving the local git origin URL when cloud.repo is omitted', async () => {
      const resolveOrigin = vi.fn(async () => 'git@github.com:acme/from-git.git')
      const { session, sdk } = harness({ cloud: { autoCreatePr: true } }, null, resolveOrigin)
      await session.start()
      expect(resolveOrigin).toHaveBeenCalledWith('/tmp')
      expect(session.snapshot().session.cloud).toEqual({
        repo: 'https://github.com/acme/from-git',
        autoCreatePr: true,
      })
      session.send('Run in cloud'); await tick()
      expect(sdk.create.mock.calls[0][0].cloud).toEqual({
        repos: [{ url: 'https://github.com/acme/from-git' }],
        autoCreatePR: true,
      })
      session.close()
    })

    it('resumes a cloud agent via cloud history and getAgent metadata', async () => {
      const { session, sdk } = harness({
        resume: 'bc-existing',
        cloud: {},
      }, null, async () => undefined)
      sdk.agent = { ...sdk.agent, agentId: 'bc-existing' }
      sdk.getAgent.mockResolvedValue({
        agentId: 'bc-existing',
        name: 'Cloud Refactor',
        summary: '',
        lastModified: Date.now(),
        runtime: 'cloud',
        repos: ['https://github.com/acme/widget.git'],
      })
      sdk.history.mockResolvedValue({
        skipped: 0,
        turns: [{ type: 'agentConversationTurn', turn: { userMessage: { text: 'Earlier' }, steps: [{ type: 'assistantMessage', message: { text: 'Done' } }] } }],
        cloud: {
          repo: 'https://github.com/acme/widget',
          branch: 'cursor/refactor',
          prUrl: 'https://github.com/acme/widget/pull/7',
        },
      })
      await session.start()
      expect(sdk.resume).toHaveBeenCalledWith('bc-existing', expect.objectContaining({ cloud: {} }))
      expect(sdk.resume.mock.calls[0][1].local).toBeUndefined()
      expect(sdk.history).toHaveBeenCalledWith('bc-existing', '/tmp', 'cloud')
      expect(session.snapshot().session.title).toBe('Cloud Refactor')
      expect(session.snapshot().session.cloud).toEqual({
        repo: 'https://github.com/acme/widget',
        branch: 'cursor/refactor',
        prUrl: 'https://github.com/acme/widget/pull/7',
      })
      expect(session.snapshot().items).toMatchObject([
        { kind: 'user_message', text: 'Earlier' },
        { kind: 'assistant_message', text: 'Done' },
      ])
      session.close()
    })

    it('skips local sandbox restarts and MCP management, supports follow-up, interrupt, model switch, and /clear', async () => {
      const { session, sdk } = harness({ cloud: { repo: 'acme/widget', ref: 'main', autoCreatePr: true } })
      const restart = vi.fn()
      session.on('restart', restart)
      await session.start()

      // Local MCP management is cleanly disabled in cloud mode.
      expect(await session.mcp({ action: 'status' })).toEqual({
        servers: [],
        error: 'Local MCP management is not available in Cursor cloud chats.',
      })

      // First turn + interrupt.
      session.send('Turn one'); await tick()
      await session.interrupt()
      expect(sdk.runs[0].cancel).toHaveBeenCalledTimes(1)

      // Model/effort/fast + permission mode switching work without requesting a sandbox restart.
      await session.configure({ model: 'test-model', effort: 'high', fast: true, permissionMode: 'default' })
      expect(restart).not.toHaveBeenCalled()
      session.send('Turn two'); await tick()
      expect(sdk.sends).toHaveLength(2)
      expect(sdk.sends[1].options.model).toEqual({
        id: 'test-model',
        params: [{ id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'true' }],
      })
      sdk.runs[1].finish('finished', undefined, {
        branches: [{ repoUrl: 'https://github.com/acme/widget', branch: 'cursor/t2', prUrl: 'https://github.com/acme/widget/pull/12' }],
      })
      await tick()
      expect(session.snapshot().session.cloud?.prUrl).toBe('https://github.com/acme/widget/pull/12')

      // /clear resets sessionId and dynamic PR/branch while keeping launch cloud config.
      session.send('/clear')
      expect(session.snapshot().session.sessionId).toBeUndefined()
      expect(session.snapshot().session.cloud).toEqual({
        repo: 'https://github.com/acme/widget',
        ref: 'main',
        autoCreatePr: true,
      })
      session.close()
    })
  })
})
