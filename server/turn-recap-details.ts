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
}

/** What a finished turn touched, from the state the daemon already holds when it ends. */
export function gatherTurnDetails({ status, items, brief, prs = [], webPanes = [], since }: Sources): TurnRecordDetails {
  const inTurn = (at: number | undefined) => at !== undefined && (since === undefined || at > since)
  const paneId = status.paneId
  const own = (items ?? []).filter((item) => !item.parentToolUseId && inTurn(item.createdAt))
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

function sum(files: readonly TurnRecordFile[], key: 'additions' | 'deletions'): number {
  return files.reduce((total, file) => total + file[key], 0)
}
