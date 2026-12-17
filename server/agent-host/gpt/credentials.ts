import { createHash, createPublicKey, randomBytes, randomUUID, verify, type JsonWebKey } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * OpenAI's "Sign in with ChatGPT" for open-source and locally hosted apps, which lets
 * requests use the person's ChatGPT plan instead of an API key.
 * https://developers.openai.com/siwc/token-sharing-open-source
 */
const ISSUER = 'https://auth.openai.com'
const RESOURCE = 'https://api.openai.com/v1'
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`
/** The client id that asks OpenAI to register this installation and issue its own id. */
const REGISTER_CLIENT = 'dynamic_agent_client'
/** Renewed this long before it expires, so a request never starts on a token about to lapse. */
const RENEW_BEFORE_MS = 120_000
/** Longer than a renewal can take, so an older lock was left by a chat that died. */
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 120_000
/** Refresh answers that mean the saved sign-in is finished, not that the network hiccuped. */
const SIGN_IN_ENDED = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])

export interface GptCredentials {
  /** Names this machine to OpenAI; a random id, kept for good. */
  ext_agent_host_id?: string
  client_id?: string
  subject?: string
  email?: string
  issuer?: string
  access_token?: string
  refresh_token?: string
  id_token?: string
  scopes?: string[]
  expires_at?: number
}

interface TokenResponse { access_token: string; refresh_token?: string; id_token?: string; scope?: string; expires_in?: number }

/** There is no usable sign-in: the person has to sign in with ChatGPT (again). */
export class GptSignInRequired extends Error {}

export interface GptCredentialsOptions {
  dir?: string
  fetch?: typeof fetch
  now?: () => number
}

export interface SignInAttempt { state: string; nonce: string; verifier: string; redirectUri: string; clientId?: string }

const base64url = (bytes: Buffer) => bytes.toString('base64url')

export function gptCredentialsDir(home = homedir()): string {
  return join(home, '.commando', 'chatgpt-plan')
}

/** The error's code and description only: a token response's body must never reach a log or a chat. */
function oauthError(body: unknown): string {
  const { error, error_description: description } = (body ?? {}) as { error?: unknown; error_description?: unknown }
  const code = typeof error === 'string' ? error : (error as { code?: unknown } | undefined)?.code
  return [code, description].filter((part): part is string => typeof part === 'string').join(': ').slice(0, 300)
}

export class GptCredentialStore {
  readonly dir: string
  private readonly file: string
  private readonly fetch: typeof fetch
  private readonly now: () => number
  private renewing: Promise<string> | undefined

  constructor(options: GptCredentialsOptions = {}) {
    this.dir = options.dir ?? gptCredentialsDir()
    this.file = join(this.dir, 'credentials.json')
    this.fetch = options.fetch ?? fetch
    this.now = options.now ?? Date.now
  }

  async load(): Promise<GptCredentials> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    try {
      return JSON.parse(text) as GptCredentials
    } catch {
      // Never quote the file: it holds tokens.
      throw new Error(`Could not read the ChatGPT sign-in at ${this.file}`)
    }
  }

  private async save(record: GptCredentials): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await chmod(this.dir, 0o700)
    const temp = `${this.file}.${process.pid}.${randomUUID()}`
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, this.file)
  }

  async signedIn(): Promise<boolean> {
    const record = await this.load()
    return Boolean(record.refresh_token && record.scopes?.includes(PLAN_SCOPE))
  }

  /** A token good for at least two minutes; renews it when needed, or when OpenAI just refused `rejected`. */
  async accessToken(rejected?: string): Promise<string> {
    const record = await this.load()
    const token = this.usable(record, rejected)
    if (token) return token
    this.renewing ??= this.locked(() => this.renew(rejected)).finally(() => { this.renewing = undefined })
    return this.renewing
  }

  private usable(record: GptCredentials, rejected?: string): string | undefined {
    if (!record.access_token || !record.refresh_token) throw new GptSignInRequired('Not signed in with ChatGPT')
    if (!record.scopes?.includes(PLAN_SCOPE)) throw new GptSignInRequired('Signed in, but without permission to use your ChatGPT plan')
    return record.access_token !== rejected && (record.expires_at ?? 0) > this.now() + RENEW_BEFORE_MS ? record.access_token : undefined
  }

  private async renew(rejected?: string): Promise<string> {
    // Another chat may have renewed it while this one waited: each refresh token works once.
    const record = await this.load()
    const token = this.usable(record, rejected)
    if (token) return token
    let tokens: TokenResponse
    try {
      tokens = await this.token({ grant_type: 'refresh_token', client_id: record.client_id!, refresh_token: record.refresh_token!, resource: RESOURCE })
    } catch (error) {
      if (!(error instanceof GptSignInRequired)) throw error
      // Refused because something else already used it: what that saved is the sign-in now.
      const current = await this.load()
      if (current.refresh_token && current.refresh_token !== record.refresh_token) return this.renew(rejected)
      await this.save({ ...current, access_token: undefined, refresh_token: undefined, expires_at: undefined })
      throw error
    }
    const next = this.withTokens(record, tokens)
    await this.save(next)
    return next.access_token!
  }

  /** One change at a time across every chat on this machine (each runs in its own process). */
  private async locked<T>(run: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const lock = join(this.dir, 'renew.lock')
    const owner = randomUUID()
    const deadline = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        await writeFile(lock, owner, { flag: 'wx', mode: 0o600 })
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const age = await stat(lock).then((entry) => Date.now() - entry.mtimeMs, () => 0)
        if (age > LOCK_STALE_MS) await rm(lock, { force: true })
        else if (Date.now() > deadline) throw new Error('Another chat is still renewing the ChatGPT sign-in')
        else await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    try {
      return await run()
    } finally {
      // Only its own: after a long sleep another chat may hold the lock by now.
      if (await readFile(lock, 'utf8').catch(() => '') === owner) await rm(lock, { force: true })
    }
  }

  private async token(params: Record<string, string>): Promise<TokenResponse> {
    const response = await this.fetch(`${ISSUER}/api/accounts/oauth/token`, { method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(30_000) })
    const body: unknown = await response.json().catch(() => undefined)
    if (response.ok && typeof (body as TokenResponse | undefined)?.access_token === 'string') return body as TokenResponse
    const reason = oauthError(body)
    if (params.grant_type === 'refresh_token' && SIGN_IN_ENDED.has(reason.split(':')[0]!)) throw new GptSignInRequired('Your ChatGPT sign-in has ended')
    throw new Error(`OpenAI's sign-in service answered ${response.status}${reason ? ` (${reason})` : ''}`)
  }

  private withTokens(record: GptCredentials, tokens: TokenResponse): GptCredentials {
    return {
      ...record,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? record.refresh_token,
      id_token: tokens.id_token ?? record.id_token,
      scopes: tokens.scope ? tokens.scope.split(' ') : record.scopes,
      expires_at: this.now() + (tokens.expires_in ?? 3600) * 1000,
    }
  }

  /** The OpenAI page to open, and what the callback must match. */
  async startSignIn(redirectUri: string): Promise<{ url: string; attempt: SignInAttempt }> {
    let record = await this.load()
    if (!record.ext_agent_host_id) {
      record = await this.locked(async () => {
        const current = await this.load()
        const named = { ...current, ext_agent_host_id: current.ext_agent_host_id ?? `urn:uuid:${randomUUID()}` }
        await this.save(named)
        return named
      })
    }
    const attempt: SignInAttempt = {
      state: base64url(randomBytes(32)), nonce: base64url(randomBytes(32)), verifier: base64url(randomBytes(48)), redirectUri,
      ...(record.client_id ? { clientId: record.client_id } : {}),
    }
    const params = new URLSearchParams({
      client_id: record.client_id ?? REGISTER_CLIENT,
      ...(record.client_id ? {} : { agent_name_hint: 'Commando' }),
      ...(record.client_id && record.id_token ? { id_token_hint: record.id_token } : {}),
      ext_agent_host_id: record.ext_agent_host_id!,
      response_type: 'code', redirect_uri: redirectUri, scope: SCOPES, resource: RESOURCE,
      state: attempt.state, nonce: attempt.nonce,
      code_challenge_method: 'S256', code_challenge: base64url(createHash('sha256').update(attempt.verifier).digest()),
    })
    return { url: `${ISSUER}/api/accounts/authorize?${params}`, attempt }
  }

  async finishSignIn(attempt: SignInAttempt, callback: URLSearchParams): Promise<void> {
    if (callback.get('state') !== attempt.state) throw new Error('This sign-in link is out of date')
    const refused = callback.get('error')
    if (refused) throw new Error(refused === 'access_denied' ? 'ChatGPT access was declined' : `OpenAI answered: ${refused.slice(0, 100)}`)
    const clientId = callback.get('client_id') ?? attempt.clientId
    if (!clientId || clientId === REGISTER_CLIENT) throw new Error('OpenAI did not finish registering Commando')
    if (attempt.clientId && clientId !== attempt.clientId) throw new Error('OpenAI answered for a different registration')
    const tokens = await this.token({
      grant_type: 'authorization_code', client_id: clientId, code: callback.get('code') ?? '', code_verifier: attempt.verifier,
      redirect_uri: attempt.redirectUri, resource: RESOURCE,
    })
    const claims = await this.verifiedClaims(tokens.id_token ?? '', clientId, attempt.nonce)
    await this.locked(async () => {
      const record = await this.load()
      if (record.subject && record.subject !== claims.sub) throw new Error('That is a different ChatGPT account from the one Commando uses')
      await this.save(this.withTokens({ ...record, issuer: ISSUER, client_id: clientId, subject: claims.sub, ...(claims.email ? { email: claims.email } : {}) }, tokens))
    })
  }

  private async verifiedClaims(idToken: string, clientId: string, nonce: string): Promise<{ sub: string; email?: string }> {
    const [head, payload, signature] = idToken.split('.')
    if (!head || !payload || !signature) throw new Error('OpenAI sent no identity with the sign-in')
    const header = JSON.parse(Buffer.from(head, 'base64url').toString()) as { alg?: string; kid?: string }
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss?: string; aud?: string | string[]; exp?: number; nonce?: string; sub?: string; email?: string }
    const jwks = await (await this.fetch(`${ISSUER}/.well-known/jwks.json`, { signal: AbortSignal.timeout(30_000) })).json() as { keys: (JsonWebKey & { kid?: string })[] }
    const jwk = jwks.keys.find((key) => key.kid === header.kid)
    const valid = header.alg === 'RS256' && jwk
      && verify('RSA-SHA256', Buffer.from(`${head}.${payload}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'))
      && claims.iss === ISSUER && [claims.aud].flat().includes(clientId) && (claims.exp ?? 0) * 1000 > this.now() && claims.nonce === nonce && claims.sub
    if (!valid) throw new Error('OpenAI’s sign-in answer could not be verified')
    return { sub: claims.sub!, ...(claims.email ? { email: claims.email } : {}) }
  }
}
