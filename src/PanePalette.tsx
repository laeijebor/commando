import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { ChevronLeft, Command, History, LoaderCircle, Plug, Search } from 'lucide-react'
import { matchesChatConversation, namesChatConversation, type ChatConversation } from '../shared/chat-conversations'
import { assignSessionIdentities, sessionIdentityForName } from '../shared/session-identity'
import {
  ConversationOption,
  conversationEnterHint,
  conversationPlacement,
  openConversationPanes,
  replaceHint,
  useConversationPick,
  type ConversationTargets,
} from './ConversationRows'
import { usePaletteDismiss } from './usePaletteDismiss'

/** ⌘P opens a pane's palette on its menu; each entry opens a screen in the same place. */
export type PanePaletteScreen = 'menu' | 'conversations' | 'mcp'

export interface PanePaletteEntry {
  screen: Exclude<PanePaletteScreen, 'menu'>
  label: string
  detail: string
  /** Why the entry can't open here; shown in its place. */
  unavailable?: string
  shortcut?: string
}

const ICONS: Record<PanePaletteEntry['screen'], ReactNode> = {
  conversations: <History aria-hidden="true" />,
  mcp: <Plug aria-hidden="true" />,
}

/** The chat agents whose MCP servers Commando can manage. */
const MCP_PROVIDERS = new Set(['claude', 'deepseek', 'gpt', 'cursor', 'codex'])

/** The menu's entries for a pane: chat panes add their agent's MCP servers. */
export function panePaletteEntries(chat: { provider: string; providerLabel: string; hostConnected: boolean; takesMcp: boolean } | undefined): PanePaletteEntry[] {
  const entries: PanePaletteEntry[] = [{ screen: 'conversations', label: 'Resume conversation', detail: 'Switch to or open a past chat', shortcut: '⌘P' }]
  if (!chat) return entries
  const unavailable = !MCP_PROVIDERS.has(chat.provider) ? `Not available for ${chat.providerLabel} chats yet`
    : !chat.hostConnected ? "This chat's agent host is disconnected"
      : !chat.takesMcp ? 'Restart this chat to manage its MCP servers'
        : undefined
  return [...entries, { screen: 'mcp', label: 'MCP servers', detail: 'Connect, sign in to and turn off MCP servers for this agent', ...(unavailable ? { unavailable } : {}) }]
}

export function PaletteBack({ onBack }: { onBack: () => void }) {
  return (
    <button type="button" className="pane-palette-back" aria-label="Back to the palette" title="Back (⌫)" onClick={onBack}>
      <ChevronLeft aria-hidden="true" />
    </button>
  )
}

/** The shell every pane palette screen shares: it covers its pane and closes on a click elsewhere. */
export function PanePaletteShell({ label, className = '', onClose, keepOnBlur, children }: {
  label: string
  className?: string
  onClose: () => void
  /** True while the window losing focus shouldn't close it (a page it just opened took focus). */
  keepOnBlur?: () => boolean
  children: ReactNode
}) {
  const dialog = useRef<HTMLElement>(null)
  usePaletteDismiss(dialog, onClose, keepOnBlur)
  return (
    <div className="conversation-picker-backdrop" data-native-terminal-occluder="" role="presentation">
      <section className={`command-palette conversation-picker pane-palette ${className}`.trim()} role="dialog" aria-label={label} ref={dialog}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.defaultPrevented) {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }
        }}
      >
        {children}
      </section>
    </div>
  )
}

/** Typing this much into the menu also searches conversations. */
export const INLINE_CONVERSATION_QUERY = 2
const INLINE_CONVERSATIONS = 6

/** The menu's search across past conversations, newest first. */
export type InlineConversations = ConversationTargets & {
  /** The last list; null until the first one loads. */
  list: readonly ChatConversation[] | null
  /** Opens the full conversation picker on this search. */
  onSearchAll: (query: string) => void
}

type MenuRow =
  | { kind: 'entry'; id: string; entry: PanePaletteEntry }
  | { kind: 'conversation'; id: string; conversation: ChatConversation }
  | { kind: 'search-all'; id: string }

export function PanePaletteMenu({ entries, conversations: search, onOpen, onClose }: {
  entries: readonly PanePaletteEntry[]
  conversations?: InlineConversations
  onOpen: (screen: PanePaletteEntry['screen']) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { input.current?.focus() }, [])
  const needle = query.trim()
  const searching = Boolean(search) && needle.length >= INLINE_CONVERSATION_QUERY
  const list = search?.list ?? null
  // Conversations named by the search come first, then ones matching only by folder or branch; newest first within each.
  const matches = useMemo(() => {
    if (!searching || !list) return []
    const rank = (conversation: ChatConversation) => namesChatConversation(conversation, needle) ? 0 : 1
    return list.filter((conversation) => matchesChatConversation(conversation, needle))
      .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)
  }, [searching, list, needle])
  const rows = useMemo((): MenuRow[] => {
    // By word starts, so a conversation search like "ve" doesn't also match "conversation".
    const query = needle.toLowerCase().split(/\s+/).filter(Boolean)
    const shown = entries.filter((entry) => {
      const words = `${entry.label} ${entry.detail}`.toLowerCase().split(/[^a-z0-9]+/)
      return query.every((part) => words.some((word) => word.startsWith(part)))
    })
    return [
      ...shown.map((entry): MenuRow => ({ kind: 'entry', id: `pane-palette-${entry.screen}`, entry })),
      ...matches.slice(0, INLINE_CONVERSATIONS).map((conversation): MenuRow => ({
        kind: 'conversation', id: `pane-palette-conversation-${conversation.provider}-${conversation.sessionId}`, conversation,
      })),
      ...(searching ? [{ kind: 'search-all', id: 'pane-palette-search-all' } as const] : []),
    ]
  }, [entries, matches, needle, searching])
  const index = Math.min(chosen, Math.max(0, rows.length - 1))
  const selected = rows[index]
  const open = useMemo(() => search ? openConversationPanes(search.chats, list ?? [], search.paneLabel) : new Map(), [search, list])
  const identities = useMemo(() => search ? assignSessionIdentities(search.sessionIdentities ?? {}, matches.slice(0, INLINE_CONVERSATIONS).flatMap((conversation) => conversation.session ? [conversation.session.name] : [])) : {},
    [search, matches])
  const { pick, pending, error } = useConversationPick({
    ...(search?.current ? { current: search.current } : {}), open,
    onPick: search?.onPick ?? (async () => undefined), onJump: search?.onJump ?? (() => undefined), onClose,
  })

  const activate = (row: MenuRow | undefined, event: KeyboardEvent | MouseEvent) => {
    if (row?.kind === 'entry') { if (!row.entry.unavailable) onOpen(row.entry.screen) }
    else if (row?.kind === 'conversation') void pick(row.conversation, conversationPlacement(event, search?.canReplace))
    else if (row?.kind === 'search-all') search?.onSearchAll(needle)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (rows.length) setChosen((index + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      activate(selected, event)
    }
  }

  return (
    <PanePaletteShell label="Pane palette" className="pane-palette-menu" onClose={onClose}>
      <div className="palette-search">
        <Command aria-hidden="true" />
        <input
          ref={input}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setChosen(0) }}
          onKeyDown={onKeyDown}
          placeholder={search ? 'Find a conversation, or what to do in this pane…' : 'What do you want to do in this pane?'}
          aria-label="Search pane actions"
          aria-controls="pane-palette-results"
          aria-activedescendant={selected?.id}
        />
        {pending ? <LoaderCircle className="spin" aria-label="Switching" /> : null}
        <button type="button" className="conversation-picker-close" aria-label="Close palette" onClick={onClose}><kbd>Esc</kbd></button>
      </div>
      {error ? <div className="conversation-picker-error" role="alert">{error}</div> : null}
      <div className="command-results" id="pane-palette-results" role="listbox">
        {rows.length ? null : <div className="palette-empty">Nothing matches "{query}".</div>}
        {rows.map((row, position) => {
          const active = position === index
          const onMouseMove = () => { if (!active) setChosen(position) }
          if (row.kind === 'conversation') {
            const session = row.conversation.session?.name
            return (
              <ConversationOption
                key={row.id}
                id={row.id}
                conversation={row.conversation}
                active={active}
                identity={session ? sessionIdentityForName(identities, session) : null}
                {...(search?.current ? { current: search.current } : {})}
                open={open}
                now={search?.now ?? Date.now()}
                showSession
                onMouseMove={onMouseMove}
                onClick={(event) => activate(row, event)}
              />
            )
          }
          const entry = row.kind === 'entry' ? row.entry : undefined
          return (
            <button
              type="button"
              role="option"
              id={row.id}
              key={row.id}
              aria-selected={active}
              aria-disabled={entry?.unavailable ? true : undefined}
              className={`${active ? 'active' : ''} ${entry?.unavailable ? 'unavailable' : ''}`.trim()}
              onMouseMove={onMouseMove}
              onClick={(event) => activate(row, event)}
            >
              <span className="command-icon">{entry ? ICONS[entry.screen] : <Search aria-hidden="true" />}</span>
              {entry ? (
                <span>
                  <strong>{entry.label}</strong>
                  <small>{entry.unavailable ?? entry.detail}</small>
                </span>
              ) : (
                <span>
                  <strong>Search all conversations for "{needle}"</strong>
                  <small>{list === null ? 'Loading conversations…' : `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}`}</small>
                </span>
              )}
              <span className="command-kind">{entry?.shortcut ? <kbd>{entry.shortcut}</kbd> : null}</span>
            </button>
          )
        })}
      </div>
      <footer className="palette-footer">
        {selected?.kind === 'conversation' ? <>
          <span><kbd>Enter</kbd> {conversationEnterHint(selected.conversation, open, search?.current)}</span>
          <span><kbd>⌘Enter</kbd> Open beside</span>
          {search?.canReplace ? <span><kbd>⌥Enter</kbd> {replaceHint(search.busy)}</span> : null}
        </> : <>
          <span><kbd>Enter</kbd> Open</span>
          <span><kbd>⌘P</kbd> Resume conversation</span>
        </>}
        <span><kbd>Esc</kbd> Close</span>
      </footer>
    </PanePaletteShell>
  )
}
