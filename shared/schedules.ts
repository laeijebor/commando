import { chatPermissionModes, isChatLaunchProvider, type ChatLaunchProvider, type ChatPermissionMode } from './tmux-create.js'

/**
 * Schedules: a saved prompt that opens a new chat on a cron schedule, or once at a set time.
 * Each firing is a run, and each run is an ordinary chat the user can open and reply in.
 * Shared contract between the daemon, the web UI and the `commando-cron` agent CLI.
 */

export const SCHEDULE_ROUTES = {
  /** Owner: GET list, POST create; POST runs/:runId/seen and runs/:runId/restore. */
  root: '/api/schedules',
  /** Agent (hook token + X-Commando-Pane): list, create, update, delete, run, report. */
  agent: '/api/schedules/agent',
} as const

export const SCHEDULE_NAME_MAX = 80
export const SCHEDULE_PROMPT_MAX_BYTES = 64 * 1024
export const SCHEDULE_SUMMARY_MAX = 500
/** Runs kept per schedule; older ones are dropped from history (their chats are untouched). */
export const SCHEDULE_RUN_HISTORY = 100

export type ScheduleTrigger =
  | { kind: 'cron'; expression: string; timezone: string }
  | { kind: 'once'; at: number }

export type ScheduleAgent = {
  provider: ChatLaunchProvider
  /** Claude profile folder (`~/.claude…`); only for claude-chat. */
  configDir?: string
  /** The CODEX_HOME of the Codex chat or terminal that made it; only for codex-chat. */
  codexHome?: string
  model?: string
  permissionMode: ChatPermissionMode
}

export type ScheduleCreator =
  | { kind: 'user' }
  | { kind: 'agent'; targetId: string; label: string }

export type Schedule = {
  id: string
  name: string
  prompt: string
  trigger: ScheduleTrigger
  agent: ScheduleAgent
  /** Where runs start: a repository checkout or any folder. Absent → the run's own output folder. */
  cwd?: string
  /** Start each run on a fresh worktree of `cwd`'s repository. */
  worktree: boolean
  enabled: boolean
  /** The next due time; null when disabled or a one-off has fired. */
  nextRunAt: number | null
  createdAt: number
  updatedAt: number
  createdBy: ScheduleCreator
}

export type ScheduleRunStatus =
  /** Recorded, chat being created. */
  | 'starting'
  | 'running'
  | 'needs_you'
  /** The agent finished its turn. */
  | 'done'
  | 'failed'
  | 'skipped'

export type ScheduleRunReason = 'schedule' | 'catch_up' | 'manual'

/** What the agent concluded: `flagged` pushes to the phone, `quiet` doesn't. */
export type ScheduleRunVerdict = 'flagged' | 'quiet'

export type ScheduleRun = {
  id: string
  scheduleId: string
  /** 1-based, per schedule. */
  number: number
  reason: ScheduleRunReason
  /** The occurrence this run is for (for a manual run, when it was asked for). */
  dueAt: number
  status: ScheduleRunStatus
  startedAt?: number
  endedAt?: number
  /** Why a run was skipped or failed, e.g. "Previous run still going". */
  detail?: string
  /** For a skipped entry that stands for several missed occurrences. */
  missedCount?: number
  verdict?: ScheduleRunVerdict
  /** The agent's one-line report, or the chat's last headline. */
  summary?: string
  /** The chat this run opened. targetId is stable across tmux restarts. */
  chat?: { targetId: string; paneId: string; sessionName: string; cwd: string; worktree?: string }
  /** Folder for this run's outputs (briefs, decks, data). */
  outputDir?: string
  /** Last time someone worked in the chat after the run finished; retention counts from it. */
  activeAt?: number
  archivedAt?: number
  /** When the owner last opened this run in Schedules. */
  seenAt?: number
}

/** Days a finished run's chat stays open before it is archived. */
export const SCHEDULE_RETENTION_DAYS = 7

export type SchedulesResponse = { schedules: Schedule[]; runs: ScheduleRun[] }

/** Create/update body. `agent` fields left out take the caller's (agent) or the profile default (owner). */
export type ScheduleInput = {
  name?: string
  prompt?: string
  cron?: string
  timezone?: string
  /** One-off run time, epoch ms or ISO 8601. */
  at?: number | string
  provider?: ChatLaunchProvider
  configDir?: string
  /** null clears it, so runs use the profile's default model. */
  model?: string | null
  permissionMode?: ChatPermissionMode
  cwd?: string | null
  worktree?: boolean
  enabled?: boolean
}

export type ScheduleReportInput = { verdict: ScheduleRunVerdict; summary: string }

export class ScheduleInputError extends Error {}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const PROMPT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u
const ID = /^sch-[0-9a-f]{12}$/
const RUN_ID = /^run-[0-9a-f]{12}$/

export const isScheduleId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)
/** A finished run whose result the owner hasn't opened since it ended. Needs-you runs are counted on their own. */
export const isUnreadRun = (run: ScheduleRun): boolean =>
  (run.status === 'done' || run.status === 'failed') && (run.seenAt ?? 0) < (run.endedAt ?? 1)

export const isScheduleRunId = (value: unknown): value is string => typeof value === 'string' && RUN_ID.test(value)

export function validScheduleName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || name.length > SCHEDULE_NAME_MAX || CONTROL.test(name)) throw new ScheduleInputError(`name must be 1–${SCHEDULE_NAME_MAX} characters without control characters`)
  return name
}

export function validSchedulePrompt(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new ScheduleInputError('prompt is required')
  if (new TextEncoder().encode(value).length > SCHEDULE_PROMPT_MAX_BYTES) throw new ScheduleInputError('prompt must be at most 64 KB')
  if (PROMPT_CONTROL.test(value)) throw new ScheduleInputError('prompt contains unsupported control characters')
  return value
}

export function validTimezone(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 64) throw new ScheduleInputError('timezone must be an IANA name such as Europe/London')
  try { new Intl.DateTimeFormat('en', { timeZone: value }) } catch { throw new ScheduleInputError(`Unknown timezone ${JSON.stringify(value)}`) }
  return value
}

export function validSummary(value: unknown): string {
  const text = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
  if (!text || text.length > SCHEDULE_SUMMARY_MAX) throw new ScheduleInputError(`summary must be 1–${SCHEDULE_SUMMARY_MAX} characters`)
  return text
}

/** One-off times: epoch ms or an ISO 8601 string with a date and time. */
export function parseOnceAt(value: unknown): number {
  const at = typeof value === 'number' ? value : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN
  if (!Number.isFinite(at)) throw new ScheduleInputError('at must be epoch milliseconds or an ISO 8601 date-time')
  return at
}

/**
 * The mode scheduled runs use unless told otherwise: nobody is watching when they start, so each
 * provider's most autonomous mode it can launch in short of bypassing permissions (Cursor auto,
 * Codex workspace access, otherwise accept edits). Claude's auto depends on the model, so a new
 * Claude chat can't be launched in it.
 */
export function defaultSchedulePermissionMode(provider: ChatLaunchProvider): ChatPermissionMode {
  if (provider === 'cursor-chat') return 'auto'
  if (provider === 'codex-chat') return 'default'
  return 'acceptEdits'
}

/** Modes a schedule may use: those a new chat of the provider can be launched in. */
export function schedulePermissionModes(provider: ChatLaunchProvider): ChatPermissionMode[] {
  return chatPermissionModes(provider).map((mode) => mode.value)
}

export function validScheduleProvider(value: unknown): ChatLaunchProvider {
  if (!isChatLaunchProvider(value)) throw new ScheduleInputError('provider must be one of claude-chat, codex-chat, muse-chat, cursor-chat, deepseek-chat, gpt-chat')
  return value
}

export function describeTrigger(trigger: ScheduleTrigger): string {
  return trigger.kind === 'once' ? `Once at ${new Date(trigger.at).toISOString()}` : `${trigger.expression} (${trigger.timezone})`
}

/** Runs that still hold their chat's attention: a new occurrence is skipped while one is live. */
/** History order: the most recently due run first. */
export function newestRunFirst(a: ScheduleRun, b: ScheduleRun): number {
  return b.dueAt - a.dueAt || b.number - a.number
}

export function isLiveRun(run: Pick<ScheduleRun, 'status'>): boolean {
  return run.status === 'starting' || run.status === 'running' || run.status === 'needs_you'
}
