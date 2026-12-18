import { cursorProducerIdentity, type CursorHookAssociation } from './cursor-hook-ownership.js'
import { isCursorInvocation, normalizeCursorHook } from './cursor-hooks.js'
import { inferAgentProvider } from './agent-status.js'
import { chatMessageSummary, stripAttachmentNotesFromSummary, type ChatProvider } from '../shared/agent-chat.js'
import type {
  AgentActivity,
  AgentActivityKind,
  AgentCheck,
  AgentDetails,
  AgentInteractionRequest,
  AgentProvider,
  AgentQuestion,
  AgentRecap,
  AgentStatus,
  AgentStatusKind,
  AgentTask,
  AgentTaskPriority,
  AgentTaskStatus,
} from '../shared/protocol.js'

export type AgentStatusChange =
  | { type: 'upsert'; status: AgentStatus }
  | { type: 'remove'; paneId: string }
  | null

type PendingRequest = {
  attention: string
  request: AgentInteractionRequest
}

type RegistryRecord = {
  status: AgentStatus
  providerSessionId: string | null
  processCommand: string | null
  pendingRequests: Map<string, PendingRequest>
  runningActivities: Map<string, AgentActivity>
  runningChecks: Map<string, AgentCheck>
  changedFiles: Set<string>
  tasks: Map<string, AgentTask>
  turnId: string | null
  retainedCompletion: boolean
  cursor?: { candidate: string | null; finished: boolean; ended: boolean; promptSubmitted: boolean; association?: CursorHookAssociation; turnStarted?: string }
}

/** What a chat pane's host reports; see `AgentStatusRegistry.applyChatHost`. */
export type ChatHostReport = {
  provider: ChatProvider
  status: AgentStatusKind
  sessionId?: string
  title?: string
  intent?: string
}

type ChatHostState = ChatHostReport & {
  /** Keyed `chat:<id>`, so they stay apart from any a hook raised. */
  requests: Map<string, PendingRequest>
}

type InferenceSuppression = {
  provider: AgentProvider
  processCommand: string | null
}

type OpenCodeEvent = {
  type: string
  properties: Record<string, unknown>
}

type CodexEvent = {
  type: string
  payload: Record<string, unknown>
}

const MAX_INTENT_LENGTH = 240
const MAX_ACTIVITY_LABEL_LENGTH = 240
const MAX_RECENT_ACTIVITIES = 3
const MAX_RUNNING_ACTIVITIES = 20
const MAX_TASK_ID_LENGTH = 120
const MAX_TASK_SUBJECT_LENGTH = 240
const MAX_TASKS = 100
const MAX_TODOS = 20
const MAX_PENDING_REQUESTS = 100
const MAX_QUESTIONS = 8
const MAX_QUESTION_OPTIONS = 12
const MAX_QUESTION_HEADER_LENGTH = 30
const MAX_QUESTION_TEXT_LENGTH = 300
export const MAX_OPTION_LABEL_LENGTH = 80
const MAX_OPTION_DESCRIPTION_LENGTH = 200
const MAX_FILE_PATH_LENGTH = 240
const MAX_CHANGED_FILES = 20
const MAX_CHANGE_TOTAL = 1_000_000_000
const MAX_CHECK_LABEL_LENGTH = 120
const MAX_CHECKS = 4
const MAX_ATTENTION_LENGTH = 200
const MAX_FINAL_MESSAGE_LENGTH = 2_000
const MAX_RECAP_SUMMARY_LENGTH = 180
const MAX_CODEX_INPUT_MESSAGES = 8
// A hook-sourced Codex completion only describes the turn that just ended, so
// heuristics may take the pane back once it has visibly resumed for this long.
const CODEX_COMPLETION_SETTLE_MS = 2_000

const activityKinds = new Set<AgentActivityKind>([
  'inspect',
  'edit',
  'command',
  'check',
  'delegate',
  'task',
  'other',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const PROVIDER_NAMES: Record<Exclude<AgentProvider, 'unknown'>, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  muse: 'Muse',
  deepseek: 'DeepSeek',
  gpt: 'GPT',
}

function providerName(provider: AgentProvider): string {
  return provider === 'unknown' ? 'Agent' : PROVIDER_NAMES[provider]
}

function boundedText(value: unknown, maximum: number): string | null {
  if (typeof value !== 'string') return null
  const text = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? text.slice(0, maximum) : null
}

function stringProperty(
  value: Record<string, unknown>,
  property: string,
  maximum = 200,
): string | null {
  return boundedText(value[property], maximum)
}

function parseOpenCodeEvent(value: unknown): OpenCodeEvent | null {
  if (!isRecord(value) || typeof value.type !== 'string' || !isRecord(value.properties)) {
    return null
  }
  const type = boundedText(value.type, 100)
  return type ? { type, properties: value.properties } : null
}

// Codex CLI spawns its `notify` program with a single JSON argument. Field names
// drifted between releases (`thread-id` used to be `session-id`, and some builds
// emit snake_case), so every lookup tolerates the known spellings and any
// unrecognised `type` is ignored rather than guessed at.
function parseCodexEvent(value: unknown): CodexEvent | null {
  if (!isRecord(value)) return null
  const type = boundedText(value.type, 100)
  return type ? { type, payload: value } : null
}

function codexProperty(
  payload: Record<string, unknown>,
  names: string[],
  maximum = 200,
): string | null {
  for (const name of names) {
    const text = boundedText(payload[name], maximum)
    if (text) return text
  }
  return null
}

function codexIntent(value: unknown): string | null {
  if (!Array.isArray(value)) return boundedText(value, MAX_INTENT_LENGTH)
  for (const candidate of value.slice(0, MAX_CODEX_INPUT_MESSAGES)) {
    const text = boundedText(candidate, MAX_INTENT_LENGTH)
    if (text) return text
  }
  return null
}

// Codex's TUI names a new task by running a hidden side thread, and that thread
// fires `notify` like a real turn. It carries no rollout and its reply is the
// title JSON, so treating it as the pane's turn would replace the pane's thread
// and recap. Its prompt is the reliable sign; a title-only reply from another
// thread than the pane's covers a reworded prompt in a later Codex release.
function isCodexTitleTurn(
  payload: Record<string, unknown>,
  threadId: string,
  paneThreadId: string | undefined,
): boolean {
  const prompt = codexIntent(payload['input-messages'] ?? payload.input_messages)
  if (prompt?.startsWith('Generate a concise, single-line task title')) return true
  const reply = payload['last-assistant-message'] ?? payload.last_assistant_message
  if (!paneThreadId || paneThreadId === threadId || typeof reply !== 'string') return false
  try {
    const parsed: unknown = JSON.parse(reply)
    return isRecord(parsed) && Object.keys(parsed).length === 1 && typeof parsed.title === 'string'
  } catch {
    return false
  }
}

function openCodeSessionId(properties: Record<string, unknown>): string | null {
  const direct = stringProperty(properties, 'sessionID')
  if (direct) return direct

  const info = properties.info
  return isRecord(info) ? stringProperty(info, 'id') : null
}

function emptyDetails(intent?: string | null): AgentDetails {
  const details: AgentDetails = {
    recentActivities: [],
    checks: [],
  }
  if (intent) details.intent = intent
  return details
}

function cloneDetails(details: AgentDetails): AgentDetails {
  const clone: AgentDetails = {
    recentActivities: details.recentActivities.map((activity) => ({ ...activity })),
    checks: details.checks.map((check) => ({ ...check })),
  }
  if (details.intent !== undefined) clone.intent = details.intent
  if (details.currentActivity) clone.currentActivity = { ...details.currentActivity }
  if (details.progress) clone.progress = { ...details.progress }
  if (details.tasks) clone.tasks = details.tasks.map((task) => ({ ...task }))
  if (details.changes) clone.changes = { ...details.changes }
  if (details.attention !== undefined) clone.attention = details.attention
  if (details.recap) clone.recap = { ...details.recap }
  if (details.requests) {
    clone.requests = details.requests.map((request) => ({
      ...request,
      questions: request.questions?.map((question) => ({
        ...question,
        options: question.options.map((option) => ({ ...option })),
      })),
    }))
  }
  return clone
}

function cloneStatus(status: AgentStatus): AgentStatus {
  const clone = { ...status }
  if (status.details) clone.details = cloneDetails(status.details)
  return clone
}

function statusWithoutDetails(status: AgentStatus): AgentStatus {
  const clone = { ...status }
  delete clone.details
  return clone
}

function sameStatus(left: AgentStatus, right: AgentStatus): boolean {
  return left.paneId === right.paneId &&
    left.provider === right.provider &&
    left.agentSessionId === right.agentSessionId &&
    left.agentSessionName === right.agentSessionName &&
    left.status === right.status &&
    left.summary === right.summary &&
    left.source === right.source &&
    left.confidence === right.confidence &&
    left.reason === right.reason &&
    JSON.stringify(left.details) === JSON.stringify(right.details)
}

function hookStatus(
  paneId: string,
  provider: Exclude<AgentProvider, 'unknown'>,
  agentSessionId: string,
  agentSessionName: string | null,
  status: AgentStatusKind,
  updatedAt: number,
): AgentStatus {
  const name = providerName(provider)
  const descriptions: Record<AgentStatusKind, { summary: string; reason: string }> = {
    working: {
      summary: `${name} is working`,
      reason: `${name} hook reports active work`,
    },
    needs_input: {
      summary: `${name} needs input`,
      reason: `${name} hook reports a pending user response`,
    },
    done: {
      summary: `${name} is idle`,
      reason: `${name} hook reports completion or idle`,
    },
    failed: {
      summary: `${name} failed`,
      reason: `${name} hook reports a failure`,
    },
    stale: {
      summary: `${name} status is stale`,
      reason: `${name} hook status has expired`,
    },
    unknown: {
      summary: `${name} session started`,
      reason: `${name} has not reported an activity state yet`,
    },
  }

  return {
    paneId,
    provider,
    agentSessionId,
    ...(agentSessionName ? { agentSessionName } : {}),
    status,
    ...descriptions[status],
    source: 'hook',
    confidence: status === 'unknown' ? 'low' : 'high',
    updatedAt,
  }
}

function attachDetails(status: AgentStatus, details: AgentDetails): AgentStatus {
  const summary = status.status === 'needs_input' && details.attention
    ? boundedText(`${providerName(status.provider)} needs input: ${details.attention}`, MAX_ACTIVITY_LABEL_LENGTH)
    : (status.status === 'needs_input' || status.status === 'done' || status.status === 'failed') && details.recap
      ? details.recap.summary
      : status.status === 'working' && details.currentActivity
        ? details.currentActivity.label
        : status.status === 'working' && details.intent
          ? details.intent
          : null
  return {
    ...status,
    summary: summary ?? status.summary,
    details,
  }
}

function parseActivity(
  value: unknown,
  updatedAt: number,
  state: AgentActivity['state'],
): AgentActivity | null {
  if (!isRecord(value)) return null
  const label = boundedText(value.label, MAX_ACTIVITY_LABEL_LENGTH)
  const kind = value.kind
  const payloadState = value.state
  if (
    !label ||
    typeof kind !== 'string' ||
    !activityKinds.has(kind as AgentActivityKind) ||
    (payloadState !== 'running' && payloadState !== 'completed' && payloadState !== 'failed')
  ) {
    return null
  }
  return {
    label,
    kind: kind as AgentActivityKind,
    state,
    updatedAt,
  }
}

function startActivity(
  details: AgentDetails,
  runningActivities: Map<string, AgentActivity>,
  value: unknown,
  activityIdValue: unknown,
  updatedAt: number,
): boolean {
  const activity = parseActivity(value, updatedAt, 'running')
  if (!activity) return false
  const activityId = boundedText(activityIdValue, 200) ?? '__legacy__'
  if (!runningActivities.has(activityId) && runningActivities.size >= MAX_RUNNING_ACTIVITIES) {
    const oldestActivityId = runningActivities.keys().next().value
    if (oldestActivityId !== undefined) runningActivities.delete(oldestActivityId)
  }
  runningActivities.delete(activityId)
  runningActivities.set(activityId, activity)
  details.currentActivity = { ...activity }
  return true
}

function completeActivity(
  details: AgentDetails,
  runningActivities: Map<string, AgentActivity>,
  value: unknown,
  activityIdValue: unknown,
  updatedAt: number,
  failed: boolean,
): 'completed' | 'failed' | null {
  const payloadState = isRecord(value) ? value.state : null
  const state = failed || payloadState === 'failed' ? 'failed' : 'completed'
  const activityId = boundedText(activityIdValue, 200) ?? '__legacy__'
  const runningActivity = runningActivities.get(activityId)
  const activity = parseActivity(value, updatedAt, state) ?? (runningActivity
    ? { ...runningActivity, state, updatedAt }
    : null)
  runningActivities.delete(activityId)
  const nextCurrent = [...runningActivities.values()].at(-1)
  if (nextCurrent) details.currentActivity = { ...nextCurrent }
  else delete details.currentActivity
  if (!activity) return null
  details.recentActivities = [activity, ...details.recentActivities]
    .slice(0, MAX_RECENT_ACTIVITIES)
  return state
}

function updateCheck(
  details: AgentDetails,
  runningChecks: Map<string, AgentCheck>,
  value: unknown,
  activityIdValue: unknown,
  updatedAt: number,
): void {
  if (!isRecord(value)) return
  const label = boundedText(value.label, MAX_CHECK_LABEL_LENGTH)
  const status = value.status
  if (
    !label ||
    (status !== 'running' && status !== 'passed' && status !== 'failed')
  ) return
  const check: AgentCheck = { label, status, updatedAt }
  const checkId = boundedText(activityIdValue, 200) ?? `__legacy__:${label}`
  if (status === 'running') {
    if (!runningChecks.has(checkId) && runningChecks.size >= MAX_RUNNING_ACTIVITIES) {
      const oldestCheckId = runningChecks.keys().next().value
      if (oldestCheckId !== undefined) runningChecks.delete(oldestCheckId)
    }
    runningChecks.delete(checkId)
    runningChecks.set(checkId, check)
  } else {
    runningChecks.delete(checkId)
  }
  const displayedCheck = status === 'running'
    ? check
    : [...runningChecks.values()].reverse().find((candidate) => candidate.label === label) ?? check
  details.checks = [
    displayedCheck,
    ...details.checks.filter((candidate) => candidate.label !== label),
  ].slice(0, MAX_CHECKS)
}

function clearRunningChecks(
  details: AgentDetails,
  runningChecks: Map<string, AgentCheck>,
): void {
  runningChecks.clear()
  details.checks = details.checks.filter((check) => check.status !== 'running')
}

function addChangedFile(
  details: AgentDetails,
  changedFiles: Set<string>,
  value: unknown,
): void {
  const filePath = boundedText(value, MAX_FILE_PATH_LENGTH)
  if (!filePath) return
  if (changedFiles.size < MAX_CHANGED_FILES) changedFiles.add(filePath)
  const changes = details.changes ?? { fileCount: 0, additions: 0, deletions: 0 }
  changes.fileCount = changedFiles.size
  details.changes = changes
}

function boundedCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(MAX_CHANGE_TOTAL, Math.max(0, Math.trunc(value)))
}

function updateDiff(
  details: AgentDetails,
  changedFiles: Set<string>,
  value: unknown,
): void {
  if (!Array.isArray(value)) return
  let additions = 0
  let deletions = 0
  for (const candidate of value.slice(0, MAX_CHANGED_FILES)) {
    if (!isRecord(candidate)) continue
    const filePath = boundedText(candidate.file, MAX_FILE_PATH_LENGTH)
    if (filePath && changedFiles.size < MAX_CHANGED_FILES) changedFiles.add(filePath)
    additions = Math.min(MAX_CHANGE_TOTAL, additions + boundedCount(candidate.additions))
    deletions = Math.min(MAX_CHANGE_TOTAL, deletions + boundedCount(candidate.deletions))
  }
  details.changes = { fileCount: changedFiles.size, additions, deletions }
}

function updateProgress(tasks: Map<string, AgentTask>, details: AgentDetails): void {
  let completed = 0
  let active: string | undefined
  for (const task of tasks.values()) {
    if (task.status === 'cancelled') continue
    if (task.status === 'completed') completed += 1
    else if (task.status === 'in_progress' || active === undefined) active = task.content
  }
  details.tasks = [...tasks.values()].map((task) => ({ ...task }))
  details.progress = {
    completed,
    total: details.tasks.filter((task) => task.status !== 'cancelled').length,
  }
  if (active) details.progress.active = active
}

function taskPriority(value: unknown, fallback?: AgentTaskPriority): AgentTaskPriority {
  return value === 'high' || value === 'medium' || value === 'low' ? value : fallback ?? 'medium'
}

function taskTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function stableTaskKey(content: string): string {
  let hash = 2_166_136_261
  for (let index = 0; index < content.length; index += 1) {
    hash = Math.imul(hash ^ content.charCodeAt(index), 16_777_619)
  }
  return (hash >>> 0).toString(36)
}

function updateClaudeTask(
  tasks: Map<string, AgentTask>,
  details: AgentDetails,
  value: unknown,
  updatedAt: number,
): void {
  if (!isRecord(value)) return
  const id = boundedText(value.id, MAX_TASK_ID_LENGTH)
  const subject = boundedText(value.subject, MAX_TASK_SUBJECT_LENGTH)
  const state = value.state
  if (!id || !subject || (state !== 'created' && state !== 'completed')) return
  const previous = tasks.get(id)
  const status: AgentTaskStatus = state === 'completed' ? 'completed' : 'pending'
  if (!tasks.has(id) && tasks.size >= MAX_TASKS) {
    const oldestTaskId = tasks.keys().next().value
    if (oldestTaskId !== undefined) tasks.delete(oldestTaskId)
  }
  tasks.set(id, {
    id,
    content: subject,
    status,
    priority: taskPriority(value.priority, previous?.priority),
    createdAt: taskTimestamp(value.createdAt) ?? previous?.createdAt ?? updatedAt,
    updatedAt: taskTimestamp(value.updatedAt) ?? updatedAt,
  })
  updateProgress(tasks, details)
}

function updateClaudeTaskPatch(
  tasks: Map<string, AgentTask>,
  details: AgentDetails,
  value: unknown,
  updatedAt: number,
): void {
  if (!isRecord(value)) return
  const id = boundedText(value.id, MAX_TASK_ID_LENGTH)
  if (!id) return
  const previous = tasks.get(id)
  const content = boundedText(value.content ?? value.subject, MAX_TASK_SUBJECT_LENGTH) ?? previous?.content
  const rawStatus = boundedText(value.status, 40)
  const status = rawStatus === 'deleted' ? 'cancelled' : rawStatus ?? previous?.status
  if (
    !content ||
    (status !== 'pending' && status !== 'in_progress' && status !== 'completed' && status !== 'cancelled')
  ) return
  tasks.set(id, {
    id,
    content,
    status,
    priority: taskPriority(value.priority, previous?.priority),
    createdAt: previous?.createdAt ?? updatedAt,
    updatedAt,
  })
  updateProgress(tasks, details)
}

function updateTodos(
  tasks: Map<string, AgentTask>,
  details: AgentDetails,
  value: unknown,
  updatedAt: number,
): void {
  if (!Array.isArray(value)) return
  const nextTasks = new Map<string, AgentTask>()
  const occurrences = new Map<string, number>()
  for (const candidate of value.slice(0, MAX_TODOS)) {
    if (!isRecord(candidate)) continue
    const subject = boundedText(candidate.content, MAX_TASK_SUBJECT_LENGTH)
    const rawStatus = boundedText(candidate.status, 40)
    const status = rawStatus === 'canceled' ? 'cancelled' : rawStatus
    if (
      !subject ||
      (status !== 'pending' && status !== 'in_progress' && status !== 'completed' && status !== 'cancelled')
    ) continue
    const occurrence = occurrences.get(subject) ?? 0
    occurrences.set(subject, occurrence + 1)
    const explicitId = boundedText(candidate.id, MAX_TASK_ID_LENGTH)
    const id = explicitId ?? `opencode:${stableTaskKey(subject)}:${occurrence}`
    const previous = tasks.get(id)
    const priority = taskPriority(candidate.priority, previous?.priority)
    const changed = !previous ||
      previous.content !== subject ||
      previous.status !== status ||
      previous.priority !== priority
    nextTasks.set(id, {
      id,
      content: subject,
      status,
      priority,
      createdAt: taskTimestamp(candidate.createdAt) ?? previous?.createdAt ?? updatedAt,
      updatedAt: taskTimestamp(candidate.updatedAt) ?? (changed ? updatedAt : previous?.updatedAt ?? updatedAt),
    })
  }
  tasks.clear()
  for (const [id, task] of nextTasks) tasks.set(id, task)
  updateProgress(tasks, details)
}

function attentionFallback(provider: Exclude<AgentProvider, 'unknown'>): string {
  return `${providerName(provider)} needs input`
}

function setAttention(
  details: AgentDetails,
  value: unknown,
  provider: Exclude<AgentProvider, 'unknown'>,
): string {
  const attention = boundedText(value, MAX_ATTENTION_LENGTH) ?? attentionFallback(provider)
  details.attention = attention
  return attention
}

function parseQuestions(value: unknown): AgentQuestion[] | undefined {
  if (!Array.isArray(value)) return undefined
  const questions = value.slice(0, MAX_QUESTIONS).flatMap((candidate) => {
    if (!isRecord(candidate)) return []
    const question = boundedText(candidate.question, MAX_QUESTION_TEXT_LENGTH)
    if (!question) return []
    const header = boundedText(candidate.header, MAX_QUESTION_HEADER_LENGTH) ?? 'Question'
    const options = Array.isArray(candidate.options)
      ? candidate.options.slice(0, MAX_QUESTION_OPTIONS).flatMap((option) => {
          if (!isRecord(option)) return []
          const label = boundedText(option.label, MAX_OPTION_LABEL_LENGTH)
          if (!label) return []
          const description = boundedText(option.description, MAX_OPTION_DESCRIPTION_LENGTH)
          return [{ label, ...(description ? { description } : {}) }]
        })
      : []
    return [{
      header,
      question,
      options,
      multiple: candidate.multiple === true || candidate.multiSelect === true,
      custom: candidate.custom !== false,
    }]
  })
  return questions.length ? questions : undefined
}

function parseInteractionRequest(
  value: unknown,
  updatedAt: number,
): AgentInteractionRequest | null {
  if (!isRecord(value)) return null
  const id = boundedText(value.id, 200)
  const kind = value.kind
  if (!id || (kind !== 'permission' && kind !== 'question')) return null
  const questions = parseQuestions(value.questions)
  const prompt = boundedText(value.prompt, MAX_QUESTION_TEXT_LENGTH)
    ?? questions?.[0]?.question
    ?? (kind === 'permission' ? 'Approve this agent action?' : 'Answer the agent question')
  const toolName = boundedText(value.toolName, 80)
  return {
    id,
    kind,
    prompt,
    ...(toolName ? { toolName } : {}),
    ...(questions ? { questions } : {}),
    createdAt: updatedAt,
  }
}

function syncAttention(
  details: AgentDetails,
  pendingRequests: Map<string, PendingRequest>,
): void {
  const latest = [...pendingRequests.values()].at(-1)
  if (latest) {
    details.attention = latest.attention
    details.requests = [...pendingRequests.values()].map(({ request }) => request)
  } else {
    delete details.attention
    delete details.requests
  }
}

function addPendingRequest(
  requests: Map<string, PendingRequest>,
  kind: 'permission' | 'question',
  requestId: string,
  attention: string,
  request: AgentInteractionRequest,
): void {
  const key = `${kind}:${requestId}`
  if (!requests.has(key) && requests.size >= MAX_PENDING_REQUESTS) {
    const oldestRequestId = requests.keys().next().value
    if (oldestRequestId !== undefined) requests.delete(oldestRequestId)
  }
  requests.delete(key)
  requests.set(key, { attention, request })
}

function messageLines(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value.slice(0, MAX_FINAL_MESSAGE_LENGTH)
    .split(/\r?\n/)
    .map((line) => boundedText(line, MAX_RECAP_SUMMARY_LENGTH))
    .filter((line): line is string => line !== null)
}

function explicitRecap(lines: string[]): Pick<AgentRecap, 'outcome' | 'summary'> | null {
  const line = lines.at(-1)
  if (!line) return null
  const match = /^(\u{1F7E2}|\u{1F7E1}|\u{1F534})\s*(.*)$/u.exec(line)
  if (!match) return null
  const outcomes: Record<string, AgentRecap['outcome']> = {
    '\u{1F7E2}': 'done',
    '\u{1F7E1}': 'follow_up',
    '\u{1F534}': 'blocked',
  }
  const summary = boundedText(match[2], MAX_RECAP_SUMMARY_LENGTH)
  const outcome = outcomes[match[1]]
  return summary && outcome ? { outcome, summary } : null
}

/** The outcome a reply declares on its last line (🟢 done, 🟡 follow-up, 🔴 blocked), as a hook's recap reads it. */
export function declaredOutcome(message: string): Pick<AgentRecap, 'outcome' | 'summary'> | null {
  return explicitRecap(messageLines(message))
}

function recapFallback(
  provider: Exclude<AgentProvider, 'unknown'>,
  outcome: AgentRecap['outcome'],
): string {
  const name = providerName(provider)
  if (outcome === 'cancelled') return `${name} turn cancelled`
  if (outcome === 'failed') return `${name} stopped with an error`
  if (outcome === 'blocked') return `${name} is waiting for input`
  if (outcome === 'follow_up') return `${name} has follow-up work`
  return `${name} completed the turn`
}

function createRecap(
  provider: Exclude<AgentProvider, 'unknown'>,
  status: AgentStatusKind,
  details: AgentDetails,
  pending: boolean,
  finalMessage: unknown,
  backgroundTasks: unknown,
  error: unknown,
  completedAt: number,
): AgentRecap {
  const lines = messageLines(finalMessage)
  const explicit = explicitRecap(lines)
  const errorText = boundedText(error, MAX_RECAP_SUMMARY_LENGTH)
  const incompleteProgress = details.progress !== undefined &&
    details.progress.completed < details.progress.total
  let outcome: AgentRecap['outcome']
  if (status === 'failed' || errorText) outcome = 'failed'
  else if (pending || details.attention) outcome = 'blocked'
  else if (explicit) outcome = explicit.outcome
  else if (boundedCount(backgroundTasks) > 0 || incompleteProgress) outcome = 'follow_up'
  else outcome = 'done'

  const summary = outcome === 'failed'
    ? errorText ?? explicit?.summary ?? lines[0] ?? recapFallback(provider, outcome)
    : outcome === 'blocked'
      ? details.attention ?? explicit?.summary ?? lines[0] ?? recapFallback(provider, outcome)
      : explicit?.summary ?? lines[0] ?? recapFallback(provider, outcome)
  return {
    outcome,
    summary: summary.slice(0, MAX_RECAP_SUMMARY_LENGTH),
    completedAt,
    ...(outcome === 'done' && explicit?.outcome === 'done' ? { declared: true as const } : {}),
  }
}

function setRecap(details: AgentDetails, recap: AgentRecap): void {
  const previous = details.recap
  details.recap = previous &&
    previous.outcome === recap.outcome &&
    previous.summary === recap.summary &&
    previous.declared === recap.declared
    ? previous
    : recap
}

function hasRetainableRecap(record: RegistryRecord): boolean {
  const recap = record.status.details?.recap
  return Boolean(recap && (
    record.status.status === 'done' ||
    record.status.status === 'failed' ||
    (record.status.status === 'needs_input' && recap.outcome === 'blocked') ||
    recap.outcome === 'cancelled'
  ))
}

const CHAT_REQUEST_KEY = 'chat:'

const CHAT_REASONS: Partial<Record<AgentStatusKind, string>> = {
  working: 'Chat host reports a running turn',
  needs_input: 'Chat host is waiting for an answer',
  done: 'Chat host reports the turn finished',
  failed: 'Chat host reports an error',
  unknown: 'Chat host is ready for its first message',
}

/**
 * A chat pane's record as its host has it: the host's status, held with high
 * confidence, and the host's open requests. What hooks reported (activity,
 * recap, progress) stays.
 */
function withChatHost(record: RegistryRecord, chat: ChatHostState): RegistryRecord {
  const pendingRequests = new Map([...record.pendingRequests].filter(([key]) => !key.startsWith(CHAT_REQUEST_KEY)))
  for (const [key, pending] of chat.requests) pendingRequests.set(key, pending)
  const details = cloneDetails(record.status.details ?? emptyDetails())
  if (chat.intent) details.intent = boundedText(chatMessageSummary(chat.intent), MAX_INTENT_LENGTH) ?? undefined
  else if (details.intent) details.intent = chatMessageSummary(details.intent)
  syncAttention(details, pendingRequests)
  const sessionId = chat.sessionId || record.status.agentSessionId || ''
  const name = chat.title ?? record.status.agentSessionName ?? null
  const base = hookStatus(record.status.paneId, chat.provider, sessionId, name, chat.status, record.status.updatedAt)
  if (chat.status === 'unknown') base.summary = `${providerName(chat.provider)} is ready`
  const status = attachDetails({
    ...base,
    confidence: 'high',
    reason: CHAT_REASONS[chat.status] ?? base.reason,
  }, details)
  return { ...record, status, pendingRequests }
}

export const PANE_EVICTION_GRACE_MS = 30_000

/** States a turn is still in: moving from one to `done` ends that turn now. */
export const TURN_STATES: ReadonlySet<AgentStatusKind> = new Set(['working', 'needs_input', 'failed', 'stale'])

export class AgentStatusRegistry {
  private readonly records = new Map<string, RegistryRecord>()

  /**
   * `lastActivity` is when a pane's agent last did real work, kept across daemon
   * restarts (undefined when a turn may have ended unseen). A `done` first seen
   * without a turn behind it (after a restart, or an agent re-reporting on
   * reconnect) settles at that time instead of now.
   */
  constructor(private readonly options: { lastActivity?: (paneId: string) => number | undefined } = {}) {}
  // Private model context: never part of AgentDetails or client snapshots.
  private readonly finalMessages = new Map<string, string>()

  finalMessage(paneId: string): string | undefined { return this.finalMessages.get(paneId) }

  private retainFinalMessage(paneId: string, value: unknown): void {
    if (typeof value === 'string' && value.trim()) this.finalMessages.set(paneId, value.slice(0, 2000))
    else this.finalMessages.delete(paneId)
  }
  // Bounded tombstones reject late session/turn starts without retaining response text.
  private readonly cursorProducers = new Map<string, { identity: string; turnStarted?: string }>()
  private readonly retiredCursorTurns = new Map<string, Set<string>>()
  private readonly inferenceSuppressions = new Map<string, InferenceSuppression>()
  // When each pane first went missing from a snapshot. A record is evicted only
  // after its pane has been absent for PANE_EVICTION_GRACE_MS: hook-sourced
  // statuses cannot be re-derived, and degraded tmux listings must not drop them.
  private readonly missingSince = new Map<string, number>()
  private readonly chatHosts = new Map<string, ChatHostState>()
  /** Panes whose agent ran `--state complete` during the current turn. */
  private readonly completeDeclarations = new Set<string>()

  get(paneId: string): AgentStatus | undefined {
    const status = this.records.get(paneId)?.status
    return status ? cloneStatus(status) : undefined
  }

  /**
   * The hook status of the agent the pane runs now. A finished session kept for its recap, or a
   * status recorded for another process (pane ids repeat after a tmux restart), is not live.
   */
  liveHookStatus(paneId: string, processCommand: string): AgentStatus | undefined {
    const record = this.records.get(paneId)
    if (record?.status.source !== 'hook' || record.retainedCompletion || record.processCommand !== processCommand) return undefined
    return cloneStatus(record.status)
  }

  /** SessionStart hooks reserve a conversation only while the same provider's agent runs. */
  openConversationStatus(paneId: string, processCommand: string, processProvider: AgentProvider): AgentStatus | undefined {
    const live = this.liveHookStatus(paneId, processCommand)
    if (live) return live
    const record = this.records.get(paneId)
    if (record?.status.source !== 'hook' || record.retainedCompletion || record.processCommand !== null) return undefined
    if (processProvider === 'unknown' || record.status.provider !== processProvider) return undefined
    return cloneStatus(record.status)
  }

  /**
   * A connected Cursor chat host vouches for its conversation: Cursor's SDK runs no provider
   * hooks, which the other chats rely on. The host drops out when it disconnects.
   */
  chatHostStatus(paneId: string): AgentStatus | undefined {
    const chat = this.chatHosts.get(paneId)
    const record = this.records.get(paneId)
    if (chat?.provider !== 'cursor' || !chat.sessionId || record?.status.provider !== chat.provider || record.status.agentSessionId !== chat.sessionId) return undefined
    return cloneStatus(record.status)
  }

  /** Hook evidence is scoped to the observed foreground process, never just the pane. */
  hasCursorHookProcess(paneId: string, command?: string): boolean {
    const record = this.records.get(paneId)
    return !this.chatHosts.has(paneId) && record?.status.provider === 'cursor' && record.status.source === 'hook' &&
      !record.retainedCompletion && record.cursor?.ended === false && record.cursor.association !== undefined &&
      (command === undefined || (record.processCommand === command && /(?:^|\/)(?:agent|node|bun|deno|cursor-agent)$/i.test(command.trim())))
  }

  cursorAssociation(paneId: string): CursorHookAssociation | null {
    const record = this.records.get(paneId)
    return !this.chatHosts.has(paneId) && record?.status.provider === 'cursor' && !record.retainedCompletion && record.cursor?.ended === false
      ? record.cursor?.association ?? null : null
  }

  acceptsCursorContext(paneId: string, session: string, association: CursorHookAssociation): boolean {
    const record = this.records.get(paneId)
    return !this.chatHosts.has(paneId) && record?.status.provider === 'cursor' && record.providerSessionId === session &&
      !record.cursor?.ended && record.cursor?.association !== undefined &&
      cursorProducerIdentity(record.cursor.association) === cursorProducerIdentity(association)
  }

  invalidateCursorAssociation(paneId: string, association: CursorHookAssociation): AgentStatusChange {
    const record = this.records.get(paneId)
    if (this.chatHosts.has(paneId) || !record?.cursor?.association || cursorProducerIdentity(record.cursor.association) !== cursorProducerIdentity(association)) return null
    record.cursor.candidate = null
    record.cursor.ended = true
    this.retireCursorTurn(paneId, record, true)
    return this.removeProviderSession(paneId, 'cursor', record.providerSessionId!)
  }

  values(): AgentStatus[] {
    return [...this.records.values()].map(({ status }) => cloneStatus(status))
  }

  remove(paneId: string): AgentStatusChange {
    this.missingSince.delete(paneId)
    this.completeDeclarations.delete(paneId)
    this.chatHosts.delete(paneId)
    this.finalMessages.delete(paneId)
    this.retiredCursorTurns.delete(paneId)
    this.cursorProducers.delete(paneId)
    if (!this.records.delete(paneId)) return null
    return { type: 'remove', paneId }
  }

  retainPaneIds(paneIds: Iterable<string>, now = Date.now()): Exclude<AgentStatusChange, null>[] {
    const retained = new Set(paneIds)
    const changes: Exclude<AgentStatusChange, null>[] = []
    for (const paneId of this.records.keys()) {
      if (retained.has(paneId)) {
        this.missingSince.delete(paneId)
        continue
      }
      const since = this.missingSince.get(paneId)
      if (since === undefined) {
        this.missingSince.set(paneId, now)
        continue
      }
      if (now - since < PANE_EVICTION_GRACE_MS) continue
      this.missingSince.delete(paneId)
      this.finalMessages.delete(paneId)
      this.records.delete(paneId)
      this.completeDeclarations.delete(paneId)
      this.retiredCursorTurns.delete(paneId)
      this.cursorProducers.delete(paneId)
      changes.push({ type: 'remove', paneId })
    }
    for (const paneId of this.missingSince.keys()) {
      if (retained.has(paneId) || !this.records.has(paneId)) this.missingSince.delete(paneId)
    }
    for (const paneId of this.retiredCursorTurns.keys()) {
      if (!retained.has(paneId) && !this.records.has(paneId)) this.retiredCursorTurns.delete(paneId)
    }
    for (const paneId of this.cursorProducers.keys()) {
      if (!retained.has(paneId) && !this.records.has(paneId)) this.cursorProducers.delete(paneId)
    }
    for (const paneId of this.inferenceSuppressions.keys()) {
      if (!retained.has(paneId) && !this.records.has(paneId)) this.inferenceSuppressions.delete(paneId)
    }
    for (const paneId of this.chatHosts.keys()) {
      if (!retained.has(paneId) && !this.records.has(paneId)) this.chatHosts.delete(paneId)
    }
    for (const paneId of this.completeDeclarations) {
      if (!retained.has(paneId) && !this.records.has(paneId)) this.completeDeclarations.delete(paneId)
    }
    return changes
  }

  /**
   * The pane's agent says everything it was asked to do is finished. It holds
   * for the rest of the turn, so the turn's recap is marked declared when it
   * ends with an ordinary or 🟢 outcome; a 🟡 or 🔴 ending still wins.
   */
  declareComplete(paneId: string): AgentStatusChange {
    this.completeDeclarations.add(paneId)
    const record = this.records.get(paneId)
    return record ? this.upsert(record) : null
  }

  /**
   * A chat pane's status from its host, which knows it exactly where hooks and
   * pane output only suggest it, and resends it when it reconnects (after a
   * daemon restart, say). It holds until the host reports again; hooks still
   * add the details. `null` once the chat is gone.
   */
  applyChatHost(paneId: string, report: ChatHostReport | null, updatedAt = Date.now()): AgentStatusChange {
    const previous = this.chatHosts.get(paneId)
    if (!report) {
      if (!previous) return null
      return this.remove(paneId)
    }
    if (
      previous?.provider === report.provider &&
      previous?.status === report.status &&
      previous.sessionId === report.sessionId &&
      previous.title === report.title &&
      previous.intent === report.intent &&
      // A hook (SessionEnd, say) can drop the record; the next report brings it back.
      this.records.has(paneId)
    ) return null
    this.chatHosts.set(paneId, { ...report, requests: previous?.requests ?? new Map() })
    return this.upsertChat(paneId, updatedAt)
  }

  /**
   * Lists a chat pane's open request, as hooks list a terminal agent's.
   * Returns the request as it is stored, bounded like a hook's.
   */
  openChatRequest(
    paneId: string,
    value: unknown,
    attention: string,
    updatedAt = Date.now(),
  ): { request: AgentInteractionRequest; change: AgentStatusChange } | null {
    const chat = this.chatHosts.get(paneId)
    const request = parseInteractionRequest(value, updatedAt)
    if (!chat || !request) return null
    const key = `${CHAT_REQUEST_KEY}${request.id}`
    if (!chat.requests.has(key) && chat.requests.size >= MAX_PENDING_REQUESTS) {
      const oldest = chat.requests.keys().next().value
      if (oldest !== undefined) chat.requests.delete(oldest)
    }
    chat.requests.set(key, {
      attention: boundedText(attention, MAX_ATTENTION_LENGTH) ?? attentionFallback(chat.provider),
      request,
    })
    return { request, change: this.upsertChat(paneId, updatedAt) }
  }

  closeChatRequest(paneId: string, requestId: string, updatedAt = Date.now()): AgentStatusChange {
    const chat = this.chatHosts.get(paneId)
    if (!chat?.requests.delete(`${CHAT_REQUEST_KEY}${requestId}`)) return null
    return this.upsertChat(paneId, updatedAt)
  }

  private upsertChat(paneId: string, updatedAt: number): AgentStatusChange {
    const previous = this.records.get(paneId)
    const chat = this.chatHosts.get(paneId)
    if (!chat) return null
    return this.upsert(previous?.status.provider === chat.provider
      ? { ...previous, status: { ...previous.status, updatedAt } }
      : {
          status: hookStatus(paneId, chat.provider, chat.sessionId ?? '', chat.title ?? null, 'unknown', updatedAt),
          providerSessionId: chat?.sessionId ?? null,
          processCommand: null,
          pendingRequests: new Map(),
          runningActivities: new Map(),
          runningChecks: new Map(),
          changedFiles: new Set(),
          tasks: new Map(),
          turnId: null,
          retainedCompletion: false,
        })
  }

  applyInferred(status: AgentStatus): AgentStatusChange {
    const suppression = this.inferenceSuppressions.get(status.paneId)
    if (status.provider === suppression?.provider) return null
    if (status.provider !== 'unknown') this.inferenceSuppressions.delete(status.paneId)
    const previous = this.records.get(status.paneId)
    const retainsConfirmedCompletion = previous?.status.source !== 'hook' &&
      previous?.status.provider === status.provider &&
      previous.status.status === 'done' &&
      previous.status.confidence === 'high' &&
      status.confidence !== 'high'
    if (retainsConfirmedCompletion) return null
    const reconcilesOpenCodeCompletion = previous?.status.source === 'hook' &&
      previous.status.provider === 'opencode' &&
      previous.status.status === 'working' &&
      status.provider === 'opencode' &&
      status.status === 'done' &&
      status.source === 'heuristic' &&
      status.confidence === 'high' &&
      status.updatedAt - previous.status.updatedAt >= 2_000
    // Codex's only lifecycle callback is "the turn finished", so a hook-sourced
    // `done` is a point-in-time fact rather than a standing claim. Once the pane
    // has visibly resumed, heuristics own it again and the next
    // `agent-turn-complete` records a fresh completion.
    const resumesCodexAfterCompletion = previous?.status.source === 'hook' &&
      previous.status.provider === 'codex' &&
      previous.status.status === 'done' &&
      status.provider === 'codex' &&
      status.status !== 'done' &&
      status.source === 'heuristic' &&
      status.confidence === 'high' &&
      status.updatedAt - previous.status.updatedAt >= CODEX_COMPLETION_SETTLE_MS
    if (
      previous?.status.source === 'hook' &&
      !reconcilesOpenCodeCompletion &&
      !resumesCodexAfterCompletion &&
      !(previous.retainedCompletion && status.provider !== 'unknown' && status.provider !== previous.status.provider)
    ) return null

    if (previous && reconcilesOpenCodeCompletion) {
      const details = cloneDetails(previous.status.details ?? emptyDetails())
      const runningChecks = new Map(previous.runningChecks)
      delete details.currentActivity
      clearRunningChecks(details, runningChecks)
      setRecap(details, createRecap(
        'opencode',
        'done',
        details,
        false,
        undefined,
        0,
        undefined,
        status.updatedAt,
      ))
      return this.upsert({
        ...previous,
        status: attachDetails({
          ...previous.status,
          status: 'done',
          summary: status.summary,
          confidence: status.confidence,
          reason: status.reason,
          updatedAt: status.updatedAt,
        }, details),
        runningActivities: new Map(),
        runningChecks,
      })
    }

    if (status.provider === 'unknown' && status.status === 'unknown') {
      return previous ? this.remove(status.paneId) : null
    }

    return this.upsert({
      status: statusWithoutDetails(status),
      providerSessionId: null,
      processCommand: null,
      pendingRequests: new Map(),
      runningActivities: new Map(),
      runningChecks: new Map(),
      changedFiles: new Set(),
      tasks: new Map(),
      turnId: null,
      retainedCompletion: false,
    })
  }

  /** Claude Code hooks, a GPT chat's included, and Muse's, which use the same events and payloads. */
  applyClaudeHook(
    paneId: string,
    payload: unknown,
    updatedAt = Date.now(),
    processCommand: string | null = null,
    provider: 'claude' | 'gpt' | 'muse' = 'claude',
  ): AgentStatusChange {
    if (!isRecord(payload)) return null
    if (isCursorInvocation(payload) || inferAgentProvider(processCommand ?? '', '', '').provider === 'cursor') return null
    const eventName = stringProperty(payload, 'hook_event_name', 80)
    const sessionId = stringProperty(payload, 'session_id')
    if (!eventName || !sessionId) return null

    if (eventName === 'SessionEnd') {
      return this.removeProviderSession(paneId, provider, sessionId)
    }
    const previous = this.records.get(paneId)
    const sameSession = previous?.status.provider === provider &&
      previous.providerSessionId === sessionId
    const agentSessionName = stringProperty(payload, 'session_title', 120)
      ?? (sameSession ? (previous.status.agentSessionName ?? null) : null)
    if (
      eventName === 'SessionStart' &&
      stringProperty(payload, 'source', 80) === 'compact' &&
      sameSession
    ) return null
    const startsProviderWork = eventName === 'SessionStart' || eventName === 'UserPromptSubmit'
    if (!this.acceptHookProcess(paneId, provider, processCommand, startsProviderWork)) return null

    let status: AgentStatusKind | null = null
    if (eventName === 'SessionStart') status = 'unknown'
    else if (
      eventName === 'UserPromptSubmit' ||
      eventName === 'TaskCreated' ||
      eventName === 'TaskCompleted' ||
      eventName === 'SubagentStart' ||
      eventName === 'SubagentStop'
    ) status = 'working'
    else if (eventName === 'PermissionRequest') status = 'needs_input'
    else if (
      eventName === 'PostToolUse' ||
      eventName === 'PostToolUseFailure' ||
      eventName === 'PermissionDenied' ||
      eventName === 'ElicitationResult'
    ) status = 'working'
    else if (eventName === 'PreToolUse') {
      const toolName = stringProperty(payload, 'tool_name', 80)
      status = toolName === 'AskUserQuestion' || toolName === 'PermissionRequest'
        ? 'needs_input'
        : 'working'
    } else if (eventName === 'Notification') {
      const notificationType = stringProperty(payload, 'notification_type', 80)
      if (
        notificationType === 'permission_prompt' ||
        notificationType === 'elicitation_dialog' ||
        notificationType === 'agent_needs_input'
      ) status = 'needs_input'
      else if (notificationType === 'idle_prompt') status = 'done'
      else if (
        notificationType === 'elicitation_complete' ||
        notificationType === 'elicitation_response'
      ) status = 'working'
    } else if (eventName === 'Stop') status = 'done'
    else if (eventName === 'StopFailure') status = 'failed'

    if (!status) return null
    // A chat pane's prompt carries a note per attached image naming its saved
    // copy; the summary is what the person typed (the hook may have cut a note short).
    const intent = boundedText(typeof payload.intent === 'string' ? stripAttachmentNotesFromSummary(chatMessageSummary(payload.intent)) : payload.intent, MAX_INTENT_LENGTH)
    const promptId = boundedText(payload.prompt_id, 200)
    const nextTurnId = eventName === 'UserPromptSubmit'
      ? JSON.stringify([promptId, intent])
      : null
    const startsNewTurn = eventName === 'UserPromptSubmit'
    const resetDetails = !sameSession || previous.retainedCompletion ||
      eventName === 'SessionStart' || startsNewTurn
    const details = resetDetails
      ? emptyDetails(eventName === 'UserPromptSubmit' ? intent : null)
      : cloneDetails(previous.status.details ?? emptyDetails())
    const tasks = resetDetails ? new Map<string, AgentTask>() : new Map(previous.tasks)
    const pendingRequests = resetDetails
      ? new Map<string, PendingRequest>()
      : new Map(previous.pendingRequests)
    const runningActivities = resetDetails
      ? new Map<string, AgentActivity>()
      : new Map(previous.runningActivities)
    const runningChecks = resetDetails
      ? new Map<string, AgentCheck>()
      : new Map(previous.runningChecks)
    const changedFiles = resetDetails
      ? new Set<string>()
      : new Set(previous.changedFiles)

    if (eventName === 'UserPromptSubmit' && intent) details.intent = intent
    if (eventName === 'PreToolUse' || eventName === 'SubagentStart') {
      startActivity(details, runningActivities, payload.activity, payload.activityId, updatedAt)
    } else if (
      eventName === 'PostToolUse' ||
      eventName === 'PostToolUseFailure' ||
      eventName === 'SubagentStop'
    ) {
      const activityState = completeActivity(
        details,
        runningActivities,
        payload.activity,
        payload.activityId,
        updatedAt,
        eventName === 'PostToolUseFailure',
      )
      // Muse prompts are never held here, so any tool result means it was answered.
      if (activityState === 'completed' || provider === 'muse') {
        syncAttention(details, pendingRequests)
      }
    }
    updateCheck(details, runningChecks, payload.check, payload.activityId, updatedAt)
    addChangedFile(details, changedFiles, payload.filePath)
    if (Array.isArray(payload.taskSnapshot)) updateTodos(tasks, details, payload.taskSnapshot, updatedAt)
    else {
      updateClaudeTask(tasks, details, payload.task, updatedAt)
      updateClaudeTaskPatch(tasks, details, payload.taskPatch, updatedAt)
    }

    const notificationType = stringProperty(payload, 'notification_type', 80)
    if (
      eventName === 'PermissionRequest' ||
      (eventName === 'PreToolUse' && status === 'needs_input') ||
      (eventName === 'Notification' && status === 'needs_input')
    ) {
      const attention = setAttention(details, payload.attention, provider)
      const request = parseInteractionRequest(payload.request, updatedAt)
      if (request) {
        addPendingRequest(
          pendingRequests,
          request.kind,
          request.id,
          attention,
          request,
        )
        syncAttention(details, pendingRequests)
      }
    } else if (
      eventName === 'PermissionDenied' ||
      eventName === 'ElicitationResult' ||
      (eventName === 'Notification' && (
        notificationType === 'elicitation_complete' ||
        notificationType === 'elicitation_response'
      ))
    ) {
      syncAttention(details, pendingRequests)
    }

    if (eventName === 'Notification' && notificationType === 'idle_prompt') {
      runningActivities.clear()
      clearRunningChecks(details, runningChecks)
      delete details.currentActivity
    }
    if (eventName === 'UserPromptSubmit' || !sameSession) this.finalMessages.delete(paneId)
    if (eventName === 'Stop' || eventName === 'StopFailure') {
      this.retainFinalMessage(paneId, payload.finalMessage)
      runningActivities.clear()
      clearRunningChecks(details, runningChecks)
      delete details.currentActivity
      const recap = createRecap(
        provider,
        status,
        details,
        pendingRequests.size > 0,
        payload.finalMessage,
        payload.backgroundTasks,
        payload.error,
        updatedAt,
      )
      setRecap(details, recap)
      if (recap.outcome === 'blocked') status = 'needs_input'
    }

    return this.upsert({
      status: attachDetails(hookStatus(
        paneId,
        provider,
        sessionId,
        agentSessionName,
        status,
        updatedAt,
      ), details),
      providerSessionId: sessionId,
      processCommand: status === 'unknown'
        ? null
        : sameSession ? (previous?.processCommand ?? processCommand) : processCommand,
      pendingRequests,
      runningActivities,
      runningChecks,
      changedFiles,
      tasks,
      turnId: eventName === 'UserPromptSubmit'
        ? nextTurnId
        : sameSession ? previous.turnId : null,
      retainedCompletion: false,
    })
  }

  applyCursorHook(
    paneId: string,
    value: unknown,
    updatedAt = Date.now(),
    processCommand: string | null = null,
    association: CursorHookAssociation | null = null,
  ): AgentStatusChange {
    const payload = normalizeCursorHook(value)
    if (!payload) return null
    const event = payload.hook_event_name as string
    const conversation = payload.conversation_id as string
    const generation = payload.generation_id as string | undefined
    const parent = payload.parent_conversation_id as string | undefined
    const subagent = event === 'subagentStart' || event === 'subagentStop'
    const session = subagent ? parent ?? conversation : conversation
    if (!subagent && payload.subagent_id) return null
    const previous = this.records.get(paneId)
    const identity = association ? cursorProducerIdentity(association) : undefined
    const knownProducer = this.cursorProducers.get(paneId)
    const sameIncarnation = !association || knownProducer?.identity === identity
    const turnStarted = sameIncarnation ? knownProducer?.turnStarted ?? previous?.cursor?.turnStarted : undefined
    const sameProducer = !association || (previous?.cursor?.association !== undefined &&
      cursorProducerIdentity(previous.cursor.association) === cursorProducerIdentity(association))
    const sameSession = previous?.status.provider === 'cursor' && previous.providerSessionId === session && sameProducer
    const emitted = association && typeof (value as Record<string, unknown>).emittedAt === 'string'
      ? (value as Record<string, unknown>).emittedAt as string : undefined
    if (emitted && !/^\d{1,22}$/.test(emitted)) return null
    // Compare hook emission clocks, never UUIDs or daemon receipt times. Lifecycle
    // starts from the same producer cannot replace working prompts even when
    // a conversation is unseen. A newly verified process incarnation can start.
    if (event === 'sessionStart' && previous?.status.status === 'working' &&
      (!association || sameProducer)) return null
    if (sameIncarnation && emitted && turnStarted &&
      BigInt(emitted) < BigInt(turnStarted) && !(event === 'sessionStart' && sameSession)) return null
    if (association && !sameIncarnation) this.retiredCursorTurns.delete(paneId)
    const key = JSON.stringify([session, generation ?? null])
    const retired = this.retiredCursorTurns.get(paneId)
    if (event !== 'sessionEnd' && (retired?.has(key) || retired?.has(JSON.stringify([session, null])))) return null
    const starts = event === 'sessionStart' || event === 'beforeSubmitPrompt'
    if (!sameSession && !starts) return null
    if (sameSession && event === 'sessionStart') return null
    if (sameSession && previous.cursor?.ended) return null
    if (event === 'sessionEnd') {
      if (!sameSession) return null
      if (previous.cursor) { previous.cursor.candidate = null; previous.cursor.ended = true }
      this.retireCursorTurn(paneId, previous, true)
      return this.removeProviderSession(paneId, 'cursor', session)
    }
    const newTurn = event === 'beforeSubmitPrompt' && (!sameSession || previous.turnId !== generation)
    if (newTurn && sameIncarnation && emitted && turnStarted &&
      BigInt(emitted) <= BigInt(turnStarted)) return null
    if (sameSession && !newTurn && generation && previous.turnId && previous.turnId !== generation) return null
    const correctsCompletion = event === 'afterAgentResponse' && sameSession &&
      association !== null && previous.cursor?.association !== undefined &&
      previous.cursor.finished && generation === previous.turnId &&
      previous.status.details?.recap !== undefined &&
      previous.status.details.recap.outcome !== 'cancelled' && previous.status.details.recap.outcome !== 'failed'
    if (sameSession && previous.cursor?.finished && !newTurn && !correctsCompletion) return null
    if (correctsCompletion && !boundedText(payload.finalMessage, 180)) return null
    if (sameSession && event === 'beforeSubmitPrompt' && previous.turnId === generation && previous.cursor?.promptSubmitted) return null
    if (!this.acceptHookProcess(paneId, 'cursor', processCommand, starts)) return null
    if (previous?.status.provider === 'cursor' && sameProducer && (!sameSession || newTurn)) {
      this.retireCursorTurn(paneId, previous, !sameSession)
    }
    const reset = !sameSession || newTurn
    if (reset) this.finalMessages.delete(paneId)
    const details = reset ? emptyDetails() : cloneDetails(previous.status.details ?? emptyDetails())
    const runningActivities = reset ? new Map<string, AgentActivity>() : new Map(previous.runningActivities)
    const runningChecks = reset ? new Map<string, AgentCheck>() : new Map(previous.runningChecks)
    const changedFiles = reset ? new Set<string>() : new Set(previous.changedFiles)
    const cursor = reset ? { candidate: null as string | null, finished: false, ended: false, promptSubmitted: false } :
      { ...(previous.cursor ?? { candidate: null, finished: false, ended: false, promptSubmitted: false }) }
    if (association) cursor.association = association
    let status: AgentStatusKind = event === 'sessionStart' ? 'unknown' : 'working'
    if (event === 'beforeSubmitPrompt') {
      this.finalMessages.delete(paneId)
      if (emitted) cursor.turnStarted = emitted
      cursor.promptSubmitted = true
      details.intent = boundedText(payload.intent, MAX_INTENT_LENGTH) ?? undefined
    }
    if (event === 'preToolUse' || event === 'postToolUse' || event === 'postToolUseFailure' ||
      event === 'afterFileEdit' || event === 'subagentStart') cursor.candidate = null
    if (event === 'preToolUse' || event === 'subagentStart') {
      startActivity(details, runningActivities, payload.activity, payload.activityId, updatedAt)
    }
    if (event === 'postToolUse' || event === 'postToolUseFailure' || event === 'subagentStop') {
      completeActivity(details, runningActivities, payload.activity, payload.activityId, updatedAt, event === 'postToolUseFailure')
    }
    updateCheck(details, runningChecks, payload.check, payload.activityId, updatedAt)
    addChangedFile(details, changedFiles, payload.filePath)
    if (event === 'afterAgentResponse') {
      this.retainFinalMessage(paneId, payload.finalMessage)
      if (correctsCompletion) {
        const recap = createRecap('cursor', 'done', details, false, payload.finalMessage, 0, undefined, details.recap!.completedAt)
        setRecap(details, recap)
        status = recap.outcome === 'blocked' ? 'needs_input' : 'done'
      } else cursor.candidate = boundedText(payload.finalMessage, 180)
    }
    if (event === 'stop') {
      cursor.finished = true
      runningActivities.clear()
      clearRunningChecks(details, runningChecks)
      delete details.currentActivity
      status = payload.status === 'error' ? 'failed' : payload.status === 'aborted' ? 'unknown' : 'done'
      const recap = payload.status === 'aborted'
        ? { outcome: 'cancelled' as const, summary: 'Cursor turn cancelled', completedAt: updatedAt }
        : createRecap('cursor', status, details, false, cursor.candidate, 0, undefined, updatedAt)
      if (recap.outcome === 'blocked' && status === 'done') status = 'needs_input'
      setRecap(details, recap)
      cursor.candidate = null
    }
    if (identity) this.cursorProducers.set(paneId, { identity, turnStarted: cursor.turnStarted ?? turnStarted })
    const next = attachDetails(hookStatus(paneId, 'cursor', session, null, status, updatedAt), details)
    if (details.recap?.outcome === 'cancelled') {
      next.summary = details.recap.summary
      next.confidence = 'high'
      next.reason = 'Cursor stop reports aborted'
    }
    return this.upsert({
      status: next, providerSessionId: session, processCommand,
      pendingRequests: new Map(), runningActivities, runningChecks, changedFiles,
      tasks: new Map(), turnId: event === 'sessionStart' ? null : generation ?? (sameSession ? previous.turnId : null),
      retainedCompletion: false, cursor,
    })
  }

  applyOpenCodeEvent(
    paneId: string,
    value: unknown,
    updatedAt = Date.now(),
    processCommand: string | null = null,
  ): AgentStatusChange {
    const event = parseOpenCodeEvent(value)
    if (!event) return null
    const sessionId = openCodeSessionId(event.properties)
    if (!sessionId) return null

    if (event.type === 'session.deleted') {
      return this.removeProviderSession(paneId, 'opencode', sessionId)
    }
    const startsProviderWork = event.type === 'commando.turn.started'
    if (!this.acceptHookProcess(paneId, 'opencode', processCommand, startsProviderWork)) return null

    const previous = this.records.get(paneId)
    const sameSession = previous?.status.provider === 'opencode' &&
      previous.providerSessionId === sessionId
    const agentSessionName = stringProperty(event.properties, 'sessionName', 120)
      ?? (sameSession ? (previous.status.agentSessionName ?? null) : null)
    const startsNewTurn = event.type === 'commando.turn.started'
    const resetDetails = !sameSession || previous.retainedCompletion || startsNewTurn
    const intent = boundedText(event.properties.intent, MAX_INTENT_LENGTH)
    const details = resetDetails
      ? emptyDetails(startsNewTurn ? intent : null)
      : cloneDetails(previous.status.details ?? emptyDetails())
    const tasks = resetDetails ? new Map<string, AgentTask>() : new Map(previous.tasks)
    const pendingRequests = resetDetails
      ? new Map<string, PendingRequest>()
      : new Map(previous.pendingRequests)
    const runningActivities = resetDetails
      ? new Map<string, AgentActivity>()
      : new Map(previous.runningActivities)
    const runningChecks = resetDetails
      ? new Map<string, AgentCheck>()
      : new Map(previous.runningChecks)
    const changedFiles = resetDetails
      ? new Set<string>()
      : new Set(previous.changedFiles)

    let status: AgentStatusKind | null = null
    if (event.type === 'session.status') {
      const statusInfo = event.properties.status
      if (!isRecord(statusInfo)) return null
      if (statusInfo.type === 'busy' || statusInfo.type === 'retry') status = 'working'
      else if (statusInfo.type === 'idle') status = 'done'
      else return null
    } else if (event.type === 'session.idle') {
      status = 'done'
    } else if (event.type === 'permission.asked') {
      const requestId = stringProperty(event.properties, 'id')
      if (!requestId) return null
      const attention = setAttention(details, event.properties.attention, 'opencode')
      const request = parseInteractionRequest(event.properties.request, updatedAt) ?? {
        id: requestId,
        kind: 'permission' as const,
        prompt: attention,
        createdAt: updatedAt,
      }
      addPendingRequest(pendingRequests, 'permission', requestId, attention, request)
      syncAttention(details, pendingRequests)
      status = 'needs_input'
    } else if (event.type === 'question.asked') {
      const requestId = stringProperty(event.properties, 'id')
      if (!requestId) return null
      const attention = setAttention(details, event.properties.attention, 'opencode')
      const request = parseInteractionRequest(event.properties.request, updatedAt) ?? {
        id: requestId,
        kind: 'question' as const,
        prompt: attention,
        createdAt: updatedAt,
      }
      addPendingRequest(pendingRequests, 'question', requestId, attention, request)
      syncAttention(details, pendingRequests)
      status = 'needs_input'
    } else if (
      event.type === 'permission.replied' ||
      event.type === 'question.replied' ||
      event.type === 'question.rejected'
    ) {
      if (previous?.status.source === 'hook' && !sameSession) return null
      const requestId = stringProperty(event.properties, 'requestID')
      if (!requestId) return null
      if (event.type === 'permission.replied') pendingRequests.delete(`permission:${requestId}`)
      else pendingRequests.delete(`question:${requestId}`)
      syncAttention(details, pendingRequests)
      status = pendingRequests.size > 0
        ? 'needs_input'
        : 'working'
    } else if (event.type === 'session.error') {
      status = 'failed'
    } else if (
      event.type === 'commando.turn.started' ||
      event.type === 'commando.activity.started' ||
      event.type === 'commando.activity.completed' ||
      event.type === 'todo.updated' ||
      event.type === 'file.edited' ||
      event.type === 'session.diff'
    ) {
      status = 'working'
    }

    if (!status) return null
    if (event.type === 'commando.turn.started' && intent) details.intent = intent
    if (event.type === 'commando.activity.started') {
      startActivity(
        details,
        runningActivities,
        event.properties.activity,
        event.properties.activityId,
        updatedAt,
      )
    } else if (event.type === 'commando.activity.completed') {
      const activityState = completeActivity(
        details,
        runningActivities,
        event.properties.activity,
        event.properties.activityId,
        updatedAt,
        false,
      )
      if (activityState === 'completed') {
        syncAttention(details, pendingRequests)
      }
    }
    updateCheck(
      details,
      runningChecks,
      event.properties.check,
      event.properties.activityId,
      updatedAt,
    )
    addChangedFile(details, changedFiles, event.properties.filePath)
    if (event.type === 'todo.updated' || event.type === 'session.idle' || event.type === 'session.status') {
      updateTodos(tasks, details, event.properties.todos, updatedAt)
    }
    if (event.type === 'session.diff' || event.type === 'session.idle' || event.type === 'session.status') {
      updateDiff(details, changedFiles, event.properties.diff)
    }

    if (
      status === 'working' &&
      pendingRequests.size > 0
    ) status = 'needs_input'

    const isIdle = event.type === 'session.idle' ||
      (event.type === 'session.status' && isRecord(event.properties.status) && event.properties.status.type === 'idle')
    if (event.type === 'session.error') {
      runningActivities.clear()
      clearRunningChecks(details, runningChecks)
      delete details.currentActivity
      setRecap(details, createRecap(
        'opencode',
        'failed',
        details,
        pendingRequests.size > 0,
        event.properties.finalMessage,
        0,
        event.properties.error,
        updatedAt,
      ))
    } else if (isIdle) {
      runningActivities.clear()
      clearRunningChecks(details, runningChecks)
      delete details.currentActivity
      if (sameSession && previous.status.status === 'failed' && previous.status.details?.recap) {
        details.recap = { ...previous.status.details.recap }
        status = 'failed'
      } else {
        const recap = createRecap(
          'opencode',
          status,
          details,
          pendingRequests.size > 0,
          event.properties.finalMessage,
          0,
          event.properties.error,
          updatedAt,
        )
        setRecap(details, recap)
        if (recap.outcome === 'blocked') status = 'needs_input'
      }
    } else if (
      event.type === 'session.status' &&
      status === 'working' &&
      sameSession &&
      previous.status.status === 'failed'
    ) {
      delete details.recap
    }

    return this.upsert({
      status: attachDetails(hookStatus(
        paneId,
        'opencode',
        sessionId,
        agentSessionName,
        status,
        updatedAt,
      ), details),
      providerSessionId: sessionId,
      processCommand: sameSession ? (previous?.processCommand ?? processCommand) : processCommand,
      pendingRequests,
      runningActivities,
      runningChecks,
      changedFiles,
      tasks,
      turnId: startsNewTurn
        ? `${intent ?? 'turn'}:${updatedAt}`
        : sameSession ? previous.turnId : null,
      retainedCompletion: false,
    })
  }

  // Codex reports only turn completion: it has no turn-start, tool, or permission
  // callback, so working state still comes from heuristics and permission prompts
  // stay in the terminal.
  applyCodexEvent(
    paneId: string,
    value: unknown,
    updatedAt = Date.now(),
    processCommand: string | null = null,
  ): AgentStatusChange {
    const event = parseCodexEvent(value)
    if (!event || event.type !== 'agent-turn-complete') return null

    const agentSessionId = codexProperty(event.payload, [
      'thread-id',
      'thread_id',
      'threadId',
      'session-id',
      'session_id',
      'sessionId',
      'turn-id',
      'turn_id',
      'turnId',
    ]) ?? `codex:${paneId}`
    const previous = this.records.get(paneId)?.status
    const paneThreadId = previous?.provider === 'codex' ? previous.agentSessionId ?? undefined : undefined
    if (isCodexTitleTurn(event.payload, agentSessionId, paneThreadId)) return null
    if (!this.acceptHookProcess(paneId, 'codex', processCommand, true)) return null

    // Every callback closes a turn, so the completed turn always starts from a
    // clean slate rather than inheriting the previous turn's recap.
    const intent = codexIntent(event.payload['input-messages'] ?? event.payload.input_messages)
    const details = emptyDetails(intent)
    const finalMessage = event.payload['last-assistant-message'] ??
      event.payload.last_assistant_message
    this.retainFinalMessage(paneId, finalMessage)
    const recap = createRecap(
      'codex',
      'done',
      details,
      false,
      finalMessage,
      0,
      undefined,
      updatedAt,
    )
    setRecap(details, recap)
    const status: AgentStatusKind = recap.outcome === 'blocked' ? 'needs_input' : 'done'

    return this.upsert({
      status: attachDetails(hookStatus(
        paneId,
        'codex',
        agentSessionId,
        null,
        status,
        updatedAt,
      ), details),
      providerSessionId: agentSessionId,
      processCommand,
      pendingRequests: new Map(),
      runningActivities: new Map(),
      runningChecks: new Map(),
      changedFiles: new Set(),
      tasks: new Map(),
      turnId: codexProperty(event.payload, ['turn-id', 'turn_id', 'turnId']),
      retainedCompletion: false,
    })
  }

  resolveInteractionRequest(
    paneId: string,
    requestId: string,
    updatedAt = Date.now(),
  ): AgentStatusChange {
    const previous = this.records.get(paneId)
    if (!previous) return null
    const pendingRequests = new Map(previous.pendingRequests)
    const entry = [...pendingRequests.entries()].find(([, pending]) => (
      pending.request.id === requestId
    ))
    if (!entry) return null
    pendingRequests.delete(entry[0])

    const details = cloneDetails(previous.status.details ?? emptyDetails())
    syncAttention(details, pendingRequests)
    const status = pendingRequests.size ? 'needs_input' : 'working'
    const name = providerName(previous.status.provider)
    return this.upsert({
      ...previous,
      status: attachDetails({
        ...previous.status,
        status,
        summary: pendingRequests.size
          ? `${name} needs input`
          : `${name} is working`,
        reason: pendingRequests.size
          ? `${name} has another pending response`
          : 'Companion answered the pending request',
        updatedAt,
      }, details),
      pendingRequests,
    })
  }

  private retireCursorTurn(paneId: string, record: RegistryRecord, endedSession = false): void {
    if (record.status.provider !== 'cursor') return
    if (record.cursor) record.cursor.candidate = null
    const retired = this.retiredCursorTurns.get(paneId) ?? new Set<string>()
    if (record.turnId !== null) retired.add(JSON.stringify([record.providerSessionId, record.turnId]))
    if (endedSession) retired.add(JSON.stringify([record.providerSessionId, null]))
    while (retired.size > 100) retired.delete(retired.values().next().value!)
    this.retiredCursorTurns.set(paneId, retired)
  }

  private removeProviderSession(
    paneId: string,
    provider: Exclude<AgentProvider, 'unknown'>,
    sessionId: string,
  ): AgentStatusChange {
    const record = this.records.get(paneId)
    if (
      record?.status.provider !== provider ||
      record.providerSessionId !== sessionId
    ) return null
    if (
      (provider === 'claude' || provider === 'gpt' || provider === 'cursor' || provider === 'muse') &&
      hasRetainableRecap(record)
    ) {
      const previousCommand = record.processCommand
      const suppression = this.inferenceSuppressions.get(paneId)
      record.processCommand = null
      record.retainedCompletion = true
      this.inferenceSuppressions.set(paneId, {
        provider,
        processCommand: previousCommand ?? (suppression?.provider === provider
          ? suppression.processCommand
          : null),
      })
      return null
    }
    this.finalMessages.delete(paneId)
    this.records.delete(paneId)
    this.inferenceSuppressions.set(paneId, {
      provider,
      processCommand: record.processCommand,
    })
    return { type: 'remove', paneId }
  }

  removeIfProcessChanged(paneId: string, processCommand: string): AgentStatusChange {
    const record = this.records.get(paneId)
    if (
      record?.status.source !== 'hook' ||
      record.processCommand === null ||
      record.processCommand === processCommand
    ) return null
    this.retireCursorTurn(paneId, record, true)
    if (record.cursor) record.cursor.ended = true
    if (hasRetainableRecap(record)) {
      const previousCommand = record.processCommand
      record.processCommand = null
      record.retainedCompletion = true
      this.inferenceSuppressions.set(paneId, {
        provider: record.status.provider,
        processCommand: previousCommand,
      })
      return null
    }
    this.finalMessages.delete(paneId)
    this.records.delete(paneId)
    this.inferenceSuppressions.set(paneId, {
      provider: record.status.provider,
      processCommand: record.processCommand,
    })
    return { type: 'remove', paneId }
  }

  private acceptHookProcess(
    paneId: string,
    provider: Exclude<AgentProvider, 'unknown'>,
    processCommand: string | null,
    startsProviderWork = false,
  ): boolean {
    const suppression = this.inferenceSuppressions.get(paneId)
    if (
      !startsProviderWork &&
      suppression?.provider === provider &&
      suppression.processCommand !== null &&
      suppression.processCommand !== processCommand
    ) return false
    this.inferenceSuppressions.delete(paneId)
    return true
  }

  private upsert(next: RegistryRecord): AgentStatusChange {
    const chat = this.chatHosts.get(next.status.paneId)
    const withHost = chat && next.status.provider === chat.provider ? withChatHost(next, chat) : next
    const previous = this.records.get(withHost.status.paneId)
    const record = this.settle(withHost, previous?.status)
    if (previous && sameStatus(previous.status, record.status)) {
      this.records.set(record.status.paneId, { ...record, status: previous.status })
      return null
    }
    const stored = { ...record, status: cloneStatus(record.status) }
    this.records.set(record.status.paneId, stored)
    return { type: 'upsert', status: cloneStatus(stored.status) }
  }

  /**
   * Stamps when the pane entered its current `done` run and applies a
   * `--state complete` declaration to the turn's recap. A fresh recap ends the
   * turn: it restarts the `done` run (Codex can go done to done without a
   * visible working state) and uses up the declaration, whatever the outcome.
   */
  private settle(record: RegistryRecord, previous: AgentStatus | undefined): RegistryRecord {
    const { paneId, status: kind } = record.status
    if (kind === 'working' && previous?.status !== 'working' && previous?.status !== 'needs_input') {
      this.completeDeclarations.delete(paneId)
    }
    const status = { ...record.status }
    delete status.settledAt
    const recap = status.details?.recap
    const endsTurn = recap !== undefined && recap.completedAt !== previous?.details?.recap?.completedAt
    if (kind === 'done') {
      const continues = previous?.status === 'done' && previous.settledAt !== undefined && !endsTurn
      const turnEnded = endsTurn || (previous !== undefined && TURN_STATES.has(previous.status))
      const lastActivity = turnEnded ? undefined : this.options.lastActivity?.(paneId)
      status.settledAt = continues ? previous.settledAt
        : lastActivity !== undefined ? Math.min(lastActivity, status.updatedAt)
          : status.updatedAt
    }
    // The recap carries the declaration even while a chat host still says
    // working; the dot only reads it once the pane is done.
    if (this.completeDeclarations.has(paneId)) {
      if (recap?.outcome === 'done' && !recap.declared) {
        status.details = { ...status.details!, recap: { ...recap, declared: true } }
      }
      if (endsTurn) this.completeDeclarations.delete(paneId)
    }
    return { ...record, status }
  }
}
