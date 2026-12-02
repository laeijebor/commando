import { execFile, spawn } from 'node:child_process'
import { closeSync, openSync, watch, type FSWatcher } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ReleaseCommit, ReleaseStatus } from '../shared/protocol.js'

const execFileAsync = promisify(execFile)

const POLL_MS = 60_000
const WATCH_DEBOUNCE_MS = 500
const STAGE_POLL_MS = 2_000
const MAX_COMMITS = 10
const LOG_TAIL_LINES = 20
// tee in desktop-release.sh may still be writing when bash exits.
const LOG_SETTLE_MS = 300

/** What `vite build` writes to `dist/build.json` (see vite.config.ts). */
export type BuildInfo = { commit: string; appCommit?: string; builtAt?: string }

type Git = (args: string[]) => Promise<string>

export type ReleaseUpdatesOptions = {
  build: BuildInfo
  /** The checkout whose `main` is watched. */
  repo: string
  /** `scripts/desktop-release.sh`; the update runs its `rebuild`. */
  releaseScript: string
  /** Gets everything the update's `rebuild` prints, including errors before it takes its lock. */
  updateLog: string
  branch?: string
  changed: (status: ReleaseStatus) => void
  git?: Git
  runUpdate?: (script: string, repo: string, log: string) => UpdateProcess
  now?: () => number
}

/** The part of a child process an update needs. */
export type UpdateProcess = { once(event: 'exit', listener: (code: number | null) => void): unknown }

/**
 * The environment `desktop-release.sh daemon` exports turns this on. Nothing
 * else does, so `npm run dev`, `desktop:dev` and test daemons never offer
 * updates. The variables are removed from `env` once read: a tmux server this
 * daemon starts would otherwise pass them to every pane, and a test daemon
 * started there could run the real rebuild.
 */
export async function releaseUpdatesFromEnv(
  env: NodeJS.ProcessEnv,
  staticRoot: string,
  changed: (status: ReleaseStatus) => void,
): Promise<ReleaseUpdates | undefined> {
  const { COMMANDO_RELEASE_SCRIPT: releaseScript, COMMANDO_RELEASE_REPO: repoOverride, COMMANDO_RELEASE_LOG_DIR: logDir } = env
  delete env.COMMANDO_RELEASE_SCRIPT
  delete env.COMMANDO_RELEASE_REPO
  delete env.COMMANDO_RELEASE_LOG_DIR
  if (env.NODE_ENV !== 'production' || !releaseScript || !isAbsolute(releaseScript)) return undefined
  const build = await readBuildInfo(join(staticRoot, 'build.json'))
  if (!build) {
    console.warn('[release] dist/build.json is missing or invalid; update checks are off until the next rebuild')
    return undefined
  }
  const repo = repoOverride || resolve(dirname(releaseScript), '..')
  const updateLog = join(logDir || join(env.HOME ?? '', '.commando', 'logs'), 'release-update.log')
  return new ReleaseUpdates({ build, repo, releaseScript, updateLog, changed })
}

export async function readBuildInfo(path: string): Promise<BuildInfo | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!value || typeof value !== 'object') return undefined
    const { commit, appCommit, builtAt } = value as Record<string, unknown>
    if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return undefined
    return {
      commit,
      ...(typeof appCommit === 'string' && /^[0-9a-f]{40}$/.test(appCommit) ? { appCommit } : {}),
      ...(typeof builtAt === 'string' ? { builtAt } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Compares the running release with local `main`, and runs
 * `desktop-release.sh rebuild` when the user asks for the update.
 */
export class ReleaseUpdates {
  private readonly git: Git
  private readonly branch: string
  private readonly now: () => number
  private available: ReleaseStatus['available'] = null
  private update: ReleaseStatus['update'] = null
  private checkedMain: string | undefined
  private checking: Promise<void> | undefined
  private recheck = false
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private stageTimer: ReturnType<typeof setInterval> | undefined
  private watchTimer: ReturnType<typeof setTimeout> | undefined
  private watcher: FSWatcher | undefined

  constructor(private readonly options: ReleaseUpdatesOptions) {
    this.git = options.git ?? (async (args) => (await execFileAsync('git', ['-C', options.repo, ...args])).stdout.trim())
    this.branch = options.branch ?? 'main'
    this.now = options.now ?? Date.now
  }

  status(): ReleaseStatus {
    return { builtCommit: this.options.build.commit, available: this.available, update: this.update }
  }

  async start(): Promise<void> {
    await this.check()
    this.pollTimer = setInterval(() => { void this.check() }, POLL_MS)
    this.pollTimer.unref?.()
    // Promoting next into main rewrites refs/heads/main, so the banner shows within
    // a second. The poll catches anything the watch misses, such as packed refs.
    try {
      const commonDir = resolve(this.options.repo, await this.git(['rev-parse', '--git-common-dir']))
      this.watcher = watch(join(commonDir, 'refs', 'heads'), () => {
        clearTimeout(this.watchTimer)
        this.watchTimer = setTimeout(() => { void this.check() }, WATCH_DEBOUNCE_MS)
      })
      this.watcher.on('error', () => this.watcher?.close())
    } catch (error) {
      console.warn('[release] could not watch the main branch; checking every minute instead', error)
    }
  }

  stop(): void {
    clearInterval(this.pollTimer)
    clearInterval(this.stageTimer)
    clearTimeout(this.watchTimer)
    this.watcher?.close()
  }

  /** Re-reads `main`. Concurrent calls share one check, plus one more if asked during it. */
  check(): Promise<void> {
    if (this.checking) {
      this.recheck = true
      return this.checking
    }
    this.checking = (async () => {
      do {
        this.recheck = false
        await this.compare()
      } while (this.recheck)
    })().finally(() => { this.checking = undefined })
    return this.checking
  }

  private async compare(): Promise<void> {
    let main: string
    try {
      main = await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${this.branch}^{commit}`])
    } catch (error) {
      console.warn(`[release] could not read ${this.branch}`, error)
      return
    }
    if (main === this.checkedMain) return
    this.checkedMain = main
    const available = await this.describe(main)
    if (JSON.stringify(available) === JSON.stringify(this.available)) return
    this.available = available
    this.options.changed(this.status())
  }

  private async describe(main: string): Promise<ReleaseStatus['available']> {
    const built = this.options.build.commit
    if (main === built) return null
    try {
      const range = `${built}..${main}`
      // Nothing to offer when main is behind the build (for example, it was reset).
      const count = Number(await this.git(['rev-list', '--count', range]))
      if (!count) return null
      const log = await this.git(['log', `--max-count=${MAX_COMMITS}`, '--format=%H%x1f%s', range])
      const commits = log.split('\n').filter(Boolean).map((line): ReleaseCommit => {
        const [hash = '', subject = ''] = line.split('\u001f')
        return { hash, subject }
      })
      const files = (await this.git(['diff', '--name-only', built, main])).split('\n')
      return {
        mainCommit: main,
        count,
        commits,
        rebuildsApp: files.some((file) => file.startsWith('apps/desktop/')),
        changesDependencies: files.some((file) => file === 'package.json' || file === 'package-lock.json'),
      }
    } catch (error) {
      // The build's commit is not in this repository, so there is nothing to compare.
      console.warn('[release] could not compare the build with main', error)
      return null
    }
  }

  /**
   * Starts `desktop-release.sh rebuild` in its own process group, so the daemon
   * restart it ends with does not take the rebuild down with it.
   */
  startUpdate(): { ok: true } | { ok: false; status: number; error: string } {
    if (this.update?.state === 'running') return { ok: false, status: 409, error: 'An update is already running' }
    let child: UpdateProcess
    try {
      child = (this.options.runUpdate ?? spawnRebuild)(this.options.releaseScript, this.options.repo, this.options.updateLog)
    } catch (error) {
      return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Could not start the update' }
    }
    this.update = { state: 'running', startedAt: this.now() }
    this.options.changed(this.status())
    this.stageTimer = setInterval(() => { void this.readStage() }, STAGE_POLL_MS)
    this.stageTimer.unref?.()
    child.once('exit', (code) => { void this.finishUpdate(code) })
    return { ok: true }
  }

  private async readStage(): Promise<void> {
    if (this.update?.state !== 'running') return
    const lines = await this.logLines()
    const prefix = '[desktop-release] '
    const stage = [...lines].reverse().find((line) => line.startsWith(prefix))?.slice(prefix.length)
    if (!stage || this.update?.state !== 'running' || stage === this.update.stage) return
    this.update = { ...this.update, stage }
    this.options.changed(this.status())
  }

  /** A successful rebuild restarts this daemon, so this mostly reports failures. */
  private async finishUpdate(code: number | null): Promise<void> {
    clearInterval(this.stageTimer)
    if (code === 0) {
      this.update = null
      this.checkedMain = undefined
      this.options.changed(this.status())
      await this.check()
      return
    }
    await new Promise((resolve) => setTimeout(resolve, LOG_SETTLE_MS))
    const lines = await this.logLines()
    this.update = {
      state: 'failed',
      finishedAt: this.now(),
      logTail: lines.slice(-LOG_TAIL_LINES).join('\n') || `The rebuild exited with ${code === null ? 'a signal' : `code ${code}`}`,
      logPath: this.options.updateLog,
    }
    this.options.changed(this.status())
  }

  private async logLines(): Promise<string[]> {
    try {
      return (await readFile(this.options.updateLog, 'utf8')).split('\n').filter((line) => line.trim())
    } catch {
      return []
    }
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== '/api/release/update') return false
    if (request.method !== 'POST') {
      writeJson(response, 405, { ok: false, error: 'Method not allowed' })
      return true
    }
    const result = this.startUpdate()
    writeJson(response, result.ok ? 202 : result.status, result.ok ? { ok: true } : { ok: false, error: result.error })
    return true
  }
}

/**
 * The output goes to a file rather than a pipe: the rebuild outlives this
 * daemon, and writing to a closed pipe would kill it.
 */
function spawnRebuild(script: string, repo: string, log: string): UpdateProcess {
  const fd = openSync(log, 'w', 0o600)
  // The daemon's NODE_ENV=production would make npm ci skip the build tools.
  const { NODE_ENV: _daemonMode, ...env } = process.env
  let child
  try {
    child = spawn('/bin/bash', [script, 'rebuild'], { cwd: repo, env, detached: true, stdio: ['ignore', fd, fd] })
  } finally {
    closeSync(fd)
  }
  child.unref()
  // A spawn that fails emits error and no exit; report it as a failed update.
  child.once('error', (error) => {
    console.warn('[release] could not start the rebuild', error)
    child.emit('exit', null, null)
  })
  return child
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(value))
}
