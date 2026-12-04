import { useMemo } from 'react'
import { create } from 'zustand'

import { mergeChatItems, parseAsideKey, type ChatState, type ExternalAgentRun } from '@commando/agent-chat'
import { chatCardEvents, type ChatCardEvent } from '@commando/chat-tile-events'
import type { ServerMessage } from '@commando/protocol'

export function isAsideChat(key: string, chat?: ChatState): boolean {
  return Boolean(parseAsideKey(key) || chat?.session.aside)
}

/** One host's chat panes by pane id, as the daemon relays them. */
export type HostChats = Record<string, ChatState>

const EMPTY: HostChats = {}

/**
 * Folds one chat message into a host's chats, as the web's `App.tsx` does.
 * Returns the same object when nothing changed, so subscribers stay put.
 */
export function applyChatMessage(chats: HostChats, message: ServerMessage): HostChats {
  switch (message.type) {
    case 'chat_snapshot':
      return Object.fromEntries(message.chats.map((chat) => [chat.paneId, chat]))
    case 'chat_state':
      return { ...chats, [message.chat.paneId]: message.chat }
    case 'chat_session': {
      const chat = chats[message.paneId]
      return chat ? { ...chats, [message.paneId]: { ...chat, session: message.session, hostConnected: message.hostConnected } } : chats
    }
    case 'chat_items': {
      const chat = chats[message.paneId]
      if (!chat) return chats
      // A replaced timeline (after /clear) starts afresh: nothing older is left out of it.
      if (message.replace) {
        const { omittedItems: _omitted, ...rest } = chat
        return { ...chats, [message.paneId]: { ...rest, items: mergeChatItems([], message.items) } }
      }
      return { ...chats, [message.paneId]: { ...chat, items: mergeChatItems(chat.items, message.items) } }
    }
    case 'chat_asides': {
      const chat = chats[message.paneId]
      return chat ? { ...chats, [message.paneId]: { ...chat, asides: message.asides, asidesError: message.error } } : chats
    }
    case 'chat_commands': {
      const chat = chats[message.paneId]
      return chat ? { ...chats, [message.paneId]: { ...chat, commands: message.commands } } : chats
    }
    case 'chat_removed': {
      if (!(message.paneId in chats)) return chats
      const next = { ...chats }
      delete next[message.paneId]
      return next
    }
    default:
      return chats
  }
}

/** One host's external agent runs (`codex exec`, `claude -p`, …) by the chat pane that launched them. */
export type HostExternalRuns = Record<string, ExternalAgentRun[]>

const NO_RUNS: HostExternalRuns = {}
const EMPTY_RUNS: readonly ExternalAgentRun[] = []

/** Folds `chat_external_runs` (the daemon's whole list for a pane) into a host's runs. */
export function applyExternalRunsMessage(runs: HostExternalRuns, message: ServerMessage): HostExternalRuns {
  // As on the web: a snapshot starts afresh, and the daemon re-sends the runs it still tracks right after it.
  if (message.type === 'chat_snapshot') return Object.keys(runs).length ? NO_RUNS : runs
  if (message.type === 'chat_external_runs') {
    if (!message.runs.length && !(message.paneId in runs)) return runs
    if (!message.runs.length) {
      const next = { ...runs }
      delete next[message.paneId]
      return next
    }
    return { ...runs, [message.paneId]: message.runs }
  }
  if (message.type === 'chat_removed' && message.paneId in runs) {
    const next = { ...runs }
    delete next[message.paneId]
    return next
  }
  return runs
}

/** One host's chat cards (redline/canvas opened or sent, PR auto-fix) by chat pane. */
export type HostTileEvents = Record<string, ChatCardEvent[]>

const NO_EVENTS: HostTileEvents = {}
const EMPTY_EVENTS: readonly ChatCardEvent[] = []

/** Folds `chat_tile_events` (the daemon's whole list for a pane) into a host's cards, as the web's `App.tsx` does. */
export function applyTileEventsMessage(events: HostTileEvents, message: ServerMessage): HostTileEvents {
  // A snapshot starts afresh; the daemon re-sends every pane's cards on connect.
  if (message.type === 'chat_snapshot') return Object.keys(events).length ? NO_EVENTS : events
  if (message.type === 'chat_tile_events') {
    if (!message.events.length && !(message.paneId in events)) return events
    return { ...events, [message.paneId]: message.events }
  }
  if (message.type === 'chat_removed' && message.paneId in events) {
    const next = { ...events }
    delete next[message.paneId]
    return next
  }
  return events
}

type ChatStoreState = {
  byHost: Record<string, HostChats>
  externalRuns: Record<string, HostExternalRuns>
  tileEvents: Record<string, HostTileEvents>
  ingest: (hostId: string, message: ServerMessage) => void
}

/**
 * Chats live apart from the daemon store: a working chat streams items every
 * 50ms, and only the chat view should re-render for them.
 */
export const useChatStore = create<ChatStoreState>((set, get) => ({
  byHost: {},
  externalRuns: {},
  tileEvents: {},
  ingest: (hostId, message) => {
    const currentEvents = get().tileEvents[hostId] ?? NO_EVENTS
    const nextEvents = applyTileEventsMessage(currentEvents, message)
    if (nextEvents !== currentEvents) set({ tileEvents: { ...get().tileEvents, [hostId]: nextEvents } })
    const currentRuns = get().externalRuns[hostId] ?? NO_RUNS
    const nextRuns = applyExternalRunsMessage(currentRuns, message)
    if (nextRuns !== currentRuns) set({ externalRuns: { ...get().externalRuns, [hostId]: nextRuns } })
    const current = get().byHost[hostId] ?? EMPTY
    const next = applyChatMessage(current, message)
    if (next === current) return
    set({ byHost: { ...get().byHost, [hostId]: next } })
  },
}))

/** The chat a pane hosts, or undefined for a terminal pane (or one handed to Claude Code). */
export function useChat(hostId: string | undefined, paneId: string | undefined): ChatState | undefined {
  return useChatStore((state) => (hostId && paneId && !isAsideChat(paneId, state.byHost[hostId]?.[paneId]) ? state.byHost[hostId]?.[paneId] : undefined))
}

/** The external runs a chat pane launched, as the daemon last listed them. */
export function useExternalRuns(hostId: string | undefined, paneId: string | undefined): readonly ExternalAgentRun[] {
  return useChatStore((state) => (hostId && paneId ? state.externalRuns[hostId]?.[paneId] : undefined) ?? EMPTY_RUNS)
}

/** The chat cards for a pane, as the daemon last listed them. */
/** A chat's cards, including its conversation's cards from the pane it ran in before a resume. */
export function useTileEvents(hostId: string | undefined, paneId: string | undefined, sessionId?: string): readonly ChatCardEvent[] {
  const host = useChatStore((state) => (hostId ? state.tileEvents[hostId] : undefined) ?? NO_EVENTS)
  return useMemo(() => (paneId ? chatCardEvents(host, paneId, sessionId) : EMPTY_EVENTS), [host, paneId, sessionId])
}
