import { useCallback, useEffect, useRef, type MutableRefObject } from 'react'

import { isBuiltinPanelKey, type BuiltinPanelKey } from '../shared/web-pane-placement'
import type { PrQuickLookTab } from './PrQuickLook'

/**
 * The workspace window and the popped-out tiles window talk over this channel:
 * the workspace says which chat is highlighted (`follow`) and asks the tiles
 * window to bring a tab forward (`reveal`); a tiles window that opens or
 * reloads asks for the current chat (`hello`).
 */
export const TILES_WINDOW_CHANNEL = 'commando:tiles-window'

export type TilesFollow = {
  host: string
  sessionId: string
  paneId: string
  targetId: string
  /** When the sending workspace window was last active; the most recent one wins. */
  activeAt: number
}

export type TilesReveal =
  | { kind: 'web'; webPaneId: string }
  | { kind: 'builtin'; paneId: string; key: BuiltinPanelKey }
  | { kind: 'pr'; paneId: string; repo: string; number: number; subTab: PrQuickLookTab }

export type TilesWindowMessage =
  | { type: 'hello' }
  | { type: 'follow'; follow: TilesFollow }
  | { type: 'reveal'; follow: TilesFollow; reveal: TilesReveal }

const PR_TABS: readonly string[] = ['Description', 'Checks', 'Conversation', 'Diff', 'Conflicts', 'Stack']

function isBoundedString(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function parseTilesFollow(value: unknown): TilesFollow | null {
  if (!isRecord(value)) return null
  const { host, sessionId, paneId, targetId, activeAt } = value
  if (!isBoundedString(host) || !isBoundedString(sessionId) || !isBoundedString(paneId) || !isBoundedString(targetId)) return null
  if (typeof activeAt !== 'number' || !Number.isFinite(activeAt)) return null
  return { host, sessionId, paneId, targetId, activeAt }
}

function parseReveal(value: unknown): TilesReveal | null {
  if (!isRecord(value)) return null
  if (value.kind === 'web' && isBoundedString(value.webPaneId, 64)) return { kind: 'web', webPaneId: value.webPaneId }
  if (value.kind === 'builtin' && isBoundedString(value.paneId) && typeof value.key === 'string' && isBuiltinPanelKey(value.key)) {
    return { kind: 'builtin', paneId: value.paneId, key: value.key }
  }
  if (value.kind === 'pr' && isBoundedString(value.paneId) && isBoundedString(value.repo) &&
    typeof value.number === 'number' && Number.isSafeInteger(value.number) && value.number > 0 &&
    typeof value.subTab === 'string' && PR_TABS.includes(value.subTab)) {
    return { kind: 'pr', paneId: value.paneId, repo: value.repo, number: value.number, subTab: value.subTab as PrQuickLookTab }
  }
  return null
}

export function parseTilesWindowMessage(value: unknown): TilesWindowMessage | null {
  if (!isRecord(value)) return null
  if (value.type === 'hello') return { type: 'hello' }
  const follow = parseTilesFollow(value.follow)
  if (!follow) return null
  if (value.type === 'follow') return { type: 'follow', follow }
  if (value.type !== 'reveal') return null
  const reveal = parseReveal(value.reveal)
  return reveal ? { type: 'reveal', follow, reveal } : null
}

type Channel = Pick<BroadcastChannel, 'postMessage' | 'close' | 'addEventListener' | 'removeEventListener'>
export type TilesChannelFactory = () => Channel | null

const defaultChannelFactory: TilesChannelFactory = () =>
  typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(TILES_WINDOW_CHANNEL)

function useTilesChannel(
  enabled: boolean,
  onMessage: (message: TilesWindowMessage) => void,
  channelFactory: TilesChannelFactory,
): MutableRefObject<Channel | null> {
  const channel = useRef<Channel | null>(null)
  const latestOnMessage = useRef(onMessage)
  latestOnMessage.current = onMessage
  useEffect(() => {
    if (!enabled) return
    let opened: Channel | null = null
    try { opened = channelFactory() } catch { opened = null }
    if (!opened) return
    const receive = (event: MessageEvent) => {
      const message = parseTilesWindowMessage(event.data)
      if (message) latestOnMessage.current(message)
    }
    opened.addEventListener('message', receive as EventListener)
    channel.current = opened
    return () => {
      opened.removeEventListener('message', receive as EventListener)
      opened.close()
      if (channel.current === opened) channel.current = null
    }
  }, [enabled, channelFactory])
  return channel
}

function post(channel: Channel | null, message: TilesWindowMessage): void {
  try { channel?.postMessage(message) } catch { /* The tiles window catches up on its next hello. */ }
}

/**
 * Workspace side: while the tiles are popped out, tell the tiles window which
 * chat is highlighted whenever it changes, and answer its hello. Returns a
 * function that asks the tiles window to bring a tab forward.
 */
export function useTilesFollowPublisher({
  enabled,
  target,
  active,
  channelFactory = defaultChannelFactory,
  now = Date.now,
}: {
  enabled: boolean
  target: Omit<TilesFollow, 'activeAt'> | null
  /** Whether this workspace window has focus; the last focused one leads. */
  active: boolean
  channelFactory?: TilesChannelFactory
  now?: () => number
}): (target: Omit<TilesFollow, 'activeAt'>, reveal: TilesReveal) => void {
  const activeAt = useRef(now())
  const wasActive = useRef(active)
  if (active && !wasActive.current) activeAt.current = now()
  wasActive.current = active
  const follow = target ? { ...target, activeAt: activeAt.current } : null
  const latestFollow = useRef(follow)
  latestFollow.current = follow
  const channel = useTilesChannel(enabled, (message) => {
    if (message.type === 'hello' && latestFollow.current) post(channel.current, { type: 'follow', follow: latestFollow.current })
  }, channelFactory)
  const key = follow ? `${follow.host}\u0000${follow.sessionId}\u0000${follow.paneId}\u0000${follow.targetId}\u0000${follow.activeAt}` : ''
  useEffect(() => {
    if (enabled && latestFollow.current) post(channel.current, { type: 'follow', follow: latestFollow.current })
  }, [enabled, key])
  return useCallback((revealTarget, reveal) => {
    if (active) activeAt.current = now()
    post(channel.current, { type: 'reveal', follow: { ...revealTarget, activeAt: activeAt.current }, reveal })
  }, [active, now])
}

/** Tiles side: ask for the highlighted chat on open, then follow the workspace that was focused last. */
export function useTilesFollower({
  enabled,
  onFollow,
  onReveal,
  channelFactory = defaultChannelFactory,
}: {
  enabled: boolean
  onFollow: (follow: TilesFollow) => void
  onReveal: (follow: TilesFollow, reveal: TilesReveal) => void
  channelFactory?: TilesChannelFactory
}): void {
  const latestActiveAt = useRef(-Infinity)
  const channel = useTilesChannel(enabled, (message) => {
    if (message.type === 'hello') return
    // An older workspace window is no longer the one you are looking at.
    if (message.follow.activeAt < latestActiveAt.current) return
    latestActiveAt.current = message.follow.activeAt
    if (message.type === 'follow') onFollow(message.follow)
    else onReveal(message.follow, message.reveal)
  }, channelFactory)
  useEffect(() => {
    if (enabled) post(channel.current, { type: 'hello' })
  }, [enabled])
}

const PIN_STORAGE_KEY = 'commando.tiles-window.pin'

/** The pin survives a reload of the tiles window (a build update), not an app relaunch. */
export function loadTilesPin(storage: Pick<Storage, 'getItem'> | undefined = safeSessionStorage()): TilesFollow | null {
  try {
    const raw = storage?.getItem(PIN_STORAGE_KEY)
    return raw ? parseTilesFollow(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

export function storeTilesPin(pin: TilesFollow | null, storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined = safeSessionStorage()): void {
  try {
    if (pin) storage?.setItem(PIN_STORAGE_KEY, JSON.stringify(pin))
    else storage?.removeItem(PIN_STORAGE_KEY)
  } catch { /* The pin still holds in memory. */ }
}

function safeSessionStorage(): Storage | undefined {
  try { return window.sessionStorage } catch { return undefined }
}
