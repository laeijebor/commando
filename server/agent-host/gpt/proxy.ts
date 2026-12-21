import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { GptCredentialStore, GptSignInRequired, type SignInAttempt } from './credentials.js'
import { gptModelFor } from './models.js'
import { estimateTokens, toResponsesRequest } from './request.js'
import { collectMessage, ResponseFailed, ResponseTranslator, type MessageEvent } from './stream.js'

const API = 'https://api.openai.com/v1'
const MAX_BODY_BYTES = 64 * 1024 * 1024
/** Long thinking can be silent; Claude Code gives up on a stream that says nothing at all. */
const PING_MS = 15_000
/** Sign-in pages opened and not finished yet: how long each stays good, and how many are kept. */
const ATTEMPT_MS = 30 * 60_000
const MAX_ATTEMPTS = 20
const USAGE_URL = 'https://chatgpt.com/settings/usage'

type Json = Record<string, unknown>

/** An answer Claude Code shows as the turn's error. */
class ProxyError extends Error {
  constructor(readonly status: number, readonly type: string, message: string) { super(message) }
}

/**
 * What Claude Code is told went wrong. Never 401 or 403: those make it blame, and offer to
 * renew, the Claude login. 429 is only for waits worth retrying; a spent plan isn't one.
 */
function upstreamError(status: number, code: string, message: string): ProxyError {
  const detail = `${message}${code ? ` (${code})` : ''}`.slice(0, 600)
  switch (code) {
    case 'context_length_exceeded': return new ProxyError(400, 'invalid_request_error', `prompt is too long: ${detail}`)
    case 'subscription_sharing_usage_limit_exceeded': return new ProxyError(400, 'invalid_request_error', `You've reached a ChatGPT plan limit for Commando. See ${USAGE_URL} for your plan's usage and Commando's own limit.`)
    case 'subscription_sharing_user_not_eligible': return new ProxyError(400, 'invalid_request_error', `OpenAI doesn't allow ChatGPT plan use here for this account or workspace. ${detail}`)
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
    case 'server_error':
    case 'slow_down':
    case 'server_is_overloaded': return new ProxyError(529, 'overloaded_error', `OpenAI is busy. ${detail}`)
    case 'rate_limit_exceeded': return new ProxyError(429, 'rate_limit_error', `OpenAI: ${detail}`)
  }
  if (status === 429) return new ProxyError(429, 'rate_limit_error', `OpenAI: ${detail}`)
  if (status >= 500) return new ProxyError(529, 'overloaded_error', `OpenAI answered ${status}. ${detail}`)
  return new ProxyError(400, 'invalid_request_error', `OpenAI refused the request: ${detail}`)
}

async function readJson(request: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new ProxyError(413, 'request_too_large', 'The request is too large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json
  } catch {
    throw new ProxyError(400, 'invalid_request_error', 'The request is not JSON')
  }
}

/** The events of a server-sent stream; each `data:` line is one. */
export async function* serverEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<Json> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop()!
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : ''
      if (data && data !== '[DONE]') yield JSON.parse(data) as Json
    }
  }
}

export interface GptProxyOptions {
  credentials?: GptCredentialStore
  fetch?: typeof fetch
  pingMs?: number
}

/**
 * Lets Claude Code talk to GPT models on the person's ChatGPT plan: a server on this
 * machine only, which speaks Anthropic's Messages API to Claude Code and the Responses API
 * to OpenAI. Claude Code sends its own Claude login along (that is what keeps the claude.ai
 * connectors loaded); it is never read, stored or passed on.
 */
export class GptProxy {
  readonly credentials: GptCredentialStore
  private readonly fetch: typeof fetch
  private readonly pingMs: number
  /** Keeps other programs on this machine from using the plan through this port. */
  private readonly secret = randomBytes(24).toString('base64url')
  private server: Server | undefined
  /** By state, so the sign-in link works from more than one tab. */
  private readonly attempts = new Map<string, { attempt: SignInAttempt; until: number }>()
  private readonly fallbackConversation = randomUUID()

  constructor(options: GptProxyOptions = {}) {
    this.credentials = options.credentials ?? new GptCredentialStore()
    this.fetch = options.fetch ?? fetch
    this.pingMs = options.pingMs ?? PING_MS
  }

  private get origin(): string {
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`
  }

  /** What ANTHROPIC_BASE_URL takes. */
  get baseUrl(): string { return `${this.origin}/${this.secret}` }
  /** The page that starts the ChatGPT sign-in. */
  get signInUrl(): string { return `${this.origin}/sign-in` }

  async start(): Promise<this> {
    if (this.server) return this
    const server = createServer((request, response) => void this.handle(request, response))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    // The chat's own process decides when it ends.
    server.unref()
    this.server = server
    return this
  }

  close(): void {
    this.server?.close()
    this.server?.closeAllConnections()
    this.server = undefined
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    try {
      // A web page that points its own name at this port is turned away.
      if (request.headers.host !== new URL(this.origin).host) throw new ProxyError(404, 'not_found_error', 'Not found')
      if (request.method === 'GET' && url.pathname === '/sign-in') return await this.startSignIn(response)
      if (request.method === 'GET' && url.pathname === '/auth/callback') return await this.finishSignIn(url.searchParams, response)
      const [, secret = '', ...path] = url.pathname.split('/')
      if (!this.matches(secret)) throw new ProxyError(404, 'not_found_error', 'Not found')
      const route = `${request.method} /${path.join('/')}`
      if (route === 'POST /v1/messages/count_tokens') return this.json(response, 200, { input_tokens: estimateTokens(await readJson(request)) })
      if (route === 'POST /v1/messages') return await this.messages(request, response)
      if (request.method === 'HEAD') return void response.writeHead(200).end()
      throw new ProxyError(404, 'not_found_error', 'Not found')
    } catch (error) {
      this.fail(response, error)
    }
  }

  private matches(secret: string): boolean {
    const given = Buffer.from(secret)
    const expected = Buffer.from(this.secret)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }

  private fail(response: ServerResponse, error: unknown): void {
    if (response.destroyed || response.writableEnded) return
    const known = error instanceof ProxyError ? error
      : error instanceof ResponseFailed ? (error.code ? upstreamError(400, error.code, error.message) : new ProxyError(529, 'overloaded_error', error.message))
      : error instanceof GptSignInRequired ? new ProxyError(400, 'invalid_request_error', `${error.message}. Sign in with ChatGPT at ${this.signInUrl}, then send your message again.`)
      : new ProxyError(529, 'overloaded_error', `Couldn't reach OpenAI: ${error instanceof Error ? error.message : String(error)}`)
    const body = { type: 'error', error: { type: known.type, message: known.message } }
    if (response.headersSent) response.end(`event: error\ndata: ${JSON.stringify(body)}\n\n`)
    else this.json(response, known.status, body)
  }

  private async messages(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request)
    const session = request.headers['x-claude-code-session-id']
    const abort = new AbortController()
    response.on('close', () => abort.abort())
    const upstream = await this.request(toResponsesRequest(body, typeof session === 'string' ? session : this.fallbackConversation), abort.signal)
    const translator = new ResponseTranslator(`msg_${randomUUID().replaceAll('-', '')}`, typeof body.model === 'string' ? body.model : gptModelFor(body.model), estimateTokens(body))
    const collected: MessageEvent[] = []
    const streaming = body.stream === true
    const write = (events: MessageEvent[]) => {
      if (!streaming) return void collected.push(...events)
      if (!events.length) return
      if (!response.headersSent) response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      response.write(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    }
    // Until something is sent, a failure can still be a proper HTTP error that Claude Code may retry.
    const ping = setInterval(() => write([...translator.start(), { type: 'ping' }]), this.pingMs)
    try {
      for await (const event of serverEvents(upstream.body!)) {
        write(translator.push(event))
        if (translator.done) break
      }
    } finally {
      clearInterval(ping)
    }
    if (!translator.done) throw new ResponseFailed('', 'OpenAI ended the reply early')
    if (streaming) response.end()
    else this.json(response, 200, collectMessage(collected))
  }

  private async request(body: Json, signal: AbortSignal): Promise<Response> {
    const send = (token: string) => this.fetch(`${API}/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    })
    const token = await this.credentials.accessToken()
    let response = await send(token)
    if (response.status === 401) {
      await response.body?.cancel()
      response = await send(await this.credentials.accessToken(token))
      if (response.status === 401) throw new GptSignInRequired('OpenAI no longer accepts your ChatGPT sign-in')
    }
    if (response.ok && response.body) return response
    const answer = await response.json().catch(() => undefined) as { error?: { code?: unknown; message?: unknown }; detail?: unknown } | undefined
    const { code, message } = answer?.error ?? {}
    throw upstreamError(response.status, typeof code === 'string' ? code : '', typeof message === 'string' ? message : typeof answer?.detail === 'string' ? answer.detail : `status ${response.status}`)
  }

  private page(response: ServerResponse, status: number, text: string, retry = false): void {
    const safe = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    response.end(`<!doctype html><meta name="color-scheme" content="light dark"><title>Commando</title><body style="font:16px system-ui;max-width:34rem;margin:20vh auto;padding:0 1rem"><p>${safe}</p>${retry ? '<p><a href="/sign-in">Try again</a></p>' : ''}`)
  }

  private async startSignIn(response: ServerResponse): Promise<void> {
    const { url, attempt } = await this.credentials.startSignIn(`${this.origin}/auth/callback`)
    for (const [state, { until }] of this.attempts) if (until < Date.now() || this.attempts.size >= MAX_ATTEMPTS) this.attempts.delete(state)
    this.attempts.set(attempt.state, { attempt, until: Date.now() + ATTEMPT_MS })
    response.writeHead(302, { location: url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()
  }

  private async finishSignIn(callback: URLSearchParams, response: ServerResponse): Promise<void> {
    const state = callback.get('state') ?? ''
    const { attempt, until = 0 } = this.attempts.get(state) ?? {}
    this.attempts.delete(state)
    if (!attempt || until < Date.now()) return this.page(response, 400, 'This sign-in link is out of date.', true)
    try {
      await this.credentials.finishSignIn(attempt, callback)
      this.page(response, 200, 'Signed in with ChatGPT. You can close this tab and go back to your chat.')
    } catch (error) {
      this.page(response, 400, `${error instanceof Error ? error.message : String(error)}.`, true)
    }
  }
}

let shared: Promise<GptProxy> | undefined

/** This chat process's proxy; its asides share it. */
export function gptProxy(): Promise<GptProxy> {
  shared ??= new GptProxy().start().catch((error: unknown) => { shared = undefined; throw error })
  return shared
}
