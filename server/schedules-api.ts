import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ChatSessionInfo } from '../shared/agent-chat.js'
import type { AgentProvider, TmuxPane } from '../shared/protocol.js'
import { isScheduleId, isScheduleRunId, SCHEDULE_ROUTES, ScheduleInputError, type ScheduleAgent, type ScheduleInput } from '../shared/schedules.js'
import { chatLaunchProvider } from '../shared/tmux-create.js'
import type { AgentLaunch } from './agent-resume-command.js'
import { launchCodexHome } from './codex-home.js'
import { ScheduleStoreError } from './schedule-store.js'
import { validClaudeConfigDir } from './tmux-create.js'
import { ScheduleConflictError, ScheduleNotFoundError, type ScheduleService } from './schedules.js'

const MAX_BODY_BYTES = 128 * 1024
const INPUT_FIELDS = new Set(['name', 'prompt', 'cron', 'timezone', 'at', 'provider', 'configDir', 'model', 'permissionMode', 'cwd', 'worktree', 'enabled'])

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest()

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(`${JSON.stringify(value)}\n`)
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw new HttpError(400, 'Content-Type must be application/json')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk)
    length += buffer.length
    if (length > MAX_BODY_BYTES) throw new HttpError(413, 'Request body is too large')
    chunks.push(buffer)
  }
  let value: unknown
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new HttpError(400, 'Request body is not valid JSON') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Request body must be an object')
  return value as Record<string, unknown>
}

function scheduleInput(value: Record<string, unknown>): ScheduleInput {
  for (const key of Object.keys(value)) if (!INPUT_FIELDS.has(key)) throw new HttpError(400, `Unsupported field: ${key}`)
  for (const key of ['name', 'prompt', 'cron', 'timezone', 'configDir'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') throw new HttpError(400, `${key} must be a string`)
  }
  for (const key of ['worktree', 'enabled'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new HttpError(400, `${key} must be a boolean`)
  }
  if (value.at !== undefined && typeof value.at !== 'string' && typeof value.at !== 'number') throw new HttpError(400, 'at must be a string or number')
  if (value.cwd !== undefined && value.cwd !== null && typeof value.cwd !== 'string') throw new HttpError(400, 'cwd must be a string or null')
  if (value.model !== undefined && value.model !== null && typeof value.model !== 'string') throw new HttpError(400, 'model must be a string or null')
  return value as ScheduleInput
}

function failure(response: ServerResponse, error: unknown): void {
  const status = error instanceof HttpError ? error.status
    : error instanceof ScheduleInputError ? 400
      : error instanceof ScheduleNotFoundError ? 404
        : error instanceof ScheduleConflictError ? 409
          // An unreadable store names its file, so the owner can fix or move it.
          : error instanceof ScheduleStoreError ? 503 : 500
  if (status >= 500) console.error('[commando] Schedules API failed', error)
  json(response, status, { ok: false, error: status === 500 ? 'Schedules are unavailable' : error instanceof Error ? error.message : String(error) })
}

/**
 * The agent an agent-made schedule defaults to: the caller's own provider and login, a chat's
 * from its session and a terminal's from its process environment.
 */
export async function callerScheduleAgent(caller: {
  chat?: ChatSessionInfo
  provider?: AgentProvider
  launch: (provider: 'claude' | 'codex') => Promise<AgentLaunch | undefined>
}): Promise<Omit<ScheduleAgent, 'permissionMode'> | undefined> {
  const { chat, provider } = caller
  if (chat) return { provider: chatLaunchProvider(chat.provider), ...(chat.provider === 'claude' && chat.configDir ? { configDir: chat.configDir } : {}), ...(chat.provider === 'codex' && chat.codexHome ? { codexHome: chat.codexHome } : {}) }
  if (provider === 'codex') {
    const codexHome = launchCodexHome(await caller.launch('codex').catch(() => undefined))
    return { provider: 'codex-chat', ...(codexHome ? { codexHome } : {}) }
  }
  if (provider === 'muse' || provider === 'cursor') return { provider: chatLaunchProvider(provider) }
  if (provider !== 'claude') return undefined
  const configDir = (await caller.launch('claude').catch(() => undefined))?.env.CLAUDE_CONFIG_DIR
  return { provider: 'claude-chat', ...(configDir && validClaudeConfigDir(configDir) ? { configDir } : {}) }
}

type Dependencies = {
  service: ScheduleService
  agentToken: string
  /** The live pane behind an X-Commando-Pane header. */
  pane: (paneId: string) => TmuxPane | undefined
  /** The calling agent's own provider and profile, which its schedules default to. */
  callerAgent: (pane: TmuxPane) => Promise<Omit<ScheduleAgent, 'permissionMode'> | undefined>
  callerLabel: (pane: TmuxPane) => string
}

/**
 * `/api/schedules` for the owner (the daemon's own auth runs first) and `/api/schedules/agent`
 * for agents, authenticated by the hook token from inside their tmux pane.
 */
export class SchedulesApi {
  private readonly tokenDigest: Buffer
  constructor(private readonly dependencies: Dependencies) {
    this.tokenDigest = digest(dependencies.agentToken)
  }

  private agentAuthorized(request: IncomingMessage): boolean {
    const candidate = /^Bearer\s+([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1]
    return !!candidate && candidate.length <= 1024 && timingSafeEqual(digest(candidate), this.tokenDigest)
  }

  private caller(request: IncomingMessage): TmuxPane {
    const id = request.headers['x-commando-pane']
    if (typeof id !== 'string' || !/^%\d+$/.test(id)) throw new HttpError(400, 'X-Commando-Pane must be a tmux pane id')
    const pane = this.dependencies.pane(id)
    if (!pane) throw new HttpError(404, 'Tmux pane does not exist')
    return pane
  }

  /** Agent routes; handled before the owner's auth because agents hold only the hook token. */
  async handleAgent(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const root = SCHEDULE_ROUTES.agent
    if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) return false
    try {
      if (!this.agentAuthorized(request)) { response.setHeader('WWW-Authenticate', 'Bearer realm="commando-agent-hooks"'); throw new HttpError(401, 'Unauthorized') }
      const caller = this.caller(request)
      const { service } = this.dependencies
      if (url.pathname === `${root}/report` && request.method === 'POST') {
        const value = await body(request)
        if (value.verdict !== 'flagged' && value.verdict !== 'quiet') throw new HttpError(400, 'verdict must be flagged or quiet')
        json(response, 200, { ok: true, run: await service.report(caller.targetId, { verdict: value.verdict, summary: String(value.summary ?? '') }) })
        return true
      }
      if (url.pathname === root && request.method === 'POST') {
        const input = scheduleInput(await body(request))
        await this.refuseAgentBypass(input)
        const defaults = await this.dependencies.callerAgent(caller)
        const cwd = input.cwd === undefined ? caller.repo?.root : input.cwd
        const schedule = await service.create({ ...input, ...(cwd !== undefined ? { cwd } : {}) },
          { kind: 'agent', targetId: caller.targetId, label: this.dependencies.callerLabel(caller) }, defaults)
        json(response, 201, { ok: true, schedule })
        return true
      }
      return await this.shared(request, response, url, root, true)
    } catch (error) { failure(response, error) }
    return true
  }

  /** Owner routes; the caller has already checked the owner's authorization. */
  async handleOwner(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const root = SCHEDULE_ROUTES.root
    if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) return false
    try {
      if (url.pathname === root && request.method === 'POST') {
        const schedule = await this.dependencies.service.create(scheduleInput(await body(request)), { kind: 'user' })
        json(response, 201, { ok: true, schedule })
        return true
      }
      const runRoute = /^\/runs\/([^/]+)\/(seen|restore)$/u.exec(url.pathname.slice(root.length))
      if (runRoute) {
        if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed')
        if (!isScheduleRunId(runRoute[1])) throw new HttpError(404, 'Not found')
        const { service } = this.dependencies
        json(response, 200, { ok: true, run: runRoute[2] === 'seen' ? await service.markSeen(runRoute[1]) : await service.restoreRun(runRoute[1]) })
        return true
      }
      return await this.shared(request, response, url, root, false)
    } catch (error) { failure(response, error) }
    return true
  }

  /**
   * Agents choose up to auto/accept-edits; bypassing permissions stays the owner's call. That covers
   * asking for it, and editing or starting a schedule the owner set to bypass.
   */
  private async refuseAgentBypass(input?: ScheduleInput, id?: string): Promise<void> {
    const stored = id ? (await this.dependencies.service.list()).schedules.find((schedule) => schedule.id === id) : undefined
    if (input?.permissionMode === 'bypassPermissions' || stored?.agent.permissionMode === 'bypassPermissions') {
      throw new HttpError(403, 'Only the owner can schedule, edit or start runs that bypass permissions')
    }
  }

  private async shared(request: IncomingMessage, response: ServerResponse, url: URL, root: string, agent: boolean): Promise<boolean> {
    const { service } = this.dependencies
    if (url.pathname === root && request.method === 'GET') {
      json(response, 200, await service.list())
      return true
    }
    const match = new RegExp(`^${root.replace(/\//gu, '\\/')}\\/([^/]+)(\\/run)?$`).exec(url.pathname)
    if (!match || !isScheduleId(match[1])) throw new HttpError(404, 'Not found')
    const id = match[1]
    if (match[2]) {
      if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed')
      if (agent) await this.refuseAgentBypass(undefined, id)
      json(response, 200, { ok: true, run: await service.runNow(id) })
    } else if (request.method === 'PATCH') {
      const input = scheduleInput(await body(request))
      if (agent) await this.refuseAgentBypass(input, id)
      json(response, 200, { ok: true, schedule: await service.update(id, input) })
    } else if (request.method === 'DELETE') {
      await service.remove(id)
      json(response, 200, { ok: true })
    } else throw new HttpError(405, 'Method not allowed')
    return true
  }
}
