import type { AgentSessionRef, AgentStatusKind, SessionBrief, SessionBriefUpdate } from './protocol.js'
import { TURN_RECORDS_PER_TARGET, type TurnRecord, type TurnRecordCheck } from './turn-recap.js'

/**
 * Folds the worklog's updates into the turns they happened in. Lifecycle rows a hook
 * wrote (`tests: running`, `Task started: …`, the prompt itself) become part of their
 * turn, shown again under "Show events"; what the agent posted itself stays visible in
 * its turn. Updates older than the turn history keep a row of their own, so nothing the
 * old Activity timeline showed is lost.
 */

export type RecapTurnStatus = 'running' | 'waiting' | 'done' | 'stalled'
export type RecapTurn = {
  key: string
  record?: TurnRecord
  status: RecapTurnStatus
  outcome: string
  prompt?: string
  /** When it ended, or for the running turn when it last changed. */
  at: number
  /** Hook-written rows, newest first; shown with "Show events". */
  events: SessionBriefUpdate[]
  /** Rows the agent posted, newest first; always shown. */
  notes: SessionBriefUpdate[]
  /** The running turn's check states so far, read from its lifecycle rows. */
  liveChecks?: TurnRecordCheck[]
}
export type RecapItem = { kind: 'turn'; turn: RecapTurn } | { kind: 'update'; update: SessionBriefUpdate }

type Input = {
  records: readonly TurnRecord[]
  updates: readonly SessionBriefUpdate[]
  state: AgentStatusKind
  /** What the pane is doing now, for the running turn's line. */
  headline: string
  /** Keys of asks still waiting for an answer. */
  openAsks?: ReadonlySet<string>
  /** The conversation's agent exited, so nothing in it waits on the user any more. */
  ended?: boolean
  /** When a running turn with nothing to date it happens (tests). */
  now?: number
}

const CHECK_TEXT = /^(.+): (running|passed|failed)$/

export const plural = (count: number, word: string) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`

/** A check's final state as one mark: `tests ✓`. */
export function checkMark(check: TurnRecordCheck): string {
  return check.status === 'passed' ? '✓' : check.status === 'failed' ? '✗' : '…'
}

/** "45s", "42m", "1h 5m". */
export function turnDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60), rest = minutes % 60
  return rest ? `${hours}h ${rest}m` : `${hours}h`
}

/** Recap items newest first. */
export function buildRecap({ records, updates, state, headline, openAsks = new Set(), ended = false, now = Date.now() }: Input): RecapItem[] {
  const turns = [...records].sort((left, right) => left.endedAt - right.endedAt)
  const sorted = [...updates].sort((left, right) => left.createdAt - right.createdAt)
  const last = turns.at(-1)
  const live = state === 'working' || state === 'needs_input'
  // The running turn starts at the prompt that followed the last finished turn.
  const promptAt = live
    ? [...sorted].reverse().find((update) => update.author === 'user' && update.createdAt > (last?.endedAt ?? -Infinity))?.createdAt
    : undefined
  // Without a prompt row (Codex reports only at turn end; opencode and Cursor may not write one),
  // everything after the last finished turn is the running one's, and with no finished turn yet, everything is.
  const inCurrent = (at: number) => promptAt !== undefined ? at >= promptAt : live && (last === undefined || at > last.endedAt)
  const buckets = turns.map(() => [] as SessionBriefUpdate[])
  const current: SessionBriefUpdate[] = []
  const loose: SessionBriefUpdate[] = []
  for (const update of sorted) {
    const at = update.createdAt
    if (inCurrent(at)) { current.push(update); continue }
    const index = turns.findIndex((turn) => at <= turn.endedAt)
    // Before the oldest turn's start is older than the history; after the last turn
    // (and before any new prompt) is that turn's wrap-up.
    if (index === 0 && turns[0]!.startedAt !== undefined && at < turns[0]!.startedAt - 5_000) loose.push(update)
    else if (index >= 0) buckets[index]!.push(update)
    else if (last) buckets[turns.length - 1]!.push(update)
    else loose.push(update)
  }
  const items: Array<RecapItem & { at: number }> = turns.map((record, index) => {
    const own = buckets[index]!
    const waiting = record === last && !live && !ended && (record.kind === 'needs_you' || Boolean(record.asks?.some((ask) => openAsks.has(ask.key))))
    return { kind: 'turn' as const, at: record.endedAt, turn: {
      key: record.turnKey, record, outcome: record.outcome,
      status: waiting ? 'waiting' : record.kind === 'stalled' ? 'stalled' : 'done',
      prompt: record.prompt ?? [...own].reverse().find((update) => update.author === 'user')?.text,
      at: record.endedAt, ...split(own, record),
    } }
  })
  for (const update of loose) items.push({ kind: 'update', update, at: update.createdAt })
  if (live) {
    const at = current.at(-1)?.createdAt ?? last?.endedAt ?? now
    const checks = new Map<string, TurnRecordCheck>()
    for (const update of current) {
      const match = update.source === 'hook' && update.kind === 'check' ? CHECK_TEXT.exec(update.text) : null
      if (match) checks.set(match[1]!, { label: match[1]!, status: match[2] as TurnRecordCheck['status'] })
    }
    items.push({ kind: 'turn', at: Number.MAX_SAFE_INTEGER, turn: {
      key: 'live', status: state === 'needs_input' ? 'waiting' : 'running', outcome: headline,
      prompt: current.find((update) => update.author === 'user')?.text, at, ...split(current),
      ...(checks.size ? { liveChecks: [...checks.values()] } : {}),
    } })
  }
  return items.sort((left, right) => right.at - left.at).map(({ at: _at, ...item }) => item as RecapItem)
}

function split(updates: readonly SessionBriefUpdate[], record?: TurnRecord): Pick<RecapTurn, 'events' | 'notes'> {
  const events: SessionBriefUpdate[] = [], notes: SessionBriefUpdate[] = []
  for (const update of [...updates].reverse()) {
    // A published folder is already the turn's screenshot chip.
    const folded = update.source === 'hook' || (update.kind === 'screenshots' && record?.screenshots?.some((folder) => folder.folderId === update.screenshotFolderId))
    ;(folded ? events : notes).push(update)
  }
  return { events, notes }
}

/** Day headings for the Recap: Today, Yesterday, then "27 Nov". */
export function recapDay(at: number, now = Date.now()): string {
  const day = new Date(at), today = new Date(now)
  const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.round((start(today) - start(day)) / 86_400_000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return day.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(day.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) })
}

export function recapTime(at: number): string {
  return new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

export function itemTime(item: RecapItem): number {
  return item.kind === 'turn' ? item.turn.at : item.update.createdAt
}

export type TurnRecordsByTarget = Readonly<Record<string, readonly TurnRecord[]>>

/** Each target's history newest first, as the daemon keeps it. */
export function turnRecordsByTarget(records: readonly TurnRecord[]): TurnRecordsByTarget {
  return records.reduce<TurnRecordsByTarget>(upsertTurnRecord, {})
}

/** Adds a record, or replaces the one with its turn key (a revised outcome). */
export function upsertTurnRecord(current: TurnRecordsByTarget, record: TurnRecord): TurnRecordsByTarget {
  const list = [record, ...(current[record.targetId] ?? []).filter((candidate) => candidate.turnKey !== record.turnKey)]
    .sort((left, right) => right.endedAt - left.endedAt).slice(0, TURN_RECORDS_PER_TARGET)
  return { ...current, [record.targetId]: list }
}

const sameSession = (left: AgentSessionRef, right: AgentSessionRef) => left.provider === right.provider && left.id === right.id

/**
 * Which conversation each turn ran in: the current one, one of `brief.earlierSessions` (by index),
 * or none still shown. Turns name their conversation; older records without one go by when the
 * previous conversation ended.
 */
export function splitTurnsByConversation(
  turns: readonly TurnRecord[],
  brief: Pick<SessionBrief, 'agentSession' | 'earlierSessions'>,
): { current: TurnRecord[]; earlier: TurnRecord[][] } {
  const sessions = brief.earlierSessions ?? []
  const current: TurnRecord[] = []
  const earlier = sessions.map(() => [] as TurnRecord[])
  // Earlier sessions are newest first; each covers the time after the one below it ended.
  const byTime = (record: TurnRecord): number => {
    if (record.endedAt > (sessions[0]?.endedAt ?? -Infinity)) return -1
    const index = sessions.findIndex((session, at) => record.endedAt <= session.endedAt && record.endedAt > (sessions[at + 1]?.endedAt ?? -Infinity))
    return index >= 0 ? index : -2
  }
  const place = (record: TurnRecord): number => {
    const own = record.agentSession
    if (own) {
      if (brief.agentSession && sameSession(own, brief.agentSession)) return -1
      const index = sessions.findIndex((session) => sameSession(session.agentSession, own))
      if (index >= 0) return index
      // A turn from another conversation that is no longer listed never shows as the current one's.
      if (brief.agentSession) return -2
    }
    return byTime(record)
  }
  for (const record of turns) {
    const index = place(record)
    if (index === -1) current.push(record)
    else if (index >= 0) earlier[index]!.push(record)
  }
  return { current, earlier }
}
