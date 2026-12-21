import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isChatProvider } from '../shared/agent-chat.js'
import { isCommandoTargetId } from '../shared/pane-target.js'
import type { AgentResume, AgentStatus, TmuxPane } from '../shared/protocol.js'
import {
  type AgentLaunch,
  buildChatResumeCommand,
  type ChatResumeSettings,
  buildResumeCommand,
  findAgentProcess,
  findChatHost,
  isResumableProvider,
  isShellCommand,
  isValidAgentSessionId,
  launchFromProcess,
  parseProcessTable,
  shellQuote,
  type ResumableProvider,
} from './agent-resume-command.js'

/** What Commando needs to bring an agent conversation back in a pane. */
export type AgentResumeRecord = {
  targetId: string
  provider: ResumableProvider
  sessionId: string
  path: string
  command: string
  /** tmux server (`pid:start_time`) the agent last ran on, or `archived`. */
  serverId: string
  /** tmux server a resume was last attempted on, so each restore is tried once. */
  attemptedServerId?: string
  /** When Commando last typed this conversation's resume; saved so the crash grace outlives a daemon restart. */
  resumedAt?: number
  /** Started and never ran a turn, so resuming it brings nothing back (Claude Code writes no transcript). */
  unused?: true
  /** The conversation with turns that ran in the pane before this one, offered instead when this one was never used. */
  previous?: PreviousConversation
  updatedAt: number
}

/** A pane's cursor row: up to the cursor, and after it (a right prompt, or text the cursor moved back over). */
export type PromptRead = { line: string; rest: string }

type PreviousConversation = Pick<AgentResumeRecord, 'provider' | 'sessionId' | 'path' | 'command'>

/** A resume that failed: kept, with its reason, until Retry or the pane moves on. */
type FailedResume = { record: AgentResumeRecord; error: string; failedAt: number }

/** The part of a record an archived session keeps. */
export type ArchivedAgent = Pick<AgentResumeRecord, 'provider' | 'sessionId' | 'path' | 'command'> & {
  /** Why its resume failed: a restore offers Retry instead of typing it. */
  failed?: string
  /** It had ended in the pane: a restore offers Resume instead of typing it. */
  ended?: true
}

export type ResumePane = Pick<TmuxPane, 'id' | 'targetId' | 'sessionId' | 'command' | 'path' | 'processId' | 'active'>

export const ARCHIVED_SERVER_ID = 'archived'
export const UNSENT_INPUT_NOTE = 'Waiting for the line typed in the pane to be sent or cleared.'
const MAX_RECORDS = 512
const RECORD_TTL_MS = 30 * 24 * 60 * 60 * 1_000
/** A restored shell needs a moment before it reads typed input. */
const SHELL_READY_MS = 4_000
/** How often to read a restored pane's prompt while waiting for it to settle. */
const PROMPT_POLL_MS = 500
/** Shells that never show a steady prompt are resumed anyway after this long. */
const PROMPT_SETTLE_MAX_MS = 30_000
const STAGGER_MS = 2_500
/** How often to look again at a pane whose prompt line holds the user's unsent input. */
const UNSENT_INPUT_POLL_MS = 1_000
/** How long to wait for the user to send or clear unsent input before giving up with Retry. */
const UNSENT_INPUT_WAIT_MS = 2 * 60 * 1_000
const VERIFY_MS = 20_000
const RESUMED_RETENTION_MS = 5 * 60 * 1_000
/** How long to wait before reading the process table again for a pane whose agent was not found. */
const CAPTURE_RETRY_MS = 30_000
/** Agents that drop back to their shell within this window of each other went down together. */
const CRASH_WINDOW_MS = 10_000
/** How many agents going down together count as a crash rather than the user exiting them. */
const CRASH_MIN_EXITS = 3
/**
 * An agent that goes down this soon after Commando typed its resume is not brought back as part of
 * a crash, so a crash on start, or memory pressure the resumes themselves cause, cannot loop.
 */
const CRASH_RESUME_GRACE_MS = 10 * 60 * 1_000
/** How much of a pane's end to read for what a resumed agent printed before it exited. */
const EXIT_OUTPUT_MAX_CHARS = 300

/**
 * A shell that is asking something (autoenv's "Authorize this file? (y/n/d)", an update prompt's
 * "[Y/n]") would take the typed resume as its answer.
 */
export function isShellQuestion(line: string): boolean {
  const text = line.trimEnd()
  return /\?(?:\s*(?:\([^()\n]{1,12}\)|\[[^[\]\n]{1,12}\]))?$/u.test(text)
    || /(?:\((?:y(?:es)?\/n(?:o)?)(?:\/[a-z]+)*\)|\[(?:y\/n|yes\/no)(?:\/[a-z]+)*\])\s*:?$/iu.test(text)
}

/**
 * What a resumed agent printed before handing the pane back to its shell: the lines after the
 * typed command, without the prompt the shell drew last. Nothing when the command is not in view,
 * so unrelated scrollback never ends up in the message.
 */
export function agentExitOutput(tail: string, command: string): string | undefined {
  const lines = tail.split('\n').map((line) => line.trimEnd())
  const needle = command.slice(-40)
  let typed = -1
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].includes(needle)) { typed = index; break }
  }
  if (typed < 0) return undefined
  const output = lines.slice(typed + 1).filter((line) => line.trim())
  // The prompt the shell drew after the exit. A two-line prompt's first line stays: text alone
  // cannot tell it from a Retry's repeated error, and a little prompt beats a hidden error.
  output.pop()
  const text = output.join(' ').replace(/\s+/gu, ' ').trim()
  if (!text) return undefined
  return text.length > EXIT_OUTPUT_MAX_CHARS ? `…${text.slice(-EXIT_OUTPUT_MAX_CHARS)}` : text
}

function samePrompt(left: PromptRead | undefined, right: PromptRead | undefined): boolean {
  return left !== undefined && right !== undefined && left.line === right.line && left.rest === right.rest
}

/** Keeps a verification daemon's state for another tmux server apart from the user's. */
export function tmuxServerStateSuffix(): string {
  const socket = process.env.COMMANDO_TMUX_SOCKET_PATH
    ? `path:${process.env.COMMANDO_TMUX_SOCKET_PATH}`
    : process.env.COMMANDO_TMUX_SOCKET_NAME && process.env.COMMANDO_TMUX_SOCKET_NAME !== 'default'
      ? `name:${process.env.COMMANDO_TMUX_SOCKET_NAME}` : undefined
  return socket ? `-${createHash('sha256').update(socket).digest('hex').slice(0, 16)}` : ''
}

export function defaultAgentResumePath(): string {
  if (process.env.COMMANDO_AGENT_RESUME_PATH) return process.env.COMMANDO_AGENT_RESUME_PATH
  // A verification daemon on another tmux server must never resume the user's agents.
  return join(homedir(), '.commando', `agent-resume${tmuxServerStateSuffix()}.json`)
}

function runPs(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ps', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 5_000 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

export const readProcessTable = (): Promise<string> => runPs(['-axwwo', 'pid=,ppid=,args='])

/** argv followed by the environment. It can hold secrets: read named variables only, never log it. */
export const readProcessEnvironment = (pid: number): Promise<string> => runPs(['-Eww', '-o', 'command=', '-p', String(pid)])

/** The argv and profile variables of the provider's CLI running in a pane, if it is running. */
export async function readPaneAgentLaunch(panePid: number, provider: ResumableProvider): Promise<AgentLaunch | undefined> {
  const agent = findAgentProcess(parseProcessTable(await readProcessTable()), panePid, provider)
  return agent ? launchFromProcess(provider, agent.args, await readProcessEnvironment(agent.pid)) : undefined
}

function validConversation(value: unknown): value is PreviousConversation {
  if (!value || typeof value !== 'object') return false
  const record = value as PreviousConversation
  return typeof record.provider === 'string' && isResumableProvider(record.provider)
    && typeof record.sessionId === 'string' && isValidAgentSessionId(record.sessionId)
    // The folder is typed too (`cd <path> &&`), so it is held to the command's rules.
    && typeof record.path === 'string' && record.path.startsWith('/') && !/[\u0000-\u001f\u007f]/u.test(record.path)
    && typeof record.command === 'string' && record.command.length > 0 && record.command.length <= 2_000
    && !/[\u0000-\u001f\u007f]/u.test(record.command)
}

/**
 * The resume as typed into the pane: from the conversation's folder, where a shell the user has
 * been working in may no longer be. A conversation's transcript is found from its folder.
 */
function typedCommand(record: PreviousConversation, pane: ResumePane): string {
  return pane.path === record.path ? record.command : `cd ${shellQuote(record.path)} && ${record.command}`
}

function conversationOf(record: PreviousConversation): PreviousConversation {
  return { provider: record.provider, sessionId: record.sessionId, path: record.path, command: record.command }
}

function validRecord(value: unknown): value is AgentResumeRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as AgentResumeRecord
  return isCommandoTargetId(record.targetId) && validConversation(record)
    && (record.unused === undefined || record.unused === true)
    && (record.previous === undefined || validConversation(record.previous))
    && typeof record.serverId === 'string' && record.serverId.length > 0
    && (record.attemptedServerId === undefined || typeof record.attemptedServerId === 'string')
    && (record.resumedAt === undefined || Number.isFinite(record.resumedAt))
    && Number.isFinite(record.updatedAt)
}

export function validArchivedAgent(value: unknown): value is ArchivedAgent {
  const { failed, ended } = (value as ArchivedAgent | null) ?? {}
  return (failed === undefined || typeof failed === 'string') && (ended === undefined || ended === true) && validRecord({ ...(value as object), targetId: '00000000-0000-4000-8000-000000000000', serverId: ARCHIVED_SERVER_ID, updatedAt: 0 })
}

/** Claude Code first; when it exits, however it exits, the chat it was switched from. */
function withChatReturn(command: string | null, chatReturn: string | undefined): string | null {
  return command && chatReturn ? `${command}; ${chatReturn}` : command
}

export type AgentResumeDeps = {
  statePath?: string
  readProcessTable?: () => Promise<string>
  readProcessEnvironment?: (pid: number) => Promise<string>
  /** The chat-pane launcher that resumes chat hosts (this checkout's scripts/commando-agent). */
  chatLauncher?: string
  /** Variables a resumed chat host needs to reach this daemon (e.g. a non-default COMMANDO_PORT). */
  chatEnv?: Readonly<Record<string, string>>
  /** A chat pane's current model, effort and mode, which its resume carries. */
  chatSettings?: (paneId: string) => ChatResumeSettings | undefined
  /**
   * For a conversation switched from a chat to Claude Code: the command that
   * brings the chat back. Its resume runs Claude Code, then this when it exits.
   */
  chatReturnCommand?: (sessionId: string) => string | undefined
  /** The pane with this target in the latest snapshot. */
  currentPane: (targetId: string) => ResumePane | undefined
  /**
   * Types the command and presses Enter. `clearLine` first discards whatever is on the prompt
   * line, for a shell the user was working in; it must refuse a pane no longer at its shell.
   */
  sendCommand: (pane: ResumePane, command: string, options?: { clearLine?: boolean }) => Promise<void>
  /**
   * The pane's cursor line up to the cursor, so typed input is not overwritten, and optionally what
   * follows the cursor: text the user moved back over is only there.
   */
  readPromptLine?: (pane: ResumePane) => Promise<string | PromptRead>
  /**
   * Whether a terminal outside Commando is attached to the pane's session. Without one, input can
   * only come through Commando (`lastInputAt`), so a prompt line that changed is the prompt redrawing.
   */
  terminalAttached?: (pane: ResumePane) => Promise<boolean>
  /** The last lines of the pane, wrapped lines joined, for what an agent printed before it exited. */
  readPaneTail?: (pane: ResumePane) => Promise<string>
  /** When a Commando client last sent input to the pane. */
  lastInputAt?: (paneId: string) => number | undefined
  pathExists: (path: string) => Promise<boolean>
  onChange: (change: { type: 'upsert'; resume: AgentResume } | { type: 'remove'; targetId: string }) => void
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => void
  onError?: (error: unknown) => void
}

type Job = {
  targetId: string
  serverId: string
  queuedAt: number
  notBefore: number
  active: boolean
  /** The prompt line once the shell drew it; anything that changes it later is the user's. */
  baseline?: PromptRead
  /** Input came through Commando before the baseline was read, so it may hold the user's text. */
  baselineTyped?: boolean
  /** When this job first found unsent input on the line, waiting for the user to send or clear it. */
  waitingSince?: number
  /** The pane ran what the user typed while this waited, so a changed prompt may be that command's doing. */
  ranCommand?: boolean
  /** A changed prompt read after that command, failed on once a second look reads the same. */
  changedPrompt?: string
  /** The user's input was seen on this pane while queued: the line is cleared before typing. */
  sawInput?: boolean
  /** The record this job resumes; a newer one captured meanwhile belongs to a live agent. */
  record?: AgentResumeRecord
  /** The shell has drawn a steady prompt, or stopped being waited for. */
  settled?: boolean
  /**
   * Asked for in a shell the user has been working in (Resume, or the picker), where text typed
   * before the job was queued is in its baseline: the line is discarded before typing.
   */
  liveShell?: boolean
}

/** An agent that dropped back to its shell while its tmux server lived. */
type RecentExit = { record: AgentResumeRecord; at: number; active: boolean; resumed: boolean }

/**
 * Remembers which conversation each pane target runs and resumes it when tmux restores the
 * pane on a new server. An agent that exits while its tmux server lives was ended on purpose,
 * so its record is cleared; a server restart never gets that chance. The exception is several
 * agents exiting together (a stray kill or the OOM killer): that is a crash, resumed like a restart.
 */
export class AgentResumeService {
  readonly statePath: string
  private records = new Map<string, AgentResumeRecord>()
  private readonly resumes = new Map<string, AgentResume>()
  private readonly capturing = new Set<string>()
  private readonly captureMisses = new Map<string, { key: string; at: number }>()
  /** The chat settings each chat record was built with; a change in the chat rebuilds the record. */
  private readonly chatSettingsKeys = new Map<string, string>()
  /**
   * Resumes that failed; only Retry brings them back, so a later restart never retypes them.
   * They are saved too, so a daemon restart keeps the Retry instead of forgetting the conversation.
   */
  private readonly failedRecords = new Map<string, FailedResume>()
  /**
   * The conversation each pane last ran, after its agent exited while tmux kept running. Never
   * typed on its own: the pane's worklog offers Resume, so a crash or an accidental exit is one
   * click from coming back in the same pane, with its board and pull requests.
   */
  private readonly endedRecords = new Map<string, AgentResumeRecord>()
  /** Exits within the crash window, kept until it passes. */
  private readonly recentExits = new Map<string, RecentExit>()
  private queue: Job[] = []
  private draining = false
  private lastSentAt = 0
  private writes: Promise<void> = Promise.resolve()
  private readonly now: () => number
  private readonly setTimer: (callback: () => void, ms: number) => void
  private readonly onError: (error: unknown) => void

  constructor(private readonly deps: AgentResumeDeps) {
    this.statePath = deps.statePath ?? defaultAgentResumePath()
    this.now = deps.now ?? Date.now
    this.setTimer = deps.setTimer ?? ((callback, ms) => { setTimeout(callback, ms).unref() })
    this.onError = deps.onError ?? (() => {})
  }

  async load(): Promise<void> {
    try {
      const state = JSON.parse(await readFile(this.statePath, 'utf8'))
      if (state?.version !== 1 || !Array.isArray(state.records)) throw new Error('Invalid agent resume state')
      const cutoff = this.now() - RECORD_TTL_MS
      for (const record of state.records) {
        if (validRecord(record) && record.updatedAt >= cutoff) this.records.set(record.targetId, record)
      }
      for (const failed of Array.isArray(state.failed) ? state.failed : []) {
        if (!validRecord(failed?.record) || typeof failed.error !== 'string' || !Number.isFinite(failed.failedAt)) continue
        if (failed.failedAt < cutoff || this.records.has(failed.record.targetId)) continue
        this.failedRecords.set(failed.record.targetId, { record: failed.record, error: failed.error, failedAt: failed.failedAt })
      }
      for (const ended of Array.isArray(state.ended) ? state.ended : []) {
        if (!validRecord(ended) || ended.updatedAt < cutoff) continue
        if (this.records.has(ended.targetId) || this.failedRecords.has(ended.targetId)) continue
        this.endedRecords.set(ended.targetId, ended)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.onError(error)
    }
  }

  get(targetId: string): AgentResumeRecord | undefined {
    return this.records.get(targetId)
  }

  findConversation(provider: ResumableProvider, sessionId: string): AgentResumeRecord | undefined {
    return [...this.records.values()].filter((record) => record.provider === provider && record.sessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  }

  snapshot(): AgentResume[] {
    return [...this.resumes.values()]
  }

  /** Records the conversation a hook reported for a pane. Only reads the process table when it changed. */
  async observeHookStatus(status: AgentStatus, pane: ResumePane | undefined, serverId: string | null): Promise<void> {
    if (status.source !== 'hook' || !pane || !serverId || pane.processId === undefined) return
    if (!isResumableProvider(status.provider) || !status.agentSessionId || !isValidAgentSessionId(status.agentSessionId)) return
    const existing = this.records.get(pane.targetId)
    const resume = this.resumes.get(pane.targetId)
    if (resume && resume.state !== 'resumed' && existing?.sessionId === status.agentSessionId) {
      this.setResume({ ...resume, state: 'resumed', error: undefined, note: undefined })
    }
    const chatProvider = isChatProvider(status.provider)
    const chatSettings = chatProvider ? this.deps.chatSettings?.(pane.id) : undefined
    // A chat's settings, or the way back for Claude Code running a chat's conversation.
    const chatReturn = chatProvider && status.provider !== 'cursor' && !chatSettings ? this.deps.chatReturnCommand?.(status.agentSessionId) : undefined
    const chatKey = chatSettings ? JSON.stringify(chatSettings) : chatReturn ? `return:${chatReturn}` : undefined
    // Any status past SessionStart's means a turn ran: the conversation now has something to resume.
    const turned = status.status !== 'unknown' && status.status !== 'stale'
    if (existing?.sessionId === status.agentSessionId && existing.unused && turned) {
      delete existing.unused
      this.persist()
    }
    if (existing?.sessionId === status.agentSessionId && existing.provider === status.provider
      && existing.serverId === serverId && existing.path === pane.path
      // Unknown settings (the hub has no chat for the pane yet) keep the record as it is.
      && (chatKey === undefined || this.chatSettingsKeys.get(pane.targetId) === chatKey)) return
    if (this.capturing.has(pane.targetId)) return
    const key = `${status.provider}:${status.agentSessionId}@${serverId}:${pane.processId}:${chatKey ?? ''}`
    const miss = this.captureMisses.get(pane.targetId)
    if (miss?.key === key && this.now() - miss.at < CAPTURE_RETRY_MS) return
    this.capturing.add(pane.targetId)
    let recorded = false
    try {
      const rows = parseProcessTable(await (this.deps.readProcessTable ?? readProcessTable)())
      const readEnvironment = this.deps.readProcessEnvironment ?? readProcessEnvironment
      // A chat host runs the provider as its child: resume the chat, never that child as a TUI.
      const chatHost = chatProvider ? findChatHost(rows, pane.processId) : null
      const found = chatHost ? null : findAgentProcess(rows, pane.processId, status.provider)
      // Claude Code running a chat's conversation must be resuming that very conversation.
      const agent = found && chatReturn && !found.args.split(/\s+/).includes(status.agentSessionId) ? null : found
      let command: string | null = null
      if (chatHost && this.deps.chatLauncher) {
        command = buildChatResumeCommand(status.agentSessionId, this.deps.chatLauncher, launchFromProcess(status.provider, chatHost.args, await readEnvironment(chatHost.pid)), this.deps.chatEnv, chatSettings)
      } else if (!chatHost && agent) {
        const launch = launchFromProcess(status.provider, agent.args, await readEnvironment(agent.pid))
        // `env` on the TUI does not carry across the semicolon to the returning chat.
        const returnEnv = status.provider === 'codex' ? ['CODEX_HOME'] : status.provider === 'muse' ? ['XDG_CONFIG_HOME', 'XDG_DATA_HOME'] : []
        const carried = returnEnv.filter((name) => launch.env[name]).map((name) => shellQuote(`${name}=${launch.env[name]}`))
        const returnCommand = chatReturn && carried.length ? `env ${carried.join(' ')} ${chatReturn}` : chatReturn
        command = withChatReturn(buildResumeCommand(status.provider, status.agentSessionId, launch), returnCommand)
      }
      const same = existing?.sessionId === status.agentSessionId ? existing : undefined
      // The conversation this pane ran before, or ended with, while it had turns: a new one that is
      // never used (a `claude` typed in the shell and quit) must not hide it.
      const before = existing ?? this.endedRecords.get(pane.targetId)
      // The conversation that ended here, brought back (`claude -c`, the picker): it keeps its turns.
      const returning = !same && before?.sessionId === status.agentSessionId ? before : undefined
      const kept = same ?? returning
      const previous = kept ? kept.previous
        : before ? (before.unused ? before.previous : conversationOf(before)) : undefined
      // Launched to resume this very conversation, so it has turns even before the next one.
      const launchedArgs = (chatHost ?? agent)?.args.split(/[\s=]+/) ?? []
      const unused = kept ? kept.unused && !turned : !turned && !launchedArgs.includes(status.agentSessionId)
      const record: AgentResumeRecord | null = command ? {
        targetId: pane.targetId,
        provider: status.provider,
        sessionId: status.agentSessionId,
        path: pane.path,
        command,
        serverId,
        // The same conversation keeps its resume time, so the crash grace still covers it.
        ...(same?.resumedAt !== undefined ? { resumedAt: same.resumedAt } : {}),
        ...(unused ? { unused: true as const } : {}),
        ...(previous ? { previous } : {}),
        updatedAt: this.now(),
      } : null
      if (!record || !validRecord(record)) return
      this.records.set(pane.targetId, record)
      this.forgetStaleElsewhere(record)
      if (chatKey) this.chatSettingsKeys.set(pane.targetId, chatKey)
      else this.chatSettingsKeys.delete(pane.targetId)
      // The agent is back in this pane, so an earlier failed or ended resume no longer applies.
      this.failedRecords.delete(pane.targetId)
      this.endedRecords.delete(pane.targetId)
      const shown = this.resumes.get(pane.targetId)?.state
      if (shown === 'failed' || shown === 'ended') this.dropResume(pane.targetId)
      this.persist()
      recorded = true
    } finally {
      this.capturing.delete(pane.targetId)
      // A miss, or a failing `ps`, waits before the next lookup instead of repeating every discovery.
      if (recorded) this.captureMisses.delete(pane.targetId)
      else this.captureMisses.set(pane.targetId, { key, at: this.now() })
    }
  }

  /**
   * Runs after every discovery: records the agents panes are running, clears deliberate exits,
   * and queues restored panes. Status changes alone are not enough to record: a resumed agent
   * reports the same session, so the registry sees nothing new.
   */
  reconcile(panes: readonly ResumePane[], serverId: string, statusFor: (paneId: string) => AgentStatus | undefined = () => undefined): void {
    let changed = false
    const queued: Job[] = []
    for (const pane of panes) {
      const status = statusFor(pane.id)
      if (status && !isShellCommand(pane.command)) void this.observeHookStatus(status, pane, serverId).catch(this.onError)
      const failed = this.failedRecords.get(pane.targetId)
      if (failed && isShellCommand(pane.command) && !this.resumes.has(pane.targetId)) {
        // Saved before a daemon restart: show it again so Retry is still there. A pane that runs
        // something again gets none; if that is the agent, its hook capture clears the failure.
        this.setResume({
          targetId: pane.targetId,
          paneId: pane.id,
          provider: failed.record.provider,
          command: failed.record.command,
          sessionId: failed.record.sessionId,
          state: 'failed',
          error: failed.error,
          updatedAt: failed.failedAt,
        })
      }
      const ended = this.endedRecords.get(pane.targetId)
      if (ended && isShellCommand(pane.command) && !this.resumes.has(pane.targetId)) this.showEnded(pane, ended)
      const record = this.records.get(pane.targetId)
      if (!record || !isShellCommand(pane.command) || this.inFlight(pane.targetId)) continue
      if (record.serverId === serverId || record.attemptedServerId === serverId) {
        // Exited while its tmux server lived, or resumed here and gone again: both deliberate,
        // unless it turns out to be one of several that went down together. Exits found on the
        // first discovery after a daemon restart count too, since a kill that takes down the
        // agents often takes the daemon with it.
        this.records.delete(pane.targetId)
        if (!this.resumedRecently(record)) {
          this.recentExits.set(pane.targetId, { record, at: this.now(), active: pane.active, resumed: false })
        }
        this.endConversation(pane, record)
        changed = true
      } else {
        queued.push({ targetId: pane.targetId, serverId, queuedAt: this.now(), notBefore: this.now() + SHELL_READY_MS, active: pane.active })
      }
    }
    const crashed = this.crashedTogether(serverId)
    if (changed || crashed.length > 0) this.persist()
    this.enqueue([...queued, ...crashed])
  }

  /**
   * Brings back agents that exited together, as a restart would. Each exit counts for the crash
   * window, so agents that a crash takes down over several discoveries all come back.
   */
  private crashedTogether(serverId: string): Job[] {
    const cutoff = this.now() - CRASH_WINDOW_MS
    for (const [targetId, exit] of this.recentExits) {
      if (exit.at < cutoff) this.recentExits.delete(targetId)
    }
    if (this.recentExits.size < CRASH_MIN_EXITS) return []
    const jobs: Job[] = []
    for (const [targetId, exit] of this.recentExits) {
      if (exit.resumed) continue
      exit.resumed = true
      // A conversation captured in the pane since is the pane's now.
      if (this.records.has(targetId)) continue
      // One that never ran a turn has nothing to resume; the conversation before it does.
      const record = this.resumableRecord(exit.record)
      if (!record) continue
      this.endedRecords.delete(targetId)
      this.records.set(targetId, record)
      // Queued from the exit: the pane has been a live shell since, and anything typed there is the user's.
      jobs.push({ targetId, serverId, queuedAt: exit.at, notBefore: this.now() + SHELL_READY_MS, active: exit.active })
    }
    return jobs
  }

  /** The conversation worth resuming for a pane: this one, or the one before it when this one was never used. */
  private resumableRecord(record: AgentResumeRecord): AgentResumeRecord | undefined {
    if (!record.unused) return record
    return record.previous && { ...conversationOf(record.previous), targetId: record.targetId, serverId: record.serverId, updatedAt: this.now() }
  }

  /** Keeps the conversation a pane's agent ended with, or the one before it when that was never used. */
  private endConversation(pane: ResumePane, record: AgentResumeRecord): void {
    const resumable = this.resumableRecord(record)
    if (!resumable) {
      this.endedRecords.delete(pane.targetId)
      return
    }
    const ended: AgentResumeRecord = { ...conversationOf(resumable), targetId: pane.targetId, serverId: record.serverId, updatedAt: this.now() }
    this.endedRecords.set(pane.targetId, ended)
    this.failedRecords.delete(pane.targetId)
    this.showEnded(pane, ended)
  }

  private showEnded(pane: ResumePane, record: AgentResumeRecord): void {
    this.setResume({
      targetId: pane.targetId,
      paneId: pane.id,
      provider: record.provider,
      command: record.command,
      sessionId: record.sessionId,
      state: 'ended',
      updatedAt: record.updatedAt,
    })
  }

  private resumedRecently(record: AgentResumeRecord): boolean {
    return record.resumedAt !== undefined && this.now() - record.resumedAt < CRASH_RESUME_GRACE_MS
  }

  /** The agents an archive should keep for these targets. */
  archivedAgents(targetIds: readonly string[]): Record<string, ArchivedAgent> {
    const agents: Record<string, ArchivedAgent> = {}
    for (const targetId of targetIds) {
      const failed = this.failedRecords.get(targetId)
      const ended = this.endedRecords.get(targetId)
      const record = this.records.get(targetId) ?? failed?.record ?? ended
      if (record && validRecord(record)) {
        agents[targetId] = conversationOf(record)
        if (record === failed?.record) agents[targetId].failed = failed.error
        else if (record === ended) agents[targetId].ended = true
      }
    }
    return agents
  }

  /** Drops records whose panes were archived; the archive now holds them. */
  forgetTargets(targetIds: readonly string[]): void {
    let changed = false
    for (const targetId of targetIds) {
      changed = this.records.delete(targetId) || changed
      changed = this.failedRecords.delete(targetId) || changed
      changed = this.endedRecords.delete(targetId) || changed
      const shown = this.resumes.get(targetId)?.state
      if (shown === 'failed' || shown === 'ended') this.dropResume(targetId)
    }
    if (changed) this.persist()
  }

  /**
   * Puts archived agents back; the next discovery queues them like any restored pane, except one
   * whose resume had failed, which comes back with its Retry.
   */
  restoreArchived(agents: Readonly<Record<string, ArchivedAgent>>): void {
    for (const [targetId, agent] of Object.entries(agents)) {
      if (!isCommandoTargetId(targetId) || !validArchivedAgent(agent)) continue
      const { failed, ended, ...kept } = agent
      const record = { ...kept, targetId, serverId: ARCHIVED_SERVER_ID, updatedAt: this.now() }
      this.records.delete(targetId)
      this.failedRecords.delete(targetId)
      this.endedRecords.delete(targetId)
      if (failed !== undefined) this.failedRecords.set(targetId, { record, error: failed, failedAt: this.now() })
      else if (ended) this.endedRecords.set(targetId, record)
      else this.records.set(targetId, record)
    }
    this.persist()
  }

  /**
   * Retries one failed resume, or every failed one. A single pane's ended conversation is resumed
   * too; Resume all never brings back agents that were exited on purpose.
   */
  retry(targetId?: string, serverId?: string | null): number {
    const jobs: Job[] = []
    // A retried pane has been a live shell since its resume failed or its agent ended.
    const take = (target: string, record: AgentResumeRecord, remove: () => void) => {
      // A pane running something again keeps its notice; its hook capture clears it if that is the agent.
      const pane = this.deps.currentPane(target)
      if (pane && !isShellCommand(pane.command)) return
      // A conversation already running in another pane must not get a second process.
      if (this.runsElsewhere(target, record)) return
      remove()
      this.records.set(target, record)
      jobs.push({ targetId: target, serverId: serverId ?? record.attemptedServerId ?? record.serverId, queuedAt: this.now(), notBefore: this.now(), active: true, liveShell: true })
    }
    for (const [failedTarget, { record }] of this.failedRecords) {
      if (targetId !== undefined && failedTarget !== targetId) continue
      take(failedTarget, record, () => this.failedRecords.delete(failedTarget))
    }
    const ended = targetId !== undefined && jobs.length === 0 ? this.endedRecords.get(targetId) : undefined
    if (targetId !== undefined && ended) take(targetId, ended, () => this.endedRecords.delete(targetId))
    if (jobs.length > 0) this.persist()
    this.enqueue(jobs)
    return jobs.length
  }

  /**
   * Types a conversation's resume into a pane sitting at its shell, the way a restored pane is
   * resumed: after the prompt settles, never over input or into a question, and checked after.
   * The pane keeps its target, so its worklog, board and pull requests stay with the conversation.
   */
  resumeInPane(targetId: string, conversation: PreviousConversation, serverId: string): void {
    const pane = this.deps.currentPane(targetId)
    if (!pane) throw new Error('That pane no longer exists')
    if (!isShellCommand(pane.command)) throw new Error('The pane is running something; quit it first')
    if (this.inFlight(targetId)) throw new Error('This pane is already resuming a conversation')
    const record: AgentResumeRecord = { ...conversationOf(conversation), targetId, serverId, updatedAt: this.now() }
    if (!validRecord(record)) throw new Error('That conversation cannot be resumed here')
    // Queued or running in another pane: a second process would write the same transcript.
    if (this.runsElsewhere(targetId, record)) throw new Error('That conversation is already open or being resumed in another pane')
    this.failedRecords.delete(targetId)
    this.endedRecords.delete(targetId)
    this.records.set(targetId, record)
    this.forgetStaleElsewhere(record)
    this.persist()
    this.enqueue([{ targetId, serverId, queuedAt: this.now(), notBefore: this.now(), active: true, liveShell: true }])
  }

  /** A conversation running in one pane is no longer one to resume where it ended or failed before. */
  private forgetStaleElsewhere(record: AgentResumeRecord): void {
    const stale = [
      ...[...this.endedRecords].map(([targetId, ended]) => [targetId, ended] as const),
      ...[...this.failedRecords].map(([targetId, failed]) => [targetId, failed.record] as const),
    ]
    for (const [targetId, other] of stale) {
      if (targetId === record.targetId || other.provider !== record.provider || other.sessionId !== record.sessionId) continue
      // Drops the notice too, and its saved ended or failed record.
      this.dropResume(targetId)
    }
  }

  /** The conversation is recorded in another pane that still exists (a killed pane's record waits out its TTL). */
  private runsElsewhere(targetId: string, record: AgentResumeRecord): boolean {
    return [...this.records.values()].some((other) => other.targetId !== targetId
      && other.provider === record.provider && other.sessionId === record.sessionId
      && this.deps.currentPane(other.targetId) !== undefined)
  }

  private inFlight(targetId: string): boolean {
    const state = this.resumes.get(targetId)?.state
    return state === 'queued' || state === 'resuming'
  }

  private enqueue(jobs: Job[]): void {
    if (jobs.length === 0) return
    for (const job of jobs) {
      if (this.queue.some((queued) => queued.targetId === job.targetId)) continue
      const record = this.records.get(job.targetId)
      const pane = this.deps.currentPane(job.targetId)
      if (!record) continue
      if (!pane) {
        this.records.delete(job.targetId)
        this.persist()
        this.dropResume(job.targetId)
        continue
      }
      job.record = record
      this.queue.push(job)
      this.setTimer(() => this.settle(job), Math.max(job.notBefore - this.now(), 0))
      this.setResume({
        targetId: job.targetId,
        paneId: pane.id,
        provider: record.provider,
        command: record.command,
        sessionId: record.sessionId,
        state: 'queued',
        updatedAt: this.now(),
      })
    }
    // Panes the user is looking at come back first.
    this.queue.sort((left, right) => Number(right.active) - Number(left.active))
    this.drain()
  }

  /**
   * Waits for the shell to draw its prompt before recording it. Shells restored together can take
   * several seconds to start, and a prompt that appears late must not look like the user's typing.
   */
  private settle(job: Job, previous?: PromptRead): void {
    if (!this.queue.includes(job)) return
    void this.promptLine(job.targetId).then((line) => {
      if (!this.queue.includes(job)) return
      const steady = Boolean(line?.line) && samePrompt(line, previous)
      const waiting = this.deps.readPromptLine && this.deps.currentPane(job.targetId)
        && this.now() - job.notBefore < PROMPT_SETTLE_MAX_MS
      if (!steady && waiting) {
        this.setTimer(() => this.settle(job, line), PROMPT_POLL_MS)
        return
      }
      // A shell that never steadied gets no baseline; only input through Commando then counts.
      job.baseline = steady ? line : undefined
      const pane = this.deps.currentPane(job.targetId)
      const typedAt = pane ? this.deps.lastInputAt?.(pane.id) : undefined
      job.baselineTyped = typedAt !== undefined && typedAt >= job.queuedAt
      job.settled = true
      this.drain()
    })
  }

  private drain(): void {
    if (this.draining || !this.queue.some((job) => job.settled)) return
    this.draining = true
    this.setTimer(() => {
      // An active pane may have settled ahead while this timer waited; run whatever is first now.
      const index = this.queue.findIndex((job) => job.settled)
      if (index < 0) {
        this.draining = false
        return
      }
      const [job] = this.queue.splice(index, 1)
      void this.run(job).catch(this.onError).finally(() => {
        this.draining = false
        this.drain()
      })
    }, Math.max(this.lastSentAt + STAGGER_MS - this.now(), 0))
  }

  private async promptLine(targetId: string): Promise<PromptRead | undefined> {
    const pane = this.deps.currentPane(targetId)
    if (!pane || !this.deps.readPromptLine) return undefined
    const read = await this.deps.readPromptLine(pane).catch(() => undefined)
    if (read === undefined) return undefined
    return typeof read === 'string' ? { line: read.trimEnd(), rest: '' } : { line: read.line.trimEnd(), rest: read.rest.trimEnd() }
  }

  private async run(job: Job): Promise<void> {
    const record = this.records.get(job.targetId)
    const pane = this.deps.currentPane(job.targetId)
    const resume = this.resumes.get(job.targetId)
    if (!record || !resume) return
    if (!pane) {
      this.records.delete(job.targetId)
      this.persist()
      return this.dropResume(job.targetId)
    }
    // Someone already started something here; it is theirs now. A record captured from it since
    // this job was queued describes that live agent, so only the record this job carried goes.
    if (!isShellCommand(pane.command)) {
      // What the user typed while this waited is running: wait for it to finish, as for any input.
      // An agent they started themselves records its own conversation, which replaces this record.
      if (record === job.record && job.sawInput) {
        job.ranCommand = true
        job.waitingSince ??= this.now()
        if (this.now() - job.waitingSince < UNSENT_INPUT_WAIT_MS) return this.waitForInput(job, resume)
        return this.fail(resume, 'The pane is still running what was typed in it, so nothing was typed. Retry once it is back at its shell.')
      }
      if (record === job.record) {
        this.records.delete(job.targetId)
        this.persist()
      }
      return this.dropResume(job.targetId)
    }
    if (!(await this.deps.pathExists(record.path))) return this.fail(resume, `The folder no longer exists: ${record.path}`)
    const typedAt = this.deps.lastInputAt?.(pane.id)
    const read = await this.promptLine(job.targetId)
    const line = read?.line
    if (line && isShellQuestion(line)) {
      const question = line.length > 160 ? `…${line.slice(-160)}` : line
      return this.fail(resume, `The shell is asking a question, so nothing was typed: “${question.trim()}” Answer it in the pane, then retry.`)
    }
    // A prompt can still change after it looked steady: oh-my-zsh draws its git segment late, later
    // still while a whole server's shells start together. Only a terminal outside Commando can have
    // typed it then; input through Commando is in typedAt. One that typed and detached before this
    // turn left its text behind, so a changed line is cleared before typing, never run with it.
    const lineChanged = job.baseline !== undefined && read !== undefined && !samePrompt(read, job.baseline)
    const typedOutside = lineChanged && (this.deps.terminalAttached
      ? await this.deps.terminalAttached(pane).catch(() => true) : true)
    const typedSinceQueued = typedAt !== undefined && typedAt >= job.queuedAt
    // A baseline read before anyone typed is the bare prompt: a row back at it, after the cursor
    // too, holds nothing of the user's, whether they sent what they typed or cleared it.
    const clearable = job.baseline !== undefined && !job.baselineTyped
    const backAtPrompt = clearable && !lineChanged
    // Input once seen stays the user's until the bare prompt is back, even if their terminal detached.
    const unsent = typedOutside || ((typedSinceQueued || job.sawInput) && !backAtPrompt)
    // A row that had a baseline but cannot be read now may hold anything: look again, never type.
    const unread = job.baseline !== undefined && read === undefined
    if (unread) {
      if (typedSinceQueued) job.sawInput = true
      job.waitingSince ??= this.now()
      if (this.now() - job.waitingSince < UNSENT_INPUT_WAIT_MS) return this.lookAgain(job)
      return this.fail(resume, 'The pane could not be read, so nothing was typed. Retry in a moment.')
    }
    if (unsent) {
      // Wait for the user to send or clear it; only a baseline that is the bare prompt shows when they have.
      job.waitingSince ??= this.now()
      job.sawInput = true
      // A command that changed the prompt (a branch, a folder) leaves no bare prompt to wait for. A
      // row that still starts with the prompt is the user typing again; a prompt still drawing its
      // late segments reads differently a moment later.
      const promptChanged = job.ranCommand && job.baseline !== undefined && read !== undefined && !read.line.startsWith(job.baseline.line)
      const seen = promptChanged ? `${read!.line}\u0000${read!.rest}` : undefined
      if (seen !== undefined && seen === job.changedPrompt) return this.fail(resume, 'A command run in the pane changed its prompt, so nothing was typed. Retry when it is back at a bare prompt.')
      job.changedPrompt = seen
      if (clearable && this.now() - job.waitingSince < UNSENT_INPUT_WAIT_MS) return this.waitForInput(job, resume)
      return this.fail(resume, 'The pane has unsent input, so nothing was typed. Clear it, then retry.')
    }
    record.attemptedServerId = job.serverId
    record.resumedAt = this.now()
    this.persist()
    this.lastSentAt = this.now()
    try {
      // After any input the line is cleared too: a shell that reads no text after the cursor cannot rule it out.
      const clearLine = job.liveShell || lineChanged || typedSinceQueued || job.sawInput
      await this.deps.sendCommand(pane, typedCommand(record, pane), clearLine ? { clearLine: true } : undefined)
    } catch (error) {
      return this.fail(resume, `Could not type into the pane: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.setResume({ ...resume, paneId: pane.id, state: 'resuming', error: undefined, note: undefined })
    this.setTimer(() => void this.verify(job.targetId).catch(this.onError), VERIFY_MS)
  }

  /** Looks again shortly, telling the pane it waits for the user's input. */
  private waitForInput(job: Job, resume: AgentResume): void {
    if (resume.note === undefined) this.setResume({ ...resume, note: UNSENT_INPUT_NOTE })
    this.lookAgain(job)
  }

  /** Puts the job back in the queue to look again shortly. */
  private lookAgain(job: Job): void {
    job.settled = false
    this.queue.push(job)
    this.setTimer(() => {
      if (!this.queue.includes(job)) return
      job.settled = true
      this.drain()
    }, UNSENT_INPUT_POLL_MS)
  }

  private async verify(targetId: string): Promise<void> {
    const resume = this.resumes.get(targetId)
    if (resume?.state !== 'resuming') return
    const pane = this.deps.currentPane(targetId)
    if (pane && !isShellCommand(pane.command)) return this.setResume({ ...resume, state: 'resumed' })
    const command = this.records.get(targetId)?.command ?? resume.command
    const tail = pane && this.deps.readPaneTail ? await this.deps.readPaneTail(pane).catch(() => undefined) : undefined
    const output = tail ? agentExitOutput(tail, command) : undefined
    // The pane may have moved on while its end was read.
    if (this.resumes.get(targetId) !== resume) return
    this.fail(resume, output ? `The agent exited straight away: “${output}”` : 'The agent did not start. Check the pane for errors.')
  }

  private fail(resume: AgentResume, error: string): void {
    const record = this.records.get(resume.targetId)
    if (record) {
      this.records.delete(resume.targetId)
      this.failedRecords.set(resume.targetId, { record, error, failedAt: this.now() })
      this.persist()
    }
    this.setResume({ ...resume, state: 'failed', error, note: undefined })
  }

  private dropResume(targetId: string): void {
    const failed = this.failedRecords.delete(targetId)
    if (this.endedRecords.delete(targetId) || failed) this.persist()
    if (this.resumes.delete(targetId)) this.deps.onChange({ type: 'remove', targetId })
  }

  private setResume(resume: AgentResume): void {
    const next = { ...resume, updatedAt: this.now() }
    if (next.error === undefined) delete next.error
    if (next.note === undefined) delete next.note
    this.resumes.set(next.targetId, next)
    this.deps.onChange({ type: 'upsert', resume: next })
    if (next.state === 'resumed') {
      this.setTimer(() => {
        if (this.resumes.get(next.targetId) === next) this.dropResume(next.targetId)
      }, RESUMED_RETENTION_MS)
    }
  }

  private persist(): void {
    const records = [...this.records.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_RECORDS)
    if (records.length < this.records.size) this.records = new Map(records.map((record) => [record.targetId, record]))
    const failed = [...this.failedRecords.values()]
      .sort((left, right) => right.failedAt - left.failedAt)
      .slice(0, MAX_RECORDS)
    const ended = [...this.endedRecords.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_RECORDS)
    this.writes = this.writes.then(() => this.write(records, failed, ended)).catch(this.onError)
  }

  /** Resolves once queued writes have reached disk. */
  flush(): Promise<void> {
    return this.writes
  }

  private async write(records: AgentResumeRecord[], failed: FailedResume[], ended: AgentResumeRecord[]): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 })
    const temporary = `${this.statePath}.${randomUUID()}.tmp`
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify({ version: 1, records, failed, ended }, null, 2)}\n`)
      await handle.sync()
      await handle.close()
      await rename(temporary, this.statePath)
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }
}
