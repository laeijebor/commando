import { cursorAssociationIsCurrent, type CursorHookAssociation } from './cursor-hook-ownership.js'
import { isCursorInvocation, normalizeCursorHook } from './cursor-hooks.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AgentStatusChange, AgentStatusRegistry } from './agent-status-registry.js'
import type { AgentInteractionBroker } from './agent-interaction-broker.js'
import { isPanePrRef, type PanePrRef } from './pane-pr-records.js'
import { parsePrImpactReports, type PrImpactReport } from './pane-pr-impacts.js'

const API_ROOT = '/api/agent-status/hooks'
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_RESOLVED_OPENCODE_INTERACTIONS = 500
const PANE_ID = /^%\d+$/
const MAX_CREATED_PULL_REQUESTS = 10

type AgentStatusApiDependencies = {
  token: string
  registry: AgentStatusRegistry
  paneExists: (paneId: string) => boolean
  paneCommand: (paneId: string) => string | undefined
  onUserPromptLinks?: (paneId: string, links: string[]) => void
  onChange: (change: AgentStatusChange) => void
  /** PRs the agent's own tool output shows it just created. */
  onPullRequestsCreated?: (paneId: string, refs: PanePrRef[]) => void
  /** PRs the agent pushed to, reviewed or commented on, as the hook read them from its commands. */
  onPullRequestsImpacted?: (paneId: string, reports: PrImpactReport[]) => void
  interactions?: AgentInteractionBroker
  /** Hook events from a chat's aside sessions are not the pane's main agent. */
  chatAsideSession?: (paneId: string, sessionId: string) => boolean
  /** A chat pane's host answers permission prompts itself (SDK canUseTool), so hooks never hold them. */
  chatOwnsPane?: (paneId: string) => boolean
  /** Provider currently running inside a Commando-owned chat pane, if any. */
  chatProvider?: (paneId: string) => string | undefined
  now?: () => number
  verifyCursorAssociation?: (paneId: string, body: Record<string, unknown>) => Promise<CursorHookAssociation | null>
  cursorForeground?: (paneId: string) => Promise<boolean>
  cursorAssociationCurrent?: (paneId: string, association: CursorHookAssociation) => Promise<boolean>
}

type OpenCodeInteractionLifecycle = {
  key: string
  requestId: string
  state: 'asked' | 'resolved'
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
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

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json')
  }
  const declaredLength = Number(request.headers['content-length'] ?? 0)
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    throw new HttpError(413, 'Request body is too large')
  }

  const chunks: Buffer[] = []
  let byteLength = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    byteLength += buffer.length
    if (byteLength > MAX_REQUEST_BYTES) throw new HttpError(413, 'Request body is too large')
    chunks.push(buffer)
  }
  if (byteLength === 0) throw new HttpError(400, 'Request body is required')

  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'Request body must be a JSON object')
  }
  return value as Record<string, unknown>
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function bearerToken(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization
  if (!authorization) return null
  return /^Bearer\s+([^\s]+)$/i.exec(authorization)?.[1] ?? null
}

function paneId(request: IncomingMessage): string {
  const value = request.headers['x-commando-pane']
  if (typeof value !== 'string' || !PANE_ID.test(value)) {
    throw new HttpError(400, 'X-Commando-Pane must be a tmux pane id')
  }
  return value
}

function requiredString(body: Record<string, unknown>, property: string): void {
  const value = body[property]
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new HttpError(400, `${property} must be a non-empty string`)
  }
}

function openCodeInteractionLifecycle(
  paneId: string,
  event: Record<string, unknown>,
): OpenCodeInteractionLifecycle | null {
  const type = event.type
  const properties = event.properties
  if (typeof type !== 'string' || !isRecord(properties)) return null
  const kind = type.startsWith('permission.')
    ? 'permission'
    : type.startsWith('question.')
      ? 'question'
      : null
  const state = type === 'permission.asked' || type === 'question.asked'
    ? 'asked'
    : type === 'permission.replied' || type === 'question.replied' || type === 'question.rejected'
      ? 'resolved'
      : null
  if (!kind || !state) return null
  const sessionId = properties.sessionID
  const requestId = properties[state === 'asked' ? 'id' : 'requestID']
  if (
    typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256 ||
    typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 256
  ) return null
  return {
    key: JSON.stringify([paneId, sessionId, kind, requestId]),
    requestId,
    state,
  }
}

export function isAgentStatusHookPath(pathname: string): boolean {
  return pathname === API_ROOT || pathname.startsWith(`${API_ROOT}/`)
}

export class AgentStatusHookApi {
  private readonly tokenDigest: Buffer
  private readonly resolvedOpenCodeInteractions = new Set<string>()

  constructor(private readonly dependencies: AgentStatusApiDependencies) {
    if (dependencies.token.length < 32) throw new Error('Agent hook token must contain at least 32 characters')
    this.tokenDigest = digest(dependencies.token)
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (!isAgentStatusHookPath(url.pathname)) return false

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

      const provider = url.pathname.slice(`${API_ROOT}/`.length)
      if (provider !== 'claude' && provider !== 'codex' && provider !== 'opencode' && provider !== 'cursor' && provider !== 'muse') {
        throw new HttpError(404, 'Not found')
      }
      const targetPaneId = paneId(request)
      if (!this.dependencies.paneExists(targetPaneId)) {
        throw new HttpError(404, 'Tmux pane does not exist')
      }
      const processCommand = this.dependencies.paneCommand(targetPaneId) ?? null

      const body = await readJson(request)
      const hookSessionId = body.session_id ?? body.conversation_id ?? body['thread-id']
      if (typeof hookSessionId === 'string' && this.dependencies.chatOwnsPane?.(targetPaneId)
        && this.dependencies.chatAsideSession?.(targetPaneId, hookSessionId)) {
        writeJson(response, 200, { ok: true, changed: false })
        return true
      }
      const updatedAt = this.dependencies.now?.() ?? Date.now()
      if (provider === 'cursor' && this.dependencies.chatOwnsPane?.(targetPaneId)) {
        const accepted = body.chatHost === true
          && this.dependencies.chatProvider?.(targetPaneId) === 'cursor'
          && normalizeCursorHook(body) !== null
        if (accepted) this.recordPullRequests(targetPaneId, body)
        writeJson(response, 200, { ok: true, changed: false, ...(accepted ? { accepted: true } : {}) })
        return true
      }
      let change: AgentStatusChange
      let cursorAssociation: CursorHookAssociation | null = null
      let openCodeInteraction: OpenCodeInteractionLifecycle | null = null
      let resolvedBeforeAsk = false
      const nativeAssociation = this.dependencies.registry.cursorAssociation(targetPaneId)
      const nativeOwnsProcess = provider === 'claude' && nativeAssociation && await (this.dependencies.cursorAssociationCurrent ?? cursorAssociationIsCurrent)(targetPaneId, nativeAssociation)
      if (provider === 'claude' && (
        isCursorInvocation(body) ||
        nativeOwnsProcess || await this.dependencies.cursorForeground?.(targetPaneId)
      )) {
        // Old imported Claude bridges must not open a held interaction or replace
        // native Cursor status, regardless of callback ordering.
        writeJson(response, 200, { ok: true, changed: false })
        return true
      }
      if (provider === 'cursor') {
        requiredString(body, 'hook_event_name')
        requiredString(body, 'conversation_id')
        if (!normalizeCursorHook(body)) throw new HttpError(400, 'Invalid Cursor hook envelope')
        const association = await this.dependencies.verifyCursorAssociation?.(targetPaneId, body)
        cursorAssociation = association ?? null
        if (!association) throw new HttpError(403, 'Cursor foreground association could not be verified')
        change = this.dependencies.registry.applyCursorHook(targetPaneId, body, updatedAt, processCommand, association)
        this.recordPullRequests(targetPaneId, body)
      } else if (provider === 'claude' || provider === 'muse') {
        requiredString(body, 'hook_event_name')
        requiredString(body, 'session_id')
        // The chat host shows and answers its own prompts, so a hook request
        // must not linger as a pending interaction nobody can resolve. The Muse
        // bridge never holds a prompt open.
        if (provider === 'muse' || this.dependencies.chatOwnsPane?.(targetPaneId)) delete body.request
        change = this.dependencies.registry.applyClaudeHook(
          targetPaneId,
          body,
          updatedAt,
          processCommand,
          provider,
        )
        this.recordPullRequests(targetPaneId, body)
      } else if (provider === 'codex') {
        const event = body.event
        if (!isRecord(event)) throw new HttpError(400, 'event must be a JSON object')
        requiredString(event, 'type')
        change = this.dependencies.registry.applyCodexEvent(
          targetPaneId,
          event,
          updatedAt,
          processCommand,
        )
      } else {
        const event = body.event
        if (typeof event !== 'object' || event === null || Array.isArray(event)) {
          throw new HttpError(400, 'event must be a JSON object')
        }
        const eventRecord = event as Record<string, unknown>
        requiredString(eventRecord, 'type')
        if (
          typeof eventRecord.properties !== 'object' ||
          eventRecord.properties === null ||
          Array.isArray(eventRecord.properties)
        ) {
          throw new HttpError(400, 'event.properties must be a JSON object')
        }
        openCodeInteraction = openCodeInteractionLifecycle(targetPaneId, eventRecord)
        if (openCodeInteraction?.state === 'resolved') {
          this.rememberResolvedOpenCodeInteraction(openCodeInteraction.key)
        }
        resolvedBeforeAsk = openCodeInteraction?.state === 'asked' &&
          this.resolvedOpenCodeInteractions.has(openCodeInteraction.key)
        change = resolvedBeforeAsk
          ? null
          : this.dependencies.registry.applyOpenCodeEvent(
              targetPaneId,
              event,
              updatedAt,
              processCommand,
            )
      }

      const properties = isRecord(body.event) && isRecord(body.event.properties) ? body.event.properties : undefined
      const promptEvent = body.hook_event_name === 'UserPromptSubmit' || body.hook_event_name === 'beforeSubmitPrompt' || (isRecord(body.event) && ['commando.turn.started', 'agent-turn-complete'].includes(body.event.type as string))
      const promptLinks = body.boardPromptLinks ?? properties?.boardPromptLinks ?? (isRecord(body.event) ? body.event.boardPromptLinks : undefined)
      if (change?.type === 'upsert' && promptEvent && Array.isArray(promptLinks)) this.dependencies.onUserPromptLinks?.(targetPaneId, promptLinks.filter((v): v is string => typeof v === 'string' && v.length <= 2048).slice(0, 20))
      if (openCodeInteraction?.state === 'resolved') {
        this.dependencies.interactions?.cancel(targetPaneId, openCodeInteraction.requestId)
      }
      const requestValue = provider === 'claude'
        ? body.request
        : isRecord(body.event) && isRecord(body.event.properties)
          ? body.event.properties.request
          : undefined
      const requestId = isRecord(requestValue) && typeof requestValue.id === 'string'
        ? requestValue.id
        : null
      const interaction = requestId && !resolvedBeforeAsk
        ? this.dependencies.registry.get(targetPaneId)?.details?.requests?.find((request) => (
            request.id === requestId
          ))
        : undefined
      const answerPending = interaction && this.dependencies.interactions?.hasConsumers() &&
        !this.dependencies.chatOwnsPane?.(targetPaneId)
        ? this.dependencies.interactions.wait(targetPaneId, interaction)
        : null
      this.dependencies.onChange(change)
      const answer = answerPending ? await answerPending : null
      writeJson(response, 200, {
        ok: true,
        changed: change !== null,
        ...(provider === 'cursor' ? { accepted: this.dependencies.registry.acceptsCursorContext(targetPaneId, body.conversation_id as string, cursorAssociation!) } : {}),
        ...(answer ? { answer } : {}),
      })
      return true
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 405) response.setHeader('Allow', 'POST')
        writeJson(response, error.status, { error: error.message })
        return true
      }
      writeJson(response, 500, { error: 'Unable to record agent status' })
      return true
    }
  }

  private recordPullRequests(targetPaneId: string, body: Record<string, unknown>): void {
    const created = Array.isArray(body.createdPullRequests)
      ? body.createdPullRequests.slice(0, MAX_CREATED_PULL_REQUESTS).filter(isPanePrRef)
      : []
    if (created.length) this.dependencies.onPullRequestsCreated?.(targetPaneId, created.map(({ repo, number }) => ({ repo, number })))
    const impacted = parsePrImpactReports(body.impactedPullRequests, body.cwd)
    if (impacted.length) this.dependencies.onPullRequestsImpacted?.(targetPaneId, impacted)
  }

  private rememberResolvedOpenCodeInteraction(key: string): void {
    this.resolvedOpenCodeInteractions.delete(key)
    this.resolvedOpenCodeInteractions.add(key)
    if (this.resolvedOpenCodeInteractions.size <= MAX_RESOLVED_OPENCODE_INTERACTIONS) return
    const oldest = this.resolvedOpenCodeInteractions.values().next().value
    if (oldest !== undefined) this.resolvedOpenCodeInteractions.delete(oldest)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
