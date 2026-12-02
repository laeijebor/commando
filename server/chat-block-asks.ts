import type { ChatItem } from '../shared/agent-chat.js'
import { COMMANDO_UI_FENCE, parseCommandoUi, settledAnswer, type CommandoUiBlock } from '../shared/commando-ui.js'
import type { SessionAsk } from '../shared/protocol.js'
import { blockAskId, blockAskKey, MAX_ASKS } from '../shared/session-asks.js'
import { closedFences } from './markdown-fences.js'

type Interactive = Extract<CommandoUiBlock, { component: 'choice' | 'approve' }>

const FENCE_CACHE_LIMIT = 100
/** Closed commando-ui fences by reply text, so a reply is parsed once rather than on every items message. */
const fenceCache = new Map<string, string[]>()

function uiFences(text: string): string[] {
  if (!text.includes(COMMANDO_UI_FENCE)) return []
  const hit = fenceCache.get(text)
  if (hit) return hit
  const fences = closedFences(text, COMMANDO_UI_FENCE)
  if (fenceCache.size >= FENCE_CACHE_LIMIT) fenceCache.delete(fenceCache.keys().next().value as string)
  fenceCache.set(text, fences)
  return fences
}

function toAsk(block: Interactive, item: ChatItem): SessionAsk | null {
  const options = block.component === 'choice' ? block.options : [block.approveLabel, block.rejectLabel]
  // An approve whose two labels read the same can't be told apart in a list of options.
  if (new Set(options).size !== options.length) return null
  return {
    key: blockAskKey(block),
    question: block.prompt,
    options: [...options],
    ...(block.component === 'choice' && block.multiple ? { multiple: true } : {}),
    askedAt: item.createdAt,
    block: { itemId: item.id, component: block.component },
  }
}

/** The block an ask was derived from, as far as answering it goes. */
function askBlock(ask: SessionAsk): Interactive | null {
  if (ask.block?.component === 'choice') return { component: 'choice', prompt: ask.question, options: ask.options, multiple: Boolean(ask.multiple) }
  if (ask.block?.component === 'approve' && ask.options.length === 2) return { component: 'approve', prompt: ask.question, approveLabel: ask.options[0]!, rejectLabel: ask.options[1]! }
  return null
}

/** True when `text` holds this block ask's answer in the block's own format, so the transcript or queue will settle it. */
export function blockAskSettledBy(ask: SessionAsk, text: string): boolean {
  const block = askBlock(ask)
  return block !== null && settledAnswer(block, [text]) !== undefined
}

/**
 * The open asks the main conversation's latest replies carry as `choice` and `approve`
 * commando-ui blocks. "Latest" is the run of finished assistant replies since the user's last
 * message before them: once the agent replies after a newer user message, the earlier blocks
 * stop waiting on the user (they stay answerable in place). A block is answered when a user
 * message after it, or a queued one, holds its answer (see `settledAnswer`), or when a send
 * named its key (`answered`, by `blockAskId`). Keys repeat only for a repeated block; the later
 * one wins. At most `MAX_ASKS`, the newest.
 */
export function chatBlockAsks(items: readonly ChatItem[], queued: readonly string[] = [], answered: ReadonlySet<string> = new Set()): SessionAsk[] {
  const main = items.filter((item) => !item.parentToolUseId && (item.kind === 'user_message' || item.kind === 'assistant_message'))
  let last = main.length - 1
  while (last >= 0 && main[last]!.kind !== 'assistant_message') last -= 1
  if (last < 0) return []
  let first = last
  while (first > 0 && main[first - 1]!.kind === 'assistant_message') first -= 1
  const texts = [...main.slice(last + 1).map((item) => (item as { text: string }).text.trim()), ...queued.map((text) => text.trim())]
  const asks = new Map<string, SessionAsk>()
  for (const item of main.slice(first, last + 1)) {
    if (item.kind !== 'assistant_message' || item.status === 'running') continue
    for (const source of uiFences(item.text)) {
      const parsed = parseCommandoUi(source)
      if (!parsed.ok) continue
      for (const block of parsed.blocks) {
        if (block.component !== 'choice' && block.component !== 'approve') continue
        const ask = toAsk(block, item)
        if (!ask) continue
        asks.delete(ask.key)
        if (answered.has(blockAskId(item.id, ask.key)) || settledAnswer(block, texts) !== undefined) continue
        asks.set(ask.key, ask)
      }
    }
  }
  return [...asks.values()].slice(-MAX_ASKS)
}
