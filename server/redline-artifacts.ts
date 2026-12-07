import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { isTemporaryPath } from './durable-decks.js'

export const MAX_ARTIFACT_DIRS = 64
/** How many vanished folders the registry remembers, to explain a broken tab and to revive it when rebuilt. */
const MAX_GONE = 64

/** Persisted registrations expire after a week unless a tab still shows them (see `retain`). */
export const REDLINE_ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1_000
/** How stale a retained registration may get before `retain` refreshes it, so refreshes rarely write. */
const RETAIN_REFRESH_MS = 24 * 60 * 60 * 1_000

export function defaultRedlineArtifactStatePath(port: number): string {
  return join(homedir(), '.commando', `redline-artifacts-${port}.json`)
}

export class RedlineArtifactError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

type RegistryOptions = {
  /** Durable owners (boards) keep registrations across a daemon's downtime. */
  retainedIds?: Iterable<string>
  readOnlyRoot?: string
  /** Where registrations persist across daemon restarts; omit for in-memory only. */
  statePath?: string
  now?: () => number
}

/** `backup` (server/durable-decks.ts) is served once `dir`, in a temporary folder, is gone. */
type Entry = { dir: string; registeredAt: number; readOnly?: true; backup?: string }
/** A registration whose folder vanished: kept for a week so its tab can say why, and can come back. */
type Gone = { dir: string; goneAt: number }

const isDirectory = (path: string) => { try { return statSync(path).isDirectory() } catch { return false } }
const realOrNull = (path: string) => { try { return realpathSync(path) } catch { return null } }

/**
 * Registry of directories the daemon serves as redline artifacts. Ids are
 * unguessable; resolution is strictly confined to the registered directory —
 * normalized paths AND realpaths must stay inside it, so neither `..`
 * segments nor symlinks can escape. With a statePath, registrations survive
 * daemon restarts (same id keeps serving); entries whose directory vanished
 * (and has no backup) or whose ttl lapsed are dropped on load, a vanished one
 * remembered as gone so its id returns if the folder is rebuilt; every surviving entry is
 * re-validated through the same realpath checks as a fresh registration.
 * The capacity bounds unretained entries; live tabs and boards protect their
 * registrations from capacity eviction as well as TTL expiry.
 */
/** The folder an entry serves: its own while it exists, otherwise its backup when it has one. */
function servedRoot(entry: Entry): string {
  return entry.backup && !isDirectory(entry.dir) && isDirectory(entry.backup) ? entry.backup : entry.dir
}

export class RedlineArtifactRegistry {
  private retained = new Set<string>()
  private readonly entries = new Map<string, Entry>()
  private readonly gone = new Map<string, Gone>()
  private readonly statePath: string | null
  private readonly now: () => number
  private readonly readOnlyRoot?: string

  constructor(options: RegistryOptions = {}) {
    this.readOnlyRoot = options.readOnlyRoot
    this.retained = new Set(options.retainedIds)
    this.statePath = options.statePath ?? null
    this.now = options.now ?? Date.now
    this.load()
  }

  /**
   * The id of a live registration of `dir`, registering it only when there is
   * none. Unlike `register`, an existing registration keeps its age, so
   * reading a transcript (chat-reply-embeds.ts) never outranks the tabs that
   * actually show an artifact.
   */
  ensure(dir: string, options: { retain?: boolean } = {}): { id: string } {
    let real: string | undefined
    try { real = typeof dir === 'string' && isAbsolute(dir) ? realpathSync(dir) : undefined } catch { real = undefined }
    const cutoff = this.now() - REDLINE_ARTIFACT_TTL_MS
    if (real) {
      for (const [id, entry] of this.entries) {
        if (entry.dir !== real || entry.registeredAt < cutoff) continue
        if (options.retain) this.retained.add(id)
        return { id }
      }
    }
    return this.add(dir, options.retain === true)
  }

  register(dir: string, readOnly = false): { id: string } {
    return this.add(dir, false, readOnly)
  }

  /**
   * Registers `dir`. With `retain`, the id joins the retained set before the
   * capacity trim, so the registration can't evict itself; the owner then
   * keeps it in the ids it passes to `retain` (server/index.ts).
   */
  private add(dir: string, retain: boolean, readOnly = false): { id: string } {
    if (typeof dir !== 'string' || !isAbsolute(dir)) {
      throw new RedlineArtifactError(400, 'dir must be an absolute path')
    }
    let real: string
    try {
      real = realpathSync(dir)
    } catch {
      // A folder /tmp lost that still has a backup (a board reopening it, say) keeps its registration.
      for (const [id, entry] of this.entries) {
        if (entry.dir !== dir || !entry.backup || !isDirectory(entry.backup)) continue
        const nextEntries = new Map(this.entries)
        nextEntries.set(id, { ...entry, registeredAt: this.now() })
        if (retain) this.retained.add(id)
        this.commit(nextEntries)
        return { id }
      }
      throw new RedlineArtifactError(404, 'dir does not exist')
    }
    if (!statSync(real).isDirectory()) {
      throw new RedlineArtifactError(400, 'dir must be a directory')
    }
    const registeredAt = this.now()
    const cutoff = registeredAt - REDLINE_ARTIFACT_TTL_MS
    const nextEntries = new Map([...this.entries].filter(([, entry]) => entry.registeredAt >= cutoff))
    for (const [id, entry] of nextEntries) {
      if (entry.dir === real) {
        // Same directory keeps its id (and its URLs) across re-registrations.
        nextEntries.set(id, { ...entry, registeredAt, ...(readOnly ? { readOnly: true as const } : {}) })
        if (retain) this.retained.add(id)
        this.trim(nextEntries)
        this.commit(nextEntries)
        return { id }
      }
    }
    // A folder rebuilt where it vanished gets its old id back, so the tabs still showing it work again.
    let id = [...this.gone].find(([goneId, entry]) => entry.dir === real && !this.entries.has(goneId))?.[0] ?? ''
    while (!id || this.entries.has(id)) id = randomBytes(8).toString('hex')
    this.gone.delete(id)
    nextEntries.set(id, { dir: real, registeredAt, ...(readOnly ? { readOnly: true as const } : {}) })
    if (retain) this.retained.add(id)
    this.trim(nextEntries)
    this.commit(nextEntries)
    return { id }
  }

  /** Keeps registrations alive while a live, parked or closed tab still points at them. */
  retain(ids: Iterable<string>): void {
    const now = this.now()
    this.retained = new Set([...ids].filter((id) => {
      const entry = this.entries.get(id)
      return entry && entry.registeredAt >= now - REDLINE_ARTIFACT_TTL_MS
    }))
    let nextEntries: Map<string, Entry> | undefined
    for (const id of this.retained) {
      const entry = this.entries.get(id)
      if (!entry || entry.registeredAt < now - REDLINE_ARTIFACT_TTL_MS || entry.registeredAt >= now - RETAIN_REFRESH_MS) continue
      nextEntries ??= new Map(this.entries)
      nextEntries.set(id, { ...entry, registeredAt: now })
    }
    const trimmed = nextEntries ?? new Map(this.entries)
    this.trim(trimmed)
    if (nextEntries || trimmed.size !== this.entries.size) this.commit(trimmed)
  }

  unregister(id: string): boolean {
    if (!this.entries.has(id)) return false
    const nextEntries = new Map(this.entries)
    nextEntries.delete(id)
    this.commit(nextEntries)
    return true
  }

  /** The folder `id` serves now: its own, or its backup once that is gone. */
  directory(id: string): string | null {
    const entry = this.live(id)
    return entry ? servedRoot(entry) : null
  }

  /** The folder `id` was registered for, whether or not it still exists. */
  registeredDirectory(id: string): string | null {
    return this.live(id)?.dir ?? null
  }

  /** Records a backup of `id`'s folder to serve once the folder is gone. */
  setBackup(id: string, backup: string): void {
    const entry = this.entries.get(id)
    if (!entry || entry.backup === backup) return
    const nextEntries = new Map(this.entries)
    nextEntries.set(id, { ...entry, backup })
    this.commit(nextEntries)
  }

  backupDirectory(id: string): string | null {
    return this.live(id)?.backup ?? null
  }

  /** Every folder a registration serves or may serve: its own, and its backup. */
  servedFolders(): ReadonlySet<string> {
    return new Set([...this.entries.values()].flatMap((entry) => entry.backup ? [entry.dir, entry.backup] : [entry.dir]))
  }

  private live(id: string): Entry | undefined {
    const entry = this.entries.get(id)
    return entry && entry.registeredAt >= this.now() - REDLINE_ARTIFACT_TTL_MS ? entry : undefined
  }

  /**
   * Why `id` serves nothing, for the tab showing it, or null while its folder is there (a missing file is then
   * just not found).
   */
  unavailableReason(id: string): string | null {
    const entry = this.live(id)
    if (entry && isDirectory(servedRoot(entry))) return null
    const dir = entry?.dir ?? this.gone.get(id)?.dir
    if (!dir) return null
    const temporary = isTemporaryPath(dir) ? ' It was in a temporary folder, which macOS empties when the Mac restarts.' : ''
    return `This folder no longer exists: ${dir}.${temporary} Ask the agent to rebuild it; rebuilt at the same path, this tab shows it again.`
  }

  isReadOnly(id: string): boolean {
    const entry = this.entries.get(id), root = this.readOnlyRoot
    return !!entry && (entry.readOnly === true || !!root && (entry.dir === root || entry.dir.startsWith(root + sep)))
  }

  /** Whether a live registration still serves this directory, including symlink aliases. */
  hasDirectory(dir: string): boolean {
    let real: string
    try { real = realpathSync(dir) } catch { return false }
    const cutoff = this.now() - REDLINE_ARTIFACT_TTL_MS
    for (const entry of this.entries.values()) {
      if (entry.dir === real && entry.registeredAt >= cutoff) return true
    }
    return false
  }

  /** Maps an artifact request path to an absolute file path, or null. */
  resolve(id: string, requestPath: string): string | null {
    const entry = this.live(id)
    if (!entry) return null
    const root = servedRoot(entry)
    let decoded: string
    try {
      decoded = decodeURIComponent(requestPath)
    } catch {
      return null
    }
    if (decoded.includes('\0') || isAbsolute(decoded)) return null
    const relative = decoded === '' || decoded.endsWith('/') ? `${decoded}index.html` : decoded
    const normalized = normalize(relative)
    if (normalized === '..' || normalized.startsWith(`..${sep}`)) return null
    const candidate = resolve(root, normalized)
    if (candidate !== root && !candidate.startsWith(root + sep)) return null
    let real: string
    try {
      real = realpathSync(candidate)
    } catch {
      return null
    }
    if (real !== root && !real.startsWith(root + sep)) return null
    try {
      if (!statSync(real).isFile()) return null
    } catch {
      return null
    }
    return real
  }

  private load(): void {
    if (!this.statePath) return
    let raw: string
    try {
      raw = readFileSync(this.statePath, 'utf8')
    } catch {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null) return
    const artifacts = (parsed as { artifacts?: unknown }).artifacts
    if (!Array.isArray(artifacts)) return
    const now = this.now()
    const cutoff = now - REDLINE_ARTIFACT_TTL_MS
    const candidates: Array<[string, Entry]> = []
    let dirty = false
    const gone = (parsed as { gone?: unknown }).gone
    for (const item of Array.isArray(gone) ? gone : []) {
      const { id, dir, goneAt } = (item ?? {}) as Record<string, unknown>
      if (typeof id === 'string' && /^[0-9a-f]{16}$/.test(id) && typeof dir === 'string' && isAbsolute(dir) && typeof goneAt === 'number' && goneAt >= cutoff) {
        this.gone.set(id, { dir, goneAt: Math.min(goneAt, now) })
      } else dirty = true
    }
    for (const item of artifacts) {
      const { id, dir, registeredAt } = (item ?? {}) as Record<string, unknown>
      if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) {
        dirty = true
        continue
      }
      if (typeof dir !== 'string' || !isAbsolute(dir)) {
        dirty = true
        continue
      }
      if (typeof registeredAt !== 'number' || !Number.isFinite(registeredAt) || (registeredAt < cutoff && !this.retained.has(id))) {
        dirty = true
        continue
      }
      const clampedRegisteredAt = this.retained.has(id) ? now : Math.min(registeredAt, now)
      if (clampedRegisteredAt !== registeredAt) dirty = true
      const readOnly = (item as Record<string, unknown>).readOnly === true ? { readOnly: true as const } : {}
      // Backups are canonical folders too; one rebound or deleted is dropped.
      const stored = (item as Record<string, unknown>).backup
      let backup: string | undefined
      if (stored !== undefined) {
        if (typeof stored === 'string' && isAbsolute(stored) && isDirectory(stored) && realOrNull(stored) === stored) backup = stored
        else dirty = true
      }
      // Persisted paths are canonical; a changed realpath means the directory
      // was rebound and the old capability must not follow it.
      let real: string
      try {
        real = realpathSync(dir)
        if (real !== dir || !statSync(real).isDirectory()) {
          dirty = true
          continue
        }
      } catch {
        // A folder in /tmp that a restart emptied keeps serving its backup, under its own path, until it is rebuilt.
        if (backup) {
          candidates.push([id, { dir, registeredAt: clampedRegisteredAt, backup, ...readOnly }])
          continue
        }
        this.gone.set(id, { dir, goneAt: now })
        dirty = true
        continue
      }
      candidates.push([id, { dir: real, registeredAt: clampedRegisteredAt, ...readOnly, ...(backup ? { backup } : {}) }])
    }
    candidates.sort(([, a], [, b]) => b.registeredAt - a.registeredAt)
    const dirs = new Set<string>()
    for (const [id, entry] of candidates) {
      if (this.entries.has(id) || dirs.has(entry.dir) || (!this.retained.has(id) && [...this.entries.keys()].filter((key) => !this.retained.has(key)).length >= MAX_ARTIFACT_DIRS)) {
        dirty = true
        continue
      }
      this.entries.set(id, entry)
      this.gone.delete(id)
      dirs.add(entry.dir)
    }
    const newest = [...this.gone].sort(([, a], [, b]) => b.goneAt - a.goneAt)
    for (const [id] of newest.slice(MAX_GONE)) { this.gone.delete(id); dirty = true }
    if (dirty) this.persist(this.entries)
  }

  private trim(entries: Map<string, Entry>): void {
    const unretained = [...entries].filter(([id]) => !this.retained.has(id)).sort((a, b) => a[1].registeredAt - b[1].registeredAt)
    for (const [id] of unretained.slice(0, Math.max(0, unretained.length - MAX_ARTIFACT_DIRS))) entries.delete(id)
  }

  private commit(entries: ReadonlyMap<string, Entry>): void {
    this.persist(entries)
    this.entries.clear()
    for (const [id, entry] of entries) this.entries.set(id, entry)
  }

  private persist(entries: Iterable<[string, Entry]>): void {
    if (!this.statePath) return
    const artifacts = [...entries].map(([id, entry]) => ({
      id,
      dir: entry.dir,
      registeredAt: entry.registeredAt,
      ...(entry.readOnly ? { readOnly: true } : {}),
      ...(entry.backup ? { backup: entry.backup } : {}),
    }))
    const gone = [...this.gone].map(([id, entry]) => ({ id, ...entry }))
    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 })
    const tmp = `${this.statePath}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(gone.length ? { artifacts, gone } : { artifacts }, null, 2), { mode: 0o600 })
    renameSync(tmp, this.statePath)
  }
}
