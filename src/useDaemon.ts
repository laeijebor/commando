import { publishBoardRefresh } from './boardsApi'
import { useHost } from './HostContext'
import { daemonWebSocketUrl } from './hostPaths'
import { startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'

import { publishCanvasSpotlights, publishCanvasChange, publishGuideStateChanged, publishCanvasThreadsChanged, publishCanvasPendingChanged, publishCanvasRefresh } from './webPanesApi'
import type { ClientMessage, CommandoSnapshot, ServerMessage } from '../shared/protocol'

export type ConnectionPhase =
  | 'signed-out'
  | 'loading-snapshot'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'unauthorized'

export type ConnectionState = {
  phase: ConnectionPhase
  detail: string
  attempt: number
  retryAt?: number
  /** Which credential failed: this Mac's owner login, or the saved host token. */
  authSource?: 'local' | 'host'
}

/** React renders a transition held back by input this long without yielding; longer means nothing will let it through. */
export const TRANSITION_STARVED_MS = 5_000

/** The gap left after each direct batch, in which React can run the transitions that are waiting. */
export const DIRECT_BATCH_GAP_MS = 100

/** Terminal bytes go straight to the terminal sinks and never set React state, so they must not render the app. */
const SINK_ONLY_MESSAGES: ReadonlySet<ServerMessage['type']> = new Set(['pane_data', 'pane_reset'])

const INITIAL_CONNECTION: ConnectionState = {
  phase: 'signed-out',
  detail: 'Sign in required',
  attempt: 0,
}

function isSnapshot(value: unknown): value is CommandoSnapshot {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<CommandoSnapshot>
  return (
    typeof candidate.revision === 'number' &&
    Array.isArray(candidate.sessions) &&
    Array.isArray(candidate.windows) &&
    Array.isArray(candidate.panes) &&
    Array.isArray(candidate.ports)
  )
}

function snapshotFromResponse(value: unknown): CommandoSnapshot | null {
  if (isSnapshot(value)) return value
  if (value && typeof value === 'object' && 'snapshot' in value) {
    const nested = (value as { snapshot: unknown }).snapshot
    return isSnapshot(nested) ? nested : null
  }
  return null
}

export function useDaemon(
  token: string,
  sessionAuthenticated: boolean,
  onMessage: (message: ServerMessage) => void,
  /** The message types onMessage acts on; others are dropped before they can render the caller. */
  handles?: ReadonlySet<ServerMessage['type']>,
) {
  const { activeHost, local, daemonFetch } = useHost()
  const [connection, setConnection] = useState<ConnectionState>(INITIAL_CONNECTION)
  const socketRef = useRef<WebSocket | null>(null)
  const receiveMessage = useEffectEvent(onMessage)
  // Daemon updates are applied as transitions, which wait for every normal-priority render. A
  // component that renders without end (an effect that sets state on every commit) holds them
  // all back while it runs: answered asks, chat and briefs would stay as they were. So count
  // what has committed, and once none has for a while, apply messages directly until it catches up.
  //
  // Direct updates are normal-priority themselves, and React replays every update queued behind a
  // waiting transition on each render. One render per message would keep the transitions waiting
  // for as long as messages arrive, with each render slower than the last. So messages are held
  // and applied in batches, with a gap after each one commits for the transitions to finish.
  const [committedTransition, setCommittedTransition] = useState(0)
  const transitions = useRef({ sent: 0, waitingSince: 0, warned: false })
  const direct = useRef({ held: [] as (() => void)[], batches: 0, busy: false, release: () => {} })
  useLayoutEffect(() => {
    const current = transitions.current
    current.waitingSince = committedTransition === current.sent ? 0 : Date.now()
    if (!current.waitingSince) current.warned = false
    // Caught up: what is still held goes first, so messages keep their order.
    if (!current.waitingSince) direct.current.release()
  }, [committedTransition])
  const [committedDirect, setCommittedDirect] = useState(0)
  useEffect(() => {
    if (!committedDirect) return
    const timer = window.setTimeout(() => {
      direct.current.busy = false
      direct.current.release()
    }, DIRECT_BATCH_GAP_MS)
    return () => window.clearTimeout(timer)
  }, [committedDirect])

  useEffect(() => {
    if (!token && !sessionAuthenticated) {
      socketRef.current = null
      setConnection(INITIAL_CONNECTION)
      return
    }

    const applyAsTransition = (apply: () => void) => {
      const pending = transitions.current
      // Daemon updates re-render most of the app. As a transition that render yields to
      // input, so a keystroke is not stuck behind it; typing restarts it once the key lands.
      // startTransition swallows errors from its callback, so catch them inside it.
      pending.waitingSince ||= Date.now()
      const sent = ++pending.sent
      startTransition(() => {
        setCommittedTransition(sent)
        apply()
      })
    }
    const batches = direct.current
    batches.release = () => {
      if (!batches.held.length) return
      const starved = transitions.current.waitingSince !== 0
      if (starved && batches.busy) return
      const held = batches.held.splice(0)
      const applyHeld = () => { for (const apply of held) apply() }
      if (!starved) {
        applyAsTransition(applyHeld)
        return
      }
      batches.busy = true
      setCommittedDirect(++batches.batches)
      applyHeld()
    }

    let cancelled = false
    let reconnectTimer: number | undefined
    let attempt = 0
    const abortController = new AbortController()

    const authFailure = async (response: Response): Promise<'local' | 'host' | null> => {
      if (response.ok) return null
      if (!local) {
        const body = await response.clone().json().catch(() => ({})) as { code?: string }
        if (body.code === 'host_unauthorized') return 'host'
        if (body.code === 'unauthorized') return 'local'
      }
      // Upstream 401/403 responses are normalized by the proxy. An unlabelled
      // rejection therefore requires refreshing this Mac's owner credentials.
      return response.status === 401 || response.status === 403 ? 'local' : null
    }
    const rejectAuth = (authSource: 'local' | 'host') => {
      if (cancelled) return
      setConnection({
        phase: 'unauthorized', authSource, attempt,
        detail: authSource === 'local' ? 'This Mac requires a new owner login or daemon token' : 'The remote host rejected its saved token',
      })
    }

    const connect = (isReconnect: boolean) => {
      if (cancelled) return

      setConnection({
        phase: isReconnect ? 'reconnecting' : 'connecting',
        detail: isReconnect ? `Reconnecting to ${local ? 'local' : 'remote'} daemon (attempt ${attempt})` : 'Opening live channel',
        attempt,
      })

      const socket = new WebSocket(daemonWebSocketUrl(activeHost, token))
      socketRef.current = socket

      socket.addEventListener('open', () => {
        if (cancelled) return
        attempt = 0
        if (local) publishCanvasRefresh()
        publishBoardRefresh(activeHost)
        setConnection({
          phase: 'live',
          detail: local ? 'Authenticated local stream' : 'Authenticated remote stream',
          attempt: 0,
        })
      })

      const ignoreMalformed = () => setConnection((current) => ({
        ...current,
        detail: 'Live, but ignored a malformed daemon message',
      }))
      socket.addEventListener('message', (event) => {
        if (cancelled || typeof event.data !== 'string') return
        try {
          const message = JSON.parse(event.data) as ServerMessage
          if (!local && (message.type.startsWith('canvas_') || message.type === 'guide_state_changed' || message.type === 'session_ides')) return
          if (message.type === 'canvas_pending_changed') publishCanvasPendingChanged(message.webPaneId)
          else if (message.type === 'canvas_threads_changed') publishCanvasThreadsChanged(message.webPaneId)
          else if (message.type === 'canvas_changed') publishCanvasChange(message)
          else if (message.type === 'guide_state_changed') publishGuideStateChanged(message)
          else {
            if (local && message.type === 'web_panes') publishCanvasSpotlights(message.spotlightRequests ?? {})
            if (handles && !handles.has(message.type)) return
            const apply = () => {
              try {
                receiveMessage(message)
              } catch {
                ignoreMalformed()
              }
            }
            const pending = transitions.current
            if (SINK_ONLY_MESSAGES.has(message.type)) {
              apply()
            } else if (batches.held.length || (pending.waitingSince && Date.now() - pending.waitingSince >= TRANSITION_STARVED_MS)) {
              // Something is keeping React busy; say so once, so it can be found.
              if (!pending.warned) console.warn(`Commando: daemon updates were held back for ${TRANSITION_STARVED_MS / 1000}s, probably by a component that keeps re-rendering. Applying them directly until it settles.`)
              pending.warned = true
              batches.held.push(apply)
              batches.release()
            } else {
              applyAsTransition(apply)
            }
          }
        } catch {
          ignoreMalformed()
        }
      })

      socket.addEventListener('close', (event) => {
        if (cancelled) return
        if (socketRef.current === socket) socketRef.current = null

        const authClose = event.code === 4401 || event.code === 4403
        if (local && authClose) {
          rejectAuth('local')
          return
        }
        if (!local) {
          setConnection({ phase: 'reconnecting', detail: 'Checking the closed remote stream', attempt })
        }

        const assessAndReconnect = async () => {
          if (event.code === 1006 || !local) {
            try {
              const response = await daemonFetch('/api/health', {
                credentials: 'same-origin',
                headers: token ? { Authorization: `Bearer ${token}` } : undefined,
                signal: abortController.signal,
              })
              const healthAuth = await authFailure(response)
              if (cancelled) return
              if (healthAuth) { rejectAuth(healthAuth); return }
              if (!local && response.ok) {
                // Health may be public on the hub. Probe a protected route too:
                // the browser cannot expose the body of a rejected WS upgrade.
                const protectedResponse = await daemonFetch('/api/snapshot', {
                  credentials: 'same-origin',
                  headers: token ? { Authorization: `Bearer ${token}` } : undefined,
                  signal: abortController.signal,
                })
                const snapshotAuth = await authFailure(protectedResponse)
                if (cancelled) return
                if (snapshotAuth) { rejectAuth(snapshotAuth); return }
                if (protectedResponse.ok && authClose) { rejectAuth('host'); return }
              }
            } catch {
              // Unreachable probes cannot identify a bad credential; retry the stream.
            }
          }

          if (cancelled) return
          attempt += 1
          const delay = Math.min(500 * 2 ** Math.min(attempt - 1, 5), 15_000)
          const retryAt = Date.now() + delay
          setConnection({
            phase: 'reconnecting',
            detail:
              event.code === 1008
                ? 'The daemon closed the stream because of a policy violation'
                : `Stream closed${event.reason ? `: ${event.reason}` : ''}`,
            attempt,
            retryAt,
          })
          reconnectTimer = window.setTimeout(() => connect(true), delay)
        }
        void assessAndReconnect()
      })
    }

    const hydrate = async () => {
      setConnection({
        phase: 'loading-snapshot',
        detail: 'Authenticating snapshot request',
        attempt: 0,
      })

      try {
        const response = await daemonFetch('/api/snapshot', {
          credentials: 'same-origin',
          headers: {
            Accept: 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          signal: abortController.signal,
        })

        if (cancelled) return
        const snapshotAuth = await authFailure(response)
        if (cancelled) return
        if (snapshotAuth) { rejectAuth(snapshotAuth); return }
        if (!response.ok) throw new Error(`Snapshot request returned ${response.status}`)

        const snapshot = snapshotFromResponse(await response.json())
        if (cancelled) return
        if (!snapshot) throw new Error('Snapshot response did not match the protocol')
        receiveMessage({ type: 'snapshot', snapshot })
        connect(false)
      } catch (error) {
        if (cancelled || abortController.signal.aborted) return
        setConnection({
          phase: local ? 'connecting' : 'reconnecting',
          detail: error instanceof Error ? error.message : 'Snapshot request failed',
          attempt: 0,
        })
        if (local) connect(false)
        else reconnectTimer = window.setTimeout(() => void hydrate(), 5_000)
      }
    }

    void hydrate()

    return () => {
      cancelled = true
      batches.held = []
      abortController.abort()
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
      const socket = socketRef.current
      socketRef.current = null
      socket?.close(1000, 'Client reset')
    }
  }, [sessionAuthenticated, token, activeHost, daemonFetch, local])

  const send = useCallback((message: ClientMessage) => {
    const socket = socketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    socket.send(JSON.stringify(message))
    return true
  }, [])

  return { connection, send }
}
