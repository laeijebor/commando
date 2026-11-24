import type { AgentMessage, AgentOptions, AgentUsage, ConversationTurn, GetAgentMessagesOptions, ListResult, ListRunsOptions, ModelListItem, Run, RunResult, SDKAgentInfo, SDKUserMessage, SendOptions, SteerAckOutcome } from '@cursor/sdk'
import { MAX_CHAT_ITEMS, type ChatCloudInfo, type ChatRuntime } from '../../../shared/agent-chat.js'
import { CursorItemMapper, list, record, string } from './items.js'

export type CursorRunGit = RunResult['git']

export interface CursorRun {
  wait(): Promise<RunResult>
  cancel(): Promise<void>
  steer?(text: string): Promise<SteerAckOutcome>
  readonly git?: CursorRunGit
}
export interface CursorAgent {
  readonly agentId: string
  send(message: SDKUserMessage, options: SendOptions): Promise<CursorRun>
  reload?(): Promise<void>
  getUsage?(): Promise<AgentUsage>
  close(): void
}
export interface CursorHistory {
  turns: ConversationTurn[]
  skipped: number
  cloud?: ChatCloudInfo
}
type HistoryRun = Pick<Run, 'createdAt' | 'conversation'> & Partial<Pick<Run, 'status' | 'git'>>
/** Only the SDK operations the chat uses; tests never load the real SDK. */
export interface CursorSdk {
  authStatus(): Promise<{ status: 'logged-in' | 'logged-out'; email?: string }>
  login(options: { onLoginUrl: (url: string) => void; signal: AbortSignal }): Promise<{ email?: string }>
  listModels(): Promise<ModelListItem[]>
  create(options: AgentOptions): Promise<CursorAgent>
  resume(agentId: string, options: AgentOptions): Promise<CursorAgent>
  history(agentId: string, cwd: string, runtime?: ChatRuntime): Promise<CursorHistory>
  getAgent?(agentId: string): Promise<SDKAgentInfo>
}

/** Extracts repo, branch, and PR URL from the first git branch reported by a Cursor run. */
export function extractCloudGit(git: CursorRunGit): ChatCloudInfo | undefined {
  const first = git?.branches?.[0]
  if (!first) return undefined
  const info: ChatCloudInfo = {
    ...(first.repoUrl ? { repo: first.repoUrl } : {}),
    ...(first.branch ? { branch: first.branch } : {}),
    ...(first.prUrl ? { prUrl: first.prUrl } : {}),
  }
  return Object.keys(info).length ? info : undefined
}

/** A message's turn is a protobuf oneof (`{ turn: { case, value } }`); its JSON form is `{ agentConversationTurn }`. */
function messageTurn(message: unknown): Record<string, unknown> {
  const turn = record(record(message).turn)
  return turn.case === 'agentConversationTurn' ? record(turn.value) : record(record(message).agentConversationTurn)
}

export async function cursorHistory(
  listRuns: (agentId: string, options: ListRunsOptions) => Promise<ListResult<HistoryRun>>,
  agentId: string, cwd: string, log?: (message: string) => void,
  listMessages?: (agentId: string, options: GetAgentMessagesOptions) => Promise<Pick<AgentMessage, 'type' | 'uuid' | 'message'>[]>,
  runtime: ChatRuntime = 'local',
): Promise<CursorHistory> {
  const runs: HistoryRun[] = []
  const turns: ConversationTurn[] = []
  const counter = new CursorItemMapper()
  let skipped = 0
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    // Run pages are oldest first with no sort option; collect metadata before reading conversations.
    const options: ListRunsOptions = runtime === 'cloud'
      ? { runtime: 'cloud', limit: 100, ...(cursor ? { cursor } : {}) }
      : { runtime: 'local', cwd, limit: 100, ...(cursor ? { cursor } : {}) }
    const page = await listRuns(agentId, options)
    runs.push(...page.items)
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw new Error('Cursor repeated a history cursor')
    if (cursor) seen.add(cursor)
  } while (cursor)
  // Local run conversations omit the prompt that opened each run, but the agent's messages
  // keep every prompt in order: one per run, plus one per steer. Steered turns keep their own
  // text, so each run takes its steers plus one prompt from the newest end, checked against
  // those texts and the opening turn's step count (a cancelled run may have saved fewer steps
  // than its message). A steer can fold the opening turn into the steered one, leaving the
  // opening prompt step-less and on its own. Anything that doesn't line up stops the backfill.
  let prompts: { text?: string; steps: number }[] | undefined
  if (runtime === 'local' && listMessages) {
    try {
      // One call: the local store rebuilds the whole conversation for every page it serves.
      const indexed = (await listMessages(agentId, { runtime: 'local', cwd })).flatMap((entry) => {
        const index = entry.uuid.startsWith(`${agentId}:`) ? entry.uuid.slice(agentId.length + 1) : ''
        if (entry.type !== 'user' || !/^\d+$/.test(index) || !Number.isSafeInteger(Number(index))) return []
        const turn = messageTurn(entry.message)
        return [{ index: Number(index), text: string(record(turn.userMessage).text), steps: list(turn.steps).length }]
      })
      prompts = indexed.sort((a, b) => a.index - b.index).map(({ text, steps }) => ({ text, steps }))
    } catch (error) {
      log?.(`Couldn't load Cursor user messages: ${string(record(error).message) ?? String(error)}`)
    }
  }
  const stopBackfill = (reason: string) => { if (prompts) log?.(`Cursor history prompts stop here: ${reason}`); prompts = undefined }
  const ordered = runs.map((run, index) => ({ run, index })).sort((a, b) => (b.run.createdAt ?? 0) - (a.run.createdAt ?? 0) || b.index - a.index)
  let cloud: ChatCloudInfo | undefined
  for (const { run } of ordered) {
    if (!cloud) cloud = extractCloudGit(run.git)
    let conversation: ConversationTurn[]
    try { conversation = await run.conversation() }
    catch (error) {
      skipped++
      // An unreadable run has an unknown number of steers, so older prompts can't be placed.
      stopBackfill('a run could not be read')
      log?.(`Couldn't load a Cursor run: ${string(record(error).message) ?? String(error)}`)
      continue
    }
    const runTurns = [...conversation]
    // A shell turn's place among the messages is unknown, so it also ends the backfill.
    if (runTurns.some((turn) => turn.type !== 'agentConversationTurn')) stopBackfill('a shell turn')
    if (prompts) {
      const steers = runTurns.flatMap((turn) => turn.type === 'agentConversationTurn' && turn.turn.userMessage ? [turn.turn.userMessage.text] : [])
      const taken = prompts.length > steers.length ? prompts.splice(-(steers.length + 1)) : []
      const first = runTurns[0]
      const opening = first?.type === 'agentConversationTurn' && !first.turn.userMessage ? first : undefined
      const steps = opening?.turn.steps.length ?? 0
      if (!taken.length || taken.slice(1).some(({ text }, index) => text !== steers[index])) stopBackfill('steers do not match their messages')
      else if (run.status === 'finished' ? taken[0].steps !== steps : taken[0].steps < steps) stopBackfill('a run does not match its prompt')
      else if (taken[0].text !== undefined) {
        if (opening) runTurns[0] = { ...opening, turn: { ...opening.turn, userMessage: { text: taken[0].text } } }
        else runTurns.unshift({ type: 'agentConversationTurn', turn: { userMessage: { text: taken[0].text }, steps: [] } })
      }
    }
    for (let position = runTurns.length - 1; position >= 0 && counter.list().length < MAX_CHAT_ITEMS; position--) {
      turns.push(runTurns[position])
      counter.replay(runTurns[position])
    }
    if (counter.list().length >= MAX_CHAT_ITEMS) break
  }
  return { turns: turns.reverse(), skipped, ...(cloud ? { cloud } : {}) }
}

export async function loadCursorSdk(log?: (message: string) => void): Promise<CursorSdk> {
  const { Agent, Cursor } = await import('@cursor/sdk')
  return {
    authStatus: () => Cursor.auth.status(),
    login: async ({ onLoginUrl, signal }) => {
      const { email } = await Cursor.auth.login({ openBrowser: true, onLoginUrl, signal, apiKeyName: 'Commando' })
      return { email }
    },
    listModels: () => Cursor.models.list(),
    create: (options) => Agent.create(options),
    resume: (agentId, options) => Agent.resume(agentId, options),
    getAgent: (agentId) => Agent.get(agentId),
    history: (agentId, cwd, runtime = 'local') => cursorHistory(
      (id, options) => Agent.listRuns(id, options),
      agentId,
      cwd,
      log,
      runtime === 'local' ? (id, options) => Agent.messages.list(id, options) : undefined,
      runtime,
    ),
  }
}
