import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** `open` only hands the app to macOS, so it returns at once unless something is wrong. */
const OPEN_TIMEOUT_MS = 10_000

export function defaultControlHelperPath(): string {
  return process.env.COMMANDO_CONTROL_HOST_APP ?? join(homedir(), '.commando', 'apps', 'Commando Control Host.app')
}

export type HelperSpawn = (command: string, args: string[]) => ChildProcess

/**
 * The helper app on disk. It is its own app, opened through macOS rather than run as the daemon's
 * child, so Screen Recording and Accessibility are granted to it and not to Node or a terminal.
 */
export class ControlHelperApp {
  private readonly path: string
  private readonly spawner: HelperSpawn

  constructor(private readonly options: { port: number; tokenFile: string; path?: string; spawn?: HelperSpawn }) {
    this.path = options.path ?? defaultControlHelperPath()
    this.spawner = options.spawn ?? ((command, args) => spawn(command, args, { stdio: 'ignore', detached: true }))
  }

  installed(): boolean { return existsSync(this.path) }

  /** The build number, which the running helper reports too; null when not installed or not a bundle. */
  installedVersion(): string | null {
    try {
      const plist = readFileSync(join(this.path, 'Contents', 'Info.plist'), 'utf8')
      return /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1].trim() ?? null
    } catch { return null }
  }

  /** Resolves once macOS has accepted the launch; the helper then connects by itself. */
  launch(): Promise<void> {
    const args = ['--port', String(this.options.port), '--token-file', this.options.tokenFile]
    // A bare executable (development) runs directly and uses the macOS permissions of whatever started the daemon.
    const bundle = this.path.endsWith('.app')
    const child = bundle ? this.spawner('/usr/bin/open', ['-g', '-n', this.path, '--args', ...args]) : this.spawner(this.path, args)
    child.unref()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('macOS did not open the remote control app')), OPEN_TIMEOUT_MS)
      const settle = (error?: Error) => { clearTimeout(timer); if (error) reject(error); else resolve() }
      child.once('error', (error) => settle(new Error(`The remote control app could not be started: ${error.message}`)))
      if (bundle) child.once('exit', (code) => settle(code === 0 ? undefined : new Error('macOS could not open the remote control app')))
      else child.once('spawn', () => settle())
    })
  }
}
