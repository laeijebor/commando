import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

import type {
  AgentProvider,
  AgentSessionRef,
  AgentStatus,
  AgentStatusKind,
  AgentTask,
  AgentTaskPriority,
  AgentTaskStatus,
  DismissedAsk,
  EarlierAgentSession,
  SessionBrief,
  SessionBriefUpdate,
  SessionBriefUpdateKind,
  PaneScreenshotFolder,
  SessionAsk,
  SessionReference,
} from '../shared/protocol.js'
import { isCommandoTargetId } from '../shared/pane-target.js'
import { MAX_ASKS, MAX_DISMISSED_ASKS, parseDismissedAsk, parseSessionAsk } from '../shared/session-asks.js'

type StateFile = {
  version: 4
  briefs: Record<string, SessionBrief>
  detached: Record<string, SessionBrief>
}

type LegacySessionBrief = Omit<SessionBrief, 'paneId' | 'targetId'>

type BriefPaneIdentity = { paneId: string; targetId: string; sessionId: string; sessionName: string }

export type ConversationBriefRecord = AgentSessionRef & {
  sessionId: string
  sessionName: string
  targetId?: string
  paneOpen: boolean
  headline?: string
  title?: string
  /** Hook headlines also supply context for generated titles, without changing picker headlines. */
  latestHeadline?: string
  references: SessionReference[]
  updatedAt: number
  /** When it stopped running in a pane: detach time, or when a newer chat replaced it there. */
  closedAt?: number
}

export type SessionBriefPatch = {
  title?: string
  headline?: string
  recapMarkdown?: string | null
  next?: string | null
  state?: AgentStatusKind
  update?: {
    kind: SessionBriefUpdateKind
    text: string
    detail?: string
  }
  publishedScreenshots?: PaneScreenshotFolder
  reference?: { action: 'upsert' | 'remove'; kind: SessionReference['kind']; value: string; label?: string; url?: string }
  /** Raises an ask, or updates the open one with its key. */
  ask?: Omit<SessionAsk, 'askedAt'>
  /** The agent no longer needs an answer to the ask with this key. */
  resolveAsk?: string
}

const SESSION_ID = /^\$\d+$/
const PANE_ID = /^%\d+$/
const UPDATE_ID = /^[A-Za-z0-9:._-]{1,128}$/
const MAX_BRIEFS = 512
const MAX_UPDATES = 150
const MAX_REFERENCES = 20
const MAX_HEADLINE = 180
const MAX_RECAP = 2_000
const MAX_NEXT = 240
const MAX_UPDATE_TEXT = 240
const MAX_UPDATE_DETAIL = 360
const MAX_EARLIER_SESSIONS = 5
const MAX_EARLIER_UPDATES = 30
/** Real conversation ids only; Codex's `codex:%N` stand-in must not split a worklog. */
const AGENT_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/
const AGENT_PROVIDERS = new Set<AgentProvider>(['claude', 'codex', 'opencode', 'cursor', 'muse', 'deepseek', 'gpt'])
const UPDATE_KINDS = new Set<SessionBriefUpdateKind>(['changed', 'decision', 'check', 'blocker', 'note', 'screenshots'])
const STATUS_KINDS = new Set<AgentStatusKind>(['working', 'needs_input', 'done', 'failed', 'stale', 'unknown'])
const TASK_STATUSES = new Set<AgentTaskStatus>(['pending', 'in_progress', 'completed', 'cancelled'])
const TASK_PRIORITIES = new Set<AgentTaskPriority>(['high', 'medium', 'low'])

export class SessionReferenceLimitError extends Error {}
/** Reported like a reference limit: the agent's request, not Commando, is at fault. */
export class SessionAskLimitError extends SessionReferenceLimitError {}

function parseAsk(value: unknown): SessionAsk | null {
  return parseSessionAsk(value)
}

function uniqueAsks(asks: SessionAsk[]): boolean {
  return new Set(asks.map((ask) => ask.key)).size === asks.length
}

/** Dismissals are supplementary: a malformed one is dropped, never a reason to reject the worklog. */
function parseDismissedAsks(value: unknown): DismissedAsk[] {
  if (!Array.isArray(value)) return []
  return value.slice(-MAX_DISMISSED_ASKS).map(parseDismissedAsk).filter((ask) => ask !== null)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown, maximum: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null
  return text
}

export function cleanConversationTitle(value: unknown): string | null {
  if (typeof value !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null
  const title = value.trim().replace(/\s+/g, ' ')
  return title.length >= 3 && title.length <= 80 ? title : null
}

function titleFields(value: Record<string, unknown>): Pick<SessionBrief, 'title' | 'titleSource'> {
  const title = cleanConversationTitle(value.title)
  return title ? { title, ...(value.titleSource === 'agent' || value.titleSource === 'generated' ? { titleSource: value.titleSource } : {}) } : {}
}

function cleanOptionalText(value: unknown, maximum: number): string | undefined | null {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  return cleanText(value, maximum)
}

function safeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function safeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parseUpdate(value: unknown): SessionBriefUpdate | null {
  if (!isRecord(value)) return null
  const text = cleanText(value.text, MAX_UPDATE_TEXT)
  const detail = cleanOptionalText(value.detail, MAX_UPDATE_DETAIL)
  if (
    typeof value.id !== 'string' || !UPDATE_ID.test(value.id) ||
    typeof value.paneId !== 'string' || !PANE_ID.test(value.paneId) ||
    typeof value.kind !== 'string' || !UPDATE_KINDS.has(value.kind as SessionBriefUpdateKind) ||
    text === null || detail === null ||
    (value.screenshotFolderId !== undefined && (typeof value.screenshotFolderId !== 'string' || !/^[0-9a-f]{16}$/.test(value.screenshotFolderId))) ||
    (value.author !== undefined && value.author !== 'user') ||
    (value.source !== 'hook' && value.source !== 'agent') ||
    !safeInteger(value.createdAt)
  ) return null
  return {
    id: value.id,
    paneId: value.paneId,
    kind: value.kind as SessionBriefUpdateKind,
    text,
    ...(detail ? { detail } : {}),
    ...(typeof value.screenshotFolderId === 'string' ? { screenshotFolderId: value.screenshotFolderId } : {}),
    ...(value.author === 'user' ? { author: 'user' as const } : {}),
    source: value.source,
    createdAt: value.createdAt,
  }
}

function parseTask(value: unknown, index: number): AgentTask | null {
  if (!isRecord(value)) return null
  const content = cleanText(value.content ?? value.subject, 240)
  const id = cleanText(value.id, 120) ?? (content ? `legacy:${index}:${content}` : null)
  const rawStatus = value.status ?? value.state
  const status = rawStatus === 'created' ? 'pending' : rawStatus
  const priority = value.priority ?? 'medium'
  const createdAt = value.createdAt === undefined ? undefined : safeInteger(value.createdAt) ? value.createdAt : null
  const updatedAt = value.updatedAt === undefined ? undefined : safeInteger(value.updatedAt) ? value.updatedAt : null
  if (
    !id || !content ||
    typeof status !== 'string' || !TASK_STATUSES.has(status as AgentTaskStatus) ||
    typeof priority !== 'string' || !TASK_PRIORITIES.has(priority as AgentTaskPriority) ||
    createdAt === null || updatedAt === null
  ) return null
  return {
    id,
    content,
    status: status as AgentTaskStatus,
    priority: priority as AgentTaskPriority,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

function parseScreenshotFile(value: unknown): PaneScreenshotFolder['preview'][number] | null {
  if (!isRecord(value)) return null
  const name = cleanText(value.name, 512)
  if (!name || name.includes('/') || name.includes('\\') || !safeInteger(value.size) || !safeNumber(value.modifiedAt)) return null
  return { name, size: value.size, modifiedAt: value.modifiedAt }
}

function parseScreenshotFolder(value: unknown): PaneScreenshotFolder | null {
  if (!isRecord(value)) return null
  const dir = cleanText(value.dir, 4_096)
  const topic = cleanText(value.topic, 4_096)
  if (
    typeof value.id !== 'string' || !/^[0-9a-f]{16}$/.test(value.id) || !dir || !isAbsolute(dir) || !topic ||
    !safeInteger(value.imageCount) || !safeInteger(value.otherCount) || !safeInteger(value.bytes) ||
    !safeInteger(value.updatedAt) || (value.missing !== undefined && value.missing !== true) ||
    (value.truncated !== undefined && value.truncated !== true) ||
    !Array.isArray(value.preview) || value.preview.length > 6
  ) return null
  const preview = value.preview.map(parseScreenshotFile)
  if (preview.some((file) => file === null)) return null
  return {
    id: value.id,
    dir,
    topic,
    imageCount: value.imageCount,
    otherCount: value.otherCount,
    bytes: value.bytes,
    updatedAt: value.updatedAt,
    ...(value.missing === true ? { missing: true } : {}),
    ...(value.truncated === true ? { truncated: true } : {}),
    preview: preview as PaneScreenshotFolder['preview'],
  }
}

export function validReferenceUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname)
      && !url.username && !url.password
  } catch {
    return false
  }
}

export function referenceValueIsUrl(kind: unknown): kind is 'url' | 'issue' | 'deployment' {
  return kind === 'url' || kind === 'issue' || kind === 'deployment'
}

export function referenceIsIdentifier(kind: unknown): kind is 'build' | 'release' {
  return kind === 'build' || kind === 'release'
}

export const SESSION_COMMAND_MAX = 300

/**
 * A session term holds the command that resumes the agent conversation. Clicking it types the
 * text into the pane, so accept only plain argv-style words: no shell metacharacters, quotes,
 * newlines or control characters.
 */
const SESSION_COMMAND = /^(?:[A-Za-z][\w.-]*|\/[\w./-]+)(?: [\w.:/=@+,-]+)*$/

export function validSessionCommand(value: string): boolean {
  return value.length <= SESSION_COMMAND_MAX && !/[\r\n]/.test(value) && SESSION_COMMAND.test(value)
}

export function referenceValueLimit(kind: unknown): number {
  if (referenceValueIsUrl(kind)) return 2_048
  return kind === 'session' ? SESSION_COMMAND_MAX : 120
}

export function referenceFieldsValid(kind: unknown, value: string, label: unknown, url: unknown): boolean {
  if (referenceValueIsUrl(kind)) return validReferenceUrl(value) && url === undefined
  if (kind === 'feature_flag') return label === undefined && url === undefined
  if (kind === 'session') return label === undefined && url === undefined && validSessionCommand(value)
  return label === undefined && (url == null || (typeof url === 'string' && validReferenceUrl(url)))
}

export function referenceKindIsValid(kind: unknown): kind is SessionReference['kind'] {
  return kind === 'feature_flag' || kind === 'session' || referenceValueIsUrl(kind) || referenceIsIdentifier(kind)
}

function parseReference(value: unknown): SessionReference | null {
  if (!isRecord(value) || !referenceKindIsValid(value.kind)) return null
  const name = cleanText(value.value, referenceValueLimit(value.kind))
  const label = value.label === undefined ? undefined : cleanText(value.label, 120)
  const url = value.url === undefined ? undefined : cleanText(value.url, 2_048)
  if (!name || label === null || url === null || !referenceFieldsValid(value.kind, name, label, url)) return null
  return { kind: value.kind, value: name, ...(label ? { label } : {}), ...(url ? { url } : {}) }
}

function parseAgentSessionRef(value: unknown): AgentSessionRef | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !AGENT_SESSION_ID.test(value.id)) return null
  return AGENT_PROVIDERS.has(value.provider as AgentProvider) ? { provider: value.provider as AgentProvider, id: value.id } : null
}

function parseList<T>(value: unknown, maximum: number, parse: (item: unknown, index: number) => T | null): T[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maximum) return null
  const items = value.map(parse)
  return items.some((item) => item === null) ? null : items as T[]
}

function parseEarlierSession(value: unknown): EarlierAgentSession | null {
  if (!isRecord(value)) return null
  if ((value.title !== undefined && !cleanConversationTitle(value.title))
    || (value.titleSource !== undefined && value.titleSource !== 'agent' && value.titleSource !== 'generated')) return null
  const agentSession = parseAgentSessionRef(value.agentSession)
  const headline = cleanText(value.headline, MAX_HEADLINE)
  const recapMarkdown = cleanOptionalText(value.recapMarkdown, MAX_RECAP)
  const next = cleanOptionalText(value.next, MAX_NEXT)
  const tasks = parseList(value.tasks, 100, parseTask)
  const screenshots = parseList(value.screenshots, 5, parseScreenshotFolder)
  const references = parseList(value.references, MAX_REFERENCES, parseReference)
  const asks = parseList(value.asks, MAX_ASKS, parseAsk)
  const updates = parseList(value.updates, MAX_EARLIER_UPDATES, parseUpdate)
  if (!agentSession || headline === null || recapMarkdown === null || next === null || !tasks || !screenshots
    || !references || !asks || !uniqueAsks(asks) || !updates || !safeInteger(value.endedAt)) return null
  return {
    agentSession,
    ...titleFields(value),
    headline,
    ...(value.headlineSource === 'hook' || value.headlineSource === 'agent' ? { headlineSource: value.headlineSource } : {}),
    ...(recapMarkdown ? { recapMarkdown } : {}),
    ...(recapMarkdown && (value.recapSource === 'hook' || value.recapSource === 'agent') ? { recapSource: value.recapSource } : {}),
    ...(tasks.length ? { tasks } : {}),
    ...(screenshots.length ? { screenshots } : {}),
    ...(references.length ? { references } : {}),
    ...(asks.length ? { asks } : {}),
    updates,
    ...(next ? { next } : {}),
    endedAt: value.endedAt,
  }
}

/** Session history is supplementary: a malformed entry is dropped, never a reason to reject the worklog. */
function parseSessionHistory(value: Record<string, unknown>): Pick<SessionBrief, 'agentSession' | 'earlierSessions' | 'agentSessionEnded' | 'detachedAt'> {
  const agentSession = parseAgentSessionRef(value.agentSession)
  const earlierSessions = Array.isArray(value.earlierSessions)
    ? value.earlierSessions.slice(0, MAX_EARLIER_SESSIONS).map(parseEarlierSession).filter((entry) => entry !== null)
    : []
  return {
    ...(agentSession ? { agentSession } : {}),
    ...(earlierSessions.length ? { earlierSessions } : {}),
    ...(value.agentSessionEnded === true ? { agentSessionEnded: true as const } : {}),
    ...(Number.isSafeInteger(value.detachedAt) && (value.detachedAt as number) > 0 ? { detachedAt: value.detachedAt as number } : {}),
  }
}

function cloneAsk(ask: SessionAsk): SessionAsk {
  return { ...ask, options: [...ask.options] }
}

function dismissedAsksField(asks: readonly DismissedAsk[] | undefined): Pick<SessionBrief, 'dismissedAsks'> {
  return asks?.length ? { dismissedAsks: asks.map((ask) => ({ ...ask })) } : {}
}

function sameAgentSession(left: AgentSessionRef, right: AgentSessionRef): boolean {
  return left.provider === right.provider && left.id === right.id
}

function cloneEarlierSession(session: EarlierAgentSession): EarlierAgentSession {
  return {
    ...session,
    agentSession: { ...session.agentSession },
    ...(session.tasks ? { tasks: session.tasks.map((task) => ({ ...task })) } : {}),
    ...(session.screenshots ? { screenshots: session.screenshots.map((folder) => ({ ...folder, preview: folder.preview.map((file) => ({ ...file })) })) } : {}),
    ...(session.references ? { references: session.references.map((reference) => ({ ...reference })) } : {}),
    ...(session.asks ? { asks: session.asks.map(cloneAsk) } : {}),
    updates: session.updates.map((update) => ({ ...update })),
  }
}

/** Lifecycle-only history (a delegated `codex exec`, an empty start) is not worth a slot. */
function conversationProducedWork(brief: SessionBrief): boolean {
  return Boolean(brief.title || brief.recapMarkdown || brief.tasks?.length || brief.references?.length || brief.screenshots?.length || brief.asks?.length)
    || brief.updates.some((update) => update.source === 'agent' || update.author === 'user')
}

/**
 * A new conversation in the pane: everything the previous one produced moves under Earlier
 * sessions, and returning to an earlier conversation brings its worklog back as it was.
 * `next` is null when the new conversation's id is not known yet.
 */
function startAgentSession(current: SessionBrief, next: AgentSessionRef | null, now: number): SessionBrief {
  const previous = current.agentSession
  const earlier = (current.earlierSessions ?? []).filter((session) => !next || !sameAgentSession(session.agentSession, next))
  const returning = next ? current.earlierSessions?.find((session) => sameAgentSession(session.agentSession, next)) : undefined
  if (previous && conversationProducedWork(current)) {
    earlier.unshift({
      agentSession: previous,
      ...(current.title ? { title: current.title, titleSource: current.titleSource } : {}),
      headline: current.headline,
      headlineSource: current.headlineSource,
      ...(current.recapMarkdown ? { recapMarkdown: current.recapMarkdown, ...(current.recapSource ? { recapSource: current.recapSource } : {}) } : {}),
      ...(current.tasks?.length ? { tasks: current.tasks } : {}),
      ...(current.screenshots?.length ? { screenshots: current.screenshots } : {}),
      ...(current.references?.length ? { references: current.references } : {}),
      ...(current.asks?.length ? { asks: current.asks } : {}),
      updates: current.updates.slice(0, MAX_EARLIER_UPDATES),
      ...(current.next ? { next: current.next } : {}),
      endedAt: now,
    })
  }
  const {
    title: _title, titleSource: _titleSource, recapMarkdown: _recap, recapSource: _recapSource, tasks: _tasks, screenshots: _screenshots,
    references: _references, asks: _asks, dismissedAsks: _dismissed, next: _next, earlierSessions: _earlier, agentSession: _session,
    agentSessionEnded: _ended, ...pane
  } = current
  return {
    ...pane,
    ...(next ? { agentSession: next } : {}),
    ...(returning?.title ? { title: returning.title, titleSource: returning.titleSource } : {}),
    headline: returning?.headline ?? current.headline,
    headlineSource: returning?.headlineSource ?? 'hook',
    ...(returning?.recapMarkdown ? { recapMarkdown: returning.recapMarkdown, ...(returning.recapSource ? { recapSource: returning.recapSource } : {}) } : {}),
    ...(returning?.tasks ? { tasks: returning.tasks } : {}),
    ...(returning?.screenshots ? { screenshots: returning.screenshots } : {}),
    ...(returning?.references ? { references: returning.references } : {}),
    ...(returning?.asks ? { asks: returning.asks } : {}),
    updates: returning?.updates ?? [],
    ...(returning?.next ? { next: returning.next } : {}),
    ...(earlier.length ? { earlierSessions: earlier.slice(0, MAX_EARLIER_SESSIONS) } : {}),
  }
}

function parseSessionBriefContent(value: unknown): LegacySessionBrief | null {
  if (!isRecord(value)) return null
  if ((value.title !== undefined && !cleanConversationTitle(value.title))
    || (value.titleSource !== undefined && value.titleSource !== 'agent' && value.titleSource !== 'generated')) return null
  const sessionName = cleanText(value.sessionName, 128)
  const headline = cleanText(value.headline, MAX_HEADLINE)
  const recapMarkdown = cleanOptionalText(value.recapMarkdown, MAX_RECAP)
  const next = cleanOptionalText(value.next, MAX_NEXT)
  const taskValues = value.tasks === undefined ? [] : value.tasks
  const screenshotValues = value.screenshots === undefined ? [] : value.screenshots
  const referenceValues = value.references === undefined ? [] : value.references
  const asks = parseList(value.asks, MAX_ASKS, parseAsk)
  if (
    !asks || !uniqueAsks(asks) ||
    typeof value.sessionId !== 'string' || !SESSION_ID.test(value.sessionId) ||
    sessionName === null || headline === null || recapMarkdown === null || next === null ||
    (value.headlineSource !== 'hook' && value.headlineSource !== 'agent') ||
    (value.recapSource !== undefined && value.recapSource !== 'hook' && value.recapSource !== 'agent') ||
    typeof value.state !== 'string' || !STATUS_KINDS.has(value.state as AgentStatusKind) ||
    !Array.isArray(taskValues) || taskValues.length > 100 ||
    !Array.isArray(screenshotValues) || screenshotValues.length > 5 ||
    !Array.isArray(referenceValues) || referenceValues.length > MAX_REFERENCES ||
    !Array.isArray(value.updates) || value.updates.length > MAX_UPDATES ||
    !safeInteger(value.updatedAt)
  ) return null
  const updates = value.updates.map(parseUpdate)
  if (updates.some((update) => update === null)) return null
  const validUpdates = updates as SessionBriefUpdate[]
  if (new Set(validUpdates.map((update) => update.id)).size !== validUpdates.length) return null
  const tasks = taskValues.map(parseTask)
  if (tasks.some((task) => task === null)) return null
  const validTasks = tasks as AgentTask[]
  if (new Set(validTasks.map((task) => task.id)).size !== validTasks.length) return null
  const screenshots = screenshotValues.map(parseScreenshotFolder)
  if (screenshots.some((folder) => folder === null)) return null
  const validScreenshots = screenshots as PaneScreenshotFolder[]
  if (new Set(validScreenshots.map((folder) => folder.id)).size !== validScreenshots.length) return null
  const references = referenceValues.map(parseReference)
  if (references.some((reference) => reference === null)) return null
  const validReferences = references as SessionReference[]
  if (new Set(validReferences.map((reference) => `${reference.kind}:${reference.value}`)).size !== validReferences.length) return null
  return {
    sessionId: value.sessionId,
    sessionName,
    ...titleFields(value),
    state: value.state as AgentStatusKind,
    headline,
    headlineSource: value.headlineSource,
    ...(recapMarkdown ? { recapMarkdown } : {}),
    ...(recapMarkdown && value.recapSource ? { recapSource: value.recapSource as SessionBrief['recapSource'] } : {}),
    ...(validTasks.length ? { tasks: validTasks } : {}),
    ...(validScreenshots.length ? { screenshots: validScreenshots } : {}),
    ...(validReferences.length ? { references: validReferences } : {}),
    ...(asks.length ? { asks } : {}),
    ...dismissedAsksField(parseDismissedAsks(value.dismissedAsks)),
    updates: validUpdates,
    ...(next ? { next } : {}),
    ...parseSessionHistory(value),
    updatedAt: value.updatedAt,
  }
}

export function parseSessionBrief(value: unknown): SessionBrief | null {
  if (!isRecord(value) || typeof value.paneId !== 'string' || !PANE_ID.test(value.paneId)) return null
  if (value.targetId !== undefined && !isCommandoTargetId(value.targetId)) return null
  const content = parseSessionBriefContent(value)
  return content ? { paneId: value.paneId, ...(value.targetId ? { targetId: value.targetId as string } : {}), ...content } : null
}

function migrateLegacyBrief(brief: LegacySessionBrief): SessionBrief[] {
  const updatesByPane = new Map<string, SessionBriefUpdate[]>()
  for (const update of brief.updates) {
    const updates = updatesByPane.get(update.paneId) ?? []
    updates.push(update)
    updatesByPane.set(update.paneId, updates)
  }
  const leadPaneId = brief.updates[0]?.paneId
  return [...updatesByPane].map(([paneId, updates]) => ({
    paneId,
    sessionId: brief.sessionId,
    sessionName: brief.sessionName,
    state: brief.state,
    headline: updates[0]?.text ?? brief.headline,
    headlineSource: updates[0]?.source ?? brief.headlineSource,
    ...(paneId === leadPaneId && brief.recapMarkdown ? {
      recapMarkdown: brief.recapMarkdown,
      ...(brief.recapSource ? { recapSource: brief.recapSource } : {}),
    } : {}),
    updates,
    ...(paneId === leadPaneId && brief.next ? { next: brief.next } : {}),
    updatedAt: Math.max(...updates.map((update) => update.createdAt)),
  }))
}

function parseState(value: unknown): StateFile {
  if (!isRecord(value) || ![1, 2, 3, 4].includes(value.version as number) || !isRecord(value.briefs)) {
    throw new Error('Session brief state file has an invalid structure')
  }
  const briefs: Record<string, SessionBrief> = Object.create(null)
  if (value.version === 1) {
    for (const [sessionId, candidate] of Object.entries(value.briefs)) {
      const brief = parseSessionBriefContent(candidate)
      if (!brief || brief.sessionId !== sessionId) {
        throw new Error(`Session brief state contains an invalid entry for ${sessionId}`)
      }
      for (const migrated of migrateLegacyBrief(brief)) briefs[migrated.paneId] = migrated
    }
  } else {
    for (const [paneId, candidate] of Object.entries(value.briefs)) {
      const brief = parseSessionBrief(candidate)
      if (!brief || brief.paneId !== paneId) {
        throw new Error(`Session brief state contains an invalid entry for ${paneId}`)
      }
      briefs[paneId] = brief
    }
  }
  const detached: Record<string, SessionBrief> = Object.create(null)
  if (value.version === 4) {
    if (!isRecord(value.detached)) throw new Error('Session brief detached history has an invalid structure')
    for (const [targetId, candidate] of Object.entries(value.detached)) {
      const brief = parseSessionBrief(candidate)
      if (!brief || brief.targetId !== targetId) throw new Error(`Invalid detached worklog for ${targetId}`)
      detached[targetId] = brief
    }
  }
  return { version: 4, briefs, detached }
}

function cloneBrief(brief: SessionBrief): SessionBrief {
  return {
    ...brief,
    ...(brief.tasks ? { tasks: brief.tasks.map((task) => ({ ...task })) } : {}),
    ...(brief.screenshots ? { screenshots: brief.screenshots.map((folder) => ({ ...folder, preview: folder.preview.map((file) => ({ ...file })) })) } : {}),
    ...(brief.references ? { references: brief.references.map((reference) => ({ ...reference })) } : {}),
    ...(brief.asks ? { asks: brief.asks.map(cloneAsk) } : {}),
    ...dismissedAsksField(brief.dismissedAsks),
    updates: brief.updates.map((update) => ({ ...update })),
    ...(brief.agentSession ? { agentSession: { ...brief.agentSession } } : {}),
    ...(brief.earlierSessions ? { earlierSessions: brief.earlierSessions.map(cloneEarlierSession) } : {}),
  }
}

function statusHeadline(status: AgentStatus): string {
  return status.details?.recap?.summary
    ?? status.details?.attention
    ?? status.details?.currentActivity?.label
    ?? status.details?.intent
    ?? status.summary
}

function statusUpdate(status: AgentStatus): SessionBriefUpdate | null {
  const recap = status.details?.recap
  const attention = status.details?.attention
  const check = status.details?.checks.find((candidate) => candidate.status === 'failed')
    ?? status.details?.checks.find((candidate) => candidate.status === 'running')
    ?? status.details?.checks[0]
  const changes = status.details?.changes
  const activity = status.details?.currentActivity
  const meaningfulActivity = activity && (
    activity.kind === 'edit' ||
    activity.kind === 'check' ||
    activity.kind === 'delegate' ||
    activity.kind === 'task'
  ) ? activity : undefined
  const kind: SessionBriefUpdateKind = status.status === 'failed' || status.status === 'needs_input'
    ? 'blocker'
    : check
      ? 'check'
      : meaningfulActivity?.kind === 'edit' || changes?.fileCount
        ? 'changed'
        : 'note'
  const text = recap?.summary
    ?? attention
    ?? (check ? `${check.label}: ${check.status}` : undefined)
    ?? meaningfulActivity?.label
    ?? status.details?.intent
  if (!text) return null
  const author = !recap && !attention && !check && !meaningfulActivity && status.details?.intent
    ? 'user' as const
    : undefined
  const detail = changes?.fileCount
    ? `${changes.fileCount} ${changes.fileCount === 1 ? 'file' : 'files'} · +${changes.additions} −${changes.deletions}`
    : undefined
  return {
    id: `hook:${status.paneId.slice(1)}:${status.updatedAt}:${randomUUID()}`,
    paneId: status.paneId,
    kind,
    text: text.slice(0, MAX_UPDATE_TEXT),
    ...(detail ? { detail } : {}),
    ...(author ? { author } : {}),
    source: 'hook',
    createdAt: status.updatedAt,
  }
}

function taskTransitionUpdates(
  previous: AgentTask[] | undefined,
  current: AgentTask[] | undefined,
  status: AgentStatus,
): SessionBriefUpdate[] {
  if (!previous?.length || !current?.length) return []
  const previousById = new Map(previous.map((task) => [task.id, task]))
  return current.flatMap((task) => {
    const before = previousById.get(task.id)
    if (!before || before.status === task.status) return []
    const prefix = task.status === 'completed'
      ? 'Task completed'
      : task.status === 'in_progress'
        ? 'Task started'
        : task.status === 'cancelled'
          ? 'Task cancelled'
          : 'Task queued'
    return [{
      id: `hook:${status.paneId.slice(1)}:${status.updatedAt}:${randomUUID()}`,
      paneId: status.paneId,
      kind: task.status === 'completed' ? 'check' as const : 'note' as const,
      text: `${prefix}: ${task.content}`.slice(0, MAX_UPDATE_TEXT),
      source: 'hook' as const,
      createdAt: status.updatedAt,
    }]
  })
}

function sameUpdateMeaning(left: SessionBriefUpdate, right: SessionBriefUpdate): boolean {
  if (left.source !== right.source || left.author !== right.author || left.text !== right.text) return false
  // Lifecycle state can promote the same semantic event from note to changed,
  // blocker, or check as more metadata arrives. Keep the newest projection.
  return left.source === 'hook' || (left.kind === right.kind && left.detail === right.detail)
}

function appendUpdate(
  updates: SessionBriefUpdate[],
  update: SessionBriefUpdate,
): SessionBriefUpdate[] {
  const retained = update.source === 'hook'
    ? updates.filter((candidate) => !sameUpdateMeaning(candidate, update))
    : updates
  return [...retained, update]
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, MAX_UPDATES)
}

function dedupeUpdates(updates: SessionBriefUpdate[]): SessionBriefUpdate[] {
  return [...updates]
    .sort((left, right) => right.createdAt - left.createdAt)
    .reduce((retained, update) => (
      update.source === 'hook' && retained.some((candidate) => sameUpdateMeaning(candidate, update))
        ? retained
        : [...retained, update]
    ), [] as SessionBriefUpdate[])
    .slice(0, MAX_UPDATES)
}

export function defaultSessionBriefStatePath(): string {
  if (process.env.COMMANDO_SESSION_BRIEFS_PATH) return process.env.COMMANDO_SESSION_BRIEFS_PATH
  // A verification daemon on another tmux server must never prune the user's worklogs.
  const socket = process.env.COMMANDO_TMUX_SOCKET_PATH
    ? `path:${process.env.COMMANDO_TMUX_SOCKET_PATH}`
    : process.env.COMMANDO_TMUX_SOCKET_NAME && process.env.COMMANDO_TMUX_SOCKET_NAME !== 'default'
      ? `name:${process.env.COMMANDO_TMUX_SOCKET_NAME}` : undefined
  const suffix = socket ? `-${createHash('sha256').update(socket).digest('hex').slice(0, 16)}` : ''
  return join(homedir(), '.commando', `session-briefs${suffix}.json`)
}

export class SessionBriefStore {
  readonly statePath: string
  private readonly changeListeners = new Set<() => void>()

  /** Called after any persisted store change, including answers and pane removal. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }
  private readonly briefs = new Map<string, SessionBrief>()
  private readonly detached = new Map<string, SessionBrief>()
  private livePanes = new Map<string, BriefPaneIdentity>()
  private writes: Promise<void> = Promise.resolve()

  constructor(statePath = defaultSessionBriefStatePath()) {
    this.statePath = statePath
  }

  async load(): Promise<void> {
    await this.writes
    try {
      const state = parseState(JSON.parse(await readFile(this.statePath, 'utf8')) as unknown)
      this.briefs.clear()
      this.detached.clear()
      for (const brief of Object.values(state.briefs)
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, MAX_BRIEFS)) {
        this.briefs.set(brief.paneId, { ...brief, updates: dedupeUpdates(brief.updates) })
      }
      for (const brief of Object.values(state.detached).sort((left, right) => right.updatedAt - left.updatedAt).slice(0, MAX_BRIEFS)) {
        this.detached.set(brief.targetId!, { ...brief, updates: dedupeUpdates(brief.updates) })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      if (error instanceof SyntaxError) {
        throw new Error('Session brief state file contains invalid JSON', { cause: error })
      }
      throw error
    }
  }

  get(paneId: string): SessionBrief | null {
    const brief = this.briefs.get(paneId)
    return brief ? cloneBrief(brief) : null
  }

  values(): SessionBrief[] {
    return [...this.briefs.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(cloneBrief)
  }

  /** Conversation ownership survives pane closure and subsequent agents in the same pane. */
  conversationRecords(): ConversationBriefRecord[] {
    const records = new Map<string, ConversationBriefRecord>()
    const add = (brief: SessionBrief, session: AgentSessionRef, content: Pick<SessionBrief, 'title' | 'headline' | 'references'> & { headlineSource?: SessionBrief['headlineSource'] }, updatedAt: number, paneOpen: boolean, closedAt?: number) => {
      const key = `${session.provider}:${session.id}`
      const previous = records.get(key)
      if (previous && (previous.paneOpen !== paneOpen ? previous.paneOpen : previous.updatedAt >= updatedAt)) return
      records.set(key, {
        ...session,
        sessionId: brief.sessionId,
        sessionName: brief.sessionName,
        ...(brief.targetId ? { targetId: brief.targetId } : {}),
        paneOpen,
        ...(content.title ? { title: content.title } : {}),
        latestHeadline: content.headline,
        ...(content.headlineSource === 'agent' ? { headline: content.headline } : {}),
        references: (content.references ?? []).map((reference) => ({ ...reference })),
        updatedAt,
        ...(!paneOpen && closedAt !== undefined ? { closedAt } : {}),
      })
    }
    for (const [briefs, live] of [[this.detached, false], [this.briefs, true]] as const) {
      for (const brief of briefs.values()) {
        if (brief.agentSession) add(brief, brief.agentSession, brief, brief.updatedAt, live, brief.detachedAt ?? brief.updatedAt)
        for (const earlier of brief.earlierSessions ?? []) add(brief, earlier.agentSession, earlier, earlier.endedAt, false, earlier.endedAt)
      }
    }
    return [...records.values()]
  }

  /** Recheck ownership after generation: an agent may have titled or moved the conversation. */
  async applyGeneratedTitle(session: AgentSessionRef, value: string): Promise<SessionBrief[]> {
    const title = cleanConversationTitle(value)
    if (!title) throw new Error('Invalid generated conversation title')
    const changed: SessionBrief[] = []
    for (const briefs of [this.briefs, this.detached]) {
      for (const [key, brief] of briefs) {
        let touched = false
        const next = cloneBrief(brief)
        if (!next.title && next.agentSession && sameAgentSession(next.agentSession, session)) {
          next.title = title
          next.titleSource = 'generated'
          touched = true
        }
        for (const earlier of next.earlierSessions ?? []) {
          if (!earlier.title && sameAgentSession(earlier.agentSession, session)) {
            earlier.title = title
            earlier.titleSource = 'generated'
            touched = true
          }
        }
        if (touched) {
          briefs.set(key, next)
          if (briefs === this.briefs) changed.push(cloneBrief(next))
        }
      }
    }
    await this.persist()
    return changed
  }

  /** Only an observed live rename may rewrite history; tmux session ids can be reused. */
  async renameSession(sessionId: string, previousName: string, name: string): Promise<boolean> {
    if (!SESSION_ID.test(sessionId)) throw new Error('Invalid tmux session id')
    if (!cleanText(previousName, 128) || !cleanText(name, 128)) throw new Error('Invalid tmux session name')
    if (previousName === name) return false
    let changed = false
    for (const records of [this.briefs, this.detached]) {
      for (const [key, brief] of records) {
        if (brief.sessionId !== sessionId || brief.sessionName !== previousName) continue
        records.set(key, { ...brief, sessionName: name })
        changed = true
      }
    }
    if (changed) await this.persist()
    return changed
  }

  /** Rebind by durable identity; absence during resurrection must not erase disk history. */
  async reconcilePanes(panes: readonly BriefPaneIdentity[]): Promise<boolean> {
    this.livePanes = new Map(panes.map((pane) => [pane.paneId, pane]))
    // No-server discovery is indistinguishable from an empty server. Keep disk history
    // until a populated snapshot can establish ownership, rather than erasing it.
    if (panes.length === 0) return false
    const byTarget = new Map([...this.detached.values(), ...this.briefs.values()].filter((brief) => brief.targetId).map((brief) => [brief.targetId, brief]))
    const retained = new Map<string, SessionBrief>()
    for (const pane of panes) {
      const legacy = this.briefs.get(pane.paneId)
      const previous = byTarget.get(pane.targetId)
        ?? (!legacy?.targetId && legacy?.sessionId === pane.sessionId ? legacy : undefined)
      if (!previous) continue
      const unchanged = previous.paneId === pane.paneId && previous.targetId === pane.targetId
        && previous.sessionId === pane.sessionId && previous.sessionName === pane.sessionName
      retained.set(pane.paneId, unchanged ? previous : {
        ...previous, ...pane,
        updates: previous.paneId === pane.paneId ? previous.updates
          : previous.updates.map((update) => ({ ...update, paneId: pane.paneId })),
      })
    }
    const changed = retained.size !== this.briefs.size || [...retained].some(([id, brief]) => (
      brief !== this.briefs.get(id)
    ))
    if (!changed) return false
    const attachedTargets = new Set([...retained.values()].map((brief) => brief.targetId))
    for (const brief of this.briefs.values()) {
      if (brief.targetId && !attachedTargets.has(brief.targetId)) this.detached.set(brief.targetId, { ...brief, detachedAt: Date.now() })
    }
    for (const targetId of attachedTargets) if (targetId) this.detached.delete(targetId)
    this.briefs.clear()
    for (const [id, brief] of retained) this.briefs.set(id, brief)
    this.prune()
    await this.persist()
    return true
  }

  private currentBrief(paneId: string, sessionId: string): SessionBrief | undefined {
    const previous = this.briefs.get(paneId)
    const live = this.livePanes.get(paneId)
    return previous && (previous.targetId && live
      ? previous.targetId === live.targetId
      : previous.sessionId === sessionId) ? previous : undefined
  }

  /**
   * `foregroundProvider` names the agent the pane runs now. A hook from another provider is a
   * child process (a delegated `codex exec`), never a new conversation for the pane.
   */
  async syncFromStatuses(
    sessionId: string,
    sessionName: string,
    statuses: AgentStatus[],
    now = Date.now(),
    foregroundProvider?: (paneId: string) => AgentProvider | undefined,
  ): Promise<SessionBrief[]> {
    if (!SESSION_ID.test(sessionId)) throw new Error('Invalid tmux session id')
    const cleanSessionName = cleanText(sessionName, 128)
    if (!cleanSessionName) throw new Error('Invalid tmux session name')
    const changed: SessionBrief[] = []
    const livePaneIds = new Set(statuses.filter((status) => status.source === 'hook').map((status) => status.paneId))
    for (const status of statuses) {
      // Shell/title inference after a restore is not new agent work. Keep the saved handoff
      // until a provider actually sends fresh hooks instead of replacing it with a guess.
      if (!PANE_ID.test(status.paneId) || status.source !== 'hook') continue
      const agentSession = status.agentSessionId && AGENT_SESSION_ID.test(status.agentSessionId) && AGENT_PROVIDERS.has(status.provider)
        ? { provider: status.provider, id: status.agentSessionId }
        : null
      const saved = this.currentBrief(status.paneId, sessionId)
      const foreground = foregroundProvider?.(status.paneId)
      const fromForeground = !foreground || foreground === 'unknown' || foreground === status.provider
      // A worklog from before session tracking, or one waiting for its new conversation's id,
      // adopts the running conversation instead of splitting.
      const current = saved && agentSession && saved.agentSession && !sameAgentSession(saved.agentSession, agentSession)
        && (saved.agentSessionEnded || fromForeground)
        ? startAgentSession(saved, agentSession, now)
        : saved
      const targetId = this.livePanes.get(status.paneId)?.targetId ?? current?.targetId
      const statusEvent = statusUpdate(status)
      const taskEvents = taskTransitionUpdates(current?.tasks, status.details?.tasks, status)
      const updates = [...taskEvents, ...(statusEvent ? [statusEvent] : [])]
        .reduce(appendUpdate, current?.updates ?? [])
      // Explicit agent handoffs and legacy recaps with unknown authorship survive
      // hooks. Only a hook-owned projection follows corrections and turn resets.
      const preserveRecap = current?.recapMarkdown && current.recapSource !== 'hook'
      const recap = preserveRecap ? current.recapMarkdown : status.status === 'working'
        ? undefined : status.details?.recap?.summary ?? current?.recapMarkdown
      const recapSource = preserveRecap ? current.recapSource : recap ? 'hook' as const : undefined
      const brief: SessionBrief = {
        paneId: status.paneId,
        ...(targetId ? { targetId } : {}),
        sessionId,
        sessionName: cleanSessionName,
        state: status.status,
        ...(current?.title ? { title: current.title, titleSource: current.titleSource } : {}),
        headline: current?.headlineSource === 'agent'
          ? current.headline
          : statusHeadline(status).slice(0, MAX_HEADLINE),
        headlineSource: current?.headlineSource === 'agent' ? 'agent' : 'hook',
        ...(recap ? { recapMarkdown: recap.slice(0, MAX_RECAP) } : {}),
        ...(recap && recapSource ? { recapSource } : {}),
        ...(status.details?.tasks !== undefined
          ? { tasks: status.details.tasks.map((task) => ({ ...task })) }
          : current?.tasks !== undefined
            ? { tasks: current.tasks.map((task) => ({ ...task })) }
            : {}),
        ...(current?.screenshots?.length ? { screenshots: current.screenshots.map((folder) => ({ ...folder, preview: folder.preview.map((file) => ({ ...file })) })) } : {}),
        ...(current?.references?.length ? { references: current.references.map((reference) => ({ ...reference })) } : {}),
        ...(current?.asks?.length ? { asks: current.asks.map(cloneAsk) } : {}),
        ...dismissedAsksField(current?.dismissedAsks),
        updates,
        ...(current?.next ? { next: current.next } : {}),
        ...(current?.agentSession && agentSession && !sameAgentSession(current.agentSession, agentSession)
          ? { agentSession: { ...current.agentSession } }
          : agentSession ?? current?.agentSession ? { agentSession: { ...(agentSession ?? current!.agentSession!) } } : {}),
        ...(current?.agentSessionEnded && !agentSession ? { agentSessionEnded: true as const } : {}),
        ...(current?.earlierSessions?.length ? { earlierSessions: current.earlierSessions.map(cloneEarlierSession) } : {}),
        updatedAt: Math.max(now, status.updatedAt),
      }
      if (!current && !brief.tasks?.length && brief.updates.length === 0) continue
      this.briefs.set(status.paneId, brief)
      changed.push(brief)
    }
    for (const current of this.briefs.values()) {
      if (
        current.sessionId !== sessionId ||
        current.sessionName !== cleanSessionName ||
        livePaneIds.has(current.paneId) ||
        current.state === 'stale'
      ) continue
      const brief = { ...current, state: 'stale' as const, updatedAt: now }
      this.briefs.set(current.paneId, brief)
      changed.push(brief)
    }
    if (changed.length === 0) return []
    this.prune()
    await this.persist()
    return changed.map(cloneBrief)
  }

  async applyAgentPatch(
    sessionId: string,
    sessionName: string,
    paneId: string,
    patch: SessionBriefPatch,
    now = Date.now(),
  ): Promise<SessionBrief> {
    if (patch.title !== undefined && !cleanConversationTitle(patch.title)) throw new Error('Invalid session brief title')
    if (!SESSION_ID.test(sessionId) || !PANE_ID.test(paneId)) throw new Error('Invalid tmux target')
    const cleanSessionName = cleanText(sessionName, 128)
    if (!cleanSessionName) throw new Error('Invalid tmux session name')
    const saved = this.currentBrief(paneId, sessionId)
    // The previous agent exited; this is the first word from the next one (Codex reports its id
    // only after a turn), so it starts a new conversation.
    const current = saved?.agentSessionEnded ? startAgentSession(saved, null, now) : saved
    const targetId = this.livePanes.get(paneId)?.targetId ?? current?.targetId
    const update = patch.update ? {
      id: `agent:${now}:${randomUUID()}`,
      paneId,
      kind: patch.update.kind,
      text: patch.update.text,
      ...(patch.update.detail ? { detail: patch.update.detail } : {}),
      source: 'agent' as const,
      createdAt: now,
    } : null
    const published = patch.publishedScreenshots
    const previousPublished = published
      ? current?.screenshots?.find((folder) => folder.id === published.id)
      : undefined
    const previewFingerprint = (folder: PaneScreenshotFolder | undefined) => folder?.preview
      .map((file) => `${file.name}\0${file.modifiedAt}`)
      .join('\0')
    const screenshotUpdate: SessionBriefUpdate | null = published && (
      !previousPublished || previewFingerprint(previousPublished) !== previewFingerprint(published)
    )
      ? {
          id: `agent:${now}:${randomUUID()}`,
          paneId,
          kind: 'screenshots',
          screenshotFolderId: published.id,
          text: `Published ${published.topic} · ${published.imageCount} images`,
          detail: published.dir.startsWith(`${homedir()}/`) ? `~/${published.dir.slice(homedir().length + 1)}` : published.dir,
          source: 'agent',
          createdAt: now,
        }
      : null
    const previousUpdates = current?.updates ?? []
    // A pane has one live conversation, so a new session term replaces the previous one.
    const replacesSession = patch.reference?.action === 'upsert' && patch.reference.kind === 'session'
    const references = (current?.references ?? []).filter((reference) => (
      reference.kind !== patch.reference?.kind ||
      (!replacesSession && reference.value !== patch.reference.value)
    ))
    if (patch.reference?.action === 'upsert') {
      references.push({ kind: patch.reference.kind, value: patch.reference.value,
        ...(patch.reference.label ? { label: patch.reference.label } : {}),
        ...(patch.reference.url ? { url: patch.reference.url } : {}) })
    }
    if (references.length > MAX_REFERENCES) throw new SessionReferenceLimitError('Too many session references (maximum 20)')
    // Raising a key again updates that ask in place; it keeps its place and its asked time.
    const asks = (current?.asks ?? []).filter((ask) => ask.key !== patch.resolveAsk).map(cloneAsk)
    let dismissedAsks = current?.dismissedAsks ?? []
    // The same question under a dismissed key stays dismissed, so an agent that keeps raising it
    // doesn't keep pinning it; a reworded one is a new question and pins again.
    const dismissed = patch.ask && dismissedAsks.find((ask) => ask.key === patch.ask!.key)
    if (dismissed && dismissed.question !== patch.ask!.question) dismissedAsks = dismissedAsks.filter((ask) => ask !== dismissed)
    if (patch.ask && !(dismissed && dismissed.question === patch.ask.question)) {
      const raised = { ...patch.ask, options: [...patch.ask.options] }
      const index = asks.findIndex((ask) => ask.key === raised.key)
      if (index >= 0) asks[index] = { ...raised, askedAt: asks[index]!.askedAt }
      else asks.push({ ...raised, askedAt: now })
    }
    if (asks.length > MAX_ASKS) throw new SessionAskLimitError(`Too many open asks (maximum ${MAX_ASKS}); resolve one first`)
    const headline = patch.headline
      ?? current?.headline
      ?? patch.update?.text
      ?? screenshotUpdate?.text
      ?? patch.next
      ?? 'Session update'
    const brief: SessionBrief = {
      paneId,
      ...(targetId ? { targetId } : {}),
      sessionId,
      sessionName: cleanSessionName,
      state: patch.state ?? current?.state ?? 'working',
      ...(patch.title !== undefined ? { title: patch.title, titleSource: 'agent' as const }
        : current?.title ? { title: current.title, titleSource: current.titleSource } : {}),
      headline,
      headlineSource: patch.headline
        ? 'agent'
        : current?.headlineSource
          ?? (patch.update?.text ? 'agent' : screenshotUpdate?.text ? 'hook' : 'agent'),
      ...(patch.recapMarkdown === null
        ? {}
        : patch.recapMarkdown !== undefined
          ? { recapMarkdown: patch.recapMarkdown, recapSource: 'agent' as const }
          : current?.recapMarkdown
            ? { recapMarkdown: current.recapMarkdown, ...(current.recapSource ? { recapSource: current.recapSource } : {}) }
            : {}),
      ...(current?.tasks?.length ? { tasks: current.tasks.map((task) => ({ ...task })) } : {}),
      ...(references.length ? { references } : {}),
      ...(asks.length ? { asks } : {}),
      ...dismissedAsksField(dismissedAsks),
      ...(published
        ? { screenshots: [published, ...(current?.screenshots ?? []).filter((folder) => folder.id !== published.id)].slice(0, 5) }
        : current?.screenshots?.length
          ? { screenshots: current.screenshots.map((folder) => ({ ...folder, preview: folder.preview.map((file) => ({ ...file })) })) }
          : {}),
      updates: [screenshotUpdate, update].filter((entry): entry is SessionBriefUpdate => entry !== null)
        .reduce(appendUpdate, previousUpdates),
      ...(patch.next === null
        ? {}
        : patch.next !== undefined
          ? { next: patch.next }
          : current?.next
            ? { next: current.next }
            : {}),
      ...(current?.agentSession ? { agentSession: { ...current.agentSession } } : {}),
      ...(current?.earlierSessions?.length ? { earlierSessions: current.earlierSessions.map(cloneEarlierSession) } : {}),
      updatedAt: now,
    }
    const validated = parseSessionBrief(brief)
    if (!validated) throw new Error('Invalid session brief patch')
    this.briefs.set(paneId, validated)
    this.prune()
    await this.persist()
    return cloneBrief(validated)
  }

  /** The user answered open asks; they close. Null when the pane has no open ask with any of these keys. */
  async answerAsks(paneId: string, keys: readonly string[]): Promise<SessionBrief | null> {
    const brief = this.briefs.get(paneId)
    const answered = new Set(keys)
    if (!brief?.asks?.some((ask) => answered.has(ask.key))) return null
    const asks = brief.asks.filter((ask) => !answered.has(ask.key))
    const { asks: _asks, ...rest } = brief
    const next: SessionBrief = { ...rest, ...(asks.length ? { asks } : {}) }
    this.briefs.set(paneId, next)
    await this.persist()
    return cloneBrief(next)
  }

  /**
   * The user dismissed an ask without answering: it closes and is remembered with its question,
   * for the agent's next turn. `question` names a block ask, which the brief doesn't store.
   * Null when there is nothing to dismiss.
   */
  async dismissAsk(paneId: string, key: string, question?: string, now = Date.now()): Promise<SessionBrief | null> {
    const brief = this.briefs.get(paneId)
    const open = brief?.asks?.find((ask) => ask.key === key)
    const dismissal = parseDismissedAsk({ key, question: (open?.question ?? question)?.trim().slice(0, 240), dismissedAt: now })
    if (!brief || !dismissal) return null
    const asks = (brief.asks ?? []).filter((ask) => ask !== open)
    const dismissedAsks = [...(brief.dismissedAsks ?? []).filter((ask) => ask.key !== key), dismissal].slice(-MAX_DISMISSED_ASKS)
    const { asks: _asks, dismissedAsks: _dismissed, ...rest } = brief
    const next: SessionBrief = { ...rest, ...(asks.length ? { asks } : {}), dismissedAsks }
    this.briefs.set(paneId, next)
    await this.persist()
    return cloneBrief(next)
  }

  /** Dismissals the agent hasn't been told about yet, marked as told now. */
  async reportDismissedAsks(paneId: string, now = Date.now()): Promise<DismissedAsk[]> {
    const brief = this.briefs.get(paneId)
    const pending = brief?.dismissedAsks?.filter((ask) => ask.reportedAt === undefined) ?? []
    if (!brief || !pending.length) return []
    this.briefs.set(paneId, { ...brief, dismissedAsks: brief.dismissedAsks!.map((ask) => ask.reportedAt === undefined ? { ...ask, reportedAt: now } : ask) })
    // Answer without waiting behind other writes: the prompt hook gives up after a second, and a
    // dismissal marked told that never reached the agent is lost. If this write fails instead, the
    // agent only hears it twice.
    void this.persist().catch(() => undefined)
    return pending.map((ask) => ({ ...ask }))
  }

  /** The pane's agent process exited while tmux lived; its conversation is over unless resumed. */
  async markAgentExited(paneId: string): Promise<SessionBrief | null> {
    const brief = this.briefs.get(paneId)
    if (!brief?.agentSession || brief.agentSessionEnded) return null
    const ended = { ...brief, agentSessionEnded: true as const }
    this.briefs.set(paneId, ended)
    await this.persist()
    return cloneBrief(ended)
  }

  async removeMissingSessions(sessionIds: Iterable<string>): Promise<boolean> {
    const retained = new Set(sessionIds)
    let changed = false
    for (const [paneId, brief] of this.briefs) {
      if (retained.has(brief.sessionId)) continue
      if (brief.targetId) this.detached.set(brief.targetId, { ...brief, detachedAt: Date.now() })
      this.briefs.delete(paneId)
      changed = true
    }
    if (changed) { this.prune(); await this.persist() }
    return changed
  }

  private prune(): void {
    if (this.briefs.size > MAX_BRIEFS) {
      const retained = [...this.briefs.values()].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, MAX_BRIEFS)
      this.briefs.clear()
      for (const brief of retained) this.briefs.set(brief.paneId, brief)
    }
    if (this.detached.size > MAX_BRIEFS) {
      const retained = [...this.detached.values()].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, MAX_BRIEFS)
      this.detached.clear()
      for (const brief of retained) this.detached.set(brief.targetId!, brief)
    }
  }

  private persist(): Promise<void> {
    const operation = this.writes.then(() => this.writeState())
    this.writes = operation.catch(() => undefined)
    return operation.then(() => { for (const listener of this.changeListeners) listener() })
  }

  private async writeState(): Promise<void> {
    const directory = dirname(this.statePath)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporaryPath = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      handle = await open(temporaryPath, 'wx', 0o600)
      const briefs = Object.fromEntries([...this.briefs].map(([paneId, brief]) => [paneId, brief]))
      const detached = Object.fromEntries(this.detached)
      await handle.writeFile(`${JSON.stringify({ version: 4, briefs, detached }, null, 2)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      handle = null
      await rename(temporaryPath, this.statePath)
      try {
        const directoryHandle = await open(directory, 'r')
        try {
          await directoryHandle.sync()
        } finally {
          await directoryHandle.close()
        }
      } catch {
        // Directory fsync is not available on every supported filesystem.
      }
    } catch (error) {
      await handle?.close().catch(() => undefined)
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      throw error
    }
  }
}
