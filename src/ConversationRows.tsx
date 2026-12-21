import { useState, type KeyboardEvent, type MouseEvent } from 'react'
import { History } from 'lucide-react'
import { parseAsideKey, type ChatState } from '../shared/agent-chat'
import {
  chatConversationKey,
  chatConversationProviderLabel,
  type ChatConversation,
  type ChatConversationPlacement,
} from '../shared/chat-conversations'
import type { SessionIdentities, SessionIdentity } from '../shared/session-identity'
import { SessionAvatar } from './SessionAvatar'

/** What the ⌘P palette needs to say where a conversation is and to open it. */
export interface ConversationTargets {
  sessionName: string
  sessionIdentities?: SessionIdentities
  /** The conversation this chat runs, if Claude has reported it. */
  current?: string
  chats: Readonly<Record<string, ChatState>>
  paneLabel: (paneId: string) => string
  /** The pane is a chat or empty, so ⌥Enter can switch it to the conversation. */
  canReplace?: boolean
  /** The chat is mid-turn: switching it away stops it. */
  busy?: boolean
  onPick: (conversation: ChatConversation, placement: ChatConversationPlacement) => Promise<void>
  /** Shows the pane already running `conversation`; `placement` is for when it turns out not to be. */
  onJump: (paneId: string, conversation: ChatConversation, placement: ChatConversationPlacement) => void | Promise<void>
  now?: number
}

export type OpenConversationPanes = Map<string, { paneId: string; label: string }>

/** Server-verified open panes, plus chat hosts that may have reported since the list loaded. */
export function openConversationPanes(
  chats: Readonly<Record<string, ChatState>>,
  conversations: readonly ChatConversation[],
  label: (paneId: string) => string,
): OpenConversationPanes {
  const open: OpenConversationPanes = new Map()
  for (const conversation of conversations) {
    const paneId = conversation.openPaneId
    if (paneId && !parseAsideKey(paneId)) open.set(chatConversationKey(conversation.provider, conversation.sessionId), { paneId, label: label(paneId) })
  }
  for (const [paneId, chat] of Object.entries(chats)) {
    if (!parseAsideKey(paneId) && chat.session.sessionId) open.set(chatConversationKey(chat.session.provider, chat.session.sessionId), { paneId, label: label(paneId) })
  }
  return open
}

/**
 * The pane to jump to for a conversation the palette lists as open, or null to resume it.
 * A cached list can name a pane that has since moved on: a chat host reports its own
 * conversation live, but any other pane waits for the refresh under way to confirm it.
 */
export async function confirmOpenPane(
  paneId: string,
  conversation: ChatConversation,
  chats: Readonly<Record<string, ChatState>>,
  refreshing: Promise<readonly ChatConversation[]> | null,
): Promise<string | null> {
  const key = chatConversationKey(conversation.provider, conversation.sessionId)
  const hosted = chats[paneId]?.session
  if (hosted?.sessionId && chatConversationKey(hosted.provider, hosted.sessionId) === key) return paneId
  const fresh = refreshing && await refreshing.catch(() => null)
  if (!fresh) return paneId
  return fresh.find((entry) => chatConversationKey(entry.provider, entry.sessionId) === key)?.openPaneId ?? null
}

/**
 * Enter never replaces a pane: an open conversation is jumped to, and any other
 * opens in its own session (beside this pane when it has none). ⌘ opens it beside
 * this pane; ⌥ switches this pane to it, where that is possible.
 */
export function conversationPlacement(event: KeyboardEvent | MouseEvent, canReplace = false): ChatConversationPlacement {
  if (event.metaKey || event.ctrlKey) return 'split'
  return event.altKey && canReplace ? 'replace' : 'session'
}

/** What Enter does with the highlighted conversation, for the footer. */
export function conversationEnterHint(conversation: ChatConversation | undefined, open: OpenConversationPanes, current?: string): string {
  if (!conversation) return 'Open'
  const key = chatConversationKey(conversation.provider, conversation.sessionId)
  if (key === current) return 'Close'
  if (open.has(key)) return 'Jump to it'
  return conversation.session ? 'Open in its session' : 'Open beside'
}

export function replaceHint(busy?: boolean): string {
  return busy ? 'Switch this pane (stops this turn)' : 'Switch this pane'
}

/** Opens a conversation, or jumps to the pane already running it; keeps the failure in view. */
export function useConversationPick({ current, open, onPick, onJump, onClose }: {
  current?: string
  open: OpenConversationPanes
  onPick: ConversationTargets['onPick']
  onJump: ConversationTargets['onJump']
  onClose: () => void
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pick = async (conversation: ChatConversation | undefined, placement: ChatConversationPlacement) => {
    if (!conversation || pending) return
    const key = chatConversationKey(conversation.provider, conversation.sessionId)
    if (key === current) { onClose(); return }
    const where = open.get(key)
    if (where) {
      Promise.resolve(onJump(where.paneId, conversation, placement))
        .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
      return
    }
    setPending(true)
    setError(null)
    try {
      await onPick(conversation, placement)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setPending(false)
    }
  }
  return { pick, pending, error, setError }
}

const MINUTE = 60_000
function age(updatedAt: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - updatedAt) / MINUTE))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  return days < 30 ? `${days}d ago` : new Date(updatedAt).toLocaleDateString()
}

function folder(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || '/'
}

/** One conversation in a palette list. */
export function ConversationOption({ conversation, id, active, identity, current, open, now, showSession = false, onMouseMove, onClick }: {
  conversation: ChatConversation
  id: string
  active: boolean
  identity: SessionIdentity | null
  current?: string
  open: OpenConversationPanes
  now: number
  /** Name its session, for lists that aren't grouped by session. */
  showSession?: boolean
  onMouseMove: () => void
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const key = chatConversationKey(conversation.provider, conversation.sessionId)
  const where = key === current ? 'This chat' : open.get(key) ? `Open in ${open.get(key)!.label}`
    : conversation.paneOpen ? '● open' : conversation.session ? 'closed pane' : undefined
  const folderName = folder(conversation.cwd)
  const detail = [showSession ? conversation.session?.name ?? 'Outside Commando' : undefined, age(conversation.updatedAt, now), folderName,
    conversation.branch !== folderName ? conversation.branch : undefined, conversation.profile].filter(Boolean).join(' · ')
  return (
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={active}
      className={active ? 'active' : ''}
      onMouseMove={onMouseMove}
      onClick={onClick}
    >
      <span className="command-icon">{identity ? <SessionAvatar identity={identity} glyph size={22} /> : <History aria-hidden="true" />}</span>
      <span>
        <strong>{conversation.headline ?? conversation.agentTitle ?? conversation.title}</strong>
        {conversation.headline ? <span className="conversation-picker-title">{conversation.agentTitle ?? conversation.title}</span> : null}
        <small>{detail}</small>
        {conversation.refs?.length ? <span className="conversation-picker-refs">{conversation.refs.slice(0, 3).map((ref, index) => (
          <span key={index} title={ref.url}>{ref.label}</span>
        ))}</span> : null}
      </span>
      <span className="command-kind">
        <span>{chatConversationProviderLabel(conversation)}</span>
        {where ? <span className={where === 'closed pane' ? 'conversation-picker-closed' : 'conversation-picker-open'}>{where}</span> : null}
      </span>
    </button>
  )
}
