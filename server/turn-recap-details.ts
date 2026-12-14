import type { ChatItem } from '../shared/agent-chat.js'
import type { AgentStatus, SessionBrief, WebPane } from '../shared/protocol.js'
import type { TurnRecordDetails, TurnRecordFile, TurnRecordPr } from '../shared/turn-recap.js'
import type { PanePrRecord } from './pane-pr-records.js'

type Sources = {
  status: AgentStatus
  /** Chat panes only: the timeline, which knows each file's +/−. */
  items?: readonly ChatItem[]
  brief?: Pick<SessionBrief, 'screenshots' | 'asks'>
  prs?: readonly PanePrRecord[]
  webPanes?: readonly WebPane[]
  /** Anything at or before this belongs to an earlier turn. */
  since: number | undefined
  /** When the turn ended; a chat item created after it belongs to a later turn. */
  until?: number | undefined
  /** The chat turn the previous record ended in; chat items after it are this turn's, whatever their times. */
  previousTurnId?: string | undefined
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A chat turn id that names the same turn after a resumed host replays the history, or
 * undefined for one that doesn't, whose records then go by time:
 * - Claude (and DeepSeek, which runs on it) use `turn-<uuid>` with the transcript entry's uuid, live and replayed;
 * - Codex and Muse use their servers' own turn ids both ways (not the placeholder before the first turn);
 * - Cursor counts `turn-N` live but replays `history-N`, and the count restarts with the host.
 */
export function stableChatTurnId(provider: string, turnId: string | undefined): string | undefined {
  if (!turnId) return undefined
  switch (provider) {
    case 'claude': case 'deepseek': return turnId.startsWith('turn-') && UUID.test(turnId.slice(5)) ? turnId : undefined
    case 'codex': return turnId === 'codex-start' ? undefined : turnId
    case 'muse': return turnId === 'muse-start' ? undefined : turnId
    default: return undefined
  }
}

/** The main-agent chat items that existed when a turn ended. */
function mainItems(items: readonly ChatItem[] | undefined, until: number | undefined): ChatItem[] {
  return (items ?? []).filter((item) => !item.parentToolUseId && (until === undefined || item.createdAt <= until))
}

/** A card the timeline adds for tile events borrows its neighbour's turn id and is no part of a turn. */
function tileEventCard(item: ChatItem): boolean {
  return item.kind === 'user_message' && Boolean(item.tileEvents?.length) && !item.text
}

/** Compaction as the chat shows it: Claude's (and Muse's) notice, or Codex's own compaction item. */
function compaction(item: ChatItem): boolean {
  return (item.kind === 'notice' && item.level === 'info' && /\bcompacted\b/i.test(item.text))
    || (item.kind === 'tool' && item.toolName === 'contextCompaction')
}

/**
 * How the chat turn that just ended went, from the main-agent items of that turn only: the
 * reply it gave (none when it gave none, rather than an earlier turn's), and whether all it
 * did was compact the conversation (`/compact`), which has nothing of its own to recap.
 */
export function chatTurnEnding(items: readonly ChatItem[] | undefined): { reply?: string; compacted: boolean } {
  const main = mainItems(items, undefined).filter((item) => !tileEventCard(item))
  const turnId = main.at(-1)?.turnId
  const own = main.filter((item) => item.turnId === turnId)
  const reply = [...own].reverse().find((item) => item.kind === 'assistant_message' && item.text.trim())
  const compacted = !reply && own.some(compaction)
    && !own.some((item) => item.kind === 'command' || item.kind === 'file_change' || (item.kind === 'tool' && !compaction(item)))
  return { ...(reply?.kind === 'assistant_message' ? { reply: reply.text } : {}), compacted }
}

/** The chat turn a finished turn's work ended in, when the provider's ids survive a resume. */
export function chatTurnId(provider: string, items: readonly ChatItem[] | undefined, until: number | undefined): string | undefined {
  return stableChatTurnId(provider, mainItems(items, until).at(-1)?.turnId)
}

/** What a finished turn touched, from the state the daemon already holds when it ends. */
export function gatherTurnDetails({ status, items, brief, prs = [], webPanes = [], since, until, previousTurnId }: Sources): TurnRecordDetails {
  const inTurn = (at: number | undefined) => at !== undefined && (since === undefined || at > since)
  const paneId = status.paneId
  const own = ownChatItems(mainItems(items, until), inTurn, previousTurnId)
  const prompt = [...own].reverse().find((item) => item.kind === 'user_message')
  const byPath = new Map<string, TurnRecordFile>()
  for (const item of own) {
    if (item.kind !== 'file_change' || item.isError) continue
    const file = byPath.get(item.path) ?? { path: item.path, additions: 0, deletions: 0 }
    byPath.set(item.path, { path: item.path, additions: file.additions + item.additions, deletions: file.deletions + item.deletions })
  }
  const paths = [...byPath.values()]
  const changes = status.details?.changes
  const files = paths.length
    ? { count: paths.length, additions: sum(paths, 'additions'), deletions: sum(paths, 'deletions'), paths }
    : changes?.fileCount ? { count: changes.fileCount, additions: changes.additions, deletions: changes.deletions } : undefined
  const tools = items ? own.filter((item) => item.kind === 'command' || item.kind === 'tool' || item.kind === 'file_change').length : 0
  // A hook's checks reset with each prompt, so the ones still listed are this turn's final states.
  const checks = (status.details?.checks ?? []).map(({ label, status: state }) => ({ label, status: state }))
  const pullRequests: TurnRecordPr[] = prs.flatMap((record): TurnRecordPr[] => {
    if (record.created !== false && inTurn(record.at)) return [{ repo: record.repo, number: record.number, relation: 'created' }]
    return record.impact && inTurn(record.impactedAt) ? [{ repo: record.repo, number: record.number, relation: record.impact }] : []
  })
  const tiles = webPanes
    .filter((pane) => pane.anchorPaneId === paneId && pane.openedBy === 'agent' && inTurn(pane.createdAt))
    .map((pane) => ({ id: pane.id, title: pane.title || pane.url || 'Tile', kind: pane.content?.kind ?? 'page' as const }))
  const screenshots = (brief?.screenshots ?? []).filter((folder) => !folder.missing && inTurn(folder.updatedAt))
    .map((folder) => ({ folderId: folder.id, topic: folder.topic, imageCount: folder.imageCount }))
  const asks = (brief?.asks ?? []).filter((ask) => inTurn(ask.askedAt)).map(({ key, question }) => ({ key, question }))
  return {
    ...(prompt?.kind === 'user_message' && prompt.text.trim() ? { prompt: prompt.text } : {}),
    ...(tools ? { tools } : {}),
    ...(files ? { files } : {}),
    ...(checks.length ? { checks } : {}),
    ...(pullRequests.length ? { prs: pullRequests } : {}),
    ...(tiles.length ? { tiles } : {}),
    ...(screenshots.length ? { screenshots } : {}),
    ...(asks.length ? { asks } : {}),
  }
}

/**
 * A resumed host rebuilds its history with fresh `createdAt`s, so a chat turn's items are
 * found by turn where the previous record names one: everything after that turn's last item.
 * Work that resumed inside that same turn (a background wakeup, no new message) falls back to
 * times; so does a previous turn that has left the item window, or one recorded without an id.
 */
function ownChatItems(main: readonly ChatItem[], inTurn: (at: number) => boolean, previousTurnId: string | undefined): ChatItem[] {
  let boundary = -1
  if (previousTurnId) for (let index = main.length - 1; index >= 0; index--) if (main[index]!.turnId === previousTurnId) { boundary = index; break }
  if (boundary < 0) return main.filter((item) => inTurn(item.createdAt))
  const after = main.slice(boundary + 1)
  return after.length ? after : main.filter((item) => item.turnId === previousTurnId && inTurn(item.createdAt))
}

function sum(files: readonly TurnRecordFile[], key: 'additions' | 'deletions'): number {
  return files.reduce((total, file) => total + file[key], 0)
}
