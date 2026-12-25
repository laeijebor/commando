import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { PairingRequestAuth } from '../pairing-auth.js'
import { PairingRegistry, requestMatchesBearer } from '../pairing.js'
import { ControlHub, type ControlHubOptions } from './hub.js'
import { ControlSettingsStore } from './settings.js'

const OWNER = 'owner-token'
const HOOK = 'hook-token'
const cleanup: Array<() => unknown> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

type Received = { data: Buffer; binary: boolean }

/** A socket that remembers what arrived, so a test can't miss an early message. */
class Peer {
  readonly received: Received[] = []
  readonly closed: Promise<{ code: number; reason: string }>
  private readonly events = new EventEmitter()
  constructor(readonly socket: WebSocket) {
    socket.on('error', () => {})
    socket.on('message', (data, binary) => { this.received.push({ data: data as Buffer, binary }); this.events.emit('message') })
    this.closed = new Promise((resolve) => socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })))
  }
  async open(): Promise<this> {
    if (this.socket.readyState !== WebSocket.OPEN) await new Promise<void>((resolve, reject) => { this.socket.once('open', () => resolve()); this.socket.once('error', reject) })
    return this
  }
  /** The message with this index, waiting for it if need be. */
  async message(index: number): Promise<Received> {
    while (this.received.length <= index) await new Promise((resolve) => this.events.once('message', resolve))
    return this.received[index]
  }
  async json(index: number): Promise<Record<string, unknown>> { return JSON.parse((await this.message(index)).data.toString()) as Record<string, unknown> }
}

/** Stands in for the macOS app: a control socket, and one more per session it is asked to open. */
class FakeHelper {
  readonly sessions: Peer[] = []
  readonly commands: Array<Record<string, unknown>> = []
  alive = true
  private readonly events = new EventEmitter()
  constructor(readonly control: Peer, readonly port: number, readonly options: { pid: number; version: string; dials: boolean; quits: boolean }) {
    control.socket.on('message', (data) => {
      const command = JSON.parse((data as Buffer).toString()) as Record<string, unknown>
      this.commands.push(command)
      if (command.type === 'open' && options.dials) this.sessions.push(connect(port, `/control-host/ws?session=${String(command.session)}`, HOOK))
      if (command.type === 'quit' && options.quits) this.crash()
      this.events.emit('command')
    })
  }
  status(change: { session?: boolean; permissions?: { screenRecording: boolean; accessibility: boolean } } = {}): void {
    this.control.socket.send(JSON.stringify({ type: 'status', version: this.options.version, pid: this.options.pid, permissions: { screenRecording: true, accessibility: false }, session: false, ...change }))
  }
  async command(index: number): Promise<Record<string, unknown>> {
    while (this.commands.length <= index) await new Promise((resolve) => this.events.once('command', resolve))
    return this.commands[index]
  }
  async session(index = 0): Promise<Peer> {
    await vi.waitFor(() => expect(this.sessions.length).toBeGreaterThan(index), { timeout: 5_000 })
    return this.sessions[index].open()
  }
  crash(): void {
    this.alive = false
    this.control.socket.terminate()
    for (const session of this.sessions) session.socket.terminate()
  }
}

function connect(port: number, path: string, token?: string): Peer {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, perMessageDeflate: false })
  cleanup.push(() => socket.terminate())
  return new Peer(socket)
}

async function setup(options: Partial<Pick<ControlHubOptions, 'platform' | 'startTimeoutMs' | 'heartbeatMs' | 'quitTimeoutMs'>> & {
  installed?: boolean; launch?: () => Promise<void>; dials?: boolean; quits?: boolean; helperVersion?: string
  /** A launched helper finds windows to put back. */
  owes?: boolean
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'commando-control-hub-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const pairing = new PairingRegistry(join(directory, 'paired.json'))
  const pairingAuth = new PairingRequestAuth(pairing)
  const settings = new ControlSettingsStore(join(directory, 'control.json'))
  settings.update({ enabled: true })
  const helpers: FakeHelper[] = []
  const state = { installed: options.installed ?? true, version: '1' as string | null }
  const signals: Array<[number, string]> = []
  /** Every time the daemon asked whether a helper's process still exists. */
  const checks: number[] = []
  const connections = new Set<Socket>()
  let port = 0
  const startHelper = async (version = options.helperVersion ?? state.version ?? '1', owes = false) => {
    const helper = new FakeHelper(await connect(port, '/control-host/ws', HOOK).open(), port, { pid: 1000 + helpers.length, version, dials: options.dials ?? true, quits: options.quits ?? true })
    helpers.push(helper)
    helper.status({ session: owes })
    return helper
  }
  const launch = vi.fn(options.launch ?? (async () => { await startHelper(undefined, options.owes) }))
  const hub = new ControlHub({
    app: { installed: () => state.installed, installedVersion: () => state.installed ? state.version : null, launch },
    settings,
    authorize: async (request, url) => requestMatchesBearer(request, url, (token) => token === OWNER) || pairingAuth.authorize(request, url),
    authorizeHelper: (request, url) => requestMatchesBearer(request, url, (token) => token === HOOK) ? 'ok' : 'unauthorized',
    deviceName: (request) => pairing.list().find((device) => device.id === pairingAuth.deviceId(request))?.deviceName,
    reject: (socket, status, reason) => { socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) },
    platform: options.platform ?? 'darwin',
    startTimeoutMs: options.startTimeoutMs ?? 10_000,
    heartbeatMs: options.heartbeatMs,
    quitTimeoutMs: options.quitTimeoutMs ?? 200,
    log: () => {},
    kill: (pid, signal) => {
      const helper = helpers.find((entry) => entry.options.pid === pid)
      if (!helper?.alive) throw new Error('ESRCH')
      if (signal === 0) checks.push(pid)
      else { signals.push([pid, signal]); helper.crash() }
    },
  })
  const server: Server = createServer((_request, response) => { response.writeHead(404); response.end() })
  server.on('connection', (socket) => { connections.add(socket) })
  server.on('upgrade', (request, socket, head) => {
    void hub.upgrade(request, socket, head, new URL(request.url ?? '/', 'http://127.0.0.1')).then((handled) => { if (!handled) socket.destroy() })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  cleanup.push(() => new Promise<void>((resolve) => { hub.close(); for (const socket of connections) socket.destroy(); server.close(() => resolve()) }))
  const viewer = (token: string | undefined = OWNER, path = '/ws/control') => connect(port, path, token)
  return { hub, pairing, settings, helpers, launch, state, signals, checks, port, viewer, startHelper }
}

/** A phone connected through a running helper. */
async function live(options: Parameters<typeof setup>[0] = {}) {
  const daemon = await setup(options)
  const helper = await daemon.startHelper()
  await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(true))
  const phone = await daemon.viewer().open()
  return { ...daemon, helper, phone, host: await helper.session() }
}

const hello = (deviceName: string) => JSON.stringify({ t: 'hello', version: 1, deviceName, codecs: ['hevc'] })

describe('pairing a phone with the helper', () => {
  it('launches the helper once, says so, and delivers what the phone sent meanwhile in order', async () => {
    const { hub, viewer, launch, helpers } = await setup()
    expect(hub.status()).toEqual({ supported: true, enabled: true, helper: { installed: true, running: false, version: '1' }, permissions: null, session: null })
    const phone = await viewer().open()
    phone.socket.send(hello('Leo’s Duo'))
    phone.socket.send('{"t":"viewport","width":669}')
    phone.socket.send(Buffer.from([1, 2, 3]))
    expect(await phone.json(0)).toEqual({ t: 'notice', level: 'info', code: 'host.starting', message: 'Starting remote control on the Mac' })
    await vi.waitFor(() => expect(helpers).toHaveLength(1))
    const host = await helpers[0].session()
    expect((await host.message(0)).data.toString()).toBe(hello('Leo’s Duo'))
    expect((await host.message(1))).toEqual({ data: Buffer.from('{"t":"viewport","width":669}'), binary: false })
    expect(await host.message(2)).toEqual({ data: Buffer.from([1, 2, 3]), binary: true })
    expect(launch).toHaveBeenCalledTimes(1)
    expect(await helpers[0].command(0)).toMatchObject({ type: 'open', session: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    expect(hub.status()).toMatchObject({ helper: { running: true }, permissions: { screenRecording: true, accessibility: false }, session: { deviceName: 'Leo’s Duo', startedAt: expect.any(Number) } })
  })

  it('pipes text and binary both ways byte for byte, up to large keyframes and clipboards', async () => {
    const { phone, host } = await live()
    const keyframe = Buffer.alloc(12 * 1024 * 1024, 0xa7)
    keyframe.writeUInt32BE(0xdeadbeef, keyframe.length - 4)
    const clipboard = JSON.stringify({ t: 'setClipboard', image: 'A'.repeat(11 * 1024 * 1024) })
    host.socket.send(keyframe)
    host.socket.send('{"t":"pong","v":1} é😀')
    phone.socket.send(clipboard)
    phone.socket.send(Buffer.alloc(0))
    const frame = await phone.message(0)
    expect(frame.binary).toBe(true)
    expect(frame.data.equals(keyframe)).toBe(true)
    expect(await phone.message(1)).toEqual({ data: Buffer.from('{"t":"pong","v":1} é😀'), binary: false })
    const pasted = await host.message(0)
    expect(pasted.binary).toBe(false)
    expect(pasted.data.toString() === clipboard).toBe(true)
    expect(await host.message(1)).toEqual({ data: Buffer.alloc(0), binary: true })
  })

  it('stops reading from the helper while the phone is behind, and loses nothing', async () => {
    const { phone, host } = await live()
    phone.socket.pause()
    const frame = Buffer.alloc(1024 * 1024, 1)
    let sent = 0
    for (let index = 0; index < 60; index++) host.socket.send(frame, () => { sent += 1 })
    // The daemon and the kernel hold a few megabytes; the rest has to wait in the helper.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(sent).toBeLessThan(40)
    phone.socket.resume()
    await phone.message(59)
    expect(phone.received.every(({ data }) => data.equals(frame))).toBe(true)
  })

  it('hands the Mac to a new phone and tells the old one', async () => {
    const { hub, phone, host, helper, viewer, launch } = await live()
    helper.status({ session: true })
    const next = await viewer().open()
    expect(await phone.closed).toEqual({ code: 4409, reason: 'Another device took over' })
    expect((await host.closed).code).toBe(4409)
    const nextHost = await helper.session(1)
    next.socket.send('hi')
    expect((await nextHost.message(0)).data.toString()).toBe('hi')
    expect(helper.commands.map((command) => command.type)).toEqual(['open', 'open'])
    expect(helper.commands[0].session).not.toBe(helper.commands[1].session)
    expect(host.received).toEqual([])
    expect(launch).not.toHaveBeenCalled()
    expect(hub.status().session).not.toBeNull()
  })

  it('lets a phone take back its own session, but not one another device has taken over', async () => {
    const { helper, viewer } = await live()
    const phone = (query: string) => viewer(OWNER, `/ws/control?${query}`)
    const first = await phone('client=iphone').open()
    await helper.session(1)
    const again = await phone('client=iphone&resume=1').open()
    expect((await first.closed).code).toBe(4409)
    await helper.session(2)
    const tablet = await phone('client=ipad').open()
    expect((await again.closed).code).toBe(4409)
    const host = await helper.session(3)
    expect(await phone('client=iphone&resume=1').closed).toEqual({ code: 4409, reason: 'Another device took over' })
    tablet.socket.send('still here')
    expect((await host.message(0)).data.toString()).toBe('still here')
    // Nobody holds it any more, so there is nothing to ask.
    tablet.socket.close(1000)
    await host.closed
    await phone('client=iphone&resume=1').open()
    await helper.session(4)
  })

  it('passes close codes on in both directions', async () => {
    const first = await live()
    first.phone.socket.close(1000, 'done')
    expect(await first.host.closed).toEqual({ code: 1000, reason: 'done' })
    await vi.waitFor(() => expect(first.hub.status().session).toBeNull())

    const second = await live()
    second.host.socket.close(4410, 'Ended on the Mac')
    expect(await second.phone.closed).toEqual({ code: 4410, reason: 'Ended on the Mac' })

    const dropped = await live()
    dropped.phone.socket.terminate()
    expect((await dropped.host.closed).code).toBe(1001)
  })

  it('notices a phone that went away without closing', async () => {
    const { hub, phone, host } = await live({ heartbeatMs: 50 })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(hub.status().session).not.toBeNull()
    // A paused client neither reads nor answers pings, like a phone out of range.
    phone.socket.pause()
    expect((await host.closed).code).toBe(1001)
    expect(hub.status().session).toBeNull()
  })
})

describe('when the helper is not there', () => {
  it('refuses at once when it is not installed, or this is not a Mac', async () => {
    const missing = await setup({ installed: false })
    expect(await missing.viewer().closed).toEqual({ code: 4503, reason: 'The remote control app is not installed on this Mac. Update Commando there to install it.' })
    expect(missing.launch).not.toHaveBeenCalled()
    const linux = await setup({ platform: 'linux' })
    expect(await linux.viewer().closed).toEqual({ code: 4503, reason: 'Remote control needs Commando to run on a Mac' })
    expect(linux.hub.status().supported).toBe(false)
  })

  it('gives the reason when macOS cannot open it, and when it never connects', async () => {
    const broken = await setup({ launch: async () => { throw new Error('macOS could not open the remote control app') } })
    expect(await broken.viewer().closed).toEqual({ code: 4503, reason: 'macOS could not open the remote control app' })
    const silent = await setup({ launch: async () => {}, startTimeoutMs: 100 })
    expect(await silent.viewer().closed).toEqual({ code: 4503, reason: 'The remote control app on the Mac did not start. Try again.' })
    expect(silent.hub.status().session).toBeNull()
  })

  it('replaces a helper that ignores the session', async () => {
    const daemon = await setup({ dials: false, quits: false, startTimeoutMs: 300 })
    const helper = await daemon.startHelper()
    await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(true))
    expect(await daemon.viewer().closed).toEqual({ code: 4503, reason: 'The remote control app on the Mac did not answer. Try again.' })
    await vi.waitFor(() => expect(daemon.signals).toEqual([[helper.options.pid, 'SIGTERM']]))
    await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(false))
    await daemon.viewer().open()
    await vi.waitFor(() => expect(daemon.launch).toHaveBeenCalledTimes(1))
  })

  it('closes the phone with 4500 when the helper dies during a session', async () => {
    const { hub, helper, phone } = await live()
    helper.crash()
    expect(await phone.closed).toEqual({ code: 4500, reason: 'Remote control stopped unexpectedly on the Mac' })
    await vi.waitFor(() => expect(hub.status()).toMatchObject({ helper: { running: false }, permissions: null, session: null }))
  })

  it('starts it again when it dies between being asked and dialling in', async () => {
    const daemon = await setup({ dials: false })
    const helper = await daemon.startHelper()
    await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(true))
    await daemon.viewer().open()
    await helper.command(0)
    helper.crash()
    await vi.waitFor(() => expect(daemon.helpers).toHaveLength(2))
    expect(await daemon.helpers[1].command(0)).toEqual(helper.commands[0])
  })

  /** Has the daemon know that the helper has the Mac set up for a phone. */
  async function busy(daemon: Awaited<ReturnType<typeof live>>): Promise<void> {
    daemon.helper.status({ session: true, permissions: { screenRecording: true, accessibility: true } })
    await vi.waitFor(() => expect(daemon.hub.status().permissions).toEqual({ screenRecording: true, accessibility: true }))
  }

  it('starts one that died during a session again, once, so windows are put back', async () => {
    const daemon = await live()
    await busy(daemon)
    daemon.helper.crash()
    await vi.waitFor(() => expect(daemon.helpers).toHaveLength(2))
    await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(true))
    // The new one has no session, so its end is nothing to recover from.
    daemon.helpers[1].crash()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(daemon.launch).toHaveBeenCalledTimes(1)
  })

  it('does not start a second one when only the connection dropped', async () => {
    const daemon = await live()
    await busy(daemon)
    daemon.helper.control.socket.terminate()
    await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(false))
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(daemon.launch).not.toHaveBeenCalled()
  })

  it('puts windows back with a new one, and quits that, when turning control off had to kill it', async () => {
    const daemon = await live({ quits: false })
    await busy(daemon)
    daemon.hub.setEnabled(false)
    await vi.waitFor(() => expect(daemon.helpers).toHaveLength(2))
    expect(daemon.signals[0]).toEqual([1000, 'SIGTERM'])
    expect(await daemon.helpers[1].command(0)).toEqual({ type: 'quit' })
  })

  it('lets the new one wait for the unlock while control is off, and quits it once windows are back', async () => {
    const daemon = await live({ quits: false, owes: true })
    await busy(daemon)
    daemon.hub.setEnabled(false)
    await vi.waitFor(() => expect(daemon.helpers).toHaveLength(2))
    // Longer than a helper gets to quit.
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(daemon.helpers[1].commands).toEqual([])
    daemon.helpers[1].status()
    expect(await daemon.helpers[1].command(0)).toEqual({ type: 'quit' })
    expect(daemon.launch).toHaveBeenCalledTimes(1)
  })

  it('does not quit the new one either when control is turned off while it waits', async () => {
    const daemon = await live({ quits: false, owes: true })
    await busy(daemon)
    daemon.helper.crash()
    await vi.waitFor(() => expect(daemon.helpers).toHaveLength(2))
    await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(true))
    daemon.hub.setEnabled(false)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(daemon.signals).toEqual([])
    daemon.helpers[1].status()
    expect(await daemon.helpers[1].command(0)).toEqual({ type: 'quit' })
  })

  it('starts only one new helper, also when that one goes away with windows left', async () => {
    const daemon = await live({ owes: true })
    await busy(daemon)
    daemon.helper.crash()
    await vi.waitFor(() => expect(daemon.helpers).toHaveLength(2))
    await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(true))
    daemon.helpers[1].crash()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(daemon.launch).toHaveBeenCalledTimes(1)
  })

  it('leaves the Mac alone when the daemon itself is stopping', async () => {
    const daemon = await live()
    await busy(daemon)
    daemon.checks.length = 0
    daemon.hub.close()
    await new Promise((resolve) => setTimeout(resolve, 300))
    // Not even waiting for it to exit: that would hold up the restart.
    expect(daemon.checks).toEqual([])
    daemon.helper.crash()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(daemon.launch).not.toHaveBeenCalled()
  })

  it('swaps an idle helper for the installed version, but never during a session', async () => {
    const { hub, phone, helper, state, helpers, viewer } = await live()
    helper.status({ session: true })
    state.version = '2'
    hub.status()
    expect(helper.commands.map((command) => command.type)).toEqual(['open'])
    phone.socket.close(1000)
    await vi.waitFor(() => expect(hub.status().session).toBeNull())
    // Still putting windows back: left alone until it says it is done.
    expect(helper.commands).toHaveLength(1)
    helper.status({ session: false })
    expect(await helper.command(1)).toEqual({ type: 'quit' })
    await viewer().open()
    await vi.waitFor(() => expect(helpers).toHaveLength(2))
    expect(hub.status().helper.version).toBe('2')
  })

  it('leaves a development helper alone whatever is installed', async () => {
    const daemon = await setup({ helperVersion: 'dev' })
    const helper = await daemon.startHelper()
    await vi.waitFor(() => expect(daemon.hub.status().helper).toEqual({ installed: true, running: true, version: 'dev' }))
    expect(helper.commands).toEqual([])
  })
})

describe('from the Mac', () => {
  it('disconnects the phone and has the helper restore at once', async () => {
    const { hub, phone, host } = await live()
    hub.disconnect()
    expect(await phone.closed).toEqual({ code: 4410, reason: 'Disconnected on the Mac' })
    expect(await host.json(0)).toEqual({ t: 'bye' })
    expect((await host.closed).code).toBe(4410)
    expect(hub.status().session).toBeNull()
    expect(() => hub.disconnect()).not.toThrow()
  })

  it('turning it off ends the session, stops the helper and refuses phones until it is on again', async () => {
    const { hub, phone, helper, viewer, settings } = await live()
    hub.setEnabled(false)
    expect((await phone.closed).code).toBe(4403)
    expect(await helper.command(1)).toEqual({ type: 'quit' })
    expect(await viewer().closed).toEqual({ code: 4403, reason: 'Remote control is turned off on the Mac' })
    expect(settings.enabled).toBe(false)
    hub.setEnabled(true)
    const again = await viewer().open()
    expect((await again.json(0)).code).toBe('host.starting')
  })

  it('starts the helper to ask for a macOS permission', async () => {
    const { hub, helpers, launch } = await setup()
    await hub.requestPermission('screenRecording')
    expect(launch).toHaveBeenCalledTimes(1)
    expect(await helpers[0].command(0)).toEqual({ type: 'request-permission', kind: 'screenRecording' })
    helpers[0].status({ permissions: { screenRecording: true, accessibility: true } })
    await vi.waitFor(() => expect(hub.status().permissions).toEqual({ screenRecording: true, accessibility: true }))
  })
})

describe('who may connect', () => {
  const rejection = (peer: Peer) => new Promise<number | undefined>((resolve) => { peer.socket.on('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode) }) })

  it('needs the owner or a paired device for the phone socket, and the hook token for the helper sockets', async () => {
    const { viewer } = await setup()
    expect(await rejection(viewer(''))).toBe(401)
    expect(await rejection(viewer('wrong'))).toBe(401)
    expect(await rejection(viewer(HOOK))).toBe(401)
    expect(await rejection(viewer(OWNER, '/control-host/ws'))).toBe(401)
    expect(await rejection(viewer('', '/control-host/ws?session=x'))).toBe(401)
  })

  it('closes a helper socket for a session that does not exist', async () => {
    const { viewer } = await setup()
    expect((await viewer(HOOK, '/control-host/ws?session=nope').closed).code).toBe(1008)
  })

  it('shows a paired device by its name and drops its session when it is revoked', async () => {
    const daemon = await setup()
    const helper = await daemon.startHelper()
    await vi.waitFor(() => expect(daemon.hub.status().helper.running).toBe(true))
    const { deviceId, token } = await daemon.pairing.claim({ code: daemon.pairing.createCode().code, deviceName: 'Kitchen iPad', platform: 'ios' }, 'Mac')
    const phone = await daemon.viewer(token).open()
    phone.socket.send(hello('iPad'))
    const host = await helper.session()
    expect(daemon.hub.status().session?.deviceName).toBe('Kitchen iPad')
    await daemon.pairing.revoke(deviceId)
    expect((await phone.closed).code).toBe(1006)
    expect((await host.closed).code).toBe(1001)
    expect(daemon.hub.status().session).toBeNull()
    expect(await rejection(daemon.viewer(token))).toBe(401)
  })
})

it('tells the phone to reconnect when the daemon restarts, and lets go of the helper without quitting it', async () => {
  const { hub, helper, phone, host } = await live()
  hub.close()
  expect(await phone.closed).toEqual({ code: 1012, reason: 'Commando is restarting' })
  expect((await host.closed).code).toBe(1012)
  await helper.control.closed
  expect(helper.commands.map((command) => command.type)).toEqual(['open'])
})
