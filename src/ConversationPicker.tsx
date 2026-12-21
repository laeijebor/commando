import { assignSessionIdentities, sessionIdentityForName } from '../shared/session-identity'
import { SessionAvatar } from './SessionAvatar'
import { usePaletteDismiss } from './usePaletteDismiss'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { LoaderCircle, Search } from 'lucide-react'
import { PaletteBack } from './PanePalette'
import {
  chatConversationProviderLabel,
  chatConversationKey,
  groupChatConversations,
  type ChatConversation,
} from '../shared/chat-conversations'
import type { TmuxPane } from '../shared/protocol'
import {
  ConversationOption,
  conversationEnterHint,
  conversationPlacement,
  openConversationPanes,
  replaceHint,
  useConversationPick,
  type ConversationTargets,
} from './ConversationRows'

export { openConversationPanes } from './ConversationRows'

/** Session-first conversation history; open conversations jump to their existing pane. */
export function ConversationPicker({ pane, sessionName, current, chats, paneLabel, busy, canReplace, load, initial, initialQuery = '', onPick, onJump, onClose, onBack, initialSessionFilter, sessionIdentities = {}, now = Date.now() }: ConversationTargets & {
  pane: TmuxPane
  initialSessionFilter?: { id: string; name: string }
  load: () => Promise<ChatConversation[]>
  /** The last list, shown at once while a fresh one loads. */
  initial?: readonly ChatConversation[] | null
  initialQuery?: string
  onClose: () => void
  /** Back to the pane palette's menu (Backspace in an empty search). */
  onBack?: () => void
}) {
  const [conversations, setConversations] = useState<readonly ChatConversation[] | null>(initial ?? null)
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState(initialQuery)
  const [filter, setFilter] = useState<string | null>(null)
  const [sessionFilter, setSessionFilter] = useState(initialSessionFilter)
  /** The highlighted row; null until the keys or mouse move it. */
  const [chosen, setIndex] = useState<number | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLElement>(null)
  usePaletteDismiss(dialog, onClose)

  useEffect(() => {
    let live = true
    load().then((value) => { if (live) setConversations(value) }, (reason: unknown) => {
      if (live) setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { if (live) setLoading(false) })
    input.current?.focus()
    return () => { live = false }
  }, [load])

  const identities = useMemo(() => assignSessionIdentities(sessionIdentities, [sessionName, ...(conversations ?? []).flatMap((conversation) => conversation.session ? [conversation.session.name] : [])]), [sessionIdentities, sessionName, conversations])
  const open = useMemo(() => openConversationPanes(chats, conversations ?? [], paneLabel), [chats, conversations, paneLabel])
  const providers = useMemo(() => [...new Set((conversations ?? []).map(chatConversationProviderLabel))].sort(), [conversations])
  const groups = useMemo(() => groupChatConversations((conversations ?? []).filter((conversation) =>
    (!sessionFilter || conversation.session?.name === sessionFilter.name
      || (conversation.paneOpen && conversation.session?.id === sessionFilter.id)) &&
    (filter === null || (filter === 'closed' ? conversation.session && !conversation.paneOpen
      && chatConversationKey(conversation.provider, conversation.sessionId) !== current
      && !open.has(chatConversationKey(conversation.provider, conversation.sessionId)) : chatConversationProviderLabel(conversation) === filter))),
    { id: pane.sessionId, name: sessionName }, query), [conversations, pane.sessionId, sessionName, query, filter, sessionFilter, current, open])
  const { pick, pending, error, setError } = useConversationPick({ ...(current ? { current } : {}), open, onPick, onJump, onClose })
  const rows = useMemo(() => groups.flatMap((group) => group.conversations), [groups])
  // Start on the first conversation that isn't this chat's own.
  const index = Math.min(chosen ?? Math.max(0, rows.findIndex((entry) => chatConversationKey(entry.provider, entry.sessionId) !== current)), Math.max(0, rows.length - 1))
  const selected = rows[index]

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [index, rows.length])

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (rows.length) setIndex((index + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length)
    } else if (event.key === 'Backspace' && !query && !event.repeat && onBack) {
      event.preventDefault()
      onBack()
    } else if (event.key === 'Enter') {
      event.preventDefault()
      void pick(selected, conversationPlacement(event, canReplace))
    }
  }

  let row = -1
  return (
    <div className="conversation-picker-backdrop" data-native-terminal-occluder="" role="presentation">
      <section className="command-palette conversation-picker" role="dialog" aria-label="Conversations" ref={dialog}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }
        }}
      >
        <div className="palette-search">
          {onBack ? <PaletteBack onBack={onBack} /> : <Search aria-hidden="true" />}
          <input
            ref={input}
            value={query}
            onChange={(event) => { setQuery(event.target.value); setIndex(null) }}
            onKeyDown={onKeyDown}
            placeholder="Find a conversation, session or PR…"
            aria-label="Search conversations"
            aria-controls="conversation-results"
            aria-activedescendant={selected ? `conversation-${selected.provider}-${selected.sessionId}` : undefined}
          />
          {pending ? <LoaderCircle className="spin" aria-label="Switching" />
            : loading && conversations ? <LoaderCircle className="spin" aria-label="Refreshing conversations" /> : null}
          <button type="button" className="conversation-picker-close" aria-label="Close conversations" onClick={onClose}>
            <kbd>Esc</kbd>
          </button>
        </div>
        <div className="conversation-picker-filters" aria-label="Filter conversations">
          {sessionFilter ? <button type="button" aria-label={`Clear session filter: ${sessionFilter.name}`} aria-pressed="true"
            onClick={() => { setSessionFilter(undefined); setIndex(null) }}>Session: {sessionFilter.name} ×</button> : null}
          {[{ value: null, label: 'All' }, ...providers.map((label) => ({ value: label, label })), { value: 'closed', label: 'Closed panes' }].map((chip) => (
            <button key={chip.label} type="button" aria-pressed={filter === chip.value}
              onClick={() => { setFilter(filter === chip.value ? null : chip.value); setIndex(null); input.current?.focus() }}>{chip.label}</button>
          ))}
          {error ? <div className="conversation-picker-error" role="alert">{error}</div> : null}
        </div>
        <div className="command-results" id="conversation-results" role="listbox" ref={list}>
          {conversations === null && !error ? <div className="palette-empty">Loading conversations…</div> : null}
          {conversations && !rows.length ? <div className="palette-empty">{query ? `No conversation matches "${query}".` : 'No past conversations found.'}</div> : null}
          {groups.map((group) => {
            const name = group.id.startsWith('session:') ? group.id.slice('session:'.length) : null
            const identity = name === null ? null : sessionIdentityForName(identities, name)
            return (
            <div role="group" aria-label={group.label} key={group.id}>
              <div className="conversation-picker-group"><span className="conversation-picker-session">{identity ? <SessionAvatar identity={identity} /> : null}<span>{group.label}</span>{identity ? <span className="conversation-picker-codename">{identity.codename}</span> : null}</span><span>{group.conversations.length} {group.conversations.length === 1 ? 'chat' : 'chats'}</span></div>
              {group.conversations.map((conversation) => {
                row += 1
                const position = row
                return (
                  <ConversationOption
                    key={chatConversationKey(conversation.provider, conversation.sessionId)}
                    id={`conversation-${conversation.provider}-${conversation.sessionId}`}
                    conversation={conversation}
                    active={position === index}
                    identity={identity}
                    {...(current ? { current } : {})}
                    open={open}
                    now={now}
                    onMouseMove={() => { if (index !== position) setIndex(position) }}
                    onClick={(event) => void pick(conversation, conversationPlacement(event, canReplace))}
                  />
                )
              })}
            </div>
          )})}
        </div>
        <footer className="palette-footer">
          <span><kbd>Enter</kbd> {conversationEnterHint(selected, open, current)}</span>
          <span><kbd>⌘Enter</kbd> Open beside</span>
          {canReplace ? <span><kbd>⌥Enter</kbd> {replaceHint(busy)}</span> : null}
          <span><kbd>Esc</kbd> Close</span>
        </footer>
      </section>
    </div>
  )
}
