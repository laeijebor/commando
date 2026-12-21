import { describe, expect, it } from 'vitest'
import { codexDismissal, codexReply, codexRequestFields, inputQuestions } from './requests.js'
import { MAX_CHAT_OPTIONS, MAX_CHAT_QUESTION_TEXT, MAX_CHAT_QUESTIONS, parseChatItem } from '../../../shared/agent-chat.js'

const request = (method: string, params: Record<string, unknown>) => ({ id: 1, method, params: { threadId: 't', turnId: 'u', itemId: 'i', ...params } })
const elicit = (params: Record<string, unknown>) => request('mcpServer/elicitation/request', { serverName: 'deploy', _meta: null, ...params })
const form = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => elicit({ mode: 'form', message: 'Deploy?', requestedSchema: { type: 'object', properties, required } })

describe('Codex questions', () => {
  it('maps options, Codex’s free-form Other and secret questions', () => {
    expect(inputQuestions([
      { id: 'a', header: 'Pick', question: 'Which?', isOther: true, isSecret: false, options: [{ label: 'A', description: 'First' }] },
      { id: 'b', header: '', question: 'Strict?', isOther: false, isSecret: false, options: [{ label: 'Yes', description: '' }] },
      { id: 'c', header: '', question: 'Token?', isOther: false, isSecret: true, options: [{ label: 'x', description: '' }] },
      { id: 'd', header: '', question: 'Name?', isOther: false, isSecret: false, options: null },
      { id: '', question: 'No id' },
    ]).map((entry) => entry.question)).toEqual([
      { question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'First' }] },
      { question: 'Strict?', multiSelect: false, options: [{ label: 'Yes' }], optionsOnly: true },
      { question: 'Token?', multiSelect: false, options: [], secret: true },
      { question: 'Name?', multiSelect: false, options: [] },
    ])
  })
  it('takes only a listed option where Codex offers no Other, and answers by question id', () => {
    const asked = request('item/tool/requestUserInput', { questions: [{ id: 'mode', header: '', question: 'Mode?', isOther: false, isSecret: false, options: [{ label: 'Fast', description: '' }] }] })
    expect(codexReply(asked, { kind: 'question', answers: { 'Mode?': 'Something else' } })).toBeUndefined()
    expect(codexReply(asked, { kind: 'question', answers: { mode: 'Fast' } })).toMatchObject({ result: { answers: { mode: { answers: ['Fast'] } } }, stored: { kind: 'question', answers: { 'Mode?': 'Fast' } } })
    expect(codexReply(asked, { kind: 'approval', decision: 'deny' })).toEqual({ result: { answers: { mode: { answers: [] } } }, stored: { kind: 'cancelled', reason: 'Dismissed' } })
    const secret = request('item/tool/requestUserInput', { questions: [{ id: 'pw', header: '', question: 'Password?', isOther: true, isSecret: true, options: null }] })
    expect(codexReply(secret, { kind: 'question', answers: { 'Password?': ' a b ' } })).toEqual({ result: { answers: { pw: { answers: [' a b '] } } }, stored: { kind: 'question', answers: { 'Password?': '••••••' } } })
    expect(codexReply(secret, { kind: 'question', answers: { 'Password?': '' } })).toBeUndefined()
  })
})

describe('Codex approvals', () => {
  it('sets the reason apart from the detail and names what each request asks', () => {
    expect(codexRequestFields(request('item/commandExecution/requestApproval', {
      kind: 'command', command: 'curl example.com', reason: 'Needs the network', networkApprovalContext: { host: 'example.com', protocol: 'https' },
      additionalPermissions: { network: { enabled: true }, fileSystem: null },
      availableDecisions: ['accept', 'acceptForSession', { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action: 'allow' } } }, 'cancel'],
    }))).toEqual({ requestKind: 'approval', toolName: 'shell', title: 'Allow network access to example.com?', detail: 'curl example.com\nNetwork access', reason: 'Needs the network', alwaysAllowLabel: 'Always allow example.com' })
    expect(codexRequestFields(request('item/commandExecution/requestApproval', { kind: 'writeStdin', command: 'y', availableDecisions: ['accept', 'acceptForSession', 'decline'] })))
      .toMatchObject({ title: 'Allow input to a running command?', alwaysAllowLabel: 'Allow for this session' })
    expect(codexRequestFields(request('item/fileChange/requestApproval', { reason: 'Outside the workspace', grantRoot: '/opt/app' })))
      .toEqual({ requestKind: 'approval', toolName: 'apply_patch', title: 'Allow these file changes?', detail: 'Write access under /opt/app', reason: 'Outside the workspace', alwaysAllowLabel: 'Allow for this session' })
    expect(codexRequestFields(request('item/permissions/requestApproval', { reason: 'Extra access', permissions: { network: { enabled: true }, fileSystem: { read: ['/a'], write: ['/b', '/c'] } } })))
      .toEqual({ requestKind: 'approval', toolName: 'request_permissions', title: 'Allow more permissions?', detail: 'Network access\nRead: /a\nWrite: /b, /c', reason: 'Extra access', alwaysAllowLabel: 'Allow for this session' })
    const entries = [{ access: 'write', path: { type: 'path', path: '/b' } }, { access: 'read', path: { type: 'glob_pattern', pattern: '/c/**' } }]
    expect(codexRequestFields(request('item/permissions/requestApproval', { reason: null, permissions: { network: null, fileSystem: { read: null, write: ['/b'], entries } } }))?.detail).toBe('Write: /b\nRead: /c/**')
  })
  it('sends back the network amendment Codex offered', () => {
    const amendment = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action: 'allow' } } }
    const asked = request('item/commandExecution/requestApproval', { command: 'curl example.com', availableDecisions: ['accept', amendment, { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action: 'deny' } } }] })
    expect(codexReply(asked, { kind: 'approval', decision: 'allow_always' })?.result).toEqual({ decision: amendment })
    expect(codexReply(asked, { kind: 'approval', decision: 'deny' })?.result).toEqual({ decision: 'decline' })
    expect(codexReply(asked, { kind: 'question', answers: {} })).toBeUndefined()
  })
})

describe('MCP elicitations', () => {
  it('gives every field a distinct question, even when a generated label is already a title', () => {
    const fields = codexRequestFields(form({
      x: { type: 'string', title: 'Name (b)' },
      a: { type: 'string', title: 'Name' },
      b: { type: 'string', title: 'Name' },
    }, []))
    const questions = fields?.questions?.map((question) => question.question) ?? []
    expect(questions).toEqual(['Name (b)', 'Name', 'Name (b 2)'])
    expect(new Set(questions).size).toBe(3)
  })
  it('maps every form field type to a question', () => {
    const fields = codexRequestFields(form({
      env: { type: 'string', enum: ['prod', 'dev'], enumNames: ['Production', 'Development'] },
      regions: { type: 'array', title: 'Regions', description: 'Where to deploy', items: { anyOf: [{ const: 'eu', title: 'Europe, West' }, { const: 'us', title: 'US' }] } },
      notify: { type: 'boolean', title: 'Notify?' },
      share: { type: 'number', title: 'Share', minimum: 0, maximum: 1 },
      email: { type: 'string', title: 'Email', format: 'email' },
    }, ['env', 'regions']))
    expect(fields).toMatchObject({ requestKind: 'question', toolName: 'deploy', title: 'deploy is asking', detail: 'Deploy?' })
    expect(fields?.questions).toEqual([
      { question: 'env', options: [{ label: 'Production' }, { label: 'Development' }], multiSelect: false, optionsOnly: true },
      { question: 'Where to deploy', header: 'Regions', options: [{ label: 'Europe, West' }, { label: 'US' }], multiSelect: true, optionsOnly: true, optional: true },
      { question: 'Notify?', options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false, optionsOnly: true, optional: true },
      { question: 'Share (number, 0–1)', options: [], multiSelect: false, optional: true },
      { question: 'Email', options: [], multiSelect: false, optional: true },
    ])
  })
  it('builds typed content, sending every selected option', () => {
    const asked = form({
      env: { type: 'string', enum: ['prod', 'dev'], enumNames: ['Production', 'Development'] },
      regions: { type: 'array', items: { anyOf: [{ const: 'eu', title: 'Europe, West' }, { const: 'us', title: 'US' }] } },
      notify: { type: 'boolean' },
      share: { type: 'number' },
    })
    expect(codexReply(asked, { kind: 'question', answers: { env: 'Development', regions: 'Europe, West, US', notify: 'No', 'share (number)': '0.5' } })?.result)
      .toEqual({ action: 'accept', content: { env: 'dev', regions: ['eu', 'us'], notify: false, share: 0.5 }, _meta: null })
    expect(codexReply(asked, { kind: 'question', answers: { env: 'Development', regions: 'Europe', notify: 'No', 'share (number)': '1' } }))
      .toMatchObject({ result: { action: 'decline' }, stored: { kind: 'cancelled', reason: "regions isn't one of its options" } })
    expect(codexReply(asked, { kind: 'approval', decision: 'deny' })).toEqual({ result: { action: 'decline', content: null, _meta: null }, stored: { kind: 'cancelled', reason: 'Declined' } })
    expect(codexReply(asked, { kind: 'approval', decision: 'allow' })).toBeUndefined()
  })
  it('reads a multi-select answer whose labels overlap, and refuses one it cannot read one way', () => {
    const regions = (labels: string[]) => form({ regions: { type: 'array', items: { anyOf: labels.map((title, index) => ({ const: `r${index}`, title })) } } }, ['regions'])
    const content = (asked: ReturnType<typeof form>, value: string) => codexReply(asked, { kind: 'question', answers: { regions: value } })
    const overlapping = regions(['Europe', 'Europe, West', 'West'])
    // The whole answer is one label first.
    expect(content(overlapping, 'Europe, West')?.result).toEqual({ action: 'accept', content: { regions: ['r1'] }, _meta: null })
    expect(content(overlapping, 'West, Europe')?.result).toEqual({ action: 'accept', content: { regions: ['r2', 'r0'] }, _meta: null })
    expect(content(overlapping, 'Europe, West, Europe')?.result).toEqual({ action: 'accept', content: { regions: ['r1', 'r0'] }, _meta: null })
    expect(content(overlapping, 'Europe, Asia')).toMatchObject({ result: { action: 'decline' }, stored: { reason: "regions isn't one of its options" } })
    // A split that needs a later, shorter label still works.
    expect(content(regions(['A, B', 'C', 'A', 'B, C']), 'C, A, B, C')?.result).toEqual({ action: 'accept', content: { regions: ['r1', 'r2', 'r3'] }, _meta: null })
    expect(content(regions(['A, B', 'C', 'A']), 'A, B, C')?.result).toEqual({ action: 'accept', content: { regions: ['r0', 'r1'] }, _meta: null })
    // Two different selections join to the same text: say so rather than guess.
    expect(content(regions(['A', 'B, C', 'A, B', 'C']), 'A, B, C')).toMatchObject({ result: { action: 'decline' }, stored: { kind: 'cancelled', reason: 'regions could be read more than one way' } })
  })
  it('lets a required array stay empty unless it sets a positive minItems', () => {
    const options = { anyOf: [{ const: 'eu', title: 'Europe' }, { const: 'us', title: 'US' }] }
    const empty = form({ regions: { type: 'array', items: options, minItems: 0 } }, ['regions'])
    expect(codexRequestFields(empty)?.questions?.[0]).toMatchObject({ optional: true })
    expect(codexReply(empty, { kind: 'question', answers: { regions: '' } })?.result).toEqual({ action: 'accept', content: { regions: [] }, _meta: null })
    const unasked = form({ regions: { type: 'array', items: options } }, [])
    expect(codexReply(unasked, { kind: 'question', answers: {} })?.result).toEqual({ action: 'accept', content: {}, _meta: null })
    const two = form({ regions: { type: 'array', items: options, minItems: 2 } }, ['regions'])
    expect(codexRequestFields(two)?.questions?.[0]?.optional).toBeUndefined()
    expect(codexReply(two, { kind: 'question', answers: { regions: '' } })).toMatchObject({ result: { action: 'decline' }, stored: { reason: 'regions needs an answer' } })
    expect(codexReply(two, { kind: 'question', answers: { regions: 'US' } })).toMatchObject({ result: { action: 'decline' }, stored: { reason: 'regions needs at least 2 choices' } })
    expect(codexReply(two, { kind: 'question', answers: { regions: 'US, Europe' } })?.result).toEqual({ action: 'accept', content: { regions: ['us', 'eu'] }, _meta: null })
  })
  it('declines a multi-select answer over its maxItems', () => {
    const one = form({ regions: { type: 'array', items: { enum: ['A', 'B'] }, maxItems: 1 } }, ['regions'])
    expect(codexRequestFields(one)?.questions?.[0]?.question).toBe('regions (up to 1)')
    expect(codexReply(one, { kind: 'question', answers: { 'regions (up to 1)': 'A, B' } })).toMatchObject({ result: { action: 'decline' }, stored: { reason: 'regions takes at most 1 choice' } })
    expect(codexReply(one, { kind: 'question', answers: { regions: 'B' } })?.result).toEqual({ action: 'accept', content: { regions: ['B'] }, _meta: null })
  })
  it('treats a form with a field of more options than a card carries as unshowable', () => {
    const choices = (count: number) => Array.from({ length: count }, (_, index) => `c${index}`)
    expect(codexRequestFields(form({ pick: { type: 'string', enum: choices(MAX_CHAT_OPTIONS) } }))?.questions?.[0]?.options).toHaveLength(MAX_CHAT_OPTIONS)
    expect(codexRequestFields(form({ pick: { type: 'string', enum: choices(MAX_CHAT_OPTIONS + 1) } }))).toBeUndefined()
    expect(codexRequestFields(form({ picks: { type: 'array', items: { enum: choices(MAX_CHAT_OPTIONS + 1) } } }))).toBeUndefined()
  })
  it('gives options with the same name distinct labels, so each submits its own value', () => {
    const env = form({ env: { type: 'string', enum: ['prod', 'dev'], enumNames: ['Environment', 'Environment'] } })
    expect(codexRequestFields(env)?.questions?.[0]?.options.map((option) => option.label)).toEqual(['Environment', 'Environment (dev)'])
    expect(codexReply(env, { kind: 'question', answers: { env: 'Environment (dev)' } })?.result).toEqual({ action: 'accept', content: { env: 'dev' }, _meta: null })
    const titled = form({ env: { type: 'string', oneOf: [{ const: 'prod', title: 'Env' }, { const: 'dev', title: 'Env' }] } })
    expect(codexReply(titled, { kind: 'question', answers: { env: 'Env (dev)' } })?.result).toEqual({ action: 'accept', content: { env: 'dev' }, _meta: null })
  })
  it('keeps an option whose label is cut at a space answerable', () => {
    const label = `${'a'.repeat(499)} tail`
    const asked = form({ pick: { type: 'string', oneOf: [{ const: 'v', title: label }] } })
    const shown = codexRequestFields(asked)!.questions![0]!.options[0]!.label
    expect(shown).toBe('a'.repeat(499))
    expect(codexReply(asked, { kind: 'question', answers: { pick: shown } })?.result).toEqual({ action: 'accept', content: { pick: 'v' }, _meta: null })
  })
  it('keeps a long description answerable after the card trims it', () => {
    const long = 'x'.repeat(MAX_CHAT_QUESTION_TEXT + 100)
    const asked = form({ note: { type: 'string', description: long } })
    const question = codexRequestFields(asked)!.questions![0]!
    expect(question.question).toHaveLength(MAX_CHAT_QUESTION_TEXT)
    // What survives the daemon's parser is what the card answers with.
    const card = parseChatItem({ id: 'r', turnId: 't', status: 'running', createdAt: 1, updatedAt: 1, kind: 'request', requestId: 'r', requestKind: 'question', toolName: 'srv', title: 't', questions: [question] })
    expect(card?.kind).toBe('request')
    const shown = card?.kind === 'request' ? card.questions![0]!.question : ''
    expect(codexReply(asked, { kind: 'question', answers: { [shown]: 'hi' } })?.result).toEqual({ action: 'accept', content: { note: 'hi' }, _meta: null })
  })
  it('treats a form with more questions than a card carries as unshowable', () => {
    const fields = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index}`, { type: 'string' }]))
    expect(codexRequestFields(form(fields(MAX_CHAT_QUESTIONS)))?.questions).toHaveLength(MAX_CHAT_QUESTIONS)
    expect(codexRequestFields(form(fields(MAX_CHAT_QUESTIONS + 1)))).toBeUndefined()
  })
  it('enforces numeric bounds and names a single bound in the hint', () => {
    const asked = form({
      share: { type: 'number', title: 'Share', minimum: 0, maximum: 1 },
      count: { type: 'integer', title: 'Count', minimum: 1 },
      cap: { type: 'number', title: 'Cap', maximum: 10 },
    })
    expect(codexRequestFields(asked)?.questions?.map((question) => question.question)).toEqual(['Share (number, 0–1)', 'Count (whole number, at least 1)', 'Cap (number, at most 10)'])
    const reply = (share: string, count: string, cap: string) => codexReply(asked, { kind: 'question', answers: { 'Share (number, 0–1)': share, 'Count (whole number, at least 1)': count, 'Cap (number, at most 10)': cap } })
    expect(reply('1', '1', '10')?.result).toEqual({ action: 'accept', content: { share: 1, count: 1, cap: 10 }, _meta: null })
    expect(reply('100', '1', '10')).toMatchObject({ result: { action: 'decline' }, stored: { kind: 'cancelled', reason: 'Share must be between 0 and 1' }, notice: 'Share must be between 0 and 1, so the deploy form was declined.' })
    expect(reply('0', '0', '10')).toMatchObject({ stored: { reason: 'Count must be at least 1' } })
    expect(reply('0', '2', '11')).toMatchObject({ stored: { reason: 'Cap must be at most 10' } })
  })
  it('carries a URL elicitation’s link so the card can open it', () => {
    const link = elicit({ mode: 'url', message: 'Sign in to deploy', url: 'https://deploy.example/login', elicitationId: 'e' })
    expect(codexRequestFields(link)).toEqual({
      requestKind: 'approval', toolName: 'deploy', title: 'Open a deploy link?', detail: 'Sign in to deploy\nhttps://deploy.example/login', url: 'https://deploy.example/login', noAlwaysAllow: true,
    })
    expect(codexReply(link, { kind: 'approval', decision: 'allow' })?.result).toEqual({ action: 'accept', content: null, _meta: null })
  })
  it('keeps question texts distinct and refuses forms it cannot show', () => {
    expect(codexRequestFields(form({ a: { type: 'string', title: 'Name' }, b: { type: 'string', title: 'Name' } }))?.questions?.map((question) => question.question)).toEqual(['Name', 'Name (b)'])
    expect(codexRequestFields(form({ nested: { type: 'object' } }))).toBeUndefined()
    expect(codexRequestFields(elicit({ mode: 'url', message: 'Open', url: 'javascript:alert(1)' }))).toBeUndefined()
    expect(codexRequestFields(elicit({ mode: 'openai/userVerification', title: 'Verify', description: '', challenge: 'c' }))).toBeUndefined()
  })
  it('confirms an empty form and remembers a tool approval for the session when that is all Codex keeps', () => {
    expect(codexRequestFields(form({}))).toEqual({ requestKind: 'approval', toolName: 'deploy', title: 'deploy asks', detail: 'Deploy?', noAlwaysAllow: true })
    expect(codexReply(form({}), { kind: 'approval', decision: 'allow' })?.result).toEqual({ action: 'accept', content: {}, _meta: null })
    const tool = elicit({ mode: 'form', message: 'Allow?', requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session'], tool_name: 'ship', tool_params: {} } })
    expect(codexRequestFields(tool)).toEqual({ requestKind: 'approval', toolName: 'deploy', title: 'Allow deploy · ship?', detail: undefined, alwaysAllowLabel: 'Allow for this session' })
    expect(codexReply(tool, { kind: 'approval', decision: 'allow_always' })?.result).toEqual({ action: 'accept', content: null, _meta: { persist: 'session' } })
    const once = elicit({ ...tool.params, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'ship' } })
    expect(codexRequestFields(once)).toMatchObject({ noAlwaysAllow: true })
    expect(codexReply(once, { kind: 'approval', decision: 'allow_always' })).toMatchObject({ result: { _meta: null }, stored: { decision: 'allow' } })
  })
})

describe('Codex dismissals', () => {
  it('cancels each request in its own shape, or declines it in a quick answer', () => {
    const question = request('item/tool/requestUserInput', { questions: [{ id: 'q', question: 'Q?', options: null }] })
    expect(codexDismissal(question, false)).toEqual({ answers: {} })
    expect(codexDismissal(question, true)).toEqual({ answers: { q: { answers: [] } } })
    expect(codexDismissal(request('item/permissions/requestApproval', {}), true)).toEqual({ permissions: {}, scope: 'turn' })
    expect(codexDismissal(form({}), false)).toEqual({ action: 'cancel', content: null, _meta: null })
    expect(codexDismissal(form({}), true)).toEqual({ action: 'decline', content: null, _meta: null })
    expect(codexDismissal(request('item/fileChange/requestApproval', {}), false)).toEqual({ decision: 'cancel' })
  })
})
