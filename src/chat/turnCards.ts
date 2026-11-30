import type { ChatItem } from '../../shared/agent-chat'
import type { QuietTimelineRow } from '../../shared/chat-timeline'
import type { TurnRecord } from '../../shared/turn-recap'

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
 * Where each turn record's card goes in a chat timeline.
 *
 * A chat pane's record is keyed by the daemon's turn (working → done), which ends at the
 * done run's `settledAt` (`endedAt`); the daemon gathers its details from the main-agent
 * items created after the previous record ended. A chat turn (`turnId`) starts with the
 * user's message, so a record recaps the newest chat turn that had started by the time
 * the record ended. Turns older than the record history, or whose record hasn't arrived,
 * match nothing; a turn still running never shows a card.
 */
export function recordsByChatTurn(items: readonly ChatItem[], records: readonly TurnRecord[] | undefined, working: boolean): Map<string, TurnRecord> {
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
  for (const record of [...records].sort((left, right) => left.endedAt - right.endedAt)) {
    const turn = newestFirst.find(([, start]) => start <= record.endedAt)
    // Two records can end in one chat turn (work resumed without a new message); the newer one wins.
    if (turn) matched.set(turn[0], record)
  }
  // A record that ended inside the running turn is still its own: it waits there, unshown, rather than land on an earlier turn.
  if (working && newestFirst[0]) matched.delete(newestFirst[0][0])
  return matched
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
