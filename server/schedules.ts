import { mkdir } from 'node:fs/promises'
import { hookNodeCommand } from './commando-node.js'
import type { AgentStatusKind } from '../shared/protocol.js'
import {
  defaultSchedulePermissionMode, describeTrigger, isLiveRun, newestRunFirst, parseOnceAt, SCHEDULE_RETENTION_DAYS, schedulePermissionModes, ScheduleInputError,
  validScheduleName, validSchedulePrompt, validScheduleProvider, validSummary,
  type Schedule, type ScheduleAgent, type ScheduleCreator, type ScheduleInput, type ScheduleReportInput, type ScheduleRun,
  type ScheduleRunReason, type SchedulesResponse, type ScheduleTrigger,
} from '../shared/schedules.js'
import { chatUsesClaudeProfile, type ChatLaunchProvider } from '../shared/tmux-create.js'
import { cronCliPath } from './commander-tools.js'
import { newScheduleId, newScheduleRunId, type ScheduleStore } from './schedule-store.js'
import { nextOccurrence, occurrencesBetween, validCronTrigger } from './schedule-timing.js'

export const SCHEDULE_TICK_MS = 30_000
/** A due time more than this far in the past was missed (asleep, stopped), not just reached. */
export const SCHEDULE_LATE_MS = 3 * 60_000
/** Finished run chats are archived after this long; the latest run of each schedule stays. */
export const SCHEDULE_RETENTION_MS = SCHEDULE_RETENTION_DAYS * 24 * 60 * 60_000
/** A run still `starting` this long after it was recorded was interrupted (daemon restart mid-create). */
const STARTING_TIMEOUT_MS = 5 * 60_000
/** A `done` this soon after start may be the chat's idle state before its first turn. */
const EARLY_DONE_MS = 2 * 60_000
const ARCHIVES_PER_TICK = 3
/** Archiving a run's chat is retried this many times before it is given up on. */
const ARCHIVE_ATTEMPTS = 3
/** A run's chat must be missing from this many passes in a row before the run is closed off. */
const MISSING_PASSES = 2
/** Activity in a finished run's chat is recorded at most this often. */
const ACTIVITY_INTERVAL_MS = 60_000
/** A reported run's `done` push is suppressed while it is live and for this long after it ends. */
const QUIET_DONE_MS = 5 * 60_000

export class ScheduleConflictError extends Error {}
export class ScheduleNotFoundError extends Error {}

/**
 * Vets, and may lower, the agent a schedule resolves to before it is saved or started. `source`
 * says where its permission mode came from: the request, the schedule as stored, or a default.
 */
export type ScheduleAgentCheck = (agent: ScheduleAgent, source: 'input' | 'stored' | 'default') => ScheduleAgent

export type ScheduleChatRequest = {
  schedule: Schedule
  run: ScheduleRun
  /** The opening message, run context included. */
  prompt: string
  /** Where the chat starts: the schedule's folder, else the run's output folder. */
  cwd: string
  outputDir: string
}
export type ScheduleChat = NonNullable<ScheduleRun['chat']>
export type ScheduleChatState = { paneId: string; status?: AgentStatusKind; summary?: string }

export type ScheduleServiceDependencies = {
  store: ScheduleStore
  /** Opens the run's chat; throws when it could not be created. */
  createChat: (request: ScheduleChatRequest) => Promise<ScheduleChat>
  /** The live chat with this stable target id, or undefined when it is gone. */
  chat: (targetId: string) => ScheduleChatState | undefined
  /** The stable target id of a tmux pane; pane ids are reused after a tmux restart, target ids are not. */
  paneTarget: (paneId: string) => string | undefined
  /** Whether the tmux view is current; runs are not closed off from a view that never loaded. */
  ready?: () => boolean
  /** Pushes a flagged result to the owner's phone; false when the pane has no session yet. */
  push: (paneId: string, title: string, body: string, dedupeKey: string) => boolean
  /** Archives the session holding this chat, when that session holds nothing else. */
  archive: (targetId: string) => Promise<boolean>
  /** Restores the archived session holding this chat; false when there is none. */
  restore: (targetId: string) => Promise<boolean>
  /** Defaults for an owner-created schedule's agent. */
  defaultAgent: () => Promise<Omit<ScheduleAgent, 'permissionMode'>>
  changed?: (event: { created?: Schedule }) => void
  log?: (message: string, error?: unknown) => void
  now?: () => number
  cliPath?: string
}

const sanitizeSessionSlug = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32) || 'schedule'

export function scheduleSessionName(schedule: Pick<Schedule, 'name'>, run: Pick<ScheduleRun, 'number'>): string {
  return `${sanitizeSessionSlug(schedule.name)}-run-${run.number}`
}

/** A worktree run's branch; the run id keeps two schedules with the same name apart. */
export function scheduleRunBranch(schedule: Pick<Schedule, 'name'>, run: Pick<ScheduleRun, 'number' | 'id'>): string {
  return `cron-${scheduleSessionName(schedule, run)}-${run.id.replace(/^run-/u, '')}`
}

function formatWhen(at: number, trigger: ScheduleTrigger): string {
  const timeZone = trigger.kind === 'cron' ? trigger.timezone : undefined
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', ...(timeZone ? { timeZone } : {}) }).format(at) + (timeZone ? ` ${timeZone}` : '')
}

/** The run's opening message: who it is for, what came before, and how to report back. */
export function scheduleRunPrompt(input: { schedule: Schedule; run: ScheduleRun; previous?: ScheduleRun; outputDir: string; cliPath: string }): string {
  const { schedule, run, previous, outputDir, cliPath } = input
  const why = run.reason === 'manual' ? 'started manually by the user'
    : run.reason === 'catch_up' ? `catching up: the run due ${formatWhen(run.dueAt, schedule.trigger)} was missed while Commando was not running or the Mac was asleep`
      : `due ${formatWhen(run.dueAt, schedule.trigger)}`
  const before = previous
    ? `Previous run: #${previous.number}, started ${formatWhen(previous.startedAt ?? previous.dueAt, schedule.trigger)} (${previous.status}${previous.verdict ? `, ${previous.verdict}` : ''})${previous.summary ? ` — "${previous.summary}"` : ''}. Treat "since last time" as since then.`
    : 'This is the first run of this schedule.'
  const cli = `${hookNodeCommand(schedule.agent.provider)} ${JSON.stringify(cliPath)}`
  return [
    `You are running a scheduled task in Commando. Schedule "${schedule.name}" (${describeTrigger(schedule.trigger)}), run #${run.number}, ${why}.`,
    before,
    `Save any files you produce (briefs, decks, data) in ${outputDir}.`,
    'Nobody is watching when this run starts: work on your own, and only stop to ask the user when you truly cannot continue.',
    'When you have finished, report the outcome once, in one line:',
    `- ${cli} report --flag "<what the user should look at>"  when you found something that needs the user's attention (this notifies their phone)`,
    `- ${cli} report --quiet "<summary>"  when there is nothing to act on`,
    '---',
    schedule.prompt,
  ].join('\n')
}

/** A chat can go idle before it reports an error (a lost login, say); without a verdict that error wins. */
function failsLate(run: ScheduleRun): boolean {
  return run.status === 'done' && !run.verdict
}

const NO_REPORT = 'Finished without reporting'

/** Whether a chat status may still change this run. */
function acceptsStatus(run: ScheduleRun, status: AgentStatusKind): boolean {
  return isLiveRun(run) || (status === 'failed' && failsLate(run))
}

/** The newest run, skipped ones aside, that matches. */
function latestRun(runs: readonly ScheduleRun[], matches: (run: ScheduleRun) => boolean): ScheduleRun | undefined {
  return runs.filter((run) => run.status !== 'skipped' && matches(run)).sort((a, b) => b.number - a.number)[0]
}

function sameTrigger(a: ScheduleTrigger, b: ScheduleTrigger): boolean {
  return a.kind === 'once' ? b.kind === 'once' && a.at === b.at
    : b.kind === 'cron' && a.expression === b.expression && a.timezone === b.timezone
}

function findSchedule(schedules: Schedule[], id: string): Schedule {
  const schedule = schedules.find((candidate) => candidate.id === id)
  if (!schedule) throw new ScheduleNotFoundError('Schedule does not exist')
  return schedule
}

function requireWorktreeCwd(worktree: boolean, cwd: string | undefined): void {
  if (worktree && !cwd) throw new ScheduleInputError('worktree needs a cwd inside a git repository')
}

/** Due-time handling, run history and the run lifecycle; the HTTP layer and wiring live elsewhere. */
export class ScheduleService {
  private timer: ReturnType<typeof setInterval> | undefined
  private ticking: Promise<void> | undefined
  /** Runs whose chat has been seen working, so a pre-turn idle `done` isn't taken as finished. */
  private readonly seenWorking = new Set<string>()
  /** Passes in a row each live run's chat has been missing. */
  private readonly missing = new Map<string, number>()
  /** Failed attempts to archive each run's chat. */
  private readonly archiveFailures = new Map<string, number>()

  constructor(private readonly dependencies: ScheduleServiceDependencies) {}

  private now(): number { return (this.dependencies.now ?? Date.now)() }
  private changed(event: { created?: Schedule } = {}): void { this.dependencies.changed?.(event) }
  private get cliPath(): string { return this.dependencies.cliPath ?? cronCliPath() }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => { void this.tick() }, SCHEDULE_TICK_MS)
    this.timer.unref()
    void this.tick()
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined }

  async list(): Promise<SchedulesResponse> {
    const { schedules, runs } = await this.dependencies.store.read()
    return { schedules: schedules.sort((a, b) => a.createdAt - b.createdAt), runs: runs.sort(newestRunFirst) }
  }

  // ── Editing ──────────────────────────────────────────────────────────────

  private trigger(input: ScheduleInput, current?: ScheduleTrigger): ScheduleTrigger {
    if (input.cron !== undefined && input.at !== undefined) throw new ScheduleInputError('Use either cron or at, not both')
    if (input.at !== undefined) {
      const at = parseOnceAt(input.at)
      if (at <= this.now()) throw new ScheduleInputError('at must be in the future')
      return { kind: 'once', at }
    }
    if (input.cron !== undefined) return validCronTrigger(input.cron, input.timezone ?? (current?.kind === 'cron' ? current.timezone : Intl.DateTimeFormat().resolvedOptions().timeZone))
    if (input.timezone !== undefined) {
      if (current?.kind !== 'cron') throw new ScheduleInputError('timezone needs a cron schedule')
      return validCronTrigger(current.expression, input.timezone)
    }
    if (!current) throw new ScheduleInputError('cron or at is required')
    return current
  }

  private agent(input: ScheduleInput, base: Omit<ScheduleAgent, 'permissionMode'> & { permissionMode?: ScheduleAgent['permissionMode'] }, check?: ScheduleAgentCheck): ScheduleAgent {
    const provider: ChatLaunchProvider = input.provider !== undefined ? validScheduleProvider(input.provider) : base.provider
    const providerChanged = provider !== base.provider
    const configDir = !chatUsesClaudeProfile(provider) ? undefined : input.configDir ?? (providerChanged ? undefined : base.configDir)
    // Set only from the agent that made it: no one picks a CODEX_HOME yet.
    const codexHome = provider !== 'codex-chat' || providerChanged ? undefined : base.codexHome
    const model = input.model === null ? undefined : input.model ?? (providerChanged ? undefined : base.model)
    if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 100 || /[\s\u0000-\u001f]/u.test(model))) throw new ScheduleInputError('Invalid model')
    const stored = providerChanged ? undefined : base.permissionMode
    const permissionMode = input.permissionMode ?? stored ?? defaultSchedulePermissionMode(provider)
    if (!schedulePermissionModes(provider).includes(permissionMode)) throw new ScheduleInputError(`${provider} does not support permission mode ${permissionMode}`)
    const agent = { provider, ...(configDir ? { configDir } : {}), ...(codexHome ? { codexHome } : {}), ...(model ? { model } : {}), permissionMode }
    return check ? check(agent, input.permissionMode !== undefined ? 'input' : stored !== undefined ? 'stored' : 'default') : agent
  }

  private cwd(value: ScheduleInput['cwd']): string | undefined {
    if (value === undefined || value === null || value === '') return undefined
    if (typeof value !== 'string' || !value.startsWith('/') || value.length > 1024 || /[\u0000-\u001f]/u.test(value)) throw new ScheduleInputError('cwd must be an absolute path')
    return value
  }

  /**
   * `defaults` is the caller's own agent for an agent-created schedule; owners get the default profile.
   * Agent-created schedules are live at once (the owner chose that); the UI announces them.
   */
  async create(input: ScheduleInput, createdBy: ScheduleCreator, defaults?: Omit<ScheduleAgent, 'permissionMode'>, check?: ScheduleAgentCheck): Promise<Schedule> {
    const now = this.now()
    const name = validScheduleName(input.name)
    const prompt = validSchedulePrompt(input.prompt)
    const trigger = this.trigger(input)
    const agent = this.agent(input, defaults ?? await this.dependencies.defaultAgent(), check)
    const cwd = this.cwd(input.cwd)
    const worktree = input.worktree === true
    requireWorktreeCwd(worktree, cwd)
    const enabled = input.enabled !== false
    const schedule: Schedule = {
      id: newScheduleId(), name, prompt, trigger, agent, ...(cwd ? { cwd } : {}), worktree, enabled,
      nextRunAt: enabled ? nextOccurrence(trigger, now) : null, createdAt: now, updatedAt: now, createdBy,
    }
    await this.dependencies.store.transact((draft) => { draft.schedules.push(schedule) })
    this.changed({ created: schedule })
    return schedule
  }

  async update(id: string, input: ScheduleInput, check?: ScheduleAgentCheck): Promise<Schedule> {
    const now = this.now()
    const updated = await this.dependencies.store.transact((draft) => {
      const current = findSchedule(draft.schedules, id)
      // A one-off keeps its time when the edit leaves it as it was, even once that time has passed.
      const unchangedOnce = input.at !== undefined && input.cron === undefined && current.trigger.kind === 'once' && parseOnceAt(input.at) === current.trigger.at
      const trigger = this.trigger(unchangedOnce ? { ...input, at: undefined } : input, current.trigger)
      const cwd = input.cwd !== undefined ? this.cwd(input.cwd) : current.cwd
      const worktree = input.worktree ?? current.worktree
      requireWorktreeCwd(worktree, cwd)
      const enabled = input.enabled ?? current.enabled
      if (enabled && trigger.kind === 'once' && trigger.at <= now) throw new ScheduleInputError('This one-off has already run; pick a new time to run it again')
      const timingChanged = !sameTrigger(trigger, current.trigger) || enabled !== current.enabled
      const next: Schedule = {
        ...current,
        name: input.name !== undefined ? validScheduleName(input.name) : current.name,
        prompt: input.prompt !== undefined ? validSchedulePrompt(input.prompt) : current.prompt,
        trigger, agent: this.agent(input, current.agent, check), worktree, enabled, updatedAt: now,
        // Resuming starts from now: occurrences while paused are not owed.
        nextRunAt: !enabled ? null : timingChanged || current.nextRunAt === null ? nextOccurrence(trigger, now) : current.nextRunAt,
      }
      if (cwd) next.cwd = cwd
      else delete next.cwd
      draft.schedules[draft.schedules.indexOf(current)] = next
      return next
    })
    this.changed()
    return updated
  }

  async remove(id: string): Promise<void> {
    await this.dependencies.store.transact((draft) => {
      draft.schedules.splice(draft.schedules.indexOf(findSchedule(draft.schedules, id)), 1)
      draft.runs = draft.runs.filter((run) => run.scheduleId !== id)
    })
    this.changed()
  }

  /** Records that the owner opened this run, so it no longer counts as unread. */
  async markSeen(runId: string): Promise<ScheduleRun> {
    const run = await this.patchRun(runId, () => ({ seenAt: this.now() }))
    if (!run) throw new ScheduleNotFoundError('Run does not exist')
    return run
  }

  /** Brings back an archived run's chat; retention then counts from now, as if it had just been used. */
  async restoreRun(runId: string): Promise<ScheduleRun> {
    const { runs } = await this.dependencies.store.read()
    const run = runs.find((candidate) => candidate.id === runId)
    if (!run) throw new ScheduleNotFoundError('Run does not exist')
    if (!run.chat || !run.archivedAt) throw new ScheduleConflictError('This run has no archived chat')
    let restored: boolean
    // Say why it failed (its name is taken, its folder is gone) rather than a generic error.
    try { restored = await this.dependencies.restore(run.chat.targetId) } catch (error) { throw new ScheduleConflictError(`Could not restore the chat: ${error instanceof Error ? error.message : String(error)}`) }
    if (!restored) throw new ScheduleNotFoundError('This run\'s chat archive is gone')
    return await this.patchRun(runId, () => ({ archivedAt: undefined, activeAt: this.now() })) ?? run
  }

  // ── Firing ───────────────────────────────────────────────────────────────

  /** Starts a run now, outside the schedule. Refused while a run is live. */
  async runNow(id: string, check?: ScheduleAgentCheck): Promise<ScheduleRun> {
    const run = await this.dependencies.store.transact((draft) => {
      const schedule = findSchedule(draft.schedules, id)
      check?.(schedule.agent, 'stored')
      if (draft.runs.some((run) => run.scheduleId === id && isLiveRun(run))) throw new ScheduleConflictError('A run of this schedule is still going')
      return this.record(draft, schedule, 'manual', this.now())
    })
    this.changed()
    return await this.launch(run)
  }

  private record(draft: { runs: ScheduleRun[] }, schedule: Schedule, reason: ScheduleRunReason, dueAt: number, skipped?: { detail: string; missedCount?: number }): ScheduleRun {
    const number = Math.max(0, ...draft.runs.filter((run) => run.scheduleId === schedule.id).map((run) => run.number)) + 1
    const now = this.now()
    const base = { id: newScheduleRunId(), scheduleId: schedule.id, number, reason, dueAt }
    let run: ScheduleRun
    if (!skipped) run = { ...base, status: 'starting', startedAt: now }
    else run = { ...base, status: 'skipped', endedAt: now, detail: skipped.detail, ...(skipped.missedCount ? { missedCount: skipped.missedCount } : {}) }
    draft.runs.push(run)
    return run
  }

  /** One pass: fire what is due, follow live runs, archive old ones. Overlapping calls share a pass. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking
    this.ticking = this.pass().catch((error: unknown) => this.dependencies.log?.('Schedule tick failed', error)).finally(() => { this.ticking = undefined })
    return this.ticking
  }

  private async pass(): Promise<void> {
    // Nothing fires or closes off from a view of tmux that hasn't loaded yet.
    if (this.dependencies.ready && !this.dependencies.ready()) return
    // Settle runs first: a chat that finished while Commando was down must not make the next
    // occurrence look like an overlap and be skipped.
    await this.reconcile()
    const due = await this.collectDue()
    for (const run of due) await this.launch(run)
    await this.retire()
  }

  /**
   * Records what is due and moves each schedule to its next occurrence in one write, before any
   * chat opens, so a crash or restart cannot fire the same occurrence twice.
   */
  private async collectDue(): Promise<ScheduleRun[]> {
    const now = this.now()
    let touched = false
    const due = await this.dependencies.store.transact((draft) => {
      const launches: ScheduleRun[] = []
      for (const schedule of draft.schedules) {
        if (!schedule.enabled || schedule.nextRunAt === null || schedule.nextRunAt > now) continue
        // A live run whose chat has just gone missing is about to be closed off: wait a pass for it
        // rather than skip this occurrence as an overlap.
        if (draft.runs.some((run) => run.scheduleId === schedule.id && isLiveRun(run) && this.missing.has(run.id))) continue
        touched = true
        const late = now - schedule.nextRunAt > SCHEDULE_LATE_MS
        const missed = late ? occurrencesBetween(schedule.trigger, schedule.nextRunAt - 1, now) : { count: 1, last: schedule.nextRunAt }
        const dueAt = missed.last ?? schedule.nextRunAt
        // Catch up once: everything but the latest missed occurrence is recorded as one skipped entry.
        if (missed.count > 1) this.record(draft, schedule, 'schedule', schedule.nextRunAt, { detail: `Missed ${missed.count - 1} run${missed.count > 2 ? 's' : ''} while Commando was not running or the Mac was asleep`, missedCount: missed.count - 1 })
        const reason: ScheduleRunReason = late ? 'catch_up' : 'schedule'
        if (draft.runs.some((run) => run.scheduleId === schedule.id && isLiveRun(run))) this.record(draft, schedule, reason, dueAt, { detail: 'Skipped: the previous run was still going' })
        else launches.push(this.record(draft, schedule, reason, dueAt))
        schedule.nextRunAt = nextOccurrence(schedule.trigger, now)
        if (schedule.trigger.kind === 'once') { schedule.enabled = false; schedule.nextRunAt = null }
      }
      return launches
    })
    if (touched) this.changed()
    return due
  }

  private async launch(run: ScheduleRun): Promise<ScheduleRun> {
    const { schedules, runs } = await this.dependencies.store.read()
    const schedule = schedules.find((candidate) => candidate.id === run.scheduleId)
    if (!schedule) return run
    const previous = latestRun(runs, (candidate) => candidate.scheduleId === schedule.id && candidate.number < run.number)
    let patch: Partial<ScheduleRun>
    try {
      const outputDir = this.dependencies.store.runDirectory(schedule.id, run.id)
      await mkdir(outputDir, { recursive: true, mode: 0o700 })
      const prompt = scheduleRunPrompt({ schedule, run, ...(previous ? { previous } : {}), outputDir, cliPath: this.cliPath })
      const chat = await this.dependencies.createChat({ schedule, run, prompt, cwd: schedule.cwd ?? outputDir, outputDir })
      patch = { status: 'running', chat, outputDir }
    } catch (error) {
      this.dependencies.log?.(`Schedule "${schedule.name}" run #${run.number} could not start`, error)
      patch = { status: 'failed', endedAt: this.now(), detail: `Could not open the chat: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500) }
    }
    const updated = await this.patchRun(run.id, (current) => current.status === 'starting' ? patch : {})
    return updated ?? { ...run, ...patch }
  }

  private async patchRun(id: string, change: (run: ScheduleRun) => Partial<ScheduleRun>): Promise<ScheduleRun | undefined> {
    let changed = false
    const run = await this.dependencies.store.transact((draft) => {
      const run = draft.runs.find((candidate) => candidate.id === id)
      if (!run) return undefined
      const patch = change(run)
      if (Object.entries(patch).some(([key, value]) => run[key as keyof ScheduleRun] !== value)) { Object.assign(run, patch); changed = true }
      return run
    })
    if (changed) this.changed()
    return run
  }

  // ── Following runs ───────────────────────────────────────────────────────

  /** A run's chat changed status: mirror it onto the run. */
  async observeStatus(paneId: string, status: AgentStatusKind, summary?: string): Promise<void> {
    const targetId = this.dependencies.paneTarget(paneId)
    // Status changes arrive for every pane; most are not runs.
    const tracked = (run: ScheduleRun) => targetId !== undefined && run.chat?.targetId === targetId && acceptsStatus(run, status)
    // Someone working on in a finished run's chat keeps it from being archived under them.
    const continued = (run: ScheduleRun) => targetId !== undefined && run.chat?.targetId === targetId && !isLiveRun(run) && !run.archivedAt
      && (status === 'working' || status === 'needs_input') && this.now() - (run.activeAt ?? 0) >= ACTIVITY_INTERVAL_MS
    const peeked = this.dependencies.store.peekRuns()
    if (!targetId || !peeked?.some((run) => tracked(run) || continued(run))) return
    const { runs } = await this.dependencies.store.read()
    const run = runs.find(tracked)
    if (!run) {
      const finished = runs.find(continued)
      if (finished) await this.patchRun(finished.id, () => ({ activeAt: this.now() }))
      return
    }
    if (status === 'working') this.seenWorking.add(run.id)
    const next = this.statusFor(run, status)
    if (!next) return
    await this.patchRun(run.id, (current) => {
      if (!acceptsStatus(current, status)) return {}
      if (next !== 'done' && next !== 'failed') return { status: next }
      return {
        status: next, endedAt: this.now(),
        ...(!current.verdict && summary ? { summary: summary.slice(0, 500) } : {}),
        ...(!current.verdict ? { detail: next === 'done' ? NO_REPORT : current.detail === NO_REPORT ? undefined : current.detail } : {}),
      }
    })
  }

  private statusFor(run: ScheduleRun, status: AgentStatusKind): ScheduleRun['status'] | undefined {
    if (status === 'working') return 'running'
    if (status === 'needs_input') return 'needs_you'
    if (status === 'failed') return 'failed'
    if (status === 'done') {
      const settled = this.seenWorking.has(run.id) || this.now() - (run.startedAt ?? run.dueAt) > EARLY_DONE_MS
      return settled ? 'done' : undefined
    }
    return undefined
  }

  /**
   * The agent's own report: its verdict and one line. A flagged report pushes to the phone.
   * `targetId` is the reporting chat's stable target, so a reused pane id can't report for a run.
   */
  async report(targetId: string, input: ScheduleReportInput): Promise<ScheduleRun> {
    if (input.verdict !== 'flagged' && input.verdict !== 'quiet') throw new ScheduleInputError('verdict must be flagged or quiet')
    const summary = validSummary(input.summary)
    const { schedules, runs } = await this.dependencies.store.read()
    const run = latestRun(runs, (candidate) => candidate.chat?.targetId === targetId && !candidate.archivedAt)
    if (!run?.chat) throw new ScheduleNotFoundError('This chat is not a scheduled run')
    const schedule = schedules.find((candidate) => candidate.id === run.scheduleId)
    const updated = await this.patchRun(run.id, (current) => ({ verdict: input.verdict, summary, ...(current.detail === NO_REPORT ? { detail: undefined } : {}) }))
    if (input.verdict === 'flagged' && schedule) this.dependencies.push(run.chat.paneId, `⏱ ${schedule.name}`, summary, `schedule:${run.id}:flagged`)
    return updated ?? run
  }

  /**
   * Whether this pane's routine `done` push is redundant: it is a run that reported its verdict
   * (flagged ones push themselves) and is live or just ended. A run that never reported still pushes.
   */
  isQuietRunChat(paneId: string): boolean {
    const targetId = this.dependencies.paneTarget(paneId)
    const now = this.now()
    return !!targetId && (this.dependencies.store.peekRuns()?.some((run) => run.chat?.targetId === targetId && !run.archivedAt && run.verdict !== undefined
      && (isLiveRun(run) || now - (run.endedAt ?? 0) < QUIET_DONE_MS)) ?? false)
  }

  /** Runs whose chat vanished, or whose start was interrupted, are closed off. */
  private async reconcile(): Promise<void> {
    const now = this.now()
    const { runs } = await this.dependencies.store.read()
    const live = runs.filter(isLiveRun)
    for (const id of this.missing.keys()) if (!live.some((run) => run.id === id)) this.missing.delete(id)
    for (const run of live) {
      if (!run.chat) {
        if (run.status === 'starting' && now - (run.startedAt ?? run.dueAt) > STARTING_TIMEOUT_MS) {
          await this.patchRun(run.id, (current) => current.status === 'starting' ? { status: 'failed', endedAt: now, detail: 'Interrupted while starting' } : {})
        }
        continue
      }
      const chat = this.dependencies.chat(run.chat.targetId)
      if (!chat) {
        const passes = (this.missing.get(run.id) ?? 0) + 1
        this.missing.set(run.id, passes)
        if (passes < MISSING_PASSES) continue
        this.missing.delete(run.id)
        await this.patchRun(run.id, (current) => !isLiveRun(current) ? {} : { status: current.verdict ? 'done' : 'failed', endedAt: now, ...(current.verdict ? {} : { detail: 'The chat closed before the run finished' }) })
        continue
      }
      this.missing.delete(run.id)
      // tmux renumbers panes after a server restart; the target id is what stays.
      if (chat.paneId !== run.chat.paneId) await this.patchRun(run.id, (current) => current.chat ? { chat: { ...current.chat, paneId: chat.paneId } } : {})
      if (chat.status) await this.observeStatus(chat.paneId, chat.status, chat.summary)
    }
  }

  /** Archives finished run chats after the retention period, keeping each schedule's latest run. */
  private async retire(): Promise<void> {
    const now = this.now()
    const { runs } = await this.dependencies.store.read()
    const latest = new Map<string, number>()
    for (const run of runs) if (run.chat && run.status !== 'skipped') latest.set(run.scheduleId, Math.max(latest.get(run.scheduleId) ?? 0, run.number))
    const busy = (run: ScheduleRun) => { const status = this.dependencies.chat(run.chat!.targetId)?.status; return status === 'working' || status === 'needs_input' }
    const stale = runs.filter((run) => run.chat && !run.archivedAt && (run.status === 'done' || run.status === 'failed') &&
      Math.max(run.endedAt ?? 0, run.activeAt ?? 0) < now - SCHEDULE_RETENTION_MS && latest.get(run.scheduleId) !== run.number && !busy(run)).slice(0, ARCHIVES_PER_TICK)
    for (const run of stale) {
      try {
        // A chat that is gone, or whose session now holds other work, is left alone but no longer retried.
        await this.dependencies.archive(run.chat!.targetId)
      } catch (error) {
        const failures = (this.archiveFailures.get(run.id) ?? 0) + 1
        this.dependencies.log?.(`Could not archive scheduled run ${run.id} (attempt ${failures} of ${ARCHIVE_ATTEMPTS})`, error)
        if (failures < ARCHIVE_ATTEMPTS) { this.archiveFailures.set(run.id, failures); continue }
      }
      this.archiveFailures.delete(run.id)
      await this.patchRun(run.id, () => ({ archivedAt: now }))
    }
  }
}
