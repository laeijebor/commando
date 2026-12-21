import { asideEnv, asideInstructions } from '../aside-brief.js'
import { AsideTimeline, countTimelineMessages } from '../aside-timeline.js'
import {
  AGENT_HOST_PROTOCOL_VERSION,
  MAX_CHAT_ITEMS,
  MAX_CHAT_IMAGES,
  MAX_QUEUED_MESSAGES, takeQueueBatch,
  attachmentNote,
  isChatEffort,
  isChatVideoId,
  isModelValue,
  type ChatAnswer,
  type ChatCommand,
  type ChatFileSearchResult,
  type ChatImageRef,
  type ChatItem,
  type ChatPlanUsage,
  type ChatModelOption,
  type ChatQueueAction,
  type ChatQueuedMessage,
  type ChatSendOptions,
  type ChatSessionInfo,
  type ChatSessionPermissionMode,
  type ChatSettingsChange,
  type ChatSubagentTranscript,
  type ChatSwitchAction,
  type ChatTaskAction,
} from '../../../shared/agent-chat.js'
import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { resumeInstruction } from '../../agent-instructions.js'
import type { ChatMcpRequest, ChatMcpResult } from '../../../shared/chat-mcp.js'
import { shellQuote } from '../../agent-resume-command.js'
import { chatResumeInstruction, commandoChatInstructions } from '../commando-context.js'
import { hookNodeCommand } from '../../commando-node.js'
import { WorkspaceFileIndex } from '../file-index.js'
import type { ChatProviderSession, ChatProviderSessionEvents, ChatProviderTui } from '../provider.js'
import { applyCodexRateLimits } from '../plan-usage.js'
import { codexHomeOf } from '../../codex-home.js'
import { hasInitialTurn, type AgentSessionSpec } from '../session.js'
import { CodexRpcClient, type CodexTransport } from './client.js'
import { RpcError } from '../rpc-client.js'
import { codexSandboxWritableDirs, syncCodexHookRules } from './hook-rules.js'
import { CODEX_COMPACTING, codexBuiltinCommand, codexCommands, codexSkillInputs, codexSkills, type CodexBuiltinCommand, type CodexSkill } from './commands.js'
import { codexCompactConfig, codexContextUsage, type CodexCompactConfig } from './context.js'
import { CodexItemMapper } from './items.js'
import { CodexMcp, codexMcpCli } from './mcp.js'
import { findShell, runningShells } from './shells.js'
import { CodexSubagentThreads, codexRelayPrompt, codexStopNote, interleaveSubagentItems, lastTurnChange, readSubagentTranscript } from './subagents.js'
import { codexCollaborationMode, codexPermissions, codexTuiPermissionFlags } from './modes.js'
import { CODEX_REQUESTS, codexDismissal, codexReply, codexRequestFields, isElicitation } from './requests.js'
import {
  list,
  parseThread,
  record,
  requestKey,
  rpcId,
  string,
  type AdditionalContext,
  type CodexTurn,
  type RpcNotification,
  type RpcRequest,
  type UserInput,
} from './protocol.js'

/** Codex's id for the standard (not fast) service tier. */
export const STANDARD_TIER = 'default'
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
/** Codex took no input: the running turn is a /compact (or review), or it just ended and `turn/completed` is still on its way. */
const steerRefused = (error: unknown) => error instanceof RpcError
  && ('activeTurnNotSteerable' in record(error.data?.codexErrorInfo) || error.message === 'no active turn to steer')
export { codexPermissions } from './modes.js'
export function codexTuiSwitchCommand(
  spec: Pick<AgentSessionSpec, 'model' | 'effort' | 'permissionMode' | 'cwd'> & { serviceTier?: string },
  executable: string,
  launcher: string,
  threadId: string,
  returnFlags: readonly string[],
): string {
  const tui = [
    executable, 'resume', '--no-daemon',
    ...(spec.model ? ['--model', spec.model] : []),
    ...(spec.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(spec.effort)}`] : []),
    ...(spec.serviceTier ? ['-c', `service_tier=${JSON.stringify(spec.serviceTier)}`] : []),
    ...codexTuiPermissionFlags(spec.permissionMode, spec.cwd), threadId,
  ].map(shellQuote).join(' ')
  // The existing return flag is a backwards-compatible host flag, shared by both providers.
  const back = ['exec', ...[launcher, 'codex', ...returnFlags, '--resume', threadId, '--from-claude-code'].map(shellQuote)].join(' ')
  return `exec /bin/bash -c ${shellQuote(`set -m; ${tui}; ${back}`)}`
}
/** The service tier a model lists as "Fast" (`priority` today), which fast mode runs on. */
export function codexFastTier(value: unknown): string | undefined {
  const tiers = list(record(value).serviceTiers).map(record)
  return string(tiers.find((tier) => string(tier.id) && /^fast$/i.test(string(tier.name) ?? ''))?.id)
}
/** Every Codex model offers auto mode: the auto-review subagent judges requests, whatever model does the work. */
export function codexModels(value: unknown): ChatModelOption[] {
  return list(value).flatMap((value) => {
    const model = record(value)
    if (model.hidden === true || !isModelValue(model.model) || !string(model.displayName)) return []
    const efforts = list(model.supportedReasoningEfforts).flatMap((value) => {
      const effort = record(value).reasoningEffort
      return isChatEffort(effort) ? [effort] : []
    })
    return [{ value: model.model, resolvedModel: model.model, displayName: model.displayName as string, description: string(model.description), efforts,
      supportsAutoMode: true, ...(codexFastTier(model) ? { supportsFast: true } : {}) }]
  })
}

/**
 * The Commando context a Codex chat sends with every turn: what the Claude hooks add at session
 * start and on each prompt. Codex keeps the set per thread, across resume, fork and compaction,
 * and records a fragment again only when its text changes, so sending it each turn costs nothing.
 * Omitting a key drops it from later turns; what was already said stays in the history.
 */
export function codexTurnContext({ instructions, resume, notices = [] }: { instructions: string; resume: string; notices?: readonly string[] }): AdditionalContext {
  return {
    commando: { kind: 'application', value: instructions },
    commando_resume: { kind: 'application', value: resume },
    ...(notices.length ? { commando_dismissed_asks: { kind: 'application', value: notices.join('\n') } } : {}),
  }
}
/**
 * An aside's own instructions, in the same per-thread set, so the user's developer_instructions
 * from config.toml stay in place (thread developerInstructions would replace them). Replacing the
 * set drops the main conversation's keys for later turns; what it already said stays in the history.
 */
export function codexAsideContext(instructions: string): AdditionalContext {
  return { commando_aside: { kind: 'application', value: instructions } }
}

function hostNodePath(): string {
  try { return realpathSync(process.execPath) } catch { return process.execPath }
}

export class CodexChatSession implements ChatProviderSession {
  readonly tui: ChatProviderTui
  private readonly client: CodexTransport
  private readonly mapper: CodexItemMapper
  private readonly files: WorkspaceFileIndex
  private readonly mcpServers: CodexMcp
  /** Sub-agents' threads: their items nest under their cards. */
  private readonly subagents: CodexSubagentThreads
  private readonly listeners: { [K in keyof ChatProviderSessionEvents]: ChatProviderSessionEvents[K][] } = { items: [], session: [], commands: [], closed: [], restart: [] }
  private readonly readyListeners: (() => void)[] = []
  private readonly pending = new Map<string, RpcRequest>()
  /** Each fast-capable model's fast service tier. */
  private readonly fastTiers = new Map<string, string>()
  private info: ChatSessionInfo
  private startPromise?: Promise<void>
  private lastCompletedTurn?: string
  private readonly completedForkTurns = new Set<string>()
  private readonly asideTimeline: AsideTimeline
  private activeTurn?: string
  private readonly endedTurns = new Set<string>()
  private sending = 0
  private operations = Promise.resolve()
  private queue: ChatQueuedMessage[] = []
  private queueCounter = 0
  private closing = false
  /** When the rate limits were last read; turns closer together than a minute rely on Codex's pushed updates. */
  private planUsageReadAt = 0
  /** Updates pushed while each read awaits its answer; they are re-applied over the read's older figures. */
  private readonly pushedDuringReads = new Set<unknown[]>()
  private closed = false
  private interrupting = false
  /** The pane instructions for a main chat; an aside gets its aside instructions instead. */
  private instructions: string
  /** The `/` menu, once Codex has started; skills come from `skills/list`. */
  private commandList: ChatCommand[] | null = null
  private skills: CodexSkill[] = []
  private skillsRead = 0
  private compactConfig: CodexCompactConfig = {}
  /** The Node binary running this host, by its real path: the pane CLIs run with it, and the hook rules name it. */
  private readonly nodePath = hostNodePath()
  /** The app-server's environment, when this session spawns it (rather than a test's transport). */
  private readonly serverEnv?: Record<string, string | undefined>

  constructor(private readonly spec: AgentSessionSpec, client?: CodexTransport, executable = 'codex') {
    this.asideTimeline = new AsideTimeline(spec.aside)
    codexPermissions(spec.permissionMode, spec.cwd)
    this.instructions = this.commandoInstructions()
    if (!client) this.serverEnv = { ...(spec.aside ? asideEnv(spec.env, spec.aside.id) : spec.env), ...(!spec.aside && spec.resumeCommand ? { COMMANDO_CHAT_RESUME: spec.resumeCommand } : {}) }
    this.client = client ?? new CodexRpcClient({ cwd: spec.cwd, env: this.serverEnv, executable, log: spec.log })
    const imageForPath = (path: string) => {
      const image = spec.images?.stagedImage(path)
      return image ? { id: image.id } : undefined
    }
    this.mapper = new CodexItemMapper(Date.now, imageForPath)
    this.subagents = new CodexSubagentThreads(this.mapper, (parent) => new CodexItemMapper(Date.now, imageForPath, parent))
    this.files = new WorkspaceFileIndex(spec.cwd)
    const codexHome = codexHomeOf(spec.env)
    this.info = {
      ...(spec.aside ? { aside: spec.aside } : {}),
      paneId: spec.paneId,
      provider: 'codex',
      cwd: spec.cwd,
      status: 'starting',
      hostPid: process.pid,
      hostVersion: AGENT_HOST_PROTOCOL_VERSION,
      ...(spec.resume ? { sessionId: spec.resume } : {}),
      permissionMode: spec.permissionMode === 'acceptEdits' ? 'default' : spec.permissionMode,
      // Unlike Claude Code, which needs bypass allowed when it starts, Codex takes its sandbox and
      // approval policy on every turn, so any chat but a read-only one may switch to Full access.
      bypassAllowed: !spec.readOnly,
      ...(spec.model ? { selectedModel: spec.model } : {}),
      ...(spec.effort ? { effort: spec.effort } : {}),
      ...(spec.fast ? { fast: true } : {}),
      ...(spec.prePlanPermissionMode ? { prePlanPermissionMode: spec.prePlanPermissionMode } : {}),
      ...(spec.hostBuild ? { hostBuild: spec.hostBuild } : {}),
      ...(spec.resumeCommand ? { resumeCommand: spec.resumeCommand } : {}),
      ...(codexHome ? { codexHome } : {}),
    }
    this.client.onNotification((message) => this.notification(message))
    this.client.onRequest((request) => this.serverRequest(request))
    this.client.onClose((error) => this.finish(error))
    this.mcpServers = new CodexMcp({ client: this.client, cwd: spec.cwd, threadId: () => this.info.status === 'starting' ? undefined : this.info.sessionId, cli: codexMcpCli(executable, spec.cwd, spec.env), log: spec.log })
    this.client.onNotification((message) => this.mcpServers.notification(message))
    this.tui = {
      label: 'Codex TUI',
      env: {
        ...(spec.env.CODEX_HOME ? { CODEX_HOME: spec.env.CODEX_HOME } : {}),
        ...(spec.resumeCommand ? { COMMANDO_CHAT_RESUME: spec.resumeCommand } : {}),
      },
      onReady: (listener) => this.readyListeners.push(listener),
      requestSwitch: (action) => this.requestSwitch(action),
      command: (launcher, flags, id) => {
        if (!launcher || !id) throw new Error('Switching to Codex TUI needs the launcher and a thread id')
        return codexTuiSwitchCommand({
          cwd: spec.cwd, model: this.info.selectedModel, effort: this.info.effort, serviceTier: this.tuiServiceTier(),
          permissionMode: this.info.permissionMode as ChatSessionPermissionMode,
        }, executable, launcher, id, flags)
      },
      handOver: () => { this.setQueue([]); this.close() },
      endSwitch: (notice) => this.endSwitch(notice),
    }
  }
  get paneId(): string { return this.spec.paneId }
  get commands(): ChatCommand[] | null { return this.commandList }
  get busy(): boolean { return Boolean(this.activeTurn || this.sending || this.pending.size || this.queue.length || this.info.status === 'starting') }
  get queued(): ChatQueuedMessage[] { return [...this.queue] }
  on<K extends keyof ChatProviderSessionEvents>(event: K, listener: ChatProviderSessionEvents[K]): void { this.listeners[event].push(listener) }
  private emitItems(items: ChatItem[], replace?: true): void {
    this.subagents.track(items)
    items = this.asideTimeline.updates(items, replace)
    if (items.length || replace) this.listeners.items.forEach((listener) => listener(items, replace))
  }
  private update(change: Partial<ChatSessionInfo>): void { this.info = { ...this.info, ...change }; this.listeners.session.forEach((listener) => listener(this.info)) }
  snapshot(): { session: ChatSessionInfo; items: ChatItem[] } { return { session: { ...this.info }, items: this.asideTimeline.snapshot(interleaveSubagentItems(this.mapper.list(), this.subagents.list())) } }
  setResumeCommand(command: string): void { this.tui.env.COMMANDO_CHAT_RESUME = command; if (this.info.resumeCommand !== command) this.update({ resumeCommand: command }) }
  forkPoint(itemId?: string) {
    const items = this.mapper.list()
    const item = itemId ? items.find((entry) => entry.id === itemId) : undefined
    const at = itemId ? item && this.completedForkTurns.has(item.turnId) ? item.turnId : undefined : this.lastCompletedTurn
    const anchor = itemId ?? items.filter((entry) => entry.turnId === at && !entry.parentToolUseId).at(-1)?.id
    return this.info.sessionId && at ? { sessionId: this.info.sessionId, at, ...(anchor ? { itemId: anchor } : {}) } : null
  }
  start(): Promise<void> { return this.startPromise ??= this.initialize() }
  /**
   * Before Codex loads its rules: let the pane CLIs the instructions name (same HOME) reach the
   * daemon from a workspace-write sandbox. A failure only costs those CLIs their sandbox exemption.
   */
  /** The pane CLIs run with Commando's Node link once it exists: the path the hook rules name. */
  private commandoInstructions(): string {
    const home = this.spec.env.HOME || homedir()
    return this.spec.aside ? asideInstructions(this.spec.aside.mode, this.spec.aside.ephemeral) : commandoChatInstructions(home, hookNodeCommand('codex', home))
  }
  private async syncHookRules(): Promise<void> {
    const env = this.serverEnv
    const codexHome = env && codexHomeOf(env)
    if (!codexHome) return
    try {
      const result = await syncCodexHookRules({ codexHome, home: this.spec.env.HOME || homedir(), nodePath: this.nodePath, writableDirs: codexSandboxWritableDirs(this.spec.cwd, env.TMPDIR || tmpdir()) })
      if (result.action === 'skipped') this.spec.log?.(`Commando's Codex rules not written: ${result.reason}`)
      // The first sync may have just made Commando's Node link.
      this.instructions = this.commandoInstructions()
    } catch (error) {
      this.spec.log?.(`Couldn't update Commando's Codex rules: ${errorText(error)}`)
    }
  }
  private async initialize(): Promise<void> {
    this.emitItems([])
    try {
      await this.syncHookRules()
      await this.client.start()
      void this.readPlanUsage()
      void this.readCompactConfig()
      const models: ChatModelOption[] = []
      let cursor: string | undefined
      const cursors = new Set<string>()
      do {
        const result = record(await this.client.request('model/list', { ...(cursor ? { cursor } : {}), limit: 100 }))
        models.push(...codexModels(result.data))
        for (const model of list(result.data)) {
          const tier = codexFastTier(model)
          if (tier && isModelValue(record(model).model)) this.fastTiers.set(record(model).model as string, tier)
        }
        cursor = string(result.nextCursor)
        if (cursor && cursors.has(cursor)) throw new Error('Codex repeated a model cursor')
        if (cursor) cursors.add(cursor)
      } while (cursor)
      this.update({ models })
      const settings = this.threadSettings()
      const response = record(await (this.spec.fork ? this.client.request('thread/fork', { threadId: this.spec.fork.sessionId, ...(this.spec.fork.at ? { lastTurnId: this.spec.fork.at } : {}), ...settings }) : this.spec.resume ? this.client.request('thread/resume', { threadId: this.spec.resume, ...settings }) : this.client.request('thread/start', settings)))
      const thread = parseThread(response.thread)
      if (this.closing) return
      const runningModel = this.info.selectedModel ?? string(response.model)
      this.update({ sessionId: thread.id, model: string(response.model), selectedModel: runningModel,
        ...(isChatEffort(response.reasoningEffort) && !this.info.effort ? { effort: response.reasoningEffort } : {}),
        // A new thread on a fast tier from Codex's config shows as fast mode, so turns keep it. A resumed
        // thread reports the tier of its last turn, which an unsent fast-off pick (no --fast) overrides.
        ...(!this.spec.resume && runningModel && response.serviceTier && response.serviceTier === this.fastTiers.get(runningModel) ? { fast: true } : {}),
        title: thread.name || thread.preview || undefined })
      if (this.spec.resume || this.spec.fork) {
        if (thread.historyMode === 'paginated') {
          let cursor: string | undefined
          const seen = new Set<string>()
          const history: CodexTurn[] = []
          // Count with a separate mapper so reverse-order traversal cannot change
          // the session mapper's notice ids or current turn.
          const counter = new CodexItemMapper()
          let itemCount = 0
          do {
            const page = record(await this.client.request('thread/turns/list', { threadId: thread.id, ...(cursor ? { cursor } : {}), limit: 100, sortDirection: 'desc', itemsView: 'full' }))
            if (this.closing) return
            const turns = parseThread({ id: thread.id, turns: page.data }).turns
            for (const turn of turns) {
              history.push(turn)
              counter.replay(turn)
              itemCount = counter.list().length
              if (itemCount >= MAX_CHAT_ITEMS) break
            }
            cursor = string(page.nextCursor)
            if (cursor && seen.has(cursor)) throw new Error('Codex repeated a history cursor')
            if (cursor) seen.add(cursor)
          } while (cursor && itemCount < MAX_CHAT_ITEMS && !this.closing)
          if (this.closing) return
          const ordered = history.reverse()
          this.replay(ordered)
        } else {
          // Fork/resume can return inline turns; older servers require a separate read.
          const history = thread.turns.length ? thread : parseThread(record(await this.client.request('thread/read', { threadId: thread.id, includeTurns: true })).thread)
          this.replay(history.turns)
          if (history.name) this.update({ title: history.name })
        }
      }
      if (this.closing) return
      if (this.spec.resume || this.spec.fork) void this.refreshReplayedSubagents()
      this.setCommands(codexCommands(this.skills))
      void this.loadSkills()
      this.update({ status: this.activeTurn ? 'running' : 'idle' })
      if (this.spec.returnedFromClaudeCode) this.emitItems(this.mapper.notice('info', 'Returned from Codex TUI'))
      this.switchReady()
      if (hasInitialTurn(this.spec)) this.send(this.spec.initialPrompt ?? '', this.spec.initialImages)
    } catch (error) {
      if (!this.closing) { this.emitItems(this.mapper.notice('error', `Couldn't start Codex: ${errorText(error)}`)); this.update({ status: 'error', error: errorText(error) }) }
      this.close()
    }
  }
  /** What a new thread starts with: at launch, and again on /clear. */
  private threadSettings() {
    const { sandbox, approvalPolicy, approvalsReviewer } = codexPermissions(this.spec.readOnly ? 'plan' : this.info.permissionMode as ChatSessionPermissionMode, this.spec.cwd)
    return { cwd: this.spec.cwd, sandbox, approvalPolicy, approvalsReviewer, ...(this.info.selectedModel ? { model: this.info.selectedModel } : {}) }
  }
  private setCommands(commands: ChatCommand[]): void {
    this.commandList = commands
    this.listeners.commands.forEach((listener) => listener(commands))
  }
  /**
   * Lists Codex's skills for the `/` menu; `skills/changed` asks for a fresh list. Codex
   * caches the list and doesn't see every new skill folder, so each finished turn rescans.
   */
  private async loadSkills(forceReload = false): Promise<void> {
    const read = ++this.skillsRead
    try {
      const skills = codexSkills(await this.client.request('skills/list', { cwds: [this.spec.cwd], ...(forceReload ? { forceReload } : {}) }))
      if (this.closing || read !== this.skillsRead) return
      this.skills = skills
      this.setCommands(codexCommands(skills))
    } catch (error) {
      if (!this.closing) this.spec.log?.(`Couldn't list Codex skills: ${errorText(error)}`)
    }
  }
  /** Codex's auto-compact limit settings, for the context meter's threshold. */
  private async readCompactConfig(): Promise<void> {
    try {
      this.compactConfig = codexCompactConfig(await this.client.request('config/read', { cwd: this.spec.cwd }))
    } catch (error) {
      if (!this.closing) this.spec.log?.(`Couldn't read Codex's config: ${errorText(error)}`)
    }
  }
  private replay(history: CodexTurn[]): void {
    for (const turn of history) if (turn.status === 'completed') this.completedForkTurns.add(turn.id)
    this.lastCompletedTurn = [...history].reverse().find((turn) => turn.status === 'completed')?.id
    const visible = this.asideTimeline.cut(history, (turn) => turn.id, (hidden) => {
      const counter = new CodexItemMapper()
      return countTimelineMessages(hidden.flatMap((turn) => counter.replay(turn)))
    })
    this.emitItems(visible.flatMap((turn) => this.mapper.replay(turn)))
  }
  send(text: string, images: ChatImageRef[] = [], options: ChatSendOptions = {}): void {
    const trimmed = text.trim()
    if (!trimmed && !images.length) return
    if (this.closing || this.info.claudeCodeSwitch) { this.emitItems(this.mapper.notice('error', 'The chat is closed or switching to Codex TUI; this message was not sent.')); return }
    const relay = options.relayTo
    const command = images.length || relay ? undefined : codexBuiltinCommand(trimmed)
    // A queued command waits its turn like any message, then runs on its own.
    if (command && !(options.delivery === 'queue' && (this.activeTurn || this.sending))) { this.runCommand(command); return }
    if (options.delivery === 'queue' && (this.activeTurn || this.sending)) { this.enqueue(trimmed, images, relay); return }
    this.sending++
    this.operations = this.operations.then(async () => {
      await this.start()
      if (this.closing) return
      const threadId = this.info.sessionId
      if (!threadId) throw new Error('Codex has no thread id')
      if (images.length > MAX_CHAT_IMAGES) throw new Error('Too many images')
      const files: UserInput[] = []
      const notes: string[] = []
      for (const image of images) {
        if (!this.spec.images) throw new Error('Chat images are unavailable')
        const path = await this.spec.images.stage(image.id, threadId)
        // Codex takes images; a video is a file it opens with its own tools.
        if (isChatVideoId(image.id)) notes.push(attachmentNote(image.name ?? image.id, path, 'video'))
        else files.push({ type: 'localImage', path })
      }
      // A relay goes to main Codex, which forwards it: Codex takes no user turns on a sub-agent's thread.
      const prompt = [relay ? codexRelayPrompt(trimmed, relay) : trimmed, ...notes].filter(Boolean).join('\n\n')
      // Named skills go beside the text, as the Codex TUI sends them.
      const input: UserInput[] = [...(prompt ? [{ type: 'text', text: prompt, text_elements: [] } as UserInput] : []), ...(relay ? [] : codexSkillInputs(trimmed, this.skills)), ...files]
      const active = this.activeTurn
      // A compaction Codex hasn't named a turn for can't be steered: the message waits for the next turn.
      if (active === CODEX_COMPACTING) { this.enqueue(trimmed, images, relay); return }
      if (active && options.permissionMode) throw new Error('Permission changes apply to the next turn; wait for this turn to finish')
      if (options.permissionMode) this.applySettings({ permissionMode: options.permissionMode })
      this.mapper.expectUser(trimmed, images, Boolean(active))
      try {
        if (active) {
          try {
            await this.client.request('turn/steer', { threadId, expectedTurnId: active, input })
          } catch (error) {
            if (this.closing) throw error
            // The message waits for this turn to complete and starts the next one, instead of being lost.
            if (this.activeTurn === active && steerRefused(error)) {
              this.mapper.forgetUser(trimmed)
              this.enqueue(trimmed, images, relay)
              return
            }
            if (this.activeTurn === active) throw error
            // Completion can race with steer. Keep the same text and staged images.
            this.mapper.forgetUser(trimmed)
            this.mapper.expectUser(trimmed, images, false)
            await this.startTurn(threadId, input)
          }
        } else await this.startTurn(threadId, input)
        if (!this.info.title && trimmed) this.update({ title: trimmed.slice(0, 80) })
      } catch (error) { this.mapper.forgetUser(trimmed); throw error }
    }).catch((error) => {
      if (!this.closing) { this.emitItems(this.mapper.notice('error', `Message not sent: ${errorText(error)}`)); if (!this.activeTurn) this.update({ status: 'idle' }) }
    }).finally(() => { this.sending--; this.switchReady(); this.flushQueue() })
  }
  private async startTurn(threadId: string, input: UserInput[]): Promise<void> {
    const { sandboxPolicy, approvalPolicy, approvalsReviewer } = codexPermissions(this.spec.readOnly ? 'plan' : this.info.permissionMode as ChatSessionPermissionMode, this.spec.cwd)
    const model = this.info.selectedModel
    const effort = this.info.effort ?? null
    // Asides answer questions, so only the main chat plans.
    const modeModel = model ?? this.info.model
    const collaborationMode = modeModel ? codexCollaborationMode(!this.spec.aside && this.info.permissionMode === 'plan', modeModel, effort) : undefined
    this.update({ status: 'running' })
    const additionalContext = await this.turnContext(threadId)
    const result = record(await this.client.request('turn/start', {
      threadId, input, approvalPolicy, approvalsReviewer, sandboxPolicy,
      additionalContext, ...(collaborationMode ? { collaborationMode } : {}),
      // Null puts a thread that ran fast back on the standard tier.
      ...(model ? { model } : {}), effort, serviceTier: this.serviceTier() ?? null,
    }))
    const turnId = string(record(result.turn).id)
    if (!turnId) throw new Error('Codex returned a turn without an id')
    if (!this.endedTurns.has(turnId)) this.activeTurn = turnId
    this.update({ model })
  }
  private async turnContext(threadId: string): Promise<AdditionalContext> {
    // Asides get no pane context of their own, as Claude asides skip Commando's hooks.
    if (this.spec.aside) return codexAsideContext(this.instructions)
    const notices = await this.spec.askNotices?.().catch(() => []) ?? []
    const resume = this.info.resumeCommand ? chatResumeInstruction(this.info.resumeCommand, threadId) : resumeInstruction(`codex resume ${threadId}`)
    return codexTurnContext({ instructions: this.instructions, resume, notices })
  }
  /** /clear, /compact and /rename, which Codex's app-server runs as methods rather than prompts. */
  private runCommand({ name, args }: CodexBuiltinCommand): void {
    if (this.activeTurn || this.sending || this.pending.size) {
      this.emitItems(this.mapper.notice('error', `Finish or stop the current turn before running /${name}.`))
      return
    }
    this.sending++
    this.operations = this.operations.then(async () => {
      await this.start()
      if (this.closing) return
      const threadId = this.info.sessionId
      if (!threadId) throw new Error('Codex has no thread id')
      if (name === 'clear') await this.clearThread(threadId)
      else if (name === 'compact') await this.compactThread(threadId, args)
      else {
        if (!args) throw new Error('Name the conversation, as in /rename Release notes')
        await this.client.request('thread/name/set', { threadId, name: args.slice(0, 200) })
        this.update({ title: args.slice(0, 200) })
      }
    }).catch((error) => {
      if (this.closing) return
      this.emitItems(this.mapper.notice('error', `Couldn't run /${name}: ${errorText(error)}`))
      if (this.activeTurn === CODEX_COMPACTING) this.activeTurn = undefined
      if (!this.activeTurn) this.update({ status: 'idle' })
    }).finally(() => { this.sending--; this.switchReady(); this.flushQueue() })
  }
  /** Starts a new thread on the same settings; the chat shows it from empty, as Claude's /clear does. */
  private async clearThread(previous: string): Promise<void> {
    // Codex reads its rules for the new thread, and another chat may have rewritten them since.
    await this.syncHookRules()
    const response = record(await this.client.request('thread/start', this.threadSettings()))
    const thread = parseThread(response.thread)
    if (this.closing) return
    this.mapper.clear()
    this.subagents.clear()
    this.lastCompletedTurn = undefined
    this.completedForkTurns.clear()
    this.endedTurns.clear()
    this.update({ sessionId: thread.id, title: undefined, contextUsage: undefined, ...(string(response.model) ? { model: string(response.model) } : {}) })
    this.emitItems(this.mapper.notice('info', 'Context cleared: Codex starts a new conversation from here'), true)
    // The old thread's events are ignored from here; stop Codex sending them.
    this.client.request('thread/unsubscribe', { threadId: previous }).catch((error) => this.spec.log?.(`Couldn't unsubscribe from the cleared Codex thread: ${errorText(error)}`))
  }
  private compactionEnded(): void {
    if (this.activeTurn !== CODEX_COMPACTING) return
    this.activeTurn = undefined
    this.update({ status: this.pending.size ? 'waiting' : 'idle' })
    this.switchReady()
    this.flushQueue()
  }
  /** The compaction runs as a turn of its own; until Codex names it, the chat counts as busy. */
  private async compactThread(threadId: string, instructions: string): Promise<void> {
    this.activeTurn ??= CODEX_COMPACTING
    this.update({ status: 'running' })
    await this.client.request('thread/compact/start', { threadId })
    if (instructions) this.emitItems(this.mapper.notice('info', `Codex compacts without custom instructions, so "${instructions.slice(0, 200)}" was not used.`))
  }
  updateQueue(change: ChatQueueAction): void {
    // Nothing can be steered into a compaction Codex hasn't named a turn for; the queue goes out after it.
    if (this.activeTurn === CODEX_COMPACTING && (change.action === 'steer_all' ? this.queue.length : change.action === 'steer' && this.queue.some((entry) => entry.id === change.id))) {
      this.emitItems(this.mapper.notice('info', "Codex is compacting the conversation; queued messages go out when it's done."))
      return
    }
    if (change.action === 'steer_all') {
      // A queued command can't be steered into a turn: steer what is ahead of it, and it runs after.
      const command = this.queue.findIndex((entry) => this.queuedCommand(entry))
      // A relay goes alone, so main reads its forwarding instructions on their own.
      const relay = this.queue.findIndex((entry) => entry.relayTo)
      if (relay === 0) {
        const [entry] = this.queue
        this.setQueue(this.queue.slice(1))
        this.send(entry!.text, entry!.images, { delivery: 'steer', relayTo: entry!.relayTo })
        return
      }
      const end = Math.min(...[command, relay].filter((index) => index >= 0), this.queue.length)
      const { batch } = takeQueueBatch(this.queue.slice(0, end))
      if (!batch.length) { if (command === 0) this.refuseSteer(this.queue[0]!); return }
      this.setQueue(this.queue.slice(batch.length))
      this.send(batch.map((entry) => entry.text).filter(Boolean).join('\n\n'), batch.flatMap((entry) => entry.images ?? []), { delivery: 'steer' })
      return
    }
    const entry = this.queue.find((entry) => entry.id === change.id)
    if (!entry) { this.emitItems(this.mapper.notice('info', 'That queued message has already been sent.')); return }
    if (change.action === 'edit') this.setQueue(this.queue.map((value) => value === entry ? { ...value, text: change.text.trim() || value.text } : value))
    else if (change.action === 'steer' && this.queuedCommand(entry) && (this.activeTurn || this.sending)) this.refuseSteer(entry)
    else { this.setQueue(this.queue.filter((value) => value !== entry)); if (change.action === 'steer') this.send(entry.text, entry.images, { delivery: 'steer', ...(entry.relayTo ? { relayTo: entry.relayTo } : {}) }) }
  }
  private enqueue(text: string, images: ChatImageRef[], relayTo?: ChatSendOptions['relayTo']): void {
    if (this.queue.length >= MAX_QUEUED_MESSAGES) { this.emitItems(this.mapper.notice('error', 'The message queue is full.')); return }
    this.setQueue([...this.queue, { id: `codex-queued-${++this.queueCounter}`, text, ...(images.length ? { images } : {}), ...(relayTo ? { relayTo } : {}) }])
  }
  private queuedCommand(entry: ChatQueuedMessage): boolean { return !entry.relayTo && !entry.images?.length && Boolean(codexBuiltinCommand(entry.text)) }
  private refuseSteer(entry: ChatQueuedMessage): void {
    this.emitItems(this.mapper.notice('info', `${entry.text.split(/\s/)[0]} can't join the running turn; it stays queued and runs when the turn ends.`))
  }
  private setQueue(queue: ChatQueuedMessage[]): void { this.queue = queue; this.update({ queue: queue.length ? [...queue] : undefined }) }
  private flushQueue(): void {
    if (!this.queue.length || this.activeTurn || this.sending || this.pending.size || this.interrupting || this.closing || this.info.claudeCodeSwitch) return
    const batch: ChatQueuedMessage[] = []
    let images = 0
    for (const entry of this.queue) {
      // A command or a relay never joins a batch: it goes alone, after the messages ahead of it.
      const alone = Boolean(entry.relayTo) || this.queuedCommand(entry)
      if (alone && batch.length) break
      if (images + (entry.images?.length ?? 0) > MAX_CHAT_IMAGES) break
      images += entry.images?.length ?? 0
      batch.push(entry)
      if (alone) break
    }
    if (!batch.length) { this.emitItems(this.mapper.notice('error', 'Queued message has too many images. Remove it to continue.')); return }
    this.setQueue(this.queue.slice(batch.length))
    const relayTo = batch[0]!.relayTo
    this.send(batch.map((entry) => entry.text).join('\n\n'), batch.flatMap((entry) => entry.images ?? []), relayTo ? { relayTo } : {})
  }
  async interrupt(dropQueued: readonly string[] = []): Promise<void> {
    if (dropQueued.length) this.setQueue(this.queue.filter((entry) => !dropQueued.includes(entry.id)))
    this.interrupting = true
    try {
      // A turn/start may still be on its way; interrupt the turn it actually creates.
      await this.operations
      this.cancelRequests('Interrupted')
      const turnId = this.activeTurn
      // Codex hasn't named the compaction's turn yet, so there is nothing to interrupt.
      if (turnId === CODEX_COMPACTING) this.compactionEnded()
      else if (turnId && this.info.sessionId) {
        await this.client.request('turn/interrupt', { threadId: this.info.sessionId, turnId })
        this.emitItems(this.mapper.settle(turnId, 'interrupted'))
        // turn/completed owns the transition to idle, so no queued work starts too soon.
      }
    } catch (error) { if (!this.closing) this.emitItems(this.mapper.notice('error', `Couldn't interrupt Codex: ${errorText(error)}`)) }
    finally { this.interrupting = false; this.switchReady(); this.flushQueue() }
  }
  answer(key: string, answer: ChatAnswer): boolean {
    const request = this.pending.get(key)
    const reply = request && codexReply(request, answer)
    if (!request || !reply) return false
    try { this.client.respond(request.id, reply.result) } catch { return false }
    this.pending.delete(key)
    // Only the reply carries a secret answer; the chat keeps it hidden.
    this.emitItems([...this.mapper.resolveRequest(key, reply.stored), ...(reply.notice ? this.mapper.notice('error', reply.notice) : [])])
    this.update({ status: this.pending.size ? 'waiting' : this.activeTurn ? 'running' : 'idle' })
    this.switchReady()
    // A sub-agent's request can outlast main's turn and hold the queue.
    this.flushQueue()
    return true
  }
  private serverRequest(request: RpcRequest): boolean {
    if (!CODEX_REQUESTS.has(request.method)) return false
    const params = record(request.params)
    // An MCP elicitation belongs to the thread, and to a turn only when Codex can tell which.
    if (this.closing || !this.info.sessionId || !string(params.threadId) || !isElicitation(request) && (!string(params.turnId) || !string(params.itemId))) {
      this.client.reject(request.id, -32602, 'Invalid or inactive thread request')
      return true
    }
    // As Claude's quick answers deny every approval, question and elicitation.
    if (this.spec.aside?.ephemeral) {
      this.client.respond(request.id, codexDismissal(request, true))
      return true
    }
    if (!codexRequestFields(request)) {
      if (isElicitation(request)) {
        this.client.respond(request.id, codexDismissal(request, false))
        this.emitItems(this.mapper.notice('error', `${string(params.serverName) ?? 'An MCP server'} asked for input this chat can't show (${string(params.mode) ?? 'unknown'} mode), so it was cancelled.`))
      } else if (request.method === 'item/tool/requestUserInput') {
        this.client.reject(request.id, -32602, 'Empty questions cannot be rendered by this chat')
        this.emitItems(this.mapper.notice('error', 'Codex asked a question with nothing to answer.'))
      } else this.client.reject(request.id, -32602, 'Invalid permissions')
      return true
    }
    this.pending.set(requestKey(request.id), request)
    // A sub-agent's request without a turn (an MCP elicitation) must not end with the main turn; its own turn's end cancels it.
    const child = params.threadId !== this.info.sessionId
    this.emitItems(child && !string(params.turnId) ? this.mapper.request(request, `subagent:${params.threadId as string}`) : this.mapper.request(request))
    this.update({ status: 'waiting' })
    return true
  }
  /** Cancels open requests: all of them, or those of one thread. */
  private cancelRequests(reason: string, threadId?: string): void {
    for (const [key, request] of this.pending) {
      if (threadId && record(request.params).threadId !== threadId) continue
      try { this.client.respond(request.id, codexDismissal(request, false)) } catch { /* The child may already have exited. */ }
      this.emitItems(this.mapper.resolveRequest(key, { kind: 'cancelled', reason }))
      this.pending.delete(key)
    }
  }
  private notification(message: RpcNotification): void {
    const params = record(message.params)
    // Sub-agents' threads have their own turns and items, nested under their cards; their requests resolve in this chat.
    if (string(params.threadId) && this.info.sessionId && params.threadId !== this.info.sessionId && message.method !== 'serverRequest/resolved') {
      this.emitItems(this.subagents.notification(message))
      if (message.method === 'turn/completed' && this.pending.size) {
        this.cancelRequests("The sub-agent's turn ended", params.threadId as string)
        this.update({ status: this.pending.size ? 'waiting' : this.activeTurn ? 'running' : 'idle' })
        this.switchReady()
        this.flushQueue()
      }
      return
    }
    if (message.method === 'thread/started' && !this.info.sessionId) {
      const id = string(record(params.thread).id)
      if (id) this.update({ sessionId: id })
    }
    if (message.method === 'turn/started') {
      this.activeTurn = string(record(params.turn).id)
      this.update({ status: this.pending.size ? 'waiting' : 'running' })
    }
    if (message.method === 'thread/name/updated' && string(params.threadName)) this.update({ title: params.threadName as string })
    if (message.method === 'skills/changed') void this.loadSkills()
    if (message.method === 'thread/tokenUsage/updated') {
      const usage = codexContextUsage(params.tokenUsage, this.compactConfig)
      if (usage) this.update({ contextUsage: usage })
    }
    if (message.method === 'model/rerouted' && string(params.toModel)) {
      this.update({ model: params.toModel as string })
      this.emitItems(this.mapper.notice('info', `Codex routed this turn to ${params.toModel}`))
    }
    if (message.method === 'serverRequest/resolved' && rpcId(params.requestId)) this.pending.delete(requestKey(params.requestId))
    if (message.method === 'account/rateLimits/updated') {
      for (const pushed of this.pushedDuringReads) pushed.push(params.rateLimits)
      this.applyRateLimits(params.rateLimits)
      return
    }
    this.emitItems(this.mapper.notification(message))
    // A compaction announced without a turn of its own still ends the wait for one.
    if (this.activeTurn === CODEX_COMPACTING && (message.method === 'thread/compacted'
      || message.method === 'item/completed' && record(params.item).type === 'contextCompaction')) this.compactionEnded()
    if (message.method === 'serverRequest/resolved') {
      this.update({ status: this.pending.size ? 'waiting' : this.activeTurn ? 'running' : 'idle' })
      this.flushQueue()
    }
    if (message.method === 'turn/completed') {
      const turnId = string(record(params.turn).id)
      if (turnId && record(params.turn).status === 'completed') { this.lastCompletedTurn = turnId; this.completedForkTurns.add(turnId) }
      if (turnId) {
        this.endedTurns.add(turnId)
        if (this.endedTurns.size > 100) this.endedTurns.delete(this.endedTurns.values().next().value!)
      }
      if (!this.activeTurn || this.activeTurn === turnId || this.activeTurn === CODEX_COMPACTING) {
        this.activeTurn = undefined
        // Sub-agents run on after the turn that spawned them, and so do their requests.
        this.cancelRequests('The turn ended', this.info.sessionId)
        this.update({ status: this.pending.size ? 'waiting' : 'idle' })
        this.switchReady()
        this.flushQueue()
      }
      if (Date.now() - this.planUsageReadAt >= 60_000) void this.readPlanUsage()
      void this.loadSkills(true)
    }
  }
  /** The account's rate limits, for the composer's usage meter; a failed read keeps the last one. */
  private async readPlanUsage(): Promise<void> {
    if (this.closing) return
    this.planUsageReadAt = Date.now()
    const pushed: unknown[] = []
    this.pushedDuringReads.add(pushed)
    try {
      const response = record(await this.client.request('account/rateLimits/read', {}))
      this.applyRateLimits(response.rateLimits, ...pushed)
    } catch (error) {
      if (!this.closing) this.spec.log?.(`Couldn't read Codex rate limits: ${errorText(error)}`)
    } finally {
      this.pushedDuringReads.delete(pushed)
    }
  }
  /**
   * A newer reading another chat on this CODEX_HOME made, relayed by the daemon. It counts as
   * this chat's own read, so a turn ending soon after doesn't ask Codex again.
   */
  applyPlanUsage(usage: ChatPlanUsage): void {
    if (this.closing || (this.info.planUsage && this.info.planUsage.updatedAt >= usage.updatedAt)) return
    this.planUsageReadAt = Math.max(this.planUsageReadAt, usage.updatedAt)
    this.update({ planUsage: usage })
  }
  private applyRateLimits(...snapshots: unknown[]): void {
    const usage = snapshots.reduce<ChatPlanUsage | undefined>((current, snapshot) => applyCodexRateLimits(current, snapshot, Date.now()), this.info.planUsage)
    if (usage && usage !== this.info.planUsage) this.update({ planUsage: usage })
  }
  async configure(change: ChatSettingsChange): Promise<void> {
    try { this.applySettings(change) } catch (error) { this.emitItems(this.mapper.notice('error', `Couldn't change Codex settings: ${errorText(error)}`)) }
  }
  private applySettings(change: ChatSettingsChange): void {
    if (this.closing) throw new Error('Codex chat is closed')
    if (change.model !== undefined && (!isModelValue(change.model) || !this.info.models?.some((model) => model.value === change.model))) throw new Error('Unknown Codex model')
    const model = this.info.models?.find((model) => model.value === (change.model ?? this.info.selectedModel))
    if (change.effort && !model?.efforts?.includes(change.effort)) throw new Error('This Codex model does not support that effort')
    if (change.fast && !model?.supportsFast) throw new Error('This Codex model does not offer fast mode')
    if (change.permissionMode) {
      codexPermissions(change.permissionMode, this.spec.cwd)
      if (change.permissionMode === 'bypassPermissions' && !this.info.bypassAllowed) throw new Error('A read-only chat cannot switch to Full access')
    }
    const mode = change.permissionMode === 'acceptEdits' ? 'default' : change.permissionMode
    const prePlan = mode === 'plan'
      ? this.info.permissionMode === 'plan'
        ? this.info.prePlanPermissionMode
        : this.info.permissionMode as ChatSessionPermissionMode
      : mode ? undefined : this.info.prePlanPermissionMode
    const effort = change.effort ?? (this.info.effort && model?.efforts?.includes(this.info.effort) ? this.info.effort : undefined)
    const fast = (change.fast ?? this.info.fast) && model?.supportsFast ? true : undefined
    this.update({ ...(change.model ? { selectedModel: change.model } : {}), effort, fast, ...(mode ? { permissionMode: mode, prePlanPermissionMode: prePlan } : {}) })
  }
  /**
   * The TUI's tier: named as standard too on a model with a fast tier, so a fast default in
   * Codex's config can't override a fast-off pick. Models without tiers get no flag at all.
   */
  private tuiServiceTier(): string | undefined {
    const model = this.info.selectedModel ?? this.info.model
    return this.serviceTier() ?? (model && this.fastTiers.has(model) ? STANDARD_TIER : undefined)
  }
  /** The fast tier when the chat is in fast mode on a model that offers it. */
  private serviceTier(): string | undefined {
    const model = this.info.selectedModel ?? this.info.model
    return this.info.fast && model ? this.fastTiers.get(model) : undefined
  }
  searchFiles(query: string): Promise<ChatFileSearchResult> { return this.files.search(query) }
  /** The thread's MCP servers, as Claude Code's `/mcp` shows them, after acting on one when asked. */
  mcp(request: ChatMcpRequest): Promise<ChatMcpResult> { return this.closing ? Promise.resolve({ servers: [], error: "This session isn't running" }) : this.mcpServers.handle(request) }
  /**
   * Stops a sub-agent by interrupting its thread's turn, or a background shell by terminating its
   * process. Codex has no foreground sub-agents to background: spawning returns at once, so they
   * all run in the background already.
   */
  async controlTask(action: ChatTaskAction, agentId: string, toolUseId: string): Promise<void> {
    if (this.closing) { this.emitItems(this.mapper.notice('error', "This session isn't running, so its sub-agents can't be changed.")); return }
    const shell = findShell([...this.mapper.list(), ...this.subagents.list()], agentId, toolUseId, this.info.sessionId)
    if (shell) { await this.stopShell(action, shell.card, shell.threadId); return }
    if (action === 'background') { this.emitItems(this.mapper.notice('info', 'Codex sub-agents already run in the background.')); return }
    const turnId = this.subagents.activeTurn(agentId)
    if (!turnId) { this.emitItems(this.mapper.notice('info', 'That sub-agent has already finished.')); return }
    try {
      await this.client.request('turn/interrupt', { threadId: agentId, turnId })
    } catch (error) {
      if (!this.closing) this.emitItems(this.mapper.notice('error', `Couldn't stop the sub-agent: ${errorText(error)}`))
      return
    }
    // Codex doesn't tell main Codex; a steered note ends its wait for the stopped sub-agent.
    const active = this.activeTurn
    const threadId = this.info.sessionId
    if (!active || active === CODEX_COMPACTING || !threadId) return
    const text = codexStopNote(this.subagents.card(agentId)?.description ?? 'sub-agent', agentId)
    await this.client.request('turn/steer', { threadId, expectedTurnId: active, input: [{ type: 'text', text, text_elements: [] }] })
      .catch((error) => this.spec.log?.(`Couldn't tell Codex about the stopped sub-agent: ${errorText(error)}`))
  }
  /**
   * Terminates the running shells, waiting at most `timeoutMs`: Codex saves a command only once
   * it completes, so a shell still running when the app-server dies is missing from the history.
   */
  private async terminateShells(shells: readonly { card: Extract<ChatItem, { kind: 'subagent' }>; threadId: string }[], timeoutMs = 1500): Promise<void> {
    if (!shells.length) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(shells.map(({ card, threadId }) => this.client.request('thread/backgroundTerminals/terminate', { threadId, processId: card.agentId! }))),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
    ])
    clearTimeout(timer)
  }
  stopBackgroundWork(): Promise<void> {
    return this.closing ? Promise.resolve() : this.terminateShells(runningShells([...this.mapper.list(), ...this.subagents.list()], this.info.sessionId))
  }
  /** Terminates a background shell's process; Codex then completes its item, which ends the card. */
  private async stopShell(action: ChatTaskAction, card: Extract<ChatItem, { kind: 'subagent' }>, threadId: string): Promise<void> {
    if (action === 'background') { this.emitItems(this.mapper.notice('info', 'That shell already runs in the background.')); return }
    if (card.state !== 'running' || !card.agentId) { this.emitItems(this.mapper.notice('info', 'That shell has already ended.')); return }
    try {
      const result = record(await this.client.request('thread/backgroundTerminals/terminate', { threadId, processId: card.agentId }))
      if (result.terminated === true || this.closing) return
      // Codex no longer has the process, so it may never report an end for it. A sub-agent's
      // shell card lives in that sub-agent's mapper.
      const ended = card.parentToolUseId ? this.subagents.endShell(card.id) : this.mapper.endShell(card.id)
      this.emitItems([...ended, ...this.mapper.notice('info', 'That shell had already ended.')])
    } catch (error) {
      if (!this.closing) this.emitItems(this.mapper.notice('error', `Couldn't stop the shell: ${errorText(error)}`))
    }
  }
  /** Corrects how the replayed sub-agents (the latest 20) ended, from their own threads. */
  private async refreshReplayedSubagents(): Promise<void> {
    const cards = this.mapper.list().flatMap((item) => item.kind === 'subagent' && item.agentId && !item.shell ? [{ id: item.id, agentId: item.agentId }] : []).slice(-20)
    for (const { id, agentId } of cards) {
      try {
        const change = await lastTurnChange((method, params) => this.client.request(method, params), agentId)
        // A relay may have started it again meanwhile; its live events win.
        if (this.closing || !change || this.subagents.activeTurn(agentId) || this.subagents.card(agentId)?.state === 'running') continue
        this.emitItems(this.mapper.patch(id, change))
      } catch (error) {
        if (!this.closing) this.spec.log?.(`Couldn't read how Codex sub-agent ${agentId} ended: ${errorText(error)}`)
      }
    }
  }
  /** A sub-agent's own turns, read from its thread (after a resume, or from before this pane opened). */
  async subagentTranscript(agentId: string): Promise<ChatSubagentTranscript> {
    if (this.closing) return { items: [], error: "This session isn't running" }
    try {
      return await readSubagentTranscript((method, params) => this.client.request(method, params), agentId, (turns) => {
        const mapper = new CodexItemMapper()
        return turns.flatMap((turn) => mapper.replay(turn, { shells: false }))
      }, MAX_CHAT_ITEMS)
    } catch (error) {
      return { items: [], error: `Couldn't read the sub-agent's turns: ${errorText(error)}` }
    }
  }
  private async requestSwitch(action: ChatSwitchAction): Promise<void> {
    if (action === 'cancel') { this.endSwitch(); return }
    if (this.closing || this.info.claudeCodeSwitch === 'switching') return
    this.update({ claudeCodeSwitch: action })
    if (action === 'now') await this.interrupt()
    // The TUI loads the rules afresh, and another chat may have rewritten them since this one started.
    await this.syncHookRules()
    this.switchReady()
  }
  private endSwitch(notice?: string): void {
    this.update({ claudeCodeSwitch: undefined })
    if (notice) this.emitItems(this.mapper.notice('error', notice))
    this.flushQueue()
  }
  private switchReady(): void {
    if (!this.info.claudeCodeSwitch || this.info.claudeCodeSwitch === 'switching' || this.activeTurn || this.sending || this.pending.size || this.info.status === 'starting' || this.closing) return
    this.update({ claudeCodeSwitch: 'switching' })
    this.readyListeners.forEach((listener) => listener())
  }
  close(): void {
    if (this.closing) return
    const shells = runningShells([...this.mapper.list(), ...this.subagents.list()], this.info.sessionId)
    this.closing = true
    this.cancelRequests('Chat closed')
    this.emitItems([...this.mapper.settle(undefined, 'interrupted'), ...this.subagents.settle('interrupted')])
    if (this.queue.length) this.emitItems(this.mapper.notice('error', `Chat closed with ${this.queue.length} unsent queued message(s).`))
    if (shells.length) void this.terminateShells(shells).finally(() => this.client.close())
    else this.client.close()
  }
  private finish(error?: Error): void {
    if (this.closed) return
    const failed = Boolean(error && !this.closing)
    this.closed = true
    this.closing = true
    this.cancelRequests(failed ? 'Codex app-server exited' : 'Chat closed')
    if (failed) this.emitItems(this.mapper.notice('error', `Codex app-server stopped: ${errorText(error)}${this.queue.length ? ` (${this.queue.length} queued messages were not sent)` : ''}`))
    this.emitItems([...this.mapper.settle(undefined, failed ? 'failed' : 'interrupted'), ...this.subagents.settle(failed ? 'failed' : 'interrupted')])
    this.update({ status: failed || this.info.status === 'error' ? 'error' : 'closed', ...(failed ? { error: errorText(error) } : {}) })
    this.listeners.closed.forEach((listener) => listener())
  }
}
