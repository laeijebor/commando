import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BoardError } from './boards.js'
import { CANVAS_SNAPSHOT_ENTRY_LIMIT, CANVAS_SNAPSHOT_FILE_LIMIT, CANVAS_SNAPSHOT_TOTAL_LIMIT } from './canvas-snapshots.js'

export const BOARD_DROP_FILE_LIMIT = CANVAS_SNAPSHOT_FILE_LIMIT
const inside = (path: string, root: string) => path === root || path.startsWith(root + sep)
export function boardDropNeedsCopy(path: string, home = homedir(), temp = tmpdir()): boolean {
  return [join(home, 'Downloads'), '/tmp', '/private/tmp', temp, '/private/var/folders'].some((root) => inside(path, root))
}
export function storeBoardUpload(root: string, name: string, bytes: Buffer): string {
  if (!name || name !== basename(name) || /[\x00-\x1f\x7f]/.test(name) || name.length > 255 || ['.', '..'].includes(name)) throw new BoardError(400, 'Invalid filename')
  if (bytes.length > BOARD_DROP_FILE_LIMIT) throw new BoardError(413, 'File exceeds snapshot per-file size cap')
  const dir = join(root, randomUUID())
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, name)
  try { writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' }); return path }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
/** Reject an oversized directory in full, instead of silently dropping files like a preview snapshot. */
export function prepareBoardDrop(path: string, root: string): string {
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
  walk(real, 0)
  if (!copy) return real
  const dir = join(root, randomUUID()), destination = join(dir, basename(real))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    if (lstatSync(real).isDirectory()) mkdirSync(destination, { mode: 0o700 })
    for (const file of files) {
      const dest = file.path === real ? destination : join(destination, relative(real, file.path))
      mkdirSync(join(dest, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(dest, file.bytes!, { mode: 0o600, flag: 'wx' })
    }
    return destination
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
