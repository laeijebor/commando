import { describe, expect, it, vi } from 'vitest'
import type { ClientMethods, RpcId, RpcNotification, RpcRequest } from './protocol.js'
import { requestKey } from './protocol.js'
import type { CodexTransport } from './client.js'
import { RpcError } from '../rpc-client.js'
import { CodexChatSession, codexAsideContext, codexModels, codexPermissions, codexTuiSwitchCommand, codexTurnContext } from './session.js'
import { codexContextUsage } from './context.js'
import { chatResumeInstruction, commandoChatInstructions } from '../commando-context.js'
import type { AgentSessionSpec } from '../session.js'
import { MAX_CHAT_ITEMS, parseChatSessionInfo, type ChatItem } from '../../../shared/agent-chat.js'
import { asideInstructions, asideCardText } from '../aside-brief.js'

const CARD = asideCardText('read-only', true)

const model = (id: string, efforts = ['low', 'medium', 'high'], fast = false) => ({ id, model: id, upgrade: null, upgradeInfo: null, availabilityNux: null, displayName: id, description: 'Test model', modelSpecialty: null, hidden: false, supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort })), defaultReasoningEffort: 'medium', inputModalities: ['text', 'image'], supportsPersonality: false, multiAgentVersion: null, additionalSpeedTiers: fast ? ['fast'] : [], serviceTiers: fast ? [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }] : [], defaultServiceTier: null, availableAccessPrograms: null, isDefault: id === 'test-model' })
const thread = { id: 'thread-123', sessionId: 'thread-123', forkedFromId: null, parentThreadId: null, preview: '', ephemeral: false, section: null, sectionEnteredAt: null, projectId: null, historyMode: 'legacy', modelProvider: 'openai', model: 'test-model', reasoningEffort: 'medium', createdAt: 1, updatedAt: 1, recencyAt: null, status: { type: 'idle' }, path: null, cwd: '/tmp', cliVersion: '0.159.3', originator: 'commando', source: 'appServer', threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: null, turns: [] }
const turn = (id: string, status = 'inProgress', items: unknown[] = []) => ({ id, items, itemsView: 'full', status, error: null, startedAt: 1, completedAt: status === 'inProgress' ? null : 2, durationMs: null })
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
class FakeClient implements CodexTransport {
  requests: { method: keyof ClientMethods; params: ClientMethods[keyof ClientMethods] }[] = []
  replies: { id: RpcId; result: unknown }[] = []
  errors: { id: RpcId; code: number; message: string }[] = []
  notifications: ((message: RpcNotification) => void)[] = []
  handlers: ((message: RpcRequest) => boolean)[] = []
  closes: ((error?: Error) => void)[] = []
  count = 0
  rateLimits: unknown = { planType: 'plus', primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 1_800_500_000 } }
  start = vi.fn(async () => {})
  onNotification(listener: (message: RpcNotification) => void) { this.notifications.push(listener) }
  onRequest(listener: (message: RpcRequest) => boolean) { this.handlers.push(listener) }
  onClose(listener: (error?: Error) => void) { this.closes.push(listener) }
  request = vi.fn(async <M extends keyof ClientMethods>(method: M, params: ClientMethods[M]): Promise<unknown> => {
    this.requests.push({ method, params })
    if (method === 'model/list') return { data: [model('test-model', undefined, true), model('other-model', ['low'])], nextCursor: null }
    if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') return { thread, model: 'test-model', modelProvider: 'openai', serviceTier: null, disabledPluginIds: [], cwd: '/tmp', instructionSources: [], approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: codexPermissions('default', '/tmp').sandboxPolicy, reasoningEffort: 'medium' }
    if (method === 'thread/read') return { thread: { ...thread, name: 'Old chat', turns: [turn('history', 'completed', [{ type: 'agentMessage', id: 'h', text: 'Earlier', phase: null, memoryCitation: null, delivery: null, questions: null }])] } }
    if (method === 'turn/start') {
      const id = `turn-${++this.count}`
      this.notify('turn/started', { turn: turn(id) })
      const input = (params as ClientMethods['turn/start']).input
      this.notify('item/completed', { turnId: id, item: { type: 'userMessage', id: `u-${id}`, clientId: null, content: input } })
      return { turn: turn(id) }
    }
    if (method === 'account/rateLimits/read') return { rateLimits: this.rateLimits, rateLimitsByLimitId: null }
    if (method === 'turn/steer') return { turnId: (params as ClientMethods['turn/steer']).expectedTurnId }
    return {}
  })
  respond(id: RpcId, result: unknown) { this.replies.push({ id, result }) }
  reject(id: RpcId, code: number, message: string) { this.errors.push({ id, code, message }) }
  close() { this.closes.forEach((listener) => listener()) }
  notify(method: string, params: Record<string, unknown>) { this.notifications.forEach((listener) => listener({ method, params: { threadId: thread.id, ...params } })) }
  server(method: string, id: RpcId = 4, params: Record<string, unknown> = {}) { return this.handlers.some((listener) => listener({ method, id, params: { threadId: thread.id, turnId: 'turn-1', itemId: 'tool-1', startedAtMs: 1, ...params } })) }
}
function harness(spec: Partial<AgentSessionSpec> = {}) {
  const client = new FakeClient()
  const session = new CodexChatSession({ paneId: '%3', cwd: '/tmp', permissionMode: 'default', env: {}, ...spec }, client)
  return { session, client }
}
async function running(spec: Partial<AgentSessionSpec> = {}) {
  const result = harness(spec)
  await result.session.start()
  result.session.send('Hello')
  await tick()
  return result
}

describe('CodexChatSession', () => {
  it('names its CODEX_HOME, defaulting to ~/.codex, so chats on one login can share readings', () => {
    expect(harness({ env: { CODEX_HOME: '/h/.codex-work' } }).session.snapshot().session.codexHome).toBe('/h/.codex-work')
    expect(harness({ env: { HOME: '/h' } }).session.snapshot().session.codexHome).toBe('/h/.codex')
    // An empty CODEX_HOME is unset to Codex.
    expect(harness({ env: { HOME: '/h', CODEX_HOME: '' } }).session.snapshot().session.codexHome).toBe('/h/.codex')
    expect(parseChatSessionInfo(harness({ env: { HOME: '/h' } }).session.snapshot().session)?.codexHome).toBe('/h/.codex')
  })

  it("takes a sibling chat's newer reading and skips its own read right after", async () => {
    const { session, client } = harness()
    await session.start()
    await tick()
    const own = session.snapshot().session.planUsage!
    session.applyPlanUsage({ ...own, updatedAt: own.updatedAt - 1, limits: [] })
    expect(session.snapshot().session.planUsage).toBe(own)
    // Two minutes on, a turn's end would read again; a sibling's fresh reading stands in for it.
    const later = Date.now() + 120_000
    const now = vi.spyOn(Date, 'now').mockReturnValue(later)
    try {
      const shared = { ...own, updatedAt: later, limits: [{ kind: 'session' as const, title: 'Current session', percent: 77, severity: 'warning' as const }] }
      session.applyPlanUsage(shared)
      expect(session.snapshot().session.planUsage).toBe(shared)
      const reads = () => client.requests.filter((request) => request.method === 'account/rateLimits/read').length
      const before = reads()
      client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
      await tick()
      expect(reads()).toBe(before)
      now.mockReturnValue(later + 61_000)
      client.notify('turn/completed', { turn: turn('turn-2', 'completed') })
      await tick()
      expect(reads()).toBe(before + 1)
    } finally { now.mockRestore() }
    session.close()
  })

  it('reports a resumed chat as still starting to the MCP panel until Codex has loaded its thread', async () => {
    const { session, client } = harness({ resume: 'thread-123' })
    // Before start, the saved id is known but the app-server has not loaded it.
    expect(await session.mcp({ action: 'status' })).toEqual({ servers: [], error: 'Codex is still starting' })
    expect(client.requests.some((request) => request.method === 'mcpServerStatus/list')).toBe(false)
    session.close()
  })

  it('reads the account rate limits at start and merges pushed updates', async () => {
    const { session, client } = harness()
    await session.start()
    await tick()
    expect(client.requests.some((request) => request.method === 'account/rateLimits/read')).toBe(true)
    expect(session.snapshot().session.planUsage).toMatchObject({ plan: 'plus', limits: [{ kind: 'session', percent: 40 }, { kind: 'weekly_all', percent: 12 }] })
    client.notifications.forEach((listener) => listener({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 91, windowDurationMins: 300, resetsAt: null }, secondary: null } } }))
    expect(session.snapshot().session.planUsage?.limits.map((limit) => [limit.kind, limit.percent, limit.severity])).toEqual([['session', 91, 'critical'], ['weekly_all', 12, 'normal']])
    expect(parseChatSessionInfo(session.snapshot().session)?.planUsage).toEqual(session.snapshot().session.planUsage)
    session.close()
  })
  it('re-applies updates pushed during a rate-limit read over its figures', async () => {
    const { session, client } = harness()
    const original = client.request.getMockImplementation()!
    let answer!: (value: unknown) => void
    client.request.mockImplementation(async (method, params) => method === 'account/rateLimits/read' ? new Promise((resolve) => { answer = resolve }) : original(method, params))
    await session.start()
    await tick()
    client.notifications.forEach((listener) => listener({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 91, windowDurationMins: 300, resetsAt: null }, secondary: null } } }))
    answer({ rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: null }, secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: null } } })
    await tick()
    // The pushed 5h figure wins; the weekly window only the read carried is kept.
    expect(session.snapshot().session.planUsage?.limits.map((limit) => [limit.kind, limit.percent])).toEqual([['session', 91], ['weekly_all', 12]])
    session.close()
  })
  it('starts a thread in pane cwd, sends input and replays resumed history', async () => {
    const { session, client } = harness({ resume: thread.id })
    expect(session.snapshot().session.sessionId).toBe(thread.id)
    await session.start()
    expect(client.requests.find((request) => request.method === 'thread/resume')).toMatchObject({ params: { threadId: thread.id, cwd: '/tmp', sandbox: 'workspace-write', approvalPolicy: 'on-request' } })
    expect(client.requests.some((request) => request.method === 'thread/read')).toBe(true)
    expect(session.snapshot()).toMatchObject({ session: { provider: 'codex', sessionId: thread.id, status: 'idle', title: 'Old chat' }, items: [{ kind: 'assistant_message', text: 'Earlier' }] })
    expect(parseChatSessionInfo(session.snapshot().session)).not.toBeNull()
    session.close()
  })
  it.each([['allow', 'accept'], ['allow_always', 'acceptForSession'], ['deny', 'decline']] as const)('answers command/file approval %s as %s', async (decision, expected) => {
    const { session, client } = await running()
    for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']) {
      client.server(method, method, { kind: 'command', command: 'pwd', cwd: '/tmp', environmentId: null })
      expect(session.snapshot().session.status).toBe('waiting')
      expect(session.answer(requestKey(method), { kind: 'approval', decision })).toBe(true)
      expect(client.replies.at(-1)).toEqual({ id: method, result: { decision: expected } })
      client.notify('serverRequest/resolved', { requestId: method })
      expect(session.answer(requestKey(method), { kind: 'approval', decision })).toBe(false)
    }
    session.close()
  })
  it('maps permission grants to turn/session scope, questions to question ids, and declines safely', async () => {
    const { session, client } = await running()
    const permissions = { network: { enabled: true }, fileSystem: { read: null, write: ['/tmp/extra'] } }
    client.server('item/permissions/requestApproval', 'p', { permissions, environmentId: null, cwd: '/tmp', reason: 'Extra access' })
    session.answer(requestKey('p'), { kind: 'approval', decision: 'allow_always' })
    expect(client.replies.at(-1)).toEqual({ id: 'p', result: { permissions, scope: 'session' } })
    client.server('item/permissions/requestApproval', 'denied', { permissions })
    session.answer(requestKey('denied'), { kind: 'approval', decision: 'deny' })
    expect(client.replies.at(-1)).toEqual({ id: 'denied', result: { permissions: {}, scope: 'turn' } })
    client.server('item/tool/requestUserInput', 'q', { questions: [{ id: 'choice', header: 'Choice', question: 'Choose?', isOther: true, isSecret: false, options: [{ label: 'A', description: 'First' }] }], isBlocking: true, autoResolutionMs: null })
    expect(session.answer(requestKey('q'), { kind: 'approval', decision: 'allow' })).toBe(false)
    expect(session.answer(requestKey('q'), { kind: 'question', answers: {} })).toBe(false)
    session.answer(requestKey('q'), { kind: 'question', answers: { 'Choose?': 'A' } })
    expect(client.replies.at(-1)).toEqual({ id: 'q', result: { answers: { choice: { answers: ['A'] } } } })
    expect(client.server('item/tool/call')).toBe(false)
    session.close()
  })
  it('lists command decisions Codex offers and sends back the one it remembers', async () => {
    const { session, client } = await running()
    const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['touch', '/tmp/marker'] } }
    client.server('item/commandExecution/requestApproval', 'rule', { kind: 'command', command: 'touch /tmp/marker', reason: 'Needs write access', availableDecisions: ['accept', amendment, 'cancel'] })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'request', title: 'Allow this command?', detail: 'touch /tmp/marker', reason: 'Needs write access', alwaysAllowLabel: 'Always allow “touch /tmp/marker”' })
    session.answer(requestKey('rule'), { kind: 'approval', decision: 'allow_always' })
    expect(client.replies.at(-1)).toEqual({ id: 'rule', result: { decision: amendment } })
    client.server('item/commandExecution/requestApproval', 'once', { kind: 'command', command: 'ls', availableDecisions: ['accept', 'cancel'] })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'request', noAlwaysAllow: true })
    // An "always" from the island, which Codex doesn't offer here, runs once.
    session.answer(requestKey('once'), { kind: 'approval', decision: 'allow_always' })
    expect(client.replies.at(-1)).toEqual({ id: 'once', result: { decision: 'accept' } })
    expect(session.snapshot().items.at(-1)).toMatchObject({ answer: { kind: 'approval', decision: 'allow' } })
    session.close()
  })
  it('sends a secret answer to Codex but keeps it out of the chat', async () => {
    const { session, client } = await running()
    const items: ChatItem[] = []
    session.on('items', (changed) => items.push(...changed))
    client.server('item/tool/requestUserInput', 'secret', { questions: [{ id: 'token', question: 'API token?', header: 'Token', isSecret: true, isOther: true, options: [{ label: 'ignored', description: '' }] }], isBlocking: true, autoResolutionMs: null })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'request', questions: [{ question: 'API token?', secret: true, options: [] }] })
    expect(session.answer(requestKey('secret'), { kind: 'question', answers: { 'API token?': 'sk-live-123' } })).toBe(true)
    expect(client.replies.at(-1)).toEqual({ id: 'secret', result: { answers: { token: { answers: ['sk-live-123'] } } } })
    expect(session.snapshot().items.at(-1)).toMatchObject({ answer: { kind: 'question', answers: { 'API token?': '••••••' } } })
    expect(JSON.stringify([items, session.snapshot()])).not.toContain('sk-live-123')
    // A secret is sent exactly as typed, spaces and all.
    client.server('item/tool/requestUserInput', 'spaced', { questions: [{ id: 'token', question: 'API token?', header: '', isSecret: true, isOther: true, options: null }], isBlocking: true, autoResolutionMs: null })
    session.answer(requestKey('spaced'), { kind: 'question', answers: { 'API token?': ' pass phrase ' } })
    expect(client.replies.at(-1)).toEqual({ id: 'spaced', result: { answers: { token: { answers: [' pass phrase '] } } } })
    session.close()
  })
  it("keeps a sub-agent's turnless elicitation open when the main turn ends", async () => {
    const { session, client } = await running()
    client.server('mcpServer/elicitation/request', 'child-form', { threadId: 'child-thread', turnId: null, itemId: undefined, serverName: 'p4test', mode: 'form', message: 'Run it?', requestedSchema: { type: 'object', properties: {} }, _meta: null })
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    expect(session.snapshot().items.find((item) => item.kind === 'request')).toMatchObject({ status: 'running', turnId: 'subagent:child-thread' })
    expect(session.snapshot().items.find((item) => item.kind === 'request')).not.toHaveProperty('answer')
    expect(session.snapshot().session.status).toBe('waiting')
    expect(session.answer(requestKey('child-form'), { kind: 'approval', decision: 'allow' })).toBe(true)
    expect(client.replies.at(-1)).toEqual({ id: 'child-form', result: { action: 'accept', content: {}, _meta: null } })
    expect(session.snapshot().session.status).toBe('idle')
    session.close()
  })
  it('answers MCP elicitations: tool approvals, forms and links', async () => {
    const { session, client } = await running()
    const tool = { serverName: 'p4test', mode: 'form', message: 'Allow the p4test MCP server to run tool "echo"?', requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'echo', tool_params: { text: 'hi' } } }
    // Elicitations name no item, and the turn only when Codex can tell.
    expect(client.server('mcpServer/elicitation/request', 'tool', { ...tool, itemId: undefined, turnId: null })).toBe(true)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'request', requestKind: 'approval', toolName: 'p4test', title: 'Allow p4test · echo?', detail: '{\n  "text": "hi"\n}' })
    expect(session.snapshot().items.at(-1)).not.toHaveProperty('noAlwaysAllow')
    session.answer(requestKey('tool'), { kind: 'approval', decision: 'allow_always' })
    expect(client.replies.at(-1)).toEqual({ id: 'tool', result: { action: 'accept', content: null, _meta: { persist: 'always' } } })

    const form = { serverName: 'p4test', mode: 'form', message: 'Where should it deploy?', _meta: null, requestedSchema: { type: 'object', required: ['environment', 'replicas'], properties: {
      environment: { type: 'string', title: 'Environment', oneOf: [{ const: 'prod', title: 'Production' }, { const: 'staging', title: 'Staging' }] },
      replicas: { type: 'integer', title: 'Replicas' },
      note: { type: 'string', title: 'Note' },
    } } }
    client.server('mcpServer/elicitation/request', 'form', { ...form, itemId: undefined })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'request', requestKind: 'question', detail: 'Where should it deploy?', questions: [
      { question: 'Environment', options: [{ label: 'Production' }, { label: 'Staging' }], optionsOnly: true },
      { question: 'Replicas (whole number)', options: [] },
      { question: 'Note', optional: true },
    ] })
    session.answer(requestKey('form'), { kind: 'question', answers: { Environment: 'Staging', 'Replicas (whole number)': '3', Note: '' } })
    expect(client.replies.at(-1)).toEqual({ id: 'form', result: { action: 'accept', content: { environment: 'staging', replicas: 3 }, _meta: null } })

    // A bad answer declines the form rather than leaving Codex waiting.
    client.server('mcpServer/elicitation/request', 'bad', { ...form, itemId: undefined })
    expect(session.answer(requestKey('bad'), { kind: 'question', answers: { Environment: 'Staging', 'Replicas (whole number)': 'three' } })).toBe(true)
    expect(client.replies.at(-1)).toEqual({ id: 'bad', result: { action: 'decline', content: null, _meta: null } })
    expect(session.snapshot().items.slice(-2)).toMatchObject([{ answer: { kind: 'cancelled', reason: "Replicas isn't a whole number" } }, { kind: 'notice', level: 'error' }])

    client.server('mcpServer/elicitation/request', 'link', { serverName: 'p4test', mode: 'url', message: 'Sign in', url: 'https://example.com/login', elicitationId: 'e1', _meta: null, itemId: undefined })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'request', requestKind: 'approval', detail: 'Sign in\nhttps://example.com/login', noAlwaysAllow: true })
    session.answer(requestKey('link'), { kind: 'approval', decision: 'deny' })
    expect(client.replies.at(-1)).toEqual({ id: 'link', result: { action: 'decline', content: null, _meta: null } })

    client.server('mcpServer/elicitation/request', 'verify', { serverName: 'p4test', mode: 'openai/userVerification', title: 'Verify', description: '', challenge: 'x', _meta: null, itemId: undefined })
    expect(client.replies.at(-1)).toEqual({ id: 'verify', result: { action: 'cancel', content: null, _meta: null } })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error' })

    client.server('mcpServer/elicitation/request', 'pending', { ...tool, itemId: undefined })
    session.close()
    expect(client.replies.at(-1)).toEqual({ id: 'pending', result: { action: 'cancel', content: null, _meta: null } })
  })
  it('applies sticky model/effort/settings per turn, never mutating a running turn', async () => {
    const { session, client } = await running()
    await session.configure({ model: 'other-model', effort: 'low', permissionMode: 'plan' })
    expect(client.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1)
    session.send('steer', [], { delivery: 'steer' })
    await tick()
    expect(client.requests.at(-1)).toMatchObject({ method: 'turn/steer', params: { expectedTurnId: 'turn-1' } })
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    session.send('Next')
    await tick()
    expect(client.requests.at(-1)).toMatchObject({ method: 'turn/start', params: { model: 'other-model', effort: 'low', approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } } })
    expect(session.snapshot().session.model).toBe('other-model')
    await session.configure({ effort: 'high' })
    expect(session.snapshot().session.effort).toBe('low')
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error' })
    session.close()
  })
  it('plans in Codex plan mode, then implements in the pre-plan mode with the default collaboration mode', async () => {
    const { session, client } = harness({ permissionMode: 'auto' })
    await session.start()
    await session.configure({ permissionMode: 'plan' })
    expect(session.snapshot().session).toMatchObject({ permissionMode: 'plan', prePlanPermissionMode: 'auto' })
    session.send('Plan a README section')
    await tick()
    const turns = () => client.requests.filter((request) => request.method === 'turn/start').map((request) => request.params as ClientMethods['turn/start'])
    expect(turns()[0]).toMatchObject({
      approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false },
      collaborationMode: { mode: 'plan', settings: { model: 'test-model', reasoning_effort: 'medium', developer_instructions: null } },
    })
    client.notify('item/completed', { turnId: 'turn-1', item: { type: 'plan', id: 'p1', text: '# Add Usage\n\n- Write it' } })
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'plan', toolUseId: 'p1', text: '# Add Usage\n\n- Write it' })
    // Implement: the chat leaves plan mode for the mode it had before, and Codex leaves plan mode too.
    session.send('PLEASE IMPLEMENT THIS PLAN:\n# Add Usage', [], { permissionMode: 'auto' })
    await tick()
    expect(turns()[1]).toMatchObject({ approvalsReviewer: 'auto_review', sandboxPolicy: { type: 'workspaceWrite' }, collaborationMode: { mode: 'default' } })
    expect(session.snapshot().session).toMatchObject({ permissionMode: 'auto', prePlanPermissionMode: undefined })
    session.close()
  })
  it('starts an auto-review thread and turns, and never plans in an aside', async () => {
    const { session, client } = await running({ permissionMode: 'auto' })
    expect(client.requests.find((request) => request.method === 'thread/start')).toMatchObject({ params: { approvalsReviewer: 'auto_review', sandbox: 'workspace-write', approvalPolicy: 'on-request' } })
    expect(client.requests.find((request) => request.method === 'turn/start')).toMatchObject({ params: { approvalsReviewer: 'auto_review', collaborationMode: { mode: 'default' } } })
    session.close()
    const aside = await running({ permissionMode: 'plan', readOnly: true, aside: { parentPaneId: '%3', id: 'abcd1234', title: 'Quick', mode: 'read-only', method: 'fork', readOnlyEnforced: true, forkedFrom: { sessionId: 'main' }, createdAt: 1, ephemeral: true } })
    expect(aside.client.requests.find((request) => request.method === 'turn/start')).toMatchObject({ params: { sandboxPolicy: { type: 'readOnly' }, collaborationMode: { mode: 'default' } } })
    aside.session.close()
  })
  it('shows auto-review outcomes as compact notices', async () => {
    const { session, client } = await running({ permissionMode: 'auto' })
    const action = { type: 'command', source: 'unifiedExec', command: "/bin/zsh -lc 'curl -sI https://example.com'", cwd: '/tmp' }
    client.notify('item/autoApprovalReview/started', { turnId: 'turn-1', reviewId: 'r1', targetItemId: 'c1', startedAtMs: 1, review: { status: 'inProgress', riskLevel: null, userAuthorization: null, rationale: null }, action })
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'info', status: 'running', text: 'Auto-review is checking curl -sI https://example.com' })
    client.notify('item/autoApprovalReview/completed', { turnId: 'turn-1', reviewId: 'r1', targetItemId: 'c1', startedAtMs: 1, completedAtMs: 2, decisionSource: 'agent', review: { status: 'denied', riskLevel: 'critical', userAuthorization: 'high', rationale: 'Sends credentials off the machine.' }, action })
    const notices = session.snapshot().items.filter((item) => item.kind === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ level: 'error', status: 'completed', text: 'Auto-review blocked curl -sI https://example.com (critical risk): Sends credentials off the machine.' })
    session.close()
  })
  it('runs turns on the fast tier while fast mode is on, and back on standard once it is off', async () => {
    const { session, client } = await running({ fast: true })
    const turns = () => client.requests.filter((request) => request.method === 'turn/start').map((request) => (request.params as ClientMethods['turn/start']).serviceTier)
    expect(session.snapshot().session.models?.map((option) => option.supportsFast)).toEqual([true, undefined])
    expect(turns()).toEqual(['priority'])
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    await session.configure({ fast: false })
    session.send('Standard')
    await tick()
    expect(turns()).toEqual(['priority', null])
    expect(session.snapshot().session.fast).toBeUndefined()
  })
  it('shows a new thread on a fast tier from config as fast mode, but keeps a resume without --fast standard', async () => {
    const onFastTier = (spec: Partial<AgentSessionSpec>) => {
      const result = harness(spec)
      const request = result.client.request.getMockImplementation()!
      result.client.request.mockImplementation(async (method, params) => {
        const reply = await request(method, params)
        return method === 'thread/start' || method === 'thread/resume' ? { ...(reply as object), serviceTier: 'priority' } : reply
      })
      return result
    }
    const fresh = onFastTier({})
    await fresh.session.start()
    expect(fresh.session.snapshot().session.fast).toBe(true)
    fresh.session.close()
    // The thread's last turn ran fast, then the chat turned fast off before restarting.
    const resumed = onFastTier({ resume: thread.id })
    await resumed.session.start()
    expect(resumed.session.snapshot().session.fast).toBeUndefined()
    resumed.session.close()
  })
  it('names the standard tier for the Codex TUI once fast mode is off, so a fast config default stays off', async () => {
    const { session } = await running({ fast: true })
    const tui = () => session.tui.command('/c/commando-agent', [], 'thread-123')
    expect(tui()).toContain(`-c '"'"'service_tier="priority"'"'"'`)
    await session.configure({ fast: false })
    expect(tui()).toContain(`-c '"'"'service_tier="default"'"'"'`)
    await session.configure({ model: 'other-model' })
    expect(tui()).not.toContain('service_tier')
    session.close()
  })
  it('drops fast mode on a model without it, and refuses to turn it on there', async () => {
    const { session } = await running({ fast: true })
    await session.configure({ model: 'other-model' })
    expect(session.snapshot().session.fast).toBeUndefined()
    await session.configure({ fast: true })
    expect(session.snapshot().session.fast).toBeUndefined()
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: expect.stringContaining('fast mode') })
    session.close()
  })
  it('lets a chat started in Workspace access switch to Full access for its next turn', async () => {
    const { session, client } = await running()
    expect(session.snapshot().session).toMatchObject({ permissionMode: 'default', bypassAllowed: true })
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    await session.configure({ permissionMode: 'bypassPermissions' })
    expect(session.snapshot().session.permissionMode).toBe('bypassPermissions')
    session.send('Go')
    await tick()
    expect(client.requests.at(-1)).toMatchObject({ method: 'turn/start', params: {
      approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' },
    } })
    session.close()
  })
  it('never offers Full access to a read-only chat', async () => {
    const { session } = await running({ permissionMode: 'plan', readOnly: true })
    expect(session.snapshot().session.bypassAllowed).toBe(false)
    await session.configure({ permissionMode: 'bypassPermissions' })
    expect(session.snapshot().session.permissionMode).toBe('plan')
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: expect.stringContaining('read-only chat cannot switch to Full access') })
    session.close()
  })
  it('rejects a mid-turn permission change without applying it to settings or the next turn', async () => {
    const { session, client } = await running({ bypassAllowed: true })
    const before = session.snapshot().session
    session.send('Change permissions', [], { permissionMode: 'bypassPermissions' })
    await tick()
    expect(session.snapshot().session).toEqual(before)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', text: expect.stringContaining('Permission changes apply to the next turn') })
    expect(client.requests.filter(({ method }) => method === 'turn/steer')).toEqual([])
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    session.send('Next')
    await tick()
    expect(client.requests.at(-1)).toMatchObject({ method: 'turn/start', params: {
      approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' },
    } })
    session.close()
  })

  it.each(['completed', 'changed'] as const)('retries a rejected steer as a new turn when the active turn is %s, preserving text and images', async (race) => {
    const images = {
      stage: vi.fn(async () => '/tmp/staged.png'),
      stagedImage: () => ({ id: 'image', sessionId: thread.id }),
    } as unknown as NonNullable<AgentSessionSpec['images']>
    const { session, client } = await running({ images })
    const original = client.request.getMockImplementation()!
    client.request.mockImplementation(async (method, params) => {
      if (method === 'turn/steer') {
        client.requests.push({ method, params })
        client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
        if (race === 'changed') client.notify('turn/started', { turn: turn('other-turn') })
        throw new Error('Turn is no longer active')
      }
      return original(method, params)
    })
    session.send('Keep this text', [{ id: 'image' }], { delivery: 'steer' })
    await tick()
    expect(client.requests.filter((request) => request.method.startsWith('turn/')).slice(-2)).toMatchObject([
      { method: 'turn/steer', params: { expectedTurnId: 'turn-1' } },
      { method: 'turn/start', params: { input: [
        { type: 'text', text: 'Keep this text', text_elements: [] },
        { type: 'localImage', path: '/tmp/staged.png' },
      ] } },
    ])
    expect(images.stage).toHaveBeenCalledOnce()
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'user_message', text: 'Keep this text', images: [{ id: 'image' }] })
    expect(session.snapshot().items.at(-1)).not.toHaveProperty('steered')
    expect(session.snapshot().session.status).toBe('running')
    session.close()
  })

  it('reports a steer failure without starting another turn when the active turn has not changed', async () => {
    const { session, client } = await running()
    client.request.mockRejectedValueOnce(new Error('Transport failed'))
    session.send('Steer')
    await tick()
    expect(client.requests.filter(({ method }) => method === 'turn/start')).toHaveLength(1)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', text: 'Message not sent: Transport failed' })
    expect(session.snapshot().session.status).toBe('running')
    session.close()
  })

  // The replies codex 0.177 gives.
  it.each([
    ['a /compact turn refuses', new RpcError('cannot steer a compact turn', -32600, { message: 'cannot steer a compact turn', codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'compact' } } })],
    ['arrives as the turn ends', new RpcError('no active turn to steer', -32600)],
  ])('queues a steer that %s, and sends it as the next turn', async (_case, refusal) => {
    const { session, client } = await running()
    client.request.mockRejectedValueOnce(refusal)
    session.send('Re: Which? → A', [], { delivery: 'steer' })
    await tick()
    expect(session.queued.map((entry) => entry.text)).toEqual(['Re: Which? → A'])
    expect(session.snapshot().items.some((item) => item.kind === 'notice' && item.text.startsWith('Message not sent'))).toBe(false)
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    await tick()
    expect(session.queued).toEqual([])
    expect(client.requests.filter(({ method }) => method === 'turn/start').at(-1)?.params).toMatchObject({ input: [{ type: 'text', text: 'Re: Which? → A' }] })
    session.close()
  })

  it('renders and answers child-thread approvals and questions independently of main-thread requests', async () => {
    const { session, client } = await running()
    client.server('item/fileChange/requestApproval', 'main')
    client.server('item/fileChange/requestApproval', 'child', { threadId: 'child-thread', turnId: 'child-turn' })
    client.server('item/tool/requestUserInput', 'child-question', {
      threadId: 'child-thread', turnId: 'child-turn',
      questions: [{ id: 'choice', question: 'Which?', options: [{ label: 'A' }] }],
    })
    expect(client.errors).toEqual([])
    expect(session.snapshot().items.filter((item) => item.kind === 'request')).toMatchObject([
      { requestId: requestKey('main'), requestKind: 'approval' },
      { requestId: requestKey('child'), requestKind: 'approval', turnId: 'child-turn' },
      { requestId: requestKey('child-question'), requestKind: 'question', turnId: 'child-turn' },
    ])
    expect(session.answer(requestKey('child'), { kind: 'approval', decision: 'allow' })).toBe(true)
    expect(session.answer(requestKey('child-question'), { kind: 'question', answers: { 'Which?': 'A' } })).toBe(true)
    expect(client.replies).toEqual([
      { id: 'child', result: { decision: 'accept' } },
      { id: 'child-question', result: { answers: { choice: { answers: ['A'] } } } },
    ])
    expect(session.snapshot().session.status).toBe('waiting')
    expect(session.answer(requestKey('main'), { kind: 'approval', decision: 'deny' })).toBe(true)
    expect(session.snapshot().session.status).toBe('running')
    client.server('item/fileChange/requestApproval', 'resolved-child', { threadId: 'child-thread' })
    client.notify('serverRequest/resolved', { threadId: 'child-thread', requestId: 'resolved-child' })
    expect(session.answer(requestKey('resolved-child'), { kind: 'approval', decision: 'allow' })).toBe(false)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'request', answer: { kind: 'cancelled', reason: 'Resolved by Codex' } })
    expect(session.snapshot().session.status).toBe('running')
    session.close()
  })

  it('cancels requests on interrupt and waits for turn/completed before sending the queue', async () => {
    const { session, client } = await running()
    client.server('item/commandExecution/requestApproval', 4, { command: 'pwd' })
    session.send('Queued', [], { delivery: 'queue' })
    await session.interrupt()
    expect(client.replies.at(-1)).toEqual({ id: 4, result: { decision: 'cancel' } })
    expect(client.requests.at(-1)).toMatchObject({ method: 'turn/interrupt', params: { threadId: thread.id, turnId: 'turn-1' } })
    expect(session.queued).toHaveLength(1)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'request', status: 'interrupted', answer: { kind: 'cancelled' } })
    client.notify('turn/completed', { turn: turn('turn-1', 'interrupted') })
    await tick()
    expect(session.queued).toEqual([])
    expect(client.requests.at(-1)).toMatchObject({ method: 'turn/start', params: { input: [{ type: 'text', text: 'Queued' }] } })
    session.close()
  })
  it('drops selected queued messages on stop, and cancels questions on close', async () => {
    const { session, client } = await running()
    session.send('Queued', [], { delivery: 'queue' })
    const id = session.queued[0]!.id
    client.server('item/tool/requestUserInput', 'q', { questions: [{ id: 'q', question: 'Name?', header: '', isSecret: false, isOther: true, options: null }] })
    await session.interrupt([id])
    expect(session.queued).toEqual([])
    expect(client.replies.at(-1)).toEqual({ id: 'q', result: { answers: {} } })
    client.server('item/fileChange/requestApproval', 'f')
    session.close()
    expect(client.replies.at(-1)).toEqual({ id: 'f', result: { decision: 'cancel' } })
    expect(session.snapshot().session.status).toBe('closed')
  })
  it('stages images as localImage inputs and keeps their refs in the chat', async () => {
    const images = { stage: vi.fn(async () => '/tmp/staged.png'), stagedImage: () => ({ id: 'image', sessionId: thread.id }) } as unknown as NonNullable<AgentSessionSpec['images']>
    const { session, client } = harness({ images })
    await session.start()
    session.send('Look', [{ id: 'image' }])
    await tick()
    expect(images.stage).toHaveBeenCalledWith('image', thread.id)
    expect(client.requests.at(-1)).toMatchObject({ params: { input: [{ type: 'text', text: 'Look', text_elements: [] }, { type: 'localImage', path: '/tmp/staged.png' }] } })
    expect(session.snapshot().items[0]).toMatchObject({ images: [{ id: 'image' }] })
    session.close()
  })
  it('sends a video as a note after the text, and shows it on the message without the note', async () => {
    const video = `${'e'.repeat(64)}.mov`
    const images = { stage: vi.fn(async (id: string) => `/sessions/${thread.id}/${id}`), stagedImage: () => null } as unknown as NonNullable<AgentSessionSpec['images']>
    const { session, client } = harness({ images })
    await session.start()
    session.send('Watch this', [{ id: video, name: 'clip.mov' }])
    await tick()
    const note = `[Attached video "clip.mov" is saved at: /sessions/${thread.id}/${video}]`
    expect(client.requests.at(-1)).toMatchObject({ params: { input: [{ type: 'text', text: `Watch this\n\n${note}`, text_elements: [] }] } })
    expect(session.snapshot().items[0]).toMatchObject({ kind: 'user_message', text: 'Watch this', images: [{ id: video, name: 'clip.mov' }] })
    session.close()
  })
  it('ignores foreign thread events, clears externally resolved requests, and reports child failure', async () => {
    const { session, client } = await running()
    client.notify('thread/name/updated', { threadId: 'child', threadName: 'Wrong' })
    client.notify('thread/name/updated', { threadName: 'Right' })
    expect(session.snapshot().session.title).toBe('Right')
    client.server('item/fileChange/requestApproval', 4)
    client.notify('serverRequest/resolved', { requestId: 4 })
    expect(session.answer(requestKey(4), { kind: 'approval', decision: 'allow' })).toBe(false)
    expect(session.snapshot().session.status).toBe('running')
    client.closes.forEach((listener) => listener(new Error('Child failed')))
    expect(session.snapshot().session).toMatchObject({ status: 'error', error: 'Child failed' })
  })
  it('waits for idle before TUI handoff and preserves the queued messages for the daemon', async () => {
    const { session, client } = await running({ bypassAllowed: true })
    const ready = vi.fn()
    session.tui.onReady(ready)
    session.send('Later', [], { delivery: 'queue' })
    await session.tui.requestSwitch('after_turn')
    expect(ready).not.toHaveBeenCalled()
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    expect(ready).toHaveBeenCalledOnce()
    expect(session.queued).toHaveLength(1)
    expect(session.tui.command('/c/commando-agent', ['--permission-mode', 'default'], thread.id)).toContain('codex resume --no-daemon')
    session.tui.handOver()
    expect(session.snapshot().session.status).toBe('closed')
    expect(session.snapshot().items.some((item) => item.kind === 'notice' && item.text.includes('unsent'))).toBe(false)
  })
  it('reports initialization failure without leaking the client', async () => {
    const { session, client } = harness()
    client.start.mockRejectedValueOnce(new Error('Unavailable'))
    await session.start()
    expect(session.snapshot().session).toMatchObject({ status: 'error', error: 'Unavailable' })
  })
})
describe('Codex controls', () => {
  it('maps only supported modes and does not confuse billing totals with context size', () => {
    expect(codexPermissions('default', '/tmp')).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'workspace-write' })
    expect(codexPermissions('acceptEdits', '/tmp')).toEqual(codexPermissions('default', '/tmp'))
    expect(codexPermissions('bypassPermissions', '/tmp')).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access' })
    expect(codexPermissions('auto', '/tmp')).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' })
    expect(() => codexPermissions('dontAsk', '/tmp')).toThrow('does not support')
    expect(codexContextUsage({ modelContextWindow: 10000, total: { totalTokens: 999999 }, last: { inputTokens: 200, outputTokens: 50 } })).toMatchObject({ usedTokens: 250, maxTokens: 10000 })
    expect(codexContextUsage({ modelContextWindow: null })).toBeUndefined()
    expect(codexModels([model('a', ['none', 'high', 'xhigh', 'unrecognized']), { id: 'bad' }])[0]).toMatchObject({ efforts: ['high', 'xhigh'], supportsAutoMode: true })
  })
  it('quotes TUI commands and returns to Codex chat on the exact thread', () => {
    const command = codexTuiSwitchCommand({ cwd: '/tmp', model: 'test-model', effort: 'high', permissionMode: 'plan' }, '/bin/codex', '/c/commando-agent', 'thread-123', ['--permission-mode', 'plan'])
    expect(command).toContain('resume --no-daemon --model test-model')
    expect(command).toContain('--sandbox read-only')
    expect(command).toContain('commando-agent codex --permission-mode plan --resume thread-123 --from-claude-code')
    expect(command).not.toContain('service_tier')
    expect(codexTuiSwitchCommand({ cwd: '/tmp', permissionMode: 'default', serviceTier: 'priority' }, '/bin/codex', '/c/commando-agent', 'thread-123', ['--fast']))
      .toContain(`--no-daemon -c '"'"'service_tier="priority"'"'"' --ask-for-approval`)
    // The TUI's auto-review flag replaces the approval and sandbox flags, which it can't be combined with.
    const auto = codexTuiSwitchCommand({ cwd: '/tmp', permissionMode: 'auto' }, '/bin/codex', '/c/commando-agent', 'thread-123', [])
    expect(auto).toContain('--no-daemon --approve-for-me thread-123')
    expect(auto).not.toMatch(/--ask-for-approval|--sandbox/)
  })
})

describe('Codex paginated history and request validation', () => {
  it('loads a short paginated thread fully and replays turns chronologically with unchanged ids', async () => {
    const { session, client } = harness({ resume: thread.id })
    const original = client.request.getMockImplementation()!
    client.request.mockImplementation(async (method, params) => {
      if (method === 'thread/resume') return { thread: { ...thread, historyMode: 'paginated' }, model: 'test-model', reasoningEffort: 'medium' }
      if (method === 'thread/turns/list') {
        client.requests.push({ method, params })
        const second = 'cursor' in params && params.cursor === 'second'
        const ids = second ? ['older'] : ['newest', 'newer']
        return { data: ids.map((id) => turn(id, 'completed', [{ type: 'agentMessage', id, text: id, phase: null, memoryCitation: null, delivery: null, questions: null }])), nextCursor: second ? null : 'second', backwardsCursor: null }
      }
      return original(method, params)
    })
    await session.start()
    expect(session.snapshot().items.map((item) => 'text' in item ? item.text : '')).toEqual(['older', 'newer', 'newest'])
    expect(session.snapshot().items.map((item) => item.id)).toEqual(['codex:older:older', 'codex:newer:newer', 'codex:newest:newest'])
    expect(client.requests.filter((request) => request.method === 'thread/turns/list')).toMatchObject([{ params: { itemsView: 'full', sortDirection: 'desc' } }, { params: { cursor: 'second' } }])
    expect(client.requests.some((request) => request.method === 'thread/read')).toBe(false)
    session.close()
  })
  it('stops fetching a long paginated thread at the mapped chat item limit', async () => {
    const { session, client } = harness({ resume: thread.id })
    const original = client.request.getMockImplementation()!
    const pageSize = 100
    const itemsPerTurn = 10
    const totalTurns = MAX_CHAT_ITEMS / itemsPerTurn + pageSize
    client.request.mockImplementation(async (method, params) => {
      if (method === 'thread/resume') return { thread: { ...thread, historyMode: 'paginated' }, model: 'test-model' }
      if (method === 'thread/turns/list') {
        client.requests.push({ method, params })
        const offset = 'cursor' in params ? Number(params.cursor) : 0
        return {
          data: Array.from({ length: pageSize }, (_, index) => {
            const id = String(totalTurns - offset - index)
            return turn(id, 'completed', [
              { type: 'fileChange', id: 'empty-change', changes: [] },
              ...Array.from({ length: itemsPerTurn }, (_, item) => ({ type: 'agentMessage', id: String(item), text: `${id}:${item}` })),
            ])
          }),
          nextCursor: String(offset + pageSize),
        }
      }
      return original(method, params)
    })
    await session.start()
    const requests = client.requests.filter((request) => request.method === 'thread/turns/list')
    expect(requests).toHaveLength(2)
    expect(requests).toMatchObject([
      { params: { sortDirection: 'desc', itemsView: 'full' } },
      { params: { cursor: '100', sortDirection: 'desc', itemsView: 'full' } },
    ])
    expect(requests.some(({ params }) => 'cursor' in params && params.cursor === '200')).toBe(false)
    expect(session.snapshot().session.status).toBe('idle')
    expect(session.snapshot().items).toHaveLength(MAX_CHAT_ITEMS)
    const expected = Array.from({ length: MAX_CHAT_ITEMS }, (_, index) => `${pageSize + 1 + Math.floor(index / itemsPerTurn)}:${index % itemsPerTurn}`)
    expect(session.snapshot().items.map((item) => 'text' in item ? item.text : '')).toEqual(expected)
    session.close()
  })
  it('rejects repeated history cursors', async () => {
    const { session, client } = harness({ resume: thread.id })
    const original = client.request.getMockImplementation()!
    client.request.mockImplementation(async (method, params) => {
      if (method === 'thread/resume') return { thread: { ...thread, historyMode: 'paginated' } }
      if (method === 'thread/turns/list') {
        client.requests.push({ method, params })
        return { data: [], nextCursor: 'repeated' }
      }
      return original(method, params)
    })
    await session.start()
    expect(client.requests.filter(({ method }) => method === 'thread/turns/list')).toHaveLength(2)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', text: expect.stringContaining('Codex repeated a history cursor') })
    session.close()
  })
  it('stops hydration when closed during a history request', async () => {
    const { session, client } = harness({ resume: thread.id })
    const original = client.request.getMockImplementation()!
    client.request.mockImplementation(async (method, params) => {
      if (method === 'thread/resume') return { thread: { ...thread, historyMode: 'paginated' } }
      if (method === 'thread/turns/list') {
        client.requests.push({ method, params })
        session.close()
        return { data: [turn('late', 'completed', [{ type: 'agentMessage', id: 'late', text: 'late' }])], nextCursor: 'older' }
      }
      return original(method, params)
    })
    await session.start()
    expect(client.requests.filter(({ method }) => method === 'thread/turns/list')).toHaveLength(1)
    expect(session.snapshot().items).toEqual([])
    expect(session.snapshot().session.status).toBe('closed')
  })
  it('rejects malformed permission profiles and empty questions instead of hanging', async () => {
    const { session, client } = await running()
    client.server('item/permissions/requestApproval', 'bad', { permissions: { network: { enabled: 'yes' } } })
    expect(client.errors.at(-1)).toMatchObject({ id: 'bad', code: -32602 })
    client.server('item/tool/requestUserInput', 'empty', { questions: [{ id: 'q', question: '', header: '', isSecret: false, isOther: true, options: null }], isBlocking: true, autoResolutionMs: null })
    expect(client.errors.at(-1)).toMatchObject({ id: 'empty', code: -32602 })
    expect(session.snapshot().session.status).toBe('running')
    session.close()
  })
})

describe('Codex aside forks', () => {
  it('resolves live and replayed item ids to completed turn ids, never the active turn', async () => {
    const { session, client } = harness({ resume: thread.id })
    await session.start()
    const historical = session.snapshot().items.find((item) => item.kind === 'assistant_message')!
    expect(session.forkPoint(historical.id)).toEqual({ sessionId: thread.id, at: 'history', itemId: historical.id })
    session.send('New question')
    await tick()
    const user = session.snapshot().items.find((item) => item.kind === 'user_message')!
    expect(session.forkPoint(user.id)).toBeNull()
    client.notify('item/completed', { turnId: 'turn-1', item: { id: 'reply', type: 'agentMessage', text: 'Answer' } })
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    expect(session.forkPoint(user.id)).toEqual({ sessionId: thread.id, at: 'turn-1', itemId: user.id })
    expect(session.forkPoint()?.itemId).toContain('reply')
    session.close()
  })
  it('uses a read-only sandbox and quick-answer guidance for ephemeral forks', async () => {
    const { session, client } = harness({ readOnly: true, aside: { parentPaneId: '%3', id: 'abcd1234', title: 'Quick', mode: 'read-only', method: 'fork', readOnlyEnforced: true, forkedFrom: { sessionId: 'main' }, createdAt: 1, ephemeral: true } })
    await session.start()
    expect(client.request.mock.calls.find(([method]) => method === 'thread/start')?.[1]).toMatchObject({ sandbox: 'read-only' })
    session.send('Quick?')
    await tick()
    const start = client.requests.find((request) => request.method === 'turn/start')?.params as ClientMethods['turn/start']
    expect(start.additionalContext?.commando_aside?.value).toContain('Do not use tools unless strictly necessary')
    session.close()
  })
  const aside = { parentPaneId: '%3', id: 'abcd1234', title: 'Side', mode: 'read-only' as const, method: 'fork' as const, readOnlyEnforced: true, forkedFrom: { sessionId: 'main', at: 'finished' }, createdAt: 1 }
  it.each([true, undefined] as const)('declines quick-answer requests and restores interaction after keeping (ephemeral=%s)', async (ephemeral) => {
    const { session, client } = await running({ readOnly: true, aside: { ...aside, ephemeral } })
    const items: ChatItem[] = []
    session.on('items', (changed) => items.push(...changed))
    const requests = [
      { method: 'item/commandExecution/requestApproval', params: {}, result: { decision: 'decline' } },
      { method: 'item/fileChange/requestApproval', params: {}, result: { decision: 'decline' } },
      { method: 'item/permissions/requestApproval', params: { permissions: { network: { enabled: true } } }, result: { permissions: {}, scope: 'turn' } },
      { method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q', question: 'Which?', options: [{ label: 'A' }] }] }, result: { answers: { q: { answers: [] } } } },
      { method: 'mcpServer/elicitation/request', params: { serverName: 'p4test', mode: 'form', message: 'Run?', requestedSchema: { type: 'object', properties: {} }, _meta: null }, result: { action: 'decline', content: null, _meta: null } },
    ]
    for (const { method, params, result } of requests) {
      expect(client.server(method, method, params)).toBe(true)
      if (ephemeral) {
        expect(client.replies.at(-1)).toEqual({ id: method, result })
        expect(session.answer(requestKey(method), { kind: 'approval', decision: 'deny' })).toBe(false)
      } else {
        expect(session.snapshot().session.status).toBe('waiting')
        expect(session.answer(requestKey(method), { kind: 'approval', decision: 'deny' })).toBe(true)
      }
    }
    expect(session.snapshot().session.status).toBe('running')
    if (ephemeral) {
      expect(items.some((item) => item.kind === 'request')).toBe(false)
      expect(session.snapshot().items.some((item) => item.kind === 'request')).toBe(false)
    }
    session.close()
  })
  const messageTurn = (id: string, question: string, answer: string) => turn(id, 'completed', [
    { type: 'userMessage', id: `${id}-user`, content: [{ type: 'text', text: question }] },
    { type: 'agentMessage', id: `${id}-reply`, text: answer },
  ])
  const inherited = [messageTurn('older', 'Old question', 'Old answer'), messageTurn('finished', 'Main question', 'Main answer')]
  const own = messageTurn('aside-turn', 'Side question', 'Side answer')

  for (const source of ['inline', 'read', 'paginated'] as const) {
    function withHistory(resume: boolean, at: string | undefined) {
      const info = { ...aside, forkedFrom: { sessionId: 'main', at } }
      const result = harness({ aside: info, ...(resume ? { resume: thread.id } : { fork: info.forkedFrom }) })
      const original = result.client.request.getMockImplementation()!
      const turns = [...inherited, ...(resume ? [own] : [])]
      result.client.request.mockImplementation(async (method, params) => {
        if (method === 'thread/fork' || method === 'thread/resume') {
          result.client.requests.push({ method, params })
          return { thread: { ...thread, historyMode: source === 'paginated' ? 'paginated' : 'legacy', turns: source === 'inline' ? turns : [] } }
        }
        if (method === 'thread/read') return { thread: { ...thread, turns } }
        if (method === 'thread/turns/list') {
          const second = 'cursor' in params
          return { data: second ? [...inherited].reverse() : resume ? [own] : [], nextCursor: second ? null : 'older' }
        }
        return original(method, params)
      })
      return result
    }

    it(`hides inherited turns on fresh fork and reopen using ${source} history`, async () => {
      const first = withHistory(false, 'finished')
      await first.session.start()
      expect(first.client.request.mock.calls.find(([method]) => method === 'thread/fork')?.[1]).toMatchObject({ threadId: 'main', lastTurnId: 'finished' })
      expect(first.client.request.mock.calls.some(([method]) => method === 'thread/read')).toBe(source === 'read')
      expect(first.session.snapshot().items).toMatchObject([{ kind: 'notice', text: 'Forked from Main · 4 earlier messages hidden' }, { kind: 'notice', text: CARD }])
      expect(first.session.forkPoint()?.at).toBe('finished')
      first.session.send('Side question')
      await tick()
      expect(first.session.snapshot().items.at(-1)).toMatchObject({ kind: 'user_message', text: 'Side question' })
      first.session.close()

      const { session, client } = withHistory(true, 'finished')
      const emitted = new Map<string, unknown>()
      session.on('items', (items) => items.forEach((item) => emitted.set(item.id, item)))
      await session.start()
      expect(client.request.mock.calls.find(([method]) => method === 'thread/resume')?.[1]).toMatchObject({ threadId: thread.id })
      expect(client.request.mock.calls.some(([method]) => method === 'thread/read')).toBe(source === 'read')
      expect(session.snapshot().items.map((item) => 'text' in item ? item.text : '')).toEqual(['Forked from Main · 4 earlier messages hidden', CARD, 'Side question', 'Side answer'])
      expect([...emitted.values()]).toEqual(session.snapshot().items)
      expect(session.forkPoint()?.at).toBe('aside-turn')
      session.close()
    })

    it.each(['missing', undefined])(`keeps all turns when the fork point is %s using ${source} history`, async (at) => {
      const { session } = withHistory(true, at)
      await session.start()
      expect(session.snapshot().items.map((item) => 'text' in item ? item.text : '')).toEqual(['Forked from Main', CARD, 'Old question', 'Old answer', 'Main question', 'Main answer', 'Side question', 'Side answer'])
      expect(session.forkPoint()?.at).toBe('aside-turn')
      session.close()
    })
  }

  it.each(['read-only', 'inherit'] as const)('resumes an aside with instructions matching its current %s mode', async (mode) => {
    const aside = { parentPaneId: '%3', id: 'abcd1234', title: 'Side', mode, method: 'fork' as const, readOnlyEnforced: true, forkedFrom: { sessionId: 'main' }, createdAt: 1 }
    const { session, client } = harness({ paneId: '%3~abcd1234', aside, resume: 'saved-aside', readOnly: mode === 'read-only' })
    await session.start()
    const resume = client.requests.find((request) => request.method === 'thread/resume')?.params
    expect(resume).toMatchObject({ threadId: 'saved-aside', sandbox: mode === 'read-only' ? 'read-only' : 'workspace-write' })
    expect(resume).not.toHaveProperty('developerInstructions')
    expect(client.requests.some((request) => request.method === 'thread/fork')).toBe(false)
    session.send('Again?')
    await tick()
    expect(client.requests.find((request) => request.method === 'turn/start')?.params).toMatchObject({ additionalContext: codexAsideContext(asideInstructions(mode)) })
    session.close()
  })
  it('uses thread/fork through a completed turn and keeps read-only on subsequent turns', async () => {
    const aside = { parentPaneId: '%3', id: 'abcd1234', title: 'Side', mode: 'read-only' as const, method: 'fork' as const, readOnlyEnforced: true, forkedFrom: { sessionId: 'main', at: 'finished-turn' }, createdAt: 1 }
    const { session, client } = harness({ paneId: '%3~abcd1234', aside, fork: aside.forkedFrom, readOnly: true })
    await session.start()
    expect(client.requests.find((request) => request.method === 'thread/fork')?.params).toMatchObject({ threadId: 'main', lastTurnId: 'finished-turn', sandbox: 'read-only' })
    expect(client.requests.some((request) => request.method === 'thread/start')).toBe(false)
    expect(session.snapshot().session.aside).toEqual(aside)
    session.send('Why?')
    await tick()
    expect(client.requests.find((request) => request.method === 'turn/start')?.params).toMatchObject({ sandboxPolicy: { type: 'readOnly' } })
    session.close()
  })
  it('exposes the last completed turn, including resumed history, while a new turn runs', async () => {
    const { session, client } = harness({ resume: 'thread-123' })
    await session.start()
    expect(session.forkPoint()).toMatchObject({ sessionId: 'thread-123', at: 'history', itemId: expect.any(String) })
    client.notify('turn/started', { turn: turn('new') })
    expect(session.forkPoint()?.at).toBe('history')
    client.notify('turn/completed', { turn: turn('new', 'completed') })
    expect(session.forkPoint()?.at).toBe('new')
    client.notify('turn/started', { turn: turn('aborted') })
    client.notify('turn/completed', { turn: turn('aborted', 'interrupted') })
    expect(session.forkPoint()?.at).toBe('new')
    session.close()
  })
})

describe('Codex Commando context', () => {
  const turnStarts = (client: FakeClient) => client.requests.filter((request) => request.method === 'turn/start').map((request) => request.params as ClientMethods['turn/start'])
  const finish = (client: FakeClient, id: string) => client.notify('turn/completed', { turn: turn(id, 'completed') })
  it('keys the pane instructions, the resume line and any dismissed asks', () => {
    expect(codexTurnContext({ instructions: 'Rules', resume: 'Resume line' })).toEqual({
      commando: { kind: 'application', value: 'Rules' },
      commando_resume: { kind: 'application', value: 'Resume line' },
    })
    expect(codexTurnContext({ instructions: 'Rules', resume: 'Resume line', notices: ['One', 'Two'] }).commando_dismissed_asks).toEqual({ kind: 'application', value: 'One\nTwo' })
  })
  it('sends the Commando context with every turn instead of replacing the thread instructions', async () => {
    const notices = vi.fn(async (): Promise<string[]> => [])
    const { session, client } = harness({ env: { HOME: '/Users/someone' }, resumeCommand: '/c/commando-agent codex', askNotices: notices })
    await session.start()
    // developerInstructions would replace the user's own developer_instructions from config.toml.
    expect(client.requests.find((request) => request.method === 'thread/start')?.params).not.toHaveProperty('developerInstructions')
    session.send('Hello')
    await tick()
    // No Commando Node link in this home, so the CLIs run as plain `node`.
    const instructions = commandoChatInstructions('/Users/someone')
    expect(turnStarts(client)[0]?.additionalContext).toEqual(codexTurnContext({ instructions, resume: chatResumeInstruction('/c/commando-agent codex', thread.id) }))
    finish(client, 'turn-1')
    notices.mockResolvedValueOnce(['The user dismissed "Deploy now?" without answering.'])
    session.setResumeCommand("/c/commando-agent codex --model 'other-model'")
    session.send('Again')
    await tick()
    expect(turnStarts(client)[1]?.additionalContext).toEqual(codexTurnContext({
      instructions, resume: chatResumeInstruction("/c/commando-agent codex --model 'other-model'", thread.id),
      notices: ['The user dismissed "Deploy now?" without answering.'],
    }))
    finish(client, 'turn-2')
    session.send('Third')
    await tick()
    expect(turnStarts(client)[2]?.additionalContext).not.toHaveProperty('commando_dismissed_asks')
    expect(notices).toHaveBeenCalledTimes(3)
    // The context reaches Codex as developer messages, never as chat items.
    expect(session.snapshot().items.filter((item) => item.kind === 'user_message').map((item) => item.kind === 'user_message' && item.text)).toEqual(['Hello', 'Again', 'Third'])
    session.close()
  })
  it('names the plain Codex resume command when the pane has none', async () => {
    const { session, client } = await running({ resume: 'saved-thread' })
    expect(client.requests.find((request) => request.method === 'thread/resume')?.params).not.toHaveProperty('developerInstructions')
    expect(turnStarts(client)[0]?.additionalContext?.commando_resume?.value).toBe(`Resume command for this conversation: codex resume ${thread.id} (pin it once with the --session flag)`)
    session.close()
  })
  it('a dismissed-ask lookup that fails still sends the turn', async () => {
    const { session, client } = await running({ askNotices: async () => { throw new Error('daemon down') } })
    expect(turnStarts(client)).toHaveLength(1)
    expect(turnStarts(client)[0]?.additionalContext).not.toHaveProperty('commando_dismissed_asks')
    session.close()
  })
  it('gives asides their own instructions on every turn, never as thread instructions', async () => {
    const askNotices = vi.fn(async () => ['Dismissed'])
    const aside = { parentPaneId: '%3', id: 'abcd1234', title: 'Side', mode: 'read-only' as const, method: 'fork' as const, readOnlyEnforced: true, forkedFrom: { sessionId: 'main', at: 'finished-turn' }, createdAt: 1 }
    const { session, client } = await running({ paneId: '%3~abcd1234', aside, fork: aside.forkedFrom, readOnly: true, askNotices })
    // developerInstructions would replace the user's own developer_instructions from config.toml.
    expect(client.requests.find((request) => request.method === 'thread/fork')?.params).not.toHaveProperty('developerInstructions')
    finish(client, 'turn-1')
    session.send('And then?')
    await tick()
    // The same text every turn: Codex records it once, from the aside's first turn.
    expect(turnStarts(client).map((start) => start.additionalContext)).toEqual([codexAsideContext(asideInstructions('read-only')), codexAsideContext(asideInstructions('read-only'))])
    expect(askNotices).not.toHaveBeenCalled()
    session.close()
  })
})

describe('Codex slash commands', () => {
  const skillList = { data: [{ cwd: '/tmp', errors: [], skills: [{ name: 'pr-diagram', description: 'Draw a change', path: '/skills/pr-diagram/SKILL.md', scope: 'user', enabled: true, pluginId: null }] }] }
  function commandHarness(spec: Partial<AgentSessionSpec> = {}) {
    const result = harness(spec)
    const original = result.client.request.getMockImplementation()!
    let threads = 0
    result.client.request.mockImplementation(async (method, params) => {
      if (method === 'skills/list' || method === 'config/read') result.client.requests.push({ method, params })
      if (method === 'skills/list') return skillList
      if (method === 'config/read') return { config: { model_auto_compact_token_limit: 100_000, model_auto_compact_token_limit_scope: null }, origins: {}, layers: null }
      if (method === 'thread/start' && threads++) {
        const answer = await original(method, params) as { thread: typeof thread }
        return { ...answer, thread: { ...answer.thread, id: 'thread-new', sessionId: 'thread-new' } }
      }
      return original(method, params)
    })
    return result
  }

  it('lists the built-ins at once and Codex skills when listed, and refreshes on skills/changed', async () => {
    const { session, client } = commandHarness()
    const lists: string[][] = []
    session.on('commands', (commands) => lists.push(commands.map((command) => `${command.kind}:${command.name}`)))
    expect(session.commands).toBeNull()
    await session.start()
    await tick()
    expect(lists).toEqual([['command:compact', 'command:clear', 'command:rename'], ['command:compact', 'command:clear', 'command:rename', 'skill:pr-diagram']])
    expect(client.requests.find((request) => request.method === 'skills/list')?.params).toEqual({ cwds: ['/tmp'] })
    client.notify('skills/changed', {})
    await tick()
    expect(client.requests.filter((request) => request.method === 'skills/list')).toHaveLength(2)
    expect(session.commands?.map((command) => command.name)).toContain('pr-diagram')
    // Codex misses some new skill folders, so a finished turn rescans past its cache.
    session.send('Hello')
    await tick()
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    await tick()
    expect(client.requests.filter((request) => request.method === 'skills/list').at(-1)?.params).toEqual({ cwds: ['/tmp'], forceReload: true })
    session.close()
  })

  it('sends a named skill as a skill item beside the text, as the Codex TUI does', async () => {
    const { session, client } = commandHarness()
    await session.start()
    await tick()
    session.send('/pr-diagram for this branch')
    await tick()
    expect(client.requests.find((request) => request.method === 'turn/start')?.params).toMatchObject({ input: [
      { type: 'text', text: '/pr-diagram for this branch' },
      { type: 'skill', name: 'pr-diagram', path: '/skills/pr-diagram/SKILL.md' },
    ] })
    // The user's message shows as typed.
    expect(session.snapshot().items).toContainEqual(expect.objectContaining({ kind: 'user_message', text: '/pr-diagram for this branch' }))
    session.close()
  })

  it('/clear starts a new thread on the same settings and shows it from empty', async () => {
    const { session, client } = commandHarness()
    await session.start()
    session.send('Hello')
    await tick()
    client.notify('thread/tokenUsage/updated', { turnId: 'turn-1', tokenUsage: { total: { totalTokens: 10 }, last: { totalTokens: 10, inputTokens: 8, outputTokens: 2 }, modelContextWindow: 1000 } })
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    const batches: { items: ChatItem[]; replace?: true }[] = []
    session.on('items', (items, replace) => batches.push({ items, ...(replace ? { replace } : {}) }))
    expect(session.snapshot().session).toMatchObject({ sessionId: 'thread-123', title: 'Hello' })
    session.send('/clear')
    await tick()
    const starts = client.requests.filter((request) => request.method === 'thread/start')
    expect(starts).toHaveLength(2)
    // The same settings, on the model the thread ran.
    expect(starts[1]!.params).toEqual({ ...starts[0]!.params, model: 'test-model' })
    expect(session.snapshot().session).toMatchObject({ sessionId: 'thread-new', status: 'idle' })
    expect(session.snapshot().session.title).toBeUndefined()
    expect(session.snapshot().session.contextUsage).toBeUndefined()
    expect(batches.at(-1)).toMatchObject({ replace: true, items: [{ kind: 'notice', text: 'Context cleared: Codex starts a new conversation from here' }] })
    expect(session.snapshot().items).toHaveLength(1)
    expect(client.requests.find((request) => request.method === 'thread/unsubscribe')?.params).toEqual({ threadId: 'thread-123' })
    expect(session.forkPoint()).toBeNull()
    // The old thread's events no longer reach the chat; the next message goes to the new thread.
    client.notify('item/completed', { turnId: 'turn-1', item: { type: 'agentMessage', id: 'late', text: 'Late' } })
    expect(session.snapshot().items).toHaveLength(1)
    session.send('Fresh start')
    await tick()
    expect(client.requests.filter((request) => request.method === 'turn/start').at(-1)?.params).toMatchObject({ threadId: 'thread-new' })
    session.close()
  })

  it('/compact compacts the thread, shows the notice and holds queued messages until the turn ends', async () => {
    const { session, client } = commandHarness()
    await session.start()
    await tick()
    session.send('/compact')
    expect(session.snapshot().session.status).toBe('idle')
    await tick()
    expect(client.requests.find((request) => request.method === 'thread/compact/start')?.params).toEqual({ threadId: 'thread-123' })
    expect(session.snapshot().session.status).toBe('running')
    expect(session.busy).toBe(true)
    // Codex names the compaction turn after it answered.
    session.send('After', [], { delivery: 'queue' })
    expect(session.queued).toHaveLength(1)
    client.notify('turn/started', { turn: turn('compact-1') })
    client.notify('item/completed', { turnId: 'compact-1', item: { type: 'contextCompaction', id: 'cc' } })
    client.notify('thread/tokenUsage/updated', { turnId: 'compact-1', tokenUsage: { total: { totalTokens: 50_000 }, last: { totalTokens: 4_000, inputTokens: 0, outputTokens: 0 }, modelContextWindow: 258_400 } })
    expect(session.snapshot().items).toContainEqual(expect.objectContaining({ kind: 'notice', text: 'Conversation compacted' }))
    expect(session.snapshot().session.contextUsage).toMatchObject({ usedTokens: 4_000, autoCompactThreshold: 100_000 })
    expect(client.requests.some((request) => request.method === 'turn/start')).toBe(false)
    client.notify('turn/completed', { turn: turn('compact-1', 'completed') })
    await tick()
    expect(client.requests.find((request) => request.method === 'turn/start')?.params).toMatchObject({ input: [{ type: 'text', text: 'After' }] })
    session.close()
  })

  it('refuses a command mid-turn, runs a queued one alone, and needs a name to rename', async () => {
    const { session, client } = commandHarness()
    await session.start()
    session.send('Working')
    await tick()
    session.send('/clear')
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: 'Finish or stop the current turn before running /clear.' })
    session.send('One', [], { delivery: 'queue' })
    session.send('/rename Release notes', [], { delivery: 'queue' })
    session.send('Two', [], { delivery: 'queue' })
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    await tick()
    expect(client.requests.filter((request) => request.method === 'turn/start').at(-1)?.params).toMatchObject({ input: [{ type: 'text', text: 'One' }] })
    client.notify('turn/completed', { turn: turn('turn-2', 'completed') })
    await tick()
    await tick()
    expect(client.requests.find((request) => request.method === 'thread/name/set')?.params).toEqual({ threadId: 'thread-123', name: 'Release notes' })
    expect(session.snapshot().session.title).toBe('Release notes')
    expect(client.requests.filter((request) => request.method === 'turn/start').at(-1)?.params).toMatchObject({ input: [{ type: 'text', text: 'Two' }] })
    client.notify('turn/completed', { turn: turn('turn-3', 'completed') })
    await tick()
    session.send('/rename')
    await tick()
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: "Couldn't run /rename: Name the conversation, as in /rename Release notes" })
    session.close()
  })

  it('sends /clear with text after it as a message, keeping the conversation', async () => {
    const { session, client } = commandHarness()
    await session.start()
    session.send('/clear the build cache, then rerun')
    await tick()
    expect(client.requests.filter((request) => request.method === 'thread/start')).toHaveLength(1)
    expect(client.requests.find((request) => request.method === 'turn/start')?.params).toMatchObject({ input: [{ type: 'text', text: '/clear the build cache, then rerun' }] })
    session.close()
  })

  it('never steers a queued command into the running turn', async () => {
    const { session, client } = commandHarness()
    await session.start()
    session.send('Working')
    await tick()
    session.send('One', [], { delivery: 'queue' })
    session.send('/compact', [], { delivery: 'queue' })
    session.send('Two', [], { delivery: 'queue' })
    // Steer all takes what is ahead of the command.
    session.updateQueue({ action: 'steer_all' })
    await tick()
    expect(client.requests.filter((request) => request.method === 'turn/steer').at(-1)?.params).toMatchObject({ input: [{ type: 'text', text: 'One' }] })
    expect(session.queued.map((entry) => entry.text)).toEqual(['/compact', 'Two'])
    // With the command first, Steer all and a single steer leave it queued, and say why.
    session.updateQueue({ action: 'steer_all' })
    session.updateQueue({ action: 'steer', id: session.queued[0]!.id })
    expect(session.queued.map((entry) => entry.text)).toEqual(['/compact', 'Two'])
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', text: "/compact can't join the running turn; it stays queued and runs when the turn ends." })
    expect(client.requests.some((request) => request.method === 'thread/compact/start')).toBe(false)
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    await tick()
    expect(client.requests.some((request) => request.method === 'thread/compact/start')).toBe(true)
    session.close()
  })

  it.each([
    ['thread/compacted', {}],
    ['item/completed', { item: { type: 'contextCompaction', id: 'cc' } }],
  ] as const)('ends a compaction Codex announces only with %s', async (method, params) => {
    const { session, client } = commandHarness()
    await session.start()
    session.send('/compact')
    await tick()
    expect(session.busy).toBe(true)
    session.send('After', [], { delivery: 'queue' })
    client.notify(method, params)
    await tick()
    expect(session.snapshot().items).toContainEqual(expect.objectContaining({ kind: 'notice', text: 'Conversation compacted' }))
    expect(client.requests.find((request) => request.method === 'turn/start')?.params).toMatchObject({ input: [{ type: 'text', text: 'After' }] })
    session.close()
  })

  it('keeps steers off a compaction Codex has not named a turn for', async () => {
    const { session, client } = commandHarness()
    await session.start()
    session.send('/compact')
    await tick()
    expect(session.busy).toBe(true)
    // A steer, or a plain send, waits for the next turn instead of steering the placeholder.
    session.send('Steered', [], { delivery: 'steer' })
    session.send('Plain')
    await tick()
    expect(session.queued.map((entry) => entry.text)).toEqual(['Steered', 'Plain'])
    // Steer clicks on queued messages are refused and leave them queued.
    session.updateQueue({ action: 'steer', id: session.queued[0]!.id })
    session.updateQueue({ action: 'steer_all' })
    expect(session.queued.map((entry) => entry.text)).toEqual(['Steered', 'Plain'])
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', text: "Codex is compacting the conversation; queued messages go out when it's done." })
    expect(client.requests.some((request) => request.method === 'turn/steer')).toBe(false)
    // Once Codex names the turn and it ends, the queue goes out as the next turn.
    client.notify('turn/started', { turn: turn('compact-1') })
    client.notify('turn/completed', { turn: turn('compact-1', 'completed') })
    await tick()
    expect(client.requests.filter((request) => request.method === 'turn/start').at(-1)?.params).toMatchObject({ input: [{ type: 'text', text: 'Steered\n\nPlain' }] })
    expect(client.requests.some((request) => request.method === 'turn/steer' && (request.params as { expectedTurnId: string }).expectedTurnId === 'codex-compacting')).toBe(false)
    session.close()
  })

  it('stops waiting for an unnamed compaction turn on interrupt', async () => {
    const { session, client } = commandHarness()
    await session.start()
    session.send('/compact')
    await tick()
    await session.interrupt()
    expect(session.busy).toBe(false)
    expect(session.snapshot().session.status).toBe('idle')
    expect(client.requests.some((request) => request.method === 'turn/interrupt')).toBe(false)
    session.close()
  })

  it('goes back to idle when Codex refuses a compaction', async () => {
    const { session, client } = commandHarness()
    const original = client.request.getMockImplementation()!
    client.request.mockImplementation(async (method, params) => method === 'thread/compact/start' ? Promise.reject(new Error('busy')) : original(method, params))
    await session.start()
    session.send('/compact')
    await tick()
    await tick()
    expect(session.snapshot().session.status).toBe('idle')
    expect(session.busy).toBe(false)
    expect(session.snapshot().items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: "Couldn't run /compact: busy" })
    session.close()
  })
})

describe('CodexChatSession sub-agents', () => {
  /** Main Codex spawns `/root/worker` on thread `child-1`, which starts its first turn. */
  async function spawned() {
    const result = await running()
    const { client } = result
    client.notify('item/started', { turnId: 'turn-1', item: { type: 'subAgentActivity', id: 'spawn-1', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/worker', model: 'test-model', reasoningEffort: 'low' } })
    client.notify('turn/started', { threadId: 'child-1', turn: turn('child-turn') })
    client.notify('item/started', { threadId: 'child-1', turnId: 'child-turn', item: { type: 'commandExecution', id: 'cmd', command: 'ls', cwd: '/tmp', status: 'inProgress', aggregatedOutput: null } })
    return result
  }
  const card = (session: CodexChatSession) => session.snapshot().items.find((item) => item.kind === 'subagent')
  it('shows a card with the sub-agent\'s own items nested under it', async () => {
    const { session } = await spawned()
    const agent = card(session)
    expect(agent).toMatchObject({ kind: 'subagent', description: 'worker', agentId: 'child-1', background: true, state: 'running', lastToolName: 'shell' })
    expect(session.snapshot().items.find((item) => item.kind === 'command')).toMatchObject({ parentToolUseId: agent!.id, turnId: 'child-turn' })
    // The child's token use goes on its card, not the chat's context meter.
    const contextUsage = session.snapshot().session.contextUsage
    session['notification']({ method: 'thread/tokenUsage/updated', params: { threadId: 'child-1', tokenUsage: { total: { totalTokens: 1234 }, last: { totalTokens: 1234 }, modelContextWindow: 100_000 } } })
    expect(card(session)).toMatchObject({ totalTokens: 1234 })
    expect(session.snapshot().session.contextUsage).toEqual(contextUsage)
    session.close()
    expect(card(session)).toMatchObject({ state: 'stopped', status: 'interrupted' })
    expect(session.snapshot().items.find((item) => item.kind === 'command')).toMatchObject({ status: 'interrupted' })
  })
  it('stops a sub-agent by interrupting its turn and tells a waiting main Codex', async () => {
    const { session, client } = await spawned()
    await session.controlTask('stop', 'child-1', 'spawn-1')
    expect(client.requests.slice(-2)).toMatchObject([
      { method: 'turn/interrupt', params: { threadId: 'child-1', turnId: 'child-turn' } },
      { method: 'turn/steer', params: { threadId: thread.id, expectedTurnId: 'turn-1', input: [{ type: 'text', text: expect.stringContaining('The user stopped your sub-agent "worker" (thread child-1)') }] } },
    ])
    client.notify('turn/completed', { threadId: 'child-1', turn: turn('child-turn', 'interrupted') })
    expect(card(session)).toMatchObject({ state: 'stopped', status: 'interrupted' })
    // Once it has ended there is nothing to stop.
    const sent = client.requests.length
    await session.controlTask('stop', 'child-1', 'spawn-1')
    expect(client.requests).toHaveLength(sent)
    const notice = () => session.snapshot().items.filter((item) => item.kind === 'notice').at(-1)
    expect(notice()).toMatchObject({ text: 'That sub-agent has already finished.' })
    await session.controlTask('background', 'child-1', 'spawn-1')
    expect(notice()).toMatchObject({ text: 'Codex sub-agents already run in the background.' })
    session.close()
  })
  it('stops a sub-agent without a note when main Codex is idle', async () => {
    const { session, client } = await spawned()
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    expect(card(session)).toMatchObject({ state: 'running' })
    await session.controlTask('stop', 'child-1', 'spawn-1')
    expect(client.requests.at(-1)?.method).not.toBe('turn/steer')
    expect(client.requests.some((request) => request.method === 'turn/interrupt')).toBe(true)
    session.close()
  })
  it('relays a message through main Codex and shows it as the user typed it', async () => {
    const { session, client } = await spawned()
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    session.send('/clear the cache first', [], { relayTo: { agentId: 'child-1', label: 'worker' } })
    await tick()
    const start = client.requests.at(-1)
    expect(start).toMatchObject({ method: 'turn/start', params: { threadId: thread.id } })
    expect((start!.params as ClientMethods['turn/start']).input).toEqual([{ type: 'text', text: expect.stringMatching(/^The user wants this message relayed to your sub-agent "worker" \(thread child-1\)\.\n.*followup_task.*\n\n\/clear the cache first$/), text_elements: [] }])
    expect(session.snapshot().items.filter((item) => item.kind === 'user_message').at(-1)).toMatchObject({ text: '/clear the cache first', relayTo: { agentId: 'child-1', label: 'worker' } })
    session.close()
  })
  it('reads a sub-agent\'s transcript from its thread', async () => {
    const { session, client } = await spawned()
    const original = client.request.getMockImplementation()!
    client.request.mockImplementation(async (method, params) => method === 'thread/turns/list'
      ? { data: [turn('child-turn', 'completed', [{ type: 'agentMessage', id: 'm', text: 'All done' }])], nextCursor: null }
      : original(method, params))
    const transcript = await session.subagentTranscript('child-1')
    expect(client.request.mock.calls.at(-1)).toMatchObject(['thread/turns/list', { threadId: 'child-1', sortDirection: 'desc', itemsView: 'full' }])
    expect(transcript.items).toMatchObject([{ kind: 'assistant_message', text: 'All done' }])
    expect(transcript.items[0]!.parentToolUseId).toBeUndefined()
    // A shell the sub-agent left running past its turn stays an inline command: the saved
    // transcript is shown on its own, where a shell card could not be opened.
    const exec = { type: 'commandExecution', id: 'exec-1', command: 'npm run dev', cwd: '/w', processId: '4242', source: 'unifiedExecStartup', commandActions: [], status: 'failed', exitCode: -1, aggregatedOutput: 'tick 1\ntick 2\n', completedAtMs: 108_000 }
    client.request.mockImplementation(async (method, params) => method === 'thread/turns/list'
      ? { data: [{ ...turn('child-turn', 'completed', [exec]), completedAt: 100 }], nextCursor: null }
      : original(method, params))
    const shells = await session.subagentTranscript('child-1')
    expect(shells.items).toMatchObject([{ id: 'codex:child-turn:exec-1', kind: 'command', output: 'tick 1\ntick 2\n' }])
    expect(shells.items.some((item) => item.kind === 'subagent' || item.parentToolUseId)).toBe(false)
    client.request.mockImplementation(async (method, params) => method === 'thread/turns/list' ? Promise.reject(new Error('no rollout')) : original(method, params))
    expect(await session.subagentTranscript('child-1')).toEqual({ items: [], error: "Couldn't read the sub-agent's turns: no rollout" })
    session.close()
  })
  it('shows how replayed sub-agents ended, from their own threads', async () => {
    const { session, client } = harness({ resume: thread.id })
    const original = client.request.getMockImplementation()!
    const spawn = (id: string, agent: string) => ({ type: 'subAgentActivity', id, kind: 'started', agentThreadId: agent, agentPath: `/root/${agent}`, model: null, reasoningEffort: null })
    client.request.mockImplementation(async (method, params) => {
      if (method === 'thread/read') return { thread: { ...thread, turns: [turn('history', 'completed', [spawn('s1', 'stopped-one'), spawn('s2', 'done-one')])] } }
      if (method === 'thread/turns/list') {
        const child = (params as ClientMethods['thread/turns/list']).threadId
        return { data: [child === 'stopped-one' ? turn('c1', 'interrupted') : turn('c2', 'completed', [{ type: 'agentMessage', id: 'm', text: 'Found 3 files' }])], nextCursor: null }
      }
      return original(method, params)
    })
    await session.start()
    await tick()
    const cards = session.snapshot().items.filter((item) => item.kind === 'subagent')
    expect(cards).toMatchObject([{ agentId: 'stopped-one', state: 'stopped', status: 'interrupted' }, { agentId: 'done-one', state: 'completed', summary: 'Found 3 files' }])
    session.close()
  })
  it('keeps a sub-agent\'s request open past the end of main\'s turn, until its own turn ends', async () => {
    const { session, client } = await spawned()
    client.server('item/commandExecution/requestApproval', 'child-ask', { threadId: 'child-1', turnId: 'child-turn' })
    client.server('item/commandExecution/requestApproval', 'main-ask', {})
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    expect(client.replies).toEqual([{ id: 'main-ask', result: { decision: 'cancel' } }])
    expect(session.snapshot().session.status).toBe('waiting')
    client.notify('turn/completed', { threadId: 'child-1', turn: turn('child-turn', 'completed') })
    expect(client.replies.at(-1)).toEqual({ id: 'child-ask', result: { decision: 'cancel' } })
    expect(session.snapshot().session.status).toBe('idle')
    session.close()
  })
  it('sends queued messages once a sub-agent\'s request that outlived main\'s turn is settled', async () => {
    for (const settle of ['answer', 'resolved', 'child turn ends'] as const) {
      const { session, client } = await spawned()
      client.server('item/commandExecution/requestApproval', 'child-ask', { threadId: 'child-1', turnId: 'child-turn' })
      session.send('Next', [], { delivery: 'queue' })
      client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
      await tick()
      expect(session.queued).toHaveLength(1)
      if (settle === 'answer') session.answer(requestKey('child-ask'), { kind: 'approval', decision: 'allow' })
      else if (settle === 'resolved') client.notify('serverRequest/resolved', { threadId: 'child-1', requestId: 'child-ask' })
      else client.notify('turn/completed', { threadId: 'child-1', turn: turn('child-turn', 'completed') })
      await tick()
      expect(session.queued, settle).toHaveLength(0)
      expect(client.requests.filter((request) => request.method === 'turn/start').at(-1)?.params, settle).toMatchObject({ input: [{ type: 'text', text: 'Next' }] })
      session.close()
    }
  })
  it('keeps a queued relay a relay, sent on its own', async () => {
    const { session, client } = await running()
    const relayTo = { agentId: 'child-1', label: 'worker' }
    session.send('One', [], { delivery: 'queue' })
    // A relay that reads like a command is still a relay.
    session.send('/clear the cache', [], { delivery: 'queue', relayTo })
    session.send('Two', [], { delivery: 'queue' })
    expect(session.queued.map((entry) => entry.relayTo)).toEqual([undefined, relayTo, undefined])
    const lastStart = () => (client.requests.filter((request) => request.method === 'turn/start').at(-1)?.params as ClientMethods['turn/start']).input
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    await tick()
    expect(lastStart()).toMatchObject([{ type: 'text', text: 'One' }])
    client.notify('turn/completed', { turn: turn('turn-2', 'completed') })
    await tick()
    expect(lastStart()).toMatchObject([{ type: 'text', text: expect.stringMatching(/^The user wants this message relayed to your sub-agent "worker" \(thread child-1\)\.\n[\s\S]*\n\n\/clear the cache$/) }])
    expect(session.snapshot().items.filter((item) => item.kind === 'user_message').at(-1)).toMatchObject({ text: '/clear the cache', relayTo })
    client.notify('turn/completed', { turn: turn('turn-3', 'completed') })
    await tick()
    expect(lastStart()).toMatchObject([{ type: 'text', text: 'Two' }])
    session.close()
  })
  it('holds a relay sent during a compaction as a relay', async () => {
    const { session, client } = await running()
    client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    session.send('/compact')
    await tick()
    session.send('Check the logs', [], { relayTo: { agentId: 'child-1', label: 'worker' } })
    await tick()
    expect(session.queued).toMatchObject([{ text: 'Check the logs', relayTo: { agentId: 'child-1', label: 'worker' } }])
    client.notify('turn/started', { turn: turn('compact-1') })
    client.notify('turn/completed', { turn: turn('compact-1', 'completed') })
    await tick()
    const input = (client.requests.filter((request) => request.method === 'turn/start').at(-1)?.params as ClientMethods['turn/start']).input
    expect(input).toMatchObject([{ type: 'text', text: expect.stringContaining('relayed to your sub-agent "worker"') }])
    session.close()
  })
  it('orders the snapshot by time, so main\'s newest items stay at the end', async () => {
    let now = 1_000
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now++)
    try {
      const { session, client } = await spawned()
      client.notify('item/completed', { turnId: 'turn-1', item: { type: 'agentMessage', id: 'latest', text: 'Main carries on' } })
      const items = session.snapshot().items
      expect(items.at(-1)).toMatchObject({ kind: 'assistant_message', text: 'Main carries on' })
      expect(items.findIndex((item) => item.kind === 'subagent')).toBeLessThan(items.findIndex((item) => item.kind === 'command'))
      session.close()
    } finally { spy.mockRestore() }
  })
})

describe('CodexChatSession background shells', () => {
  const exec = { type: 'commandExecution', id: 'exec-1', command: "/bin/zsh -lc 'npm run dev'", cwd: '/tmp', processId: '4242', source: 'unifiedExecStartup', status: 'inProgress', commandActions: [], aggregatedOutput: null }
  /** Codex starts `npm run dev` and its turn ends with the process still running. */
  async function backgrounded() {
    const result = await running()
    result.client.notify('item/started', { turnId: 'turn-1', item: exec })
    result.client.notify('turn/completed', { turn: turn('turn-1', 'completed') })
    return result
  }
  const card = (session: CodexChatSession) => session.snapshot().items.find((item) => item.kind === 'subagent')
  const notice = (session: CodexChatSession) => session.snapshot().items.filter((item) => item.kind === 'notice').at(-1)
  it('stops a background shell by terminating its process', async () => {
    const { session, client } = await backgrounded()
    expect(card(session)).toMatchObject({ shell: true, agentId: '4242', state: 'running' })
    client.request.mockImplementationOnce(async (method, params) => { client.requests.push({ method, params }); return { terminated: true } })
    await session.controlTask('stop', '4242', 'exec-1')
    expect(client.requests.at(-1)).toEqual({ method: 'thread/backgroundTerminals/terminate', params: { threadId: thread.id, processId: '4242' } })
    // Codex completes the item once the process is gone.
    client.notify('item/completed', { turnId: 'turn-1', item: { ...exec, status: 'failed', exitCode: -1, aggregatedOutput: 'ready\n' } })
    expect(card(session)).toMatchObject({ state: 'stopped', summary: 'ready' })
    const sent = client.requests.length
    await session.controlTask('stop', '4242', 'exec-1')
    expect(client.requests).toHaveLength(sent)
    expect(notice(session)).toMatchObject({ text: 'That shell has already ended.' })
    session.close()
  })
  it('ends the card when Codex no longer has the process', async () => {
    const { session, client } = await backgrounded()
    client.request.mockImplementationOnce(async () => ({ terminated: false }))
    await session.controlTask('stop', '4242', 'exec-1')
    expect(card(session)).toMatchObject({ state: 'stopped' })
    expect(notice(session)).toMatchObject({ text: 'That shell had already ended.' })
    session.close()
  })
  it('lets Codex\'s own end overwrite a shell ended because it no longer had the process', async () => {
    const { session, client } = await backgrounded()
    client.request.mockImplementationOnce(async () => ({ terminated: false }))
    await session.controlTask('stop', '4242', 'exec-1')
    expect(card(session)).toMatchObject({ state: 'stopped' })
    // The process had exited by itself, and its completion was still on its way.
    client.notify('item/completed', { turnId: 'turn-1', item: { ...exec, status: 'completed', exitCode: 0, aggregatedOutput: 'done\n' } })
    expect(card(session)).toMatchObject({ state: 'completed', status: 'completed', summary: 'done' })
    session.close()
  })
  it('ends a sub-agent\'s shell in the sub-agent\'s own items when Codex no longer has the process', async () => {
    const { session, client } = await running()
    client.notify('item/started', { turnId: 'turn-1', item: { type: 'subAgentActivity', id: 'spawn-1', kind: 'started', agentThreadId: 'child-1', agentPath: '/root/worker', model: 'test-model', reasoningEffort: 'low' } })
    client.notify('turn/started', { threadId: 'child-1', turn: turn('child-turn') })
    client.notify('item/started', { threadId: 'child-1', turnId: 'child-turn', item: { ...exec, id: 'child-exec', processId: '5151' } })
    client.notify('turn/completed', { threadId: 'child-1', turn: turn('child-turn', 'completed') })
    const shell = () => session.snapshot().items.find((item) => item.kind === 'subagent' && item.shell)
    expect(shell()).toMatchObject({ agentId: '5151', state: 'running', parentToolUseId: expect.any(String) })
    client.request.mockImplementationOnce(async (method, params) => { client.requests.push({ method, params }); return { terminated: false } })
    await session.controlTask('stop', '5151', 'child-exec')
    expect(client.requests.at(-1)).toEqual({ method: 'thread/backgroundTerminals/terminate', params: { threadId: 'child-1', processId: '5151' } })
    expect(shell()).toMatchObject({ state: 'stopped' })
    expect(notice(session)).toMatchObject({ text: 'That shell had already ended.' })
    session.close()
  })
  it('says a shell already runs in the background, and reports a failed stop', async () => {
    const { session, client } = await backgrounded()
    await session.controlTask('background', '4242', 'exec-1')
    expect(notice(session)).toMatchObject({ text: 'That shell already runs in the background.' })
    client.request.mockImplementationOnce(async () => { throw new Error('no such process') })
    await session.controlTask('stop', '4242', 'exec-1')
    expect(notice(session)).toMatchObject({ level: 'error', text: "Couldn't stop the shell: no such process" })
    expect(card(session)).toMatchObject({ state: 'running' })
    session.close()
    expect(card(session)).toMatchObject({ state: 'stopped' })
  })
  it('terminates running shells before a restart and before closing, so Codex records how they ended', async () => {
    const { session, client } = await backgrounded()
    await session.stopBackgroundWork()
    expect(client.requests.at(-1)).toEqual({ method: 'thread/backgroundTerminals/terminate', params: { threadId: thread.id, processId: '4242' } })
    let finish!: (value: unknown) => void
    client.request.mockImplementationOnce(async (method, params) => { client.requests.push({ method, params }); return new Promise((resolve) => { finish = resolve }) })
    const closed = vi.fn()
    session.on('closed', closed)
    session.close()
    expect(client.requests.at(-1)?.method).toBe('thread/backgroundTerminals/terminate')
    expect(card(session)).toMatchObject({ state: 'stopped' })
    // The app-server stays up until Codex has terminated it.
    await tick()
    expect(closed).not.toHaveBeenCalled()
    finish({ terminated: true })
    await tick()
    expect(closed).toHaveBeenCalled()
    // Nothing left to stop once closed.
    const sent = client.requests.length
    await session.stopBackgroundWork()
    expect(client.requests).toHaveLength(sent)
  })
  it('closes at once when no shell is running', async () => {
    const { session, client } = await running()
    const closed = vi.fn()
    session.on('closed', closed)
    session.close()
    expect(closed).toHaveBeenCalled()
    expect(client.requests.some((request) => request.method === 'thread/backgroundTerminals/terminate')).toBe(false)
  })
  it('replays a shell that outlived its turn without reading it as a sub-agent thread', async () => {
    const { session, client } = harness({ resume: thread.id })
    const original = client.request.getMockImplementation()!
    client.request.mockImplementation(async (method, params) => method === 'thread/read'
      ? { thread: { ...thread, turns: [{ ...turn('history', 'completed', [{ ...exec, status: 'failed', exitCode: -1, aggregatedOutput: 'tick 9\n', completedAtMs: 9000 }]), completedAt: 2 }] } }
      : original(method, params))
    await session.start()
    await tick()
    expect(card(session)).toMatchObject({ shell: true, state: 'stopped', summary: 'tick 9' })
    expect(client.requests.some((request) => request.method === 'thread/turns/list')).toBe(false)
    session.close()
  })
})
