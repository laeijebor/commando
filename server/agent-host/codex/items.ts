import { createHash } from 'node:crypto'
import { notedVideos, stripAttachmentNotes, type ChatImageRef, type ChatItem, type ChatItemStatus, type ChatRequestAnswer, type ChatSubagentState, type ChatTodo } from '../../../shared/agent-chat.js'
import { codexAutoReviewNotice } from './modes.js'
import { list, record, requestKey, rpcId, string, type CodexTurn, type RpcNotification, type RpcRequest } from './protocol.js'
import { outlivedTurn, shellCard, shellCommand, shellEnded, shellOutput, shellOutputId, shellProcess } from './shells.js'
import { codexCollabItems, parseCodexRelay, parseCodexStopNote, settledState, subagentStatus, type SubagentItem } from './subagents.js'
import { codexRequestFields } from './requests.js'

const MAX_TEXT = 200_000
const COMPACTED = 'Conversation compacted'
const text = (value: unknown) => (string(value) ?? '').slice(0, MAX_TEXT)
function detail(value: unknown): string {
  try { return (JSON.stringify(value, null, 2) ?? '').slice(0, MAX_TEXT) } catch { return '' }
}
function status(value: unknown, complete: true): Exclude<ChatItemStatus, 'running'>
function status(value: unknown, complete: boolean): ChatItemStatus
function status(value: unknown, complete: boolean): ChatItemStatus {
  return value === 'failed' ? 'failed' : value === 'declined' || value === 'interrupted' ? 'interrupted' : complete ? 'completed' : 'running'
}
function todos(value: unknown): ChatTodo[] {
  return list(value).flatMap((value) => {
    const entry = record(value)
    const content = string(entry.step) ?? string(entry.content)
    return content ? [{ content, status: entry.status === 'completed' ? 'completed' : entry.status === 'inProgress' || entry.status === 'in_progress' ? 'in_progress' : 'pending' }] : []
  })
}
/** Upserts live and replayed items under the same turn/item ids. */
export class CodexItemMapper {
  private readonly items = new Map<string, ChatItem>()
  private readonly summaries = new Map<string, Map<number, string>>()
  private readonly expectedUsers: { text: string; images: ChatImageRef[]; steered: boolean }[] = []
  /** Running unified-exec commands by item id: one still running when its turn ends goes to the background. */
  private readonly shellStarts = new Map<string, { processId: string; description: string }>()
  /** Shells ended here because Codex no longer had their process: Codex's own end, should it come, still wins. */
  private readonly endedHere = new Set<string>()
  private counter = 0
  private static instances = 0
  /** Sub-agents' notices share the chat with main's, so each sub-agent mapper numbers its own. */
  private readonly noticePrefix: string
  private turnId = 'codex-start'
  /** `parentToolUseId` maps a sub-agent's thread: its items nest under its card. */
  constructor(private readonly now: () => number = Date.now, private readonly imageForPath?: (path: string) => ChatImageRef | undefined, private readonly parentToolUseId?: string) {
    this.noticePrefix = parentToolUseId ? `codex-notice-${parentToolUseId}-${++CodexItemMapper.instances}-` : 'codex-notice-'
  }
  list(): ChatItem[] { return [...this.items.values()] }
  /** The card for a sub-agent's thread. */
  subagent(agentId: string): SubagentItem | undefined {
    for (const item of this.items.values()) if (item.kind === 'subagent' && item.agentId === agentId) return item
    return undefined
  }
  /** Updates a sub-agent card from its thread's events. */
  patch(id: string, change: Partial<SubagentItem>): ChatItem[] {
    const existing = this.items.get(id)
    if (existing?.kind !== 'subagent') return []
    const state = change.state ?? existing.state
    return [this.put({ ...existing, ...change, status: subagentStatus(state), updatedAt: this.now() })]
  }
  /**
   * Ends a background shell as Codex's completed item says, or, with no item, as stopped: Codex no
   * longer has its process, so it may never complete the item.
   */
  endShell(id: string, item?: Record<string, unknown>): ChatItem[] {
    const card = this.items.get(id)
    if (card?.kind !== 'subagent' || !card.shell || (card.state !== 'running' && !(item && this.endedHere.has(id)))) return []
    if (item) this.endedHere.delete(id)
    else {
      this.endedHere.add(id)
      if (this.endedHere.size > 500) this.endedHere.delete(this.endedHere.values().next().value!)
    }
    return shellEnded(card, this.shellOutputItem(id), item ?? { exitCode: -1 }, this.now()).map((entry) => this.put(entry))
  }
  /** /clear: the new thread starts from an empty timeline. */
  clear(): void {
    this.items.clear()
    this.summaries.clear()
    this.shellStarts.clear()
    this.endedHere.clear()
    this.expectedUsers.length = 0
    this.turnId = 'codex-start'
  }
  expectUser(text: string, images: ChatImageRef[], steered: boolean): void {
    this.expectedUsers.push({ text, images, steered })
    if (this.expectedUsers.length > 100) this.expectedUsers.shift()
  }
  forgetUser(text: string): void {
    const index = this.expectedUsers.findIndex((entry) => entry.text === text)
    if (index >= 0) this.expectedUsers.splice(index, 1)
  }
  private base(id: string, turnId: string, status: ChatItemStatus) {
    const previous = this.items.get(id)
    return { id, turnId, ...(this.parentToolUseId ? { parentToolUseId: this.parentToolUseId } : {}), status, createdAt: previous?.createdAt ?? this.now(), updatedAt: this.now() }
  }
  private put(item: ChatItem): ChatItem {
    this.items.set(item.id, item)
    if (this.items.size > 5000) {
      const oldest = this.items.keys().next().value
      if (oldest !== undefined) { this.items.delete(oldest); this.summaries.delete(oldest) }
    }
    return item
  }
  notice(level: 'info' | 'error', message: string, turnId = this.turnId): ChatItem[] {
    return [this.put({ ...this.base(`${this.noticePrefix}${++this.counter}`, turnId, 'completed'), kind: 'notice', level, text: message.slice(0, MAX_TEXT) })]
  }
  /** `fallbackTurn`: the turn to file it under when Codex names none (never the main turn for a sub-agent's request). */
  request(request: RpcRequest, fallbackTurn = this.turnId): ChatItem[] {
    const card = codexRequestFields(request)
    if (!card) return []
    const { detail: asked, ...fields } = card
    const params = record(request.params)
    const turnId = string(params.turnId) ?? fallbackTurn
    const key = requestKey(request.id)
    // A file-change approval names the files its patch, already shown above, touches.
    const files = fields.toolName === 'apply_patch' && string(params.itemId)
      ? this.list().flatMap((item) => item.kind === 'file_change' && item.turnId === turnId && item.toolUseId === params.itemId ? [item.path] : [])
      : []
    const shown = [...files, asked].filter(Boolean).join('\n')
    return [this.put({ ...this.base(`request-${key}`, turnId, 'running'), kind: 'request', requestId: key, ...fields, ...(shown ? { detail: shown } : {}) } as ChatItem)]
  }
  resolveRequest(key: string, answer: ChatRequestAnswer): ChatItem[] {
    const existing = this.items.get(`request-${key}`)
    if (!existing || existing.kind !== 'request' || existing.answer) return []
    return [this.put({ ...existing, answer, status: answer.kind === 'cancelled' ? 'interrupted' : 'completed', updatedAt: this.now() })]
  }
  /**
   * Ends a turn's running items. Sub-agents outlive the turn that spawned them (their own
   * thread says how they end), so their cards settle only when asked: in replay and on close.
   */
  settle(turnId: string | undefined, state: Exclude<ChatItemStatus, 'running'>, includeSubagents = turnId === undefined): ChatItem[] {
    return [...this.items.values()].flatMap((item) => {
      if (item.status !== 'running' || (turnId && item.turnId !== turnId)) return []
      if (item.kind === 'subagent') return includeSubagents ? [this.put({ ...item, status: state, state: settledState(state), updatedAt: this.now() })] : []
      // A background shell's output runs on with it.
      if (!includeSubagents && this.shellParent(item)) return []
      // A unified-exec command still running at its turn's end keeps going in the background.
      const shell = turnId && !includeSubagents && item.kind === 'command' ? this.shellStarts.get(item.id) : undefined
      if (shell) return this.toShell(item.id, shell.processId, shell.description, 'running')
      return [this.put({
        ...item, status: state, updatedAt: this.now(),
        ...(item.kind === 'request' && !item.answer
          ? { answer: { kind: 'cancelled' as const, reason: 'The turn ended before this was answered.' } }
          : {}),
      })]
    })
  }
  /**
   * `shells: false` leaves commands that outlived their turn inline, with their full output: a
   * saved sub-agent transcript is shown on its own, where a shell card can't be opened.
   */
  replay(turn: CodexTurn, { shells = true }: { shells?: boolean } = {}): ChatItem[] {
    this.turnId = turn.id
    return [
      ...turn.items.flatMap((item) => this.item(turn.id, item, true)),
      // Commands that outlived their turn were background shells; Codex's history says how they ended.
      ...(shells ? turn.items.map(record) : []).flatMap((item) => {
        const id = `codex:${turn.id}:${string(item.id)}`
        return outlivedTurn(item, turn.completedAt) && string(item.id)
          ? [...this.toShell(id, shellProcess(item)!, shellCommand(item), 'running'), ...this.endShell(id, item)]
          : []
      }),
      ...this.settle(turn.id, status(turn.status, true), true),
      ...(turn.error ? this.notice('error', turn.error.message, turn.id) : []),
    ]
  }
  notification({ method, params: raw }: RpcNotification): ChatItem[] {
    const params = record(raw)
    const turnId = string(params.turnId) ?? this.turnId
    if (method === 'turn/started') { this.turnId = string(record(params.turn).id) ?? turnId; return [] }
    if (method === 'turn/completed') {
      const turn = record(params.turn)
      const id = string(turn.id) ?? turnId
      // Completed notifications often omit items. Individual item events are authoritative, and an
      // a command the snapshot still shows in progress (a background shell) has not completed.
      return [...list(turn.items).flatMap((item) => this.item(id, item, !(record(item).type === 'commandExecution' && record(item).status === 'inProgress'))), ...this.settle(id, status(turn.status, true)),
        ...(string(record(turn.error).message) ? this.notice('error', text(record(turn.error).message), id) : [])]
    }
    if (method === 'item/started' || method === 'item/completed') return this.item(turnId, params.item, method === 'item/completed')
    if (method === 'turn/plan/updated') return [this.put({ ...this.base(`codex:${turnId}:todos`, turnId, 'completed'), kind: 'todo_list', todos: todos(params.plan) })]
    if (method === 'serverRequest/resolved' && rpcId(params.requestId)) return this.resolveRequest(requestKey(params.requestId), { kind: 'cancelled', reason: 'Resolved by Codex' })
    // Older servers announce a compaction only this way; the item, when it comes, takes over this notice.
    if (method === 'thread/compacted') return this.list().some((item) => item.turnId === turnId && item.kind === 'notice' && item.id.startsWith(`codex:${turnId}:`))
      ? []
      : [this.put({ ...this.base(`codex:${turnId}:compacted`, turnId, 'completed'), kind: 'notice', level: 'info', text: COMPACTED })]
    const review = codexAutoReviewNotice(method, params)
    if (review) return [this.put({ ...this.base(review.id, turnId, review.running ? 'running' : 'completed'), kind: 'notice', level: review.level, text: review.text })]
    if (method === 'error' || method === 'warning') return this.notice(method === 'error' ? 'error' : 'info', text(params.message ?? record(params.error).message) || `Codex ${method}`, turnId)
    const itemId = string(params.itemId)
    if (!itemId) return []
    const id = `codex:${turnId}:${itemId}`
    const previous = this.items.get(id)
    if (method === 'item/fileChange/patchUpdated') return this.item(turnId, { type: 'fileChange', id: itemId, changes: params.changes }, false)
    if (method === 'item/agentMessage/delta' || method === 'item/plan/delta' || method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      if (previous && previous.status !== 'running') return []
      const kind = method === 'item/plan/delta' ? 'plan' : method.includes('/reasoning/') ? 'reasoning' : 'assistant_message'
      let next = `${previous && 'text' in previous ? previous.text : ''}${text(params.delta)}`
      if (method === 'item/reasoning/summaryTextDelta') {
        const summary = this.summaries.get(id) ?? new Map<number, string>()
        const index = typeof params.summaryIndex === 'number' ? params.summaryIndex : 0
        summary.set(index, `${summary.get(index) ?? ''}${text(params.delta)}`.slice(0, MAX_TEXT))
        this.summaries.set(id, summary)
        next = [...summary.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join('\n\n')
      } else if (method === 'item/reasoning/textDelta' && this.summaries.has(id)) return []
      return [this.put({ ...this.base(id, turnId, 'running'), kind, text: next.slice(0, MAX_TEXT), ...(kind === 'plan' ? { toolUseId: itemId } : {}) } as ChatItem)]
    }
    if (method === 'item/commandExecution/outputDelta') {
      if (previous?.kind === 'subagent' && previous.shell) return shellOutput(previous, this.shellOutputItem(id), text(params.delta), this.now()).map((item) => this.put(item))
      if (previous?.kind !== 'command' || previous.status !== 'running') return []
      return [this.put({ ...previous, output: `${previous.output ?? ''}${text(params.delta)}`.slice(-MAX_TEXT), updatedAt: this.now() })]
    }
    return []
  }
  private rememberShell(id: string, processId: string, description: string): void {
    this.shellStarts.set(id, { processId, description })
    if (this.shellStarts.size > 500) this.shellStarts.delete(this.shellStarts.keys().next().value!)
  }
  /** The background shell card a command item is the output of. */
  private shellParent(item: ChatItem): SubagentItem | undefined {
    const parent = item.parentToolUseId ? this.items.get(item.parentToolUseId) : undefined
    return parent?.kind === 'subagent' && parent.shell ? parent : undefined
  }
  private shellOutputItem(cardId: string): Extract<ChatItem, { kind: 'command' }> | undefined {
    const output = this.items.get(shellOutputId(cardId))
    return output?.kind === 'command' ? output : undefined
  }
  /** Turns a command row into a background shell card in its place, with its output nested under it. */
  private toShell(id: string, processId: string, description: string, state: ChatSubagentState): ChatItem[] {
    const command = this.items.get(id)
    if (command?.kind !== 'command') return []
    this.shellStarts.delete(id)
    return shellCard(command, processId, description, state, (entry, status) => this.base(entry, command.turnId, status)).map((item) => this.put(item))
  }
  private item(turnId: string, raw: unknown, complete: boolean): ChatItem[] {
    const item = record(raw)
    const itemId = string(item.id)
    const type = string(item.type)
    if (!itemId || !type) return []
    const id = `codex:${turnId}:${itemId}`
    const previous = this.items.get(id)
    // Out-of-order starts must not re-open completed items.
    if (!complete && previous && previous.status !== 'running') return []
    const state = status(item.status, complete)
    const base = this.base(id, turnId, state)
    switch (type) {
      case 'userMessage': {
        const content = list(item.content)
        const sent = content.map((input) => text(record(input).text)).filter(Boolean).join('\n')
        // Attached videos arrive as notes after the typed text.
        const stripped = stripAttachmentNotes(sent)
        // Stopping a sub-agent tells main Codex with a steered note; it reads as what happened.
        const stopped = parseCodexStopNote(stripped)
        if (stopped !== null) return [this.put({ ...base, kind: 'notice', level: 'info', text: `Stopped sub-agent ${stopped}`, status: 'completed' })]
        const relayed = parseCodexRelay(stripped)
        const message = relayed?.text ?? stripped
        const expectedIndex = this.expectedUsers.findIndex((entry) => entry.text === message)
        const expected = expectedIndex >= 0 ? this.expectedUsers.splice(expectedIndex, 1)[0] : undefined
        const images = expected?.images ?? [...content.flatMap((input) => {
          const path = string(record(input).path)
          const image = path ? this.imageForPath?.(path) : undefined
          return image ? [image] : []
        }), ...notedVideos(sent)]
        return [this.put({
          ...base, ...(previous?.kind === 'user_message' ? previous : {}),
          kind: 'user_message', text: message, status: 'completed',
          ...(images.length ? { images } : {}), ...(expected?.steered ? { steered: true } : {}),
          ...(relayed ? { relayTo: relayed.relayTo } : {}),
        })]
      }
      case 'agentMessage': case 'plan': case 'reasoning': {
        const kind = type === 'agentMessage' ? 'assistant_message' : type === 'plan' ? 'plan' : 'reasoning'
        const parts = list(item.summary).length ? list(item.summary) : list(item.content)
        const value = type === 'reasoning' ? parts.map(text).join('\n\n') : text(item.text)
        return [this.put({ ...base, kind, text: value || (previous && 'text' in previous ? previous.text : ''), ...(kind === 'plan' ? { toolUseId: itemId } : {}) } as ChatItem)]
      }
      case 'commandExecution': {
        if (previous?.kind === 'subagent' && previous.shell) return complete ? this.endShell(id, item) : []
        const processId = shellProcess(item)
        if (processId && !complete) this.rememberShell(id, processId, shellCommand(item))
        else this.shellStarts.delete(id)
        const cwd = string(item.cwd)?.trim().slice(0, 4096) || (previous?.kind === 'command' ? previous.cwd : undefined)
        return [this.put({ ...base, kind: 'command', toolUseId: itemId, command: text(item.command).slice(0, 16384) || (previous?.kind === 'command' ? previous.command : ''),
          ...(cwd ? { cwd } : {}),
          output: string(item.aggregatedOutput)?.slice(-MAX_TEXT) ?? (previous?.kind === 'command' ? previous.output : undefined), ...(state === 'failed' ? { isError: true } : {}) })]
      }
      case 'fileChange': return list(item.changes).flatMap((value) => {
        const change = record(value)
        const path = string(change.path)
        if (!path) return []
        const fileId = `${id}:file:${createHash('sha256').update(path).digest('hex').slice(0, 16)}`
        const existing = this.items.get(fileId)
        if (!complete && existing && existing.status !== 'running') return []
        const patch = text(change.diff)
        const lines = patch.split('\n')
        return [this.put({ ...this.base(fileId, turnId, state), kind: 'file_change', toolUseId: itemId, toolName: 'apply_patch', path, patch,
          additions: lines.filter((line) => line.startsWith('+') && !line.startsWith('+++')).length,
          deletions: lines.filter((line) => line.startsWith('-') && !line.startsWith('---')).length, ...(state === 'failed' ? { isError: true } : {}) })]
      })
      // Shown as Claude shows its compact boundary.
      case 'contextCompaction': {
        const notice = this.items.has(`codex:${turnId}:compacted`) ? `codex:${turnId}:compacted` : id
        return [this.put({ ...this.base(notice, turnId, state), kind: 'notice', level: 'info', text: complete ? COMPACTED : 'Compacting the conversation…' })]
      }
      case 'todo': case 'todoList': return [this.put({ ...base, kind: 'todo_list', todos: todos(item.todos ?? item.plan) })]
      case 'subAgentActivity': case 'collabAgentToolCall': return codexCollabItems(item, {
        id, itemId, state,
        base: (id, status) => this.base(id, turnId, status),
        get: (id) => this.items.get(id),
        card: (threadId) => this.subagent(threadId),
      }).map((entry) => this.put(entry))
      // Its output is the tool's raw reply; request_user_input's holds the user's answers, secret ones included.
      case 'functionCallOutput': return [this.put({ ...base, kind: 'tool', toolUseId: itemId, toolName: string(item.name) ?? type, title: string(item.name) ?? type,
        ...(item.name === 'request_user_input' || item.output == null ? {} : { output: detail(item.output) }) })]
      default: return [this.put({ ...base, kind: 'tool', toolUseId: itemId, toolName: string(item.tool) ?? type,
        title: type === 'mcpToolCall' ? `${text(item.server)} · ${text(item.tool)}` : type === 'webSearch' ? `Search: ${text(item.query)}` : string(item.tool) ?? type,
        detail: detail(item.arguments ?? item.action ?? item), output: item.result == null ? undefined : detail(item.result),
        ...(state === 'failed' || item.error ? { isError: true } : {}) })]
    }
  }
}
