import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync, truncateSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOARD_DROP_FILE_LIMIT, boardDropNeedsCopy, prepareBoardDrop, storeBoardUpload } from './board-drops.js'
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, realpathSync: vi.fn(fs.realpathSync) }
})
let root: string
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'board-drops-'))) })
afterEach(() => rmSync(root, { recursive: true, force: true }))
describe('Board drops', () => {
  it('matches only Downloads and temporary path boundaries', () => {
    for (const path of ['/home/test/Downloads/a', '/tmp/a', '/private/tmp/a', '/private/var/folders/aa/b/T/a', '/test-temp/a']) expect(boardDropNeedsCopy(path, '/home/test', '/test-temp')).toBe(true)
    for (const path of ['/home/test/Downloads-more/a', '/tmp-other/a', '/projects/a', '/private/var/folders-other/a']) expect(boardDropNeedsCopy(path, '/home/test', '/test-temp')).toBe(false)
  })
  it('copies temporary files with private permissions and does not depend on their source', () => {
    const source = join(root, 'source.txt'); writeFileSync(source, 'keep me')
    const path = prepareBoardDrop(source, join(root, 'stored')); rmSync(source)
    expect(readFileSync(path, 'utf8')).toBe('keep me')
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
  it('copies complete bounded directories and refuses oversized entries and symlinks', () => {
    const dir = join(root, 'canvas'); mkdirSync(dir); writeFileSync(join(dir, 'canvas.json'), '{}')
    const copy = prepareBoardDrop(dir, join(root, 'stored'))
    expect(readFileSync(join(copy, 'canvas.json'), 'utf8')).toBe('{}')
    const big = join(dir, 'large'); writeFileSync(big, ''); truncateSync(big, BOARD_DROP_FILE_LIMIT + 1)
    expect(() => prepareBoardDrop(dir, join(root, 'stored'))).toThrow('cap')
    rmSync(big); symlinkSync(join(dir, 'canvas.json'), join(dir, 'alias'))
    expect(() => prepareBoardDrop(dir, join(root, 'stored'))).toThrow('symbolic')
  })
  it('uploads bytes without filename traversal or oversized files', () => {
    const path = storeBoardUpload(root, 'notes.txt', Buffer.from('notes'))
    expect(readFileSync(path, 'utf8')).toBe('notes')
    for (const name of ['../bad', '..', '.', 'bad\0name']) expect(() => storeBoardUpload(root, name, Buffer.alloc(0))).toThrow('filename')
    expect(() => storeBoardUpload(root, 'big', Buffer.alloc(BOARD_DROP_FILE_LIMIT + 1))).toThrow('cap')
  })
})

it('classifies canonical targets of symlinked Downloads and custom temp roots', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  vi.mocked(realpathSync).mockImplementation((path) => {
    if (path === '/home/custom/Downloads') return '/mount/downloads'
    if (path === '/custom/temp-link') return '/mount/temporary'
    return actual.realpathSync(path)
  })
  try {
    expect(boardDropNeedsCopy('/mount/downloads/report.txt', '/home/custom', '/custom/temp-link')).toBe(true)
    expect(boardDropNeedsCopy('/mount/temporary/report.txt', '/home/custom', '/custom/temp-link')).toBe(true)
    expect(boardDropNeedsCopy('/mount/downloads-more/report.txt', '/home/custom', '/custom/temp-link')).toBe(false)
    expect(boardDropNeedsCopy('/private/var/folders/a/b/T/report.txt', '/home/custom', '/custom/temp-link')).toBe(true)
  } finally { vi.mocked(realpathSync).mockImplementation(actual.realpathSync) }
})
