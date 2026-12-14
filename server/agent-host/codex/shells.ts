import { isAgentId, type ChatItem, type ChatItemStatus, type ChatSubagentState } from '../../../shared/agent-chat.js'
import { list, record, string } from './protocol.js'
import { subagentStatus, type SubagentItem } from './subagents.js'

/**
 * Codex's background terminals as Claude's background subagent cards. A unified-exec command
 * (`source: unifiedExecStartup`) that is still running when its turn ends keeps going in the
 * background: Codex goes on streaming its output and completes the item only when the process
 * exits or is terminated. Its command row then turns into a card in the same place (same id),
 * with the process id as agent id, and its output moves to a command item nested under the card.
 */

type CommandItem = Extract<ChatItem, { kind: 'command' }>
type ItemBase = Pick<ChatItem, 'id' | 'turnId' | 'parentToolUseId' | 'status' | 'createdAt' | 'updatedAt'>
const MAX_TEXT = 200_000
const MAX_DESCRIPTION = 500
const MAX_SUMMARY = 200

/** The unified-exec process a command item runs in, when Codex can leave it in the background. */
export function shellProcess(item: Record<string, unknown>): string | undefined {
  const processId = string(item.processId)
  return item.source === 'unifiedExecStartup' && processId && isAgentId(processId) ? processId : undefined
}

/** The command as the model wrote it: Codex's parsed action, else without its `zsh -lc '…'` wrapper. */
export function shellCommand(item: Record<string, unknown>): string {
  const actions = list(item.commandActions).map((value) => string(record(value).command))
  if (actions.length === 1 && actions[0]?.trim()) return actions[0].trim()
  const command = string(item.command) ?? ''
  return /^\/bin\/(?:ba|z)?sh -lc '((?:[^']|'\\'')*)'$/s.exec(command.trim())?.[1]?.replace(/'\\''/g, "'") ?? command
}

/** Whether a replayed item outlived its turn: Codex completed it after the turn ended (in seconds). */
export function outlivedTurn(item: Record<string, unknown>, turnCompletedAt: number | undefined): boolean {
  if (!shellProcess(item) || turnCompletedAt === undefined) return false
  if (item.status === 'inProgress') return true
  return typeof item.completedAtMs === 'number' && item.completedAtMs >= (turnCompletedAt + 1) * 1000
}

/**
 * How an ended background process reads: killed (terminated, or Codex exited) is stopped, and so
 * is one Codex's history left running, since its processes end with the app-server.
 */
export function shellEndState(item: Record<string, unknown>): ChatSubagentState {
  if (item.status === 'inProgress' || item.status === 'declined' || item.status === 'interrupted' || item.exitCode === -1) return 'stopped'
  return item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0) ? 'failed' : 'completed'
}

const ESCAPES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g

/** The last line the process printed, as the card's one-line progress. */
export function lastOutputLine(output: string | undefined): string | undefined {
  const lines = (output ?? '').slice(-4000).replace(ESCAPES, '').split(/\r?\n|\r/)
  const line = lines.map((entry) => entry.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).filter(Boolean).at(-1)
  return line ? (line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line) : undefined
}

export const shellOutputId = (cardId: string) => `${cardId}:output`

/**
 * The card and its nested output for a command row that went to the background. `state` is
 * running for a live process, or how a replayed one ended.
 */
export function shellCard(command: CommandItem, processId: string, description: string, state: ChatSubagentState, base: (id: string, status: ChatItemStatus) => ItemBase): [SubagentItem, CommandItem] {
  const status = subagentStatus(state)
  const summary = lastOutputLine(command.output)
  const card: SubagentItem = {
    ...base(command.id, status), turnId: command.turnId, createdAt: command.createdAt,
    kind: 'subagent', toolUseId: command.toolUseId, description: (description || command.command).slice(0, MAX_DESCRIPTION),
    subagentType: 'shell', agentId: processId, background: true, shell: true, state,
    ...(summary ? { summary } : {}),
  }
  const output: CommandItem = {
    ...base(shellOutputId(command.id), status), turnId: command.turnId, createdAt: command.createdAt, parentToolUseId: command.id,
    kind: 'command', toolUseId: command.toolUseId, command: command.command,
    ...(command.cwd ? { cwd: command.cwd } : {}), ...(command.output ? { output: command.output } : {}),
    ...(state === 'failed' ? { isError: true } : {}),
  }
  return [card, output]
}

/** New output from a background process: appended to its nested command, its last line on the card. */
export function shellOutput(card: SubagentItem, output: CommandItem | undefined, delta: string, now: number): ChatItem[] {
  if (card.state !== 'running' || output?.kind !== 'command') return []
  const text = `${output.output ?? ''}${delta}`.slice(-MAX_TEXT)
  const summary = lastOutputLine(text)
  return [
    { ...output, output: text, updatedAt: now },
    ...(summary && summary !== card.summary ? [{ ...card, summary, updatedAt: now }] : []),
  ]
}

/** The process ended: Codex completed the item with its full output and exit code. */
export function shellEnded(card: SubagentItem, output: CommandItem | undefined, item: Record<string, unknown>, now: number): ChatItem[] {
  const state = shellEndState(item)
  const status = subagentStatus(state)
  const text = string(item.aggregatedOutput)?.slice(-MAX_TEXT) ?? output?.output
  const summary = lastOutputLine(text) ?? card.summary
  const durationMs = typeof item.durationMs === 'number' && item.durationMs >= 0 ? Math.round(item.durationMs) : undefined
  return [
    { ...card, state, status, ...(summary ? { summary } : {}), ...(durationMs !== undefined ? { durationMs } : {}), updatedAt: now },
    ...(output ? [{ ...output, status, ...(text ? { output: text } : {}), ...(state === 'failed' ? { isError: true } : {}), updatedAt: now }] : []),
  ]
}

/** Every running shell card, with the thread its process runs in. */
export function runningShells(items: readonly ChatItem[], mainThread: string | undefined): { card: SubagentItem; threadId: string }[] {
  return items.flatMap((item) => item.kind === 'subagent' && item.shell && item.state === 'running' && item.agentId
    ? [findShell(items, item.agentId, item.toolUseId, mainThread)].filter((shell) => shell !== undefined)
    : [])
}

/** The shell card a Stop names, and the thread its process runs in: a sub-agent's shell runs in the sub-agent's thread. */
export function findShell(items: readonly ChatItem[], processId: string, toolUseId: string, mainThread: string | undefined): { card: SubagentItem; threadId: string } | undefined {
  const card = items.find((item): item is SubagentItem => item.kind === 'subagent' && item.shell === true && item.agentId === processId && item.toolUseId === toolUseId)
  if (!card) return undefined
  const parent = card.parentToolUseId ? items.find((item) => item.id === card.parentToolUseId) : undefined
  const threadId = card.parentToolUseId ? parent?.kind === 'subagent' ? parent.agentId : undefined : mainThread
  return threadId ? { card, threadId } : undefined
}
