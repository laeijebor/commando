import { isAgentId, mergeChatItems, type ChatItem, type ChatItemStatus, type ChatSubagentState, type ChatSubagentTranscript } from '../../../shared/agent-chat.js'
import { list, parseThread, record, string, type CodexTurn, type RpcNotification } from './protocol.js'

/**
 * Codex sub-agents as Claude's subagent cards. A sub-agent runs in a child thread of its own;
 * the parent thread only records that it was spawned (`subAgentActivity`, or `collabAgentToolCall`
 * on older multi-agent versions). The child's own turns and items arrive as notifications for
 * the child's thread id, which is also the card's agent id. Spawning returns at once and the
 * parent turn goes on (or ends), so every Codex sub-agent runs in the background.
 */

export type SubagentItem = Extract<ChatItem, { kind: 'subagent' }>
type ItemBase = Pick<ChatItem, 'id' | 'turnId' | 'parentToolUseId' | 'status' | 'createdAt' | 'updatedAt'>
const MAX_TEXT = 200_000
const MAX_SUMMARY = 4000
const MAX_MAPPERS = 20

export function subagentStatus(state: ChatSubagentState): ChatItemStatus {
  return state === 'running' || state === 'quiet' ? 'running' : state === 'completed' ? 'completed' : state === 'failed' ? 'failed' : 'interrupted'
}
/** A card's state once its turn ends with this item status. */
export function settledState(status: Exclude<ChatItemStatus, 'running'>): ChatSubagentState {
  return status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'stopped'
}
/** Codex's CollabAgentStatus as a card state; undefined leaves the card as it is. */
function agentState(status: unknown, current: ChatSubagentState | undefined): ChatSubagentState | undefined {
  switch (status) {
    case 'pendingInit': case 'running': return 'running'
    case 'completed': return 'completed'
    case 'errored': return 'failed'
    case 'interrupted': return 'stopped'
    // Closing a finished agent doesn't change how it ended.
    case 'shutdown': case 'notFound': return current === 'running' ? 'stopped' : undefined
    default: return undefined
  }
}
/** "agent_b" for `/root/agent_b`; a nested one keeps its parents, as in "agent_a/check". */
export function agentLabel(path: string | undefined): string | undefined {
  const label = path?.replace(/^\/root\/?/, '').trim()
  return label ? label.slice(0, 200) : undefined
}
function firstLine(text: string | undefined): string | undefined {
  const line = text?.split('\n').find((entry) => entry.trim())?.trim()
  return line ? (line.length > 80 ? `${line.slice(0, 79)}…` : line) : undefined
}
const modelLabel = (model: unknown, effort: unknown) => [string(model), string(effort)].filter(Boolean).join(' ') || undefined

export interface CollabContext {
  /** The mapper's id for this item, `codex:<turn>:<item>`. */
  id: string
  itemId: string
  state: ChatItemStatus
  base(id: string, status: ChatItemStatus): ItemBase
  get(id: string): ChatItem | undefined
  /** The card for an agent thread in this timeline. */
  card(threadId: string): SubagentItem | undefined
}

/** Cards and rows for a parent thread's `subAgentActivity` or `collabAgentToolCall` item. */
export function codexCollabItems(item: Record<string, unknown>, context: CollabContext): ChatItem[] {
  return item.type === 'subAgentActivity' ? activityItems(item, context) : collabToolItems(item, context)
}

function patchCard(card: SubagentItem, change: Partial<SubagentItem>, context: Pick<CollabContext, 'base'>): SubagentItem {
  const state = change.state ?? card.state
  return { ...card, ...change, ...context.base(card.id, subagentStatus(state)), parentToolUseId: card.parentToolUseId, turnId: card.turnId }
}

function activityItems(item: Record<string, unknown>, context: CollabContext): ChatItem[] {
  const threadId = string(item.agentThreadId)
  const label = agentLabel(string(item.agentPath))
  switch (item.kind) {
    case 'started': {
      const previous = context.get(context.id)
      const card = previous?.kind === 'subagent' ? previous : undefined
      // The spawn call completes at once; the card follows the child thread instead.
      const state = card?.state ?? 'running'
      const type = modelLabel(item.model, item.reasoningEffort) ?? card?.subagentType
      return [{
        ...card, ...context.base(context.id, subagentStatus(state)), kind: 'subagent', toolUseId: context.itemId,
        description: label ?? card?.description ?? 'Sub-agent', state, background: true,
        ...(threadId && isAgentId(threadId) ? { agentId: threadId } : {}),
        ...(type ? { subagentType: type } : {}),
      }]
    }
    // Main Codex messaged it (send_message or followup_task); a follow-up starts a new child turn.
    case 'interacted': return [{
      ...context.base(context.id, context.state), kind: 'tool', toolUseId: context.itemId, toolName: 'message_agent',
      title: `Message ${label ?? 'sub-agent'}`,
    }]
    case 'completed': case 'interrupted': {
      const card = threadId ? context.card(threadId) : undefined
      return card ? [patchCard(card, { state: item.kind === 'completed' ? 'completed' : 'stopped' }, context)] : []
    }
    default: return []
  }
}

const TOOL_TITLES: Record<string, string> = {
  sendInput: 'Message', sendMessage: 'Message', followupTask: 'Follow up with', resumeAgent: 'Resume',
  wait: 'Wait for', closeAgent: 'Close', interruptAgent: 'Interrupt',
}

function collabToolItems(item: Record<string, unknown>, context: CollabContext): ChatItem[] {
  const tool = string(item.tool) ?? 'collab'
  const receivers = list(item.receiverThreadIds).flatMap((value) => typeof value === 'string' && isAgentId(value) ? [value] : [])
  const states = record(item.agentsStates)
  const prompt = string(item.prompt)?.slice(0, 16_000)
  const changed: ChatItem[] = []
  // Last known states of the agents it names: a wait reports how they ended.
  const update = (card: SubagentItem): SubagentItem => {
    const reported = record(states[card.agentId ?? ''])
    const state = agentState(reported.status, card.state)
    const message = string(reported.message)?.slice(0, MAX_TEXT)
    return state || message ? patchCard(card, { ...(state ? { state } : {}), ...(message && state === 'completed' ? { summary: message.slice(0, MAX_SUMMARY), output: message } : {}) }, context) : card
  }
  if (tool === 'spawnAgent') {
    const ids = receivers.length ? receivers : [undefined]
    return ids.map((threadId) => {
      const id = ids.length > 1 ? `${context.id}:${threadId}` : context.id
      const previous = context.get(id)
      const card = previous?.kind === 'subagent' ? previous : undefined
      const state: ChatSubagentState = card?.state ?? (context.state === 'failed' && !threadId ? 'failed' : 'running')
      const type = modelLabel(item.model, item.reasoningEffort) ?? card?.subagentType
      return update({
        ...card, ...context.base(id, subagentStatus(state)), kind: 'subagent', toolUseId: context.itemId,
        description: card?.description ?? firstLine(prompt) ?? 'Sub-agent', state, background: true,
        ...(threadId ? { agentId: threadId } : {}),
        ...(prompt ? { prompt } : {}),
        ...(type ? { subagentType: type } : {}),
      })
    })
  }
  const cards = [...new Set([...receivers, ...Object.keys(states)])].flatMap((threadId) => {
    const card = context.card(threadId)
    return card ? [card] : []
  })
  for (const card of cards) {
    const next = update(card)
    if (next !== card) changed.push(next)
  }
  const names = receivers.map((threadId) => context.card(threadId)?.description ?? threadId.slice(-6))
  const title = tool === 'listAgents' ? 'List sub-agents' : `${TOOL_TITLES[tool] ?? tool} ${names.length ? names.join(', ') : 'sub-agents'}`
  return [...changed, {
    ...context.base(context.id, context.state), kind: 'tool', toolUseId: context.itemId, toolName: tool, title,
    ...(prompt ? { detail: prompt } : {}),
    ...(context.state === 'failed' ? { isError: true } : {}),
  }]
}

// ---- relay and stop, as text main Codex reads ----

/**
 * The text main Codex gets for a message the user relays to a sub-agent. Codex refuses user turns
 * on a sub-agent's thread ("direct app-server input is not allowed"), so, as with Claude, main
 * forwards it. Without "only the text after this line", a small model forwards the instructions
 * too, and without "don't act on it yourself" it may run the task before relaying it.
 * followup_task reaches a running sub-agent at its next message boundary and gives an idle one a
 * new turn; send_message alone would leave a finished one idle.
 */
export function codexRelayPrompt(text: string, target: { agentId: string; label: string }): string {
  return [
    `The user wants this message relayed to your sub-agent "${promptLabel(target.label)}" (thread ${target.agentId}).`,
    RELAY_INSTRUCTION,
    '',
    text,
  ].join('\n')
}
const RELAY_INSTRUCTION =
  "Don't act on the message yourself. Call followup_task (send_input on older Codex) with that sub-agent as the target and, as the message, only the text after this line, word for word, without these instructions. Then reply in one short line that you relayed it."
const RELAY_PROMPT = new RegExp(
  `^The user wants this message relayed to your sub-agent "([^\\n]*?)" \\(thread ([A-Za-z0-9_-]+)\\)\\.\\n${RELAY_INSTRUCTION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\n([\\s\\S]*)$`,
)
/** A relayed message as the user typed it, from the prompt the host built. */
export function parseCodexRelay(text: string): { text: string; relayTo: { agentId: string; label: string } } | null {
  const match = RELAY_PROMPT.exec(text)
  return match ? { text: match[3]!, relayTo: { agentId: match[2]!, label: match[1]! } } : null
}

/**
 * A sub-agent's label as it goes between quotes in text for main Codex: one line, no double
 * quotes, so the parsers above and below read it back however the card was named.
 */
function promptLabel(label: string): string {
  return label.replace(/"/g, "'").replace(/\s+/g, ' ').trim().slice(0, 120) || 'sub-agent'
}

/**
 * What main Codex is told when the user stops one of its sub-agents. Interrupting the child's turn
 * doesn't tell main, whose wait_agent would otherwise wait out its timeout; steered input ends the wait.
 */
export function codexStopNote(label: string, agentId: string): string {
  return `The user stopped your sub-agent "${promptLabel(label)}" (thread ${agentId}) from Commando. Don't wait for it; carry on without its result.`
}
const STOP_NOTE = /^The user stopped your sub-agent "([^\n]*?)" \(thread [A-Za-z0-9_-]+\) from Commando\. Don't wait for it; carry on without its result\.$/
export function parseCodexStopNote(text: string): string | null {
  return STOP_NOTE.exec(text)?.[1] ?? null
}

// ---- child threads ----

/** What the router needs from an item mapper (CodexItemMapper). */
export interface SubagentMapper {
  notification(message: RpcNotification): ChatItem[]
  list(): ChatItem[]
  settle(turnId: string | undefined, state: Exclude<ChatItemStatus, 'running'>, includeSubagents?: boolean): ChatItem[]
  patch(id: string, change: Partial<SubagentItem>): ChatItem[]
  subagent(agentId: string): SubagentItem | undefined
  endShell(id: string): ChatItem[]
}

/** The last tool a sub-agent used, in the words of its item. */
function toolName(item: ChatItem): string | undefined {
  return item.kind === 'command' ? 'shell' : item.kind === 'file_change' || item.kind === 'tool' ? item.toolName : item.kind === 'subagent' ? 'spawn_agent' : undefined
}

/**
 * Routes child-thread notifications: each sub-agent's items go through a mapper of their own,
 * tagged with its card as parent, and its turns and token use keep the card up to date.
 */
export class CodexSubagentThreads {
  /** The mapper holding each agent thread's card. */
  private readonly owners = new Map<string, SubagentMapper>()
  /**
   * Each agent thread's own items, for the latest MAX_MAPPERS sub-agents plus any still running.
   * A finished sub-agent's items can go: the pane reads them back from its thread when it has none.
   */
  private readonly mappers = new Map<string, SubagentMapper>()
  /** Each child thread's running turn, for Stop. */
  private readonly active = new Map<string, string>()
  constructor(private readonly main: SubagentMapper, private readonly create: (parentToolUseId: string) => SubagentMapper) {}

  /** Notes the cards among items a mapper emitted, so their threads' events find them. */
  track(items: readonly ChatItem[], owner: SubagentMapper = this.main): void {
    for (const item of items) {
      if (item.kind !== 'subagent' || !item.agentId) continue
      // A nested card belongs to the sub-agent mapper that made it, which tracked it already.
      if (owner === this.main && item.parentToolUseId) continue
      this.owners.set(item.agentId, owner)
      if (this.owners.size > 500) this.owners.delete(this.owners.keys().next().value!)
    }
  }
  card(agentId: string): SubagentItem | undefined { return this.owners.get(agentId)?.subagent(agentId) }
  activeTurn(agentId: string): string | undefined { return this.active.get(agentId) }

  /** A notification for a thread other than the chat's own. */
  notification(message: RpcNotification): ChatItem[] {
    const params = record(message.params)
    const threadId = string(params.threadId)
    if (!threadId) return []
    const turn = record(params.turn)
    if (message.method === 'turn/started' && string(turn.id)) this.active.set(threadId, turn.id as string)
    if (message.method === 'turn/completed' && (!string(turn.id) || this.active.get(threadId) === turn.id)) this.active.delete(threadId)
    if (this.active.size > 500) this.active.delete(this.active.keys().next().value!)
    const owner = this.owners.get(threadId)
    const card = owner?.subagent(threadId)
    if (!owner || !card) return []
    let mapper = this.mappers.get(threadId)
    if (!mapper) {
      this.mappers.set(threadId, mapper = this.create(card.id))
      this.evictFinished()
    }
    const items = mapper.notification(message)
    this.track(items, mapper)
    const change = this.cardChange(message, items, mapper)
    return [...items, ...(change ? owner.patch(card.id, change) : [])]
  }

  private cardChange(message: RpcNotification, items: readonly ChatItem[], mapper: SubagentMapper): Partial<SubagentItem> | undefined {
    const params = record(message.params)
    if (message.method === 'turn/started') return { state: 'running', summary: undefined, output: undefined }
    if (message.method === 'turn/completed') {
      const turn = record(params.turn)
      const state: ChatSubagentState = turn.status === 'completed' ? 'completed' : turn.status === 'failed' ? 'failed' : 'stopped'
      const reply = mapper.list().reverse().find((item): item is Extract<ChatItem, { kind: 'assistant_message' }> => item.kind === 'assistant_message' && item.turnId === turn.id && Boolean(item.text))?.text
      const error = string(record(turn.error).message)
      const report = reply ?? error
      return { state, ...(report ? { summary: report.slice(0, MAX_SUMMARY), output: report } : {}) }
    }
    if (message.method === 'thread/tokenUsage/updated') {
      const total = record(record(params.tokenUsage).total).totalTokens
      return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? { totalTokens: total } : undefined
    }
    const last = items.map(toolName).filter(Boolean).at(-1)
    return last ? { lastToolName: last } : undefined
  }

  /** A mapper holding a running shell stays: the shell's output and end still go to its card. */
  private evictFinished(): void {
    for (const [threadId, mapper] of this.mappers) {
      if (this.mappers.size <= MAX_MAPPERS) return
      if (!this.active.has(threadId) && !mapper.list().some((item) => item.kind === 'subagent' && item.shell && item.state === 'running')) this.mappers.delete(threadId)
    }
  }
  /** Ends a sub-agent's shell card in the mapper holding it (see CodexItemMapper.endShell). */
  endShell(cardId: string): ChatItem[] {
    for (const mapper of this.mappers.values()) {
      const items = mapper.endShell(cardId)
      if (items.length) return items
    }
    return []
  }

  /** Every sub-agent's items, oldest first. */
  list(): ChatItem[] { return [...this.mappers.values()].flatMap((mapper) => mapper.list()).sort((a, b) => a.createdAt - b.createdAt) }
  /** Ends every sub-agent's running items, when the chat closes. */
  settle(state: Exclude<ChatItemStatus, 'running'>): ChatItem[] {
    return [...this.mappers.values()].flatMap((mapper) => mapper.settle(undefined, state, true))
  }
  clear(): void {
    this.owners.clear()
    this.mappers.clear()
    this.active.clear()
  }
}

/**
 * Reads a sub-agent's own turns from its thread, up to `limit` items, and returns them oldest
 * first. Pages go newest first, as the main chat's resume reads them, so a long sub-agent keeps
 * its latest turns and final answer rather than the start of its history.
 */
export async function readSubagentTranscript(
  request: (method: 'thread/turns/list', params: { threadId: string; cursor?: string; limit: number; sortDirection: 'desc'; itemsView: 'full' }) => Promise<unknown>,
  threadId: string,
  replay: (turns: CodexTurn[]) => ChatItem[],
  limit: number,
): Promise<ChatSubagentTranscript> {
  const turns: CodexTurn[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  let items = 0
  do {
    const page = record(await request('thread/turns/list', { threadId, ...(cursor ? { cursor } : {}), limit: 50, sortDirection: 'desc', itemsView: 'full' }))
    for (const turn of parseThread({ id: threadId, turns: page.data }).turns) {
      turns.push(turn)
      items += turn.items.length
      if (items >= limit) break
    }
    cursor = string(page.nextCursor)
    if (cursor && seen.has(cursor)) throw new Error('Codex repeated a turn cursor')
    if (cursor) seen.add(cursor)
  } while (cursor && items < limit)
  // Replay returns every update in turn (a background shell's running card, then its end), so
  // merge them by id as live updates are, keeping each item's latest version.
  const replayed = mergeChatItems([], replay(turns.reverse()), Number.POSITIVE_INFINITY)
  return replayed.length ? { items: replayed.slice(-limit) } : { items: [], error: "Codex hasn't saved any of this sub-agent's turns yet" }
}

/**
 * How a replayed sub-agent ended, from its thread's last turn. Main's history doesn't record a
 * sub-agent stopped from Commando, so a replayed card would otherwise read as done.
 */
export async function lastTurnChange(
  request: (method: 'thread/turns/list', params: { threadId: string; limit: number; sortDirection: 'desc'; itemsView: 'full' }) => Promise<unknown>,
  threadId: string,
): Promise<Partial<SubagentItem> | undefined> {
  const [turn] = parseThread({ id: threadId, turns: record(await request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' })).data }).turns
  if (!turn || turn.status === 'inProgress') return undefined
  const state: ChatSubagentState = turn.status === 'completed' ? 'completed' : turn.status === 'failed' ? 'failed' : 'stopped'
  const reply = turn.items.map(record).reverse().find((item) => item.type === 'agentMessage' && string(item.text))
  const report = string(reply?.text) ?? turn.error?.message
  return { state, ...(report ? { summary: report.slice(0, MAX_SUMMARY), output: report.slice(0, MAX_TEXT) } : {}) }
}

/**
 * Main's items with the sub-agents' woven in by creation time, main's own order kept. Snapshots
 * keep the newest items that fit, so sub-agent items appended after all of main's would crowd out
 * main's latest turns and the cards themselves.
 */
export function interleaveSubagentItems(main: readonly ChatItem[], subagents: readonly ChatItem[]): ChatItem[] {
  if (!subagents.length) return [...main]
  const merged: ChatItem[] = []
  let next = 0
  for (const item of main) {
    while (next < subagents.length && subagents[next]!.createdAt < item.createdAt) merged.push(subagents[next++]!)
    merged.push(item)
  }
  return [...merged, ...subagents.slice(next)]
}
