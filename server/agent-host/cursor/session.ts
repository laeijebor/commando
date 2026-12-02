import { normaliseGithubUrl } from '../../git-cursor-cloud.js'
import { isCursorEnvironmentName } from '../../../shared/cursor-cloud-agents.js'
import { asideEnv, asideInstructions } from '../aside-brief.js'
import { AsideTimeline } from '../aside-timeline.js'
import { randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { AgentOptions, ModelListItem, ModelSelection, SDKImage, SettingSource } from '@cursor/sdk'
import {
  AGENT_HOST_PROTOCOL_VERSION, MAX_CHAT_IMAGES, MAX_QUEUED_MESSAGES, takeQueueBatch, attachmentNote, isChatEffort, isChatVideoId, isModelValue,
  type ChatAnswer, type ChatCommand, type ChatEffort, type ChatFileSearchResult, type ChatImageRef, type ChatItem,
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
import { cloudStreamUpdates, loadCursorSdk, type CursorAgent, type CursorCloudHistory, type CursorCloudRun, type CursorGitBranch, type CursorRun, type CursorSdk } from './sdk.js'
import { CursorUsageTracker } from './usage.js'

const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024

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

function cloudPermissions(mode: ChatSessionPermissionMode, prePlan?: ChatSessionPermissionMode): void {
  if (mode !== 'bypassPermissions' && mode !== 'plan' || prePlan && prePlan !== 'bypassPermissions') throw new Error('Cursor cloud supports only Full access (bypassPermissions) and Plan (plan) permission modes')
}
interface ActiveRun {
  run: CursorRun; agent: CursorAgent; turnNumber: number; turnId: string; text: string; images: ChatImageRef[]
  reattached?: { run: CursorCloudRun; stream: Promise<void> }
}
export class CursorChatSession implements ChatProviderSession {
  private commandList: ChatCommand[] = [...CURSOR_BUILTIN_COMMANDS]
  private commandsRead = 0
  private sdk?: CursorSdk
  private agent?: CursorAgent
  private readonly mapper = new CursorItemMapper()
  private readonly asideTimeline: AsideTimeline
  private readonly usage = new CursorUsageTracker()
  private usageGeneration = 0
  /** The folder attached videos are copied to; Cursor's agent id isn't known before its first run. */
  private readonly attachmentFolder = randomUUID()
  private readonly files: WorkspaceFileIndex
  private readonly mcpController?: CursorMcpController
  private readonly listeners: { [K in keyof ChatProviderSessionEvents]: ChatProviderSessionEvents[K][] } = { items: [], session: [], commands: [], closed: [], restart: [] }
  private info: ChatSessionInfo
  private modelItems: ModelListItem[] = []
  private startPromise?: Promise<void>
  private loginController?: AbortController
  private loginFinishing = false
  private readonly apiKey?: string
  private cloudMetadataLoaded = false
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

  constructor(private readonly spec: AgentSessionSpec, sdk?: CursorSdk, mcpCli?: CursorMcpCli | null) {
    this.asideTimeline = new AsideTimeline(spec.aside)
    if (spec.cursorCloud) cloudPermissions(spec.permissionMode, spec.prePlanPermissionMode)
    else cursorPermissions(spec.permissionMode, spec.prePlanPermissionMode)
    this.apiKey = spec.env.CURSOR_API_KEY
    this.sdk = sdk
    this.files = new WorkspaceFileIndex(spec.cwd)
    this.mcpController = spec.cursorCloud ? undefined : new CursorMcpController({
      cwd: spec.cwd,
      // The SDK forwards no per-agent env to local tool execution, so Cursor aside hook isolation is advisory.
      env: spec.aside ? asideEnv(spec.env, spec.aside.id) : spec.env,
      ...(mcpCli !== undefined ? { cli: mcpCli } : {}),
      callbacks: {
        reloadAgent: () => this.reloadMcp(),
        onAuthChanged: (server) => this.handleMcpAuthChanged(server),
      },
    })
    this.info = {
      ...(spec.aside ? { aside: spec.aside } : {}),
      paneId: spec.paneId, provider: 'cursor', cwd: spec.cwd, status: 'starting', models: [],
      hostPid: process.pid, hostVersion: AGENT_HOST_PROTOCOL_VERSION, bypassAllowed: true,
      permissionMode: spec.permissionMode, selectedModel: spec.model, effort: spec.effort, fast: spec.fast,
      prePlanPermissionMode: spec.prePlanPermissionMode, hostBuild: spec.hostBuild, resumeCommand: spec.resumeCommand,
      ...(spec.resume ? { sessionId: spec.resume } : {}),
      ...(spec.cursorCloud ? { cloud: { provider: 'cursor', ...spec.cursorCloud, ...(spec.resume ? { webUrl: `https://cursor.com/agents/${spec.resume}` } : {}) } } : {}),
    }
  }
  get paneId(): string { return this.spec.paneId }
  get commands(): ChatCommand[] { return this.commandList }
  get busy(): boolean { return Boolean(this.active || this.sending || this.queue.length || this.loginController || this.info.status === 'starting') }
  get queued(): ChatQueuedMessage[] { return [...this.queue] }
  on<K extends keyof ChatProviderSessionEvents>(event: K, listener: ChatProviderSessionEvents[K]): void { this.listeners[event].push(listener) }
  private emitItems(items: ChatItem[], replace?: true): void { items = this.asideTimeline.updates(items, Boolean(replace)); if (!this.closing && (items.length || replace)) this.listeners.items.forEach((listener) => listener(items, replace)) }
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
  snapshot(): { session: ChatSessionInfo; items: ChatItem[] } { return { session: { ...this.info }, items: this.asideTimeline.snapshot(this.mapper.list()) } }
  private agentId(id: string): void { this.update({ sessionId: id, ...(this.info.cloud ? { cloud: { ...this.info.cloud, webUrl: `https://cursor.com/agents/${id}` } } : {}) }) }
  private cloudGit(git?: CursorGitBranch): void { if (this.info.cloud && git) this.update({ cloud: { ...this.info.cloud, branch: git.branch ?? this.info.cloud.branch, prUrl: git.prUrl ?? this.info.cloud.prUrl } }) }
  setResumeCommand(command: string): void { if (this.info.resumeCommand !== command) this.update({ resumeCommand: command }) }
  private safeError(error: unknown): string {
    const message = errorText(error)
    const key = this.apiKey
    return (key ? message.split(key).join('[redacted]') : message).slice(0, 4096)
  }
  start(): Promise<void> { return this.startPromise ??= this.initialize() }
  private async initialize(): Promise<void> {
    this.emitItems([])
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
  private agentOptions(resume = false): AgentOptions {
    if (this.spec.cursorCloud) {
      const { environment, repoUrl, startingRef } = this.spec.cursorCloud
      return {
        model: this.model(),
        ...(!resume ? { cloud: {
          ...(environment ? { env: { type: 'cloud' as const, name: environment } } : { repos: [{ url: repoUrl, startingRef }] }),
          autoCreatePR: true, metadata: { commando: 'chat' },
        } } : {}),
      }
    }
    const dirs = this.spec.readableDirectories?.length
      ? [...new Set([this.spec.cwd, ...this.spec.readableDirectories])]
      : undefined
    // Local runs refuse askQuestion and fail closed on tools needing approval;
    // there is no host approval callback. This also keeps ephemeral asides non-interactive.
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
  private async loadCloudMetadata(): Promise<void> {
    if (!this.info.cloud || !this.agent || this.cloudMetadataLoaded) return
    this.cloudMetadataLoaded = true
    try {
      const details = await this.sdk!.get(this.agent.agentId)
      if (this.closing) return
      const environment = isCursorEnvironmentName(details.env?.name) ? details.env.name : this.info.cloud.environment
      const repoUrl = environment && details.repos?.[0] ? normaliseGithubUrl(details.repos[0]) : undefined
      this.update({ cloud: { ...this.info.cloud, ...(environment ? { environment } : {}), ...(repoUrl ? { repoUrl } : {}) } })
    } catch { /* Cloud metadata is optional; keep the chat usable. */ }
  }
  private async ready(): Promise<void> {
    await this.reloadModels()
    if (this.closing) return
    const id = this.info.sessionId
    if (id) {
      this.executorStarted = true
      const agent = await this.sdk!.resume(id, this.agentOptions(true))
      if (this.closing) { agent.close(); return }
      this.agent = agent
      this.agentId(agent.agentId)
    }
    if (id) void this.loadCloudMetadata()
    if (this.closing) return
    this.stale = false
    if (this.spec.resume && !this.historyLoaded) {
      this.historyLoaded = true
      let cloudHistory: CursorCloudHistory | undefined
      if (this.spec.cursorCloud) {
        this.mapper.begin('cloud-history-loading')
        this.emitItems(this.mapper.notice('info', 'Loading this Cursor cloud chat…'))
      }
      try {
        const history: CursorCloudHistory = await (this.spec.cursorCloud ? this.sdk!.cloudHistory(this.agent!.agentId) : this.sdk!.history(this.agent!.agentId, this.spec.cwd))
        if (this.closing) return
        if (this.spec.cursorCloud) cloudHistory = history
        if (this.spec.cursorCloud) this.emitItems(this.mapper.replaceTurn('cloud-history-loading', history.turns), true)
        else {
          history.turns.forEach((turn) => this.mapper.replay(turn))
          this.emitItems(this.mapper.list())
        }
        if (history.skipped) {
          if (this.spec.cursorCloud) this.mapper.begin('cloud-history-skipped')
          this.emitItems(this.mapper.notice('info', `${history.skipped} earlier Cursor turns couldn't be loaded.`))
          if (this.spec.cursorCloud) this.mapper.begin('cloud-history-ready')
        }
        this.cloudGit(history.git)
      } catch (error) {
        if (this.closing) return
        if (this.spec.cursorCloud) this.emitItems(this.mapper.replaceTurn('cloud-history-loading', []), true)
        this.emitItems(this.mapper.notice('info', `Couldn't load this chat's earlier messages: ${this.safeError(error)}`))
      }
      if (this.spec.cursorCloud) {
        const pending = new Set(cloudHistory?.skippedRunning)
        let skipped = 0
        try {
          // History can fail on an older page or conversation while the newest run is still working.
          const latest = await this.sdk!.latestCloudRun(this.agent!.agentId)
          if (this.closing) return
          const refresh = latest && (latest.status === 'running' || (cloudHistory && (pending.has(latest.id) || !cloudHistory.runIds?.includes(latest.id))))
          if (latest) pending.delete(latest.id)
          if (latest && refresh) {
            let run: CursorCloudRun | undefined
            try { run = await this.sdk!.getRun(latest.id, this.agent!.agentId) }
            catch (error) {
              if (latest.status === 'running') throw error
              skipped++
            }
            if (this.closing) return
            if (run?.status === 'running') {
              this.reattach(run)
            } else if (run && cloudHistory) {
              const runIds = cloudHistory.runIds ?? []
              const newestReadIndex = runIds.findIndex((id) => !cloudHistory.skippedRunning?.includes(id))
              const newer = newestReadIndex < 0 || runIds.indexOf(latest.id) < newestReadIndex
              if (newer) {
                // Its branch and PR may only exist now that it has finished.
                this.cloudGit(run.git?.branches[0])
                try {
                  const turns = await run.conversation()
                  if (this.closing) return
                  turns.forEach((turn) => this.mapper.replay(turn))
                  this.emitItems(this.mapper.list(), true)
                } catch {
                  if (this.closing) return
                  skipped++
                }
              } else skipped++
            }
          }
        } catch (error) {
          if (this.closing) return
          this.emitItems(this.mapper.notice('info', `Couldn't reconnect to this Cursor cloud run: ${this.safeError(error)}`))
        }
        // Flat history turns have no per-run boundaries for inserting an older recovered run.
        // Keep those runs in the skipped notice rather than appending them out of order.
        for (const id of pending) {
          try {
            const run = await this.sdk!.getRun(id, this.agent!.agentId)
            if (this.closing) return
            if (run.status !== 'running') skipped++
          } catch {
            if (this.closing) return
            skipped++
          }
        }
        if (this.closing) return
        if (skipped) {
          this.mapper.replaceTurn('cloud-history-skipped', [])
          this.mapper.notice('info', `${(cloudHistory?.skipped ?? 0) + skipped} earlier Cursor turns couldn't be loaded.`)
          this.emitItems(this.mapper.list(), true)
        }
      }
    }
    this.readyToSend = true
    this.update({ status: this.active ? 'running' : 'idle', error: undefined })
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
    this.update({ sessionId: undefined, title: undefined, error: undefined, sessionUsage: undefined })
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
    if (this.spec.cursorCloud && images.some((image) => isChatVideoId(image.id))) { this.emitItems(this.mapper.notice('error', "Cursor cloud chats don't support video attachments; the staged file is only available on this Mac.")); return }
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
    const sandboxed = agentOptions.local?.sandboxOptions?.enabled
    if (!this.spec.cursorCloud && sandboxed && this.ranUnsandboxed) {
      this.listeners.restart.forEach((listener) => listener())
      throw new Error("Cursor's sandbox can't turn on until this chat restarts; it restarts when idle, then send this again (or switch to Full access)")
    }
    // Creating or resuming the agent takes a few seconds; show the turn as started meanwhile.
    this.update({ status: 'running' })
    if (this.stale || !this.agent) {
      const id = this.info.sessionId
      this.agent?.close()
      this.agent = undefined
      this.executorStarted = true
      const agent = id ? await this.sdk!.resume(id, this.agentOptions(true)) : await this.sdk!.create({ ...agentOptions, name: text.trim().slice(0, 80) })
      if (this.closing) { agent.close(); return }
      this.agent = agent
      this.stale = false
      this.agentId(agent.agentId)
      if (this.info.cloud?.environment) void this.loadCloudMetadata()
    }
    const turnNumber = ++this.turnCounter
    const turnId = `turn-${turnNumber}`
    const agent = this.agent
    this.mapper.begin(turnId)
    this.usage.beginRun()
    this.emitItems(this.mapper.expectUser(text, images))
    if (!this.spec.cursorCloud && !sandboxed) this.ranUnsandboxed = true
    const run = await agent.send({ text: [...(this.spec.aside ? [asideInstructions(this.spec.aside.mode, this.spec.aside.ephemeral)] : []), text, ...notes].filter(Boolean).join('\n\n'), ...(input.length ? { images: input } : {}) }, {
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
    if (this.closing) { if (!this.spec.cursorCloud) await run.cancel().catch(() => {}); return }
    this.active = { run, agent, turnNumber, turnId, text, images }
    this.update({ status: 'running', model: model.id, ...(!this.info.title && text ? { title: text.slice(0, 80) } : {}) })
    void this.wait(this.active)
  }
  private reattach(run: CursorCloudRun): void {
    const active: ActiveRun = { run, agent: this.agent!, turnNumber: ++this.turnCounter, turnId: `cloud-${run.id}`, text: '', images: [] }
    active.reattached = { run, stream: Promise.resolve() }
    this.active = active
    this.emitItems(this.mapper.notice('info', 'Reconnected to a Cursor cloud run that was already working.'))
    this.mapper.begin(active.turnId)
    this.update({ status: 'running' })
    active.reattached.stream = this.consumeCloudStream(active, run)
    void this.wait(active)
  }
  private async consumeCloudStream(active: ActiveRun, run: CursorCloudRun): Promise<void> {
    const calls = new Map<string, { type: string; args?: unknown; result?: unknown }>()
    try {
      for await (const message of run.stream()) {
        if (this.closing || this.active !== active) return
        for (const update of cloudStreamUpdates(message)) {
          if ('callId' in update) {
            // Completion events can omit arguments already supplied by tool_use or tool_call.
            update.toolCall = { ...calls.get(update.callId), ...update.toolCall }
            calls.set(update.callId, update.toolCall)
          }
          this.emitItems(this.mapper.delta(update))
        }
      }
    } catch (error) {
      if (!this.closing) this.spec.log?.(`Couldn't stream Cursor cloud run: ${this.safeError(error)}`)
    }
  }
  private async wait(active: ActiveRun): Promise<void> {
    let completed = false
    try {
      let result
      for (;;) {
        if (active.reattached) await active.reattached.stream
        result = await active.run.wait()
        if (this.closing) return
        // SDK 1.0.37's two-hour client deadline has no code and does not cancel the cloud run.
        if (!this.spec.cursorCloud || result.status !== 'error' || result.error?.message !== 'Timed out waiting for the cloud run to finish.' || result.error.code !== undefined) break
        const id = string(record(active.run).id)
        if (!id) break
        const run = await this.sdk!.getRun(id, this.agent!.agentId)
        if (this.closing) return
        if (run.status !== 'running') { result = await run.wait(); break }
        // Keep the same turn and queue while renewing the client stream, with no reconnect notice.
        active.run = run
        active.reattached = { run, stream: this.consumeCloudStream(active, run) }
      }
      const sessionUsage = this.usage.finishRun(result.usage)
      if (sessionUsage) this.update({ sessionUsage })
      this.cloudGit(result.git?.branches[0])
      if (active.reattached) {
        try { this.emitItems(this.mapper.replaceTurn(active.turnId, await active.reattached.run.conversation()), true) }
        catch (error) { this.emitItems(this.mapper.notice('info', `Couldn't reload this Cursor cloud run: ${this.safeError(error)}`)) }
        if (this.closing) return
      }
      this.emitItems(this.mapper.settle(active.turnId, result.status === 'finished' ? 'completed' : result.status === 'cancelled' ? 'interrupted' : 'failed'))
      if (result.status === 'finished') completed = true
      if (result.status === 'error') {
        if (isCursorAuthError(result)) { this.authRequired(); if (!active.reattached) this.enqueue(active.text, active.images, true) }
        else this.emitItems(this.mapper.notice('error', this.safeError(result.error ?? 'Cursor run failed')))
      }
    } catch (error) {
      if (this.closing) return
      const sessionUsage = this.usage.commitInFlight()
      if (sessionUsage) this.update({ sessionUsage })
      this.emitItems(this.mapper.settle(active.turnId, 'failed'))
      if (isCursorAuthError(error)) { this.authRequired(); if (!active.reattached) this.enqueue(active.text, active.images, true) }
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
    if (mode) {
      if (this.spec.cursorCloud) cloudPermissions(mode, prePlan)
      else cursorPermissions(mode, prePlan)
    }
    const permissionChanged = mode && (mode !== this.info.permissionMode || prePlan !== this.info.prePlanPermissionMode)
    const needsRestart = !this.spec.cursorCloud && permissionChanged && this.ranUnsandboxed && cursorPermissions(mode, prePlan).sandboxOptions.enabled
    // The restart would drop the running turn's queue, so it waits for a quiet chat.
    if (needsRestart && (this.active || this.queue.length)) throw new Error("Cursor restarts the chat to turn its sandbox on; switch once this turn has finished and nothing is queued")
    if (permissionChanged && !this.spec.cursorCloud) this.stale = true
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
  mcp(request: ChatMcpRequest): Promise<ChatMcpResult> { return this.mcpController ? this.mcpController.handle(request) : Promise.resolve({ servers: [], error: "MCP servers aren't available in Cursor cloud chats" }) }
  private async reloadMcp(): Promise<void> {
    if (this.closing || !this.agent) return
    if (this.agent.reload) await this.agent.reload()
    else this.stale = true
  }
  private handleMcpAuthChanged(server: string): void {
    if (this.closing) return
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
    this.mcpController?.dispose()
    this.loginController?.abort()
    void (async () => {
      if (this.active && !this.spec.cursorCloud) await this.active.run.cancel().catch(() => {})
      await this.operations
      await this.startPromise
      try { this.agent?.close() } catch { /* Best effort when the SDK is already closed. */ }
      this.update({ status: 'closed' })
      this.listeners.closed.forEach((listener) => listener())
    })()
  }
}
