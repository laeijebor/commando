import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  MAX_PASTE_BYTES,
  type CommandoSnapshot,
  type LayoutSpec,
  type SpecialKey,
} from '../shared/protocol.js'
import {
  PANE_FORMAT,
  PANE_IDENTITY_DISCOVERY_FORMAT,
  SESSION_FORMAT,
  WINDOW_FORMAT,
  orphanedShellSessions,
  parsePaneProcesses,
  parsePaneIdentityDiscovery,
  parseTmuxSnapshot,
} from './tmux-parsers.js'
import { OpenPortScanner } from './open-ports.js'
import type { OpenPortTarget, TerminatedSessionPorts } from './open-ports.js'
import {
  TmuxControllerPool,
  type PaneSeedCapture,
  type TmuxControllerHandlers,
} from './tmux-control.js'
import { TmuxResizeLeaseManager } from './tmux-resize-lease.js'
import { TMUX_PANE_TARGET_OPTION, TmuxPaneTargets } from './tmux-pane-targets.js'
import { TmuxPaneIdentityStore } from './tmux-pane-identity-store.js'

const DISCOVERY_TIMEOUT_MS = 1_500
const DISCOVERY_BUFFER_BYTES = 4 * 1024 * 1024
const SOCKET_NAME = /^[A-Za-z0-9._-]{1,128}$/
const PANE_ID = /^%\d+$/
const PASTE_BUFFER_NAME = /^[A-Za-z0-9._-]{1,128}$/

type CommandOptions = {
  timeout: number
  maxBuffer: number
}

export class TmuxCommandError extends Error {
  readonly code: string | number | undefined
  readonly stderr: string

  constructor(message: string, code: string | number | undefined, stderr: string) {
    super(message)
    this.name = 'TmuxCommandError'
    this.code = code
    this.stderr = stderr
  }
}

function runTmux(
  args: readonly string[],
  options: CommandOptions,
  input?: Buffer,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const process = execFile(
      'tmux',
      [...args],
      {
        encoding: 'utf8',
        maxBuffer: options.maxBuffer,
        shell: false,
        timeout: options.timeout,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new TmuxCommandError(
              error.killed ? 'tmux command timed out' : 'tmux command failed',
              error.code ?? undefined,
              stderr.slice(0, 2_000),
            ),
          )
          return
        }
        resolve(stdout)
      },
    )
    if (input !== undefined) {
      if (!process.stdin) {
        process.kill()
        reject(new Error('tmux command stdin is unavailable'))
        return
      }
      process.stdin.on('error', () => undefined)
      process.stdin.end(input)
    }
  })
}

export function pasteBufferCommands(paneId: string, bufferName: string) {
  if (!PANE_ID.test(paneId)) throw new Error('Invalid tmux pane id')
  if (!PASTE_BUFFER_NAME.test(bufferName)) throw new Error('Invalid tmux paste buffer name')
  return {
    load: ['load-buffer', '-b', bufferName, '-'],
    paste: ['paste-buffer', '-p', '-d', '-b', bufferName, '-t', paneId],
    cleanup: ['delete-buffer', '-b', bufferName],
  }
}

function isNoServer(error: unknown): boolean {
  return (
    error instanceof TmuxCommandError &&
    /(?:no server running|failed to connect to server|no sessions)/i.test(error.stderr)
  )
}

function configuredSocketArgs(): string[] {
  const socketPath = process.env.COMMANDO_TMUX_SOCKET_PATH
  const socketName = process.env.COMMANDO_TMUX_SOCKET_NAME
  if (socketPath && socketName) {
    throw new Error('Set only one of COMMANDO_TMUX_SOCKET_PATH or COMMANDO_TMUX_SOCKET_NAME')
  }
  if (socketPath) {
    if (!socketPath.startsWith('/') || socketPath.includes('\0')) {
      throw new Error('COMMANDO_TMUX_SOCKET_PATH must be an absolute path')
    }
    return ['-S', socketPath]
  }
  if (socketName) {
    if (!SOCKET_NAME.test(socketName)) {
      throw new Error('COMMANDO_TMUX_SOCKET_NAME contains unsupported characters')
    }
    return ['-L', socketName]
  }
  return []
}

export class TmuxClient {
  private readonly socketArgs = configuredSocketArgs()
  private readonly controllers = new TmuxControllerPool(this.socketArgs)
  private readonly openPorts: OpenPortScanner
  private readonly paneIdentities = new TmuxPaneIdentityStore()
  private discoveredServerId: string | null = null
  /** Terminal-tab shell pane -> the pane it belongs to, from the latest discovery. */
  private shellAnchors = new Map<string, { paneId: string; sessionId: string }>()
  private readonly persistPaneTarget = (paneId: string, value: string) =>
    this.run(
      ['set-option', '-p', '-t', paneId, TMUX_PANE_TARGET_OPTION, value],
      { timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: 64 * 1024 },
    ).then(() => undefined)
  private readonly paneTargets = new TmuxPaneTargets(this.persistPaneTarget)
  private readonly resizeLeases = new TmuxResizeLeaseManager((args) =>
    this.run(args, { timeout: 3_000, maxBuffer: 64 * 1024 }),
  )

  constructor(protectedPorts: Iterable<number> = []) {
    this.openPorts = new OpenPortScanner(protectedPorts)
  }

  private run(
    args: readonly string[],
    options: CommandOptions,
    input?: Buffer,
  ): Promise<string> {
    return runTmux([...this.socketArgs, ...args], options, input)
  }

  async discover(revision: number, capturedAt = Date.now()): Promise<CommandoSnapshot> {
    try {
      const [sessions, windows, paneDiscovery] = await Promise.all([
        this.run(['list-sessions', '-F', SESSION_FORMAT], {
          timeout: DISCOVERY_TIMEOUT_MS,
          maxBuffer: DISCOVERY_BUFFER_BYTES,
        }),
        this.run(['list-windows', '-a', '-F', WINDOW_FORMAT], {
          timeout: DISCOVERY_TIMEOUT_MS,
          maxBuffer: DISCOVERY_BUFFER_BYTES,
        }),
        this.run(['list-panes', '-a', '-F', PANE_IDENTITY_DISCOVERY_FORMAT], {
          timeout: DISCOVERY_TIMEOUT_MS,
          maxBuffer: DISCOVERY_BUFFER_BYTES,
        }),
      ])
      const { paneOutput: panes, serverId, identities } = parsePaneIdentityDiscovery(paneDiscovery)
      this.discoveredServerId = serverId
      const restored = await this.paneIdentities.restore(serverId, identities, this.persistPaneTarget)
      const targetIds = await this.paneTargets.reconcile(restored)
      await this.paneIdentities.remember(serverId, restored, targetIds)
      const snapshot = parseTmuxSnapshot(sessions, windows, panes, revision, capturedAt, targetIds)
      this.shellAnchors = new Map((snapshot.shells ?? []).flatMap((shell) => {
        const anchor = snapshot.panes.find((pane) => pane.id === shell.anchorPaneId)
        return anchor ? [[shell.pane.id, { paneId: anchor.id, sessionId: anchor.sessionId }] as const] : []
      }))
      for (const sessionId of orphanedShellSessions(sessions, panes)) {
        void this.run(['kill-session', '-t', sessionId], { timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: 64 * 1024 }).catch(() => undefined)
      }
      snapshot.ports = await this.openPorts.scan(this.portProcesses(panes), capturedAt)
      return snapshot
    } catch (error) {
      if (isNoServer(error)) {
        return {
          revision,
          capturedAt,
          sessions: [],
          windows: [],
          panes: [],
          ports: [],
        }
      }
      throw error
    }
  }

  /** A port opened from a pane's Terminal tab belongs to that pane. */
  private portProcesses(paneOutput: string) {
    return parsePaneProcesses(paneOutput).map((process) => ({ ...process, ...this.shellAnchors.get(process.paneId) }))
  }

  async terminatePort(target: OpenPortTarget): Promise<CommandoSnapshot['ports'][number]> {
    const panes = await this.run(['list-panes', '-a', '-F', PANE_FORMAT], {
      timeout: DISCOVERY_TIMEOUT_MS,
      maxBuffer: DISCOVERY_BUFFER_BYTES,
    })
    return this.openPorts.terminatePort(this.portProcesses(panes), target)
  }

  async terminateSessionPorts(
    sessionId: string,
    expectedTargets: OpenPortTarget[],
  ): Promise<TerminatedSessionPorts> {
    const panes = await this.run(['list-panes', '-a', '-F', PANE_FORMAT], {
      timeout: DISCOVERY_TIMEOUT_MS,
      maxBuffer: DISCOVERY_BUFFER_BYTES,
    })
    return this.openPorts.terminateSessionPorts(this.portProcesses(panes), sessionId, expectedTargets)
  }

  /** This daemon's tmux server: its socket and pid, which processes started in its panes carry in TMUX. */
  async tmuxServer(): Promise<{ socketPath: string; serverPid: number } | null> {
    try {
      const line = (await this.run(['list-sessions', '-F', '#{pid}|#{socket_path}'], { timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: DISCOVERY_BUFFER_BYTES })).split('\n', 1)[0]
      const match = /^(\d+)\|(\/.+)$/.exec(line ?? '')
      return match ? { serverPid: Number(match[1]), socketPath: match[2] } : null
    } catch (error) {
      if (isNoServer(error)) return null
      throw error
    }
  }

  setControllerHandlers(handlers: TmuxControllerHandlers): void {
    this.controllers.setHandlers(handlers)
  }

  /** The tmux server (`pid:start_time`) seen by the latest discovery; it changes when tmux restarts. */
  get serverId(): string | null {
    return this.discoveredServerId
  }

  setRequiredSessions(sessionIds: ReadonlySet<string>): void {
    this.controllers.setRequiredSessions(sessionIds)
  }

  capturePane(sessionId: string, paneId: string): Promise<Buffer> {
    return this.controllers.capturePane(sessionId, paneId)
  }

  async paneCurrentCommand(paneId: string): Promise<string> {
    if (!PANE_ID.test(paneId)) throw new Error('Invalid tmux pane id')
    const command = await this.run(
      ['display-message', '-p', '-t', paneId, '#{pane_current_command}'],
      { timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: 64 * 1024 },
    )
    return command.trim()
  }

  /** Whether a terminal outside Commando (any client not in control mode) is attached to the pane's session. */
  async terminalAttached(paneId: string): Promise<boolean> {
    if (!PANE_ID.test(paneId)) throw new Error('Invalid tmux pane id')
    const modes = await this.run(['list-clients', '-t', paneId, '-F', '#{client_control_mode}'], { timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: 64 * 1024 })
    return modes.split('\n').some((mode) => mode.trim() === '0')
  }

  /** The pane's cursor line, up to the cursor and after it. */
  async promptLine(paneId: string): Promise<{ line: string; rest: string }> {
    if (!PANE_ID.test(paneId)) throw new Error('Invalid tmux pane id')
    const options = { timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: 64 * 1024 }
    const [x, y] = (await this.run(['display-message', '-p', '-t', paneId, '#{cursor_x} #{cursor_y}'], options)).trim().split(' ').map(Number)
    if (!Number.isInteger(x) || !Number.isInteger(y)) throw new Error('tmux did not report the cursor')
    const line = await this.run(['capture-pane', '-p', '-t', paneId, '-S', String(y), '-E', String(y)], options)
    const row = line.replace(/\n$/, '')
    return { line: row.slice(0, x), rest: row.slice(x) }
  }

  /** The pane's last lines, wrapped lines joined, as plain text. */
  async paneTail(paneId: string, lines = 40): Promise<string> {
    if (!PANE_ID.test(paneId)) throw new Error('Invalid tmux pane id')
    return this.run(['capture-pane', '-p', '-J', '-t', paneId, '-S', String(-lines)], { timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: 256 * 1024 })
  }

  capturePaneSeed(
    sessionId: string,
    paneId: string,
    deliver: (capture: PaneSeedCapture) => void | Promise<void>,
  ): Promise<PaneSeedCapture> {
    return this.controllers.capturePaneSeed(sessionId, paneId, deliver)
  }

  sendText(sessionId: string, paneId: string, data: string): Promise<void> {
    return this.controllers.sendText(sessionId, paneId, data)
  }

  sendBytes(sessionId: string, paneId: string, bytes: Uint8Array): Promise<void> {
    return this.controllers.sendBytes(sessionId, paneId, bytes)
  }

  sendKey(sessionId: string, paneId: string, key: SpecialKey): Promise<void> {
    return this.controllers.sendKey(sessionId, paneId, key)
  }

  resizePane(ownerId: string, paneId: string, cols: number, rows: number): Promise<boolean> {
    return this.resizeLeases.resize(ownerId, paneId, cols, rows)
  }

  applyWindowLayout(
    ownerId: string,
    windowId: string,
    spec: LayoutSpec,
  ): Promise<boolean> {
    return this.resizeLeases.applyLayout(ownerId, windowId, spec)
  }

  setWindowLayout(windowId: string, spec: LayoutSpec): Promise<boolean> {
    return this.resizeLeases.setLayout(windowId, spec)
  }

  releasePaneResize(ownerId: string, expectedPaneId?: string): Promise<boolean> {
    return this.resizeLeases.release(ownerId, expectedPaneId)
  }

  releaseWindowPaneResizes(windowId: string): Promise<boolean> {
    return this.resizeLeases.releaseWindowForAll(windowId)
  }

  releaseAllPaneResizes(): Promise<void> {
    return this.resizeLeases.releaseAll()
  }

  async pasteText(paneId: string, data: string): Promise<void> {
    const input = Buffer.from(data, 'utf8')
    if (input.length === 0 || input.length > MAX_PASTE_BYTES || data.includes('\0')) {
      throw new Error('Invalid tmux paste data')
    }

    const commands = pasteBufferCommands(paneId, `commando-paste-${randomUUID()}`)
    const options = { timeout: 3_000, maxBuffer: 64 * 1024 }
    await this.run(commands.load, options, input)
    try {
      await this.run(commands.paste, options)
    } catch (error) {
      await this.run(commands.cleanup, options).catch(() => undefined)
      throw error
    }
  }

  close(): void {
    this.controllers.close()
  }
}
