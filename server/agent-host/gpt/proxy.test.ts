import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GptCredentialStore, PLAN_SCOPE } from './credentials.js'
import { GptProxy } from './proxy.js'
import { gptSessionSpec } from './spec.js'

let dir: string
let proxy: GptProxy
const upstream = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
const saved = (extra = {}) => ({ client_id: 'oaiapp_1', subject: 'sub', access_token: 'plan-token', refresh_token: 'refresh-1', scopes: [PLAN_SCOPE], expires_at: Date.now() + 3_600_000, ...extra })
const signIn = async (record: object = saved()) => { await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'credentials.json'), JSON.stringify(record)) }
const onDisk = async () => JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8')) as Record<string, unknown>
const sse = (...events: object[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
const hello = () => sse({ type: 'response.output_text.delta', item_id: 'm', delta: 'Hello' }, { type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 1 } } })
const json = (status: number, body: object) => new Response(JSON.stringify(body), { status })
const post = (body: object = {}, path = '/v1/messages') => fetch(`${proxy.baseUrl}${path}`, { method: 'POST', headers: { authorization: 'Bearer claude-login-token' }, body: JSON.stringify({ model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'hi' }], ...body }) })
const bearer = (call: number) => new Headers(upstream.mock.calls[call]![1]!.headers).get('authorization')

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), 'gpt-plan-')), 'chatgpt-plan')
  upstream.mockReset()
  proxy = await new GptProxy({ credentials: new GptCredentialStore({ dir, fetch: upstream as typeof fetch }), fetch: upstream as typeof fetch, pingMs: 20 }).start()
})
afterEach(async () => { proxy.close(); await rm(join(dir, '..'), { recursive: true, force: true }) })

it('answers on the ChatGPT plan and keeps the Claude login to itself', async () => {
  await signIn()
  upstream.mockResolvedValue(hello())
  const text = await (await post({ stream: true })).text()
  expect(text.match(/^event: .+$/gm)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'].map((type) => `event: ${type}`))
  expect(upstream.mock.calls[0]![0]).toBe('https://api.openai.com/v1/responses')
  expect(bearer(0)).toBe('Bearer plan-token')
  expect(JSON.stringify(upstream.mock.calls)).not.toContain('claude-login-token')
  upstream.mockResolvedValue(hello())
  expect(await (await post()).json()).toMatchObject({ type: 'message', content: [{ type: 'text', text: 'Hello' }] })
})

it('keeps a silent stream alive', async () => {
  await signIn()
  upstream.mockResolvedValue(new Response(new ReadableStream({ async start(controller) {
    await new Promise((resolve) => setTimeout(resolve, 70))
    controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{}}\n\n'))
    controller.close()
  } })))
  const text = await (await post({ stream: true })).text()
  expect(text).toContain('event: ping')
  expect(text.match(/event: message_start/g)).toHaveLength(1)
})

it('turns away other programs, other host names and unknown paths', async () => {
  await signIn()
  const { port, origin } = new URL(proxy.baseUrl)
  expect((await fetch(`${origin}/wrong-secret/v1/messages`, { method: 'POST', body: '{}' })).status).toBe(404)
  expect((await fetch(`${proxy.baseUrl}/v1/files`)).status).toBe(404)
  const status = await new Promise((resolve) => httpRequest({ port, host: '127.0.0.1', path: '/sign-in', headers: { host: `evil.example:${port}` } }, (response) => { response.resume(); resolve(response.statusCode) }).end())
  expect(status).toBe(404)
  expect(upstream).not.toHaveBeenCalled()
})

it('never answers with a status that would make Claude Code blame the Claude login', async () => {
  const refused = await post()
  expect(refused.status).toBe(400)
  expect((await refused.json() as any).error.message).toContain(`Sign in with ChatGPT at ${proxy.signInUrl}`)
  await signIn()
  const cases: [number, string, number, RegExp][] = [
    [429, 'subscription_sharing_usage_limit_exceeded', 400, /plan limit.*chatgpt\.com\/settings\/usage/],
    [403, 'subscription_sharing_user_not_eligible', 400, /doesn't allow/],
    [400, 'context_length_exceeded', 400, /^prompt is too long/],
    [429, 'rate_limit_exceeded', 429, /OpenAI/],
    [503, 'subscription_sharing_usage_unavailable', 529, /busy/],
    [502, '', 529, /502/],
  ]
  for (const [status, code, expected, message] of cases) {
    upstream.mockResolvedValue(json(status, { error: { code, message: 'why' } }))
    const response = await post({ stream: true })
    expect([code, response.status]).toEqual([code, expected])
    expect((await response.json() as any).error.message).toMatch(message)
  }
  upstream.mockResolvedValue(json(503, { detail: 'Direct routing is off' }))
  expect((await (await post()).json() as any).error.message).toContain('Direct routing is off')
})

it('reports a failure mid-reply, and one before it as a proper error', async () => {
  await signIn()
  const failed = { type: 'response.failed', response: { error: { code: 'server_error', message: 'Oops' } } }
  upstream.mockResolvedValue(sse(failed))
  expect((await post({ stream: true })).status).toBe(529)
  upstream.mockResolvedValue(sse({ type: 'response.output_text.delta', item_id: 'm', delta: 'Hel' }, failed))
  expect(await (await post({ stream: true })).text()).toMatch(/event: error\ndata: .*Oops/)
  upstream.mockResolvedValue(sse({ type: 'response.output_text.delta', item_id: 'm', delta: 'Hel' }))
  expect(await (await post({ stream: true })).text()).toMatch(/event: error\ndata: .*ended the reply early/)
  // Retrying can't help these, so Claude Code must not be told to.
  upstream.mockResolvedValue(sse({ type: 'response.failed', response: { error: { code: 'invalid_prompt', message: 'Blocked' } } }))
  const refused = await post({ stream: true })
  expect([refused.status, (await refused.json() as any).error.message]).toEqual([400, 'OpenAI refused the request: Blocked (invalid_prompt)'])
})

it('renews an ageing token once for requests arriving together, across chats', async () => {
  await signIn(saved({ expires_at: Date.now() + 1000 }))
  upstream.mockImplementation(async (url) => {
    if (!url.endsWith('/oauth/token')) return hello()
    await new Promise((resolve) => setTimeout(resolve, 30))
    return json(200, { access_token: 'plan-token-2', refresh_token: 'refresh-2', expires_in: 3600 })
  })
  const other = new GptCredentialStore({ dir, fetch: upstream as typeof fetch })
  const [first, second, third] = await Promise.all([post(), post(), other.accessToken()])
  expect([first.status, second.status, third]).toEqual([200, 200, 'plan-token-2'])
  expect(upstream.mock.calls.filter(([url]) => url.endsWith('/oauth/token'))).toHaveLength(1)
  expect(await onDisk()).toMatchObject({ access_token: 'plan-token-2', refresh_token: 'refresh-2', scopes: [PLAN_SCOPE], subject: 'sub' })
  expect((await stat(join(dir, 'credentials.json'))).mode & 0o777).toBe(0o600)
})

it('renews when OpenAI refuses the token, and asks for a sign-in once renewing is refused too', async () => {
  await signIn()
  upstream.mockImplementation(async (url, init) => url.endsWith('/oauth/token') ? json(200, { access_token: 'plan-token-2', refresh_token: 'refresh-2' })
    : new Headers(init!.headers).get('authorization') === 'Bearer plan-token-2' ? hello() : json(401, {}))
  expect((await post()).status).toBe(200)
  upstream.mockImplementation(async (url) => url.endsWith('/oauth/token') ? json(400, { error: 'invalid_grant' }) : json(401, {}))
  expect((await (await post()).json() as any).error.message).toMatch(/sign-in has ended.*Sign in with ChatGPT/)
  expect(await onDisk()).not.toHaveProperty('refresh_token')
  expect(await onDisk()).toMatchObject({ client_id: 'oaiapp_1' })
})

it('keeps the sign-in when the network fails while renewing', async () => {
  await signIn(saved({ expires_at: 0 }))
  upstream.mockResolvedValue(json(503, {}))
  expect((await post()).status).toBe(529)
  expect(await onDisk()).toMatchObject({ refresh_token: 'refresh-1' })
})

it('signs in from the chat’s own link, checking what comes back', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const open = async () => new URL((await fetch(proxy.signInUrl, { redirect: 'manual' })).headers.get('location')!).searchParams
  let claims: Record<string, unknown> = {}
  upstream.mockImplementation(async (url, init) => {
    if (url.endsWith('jwks.json')) return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] })
    const signed = `${part({ alg: 'RS256', kid: 'k' })}.${part(claims)}`
    exchanged = init!.body as URLSearchParams
    return json(200, { access_token: 'plan-token', refresh_token: 'refresh-1', expires_in: 3600, scope: `openid ${PLAN_SCOPE}`, id_token: `${signed}.${sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url')}` })
  })
  let exchanged = new URLSearchParams()
  const callback = (params: Record<string, string>) => fetch(`${new URL(proxy.signInUrl).origin}/auth/callback?${new URLSearchParams(params)}`)

  const asked = await open()
  expect(asked.get('client_id')).toBe('dynamic_agent_client')
  expect(asked.get('scope')).toContain(PLAN_SCOPE)
  expect((await callback({ code: 'x', state: 'forged' })).status).toBe(400)
  expect(upstream).not.toHaveBeenCalled()

  const good = (nonce: string | null) => ({ iss: 'https://auth.openai.com', aud: 'oaiapp_1', sub: 'sub', nonce, exp: Date.now() / 1000 + 600 })
  claims = good('someone-elses-nonce')
  expect(await (await callback({ code: 'x', state: asked.get('state')!, client_id: 'oaiapp_1' })).text()).toContain('could not be verified')
  expect(await proxy.credentials.signedIn()).toBe(false)

  const again = await open()
  // A second tab doesn't spoil the first.
  await open()
  claims = good(again.get('nonce'))
  expect((await callback({ code: 'x', state: again.get('state')!, client_id: 'oaiapp_1' })).status).toBe(200)
  expect(createHash('sha256').update(exchanged.get('code_verifier')!).digest('base64url')).toBe(again.get('code_challenge'))
  expect(await proxy.credentials.signedIn()).toBe(true)
  expect((await open()).get('client_id')).toBe('oaiapp_1')
  expect((await onDisk()).ext_agent_host_id).toBe(asked.get('ext_agent_host_id'))
})

it('runs Claude Code on the chosen profile with no other Anthropic credential', async () => {
  const spec = await gptSessionSpec({ paneId: '%1', cwd: '/work', configDir: '/home/me/.claudew', model: 'opus', fast: true, permissionMode: 'default', env: { HOME: '/home/me', ANTHROPIC_API_KEY: 'key', ANTHROPIC_AUTH_TOKEN: 'token' } }, async () => proxy)
  expect(spec).toMatchObject({ claudeProvider: 'gpt', configDir: '/home/me/.claudew', model: 'gpt-6.3-astra', fast: false })
  expect(spec.env).toMatchObject({ ANTHROPIC_BASE_URL: proxy.baseUrl, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '272000' })
  expect(await spec.signInUrl!()).toBe(proxy.signInUrl)
  // A profile's own settings.json beats the environment, so the routing is repeated as settings, out of the process list.
  expect((await stat(spec.settingsFile!)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(spec.settingsFile!, 'utf8'))).toMatchObject({ fastMode: false, env: { ANTHROPIC_BASE_URL: proxy.baseUrl, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_USE_BEDROCK: '' } })
  await signIn()
  expect(await spec.signInUrl!()).toBeUndefined()
})
