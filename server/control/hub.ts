import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import type { ControlPermissionKind, ControlPermissions, ControlStatus } from '../../shared/control.js'
import type { ControlHelperApp } from './helper-app.js'
import type { ControlSettingsStore } from './settings.js'

export const CONTROL_VIEWER_PATH = '/ws/control'
export const CONTROL_HELPER_PATH = '/control-host/ws'

/** `ControlProtocol.CloseCode` in packages/control-kit, plus the standard codes used here. */
export const CONTROL_CLOSE = {
  goingAway: 1001, noSession: 1008, restarting: 1012,
  disabled: 4403, takenOver: 4409, endedOnMac: 4410, helperFailed: 4500, helperUnavailable: 4503,
} as const

/** Fits a 5K keyframe and an 8 MB clipboard image as base64. */
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024
/** Reading from one side stops while more than this waits to be sent to the other. */
const BACKLOG_HIGH_BYTES = 4 * 1024 * 1024
const BACKLOG_LOW_BYTES = 1024 * 1024
const START_TIMEOUT_MS = 12_000
const HEARTBEAT_MS = 2_500
const MISSED_HEARTBEATS = 3
/** An idle helper quits at once; one with a session first puts every window back, for which it gives itself 10 s. */
const QUIT_TIMEOUT_MS = 12_000
/** What a helper run straight from its build folder reports; it isn't the installed app, so it can't be outdated. */
const DEVELOPMENT_VERSION = 'dev'
const NOT_A_MAC = 'Remote control needs Commando to run on a Mac'
const NOT_INSTALLED = 'The remote control app is not installed on this Mac. Update Commando there to install it.'

type Close = { code: number; reason: string }
type Helper = {
  socket: WebSocket
  version: string
  pid: number
  permissions: ControlPermissions
  /** It has a session, or windows it still has to put back. */
  busy: boolean
  stopping: boolean
  /** Started only to put windows back; no phone has used it. */
  recovering?: boolean
}
type Session = {
  id: string
  /** Which phone app holds it, kept across that app's own reconnects. */
  client: string | undefined
  viewer: WebSocket
  /** The helper's socket for this session, once it has dialled in. */
  helper?: WebSocket
  /** What the phone sent before the helper dialled in. */
  queue: Array<{ data: Buffer; binary: boolean }>
  deviceName: string | undefined
  startedAt: number
  deadline: NodeJS.Timeout
  heartbeat: NodeJS.Timeout
  ended: boolean
}

export type ControlHubOptions = {
  app: Pick<ControlHelperApp, 'installed' | 'installedVersion' | 'launch'>
  settings: ControlSettingsStore
  /** The same check as the main browser socket: the owner or a paired device. */
  authorize: (request: IncomingMessage, url: URL) => Promise<boolean>
  /** Loopback and the hook token, as for the other local helpers. */
  authorizeHelper: (request: IncomingMessage, url: URL) => 'ok' | 'forbidden' | 'unauthorized'
  /** The name a paired device was given, if the request comes from one. */
  deviceName: (request: IncomingMessage) => string | undefined
  reject: (socket: Duplex, status: number, reason: string) => void
  platform?: NodeJS.Platform
  startTimeoutMs?: number
  heartbeatMs?: number
  quitTimeoutMs?: number
  /** `process.kill`; signal 0 asks whether the process exists. */
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void
  log?: (message: string) => void
}

/**
 * Joins one phone to the helper app that shares this Mac's screen. The phone's socket and the socket
 * the helper opens for that session are piped into each other untouched; the helper's other socket
 * (`status`, `open`, `quit`) tells the daemon whether it runs and what macOS allows it to do.
 */
export class ControlHub {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false })
  private readonly startTimeoutMs: number
  private helper: Helper | undefined
  private session: Session | undefined
  private closed = false
  private starting: Promise<Helper> | undefined
  private stopping: Promise<void> | undefined
  private helperArrived: ((helper: Helper) => void) | undefined

  constructor(private readonly options: ControlHubOptions) {
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
  }

  // ---- State, for Settings ----

  status(): ControlStatus {
    // Settings and the release script ask after an update, which makes it the moment to notice one.
    this.stopIdleHelper()
    const { app, settings } = this.options
    return {
      supported: this.supported,
      enabled: settings.enabled,
      helper: { installed: app.installed(), running: this.helper !== undefined, version: this.helper?.version ?? app.installedVersion() },
      permissions: this.helper?.permissions ?? null,
      session: this.session ? { deviceName: this.session.deviceName ?? 'Phone', startedAt: this.session.startedAt } : null,
    }
  }

  setEnabled(enabled: boolean): void {
    this.options.settings.update({ enabled })
    if (enabled) return
    this.leave({ code: CONTROL_CLOSE.disabled, reason: 'Remote control was turned off on the Mac' })
    // One that only waits to put windows back has no phone, and nothing would do that after it.
    if (this.helper?.recovering) this.stopIdleHelper()
    else if (this.helper) void this.stop(this.helper)
  }

  /** Ends the session from the Mac; the helper puts everything back at once. */
  disconnect(): void {
    this.leave({ code: CONTROL_CLOSE.endedOnMac, reason: 'Disconnected on the Mac' })
  }

  /** Has the helper make macOS show its prompt, starting the helper first when needed. */
  async requestPermission(kind: ControlPermissionKind): Promise<void> {
    if (!this.supported) throw new Error(NOT_A_MAC)
    const helper = await this.readyHelper()
    helper.socket.send(JSON.stringify({ type: 'request-permission', kind }))
  }

  close(): void {
    this.closed = true
    if (this.session) this.end(this.session, { code: CONTROL_CLOSE.restarting, reason: 'Commando is restarting' })
    // The helper outlives the daemon for a while and connects to the next one.
    this.helper?.socket.terminate()
    // A phone that has gone would otherwise hold up the shutdown until its closing handshake times out.
    setTimeout(() => { for (const socket of this.server.clients) socket.terminate() }, 1_000).unref()
    this.server.close()
  }

  // ---- Sockets ----

  /** Takes over the upgrade for remote control's two paths; false for any other path. */
  async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, url: URL): Promise<boolean> {
    if (url.pathname === CONTROL_VIEWER_PATH) {
      if (!(await this.options.authorize(request, url))) { this.options.reject(socket, 401, 'Unauthorized'); return true }
      this.server.handleUpgrade(request, socket, head, (viewer) => this.connectViewer(viewer, request, url))
      return true
    }
    if (url.pathname === CONTROL_HELPER_PATH) {
      const access = this.options.authorizeHelper(request, url)
      if (access !== 'ok') {
        if (access === 'forbidden') this.options.reject(socket, 403, 'Forbidden')
        else this.options.reject(socket, 401, 'Unauthorized')
        return true
      }
      const sessionId = url.searchParams.get('session')
      this.server.handleUpgrade(request, socket, head, (helper) => {
        if (sessionId === null) this.connectHelper(helper)
        else this.attachHelper(helper, sessionId)
      })
      return true
    }
    return false
  }

  // ---- The phone ----

  private connectViewer(viewer: WebSocket, request: IncomingMessage, url: URL): void {
    viewer.on('error', () => { /* a close event follows */ })
    const { app, settings } = this.options
    const client = url.searchParams.get('client') ?? undefined
    // A phone that reconnects by itself must not push out the one that took over meanwhile; its user can still choose to.
    const resumesElsewhere = url.searchParams.get('resume') === '1' && this.session !== undefined && this.session.client !== client
    const refusal: Close | undefined = !this.supported ? { code: CONTROL_CLOSE.helperUnavailable, reason: NOT_A_MAC }
      : !settings.enabled ? { code: CONTROL_CLOSE.disabled, reason: 'Remote control is turned off on the Mac' }
      : !this.helper && !app.installed() ? { code: CONTROL_CLOSE.helperUnavailable, reason: NOT_INSTALLED }
      : resumesElsewhere ? { code: CONTROL_CLOSE.takenOver, reason: 'Another device took over' }
      : undefined
    if (refusal) { closeSocket(viewer, refusal); return }

    // The helper keeps its display for whoever comes next, so the new phone continues where the old one was.
    if (this.session) this.end(this.session, { code: CONTROL_CLOSE.takenOver, reason: 'Another device took over' })
    this.stopIdleHelper()
    const session: Session = {
      id: randomUUID(), client, viewer, queue: [], deviceName: this.options.deviceName(request), startedAt: Date.now(), ended: false,
      deadline: setTimeout(() => this.startTimedOut(session), this.startTimeoutMs),
      heartbeat: this.watch(viewer, request.socket),
    }
    this.session = session
    this.log(`phone connected${session.deviceName ? `: ${session.deviceName}` : ''}`)
    viewer.on('message', (data, binary) => this.fromViewer(session, data as Buffer, binary))
    viewer.on('close', (code, reason) => this.end(session, undefined, code === 1006
      ? { code: CONTROL_CLOSE.goingAway, reason: 'The phone lost its connection' } : { code, reason: reason.toString() }))
    if (!this.helper || this.helper.stopping) {
      viewer.send(JSON.stringify({ t: 'notice', level: 'info', code: 'host.starting', message: 'Starting remote control on the Mac' }))
    }
    void this.open(session)
  }

  private fromViewer(session: Session, data: Buffer, binary: boolean): void {
    if (session.ended) return
    // Only the name is read, for Settings; a paired device already has the one its owner gave it.
    if (!session.deviceName && !binary) session.deviceName = helloDeviceName(data)
    if (session.helper) { forward(session.viewer, session.helper, data, binary); return }
    session.queue.push({ data, binary })
    if (session.queue.reduce((bytes, entry) => bytes + entry.data.length, 0) > BACKLOG_HIGH_BYTES) session.viewer.pause()
  }

  /** A phone that left without closing (out of range, app suspended) answers no pings and sends nothing. */
  private watch(viewer: WebSocket, connection: Socket): NodeJS.Timeout {
    let received = connection.bytesRead
    let missed = 0
    const timer = setInterval(() => {
      missed = connection.bytesRead !== received || viewer.isPaused ? 0 : missed + 1
      received = connection.bytesRead
      if (missed >= MISSED_HEARTBEATS) viewer.terminate()
      else viewer.ping()
    }, this.options.heartbeatMs ?? HEARTBEAT_MS)
    timer.unref()
    return timer
  }

  /** Asks the helper to dial in for this session, starting it first when it isn't running. */
  private async open(session: Session): Promise<void> {
    try {
      const { socket } = await this.readyHelper()
      if (!session.ended) socket.send(JSON.stringify({ type: 'open', session: session.id, deviceName: session.deviceName ?? 'Phone' }))
    } catch (error) {
      this.end(session, { code: CONTROL_CLOSE.helperUnavailable, reason: (error as Error).message })
    }
  }

  private startTimedOut(session: Session): void {
    this.end(session, { code: CONTROL_CLOSE.helperUnavailable, reason: `The remote control app on the Mac did not ${this.helper ? 'answer' : 'start'}. Try again.` })
    // It runs but ignored `open`: only a fresh one can help the next attempt.
    if (this.helper) void this.stop(this.helper)
  }

  // ---- The helper ----

  /** The helper's own socket. It counts as running from its first status, which says who it is. */
  private connectHelper(socket: WebSocket): void {
    let helper: Helper | undefined
    socket.on('error', () => { /* a close event follows */ })
    socket.on('message', (data) => {
      const status = helperStatus(data as Buffer)
      if (!status) return
      if (helper) { Object.assign(helper, status) }
      else {
        // One helper runs per port, so an earlier socket is a connection it has given up on.
        this.helper?.socket.terminate()
        helper = this.helper = { socket, stopping: false, ...status }
      }
      this.stopIdleHelper()
      if (!helper.stopping) this.helperArrived?.(helper)
    })
    socket.on('close', () => { if (helper) this.lost(helper) })
  }

  private lost(helper: Helper): void {
    if (this.helper !== helper) return
    this.helper = undefined
    // It went away between `open` and dialling in: start it again within the same deadline.
    if (!helper.stopping && this.session && !this.session.helper) void this.open(this.session)
    else if (helper.busy && !helper.recovering) void this.recover(helper)
  }

  /**
   * A helper that is gone in the middle of a session left windows where the phone had them, and only
   * a new one puts them back, first thing. Only once: whatever ended the first may end this one too.
   */
  private async recover(helper: Helper): Promise<void> {
    // The next daemon takes over from here; waiting would only hold up this one's exit.
    if (this.closed) return
    // When only its connection dropped it comes back by itself.
    if (!await this.exited(helper) || this.closed || this.helper) return
    try {
      const fresh = await this.readyHelper()
      if (this.session) return
      fresh.recovering = true
      this.stopIdleHelper()
    } catch (error) {
      this.log(`the helper could not be started to put windows back: ${(error as Error).message}`)
    }
  }

  /** The socket the helper opens for one session. */
  private attachHelper(helper: WebSocket, sessionId: string): void {
    helper.on('error', () => { /* a close event follows */ })
    const session = this.session
    if (!session || session.id !== sessionId || session.helper) {
      closeSocket(helper, { code: CONTROL_CLOSE.noSession, reason: 'No such session' })
      return
    }
    clearTimeout(session.deadline)
    session.helper = helper
    if (this.helper) this.helper.recovering = false
    helper.on('message', (data, binary) => { if (!session.ended) forward(helper, session.viewer, data as Buffer, binary) })
    helper.on('close', (code, reason) => this.end(session, code === 1006
      ? { code: CONTROL_CLOSE.helperFailed, reason: 'Remote control stopped unexpectedly on the Mac' } : { code, reason: reason.toString() }))
    for (const { data, binary } of session.queue) helper.send(data, { binary })
    session.queue = []
    session.viewer.resume()
  }

  /** The connected helper, started when needed. Rejects with a reason fit to show on the phone. */
  private readyHelper(): Promise<Helper> {
    if (this.helper && !this.helper.stopping) return Promise.resolve(this.helper)
    this.starting ??= this.startHelper().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async startHelper(): Promise<Helper> {
    // Only one helper can run per port, so an outgoing one has to be gone first.
    await this.stopping
    if (!this.options.app.installed()) throw new Error(NOT_INSTALLED)
    let timer: NodeJS.Timeout | undefined
    const arrived = new Promise<Helper>((resolve, reject) => {
      this.helperArrived = resolve
      timer = setTimeout(() => reject(new Error('The remote control app on the Mac did not start. Try again.')), this.startTimeoutMs)
    })
    try {
      // A failed launch says why; a good one is only over once the helper has connected.
      return await Promise.race([arrived, this.options.app.launch().then(() => arrived)])
    } finally {
      clearTimeout(timer)
      this.helperArrived = undefined
    }
  }

  /**
   * After an update the old helper keeps running; the next session should get the new one. And one
   * that was started to put windows back has nothing left to do while remote control is off. A busy
   * helper is left alone: windows may have to wait until someone unlocks the Mac.
   */
  private stopIdleHelper(): void {
    const helper = this.helper
    if (!helper || helper.busy || this.session) return
    if (helper.recovering && !this.options.settings.enabled) { void this.stop(helper); return }
    const installed = this.options.app.installedVersion()
    if (installed !== null && installed !== helper.version && helper.version !== DEVELOPMENT_VERSION) void this.stop(helper)
  }

  /** Asks the helper to quit, which first restores the Mac, and ends its process if it doesn't. */
  private async stop(helper: Helper): Promise<void> {
    if (helper.stopping) return
    helper.stopping = true
    helper.socket.send(JSON.stringify({ type: 'quit' }))
    this.stopping = (async () => {
      for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        if (await this.exited(helper)) break
        this.log(`the helper (pid ${helper.pid}) did not quit; sending ${signal}`)
        try { this.kill(helper.pid, signal) } catch { break }
      }
      helper.socket.terminate()
      this.lost(helper)
    })()
    await this.stopping
  }

  private async exited(helper: Helper): Promise<boolean> {
    const until = Date.now() + (this.options.quitTimeoutMs ?? QUIT_TIMEOUT_MS)
    while (Date.now() < until) {
      try { this.kill(helper.pid, 0) } catch { return true }
      await delay(50)
    }
    return false
  }

  private kill(pid: number, signal: NodeJS.Signals | 0): void {
    if (this.options.kill) this.options.kill(pid, signal)
    else process.kill(pid, signal)
  }

  // ---- Ending ----

  /** Ends the session on purpose from this side: `bye` has the helper restore the Mac without waiting for a reconnect. */
  private leave(close: Close): void {
    const session = this.session
    if (!session) return
    session.helper?.send(JSON.stringify({ t: 'bye' }))
    this.end(session, close)
  }

  /** Closes whichever sides are still open. The helper's side gets the same code unless `helperClose` differs. */
  private end(session: Session, viewerClose: Close | undefined, helperClose = viewerClose): void {
    if (session.ended) return
    session.ended = true
    clearTimeout(session.deadline)
    clearInterval(session.heartbeat)
    session.queue = []
    if (this.session === session) this.session = undefined
    const { code, reason } = viewerClose ?? helperClose ?? { code: 1005, reason: '' }
    this.log(`${session.deviceName ?? 'phone'} left after ${Math.round((Date.now() - session.startedAt) / 1000)} s (${code}${reason ? ` ${reason}` : ''})`)
    if (viewerClose) closeSocket(session.viewer, viewerClose)
    if (session.helper && helperClose) closeSocket(session.helper, helperClose)
    this.stopIdleHelper()
  }

  private log(message: string): void {
    if (this.options.log) this.options.log(message)
    else console.log(`[control] ${message}`)
  }

  private get supported(): boolean { return (this.options.platform ?? process.platform) === 'darwin' }
}

/** Passes one message on, and stops reading from `source` while `target` can't keep up. */
function forward(source: WebSocket, target: WebSocket, data: Buffer, binary: boolean): void {
  target.send(data, { binary }, () => {
    if (source.isPaused && target.bufferedAmount <= BACKLOG_LOW_BYTES) source.resume()
  })
  if (target.bufferedAmount > BACKLOG_HIGH_BYTES) source.pause()
}

function closeSocket(socket: WebSocket, { code, reason }: Close): void {
  // A paused socket would never see the other side's half of the closing handshake.
  socket.resume()
  // 1005 means "closed without a code" and may not be sent; anything else a peer sent is valid to pass on.
  if (code === 1005) socket.close()
  else socket.close(code, closeReason(reason))
}

/** A close reason holds at most 123 bytes of UTF-8. */
function closeReason(reason: string): string {
  if (Buffer.byteLength(reason) <= 123) return reason
  let short = ''
  for (const character of reason) {
    if (Buffer.byteLength(short + character) > 120) break
    short += character
  }
  return `${short}…`
}

function helloDeviceName(data: Buffer): string | undefined {
  if (data.length > 64 * 1024) return undefined
  try {
    const message = JSON.parse(data.toString()) as { t?: unknown; deviceName?: unknown } | null
    if (message?.t !== 'hello' || typeof message.deviceName !== 'string') return undefined
    return message.deviceName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) || undefined
  } catch { return undefined }
}

function helperStatus(data: Buffer): Omit<Helper, 'socket' | 'stopping'> | undefined {
  try {
    const message = JSON.parse(data.toString()) as { type?: unknown; version?: unknown; pid?: unknown; permissions?: Partial<ControlPermissions>; session?: unknown } | null
    if (message?.type !== 'status' || typeof message.version !== 'string' || !Number.isSafeInteger(message.pid) || (message.pid as number) <= 1) return undefined
    return {
      version: message.version, pid: message.pid as number, busy: message.session === true,
      permissions: { screenRecording: message.permissions?.screenRecording === true, accessibility: message.permissions?.accessibility === true },
    }
  } catch { return undefined }
}
