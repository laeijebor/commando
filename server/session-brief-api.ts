import { askBriefHash, parseAskBrief } from '../shared/ask-briefs.js'
import type { AskBrief } from '../shared/ask-briefs.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'

import type { AgentStatusKind, SessionAsk, SessionBrief, SessionBriefUpdateKind } from '../shared/protocol.js'
import type { SessionBriefPatch, SessionBriefStore } from './session-briefs.js'
import { SessionReferenceLimitError, cleanConversationTitle, referenceFieldsValid, referenceKindIsValid, referenceValueIsUrl, referenceValueLimit } from './session-briefs.js'
import { PaneScreenshotError, type PaneScreenshotRegistry } from './pane-screenshots.js'
import { ASK_KEY, dismissedAskNote, parseSessionAsk } from '../shared/session-asks.js'

const API_PATH = '/api/session-brief'
/** The pane's open and dismissed asks; reading it tells the agent about new dismissals. */
const ASKS_PATH = '/api/session-brief/asks'
const MAX_REQUEST_BYTES = 64 * 1024
const PANE_ID = /^%\d+$/
const UPDATE_KINDS = new Set<SessionBriefUpdateKind>(['changed', 'decision', 'check', 'blocker', 'note', 'screenshots'])
const STATUS_KINDS = new Set<AgentStatusKind>(['working', 'needs_input', 'done', 'failed', 'stale', 'unknown'])

type SessionBriefApiDependencies = {
  token: string
  store: SessionBriefStore
  paneTarget: (paneId: string) => { sessionId: string; sessionName: string } | null
  onChange: (brief: SessionBrief) => void
  /** The pane's agent ran `--state complete`: it considers all requested work finished. */
  onComplete?: (paneId: string) => void
  screenshots?: PaneScreenshotRegistry
  decorate?: (brief: SessionBrief) => Promise<SessionBrief>
  attachBrief?: (paneId: string, ask: SessionAsk, brief: AskBrief) => Promise<void>
  now?: () => number
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(body)
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function bearerToken(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization
  if (!authorization) return null
  return /^Bearer\s+([^\s]+)$/i.exec(authorization)?.[1] ?? null
}

function targetPaneId(request: IncomingMessage): string {
  const value = request.headers['x-commando-pane']
  if (typeof value !== 'string' || !PANE_ID.test(value)) {
    throw new HttpError(400, 'X-Commando-Pane must be a tmux pane id')
  }
  return value
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json')
  const declaredLength = Number(request.headers['content-length'] ?? 0)
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    throw new HttpError(413, 'Request body is too large')
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_REQUEST_BYTES) throw new HttpError(413, 'Request body is too large')
    chunks.push(buffer)
  }
  if (bytes === 0) throw new HttpError(400, 'Request body is required')
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    if (!isRecord(value)) throw new HttpError(400, 'Request body must be a JSON object')
    return value
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'Request body is not valid JSON')
  }
}

function optionalText(
  body: Record<string, unknown>,
  property: string,
  maximum: number,
  nullable: boolean,
): string | null | undefined {
  const value = body[property]
  if (value === undefined) return undefined
  if (nullable && (value === null || value === '')) return null
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > maximum ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  ) throw new HttpError(400, `${property} is invalid`)
  return value.trim()
}

export type ParsedSessionBriefPatch = Omit<SessionBriefPatch, 'publishedScreenshots'> & {
  attachedBrief?: AskBrief
  screenshots?: { dir: string }
  /** `state: "complete"` is the agent declaring the work finished, not a brief state. */
  complete?: true
}

export function parseSessionBriefPatch(body: Record<string, unknown>): ParsedSessionBriefPatch {
  const title = body.title === undefined ? undefined : cleanConversationTitle(body.title)
  if (title === null) throw new HttpError(400, 'title is invalid')
  const headline = optionalText(body, 'headline', 180, false)
  const recapMarkdown = optionalText(body, 'recapMarkdown', 2_000, true)
  const next = optionalText(body, 'next', 240, true)
  const complete = body.state === 'complete'
  const state = complete ? undefined : body.state
  if (state !== undefined && (typeof state !== 'string' || !STATUS_KINDS.has(state as AgentStatusKind))) {
    throw new HttpError(400, 'state is invalid')
  }
  let update: SessionBriefPatch['update']
  if (body.update !== undefined) {
    if (!isRecord(body.update)) throw new HttpError(400, 'update must be a JSON object')
    const kind = body.update.kind
    const text = optionalText(body.update, 'text', 240, false)
    const detail = optionalText(body.update, 'detail', 360, false)
    if (typeof kind !== 'string' || !UPDATE_KINDS.has(kind as SessionBriefUpdateKind) || !text) {
      throw new HttpError(400, 'update is invalid')
    }
    update = {
      kind: kind as SessionBriefUpdateKind,
      text,
      ...(detail ? { detail } : {}),
    }
  }
  let screenshots: ParsedSessionBriefPatch['screenshots']
  let reference: SessionBriefPatch['reference']
  if (body.reference !== undefined) {
    if (!isRecord(body.reference)) throw new HttpError(400, 'reference must be a JSON object')
    const { action, kind } = body.reference
    const value = optionalText(body.reference, 'value', referenceValueLimit(kind), false)
    const label = optionalText(body.reference, 'label', 120, false)
    const url = optionalText(body.reference, 'url', 2_048, false)
    if ((action !== 'upsert' && action !== 'remove') || !referenceKindIsValid(kind) || !value ||
      !referenceFieldsValid(kind, value, label, url) ||
      (action === 'remove' && (label !== undefined || url !== undefined))) throw new HttpError(400, 'reference is invalid')
    reference = { action, kind, value: referenceValueIsUrl(kind) ? new URL(value).href : value,
      ...(label ? { label } : {}), ...(url ? { url: new URL(url).href } : {}) }
  }
  let ask: SessionBriefPatch['ask']
  if (body.ask !== undefined) {
    // The store stamps when it was asked.
    const parsed = parseSessionAsk(body.ask, 0)
    if (!parsed) throw new HttpError(400, 'ask is invalid')
    const { askedAt: _askedAt, ...raised } = parsed
    ask = raised
  }
  let attachedBrief: AskBrief | undefined
  if (isRecord(body.ask) && body.ask.brief !== undefined) {
    if (!ask || !isRecord(body.ask.brief)) throw new HttpError(400, 'ask.brief is invalid')
    attachedBrief = parseAskBrief({ ...body.ask.brief, author: { kind: 'agent' }, questionHash: askBriefHash(ask), createdAt: 0 })
    if (!attachedBrief || attachedBrief.options.length !== ask.options.length || attachedBrief.options.some((option, index) => option.option !== ask!.options[index])) throw new HttpError(400, 'ask.brief is invalid or options do not match the ask')
  }
  const resolveAsk = body.resolveAsk
  if (resolveAsk !== undefined && (typeof resolveAsk !== 'string' || !ASK_KEY.test(resolveAsk))) {
    throw new HttpError(400, 'resolveAsk is invalid')
  }
  if (body.screenshots !== undefined) {
    if (!isRecord(body.screenshots)) throw new HttpError(400, 'screenshots must be a JSON object')
    const dir = body.screenshots.dir
    if (
      typeof dir !== 'string' || !isAbsolute(dir) || Buffer.byteLength(dir, 'utf8') > 4_096 ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(dir)
    ) throw new HttpError(400, 'screenshots.dir must be an absolute path without control characters')
    try {
      const real = realpathSync(dir)
      if (!statSync(real).isDirectory()) throw new Error('not a directory')
      screenshots = { dir: real }
    } catch {
      throw new HttpError(400, 'screenshots.dir must exist and be a directory')
    }
  }
  if (title === undefined && headline === undefined && recapMarkdown === undefined && next === undefined && state === undefined && !complete && !update && !screenshots && !reference && !ask && resolveAsk === undefined) {
    throw new HttpError(400, 'At least one session brief field is required')
  }
  return {
    ...(title ? { title } : {}),
    ...(headline ? { headline } : {}),
    ...(recapMarkdown !== undefined ? { recapMarkdown } : {}),
    ...(next !== undefined ? { next } : {}),
    ...(state ? { state: state as AgentStatusKind } : {}),
    ...(update ? { update } : {}),
    ...(screenshots ? { screenshots } : {}),
    ...(reference ? { reference } : {}),
    ...(ask ? { ask } : {}),
    ...(attachedBrief ? { attachedBrief } : {}),
    ...(resolveAsk !== undefined ? { resolveAsk } : {}),
    ...(complete ? { complete } : {}),
  }
}

export class SessionBriefApi {
  private readonly tokenDigest: Buffer

  constructor(private readonly dependencies: SessionBriefApiDependencies) {
    if (dependencies.token.length < 32) throw new Error('Agent hook token must contain at least 32 characters')
    this.tokenDigest = digest(dependencies.token)
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== API_PATH && url.pathname !== ASKS_PATH) return false
    try {
      const candidate = bearerToken(request)
      if (
        candidate === null ||
        candidate.length > 1_024 ||
        !timingSafeEqual(digest(candidate), this.tokenDigest)
      ) {
        response.setHeader('WWW-Authenticate', 'Bearer realm="commando-agent-hooks"')
        throw new HttpError(401, 'Unauthorized')
      }
      if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const paneId = targetPaneId(request)
      const target = this.dependencies.paneTarget(paneId)
      if (!target) throw new HttpError(404, 'Tmux pane does not exist')
      const now = this.dependencies.now?.() ?? Date.now()
      if (url.pathname === ASKS_PATH) {
        const notices = (await this.dependencies.store.reportDismissedAsks(paneId, now)).map(dismissedAskNote)
        const brief = this.dependencies.store.get(paneId)
        writeJson(response, 200, {
          ok: true,
          asks: (brief?.asks ?? []).map(({ key, question }) => ({ key, question })),
          dismissed: (brief?.dismissedAsks ?? []).map(({ key, question, dismissedAt }) => ({ key, question, dismissedAt })),
          notices,
        })
        return true
      }
      const parsed = parseSessionBriefPatch(await readJson(request))
      const { screenshots: _screenshots, attachedBrief, complete, ...patch } = parsed
      if (complete && !parsed.screenshots && Object.keys(patch).length === 0) {
        this.dependencies.onComplete?.(paneId)
        writeJson(response, 200, { ok: true, brief: null })
        return true
      }
      if (attachedBrief && !this.dependencies.attachBrief) throw new HttpError(503, 'Ask briefs are unavailable')
      const publishedScreenshots = parsed.screenshots
        ? await this.dependencies.screenshots?.register(paneId, parsed.screenshots.dir)
        : undefined
      if (parsed.screenshots && !publishedScreenshots) throw new Error('Screenshot registry is unavailable')
      const brief = await this.dependencies.store.applyAgentPatch(
        target.sessionId,
        target.sessionName,
        paneId,
        { ...patch, ...(publishedScreenshots ? { publishedScreenshots } : {}) },
        now,
      )
      if (attachedBrief) {
        const ask = brief.asks?.find((ask) => ask.key === patch.ask?.key)
        if (ask) await this.dependencies.attachBrief?.(paneId, ask, attachedBrief)
      }
      this.dependencies.onChange(brief)
      if (complete) this.dependencies.onComplete?.(paneId)
      // The agent runs this command often, so it is where a provider without a prompt hook hears of dismissals.
      const notices = (await this.dependencies.store.reportDismissedAsks(paneId, now)).map(dismissedAskNote)
      if (patch.ask && !brief.asks?.some((ask) => ask.key === patch.ask!.key)) {
        notices.push(`Not pinned: the user already dismissed "${patch.ask.question}" (key ${patch.ask.key}). Reword the question to ask again.`)
      }
      writeJson(response, 200, { ok: true, brief: await this.dependencies.decorate?.(brief) ?? brief, ...(notices.length ? { notices } : {}) })
      return true
    } catch (error) {
      if (error instanceof HttpError || error instanceof PaneScreenshotError || error instanceof SessionReferenceLimitError) {
        const status = error instanceof SessionReferenceLimitError ? 400 : error.status
        if (status === 405) response.setHeader('Allow', 'POST')
        writeJson(response, status, { error: error.message })
      } else {
        writeJson(response, 500, { error: 'Unable to record session brief' })
      }
      return true
    }
  }
}
