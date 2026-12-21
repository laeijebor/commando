import { TURN_BRIEF_MAX_CHARS, type TurnBriefKind } from './commander.js'
import type { PanePrImpact } from './pr-types.js'
import type { AgentSessionRef } from './protocol.js'

/**
 * Turn recap: one record per finished agent turn — what it achieved, what the user
 * asked, and what it touched. The daemon keeps a bounded history per pane target;
 * Details renders it as the Recap, and the chat turn card is meant to render the same record.
 */

export type TurnRecordFile = { path: string; additions: number; deletions: number }
export type TurnRecordFiles = {
  count: number
  additions: number
  deletions: number
  /** Per-file counts when the agent reported them (chat panes); terminal hooks only give totals. */
  paths?: TurnRecordFile[]
}
/** A check's final state in the turn (`tests ✓`); `running` only when the turn stopped mid-check. */
export type TurnRecordCheck = { label: string; status: 'running' | 'passed' | 'failed' }
export type TurnRecordPr = { repo: string; number: number; relation: 'created' | PanePrImpact }
export type TurnRecordTile = { id: string; title: string; kind: 'page' | 'canvas' | 'guide' | 'simulator' }
export type TurnRecordScreenshots = { folderId: string; topic: string; imageCount: number }
/** A question the turn raised that was still open when it ended. */
export type TurnRecordAsk = { key: string; question: string }

export type TurnRecordDetails = {
  /** What the user asked, one line. */
  prompt?: string
  /** Commands and tool calls the turn ran (chat panes). */
  tools?: number
  files?: TurnRecordFiles
  checks?: TurnRecordCheck[]
  prs?: TurnRecordPr[]
  tiles?: TurnRecordTile[]
  screenshots?: TurnRecordScreenshots[]
  asks?: TurnRecordAsk[]
  /** Chat panes: the chat turn (`ChatItem.turnId`) the work ended in, which survives a host resume. */
  turnId?: string
}

export type TurnRecord = TurnRecordDetails & {
  targetId: string
  paneId: string
  /** Same key as the turn's TurnBrief: terminal recap.completedAt, or a chat done run's settledAt. */
  turnKey: string
  /** Outcome-first line, ≤ 160 chars. `fallback` is the reply's first sentence until (or instead of) the model's. */
  outcome: string
  outcomeSource: 'model' | 'fallback'
  kind: TurnBriefKind
  /** When the agent started working, when the daemon saw it (absent across a daemon restart). */
  startedAt?: number
  endedAt: number
  /** The agent conversation the turn ran in, so a new conversation's Recap starts empty. */
  agentSession?: AgentSessionRef
}

export const TURN_RECORDS_PER_TARGET = 50
export const TURN_RECORD_TARGETS = 128
export const TURN_RECORD_LIMITS = {
  // Paths keep their tail and stay few, so a typical record is a few hundred bytes.
  prompt: 240, label: 80, path: 160, title: 160, topic: 160, question: 240,
  paths: 12, checks: 8, prs: 10, tiles: 8, screenshots: 6, asks: 6,
} as const

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu
const TILE_KINDS = new Set(['page', 'canvas', 'guide', 'simulator'])
const CHECK_STATES = new Set(['running', 'passed', 'failed'])
const PR_RELATIONS = new Set(['created', 'pushed', 'reviewed', 'commented'])
const BRIEF_KINDS = new Set(['done', 'needs_you', 'stalled'])
const SESSION_PROVIDERS = new Set(['claude', 'codex', 'opencode', 'cursor', 'muse', 'deepseek', 'gpt'])
/** Real conversation ids only, as the worklog uses; Codex's `codex:%N` stand-in is not one. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/
/** A chat turn id, as hosts write them (`turn-<uuid>`, Codex's own ids). */
const TURN_ID = /^[\x21-\x7e]{1,128}$/
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/

/** The conversation a status belongs to, when its id is a real one. */
export function turnAgentSession(provider: unknown, id: unknown): AgentSessionRef | undefined {
  return typeof provider === 'string' && SESSION_PROVIDERS.has(provider) && typeof id === 'string' && SESSION_ID.test(id)
    ? { provider: provider as AgentSessionRef['provider'], id } : undefined
}

/** A long path keeps its file name: `…/chat/ResourceChip.tsx`. */
function clipPath(value: string, maximum: number): string {
  const text = value.replace(CONTROL, ' ').trim()
  return text.length <= maximum ? text : `…${text.slice(-(maximum - 1))}`
}

/** One line, control characters removed, cut at `maximum` with an ellipsis. */
export function clipLine(value: string, maximum: number): string {
  const text = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()
  if (text.length <= maximum) return text
  const cut = text.slice(0, maximum - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > maximum * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`
}

/** The reply's first sentence: the fallback outcome while the model summary runs or when it fails. */
export function firstSentence(value: string, maximum = TURN_BRIEF_MAX_CHARS): string {
  const line = value.split(/\r?\n/).map((candidate) => candidate.replace(/^\s*(?:#{1,6}\s+|[-*+>]\s+|\d+[.)]\s+)/, '').trim())
    .find(Boolean) ?? ''
  // A sentence ends at . ! or ? followed by a space and a capital, so "e.g." and "v1.2" stay whole.
  const end = /[.!?](?=\s+["'(\[]?[A-Z0-9])/.exec(line)
  return clipLine(end ? line.slice(0, end.index + 1) : line, maximum)
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function text(value: unknown, maximum: number): string | null {
  return typeof value === 'string' && value.trim() && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value) ? value : null
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function time(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
/** Every item must parse; an absent list is fine. */
function list<T>(value: unknown, maximum: number, parse: (item: Record<string, unknown>) => T | null): T[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > maximum) return null
  const items = value.map((item) => { const fields = record(item); return fields ? parse(fields) : null })
  return items.some((item) => item === null) ? null : items as T[]
}

function parseFiles(value: unknown): TurnRecordFiles | undefined | null {
  if (value === undefined) return undefined
  const files = record(value)
  if (!files || !count(files.count) || !count(files.additions) || !count(files.deletions)) return null
  const paths = list(files.paths, TURN_RECORD_LIMITS.paths, (file) => {
    const path = text(file.path, TURN_RECORD_LIMITS.path)
    return path && count(file.additions) && count(file.deletions) ? { path, additions: file.additions, deletions: file.deletions } : null
  })
  if (paths === null) return null
  return { count: files.count, additions: files.additions, deletions: files.deletions, ...(paths?.length ? { paths } : {}) }
}

/** A stored or received record, or null when any field is out of shape or over its cap. */
export function parseTurnRecord(value: unknown): TurnRecord | null {
  const fields = record(value)
  if (!fields) return null
  const targetId = text(fields.targetId, 200), paneId = typeof fields.paneId === 'string' && /^%\d+$/.test(fields.paneId) ? fields.paneId : null
  const turnKey = text(fields.turnKey, 64), outcome = text(fields.outcome, TURN_BRIEF_MAX_CHARS)
  const prompt = fields.prompt === undefined ? undefined : text(fields.prompt, TURN_RECORD_LIMITS.prompt)
  if (!targetId || !paneId || !turnKey || !outcome || prompt === null || !time(fields.endedAt)
    || (fields.outcomeSource !== 'model' && fields.outcomeSource !== 'fallback')
    || typeof fields.kind !== 'string' || !BRIEF_KINDS.has(fields.kind)
    || (fields.startedAt !== undefined && !time(fields.startedAt)) || (fields.tools !== undefined && !count(fields.tools))) return null
  const session = record(fields.agentSession)
  const agentSession = session ? turnAgentSession(session.provider, session.id) : undefined
  if (fields.agentSession !== undefined && !agentSession) return null
  if (fields.turnId !== undefined && !(typeof fields.turnId === 'string' && TURN_ID.test(fields.turnId))) return null
  const files = parseFiles(fields.files)
  const checks = list(fields.checks, TURN_RECORD_LIMITS.checks, (check) => {
    const label = text(check.label, TURN_RECORD_LIMITS.label)
    return label && typeof check.status === 'string' && CHECK_STATES.has(check.status) ? { label, status: check.status as TurnRecordCheck['status'] } : null
  })
  const prs = list(fields.prs, TURN_RECORD_LIMITS.prs, (pr) => (
    typeof pr.repo === 'string' && REPO.test(pr.repo) && count(pr.number) && pr.number > 0 && pr.number < 2 ** 31
      && typeof pr.relation === 'string' && PR_RELATIONS.has(pr.relation)
      ? { repo: pr.repo, number: pr.number, relation: pr.relation as TurnRecordPr['relation'] } : null
  ))
  const tiles = list(fields.tiles, TURN_RECORD_LIMITS.tiles, (tile) => {
    const id = text(tile.id, 64), title = text(tile.title, TURN_RECORD_LIMITS.title)
    return id && title && typeof tile.kind === 'string' && TILE_KINDS.has(tile.kind) ? { id, title, kind: tile.kind as TurnRecordTile['kind'] } : null
  })
  const screenshots = list(fields.screenshots, TURN_RECORD_LIMITS.screenshots, (folder) => {
    const folderId = typeof folder.folderId === 'string' && /^[0-9a-f]{16}$/.test(folder.folderId) ? folder.folderId : null
    const topic = text(folder.topic, TURN_RECORD_LIMITS.topic)
    return folderId && topic && count(folder.imageCount) ? { folderId, topic, imageCount: folder.imageCount } : null
  })
  const asks = list(fields.asks, TURN_RECORD_LIMITS.asks, (ask) => {
    const key = text(ask.key, 64), question = text(ask.question, TURN_RECORD_LIMITS.question)
    return key && question ? { key, question } : null
  })
  if (files === null || checks === null || prs === null || tiles === null || screenshots === null || asks === null) return null
  return {
    targetId, paneId, turnKey, outcome, outcomeSource: fields.outcomeSource, kind: fields.kind as TurnBriefKind,
    ...(prompt ? { prompt } : {}),
    ...(fields.startedAt !== undefined ? { startedAt: fields.startedAt as number } : {}),
    endedAt: fields.endedAt,
    ...(agentSession ? { agentSession } : {}),
    ...(typeof fields.turnId === 'string' ? { turnId: fields.turnId } : {}),
    ...(fields.tools !== undefined ? { tools: fields.tools as number } : {}),
    ...(files ? { files } : {}),
    ...(checks?.length ? { checks } : {}),
    ...(prs?.length ? { prs } : {}),
    ...(tiles?.length ? { tiles } : {}),
    ...(screenshots?.length ? { screenshots } : {}),
    ...(asks?.length ? { asks } : {}),
  }
}

/** Clips details gathered from live state to the record's caps, dropping empty lists. */
export function boundTurnDetails(details: TurnRecordDetails): TurnRecordDetails {
  const L = TURN_RECORD_LIMITS
  const prompt = details.prompt ? clipLine(details.prompt, L.prompt) : ''
  const files = details.files && (details.files.count || details.files.additions || details.files.deletions) ? {
    count: details.files.count, additions: details.files.additions, deletions: details.files.deletions,
    ...(details.files.paths?.length ? { paths: details.files.paths.slice(0, L.paths).map((file) => ({ ...file, path: clipPath(file.path, L.path) })) } : {}),
  } : undefined
  const checks = details.checks?.slice(0, L.checks).map((check) => ({ ...check, label: clipLine(check.label, L.label) })).filter((check) => check.label)
  const prs = details.prs?.slice(0, L.prs).map((pr) => ({ ...pr }))
  const tiles = details.tiles?.slice(0, L.tiles).map((tile) => ({ ...tile, id: tile.id.slice(0, 64), title: clipLine(tile.title, L.title) })).filter((tile) => tile.title)
  const screenshots = details.screenshots?.slice(0, L.screenshots).map((folder) => ({ ...folder, topic: clipLine(folder.topic, L.topic) })).filter((folder) => folder.topic)
  const asks = details.asks?.slice(0, L.asks).map((ask) => ({ key: ask.key.slice(0, 64), question: clipLine(ask.question, L.question) })).filter((ask) => ask.question)
  return {
    ...(prompt ? { prompt } : {}),
    ...(details.tools ? { tools: details.tools } : {}),
    ...(files ? { files } : {}),
    ...(checks?.length ? { checks } : {}),
    ...(prs?.length ? { prs } : {}),
    ...(tiles?.length ? { tiles } : {}),
    ...(screenshots?.length ? { screenshots } : {}),
    ...(asks?.length ? { asks } : {}),
    ...(details.turnId && TURN_ID.test(details.turnId) ? { turnId: details.turnId } : {}),
  }
}
