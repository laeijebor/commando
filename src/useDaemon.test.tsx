// @vitest-environment jsdom
import { Worker } from 'node:worker_threads'
import { useEffect, useState } from 'react'
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TRANSITION_STARVED_MS, useDaemon } from './useDaemon'
import { subscribeCanvasSpotlights, publishCanvasSpotlights, subscribeCanvasChanges, subscribeCanvasThreads, subscribeCanvasPending, subscribeCanvasRefresh } from './webPanesApi'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
it('routes canvas changes from the existing daemon socket to mounted subscribers', async () => {
  const sockets: EventTarget[] = []
  vi.stubGlobal('WebSocket', class extends EventTarget { constructor() { super(); sockets.push(this) } close() {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ revision: 1, sessions: [], windows: [], panes: [], ports: [] }) })))
  const receive = vi.fn(), changed = vi.fn(), unsubscribe = subscribeCanvasChanges(changed)
  const hook = renderHook(() => useDaemon('owner', false, receive))
  await waitFor(() => expect(sockets).toHaveLength(1))
  const change = { type: 'canvas_changed', artifactId: '0123456789abcdef', changed: ['Settings.html'] }
  act(() => sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify(change) })))
  expect(changed).toHaveBeenCalledWith(change)
  expect(receive).not.toHaveBeenCalledWith(change)
  const threads = vi.fn(), pending = vi.fn()
  const unthreads = subscribeCanvasThreads(threads), unpending = subscribeCanvasPending(pending)
  act(() => {
    sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'canvas_threads_changed', webPaneId: 'w-12345678' }) }))
    sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'canvas_pending_changed', webPaneId: 'w-12345678' }) }))
  })
  expect(threads).toHaveBeenCalledExactlyOnceWith('w-12345678')
  expect(pending).toHaveBeenCalledExactlyOnceWith('w-12345678')
  const spotlight = vi.fn(), unspotlight = subscribeCanvasSpotlights(spotlight)
  spotlight.mockClear()
  const message = { type: 'web_panes', webPanes: [], spotlightRequests: { 'w-12345678': { id: 'sr-12345678', label: 'Row', requestedAt: 1 } } }
  act(() => sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })))
  expect(spotlight).toHaveBeenCalledExactlyOnceWith(message.spotlightRequests)
  expect(receive).toHaveBeenCalledWith(message)
  unspotlight(); publishCanvasSpotlights({})
  const refreshed = vi.fn(), unrefresh = subscribeCanvasRefresh(refreshed)
  act(() => sockets[0].dispatchEvent(new Event('open')))
  expect(refreshed).toHaveBeenCalledOnce()
  unrefresh()
  unthreads(); unpending()
  unsubscribe()
  act(() => sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify(change) })))
  expect(changed).toHaveBeenCalledOnce()
  hook.unmount()
})

it('keeps applying daemon messages while another component renders without end', async () => {
  const sockets: EventTarget[] = []
  vi.stubGlobal('WebSocket', class extends EventTarget { constructor() { super(); sockets.push(this) } close() {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ revision: 1, sessions: [], windows: [], panes: [], ports: [] }) })))
  // React warns about the loop below in development; it is the point of the test.
  const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
  const starved = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ['Date'] })
  let spin: (on: boolean) => void = () => {}
  // Sets state on every commit, like an effect whose dependency changes each render.
  function Spinner() {
    const [on, setOn] = useState(false)
    const [, setCount] = useState(0)
    spin = setOn
    useEffect(() => { if (on) setCount((count) => count + 1) })
    return null
  }
  function Harness() {
    const [seen, setSeen] = useState<string[]>([])
    useDaemon('owner', false, (message) => { if (message.type === 'error') setSeen((current) => [...current, message.code]) })
    return <><Spinner /><p data-testid="seen">{seen.join(',')}</p></>
  }
  const view = render(<Harness />)
  await waitFor(() => expect(sockets).toHaveLength(1))
  const deliver = (code: string) => sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', code, message: code }) }))
  const reactAct = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const actEnvironment = reactAct.IS_REACT_ACT_ENVIRONMENT
  reactAct.IS_REACT_ACT_ENVIRONMENT = false
  try {
    spin(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    deliver('first')
    await new Promise((resolve) => setTimeout(resolve, 200))
    // Held back while the loop runs.
    expect(view.getByTestId('seen').textContent).toBe('')
    vi.setSystemTime(Date.now() + TRANSITION_STARVED_MS)
    deliver('second')
    await waitFor(() => expect(view.getByTestId('seen').textContent).toBe('second'))
    expect(starved).toHaveBeenCalledOnce()
    spin(false)
    // Once the loop stops, the held-back message lands in its place.
    await waitFor(() => expect(view.getByTestId('seen').textContent).toBe('first,second'))
  } finally {
    spin(false)
    reactAct.IS_REACT_ACT_ENVIRONMENT = actEnvironment
    vi.useRealTimers()
    warn.mockRestore()
    starved.mockRestore()
  }
  view.unmount()
})

it('catches up after a stall while messages keep arriving faster than the app renders', async () => {
  const sockets: EventTarget[] = []
  vi.stubGlobal('WebSocket', class extends EventTarget { constructor() { super(); sockets.push(this) } close() {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ revision: 1, sessions: [], windows: [], panes: [], ports: [] }) })))
  const starved = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ['Date'] })
  let updaterRuns = 0
  let seen: number[] = []
  function Harness() {
    const [codes, setCodes] = useState<number[]>([])
    useDaemon('owner', false, (message) => {
      if (message.type === 'error') setCodes((current) => { updaterRuns++; return [...current, Number(message.code)] })
    })
    seen = codes
    // The app's render cost, longer than the gap between messages.
    const end = performance.now() + 60
    while (performance.now() < end) { /* busy */ }
    return null
  }
  const view = render(<Harness />)
  await waitFor(() => expect(sockets).toHaveLength(1))
  const reactAct = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const actEnvironment = reactAct.IS_REACT_ACT_ENVIRONMENT
  reactAct.IS_REACT_ACT_ENVIRONMENT = false
  let sent = 0
  const deliver = () => {
    const code = String(sent++)
    sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', code, message: code }) }))
  }
  // A worker keeps sending while the page is busy, as the daemon does; a timer here would slow down with it.
  let worker: Worker | undefined
  try {
    await new Promise((resolve) => setTimeout(resolve, 200))
    deliver()
    vi.setSystemTime(Date.now() + TRANSITION_STARVED_MS)
    deliver()
    worker = new Worker("const { parentPort } = require('node:worker_threads'); setInterval(() => parentPort.postMessage(0), 25)", { eval: true })
    worker.on('message', deliver)
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    await worker.terminate()
    expect(starved).toHaveBeenCalled()
    await waitFor(() => expect(seen).toHaveLength(sent))
    expect(seen).toEqual(Array.from({ length: sent }, (_, index) => index))
    expect(sent).toBeGreaterThan(30)
    // Replaying the whole backlog on every render ran each update many times over.
    expect(updaterRuns).toBeLessThan(sent * 3)
  } finally {
    await worker?.terminate()
    reactAct.IS_REACT_ACT_ENVIRONMENT = actEnvironment
    vi.useRealTimers()
    starved.mockRestore()
  }
  view.unmount()
}, 15_000)

it('passes terminal output through without rendering the app', async () => {
  const sockets: EventTarget[] = []
  vi.stubGlobal('WebSocket', class extends EventTarget { constructor() { super(); sockets.push(this) } close() {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ revision: 1, sessions: [], windows: [], panes: [], ports: [] }) })))
  const received: string[] = []
  let renders = 0
  function Harness() {
    renders++
    useDaemon('owner', false, (message) => { received.push(message.type) })
    return null
  }
  render(<Harness />)
  await waitFor(() => expect(sockets).toHaveLength(1))
  await waitFor(() => expect(received).toContain('snapshot'))
  await act(async () => {})
  const before = renders
  received.length = 0
  await act(async () => {
    for (const type of ['pane_data', 'pane_reset'] as const) {
      sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, paneId: '%1', data: '', revision: 1, cols: 80, rows: 24 }) }))
    }
  })
  expect(received).toEqual(['pane_data', 'pane_reset'])
  expect(renders).toBe(before)
})

it('drops message types the caller does not handle before they render it', async () => {
  const sockets: EventTarget[] = []
  vi.stubGlobal('WebSocket', class extends EventTarget { constructor() { super(); sockets.push(this) } close() {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ revision: 1, sessions: [], windows: [], panes: [], ports: [] }) })))
  const received: string[] = []
  let renders = 0
  function Harness() {
    renders++
    useDaemon('owner', false, (message) => { received.push(message.type) }, new Set(['error']))
    return null
  }
  render(<Harness />)
  await waitFor(() => expect(sockets).toHaveLength(1))
  // The snapshot fetched on connect is delivered outside the socket.
  await waitFor(() => expect(received).toContain('snapshot'))
  await act(async () => {})
  const before = renders
  received.length = 0
  await act(async () => {
    sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'pane_activity', paneId: '%1' }) }))
  })
  expect(received).toEqual([])
  expect(renders).toBe(before)
  await act(async () => {
    sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', code: 'x', message: 'x' }) }))
  })
  expect(received).toEqual(['error'])
})
