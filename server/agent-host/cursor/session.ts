import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { AgentOptions, CloudAgentOptions, ModelListItem, ModelSelection, SDKImage, SettingSource } from '@cursor/sdk'
import {
  AGENT_HOST_PROTOCOL_VERSION, MAX_CHAT_IMAGES, MAX_QUEUED_MESSAGES, takeQueueBatch, attachmentNote, isChatEffort, isChatVideoId, isModelValue,
  type ChatAnswer, type ChatCloudInfo, type ChatCommand, type ChatEffort, type ChatFileSearchResult, type ChatImageRef, type ChatItem,
  type ChatModelOption, type ChatQueueAction, type ChatQueuedMessage, type ChatSendOptions, type ChatSessionInfo,
  type ChatSessionPermissionMode, type ChatSettingsChange, type ChatSubagentTranscript, type ChatTaskAction,
} from '../../../shared/agent-chat.js'
import type { ChatMcpRequest, ChatMcpResult } from '../../../shared/chat-mcp.js'
import { WorkspaceFileIndex } from '../file-index.js'
import type { ChatProviderSession, ChatProviderSessionEvents } from '../provider.js'
import { hasInitialTurn, type AgentSessionSpec } from '../session.js'
import { CURSOR_BUILTIN_COMMANDS, discoverCursorCommands } from './commands.js'
import { CursorItemMapper, parseCursorTranscriptJsonl, record, string } from './items.js'
import { CursorMcpController, cursorDataDir, type CursorMcpCli } from './mcp.js'
import { extractCloudGit, loadCursorSdk, type CursorAgent, type CursorRun, type CursorSdk } from './sdk.js'
import { CursorUsageTracker } from './usage.js'

const execFileAsync = promisify(execFile)
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024
const OWNER_REPO_SHORTHAND = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/
const SCP_GIT_URL = /^git@([A-Za-z0-9.-]+):(.+)$/

/** Converts `owner/repo` or SSH git remotes into an HTTPS repository URL for Cursor Cloud Agents. */
export function normalizeCloudRepoUrl(repo: string): string {
  const trimmed = repo.trim()
  if (!trimmed) return trimmed
  const shorthand = OWNER_REPO_SHORTHAND.exec(trimmed)
  if (shorthand) return `https://github.com/${shorthand[1]}/${shorthand[2].replace(/\.git$/, '')}`
  const scp = SCP_GIT_URL.exec(trimmed)
  if (scp) return `https://${scp[1]}/${scp[2].replace(/^\/+/, '').replace(/\.git$/, '')}`
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\.git$/, '')
    if (parsed.protocol === 'ssh:') return `https://${parsed.hostname}${pathname}`
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return `${parsed.protocol}//${parsed.host}${pathname}`
  } catch {
    // Keep non-URL values untouched.
  }
  return trimmed
}

/** Reads `git remote get-url origin` from `cwd` as a normalized HTTPS URL, or undefined outside a git repo. */
export async function resolveGitOriginUrl(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { timeout: 3_000 })
    const raw = stdout.trim()
    return raw ? normalizeCloudRepoUrl(raw) : undefined
  } catch {
    return undefined
  }
}

function mergeCloudInfo(current: ChatCloudInfo | undefined, patch: ChatCloudInfo | undefined): ChatCloudInfo | undefined {
  if (!patch) return current
  const next: ChatCloudInfo = { ...current }
  if (patch.repo) next.repo = normalizeCloudRepoUrl(patch.repo)
  if (patch.ref) next.ref = patch.ref
  if (patch.branch) next.branch = patch.branch
  if (patch.prUrl) next.prUrl = patch.prUrl
  if (patch.url) next.url = patch.url
  if (patch.autoCreatePr !== undefined) next.autoCreatePr = patch.autoCreatePr
  return Object.keys(next).length ? next : undefined
}

function cloudInfoFromAgent(value: unknown): ChatCloudInfo | undefined {
  const entry = record(value)
  const repos = Array.isArray(entry.repos) ? entry.repos.filter((item): item is string => typeof item === 'string' && Boolean(item)) : []
  const info: ChatCloudInfo = {
    ...(repos[0] ? { repo: normalizeCloudRepoUrl(repos[0]) } : {}),
    ...(string(entry.branch) ? { branch: string(entry.branch) } : {}),
    ...(string(entry.prUrl) ? { prUrl: string(entry.prUrl) } : {}),
    ...(string(entry.url) ? { url: string(entry.url) } : {}),
  }
  return Object.keys(info).length ? info : undefined
}

function isWithinDir(candidate: string, root: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

async function resolveExisting(path: string): Promise<string> {
  try { return await realpath(path) } catch { return resolve(path) }
}

async function readSafeTranscriptJsonl(
  transcriptPath: string,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<string | null> {
  if (!transcriptPath || transcriptPath.includes('\0') || !transcriptPath.toLowerCase().endsWith('.jsonl')) return null
  const realCandidate = await realpath(transcriptPath).catch(() => null)
  if (!realCandidate) return null
  const home = env.HOME || homedir()
  const roots = await Promise.all([
    resolveExisting(join(cursorDataDir(env, home), 'projects')),
    resolveExisting(join(home, '.cursor', 'projects')),
    resolveExisting(cwd),
  ])
  if (!roots.some((root) => isWithinDir(realCandidate, root))) return null
  const info = await stat(realCandidate).catch(() => null)
  if (!info || !info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) return null
  return readFile(realCandidate, 'utf8')
}

const errorText = (error: unknown) => string(record(error).message) ?? String(error)
const EFFORT_PARAMETERS = ['effort', 'reasoning_effort', 'reasoning']
const AUTH_CODES = new Set(['UNAUTHENTICATED', 'NOT_LOGGED_IN', 'INVALID_AUTH_ID', 'AGENT_REQUIRES_LOGIN', 'AUTH_TOKEN_NOT_FOUND', 'AUTH_TOKEN_EXPIRED', 'UNAUTHORIZED', 'BAD_API_KEY', 'BAD_USER_API_KEY'])
/** Ambient Cursor settings layers enabled for local SDK chats, including project, user and plugin MCPs. */
export const CURSOR_SETTING_SOURCES: readonly SettingSource[] = ['project', 'user', 'plugins']
export function cursorPermissions(mode: ChatSessionPermissionMode, prePlan?: ChatSessionPermissionMode): { sandboxOptions: { enabled: boolean }; autoReview?: boolean } {
  if (mode === 'plan') return prePlan && prePlan !== 'plan' ? cursorPermissions(prePlan) : { sandboxOptions: { enabled: true } }
  if (mode === 'bypassPermissions') return { sandboxOptions: { enabled: false } }
  if (mode === 'default') return { sandboxOptions: { enabled: true } }
  if (mode === 'auto') return { sandboxOptions: { enabled: false }, autoReview: true }
  throw new Error(`Cursor does not support permission mode ${mode}`)
}
export function cursorModels(items: ModelListItem[]): ChatModelOption[] {
  return items.flatMap((item) => {
    if (!isModelValue(item.id)) return []
    const efforts = item.parameters?.filter((parameter) => EFFORT_PARAMETERS.includes(parameter.id))
      .flatMap((parameter) => parameter.values.map(({ value }) => value === 'extra-high' ? 'xhigh' : value).filter(isChatEffort)) ?? []
    const duplicate = items.some((other) => other.id !== item.id && isModelValue(other.id) && other.displayName === item.displayName)
    return [{ value: item.id, resolvedModel: item.id, displayName: duplicate && item.id !== 'default' ? `${item.displayName} (${item.id})` : item.displayName, description: item.description, efforts: [...new Set(efforts)],
      ...(item.parameters?.some((parameter) => parameter.id === 'fast' && parameter.values.some(({ value }) => value === 'true')) ? { supportsFast: true } : {}) }]
  })
}
export function cursorModelSelection(option: ModelListItem, effort?: ChatEffort, fast?: boolean): ModelSelection {
  const params = option.parameters?.flatMap((parameter) => {
    const rawEffort = effort === 'xhigh' && !parameter.values.some(({ value }) => value === 'xhigh') ? 'extra-high' : effort
    const value = EFFORT_PARAMETERS.includes(parameter.id) ? rawEffort : parameter.id === 'fast' ? String(Boolean(fast)) : undefined
    return value !== undefined && parameter.values.some((entry) => entry.value === value) ? [{ id: parameter.id, value }] : []
  }) ?? []
  return { id: option.id, ...(params.length ? { params } : {}) }
}
export function isCursorAuthError(error: unknown): boolean {
  const value = record(error)
  return value.name === 'AuthenticationError' || AUTH_CODES.has(string(value.code)?.toUpperCase() ?? '')
    || /invalid (user )?api key|api key is required|unauthenticated/i.test(errorText(error))
    || (value.error !== undefined && isCursorAuthError(value.error))
}
export function cursorImageMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

interface ActiveRun { run: CursorRun; agent: CursorAgent; turnNumber: number; turnId: string; text: string; images: ChatImageRef[] }
export class CursorChatSession implements ChatProviderSession {
  private commandList: ChatCommand[] = [...CURSOR_BUILTIN_COMMANDS]
  private commandsRead = 0
  private sdk?: CursorSdk
  private agent?: CursorAgent
  private readonly mapper = new CursorItemMapper()
  private readonly usage = new CursorUsageTracker()
  private usageGeneration = 0
  /** The folder attached videos are copied to; Cursor's agent id isn't known before its first run. */
  private readonly attachmentFolder = randomUUID()
  private readonly files: WorkspaceFileIndex
  private readonly mcpController: CursorMcpController
  private readonly listeners: { [K in keyof ChatProviderSessionEvents]: ChatProviderSessionEvents[K][] } = { items: [], session: [], commands: [], closed: [], restart: [] }
  private info: ChatSessionInfo
  private modelItems: ModelListItem[] = []
  private startPromise?: Promise<void>
  private loginController?: AbortController
  private loginFinishing = false
  private readonly isCloud: boolean
  private resolvedCloudRepo?: string
  private readonly resolveRepoUrl: (cwd: string) => Promise<string | undefined>
  private readonly apiKey?: string
  private historyLoaded = false
  private readyToSend = false
  private ranUnsandboxed = false
  /** True once the SDK has created/resumed a local agent (and cached mcp-auth.json in-process). */
  private executorStarted = false
  private authRestartTimer?: ReturnType<typeof setTimeout>
  private active?: ActiveRun
  private stale = false
  private sending = 0
  private operations = Promise.resolve()
  private queue: ChatQueuedMessage[] = []
  private queueCounter = 0
  private turnCounter = 0
  private closing = false
  private interrupting = false
  private initialSent = false

  constructor(
    private readonly spec: AgentSessionSpec,
    sdk?: CursorSdk,
    mcpCli?: CursorMcpCli | null,
    resolveRepoUrl: (cwd: string) => Promise<string | undefined> = resolveGitOriginUrl,
  ) {
    cursorPermissions(spec.permissionMode, spec.prePlanPermissionMode)
    this.isCloud = Boolean(spec.cloud)
    this.resolvedCloudRepo = spec.cloud?.repo ? normalizeCloudRepoUrl(spec.cloud.repo) : undefined
    this.resolveRepoUrl = resolveRepoUrl
    this.apiKey = spec.env.CURSOR_API_KEY
    this.sdk = sdk
    this.files = new WorkspaceFileIndex(spec.cwd)
    this.mcpController = new CursorMcpController({
      cwd: spec.cwd,
      env: spec.env,
      ...(mcpCli !== undefined ? { cli: mcpCli } : {}),
      callbacks: {
        reloadAgent: () => this.reloadMcp(),
        onAuthChanged: (server) => this.handleMcpAuthChanged(server),
      },
    })
    const initialCloud = this.initialCloudInfo()
    this.info = {
      paneId: spec.paneId, provider: 'cursor', cwd: spec.cwd, status: 'starting', models: [],
      hostPid: process.pid, hostVersion: AGENT_HOST_PROTOCOL_VERSION, bypassAllowed: true,
      permissionMode: spec.permissionMode, selectedModel: spec.model, effort: spec.effort, fast: spec.fast,
      prePlanPermissionMode: spec.prePlanPermissionMode, hostBuild: spec.hostBuild, resumeCommand: spec.resumeCommand,
      ...(this.isCloud ? { runtime: 'cloud' as const } : {}),
      ...(initialCloud ? { cloud: initialCloud } : {}),
      ...(spec.resume ? { sessionId: spec.resume } : {}),
    }
  }
  private initialCloudInfo(): ChatCloudInfo | undefined {
    if (!this.isCloud) return undefined
    return mergeCloudInfo(undefined, {
      ...(this.resolvedCloudRepo ? { repo: this.resolvedCloudRepo } : {}),
      ...(this.spec.cloud?.ref ? { ref: this.spec.cloud.ref } : {}),
      ...(this.spec.cloud?.autoCreatePr ? { autoCreatePr: true } : {}),
    })
  }
  private updateCloud(patch: ChatCloudInfo | undefined): void {
    if (!this.isCloud || !patch) return
    const next = mergeCloudInfo(this.info.cloud, patch)
    if (next) this.update({ cloud: next })
  }
  get paneId(): string { return this.spec.paneId }
  get commands(): ChatCommand[] { return this.commandList }
  get busy(): boolean { return Boolean(this.active || this.sending || this.queue.length || this.loginController || this.info.status === 'starting') }
  get queued(): ChatQueuedMessage[] { return [...this.queue] }
  on<K extends keyof ChatProviderSessionEvents>(event: K, listener: ChatProviderSessionEvents[K]): void { this.listeners[event].push(listener) }
  private emitItems(items: ChatItem[], replace?: true): void { if (!this.closing && (items.length || replace)) this.listeners.items.forEach((listener) => listener(items, replace)) }
  private update(change: Partial<ChatSessionInfo>): void { this.info = { ...this.info, ...change }; this.listeners.session.forEach((listener) => listener(this.info)) }
  private async refreshCommands(): Promise<void> {
    const read = ++this.commandsRead
    try {
      const discovered = await discoverCursorCommands(this.spec.cwd, this.spec.env)
      if (this.closing || read !== this.commandsRead) return
      this.commandList = discovered
      this.listeners.commands.forEach((listener) => listener(this.commandList))
    } catch {
      // Discovery is best-effort and must never block startup.
    }
  }
  snapshot(): { session: ChatSessionInfo; items: ChatItem[] } { return { session: { ...this.info }, items: this.mapper.list() } }
  setResumeCommand(command: string): void { if (this.info.resumeCommand !== command) this.update({ resumeCommand: command }) }
  private safeError(error: unknown): string {
    const message = errorText(error)
    const key = this.apiKey
    return (key ? message.split(key).join('[redacted]') : message).slice(0, 4096)
  }
  start(): Promise<void> { return this.startPromise ??= this.initialize() }
  private async initialize(): Promise<void> {
    try {
      this.sdk ??= await loadCursorSdk((message) => this.spec.log?.(this.safeError(message)))
      if (this.closing) return
      const loggedIn = this.spec.env.CURSOR_API_KEY || (await this.sdk.authStatus()).status === 'logged-in'
      if (this.closing) return
      if (!loggedIn) {
        const reason = 'Cursor needs you to log in before this chat can start.'
        this.update({ login: { state: 'required', reason }, status: 'idle' })
        this.emitItems(this.mapper.notice('info', reason))
        void this.refreshCommands()
        return
      }
      await this.ready()
      this.sendInitialPrompt()
    } catch (error) { this.startError(error) }
  }
  private startError(error: unknown): void {
    if (this.closing) return
    if (isCursorAuthError(error)) { this.authRequired(); return }
    const message = this.safeError(error)
    if (!this.agent) { this.readyToSend = false; this.startPromise = undefined }
    this.emitItems(this.mapper.notice('error', `Couldn't start Cursor: ${message}${!this.agent ? '. Sending a message retries.' : ''}`))
    this.update({ status: 'idle', error: message })
  }
  private async reloadModels(): Promise<void> {
    const items = await this.sdk!.listModels()
    if (this.closing) return
    this.modelItems = items
    const models = cursorModels(items)
    const selectedModel = models.some((model) => model.value === this.info.selectedModel) ? this.info.selectedModel
      : models.find((model) => model.value === 'default')?.value ?? models.find((model) => model.value === 'auto')?.value ?? models[0]?.value
    this.update({ models, selectedModel })
    this.applySettings({})
  }
  private model(): ModelSelection {
    const option = this.modelItems.find((model) => model.id === this.info.selectedModel)
    if (!option) throw new Error('Cursor has no available model')
    return cursorModelSelection(option, this.info.effort, this.info.fast)
  }
  private cloudOptions(): CloudAgentOptions {
    const repo = this.resolvedCloudRepo
    const ref = this.spec.cloud?.ref
    return {
      ...(repo ? { repos: [{ url: repo, ...(ref ? { startingRef: ref } : {}) }] } : {}),
      ...(this.spec.cloud?.autoCreatePr ? { autoCreatePR: true } : {}),
    }
  }
  private agentOptions(): AgentOptions {
    if (this.isCloud) {
      // Cloud runs reject local options and disallowedTools at the SDK layer.
      return { model: this.model(), cloud: this.cloudOptions() }
    }
    const dirs = this.spec.readableDirectories?.length
      ? [...new Set([this.spec.cwd, ...this.spec.readableDirectories])]
      : undefined
    // Local runs silently refuse askQuestion; the agent should ask in plain text instead.
    return {
      model: this.model(),
      disallowedTools: ['askQuestion'],
      local: {
        cwd: this.spec.cwd,
        ...(dirs ? { dirs } : {}),
        settingSources: [...CURSOR_SETTING_SOURCES],
        ...cursorPermissions(this.info.permissionMode as ChatSessionPermissionMode, this.info.prePlanPermissionMode),
      },
    }
  }
  private async ready(): Promise<void> {
    if (this.isCloud && !this.resolvedCloudRepo) {
      const origin = await this.resolveRepoUrl(this.spec.cwd).catch(() => undefined)
      if (this.closing) return
      if (origin) {
        this.resolvedCloudRepo = normalizeCloudRepoUrl(origin)
        this.updateCloud({ repo: this.resolvedCloudRepo })
      }
    }
    await this.reloadModels()
    if (this.closing) return
    const id = this.info.sessionId
    if (id) {
      if (!this.isCloud) this.executorStarted = true
      const agent = await this.sdk!.resume(id, this.agentOptions())
      if (this.closing) { agent.close(); return }
      this.agent = agent
      this.update({ sessionId: agent.agentId })
      if (this.isCloud) {
        this.updateCloud(cloudInfoFromAgent(agent))
        const details = await this.sdk!.getAgent?.(agent.agentId).catch(() => undefined)
        if (this.closing) return
        if (details) {
          this.updateCloud(cloudInfoFromAgent(details))
          if (!this.info.title && details.name) this.update({ title: details.name.slice(0, 80) })
        }
      }
    }
    this.stale = false
    if (this.spec.resume && !this.historyLoaded) {
      this.historyLoaded = true
      try {
        const history = this.isCloud
          ? await this.sdk!.history(this.agent!.agentId, this.spec.cwd, 'cloud')
          : await this.sdk!.history(this.agent!.agentId, this.spec.cwd)
        if (this.closing) return
        if (this.isCloud) this.updateCloud(history.cloud)
        history.turns.forEach((turn) => this.mapper.replay(turn))
        this.emitItems(this.mapper.list())
        if (history.skipped) this.emitItems(this.mapper.notice('info', `${history.skipped} earlier Cursor turns couldn't be loaded.`))
      } catch (error) {
        if (this.closing) return
        this.emitItems(this.mapper.notice('info', `Couldn't load this chat's earlier messages: ${this.safeError(error)}`))
      }
    }
    this.readyToSend = true
    this.update({ status: 'idle', error: undefined })
    this.listeners.commands.forEach((listener) => listener(this.commandList))
    void this.refreshCommands()
  }
  private sendInitialPrompt(): void {
    if (!this.closing && this.readyToSend && hasInitialTurn(this.spec) && !this.initialSent) { this.initialSent = true; this.send(this.spec.initialPrompt ?? '', this.spec.initialImages) }
  }
  private authRequired(): void {
    const reason = this.spec.env.CURSOR_API_KEY
      ? 'CURSOR_API_KEY was rejected by Cursor; unset it or replace it, then log in.'
      : 'Cursor rejected the saved login (it may have expired or been revoked). Log in again.'
    this.update({ login: { state: 'required', reason }, status: 'idle', error: undefined })
    this.emitItems(this.mapper.notice('info', reason))
  }
  private async login(): Promise<void> {
    await this.start()
    if (this.closing || this.loginController) return
    const controller = new AbortController()
    this.loginController = controller
    this.update({ login: { state: 'pending' } })
    try {
      const { email } = await this.sdk!.login({ signal: controller.signal, onLoginUrl: (url) => {
        if (this.closing || controller.signal.aborted) return
        try { if (url.length > 2048 || new URL(url).protocol !== 'https:') return } catch { return }
        this.update({ login: { state: 'pending', url } })
        this.emitItems(this.mapper.notice('info', `Log in to Cursor: ${url}`))
      } })
      if (this.closing || controller.signal.aborted) return
      // Prefer the saved browser login over a rejected environment key.
      delete process.env.CURSOR_API_KEY
      if (this.spec.env !== process.env) delete this.spec.env.CURSOR_API_KEY
      this.loginFinishing = true
      this.operations = this.operations.then(async () => {
        if (this.closing || controller.signal.aborted) return
        try { if (!this.agent) await this.ready(); else await this.reloadModels() }
        catch (error) { this.startError(error); if (isCursorAuthError(error)) return }
        if (this.closing || controller.signal.aborted) return
        this.loginController = undefined
        this.update({ login: undefined })
        this.emitItems(this.mapper.notice('info', `Logged in to Cursor${email ? ` as ${email}` : ''}`))
        this.sendInitialPrompt()
      })
      await this.operations
    } catch (error) {
      if (this.closing) return
      if (controller.signal.aborted) {
        this.update({ login: { state: 'required' } })
        this.emitItems(this.mapper.notice('info', 'Cursor login cancelled.'))
      } else {
        const reason = this.safeError(error)
        this.update({ login: { state: 'required', reason } })
        this.emitItems(this.mapper.notice('error', `Couldn't log in to Cursor: ${reason}`))
      }
    } finally {
      this.loginFinishing = false
      if (this.loginController === controller) { this.loginController = undefined; this.update({}) }
      if (controller.signal.aborted && !this.closing && this.info.login?.state === 'pending') {
        this.update({ login: { state: 'required' } })
        this.emitItems(this.mapper.notice('info', 'Cursor login cancelled.'))
      }
      this.flushQueue()
    }
  }
  private clearConversation(): void {
    if (this.active || this.sending || this.loginController) {
      this.emitItems(this.mapper.notice('error', 'Finish or stop the current turn before clearing the conversation.'))
      return
    }
    try { this.agent?.close() } catch { /* Best effort when the SDK is already closed. */ }
    this.agent = undefined
    this.stale = false
    this.ranUnsandboxed = false
    this.historyLoaded = false
    this.usage.reset()
    this.usageGeneration++
    this.setQueue([])
    this.update({ sessionId: undefined, title: undefined, error: undefined, sessionUsage: undefined, ...(this.isCloud ? { cloud: this.initialCloudInfo() } : {}) })
    this.mapper.clear()
    const notice = this.mapper.notice('info', 'Context cleared: Cursor starts a new conversation from here')
    this.emitItems(notice, true)
  }
  send(text: string, images: ChatImageRef[] = [], options: ChatSendOptions = {}): void {
    const trimmed = text.trim()
    if (trimmed === '/login cancel') { this.loginController?.abort(); return }
    if (trimmed === '/login') { void this.login(); return }
    if (this.closing) return
    if (trimmed === '/clear') { this.clearConversation(); return }
    if (!trimmed && !images.length) return
    if ((this.info.login || this.loginController) && !this.loginFinishing) {
      // Let an already-resolved browser login schedule readiness before deciding whether to reject.
      queueMicrotask(() => {
        if (this.closing) return
        if ((this.info.login || this.loginController) && !this.loginFinishing) this.emitItems(this.mapper.notice('error', 'Log in to Cursor first (use the Log in button)'))
        else this.send(trimmed, images, options)
      })
      return
    }
    if (options.relayTo) { this.emitItems(this.mapper.notice('error', 'Cursor subagent relay is not available in this chat.')); return }
    this.sending++
    this.operations = this.operations.then(async () => {
      await this.start()
      if (this.closing) return
      if (this.info.login || this.loginController) throw new Error('Log in to Cursor first (use the Log in button)')
      if (!this.readyToSend) throw new Error("Cursor couldn't start")
      if (options.permissionMode && this.active) throw new Error('Permission changes apply to the next turn; wait for this turn to finish')
      if (options.permissionMode) this.applySettings({ permissionMode: options.permissionMode })
      if (images.length > MAX_CHAT_IMAGES) throw new Error('Too many images')
      if (this.active) {
        const active = this.active
        if (options.delivery !== 'queue' && !images.length && active.run.steer) {
          const outcome = await active.run.steer(trimmed)
          if (this.closing) return
          if (outcome === 'complete_delivered') this.emitItems(this.mapper.expectUser(trimmed, [], true))
          else this.enqueue(trimmed, images, true)
        } else this.enqueue(trimmed, images, options.delivery === 'steer') // An undeliverable steer (images) stays ahead of later messages.
        return
      }
      await this.startRun(trimmed, images)
    }).catch((error) => {
      if (this.closing) return
      if (isCursorAuthError(error)) { this.authRequired(); this.enqueue(trimmed, images, true) }
      else this.emitItems(this.mapper.notice('error', `Message not sent: ${this.safeError(error)}`))
    }).finally(() => { this.sending--; if (!this.closing && !this.active) this.update({ status: 'idle' }); this.flushQueue() })
  }
  private async startRun(text: string, images: ChatImageRef[]): Promise<void> {
    const input: SDKImage[] = []
    const notes: string[] = []
    for (const image of images) {
      if (!this.spec.images) throw new Error('Chat images are unavailable')
      // A video is a file Cursor opens with its own tools.
      if (isChatVideoId(image.id)) {
        if (this.isCloud) throw new Error('Cursor cloud chats do not support local video attachments')
        notes.push(attachmentNote(image.name ?? image.id, await this.spec.images.stage(image.id, this.attachmentFolder), 'video'))
        continue
      }
      const data = await this.spec.images.read(image.id)
      const mimeType = cursorImageMime(data)
      if (!mimeType) throw new Error('Cursor supports PNG, JPEG, GIF and WebP images only')
      input.push({ data: data.toString('base64'), mimeType })
    }
    if (this.closing) return
    const agentOptions = this.agentOptions()
    const model = agentOptions.model!
    const sandboxed = !this.isCloud && Boolean(agentOptions.local?.sandboxOptions?.enabled)
    if (!this.isCloud && sandboxed && this.ranUnsandboxed) {
      this.listeners.restart.forEach((listener) => listener())
      throw new Error("Cursor's sandbox can't turn on until this chat restarts; it restarts when idle, then send this again (or switch to Full access)")
    }
    // Creating or resuming the agent takes a few seconds; show the turn as started meanwhile.
    this.update({ status: 'running' })
    if (this.stale || !this.agent) {
      const id = this.info.sessionId
      this.agent?.close()
      this.agent = undefined
      if (!this.isCloud) this.executorStarted = true
      const agent = id ? await this.sdk!.resume(id, agentOptions) : await this.sdk!.create({ ...agentOptions, name: text.trim().slice(0, 80) })
      if (this.closing) { agent.close(); return }
      this.agent = agent
      this.stale = false
      this.update({ sessionId: agent.agentId })
      if (this.isCloud) this.updateCloud(cloudInfoFromAgent(agent))
    }
    const turnNumber = ++this.turnCounter
    const turnId = `turn-${turnNumber}`
    const agent = this.agent
    this.mapper.begin(turnId)
    this.usage.beginRun()
    this.emitItems(this.mapper.expectUser(text, images))
    if (!this.isCloud && !sandboxed) this.ranUnsandboxed = true
    const run = await agent.send({ text: [text, ...notes].filter(Boolean).join('\n\n'), ...(input.length ? { images: input } : {}) }, {
      model, mode: this.info.permissionMode === 'plan' ? 'plan' : 'agent',
      onDelta: ({ update }) => {
        if (this.closing) return
        this.emitItems(this.mapper.delta(update))
        if (update.type === 'turn-ended' && update.usage && this.turnCounter === turnNumber) {
          const sessionUsage = this.usage.recordTurnDelta(update.usage)
          if (sessionUsage) this.update({ sessionUsage })
        }
      },
    })
    if (this.closing) { await run.cancel().catch(() => {}); return }
    this.active = { run, agent, turnNumber, turnId, text, images }
    if (this.isCloud) this.updateCloud(extractCloudGit(run.git))
    this.update({ status: 'running', model: model.id, ...(!this.info.title && text ? { title: text.slice(0, 80) } : {}) })
    void this.wait(this.active)
  }
  private async wait(active: ActiveRun): Promise<void> {
    let completed = false
    try {
      const result = await active.run.wait()
      if (this.closing) return
      const sessionUsage = this.usage.finishRun(result.usage)
      if (sessionUsage) this.update({ sessionUsage })
      if (this.isCloud) this.updateCloud(extractCloudGit(result.git) ?? extractCloudGit(active.run.git))
      this.emitItems(this.mapper.settle(active.turnId, result.status === 'finished' ? 'completed' : result.status === 'cancelled' ? 'interrupted' : 'failed'))
      if (result.status === 'finished') completed = true
      if (result.status === 'error') {
        if (isCursorAuthError(result)) { this.authRequired(); this.enqueue(active.text, active.images, true) }
        else this.emitItems(this.mapper.notice('error', this.safeError(result.error ?? 'Cursor run failed')))
      }
    } catch (error) {
      if (this.closing) return
      const sessionUsage = this.usage.commitInFlight()
      if (sessionUsage) this.update({ sessionUsage })
      this.emitItems(this.mapper.settle(active.turnId, 'failed'))
      if (isCursorAuthError(error)) { this.authRequired(); this.enqueue(active.text, active.images, true) }
      else this.emitItems(this.mapper.notice('error', this.safeError(error)))
    } finally {
      if (this.active === active) this.active = undefined
      if (!this.closing) {
        this.update({ status: 'idle' })
        if (completed) void this.refreshUsage(active.agent, active.turnNumber, this.usageGeneration)
        this.flushQueue()
      }
    }
  }
  private async refreshUsage(agent: CursorAgent, expectedTurn: number, expectedGeneration: number): Promise<void> {
    if (!agent.getUsage) return
    try {
      const serverUsage = await agent.getUsage()
      if (this.closing || this.agent !== agent || this.turnCounter !== expectedTurn || this.usageGeneration !== expectedGeneration) return
      const sessionUsage = this.usage.applyServerUsage(serverUsage)
      if (sessionUsage) this.update({ sessionUsage })
    } catch {
      // Usage refresh is best-effort and must never disrupt a turn.
    }
  }
  private enqueue(text: string, images: ChatImageRef[], front = false): void {
    if (this.queue.length >= MAX_QUEUED_MESSAGES) { this.emitItems(this.mapper.notice('error', 'The message queue is full.')); return }
    const entry = { id: `cursor-queued-${++this.queueCounter}`, text, ...(images.length ? { images } : {}) }
    this.setQueue(front ? [entry, ...this.queue] : [...this.queue, entry])
  }
  private setQueue(queue: ChatQueuedMessage[]): void { this.queue = queue; this.update({ queue: queue.length ? [...queue] : undefined }) }
  private flushQueue(): void {
    if (!this.queue.length || this.active || this.sending || this.interrupting || this.closing || this.info.login || this.loginController || !this.readyToSend) return
    const batch: ChatQueuedMessage[] = []
    let images = 0
    for (const entry of this.queue) {
      if (images + (entry.images?.length ?? 0) > MAX_CHAT_IMAGES) break
      images += entry.images?.length ?? 0
      batch.push(entry)
    }
    if (!batch.length) { this.emitItems(this.mapper.notice('error', 'Queued message has too many images. Remove it to continue.')); return }
    this.setQueue(this.queue.slice(batch.length))
    this.send(batch.map((entry) => entry.text).join('\n\n'), batch.flatMap((entry) => entry.images ?? []))
  }
  updateQueue(change: ChatQueueAction): void {
    if (change.action === 'steer_all') {
      const { batch, rest } = takeQueueBatch(this.queue)
      if (!batch.length) return
      this.setQueue(rest)
      this.send(batch.map((entry) => entry.text).filter(Boolean).join('\n\n'), batch.flatMap((entry) => entry.images ?? []), { delivery: 'steer' })
      return
    }
    const entry = this.queue.find((entry) => entry.id === change.id)
    if (!entry) { this.emitItems(this.mapper.notice('info', 'That queued message has already been sent.')); return }
    if (change.action === 'edit') this.setQueue(this.queue.map((value) => value === entry ? { ...value, text: change.text.trim() || value.text } : value))
    else { this.setQueue(this.queue.filter((value) => value !== entry)); if (change.action === 'steer') this.send(entry.text, entry.images, { delivery: 'steer' }) }
  }
  async interrupt(dropQueued: readonly string[] = []): Promise<void> {
    if (dropQueued.length) this.setQueue(this.queue.filter((entry) => !dropQueued.includes(entry.id)))
    this.loginController?.abort()
    this.interrupting = true
    try {
      const current = this.active
      if (current) { await current.run.cancel(); this.emitItems(this.mapper.settle(current.turnId, 'interrupted')) }
      await this.operations
      const active = this.active
      if (active && active !== current) { await active.run.cancel(); this.emitItems(this.mapper.settle(active.turnId, 'interrupted')) }
    } catch (error) { if (!this.closing) this.emitItems(this.mapper.notice('error', `Couldn't interrupt Cursor: ${this.safeError(error)}`)) }
    finally { this.interrupting = false; this.flushQueue() }
  }
  answer(_requestId: string, _answer: ChatAnswer): boolean { return false }
  async configure(change: ChatSettingsChange): Promise<void> {
    try { this.applySettings(change) } catch (error) { this.emitItems(this.mapper.notice('error', `Couldn't change Cursor settings: ${this.safeError(error)}`)) }
  }
  private applySettings(change: ChatSettingsChange): void {
    if (this.closing) throw new Error('Cursor chat is closed')
    if (change.model !== undefined && (!isModelValue(change.model) || !this.info.models?.some((model) => model.value === change.model))) throw new Error('Unknown Cursor model')
    const model = this.info.models?.find((model) => model.value === (change.model ?? this.info.selectedModel))
    if (change.effort && !model?.efforts?.includes(change.effort)) throw new Error('This Cursor model does not support that effort')
    if (change.fast && !model?.supportsFast) throw new Error('This Cursor model does not offer fast mode')
    const mode = change.permissionMode
    const prePlan = mode === 'plan' ? this.info.permissionMode === 'plan' ? this.info.prePlanPermissionMode : this.info.permissionMode as ChatSessionPermissionMode
      : mode ? undefined : this.info.prePlanPermissionMode
    if (mode) cursorPermissions(mode, prePlan)
    const permissionChanged = mode && (mode !== this.info.permissionMode || prePlan !== this.info.prePlanPermissionMode)
    const needsRestart = !this.isCloud && permissionChanged && this.ranUnsandboxed && cursorPermissions(mode, prePlan).sandboxOptions.enabled
    // The restart would drop the running turn's queue, so it waits for a quiet chat.
    if (needsRestart && (this.active || this.queue.length)) throw new Error("Cursor restarts the chat to turn its sandbox on; switch once this turn has finished and nothing is queued")
    if (!this.isCloud && permissionChanged) this.stale = true
    const effort = change.effort ?? (this.info.effort && model?.efforts?.includes(this.info.effort) ? this.info.effort : undefined)
    const fast = (change.fast ?? this.info.fast) && model?.supportsFast ? true : undefined
    this.update({ ...(change.model ? { selectedModel: change.model } : {}), effort, fast, ...(mode ? { permissionMode: mode, prePlanPermissionMode: prePlan } : {}) })
    if (needsRestart) {
      this.emitItems(this.mapper.notice('info', "Restarting this chat so Cursor's sandbox can turn on."))
      this.listeners.restart.forEach((listener) => listener())
    }
  }
  hostNotice(level: 'info' | 'error', text: string): void { this.emitItems(this.mapper.notice(level, text)) }
  searchFiles(query: string): Promise<ChatFileSearchResult> { return this.files.search(query) }
  mcp(request: ChatMcpRequest): Promise<ChatMcpResult> {
    if (this.isCloud) return Promise.resolve({ servers: [], error: 'Local MCP management is not available in Cursor cloud chats.' })
    return this.mcpController.handle(request)
  }
  private async reloadMcp(): Promise<void> {
    if (this.closing || this.isCloud || !this.agent) return
    if (this.agent.reload) await this.agent.reload()
    else this.stale = true
  }
  private handleMcpAuthChanged(server: string): void {
    if (this.closing || this.isCloud) return
    if (!this.executorStarted) return
    this.emitItems(this.mapper.notice('info', this.busy
      ? `MCP credentials updated for ${server}. Restarting this Cursor chat once it is idle so it picks them up.`
      : `MCP credentials updated for ${server}. Restarting this Cursor chat so it picks them up.`))
    if (this.authRestartTimer) clearTimeout(this.authRestartTimer)
    // Allow any in-flight mcp_result response to reach the daemon before tmux respawns this host.
    this.authRestartTimer = setTimeout(() => {
      this.authRestartTimer = undefined
      if (!this.closing) this.listeners.restart.forEach((listener) => listener())
    }, 250)
    this.authRestartTimer.unref?.()
  }
  async controlTask(_action: ChatTaskAction, _agentId: string, _toolUseId: string): Promise<void> { throw new Error('Cursor subagent controls are not available in this chat') }
  async subagentTranscript(agentId: string): Promise<ChatSubagentTranscript> {
    const found = this.mapper.subagentTranscript(agentId)
    if (found?.items.length) return { items: found.items }
    if (found?.transcriptPath) {
      try {
        const raw = await readSafeTranscriptJsonl(found.transcriptPath, this.spec.cwd, this.spec.env)
        if (raw !== null) {
          const items = parseCursorTranscriptJsonl(raw, `subagent-${agentId}`)
          if (items.length) return { items }
        }
      } catch {
        // Fall through to unavailable error below.
      }
    }
    return { items: [], error: 'No saved transcript is available for this Cursor subagent.' }
  }
  close(): void {
    if (this.closing) return
    this.closing = true
    if (this.authRestartTimer) { clearTimeout(this.authRestartTimer); this.authRestartTimer = undefined }
    this.mcpController.dispose()
    this.loginController?.abort()
    void (async () => {
      if (this.active) await this.active.run.cancel().catch(() => {})
      await this.operations
      await this.startPromise
      try { this.agent?.close() } catch { /* Best effort when the SDK is already closed. */ }
      this.update({ status: 'closed' })
      this.listeners.closed.forEach((listener) => listener())
    })()
  }
}
