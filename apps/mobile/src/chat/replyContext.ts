import { createContext } from 'react'

import type { ChatItem, ChatReplyDiagram, ChatReplyEmbed, ChatReplyImage, ChatReplyResource } from '@commando/agent-chat'

/**
 * The reply a piece of Markdown belongs to: what the daemon attached to it
 * (stored images, resolved paths, rendered diagrams, embeds), where its images
 * load from, and whether it still streams. Text outside a reply (a thought, a
 * plan, an aside report) has none of it, so its chips and blocks stay plain.
 */
export type ReplyContextValue = {
  images?: readonly ChatReplyImage[] | undefined
  resources?: readonly ChatReplyResource[] | undefined
  diagrams?: readonly ChatReplyDiagram[] | undefined
  embeds?: readonly ChatReplyEmbed[] | undefined
  baseUrl?: string | undefined
  /** The chat's folder, so paths inside it read short. */
  cwd?: string | undefined
  running?: boolean | undefined
  /** The assistant item this text is; only its commando-ui blocks take answers. */
  itemId?: string | undefined
  answerable?: boolean | undefined
  /** Shows a short line under the reply, such as "Path copied". */
  notify?: ((message: string) => void) | undefined
}

export const ReplyContext = createContext<ReplyContextValue>({})

export type ResourceTileAction = 'tile' | 'slides'
export type ResourceActionResult = { performed: 'open' | 'reveal' | 'editor' | 'tile' | 'slides'; webPaneId?: string }

/** What a pull request chip knows about a PR from the pane's linked-PR list. */
export type KnownPr = { title: string; state: 'open' | 'draft' | 'merged' | 'closed' }

/**
 * What the chat's rich blocks can ask of the app. Every part is optional: a
 * missing one hides its action rather than failing, so a timeline drawn
 * without them (a subagent view, a test) still reads.
 */
export type ReplyServices = {
  /** Opens a file or deck as a tile on the Mac, through the pane's resource route. */
  resourceAction?: ((path: string, action: ResourceTileAction) => Promise<ResourceActionResult>) | undefined
  /** Opens the app's own pull request screen. */
  openPr?: ((repo: string, number: number) => void) | undefined
  /** Sends a commando-ui answer as a chat message; returns the request id a refusal names. Absent while the chat can't send. */
  onAnswer?: ((text: string) => string | undefined) | undefined
  /** PRs linked to the pane, keyed `owner/repo#n` in lower case. */
  prs?: ReadonlyMap<string, KnownPr> | undefined
  /** Answers queued but not yet sent, and request ids the host refused. */
  queued?: readonly string[] | undefined
  refused?: readonly string[] | undefined
}

export const ReplyServicesContext = createContext<ReplyServices>({})

export const prKey = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`

/** Where the user's messages sit among the replies, by position in the timeline. */
export type AnswerPositions = { replyOrder: ReadonlyMap<string, number>; userMessages: readonly { text: string; order: number }[]; keys?: readonly string[] }

export const NO_POSITIONS: AnswerPositions = { replyOrder: new Map(), userMessages: [] }

export const AnswerPositionsContext = createContext<AnswerPositions>(NO_POSITIONS)

/**
 * Positions from the items, as the web's `stableAnswerPositions`: the previous
 * object is kept while the user and assistant messages are unchanged, so a
 * streaming flush doesn't re-render every block.
 */
export function stableAnswerPositions(previous: AnswerPositions, items: readonly ChatItem[]): AnswerPositions {
  const keys: string[] = []
  for (const item of items) {
    if (item.kind === 'assistant_message') keys.push(`a\0${item.id}`)
    else if (item.kind === 'user_message') keys.push(`u\0${item.text.trim()}`)
  }
  if (previous.keys && previous.keys.length === keys.length && previous.keys.every((key, i) => key === keys[i])) return previous
  const replyOrder = new Map<string, number>()
  const userMessages: { text: string; order: number }[] = []
  keys.forEach((key, order) => {
    if (key[0] === 'a') replyOrder.set(key.slice(2), order)
    else userMessages.push({ text: key.slice(2), order })
  })
  return { replyOrder, userMessages, keys }
}
