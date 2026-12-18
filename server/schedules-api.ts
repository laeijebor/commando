import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ChatSessionInfo } from '../shared/agent-chat.js'
import type { AgentProvider, TmuxPane } from '../shared/protocol.js'
import { isScheduleId, isScheduleRunId, SCHEDULE_ROUTES, ScheduleInputError, type ScheduleAgent, type ScheduleInput } from '../shared/schedules.js'
import { effectivePermissionRank, inheritedPermissionMode } from '../shared/chat-handoff.js'
import { chatLaunchProvider, chatPermissionModes } from '../shared/tmux-create.js'
import { modeOfRank } from './agent-chats-api.js'
import type { AgentLaunch } from './agent-resume-command.js'
import { launchCodexHome } from './codex-home.js'
import { ScheduleStoreError } from './schedule-store.js'
import { validClaudeConfigDir } from './tmux-create.js'
import { ScheduleConflictError, ScheduleNotFoundError, type ScheduleAgentCheck, type ScheduleService } from './schedules.js'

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
  if (chat) return { provider: chatLaunchProvider(chat.provider), ...((chat.provider === 'claude' || chat.provider === 'gpt') && chat.configDir ? { configDir: chat.configDir } : {}), ...(chat.provider === 'codex' && chat.codexHome ? { codexHome: chat.codexHome } : {}) }
  if (provider === 'codex') {
    const codexHome = launchCodexHome(await caller.launch('codex').catch(() => undefined))
    return { provider: 'codex-chat', ...(codexHome ? { codexHome } : {}) }
  }
  if (provider === 'muse' || provider === 'cursor') return { provider: chatLaunchProvider(provider) }
  if (provider !== 'claude') return undefined
  const configDir = (await caller.launch('claude').catch(() => undefined))?.env.CLAUDE_CONFIG_DIR
  return { provider: 'claude-chat', ...(configDir && validClaudeConfigDir(configDir) ? { configDir } : {}) }
}

/**
 * An agent schedules runs at or below its own permission level, ranked as for the chats it opens
 * (`effectivePermissionRank`, so Codex and Cursor auto-review need a full-access caller). A mode it
 * names, or a stored mode it edits or starts, above that level is refused; a default above it is
 * lowered to the most permissive mode within it, as an opened chat inherits its caller's mode.
 */
export function capScheduleAgent(agent: ScheduleAgent, source: Parameters<ScheduleAgentCheck>[1], callerRank: number): ScheduleAgent {
  const { provider, permissionMode } = agent
  if (effectivePermissionRank(provider, permissionMode) <= callerRank) return agent
  const callerMode = modeOfRank(callerRank)
  if (source === 'default') {
    const lowered = inheritedPermissionMode(provider, callerRank)
    if (lowered) return { ...agent, permissionMode: lowered }
    throw new HttpError(403, `${provider} has no permission mode as restricted as this agent's own (${callerMode}); ask the user to schedule it from Commando`)
  }
  const label = chatPermissionModes(provider).find((mode) => mode.value === permissionMode)?.label ?? permissionMode
  throw new HttpError(403, source === 'input'
    ? `Cannot schedule ${provider} in ${label} (${permissionMode}): it is above this agent's own permission level (${callerMode}). Choose a lower --permission-mode, or ask the user to schedule it from Commando`
    : `This schedule runs ${provider} in ${label} (${permissionMode}), above this agent's own permission level (${callerMode}); only the user, or an agent at that level, can edit or start it`)
}

type Dependencies = {
  service: ScheduleService
  agentToken: string
  /** The live pane behind an X-Commando-Pane header. */
  pane: (paneId: string) => TmuxPane | undefined
  /** The calling agent's own provider and profile, which its schedules default to. */
  callerAgent: (pane: TmuxPane) => Promise<Omit<ScheduleAgent, 'permissionMode'> | undefined>
  callerLabel: (pane: TmuxPane) => string
  /** The calling agent's own permission rank (`PERMISSION_RANK`), which caps the schedules it makes. */
  callerRank: (pane: TmuxPane) => Promise<number>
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
          { kind: 'agent', targetId: caller.targetId, label: this.dependencies.callerLabel(caller) }, defaults, await this.agentCheck(caller))
        json(response, 201, { ok: true, schedule })
        return true
      }
      return await this.shared(request, response, url, root, caller)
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
      return await this.shared(request, response, url, root)
    } catch (error) { failure(response, error) }
    return true
  }

  /**
   * Bypassing permissions stays the owner's call, whatever the agent's own level. That covers
   * asking for it, and editing or starting a schedule the owner set to bypass.
   */
  private async refuseAgentBypass(input?: ScheduleInput, id?: string): Promise<void> {
    const stored = id ? (await this.dependencies.service.list()).schedules.find((schedule) => schedule.id === id) : undefined
    if (input?.permissionMode === 'bypassPermissions' || stored?.agent.permissionMode === 'bypassPermissions') {
      throw new HttpError(403, 'Only the owner can schedule, edit or start runs that bypass permissions')
    }
  }

  private async agentCheck(caller: TmuxPane): Promise<ScheduleAgentCheck> {
    const rank = await this.dependencies.callerRank(caller)
    return (agent, source) => capScheduleAgent(agent, source, rank)
  }

  /** `caller` is the agent behind an agent route; the owner's routes have none. */
  private async shared(request: IncomingMessage, response: ServerResponse, url: URL, root: string, caller?: TmuxPane): Promise<boolean> {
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
      if (caller) await this.refuseAgentBypass(undefined, id)
      json(response, 200, { ok: true, run: await service.runNow(id, caller && await this.agentCheck(caller)) })
    } else if (request.method === 'PATCH') {
      const input = scheduleInput(await body(request))
      if (caller) await this.refuseAgentBypass(input, id)
      json(response, 200, { ok: true, schedule: await service.update(id, input, caller && await this.agentCheck(caller)) })
    } else if (request.method === 'DELETE') {
      await service.remove(id)
      json(response, 200, { ok: true })
    } else throw new HttpError(405, 'Method not allowed')
    return true
  }
}
