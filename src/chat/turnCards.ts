import type { ChatItem } from '../../shared/agent-chat'
import type { QuietTimelineRow } from '../../shared/chat-timeline'
import type { TurnRecord, TurnRecordFile } from '../../shared/turn-recap'

/**
 * The records of the chat's current conversation, as Details shows them: a record names the
 * conversation it ran in (a chat pane's provider and session id). Records from before turns
 * named theirs are kept and placed by time; until the chat has a session id, none that name one show.
 */
export function conversationRecords(records: readonly TurnRecord[] | undefined, session: { provider: string; sessionId?: string }): readonly TurnRecord[] | undefined {
  if (!records?.length) return records
  const own = records.filter((record) => !record.agentSession
    || (record.agentSession.provider === session.provider && record.agentSession.id === session.sessionId))
  return own.length === records.length ? records : own
}

/**
 * Which chat turn each record recaps, one (merged) record per turn.
 *
 * A chat record names the chat turn its work ended in (`turnId`), which survives a host
 * resume; a record naming a turn that isn't loaded has no card. Older records without one
 * go by time: a chat pane's record ends at the done run's `settledAt`, so it recaps the newest
 * main-agent turn that had started by then. The agent can finish, then work again in the same
 * turn without a new message (a background job or subagent waking it); those records merge
 * into one card, which stays up while the turn works again. A turn that has never finished
 * has no record, so no card.
 */
export function recordsByChatTurn(items: readonly ChatItem[], records: readonly TurnRecord[] | undefined): Map<string, TurnRecord> {
  const matched = new Map<string, TurnRecord>()
  if (!records?.length) return matched
  // Main-agent turns in the order they started. A card the timeline synthesises for a
  // tile event borrows its neighbour's turn id, and starts nothing.
  const starts = new Map<string, number>()
  for (const item of items) {
    if (item.parentToolUseId || (item.kind === 'user_message' && item.tileEvents?.length && !item.text)) continue
    const start = starts.get(item.turnId)
    if (start === undefined || item.createdAt < start) starts.set(item.turnId, item.createdAt)
  }
  const newestFirst = [...starts].sort((left, right) => right[1] - left[1])
  const byTurn = new Map<string, TurnRecord[]>()
  for (const record of [...records].sort((left, right) => left.endedAt - right.endedAt)) {
    // Cursor's turn ids restart with each host, so only its timing places a card (the daemon no longer records them).
    const named = record.agentSession?.provider === 'cursor' ? undefined : record.turnId
    const turnId = named !== undefined
      ? starts.has(named) ? named : undefined
      : newestFirst.find(([, start]) => start <= record.endedAt)?.[0]
    if (turnId !== undefined) byTurn.set(turnId, [...byTurn.get(turnId) ?? [], record])
  }
  for (const [turnId, parts] of byTurn) matched.set(turnId, mergeTurnRecords(parts))
  return matched
}

/** Merged cards by their newest part, so an unchanged turn keeps the same object (and its memoised card skips). */
const merges = new WeakMap<TurnRecord, { parts: readonly TurnRecord[]; merged: TurnRecord }>()

/**
 * One record for a turn the agent finished more than once, oldest part first. Each part
 * holds only its own stretch of work, so counts add up; lists join, a check keeps its latest
 * state, and the newest outcome leads. The oldest part's key stays the card's key.
 */
export function mergeTurnRecords(parts: readonly TurnRecord[]): TurnRecord {
  if (parts.length === 1) return parts[0]!
  const newest = parts.at(-1)!
  const cached = merges.get(newest)
  if (cached && cached.parts.length === parts.length && cached.parts.every((part, index) => part === parts[index])) return cached.merged
  const oldest = parts[0]!
  const paths = new Map<string, TurnRecordFile>()
  let files: TurnRecord['files'], unlisted = 0
  for (const part of parts) {
    if (!part.files) continue
    files = { count: 0, additions: (files?.additions ?? 0) + part.files.additions, deletions: (files?.deletions ?? 0) + part.files.deletions }
    unlisted += part.files.count - (part.files.paths?.length ?? 0)
    for (const file of part.files.paths ?? []) {
      const seen = paths.get(file.path)
      paths.set(file.path, { path: file.path, additions: (seen?.additions ?? 0) + file.additions, deletions: (seen?.deletions ?? 0) + file.deletions })
    }
  }
  if (files) files = { ...files, count: paths.size + unlisted, ...(paths.size ? { paths: [...paths.values()] } : {}) }
  const union = <T>(list: (part: TurnRecord) => readonly T[] | undefined, key: (value: T) => string, combine = (_older: T, newer: T) => newer) => {
    const values = new Map<string, T>()
    for (const part of parts) for (const value of list(part) ?? []) {
      const seen = values.get(key(value))
      values.set(key(value), seen === undefined ? value : combine(seen, value))
    }
    return values.size ? [...values.values()] : undefined
  }
  const tools = parts.reduce((total, part) => total + (part.tools ?? 0), 0)
  const starts = parts.flatMap((part) => part.startedAt === undefined ? [] : [part.startedAt])
  const checks = union((part) => part.checks, (check) => check.label)
  const prs = union((part) => part.prs, (pr) => `${pr.repo.toLowerCase()}#${pr.number}`, (older, newer) => older.relation === 'created' ? older : newer)
  const tiles = union((part) => part.tiles, (tile) => tile.id)
  const screenshots = union((part) => part.screenshots, (folder) => folder.folderId)
  const asks = union((part) => part.asks, (ask) => ask.key)
  const prompt = parts.find((part) => part.prompt)?.prompt
  const { files: _files, tools: _tools, checks: _checks, prs: _prs, tiles: _tiles, screenshots: _screenshots, asks: _asks, prompt: _prompt, startedAt: _startedAt, ...identity } = newest
  const merged: TurnRecord = {
    ...identity,
    turnKey: oldest.turnKey,
    endedAt: Math.max(...parts.map((part) => part.endedAt)),
    ...(starts.length ? { startedAt: Math.min(...starts) } : {}),
    ...(prompt ? { prompt } : {}),
    ...(tools ? { tools } : {}),
    ...(files ? { files } : {}),
    ...(checks ? { checks } : {}),
    ...(prs ? { prs } : {}),
    ...(tiles ? { tiles } : {}),
    ...(screenshots ? { screenshots } : {}),
    ...(asks ? { asks } : {}),
  }
  merges.set(newest, { parts: [...parts], merged })
  return merged
}

/**
 * The row each card follows: the last row of its turn, preferring the agent's reply over
 * a tile-event card the user sent after it.
 */
export function turnCardRows(rows: readonly QuietTimelineRow[], byTurn: ReadonlyMap<string, TurnRecord>): Map<number, TurnRecord> {
  const cards = new Map<number, TurnRecord>()
  if (!byTurn.size) return cards
  const last = new Map<string, number>()
  const lastAgent = new Map<string, number>()
  rows.forEach((row, index) => {
    for (const item of 'item' in row ? [row.item] : row.items) {
      if (!byTurn.has(item.turnId)) continue
      last.set(item.turnId, index)
      if (row.kind !== 'user') lastAgent.set(item.turnId, index)
    }
  })
  for (const [turnId, record] of byTurn) {
    const index = lastAgent.get(turnId) ?? last.get(turnId)
    if (index !== undefined) cards.set(index, record)
  }
  return cards
}
