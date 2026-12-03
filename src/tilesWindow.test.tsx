// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  loadTilesPin,
  parseTilesWindowMessage,
  storeTilesPin,
  useTilesFollower,
  useTilesFollowPublisher,
  type TilesChannelFactory,
  type TilesFollow,
} from './tilesWindow'

/** An in-memory BroadcastChannel: a message reaches every other open channel. */
function channelHub() {
  const open = new Set<{ deliver: (data: unknown) => void }>()
  const factory: TilesChannelFactory = () => {
    const listeners = new Set<EventListener>()
    const self = {
      deliver: (data: unknown) => listeners.forEach((listener) => listener(new MessageEvent('message', { data }))),
    }
    open.add(self)
    return {
      postMessage: (data: unknown) => {
        // Structured clone, as a real channel would.
        const copy = JSON.parse(JSON.stringify(data)) as unknown
        open.forEach((peer) => { if (peer !== self) peer.deliver(copy) })
      },
      close: () => { open.delete(self) },
      addEventListener: (_type: string, listener: EventListener) => { listeners.add(listener) },
      removeEventListener: (_type: string, listener: EventListener) => { listeners.delete(listener) },
    } as unknown as BroadcastChannel
  }
  return { factory, openCount: () => open.size }
}

const chat = { host: 'local', sessionId: '$1', paneId: '%4', targetId: 'target-4' }

describe('tiles window messages', () => {
  it('accepts well-formed messages and rejects anything else', () => {
    const follow: TilesFollow = { ...chat, activeAt: 5 }
    expect(parseTilesWindowMessage({ type: 'hello' })).toEqual({ type: 'hello' })
    expect(parseTilesWindowMessage({ type: 'follow', follow })).toEqual({ type: 'follow', follow })
    expect(parseTilesWindowMessage({ type: 'reveal', follow, reveal: { kind: 'web', webPaneId: 'w-abcd1234' } }))
      .toEqual({ type: 'reveal', follow, reveal: { kind: 'web', webPaneId: 'w-abcd1234' } })
    expect(parseTilesWindowMessage({ type: 'reveal', follow, reveal: { kind: 'builtin', paneId: '%4', key: 'changes' } })?.type).toBe('reveal')
    expect(parseTilesWindowMessage({ type: 'reveal', follow, reveal: { kind: 'pr', paneId: '%4', repo: 'o/r', number: 7, subTab: 'Diff' } })?.type).toBe('reveal')

    expect(parseTilesWindowMessage({ type: 'follow', follow: { ...follow, activeAt: 'now' } })).toBeNull()
    expect(parseTilesWindowMessage({ type: 'follow', follow: { ...follow, paneId: '' } })).toBeNull()
    expect(parseTilesWindowMessage({ type: 'reveal', follow, reveal: { kind: 'builtin', paneId: '%4', key: 'nope' } })).toBeNull()
    expect(parseTilesWindowMessage({ type: 'reveal', follow, reveal: { kind: 'pr', paneId: '%4', repo: 'o/r', number: 0, subTab: 'Diff' } })).toBeNull()
    expect(parseTilesWindowMessage({ type: 'reveal', follow, reveal: { kind: 'pr', paneId: '%4', repo: 'o/r', number: 1, subTab: 'Files' } })).toBeNull()
    expect(parseTilesWindowMessage(null)).toBeNull()
    expect(parseTilesWindowMessage({ type: 'other', follow })).toBeNull()
  })

  it('keeps the pin across a reload and clears it', () => {
    const pin: TilesFollow = { ...chat, activeAt: 1 }
    storeTilesPin(pin)
    expect(loadTilesPin()).toEqual(pin)
    storeTilesPin(null)
    expect(loadTilesPin()).toBeNull()
    window.sessionStorage.setItem('commando.tiles-window.pin', '{broken')
    expect(loadTilesPin()).toBeNull()
  })
})

describe('tiles window follow', () => {
  it('sends the highlighted chat to a tiles window that opens later, then every change', () => {
    const hub = channelHub()
    let target = chat
    const publisher = renderHook(() => useTilesFollowPublisher({ enabled: true, target, active: true, channelFactory: hub.factory, now: () => 10 }))
    const onFollow = vi.fn()
    const follower = renderHook(() => useTilesFollower({ enabled: true, onFollow, onReveal: vi.fn(), channelFactory: hub.factory }))

    expect(onFollow).toHaveBeenLastCalledWith({ ...chat, activeAt: 10 })

    target = { ...chat, paneId: '%5', targetId: 'target-5' }
    publisher.rerender()
    expect(onFollow).toHaveBeenLastCalledWith({ ...target, activeAt: 10 })
    expect(onFollow).toHaveBeenCalledTimes(2)

    follower.unmount()
    publisher.unmount()
    expect(hub.openCount()).toBe(0)
  })

  it('stays silent while the tiles are docked', () => {
    const hub = channelHub()
    renderHook(() => useTilesFollowPublisher({ enabled: false, target: chat, active: true, channelFactory: hub.factory }))
    const onFollow = vi.fn()
    renderHook(() => useTilesFollower({ enabled: true, onFollow, onReveal: vi.fn(), channelFactory: hub.factory }))
    expect(onFollow).not.toHaveBeenCalled()
  })

  it('follows the workspace window that was focused last', () => {
    const hub = channelHub()
    let clock = 1
    const now = () => clock
    let firstActive = true
    let secondActive = false
    const first = renderHook(() => useTilesFollowPublisher({ enabled: true, target: chat, active: firstActive, channelFactory: hub.factory, now }))
    const other = { ...chat, sessionId: '$2', paneId: '%9', targetId: 'target-9' }
    clock = 2
    const second = renderHook(() => useTilesFollowPublisher({ enabled: true, target: other, active: secondActive, channelFactory: hub.factory, now }))
    const onFollow = vi.fn()
    renderHook(() => useTilesFollower({ enabled: true, onFollow, onReveal: vi.fn(), channelFactory: hub.factory }))
    // Both answer the hello; the window opened (and so last active) second wins.
    expect(onFollow).toHaveBeenLastCalledWith({ ...other, activeAt: 2 })

    clock = 3
    firstActive = false
    secondActive = true
    second.rerender()
    first.rerender()
    expect(onFollow).toHaveBeenLastCalledWith({ ...other, activeAt: 3 })

    clock = 4
    firstActive = true
    secondActive = false
    first.rerender()
    second.rerender()
    expect(onFollow).toHaveBeenLastCalledWith({ ...chat, activeAt: 4 })
  })

  it('forwards a reveal with the chat that owns the tab', () => {
    const hub = channelHub()
    const publisher = renderHook(() => useTilesFollowPublisher({ enabled: true, target: chat, active: true, channelFactory: hub.factory, now: () => 7 }))
    const onReveal = vi.fn()
    renderHook(() => useTilesFollower({ enabled: true, onFollow: vi.fn(), onReveal, channelFactory: hub.factory }))
    const owner = { ...chat, paneId: '%6', targetId: 'target-6' }

    act(() => publisher.result.current(owner, { kind: 'builtin', paneId: '%6', key: 'changes' }))

    expect(onReveal).toHaveBeenCalledWith({ ...owner, activeAt: 7 }, { kind: 'builtin', paneId: '%6', key: 'changes' })
  })
})
