import { constants, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomBytes, createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { containsPath } from './artifact-folders.js'

export type FolderCopyLimits = { files: number; bytes: number }

/** Most a deck or canvas backup takes before Commando gives up on backing it up. */
export const FOLDER_COPY_LIMITS: FolderCopyLimits = { files: 2000, bytes: 200 * 1024 * 1024 }

/**
 * Copies `folder`, without hidden entries, `node_modules` or symlinks, to `root/name`, replacing an earlier copy in
 * one rename. Files are opened without following symlinks and folders are checked again before entering, so a
 * symlink swapped in mid-copy is skipped, not followed. Undefined, leaving any earlier copy, when the folder is over
 * `limits` or holds fewer than `minFiles` files.
 */
export async function replaceWithCopy(folder: string, root: string, name: string, limits: FolderCopyLimits, minFiles = 0): Promise<{ dir: string; files: number } | undefined> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const realRoot = await realpath(root)
  const target = join(realRoot, name)
  const temporary = join(realRoot, `.${name}.${randomBytes(8).toString('hex')}.tmp`)
  let files = 0, bytes = 0
  const copy = async (from: string, to: string): Promise<boolean> => {
    await mkdir(to, { mode: 0o700 })
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const source = join(from, entry.name)
      if (entry.isDirectory()) {
        if (!(await lstat(source).then((stats) => stats.isDirectory(), () => false))) continue
        if (!(await copy(source, join(to, entry.name)))) return false
      } else if (entry.isFile()) {
        let handle
        try { handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW) } catch { continue }
        try {
          const size = (await handle.stat()).size
          bytes += size
          if (++files > limits.files || bytes > limits.bytes) return false
          await writeFile(join(to, entry.name), await handle.readFile(), { mode: 0o600 })
        } finally { await handle.close() }
      }
    }
    return true
  }
  try {
    if (!(await copy(folder, temporary)) || files < minFiles) return undefined
    const previous = `${temporary}.old`
    await rename(target, previous).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
    await rename(temporary, target)
    await rm(previous, { recursive: true, force: true })
    return { dir: target, files }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** Files in a backup, which holds no symlinks or hidden entries. */
async function countFiles(dir: string): Promise<number> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => entry.isFile()).length
}

/** Where agents build decks and canvases that must outlive a restart. */
export function durableDecksRoot(home = homedir()): string {
  return join(home, '.commando', 'decks')
}

/** Where Commando keeps backups of decks and canvases opened from a temporary folder. */
export function deckBackupsRoot(home = homedir()): string {
  return join(home, '.commando', 'deck-backups')
}

const realOrSelf = (path: string) => { try { return realpathSync(path) } catch { return path } }

/** Realpaths of the folders macOS empties: /tmp on restart, and the per-user temporary folder under /var/folders. */
export function temporaryRoots(): string[] {
  return [...new Set([tmpdir(), '/tmp', '/private/tmp', '/private/var/folders'].map(realOrSelf))]
}

/** Whether `path` (a realpath) is inside a folder the system empties. */
export function isTemporaryPath(path: string, roots: readonly string[] = temporaryRoots()): boolean {
  return roots.map(realOrSelf).some((root) => containsPath(root, path) && path !== root)
}

/** The backup's folder name: the folder's last two path segments, readable, plus a hash of the whole path. */
export function backupName(folder: string): string {
  const slug = [basename(dirname(folder)), basename(folder)].join('-').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'deck'
  return `${slug}-${createHash('sha256').update(folder).digest('hex').slice(0, 8)}`
}

type BackupRegistry = {
  /** The folder an artifact was registered for, whether or not it still exists. */
  registeredDirectory(id: string): string | null
  backupDirectory(id: string): string | null
  setBackup(id: string, backup: string): void
  /** Every folder a registration serves or may serve. */
  servedFolders(): ReadonlySet<string>
}

export type BackupOptions = {
  home?: string
  /** Replaces the system's temporary folders, for tests. */
  tempRoots?: readonly string[]
  limits?: FolderCopyLimits
  /** How long after a change the backup is refreshed. */
  delayMs?: number
  /** How old an unused backup must be before it is deleted. */
  pruneAfterMs?: number
  now?: () => number
}

/**
 * Backs up artifact folders in a temporary folder to ~/.commando/deck-backups, so a tab showing one survives the Mac
 * restarting: the registry serves the original while it exists and the backup once it is gone. The backup is
 * refreshed whenever the watched original changes; copies of one folder never overlap.
 */
export class FolderBackups {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly running = new Map<string, Promise<unknown>>()
  /** Files in each backup, so a refresh from a half-deleted folder can't replace a good backup. */
  private readonly fileCounts = new Map<string, number>()
  /** Folders too large to back up, not retried until they are kept again. */
  private readonly tooLarge = new Set<string>()

  constructor(private readonly registry: BackupRegistry, private readonly options: BackupOptions = {}) {}

  private get root(): string { return deckBackupsRoot(this.options.home) }

  /**
   * Backs up `id`'s folder now when it is in a temporary folder. Returns a warning when it is too large to back up,
   * so the caller can tell the agent.
   */
  async keep(id: string): Promise<{ backup?: string; warning?: string }> {
    const dir = this.registry.registeredDirectory(id)
    if (!dir || !isTemporaryPath(dir, this.options.tempRoots)) return {}
    this.tooLarge.delete(id)
    const backup = await this.copy(id, dir, 0)
    if (!backup) this.tooLarge.add(id)
    void this.prune().catch((error: unknown) => console.warn('[commando] deck backup prune failed', error))
    if (backup) return { backup }
    return { warning: `${dir} is in a temporary folder that macOS empties when the Mac restarts, and it is too large to back up. Move it somewhere permanent, such as ~/.commando/decks, and open it again.` }
  }

  /** The watched folder changed: refresh its backup shortly, if it has one. */
  changed(id: string): void {
    const dir = this.registry.registeredDirectory(id)
    if (!dir || !this.registry.backupDirectory(id) || this.tooLarge.has(id)) return
    clearTimeout(this.timers.get(id))
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id)
      void (async () => {
        // A folder that lost more than half its files is more likely being deleted than edited. After a restart the
        // count is not known yet, so it is taken from the backup itself.
        const backup = this.registry.backupDirectory(id)
        const known = this.fileCounts.get(backupName(dir)) ?? (backup ? await countFiles(backup) : 0)
        await this.copy(id, dir, Math.ceil(known / 2))
      })().catch((error: unknown) => console.warn('[commando] deck backup failed', error))
    }, this.options.delayMs ?? 2_000))
  }

  /** Deletes backups no registration uses that are older than a day. */
  async prune(): Promise<void> {
    let entries
    try { entries = await readdir(this.root, { withFileTypes: true }) } catch { return }
    const used = this.registry.servedFolders(), root = await realpath(this.root)
    const cutoff = (this.options.now ?? Date.now)() - (this.options.pruneAfterMs ?? 24 * 60 * 60 * 1_000)
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const path = join(root, entry.name)
      if (used.has(path) || this.running.has(entry.name)) continue
      const modified = (await stat(path).catch(() => null))?.mtimeMs
      if (modified === undefined || modified > cutoff) continue
      await rm(path, { recursive: true, force: true })
    }
  }

  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private copy(id: string, dir: string, minFiles: number): Promise<string | undefined> {
    const name = backupName(dir)
    const previous = this.running.get(name) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(async () => {
      if (!(await stat(dir).then((stats) => stats.isDirectory(), () => false))) return undefined
      const backup = await replaceWithCopy(dir, this.root, name, this.options.limits ?? FOLDER_COPY_LIMITS, minFiles)
      if (!backup) return undefined
      this.fileCounts.set(name, backup.files)
      this.registry.setBackup(id, backup.dir)
      return backup.dir
    })
    // The caller handles `next` failing; the bookkeeping copy must not reject unhandled.
    const settled: Promise<unknown> = next.catch(() => undefined).finally(() => { if (this.running.get(name) === settled) this.running.delete(name) })
    this.running.set(name, settled)
    return next
  }
}
