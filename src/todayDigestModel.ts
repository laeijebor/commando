import type { AgentStatus, SessionAsk, SessionBrief, TmuxPane, TmuxSession } from '../shared/protocol'
import type { TurnRecord, TurnRecordCheck, TurnRecordDetails, TurnRecordFile, TurnRecordPr } from '../shared/turn-recap'
import { paneAsks } from './chat/sessionAsks'
import { splitTurnsByConversation, type TurnRecordsByTarget } from './turnRecapItems'

/**
 * The Today digest: every pane's turns in a time window, grouped by what they need from the
 * user. Built from what the client already holds (turn records, briefs, statuses, panes), so
 * opening it costs nothing.
 */

/** Which turns count: since local midnight, or since the user last looked at the page. */
export type DigestWindowMode = 'today' | 'since_last_look'
export const DEFAULT_DIGEST_WINDOW: DigestWindowMode = 'today'

/** `ask`: open questions; `needs`: ended needing the user without one; `stalled`: stopped. */
export type DigestState = 'ask' | 'needs' | 'stalled' | 'working' | 'done'
export type DigestGroupId = 'needs' | 'active' | 'done'
export type DigestFilter = 'needs' | 'asks' | 'prs_opened' | 'prs_merged'

export const DIGEST_GROUPS: ReadonlyArray<{ id: DigestGroupId; label: string; fold?: number }> = [
  { id: 'needs', label: 'Needs you' },
  { id: 'active', label: 'Active' },
  { id: 'done', label: 'Finished', fold: 6 },
]

export type DigestSession = {
  paneId: string
  targetId: string
  sessionId: string
  name: string
  repo?: string
  provider?: string
  state: DigestState
  group: DigestGroupId
  /** Every conversation's turns inside the window, newest first. */
  turns: TurnRecord[]
  /** The current conversation's newest turn, inside the window or not. */
  latest?: TurnRecord
  outcome: string
  /** When the newest turn shown ended. */
  outcomeAt?: number
  /** Newest activity, for sorting Active and Finished. */
  lastAt: number
  /** Since when the session has waited on the user (Needs you only). */
  waitingSince?: number
  asks: readonly SessionAsk[]
  /** The window's turns folded into one set of chips. */
  chips: TurnRecordDetails
  /** `repo#number` keys of PRs the window's turns opened. */
  prsOpened: string[]
  /** PRs the window's turns opened or pushed to. */
  prsWorked: Array<Pick<TurnRecordPr, 'repo' | 'number'>>
  /** `repo#number` keys of `prsWorked` that are merged now (see `withMergedPrs`). */
  prsMerged: string[]
  ended: boolean
}

export type DigestCounts = { turns: number; sessions: number; prsOpened: number; prsMerged: number; needYou: number; questions: number }
export type Digest = {
  since: number
  groups: Array<{ id: DigestGroupId; label: string; fold?: number; sessions: DigestSession[] }>
  counts: DigestCounts
}

/** What the digest reads per pane, whatever the window. */
export type DigestPanesInput = {
  records: TurnRecordsByTarget
  briefs: Readonly<Record<string, SessionBrief>>
  statuses: Readonly<Record<string, AgentStatus>>
  panes: readonly TmuxPane[]
  sessions: readonly TmuxSession[]
}

export type DigestInput = DigestPanesInput & {
  /** Window start (ms). */
  since: number
  /** Whether a PR the pane opened or pushed to is merged now. */
  isMerged?: MergedPr
}

export type MergedPr = (paneId: string, repo: string, number: number) => boolean

export function startOfLocalDay(now: number): number {
  const date = new Date(now)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** The window's start: local midnight, or the last look (midnight when there was none, never in the future). */
export function digestWindowStart(mode: DigestWindowMode, now: number, lastLookAt?: number | null): number {
  if (mode === 'today' || lastLookAt === undefined || lastLookAt === null) return startOfLocalDay(now)
  return Math.min(lastLookAt, now)
}

export const prKey = (pr: Pick<TurnRecordPr, 'repo' | 'number'>) => `${pr.repo.toLowerCase()}#${pr.number}`

/**
 * A turn's own "needs you" or "stopped" only counts while it is the pane's latest settle, as
 * Commander's inbox has it: an older record must never ask for attention on a later turn.
 */
function settledTurn(latest: TurnRecord | undefined, status: AgentStatus | undefined): TurnRecord | undefined {
  if (!latest || !status || status.status === 'working' || status.status === 'needs_input') return undefined
  return latest.endedAt === status.settledAt || latest.endedAt === status.details?.recap?.completedAt ? latest : undefined
}

function classify(asks: readonly SessionAsk[], status: AgentStatus | undefined, latest: TurnRecord | undefined, ended: boolean): DigestState {
  if (asks.length) return 'ask'
  if (status?.status === 'needs_input') return 'needs'
  if (status?.status === 'working') return 'working'
  if (ended) return 'done'
  if (status?.status === 'failed') return 'stalled'
  const settled = settledTurn(latest, status)
  if (settled?.kind === 'needs_you') return 'needs'
  if (settled?.kind === 'stalled') return 'stalled'
  return 'done'
}

type PaneView = {
  pane: TmuxPane
  brief?: SessionBrief
  status?: AgentStatus
  /** Every conversation's turns, newest first. */
  records: TurnRecord[]
  /** The current conversation's newest turn: only it decides what the pane needs now. */
  latest?: TurnRecord
  asks: readonly SessionAsk[]
  ended: boolean
  state: DigestState
}

function paneViews({ records, briefs, statuses, panes }: DigestPanesInput): PaneView[] {
  return panes.flatMap((pane) => {
    if (!pane.targetId || pane.empty) return []
    const stored = briefs[pane.id]
    const brief = stored && (!stored.targetId || stored.targetId === pane.targetId) ? stored : undefined
    const status = statuses[pane.id]
    const all = [...records[pane.targetId] ?? []].sort((left, right) => right.endedAt - left.endedAt)
    // The Recap's rule for what the pane is doing now: its current conversation.
    const latest = splitTurnsByConversation(all, brief ?? {}).current[0]
    const asks = paneAsks(brief, pane)
    const ended = brief?.agentSessionEnded === true
    return [{ pane, ...(brief ? { brief } : {}), ...(status ? { status } : {}), records: all, ...(latest ? { latest } : {}), asks, ended, state: classify(asks, status, latest, ended) }]
  })
}

/** The nav badge: sessions that need you and open questions, which no window changes. */
export function todayAttention(input: DigestPanesInput): Pick<DigestCounts, 'needYou' | 'questions'> {
  const views = paneViews(input)
  return { needYou: views.filter((view) => GROUP[view.state] === 'needs').length, questions: views.reduce((total, view) => total + view.asks.length, 0) }
}

const GROUP: Record<DigestState, DigestGroupId> = { ask: 'needs', needs: 'needs', stalled: 'needs', working: 'active', done: 'done' }

/** The window's turns as one chip set: each PR once, files summed, each check's newest state. */
export function aggregateTurnDetails(turns: readonly TurnRecord[], asks: readonly SessionAsk[] = []): TurnRecordDetails {
  const prs = new Map<string, TurnRecordPr>()
  const checks = new Map<string, TurnRecordCheck>()
  const tiles = new Map<string, NonNullable<TurnRecordDetails['tiles']>[number]>()
  const screenshots = new Map<string, NonNullable<TurnRecordDetails['screenshots']>[number]>()
  const paths = new Map<string, TurnRecordFile>()
  let files: TurnRecordDetails['files']
  let allPaths = true
  // Newest first: the newest state of each check wins, and "opened" wins over later pushes.
  for (const turn of turns) {
    for (const pr of turn.prs ?? []) {
      const known = prs.get(prKey(pr))
      if (!known || pr.relation === 'created') prs.set(prKey(pr), { ...pr })
    }
    for (const check of turn.checks ?? []) if (!checks.has(check.label)) checks.set(check.label, check)
    for (const tile of turn.tiles ?? []) if (!tiles.has(tile.id)) tiles.set(tile.id, tile)
    for (const folder of turn.screenshots ?? []) if (!screenshots.has(folder.folderId)) screenshots.set(folder.folderId, folder)
    if (turn.files) {
      files = { count: (files?.count ?? 0) + turn.files.count, additions: (files?.additions ?? 0) + turn.files.additions, deletions: (files?.deletions ?? 0) + turn.files.deletions }
      if (!turn.files.paths?.length) allPaths = false
      for (const file of turn.files.paths ?? []) {
        const known = paths.get(file.path)
        paths.set(file.path, { path: file.path, additions: (known?.additions ?? 0) + file.additions, deletions: (known?.deletions ?? 0) + file.deletions })
      }
    }
  }
  // When every turn named its files, a file edited twice counts once.
  if (files && allPaths && paths.size) files = { ...files, count: paths.size, paths: [...paths.values()] }
  return {
    ...(prs.size ? { prs: [...prs.values()] } : {}),
    ...(files ? { files } : {}),
    ...(checks.size ? { checks: [...checks.values()] } : {}),
    ...(tiles.size ? { tiles: [...tiles.values()] } : {}),
    ...(screenshots.size ? { screenshots: [...screenshots.values()] } : {}),
    ...(asks.length ? { asks: asks.map((ask) => ({ key: ask.key, question: ask.question })) } : {}),
  }
}

export function buildTodayDigest(input: DigestInput): Digest {
  const { sessions, since, isMerged } = input
  const sessionNames = new Map(sessions.map((session) => [session.id, session.name]))
  const list: DigestSession[] = []
  for (const { pane, brief, status, records, latest, asks, ended, state } of paneViews(input)) {
    const group = GROUP[state]
    // Every conversation's turns count: a /clear at noon keeps the morning's work.
    const turns = records.filter((turn) => turn.endedAt >= since)
    // Waiting on the user and working show whatever the window; finished only with turns in it.
    if (group === 'done' && !turns.length) continue
    const working = state === 'working'
    // A permission prompt pauses a turn without ending it, so no record says what it waits on.
    const paused = status?.status === 'needs_input' && (latest === undefined || status.updatedAt > latest.endedAt)
    const outcome = (working || paused ? status?.summary || brief?.headline : undefined) || (turns[0] ?? latest)?.outcome || brief?.headline || status?.summary || ''
    // An ask can come mid-turn, so it waits from when it was asked.
    const waitingSince = group !== 'needs' ? undefined
      : state === 'ask' ? Math.min(...asks.map((ask) => ask.askedAt))
      : paused ? status!.updatedAt : latest?.endedAt ?? status?.updatedAt ?? since
    const prsOpened = new Set<string>()
    const prsWorked = new Map<string, Pick<TurnRecordPr, 'repo' | 'number'>>()
    for (const turn of turns) {
      for (const pr of turn.prs ?? []) {
        if (pr.relation === 'created') prsOpened.add(prKey(pr))
        if (pr.relation === 'created' || pr.relation === 'pushed') prsWorked.set(prKey(pr), { repo: pr.repo, number: pr.number })
      }
    }
    const newest = turns[0] ?? latest
    list.push({
      paneId: pane.id, targetId: pane.targetId, sessionId: pane.sessionId,
      name: sessionNames.get(pane.sessionId) ?? brief?.sessionName ?? pane.title,
      ...(pane.repo?.name ? { repo: pane.repo.name } : {}),
      ...(status?.provider && status.provider !== 'unknown' ? { provider: status.provider } : newest?.agentSession ? { provider: newest.agentSession.provider } : {}),
      state, group, turns, ...(latest ? { latest } : {}), outcome,
      ...(newest ? { outcomeAt: newest.endedAt } : {}),
      lastAt: Math.max(newest?.endedAt ?? 0, working ? status?.updatedAt ?? 0 : 0),
      ...(waitingSince !== undefined ? { waitingSince } : {}),
      asks, chips: aggregateTurnDetails(turns, asks),
      prsOpened: [...prsOpened], prsWorked: [...prsWorked.values()], prsMerged: [], ended,
    })
  }
  const groups = DIGEST_GROUPS.map((group) => ({
    ...group,
    sessions: list.filter((session) => session.group === group.id).sort((left, right) => (
      // Needs you: the shortest wait first, so the oldest wait ends the group.
      group.id === 'needs' ? (right.waitingSince ?? 0) - (left.waitingSince ?? 0) : right.lastAt - left.lastAt
    ) || left.name.localeCompare(right.name)),
  }))
  const needs = groups.find((group) => group.id === 'needs')!.sessions
  const digest: Digest = {
    since,
    groups,
    counts: {
      turns: list.reduce((total, session) => total + session.turns.length, 0),
      sessions: list.length,
      prsOpened: new Set(list.flatMap((session) => session.prsOpened)).size,
      prsMerged: 0,
      needYou: needs.length,
      questions: list.reduce((total, session) => total + session.asks.length, 0),
    },
  }
  return isMerged ? withMergedPrs(digest, isMerged) : digest
}

/**
 * Marks the PRs the window's turns opened or pushed to that are merged now. Reviews and comments
 * don't count, and a PR worked on in the window was merged after that work, so inside it.
 */
export function withMergedPrs(digest: Digest, isMerged: MergedPr): Digest {
  const merged = new Set<string>()
  const groups = digest.groups.map((group) => ({
    ...group,
    sessions: group.sessions.map((session) => {
      const prsMerged = session.prsWorked.filter((pr) => isMerged(session.paneId, pr.repo, pr.number)).map(prKey)
      for (const key of prsMerged) merged.add(key)
      return { ...session, prsMerged }
    }),
  }))
  return { ...digest, groups, counts: { ...digest.counts, prsMerged: merged.size } }
}

export function matchesDigestFilter(session: DigestSession, filter: DigestFilter | null): boolean {
  switch (filter) {
    case null: return true
    case 'needs': return session.group === 'needs'
    case 'asks': return session.asks.length > 0
    case 'prs_opened': return session.prsOpened.length > 0
    case 'prs_merged': return session.prsMerged.length > 0
  }
}

/** A wait or age: `6m`, `5h 51m`, `2d 3h`. */
export function digestDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`
}

/** When the user last left the Today page, per host. */
export const DIGEST_LAST_LOOK_STORAGE_KEY = 'commando.today-digest.last-look'

const lastLookKey = (host: string) => host === 'local' ? DIGEST_LAST_LOOK_STORAGE_KEY : `${DIGEST_LAST_LOOK_STORAGE_KEY}.${host}`

export function storedDigestLastLook(host = 'local'): number | null {
  try {
    const value = Number(window.localStorage.getItem(lastLookKey(host)))
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

export function storeDigestLastLook(at: number, host = 'local'): void {
  try {
    window.localStorage.setItem(lastLookKey(host), String(Math.round(at)))
  } catch {
    // The window falls back to midnight when storage is unavailable.
  }
}
