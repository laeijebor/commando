import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BoardError } from './boards.js'
import { CANVAS_SNAPSHOT_ENTRY_LIMIT, CANVAS_SNAPSHOT_FILE_LIMIT, CANVAS_SNAPSHOT_TOTAL_LIMIT } from './canvas-snapshots.js'

export const BOARD_DROP_FILE_LIMIT = CANVAS_SNAPSHOT_FILE_LIMIT
export const BOARD_STORAGE_LIMIT = 1024 * 1024 * 1024
export type BoardStoragePolicy = { retained?: ReadonlySet<string>; limit?: number }
const MANAGED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const inside = (path: string, root: string) => path === root || path.startsWith(root + sep)
export function boardDropNeedsCopy(path: string, home = homedir(), temp = tmpdir()): boolean {
  const roots = [join(home, 'Downloads'), '/tmp', '/private/tmp', temp, '/private/var/folders']
  return roots.some((root) => {
    try { return inside(path, root) || inside(path, realpathSync(root)) } catch { return inside(path, root) }
  })
}

/** Only UUID directories created beneath this exact storage root are managed. */
export function managedBoardDirectory(root: string, path: string): string | undefined {
  if (!isAbsolute(path)) return
  const id = relative(resolve(root), path).split(sep)[0]
  if (!MANAGED_ID.test(id)) return
  try {
    if (lstatSync(root).isSymbolicLink() || realpathSync(root) !== resolve(root)) return
    const dir = join(root, id), info = lstatSync(dir)
    if (info.isDirectory() && !info.isSymbolicLink()) return dir
  } catch { /* Missing directories have nothing to retain or collect. */ }
}

/** Reserve aggregate capacity, reclaiming oldest unreferenced copies first. Never follows symlinks. */
export function reclaimBoardStorage(root: string, policy: BoardStoragePolicy = {}, required = 0, allUnreferenced = false): void {
  const limit = policy.limit ?? BOARD_STORAGE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 0 || required > limit) throw new BoardError(413, 'Board storage quota exceeded')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (lstatSync(root).isSymbolicLink() || realpathSync(root) !== resolve(root)) throw new BoardError(400, 'Invalid Board storage root')
  const retained = new Set([...policy.retained ?? []].flatMap((path) => managedBoardDirectory(root, path) ?? []))
  const size = (path: string): number => {
    const info = lstatSync(path)
    if (info.isSymbolicLink()) return 0
    return info.isDirectory() ? readdirSync(path).reduce((n, name) => n + size(join(path, name)), 0) : info.isFile() ? info.size : 0
  }
  const copies = readdirSync(root).flatMap((id) => {
    const dir = MANAGED_ID.test(id) && managedBoardDirectory(root, join(root, id))
    return dir ? [{ dir, size: size(dir), at: lstatSync(dir).mtimeMs }] : []
  }).sort((a, b) => a.at - b.at || a.dir.localeCompare(b.dir))
  let total = copies.reduce((n, copy) => n + copy.size, 0)
  for (const copy of copies) if (!retained.has(copy.dir) && (allUnreferenced || total + required > limit)) {
    rmSync(copy.dir, { recursive: true, force: true }); total -= copy.size
  }
  if (!allUnreferenced && total + required > limit) throw new BoardError(413, 'Board storage quota exceeded')
}

export function rollbackBoardStorage(root: string, path: string, retained: ReadonlySet<string>): void {
  const dir = managedBoardDirectory(root, path)
  if (dir && ![...retained].some((ref) => managedBoardDirectory(root, ref) === dir)) rmSync(dir, { recursive: true, force: true })
}

export function storeBoardUpload(root: string, name: string, bytes: Buffer, policy: BoardStoragePolicy = {}): string {
  if (!name || name !== basename(name) || /[\x00-\x1f\x7f]/.test(name) || name.length > 255 || ['.', '..'].includes(name)) throw new BoardError(400, 'Invalid filename')
  if (bytes.length > BOARD_DROP_FILE_LIMIT) throw new BoardError(413, 'File exceeds snapshot per-file size cap')
  reclaimBoardStorage(root, policy, bytes.length)
  const dir = join(root, randomUUID())
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, name)
  try { writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' }); return path }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
/** Reject an oversized directory in full, instead of silently dropping files like a preview snapshot. */
export function prepareBoardDrop(path: string, root: string, policy: BoardStoragePolicy = {}): string {
  let real: string
  try { real = realpathSync(path) } catch { throw new BoardError(400, 'path must exist') }
  let total = 0, entries = 0
  const files: { path: string; bytes?: Buffer }[] = [], copy = boardDropNeedsCopy(real)
  const walk = (current: string, depth: number) => {
    if (++entries > CANVAS_SNAPSHOT_ENTRY_LIMIT || depth > 64) throw new BoardError(413, 'Directory exceeds snapshot entry cap')
    const info = lstatSync(current)
    if (info.isSymbolicLink()) throw new BoardError(400, 'Dropped directories cannot contain symbolic links')
    if (info.isDirectory()) { for (const name of readdirSync(current)) walk(join(current, name), depth + 1); return }
    if (!info.isFile()) throw new BoardError(400, 'Drop must contain regular files')
    if (info.size > BOARD_DROP_FILE_LIMIT || (total += info.size) > CANVAS_SNAPSHOT_TOTAL_LIMIT) throw new BoardError(413, 'Drop exceeds snapshot size cap')
    let bytes: Buffer | undefined
    if (copy) {
      const fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const opened = fstatSync(fd)
        if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size || realpathSync(current) !== current) throw new BoardError(409, 'Dropped file changed; try again')
        const buffer = Buffer.alloc(info.size + 1)
        let length = 0, n: number
        do { n = readSync(fd, buffer, length, buffer.length - length, null); length += n } while (n && length < buffer.length)
        if (length > info.size) throw new BoardError(413, 'Dropped file grew beyond size cap')
        bytes = buffer.subarray(0, length)
      } finally { closeSync(fd) }
    }
    files.push({ path: current, bytes })
  }
  const directory = lstatSync(real).isDirectory()
  walk(real, 0)
  if (!copy) return real
  reclaimBoardStorage(root, policy, total)
  const dir = join(root, randomUUID()), destination = join(dir, basename(real))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    if (directory) mkdirSync(destination, { mode: 0o700 })
    for (const file of files) {
      const dest = file.path === real ? destination : join(destination, relative(real, file.path))
      mkdirSync(join(dest, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(dest, file.bytes!, { mode: 0o600, flag: 'wx' })
    }
    return destination
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
