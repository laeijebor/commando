import { constants, existsSync, mkdtempSync, openSync, readdirSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync, truncateSync, statSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOARD_DROP_FILE_LIMIT, boardDropNeedsCopy, boardDropArtifactDirectoryAllowed, prepareBoardDrop, prepareBoardDropInput, storeBoardUpload } from './board-drops.js'
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, realpathSync: vi.fn(fs.realpathSync), openSync: vi.fn(fs.openSync), readdirSync: vi.fn(fs.readdirSync) }
})
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()
  return { ...os, homedir: vi.fn(os.homedir), tmpdir: vi.fn(os.tmpdir) }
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

describe('artifact entrypoint drops', () => {
  it.each([undefined, 'canvas'] as const)('classifies the original canvas before copying its HTML entry (kind=%s)', (kind) => {
    const dir = join(root, 'canvas'), storage = join(root, 'stored'); mkdirSync(dir)
    writeFileSync(join(dir, 'canvas.json'), JSON.stringify({ title: 'Canvas', frames: [{ id: 'one', src: 'entry.html', x: 0, y: 0, w: 320, h: 200 }] }))
    writeFileSync(join(dir, 'entry.html'), '<img src="asset.svg">'); writeFileSync(join(dir, 'asset.svg'), '<svg/>')
    vi.mocked(openSync).mockClear()
    const prepared = prepareBoardDrop(join(dir, 'entry.html'), storage, {}, kind)
    expect(prepared).not.toBe(join(dir, 'entry.html'))
    expect(readFileSync(join(dirname(prepared), 'canvas.json'), 'utf8')).toContain('entry.html')
    expect(readFileSync(join(dirname(prepared), 'asset.svg'), 'utf8')).toBe('<svg/>')
    const opened = vi.mocked(openSync).mock.calls
    expect(opened).toHaveLength(3)
    expect(opened.every(([, flags]) => typeof flags === 'number' && (flags & constants.O_NOFOLLOW) !== 0)).toBe(true)
  })

  it.each(['slides', 'guide', 'redline'] as const)('copies sibling assets and returns the same %s entry inside the copy', (kind) => {
    const dir = join(root, kind); mkdirSync(dir)
    const entry = kind === 'guide' ? 'instructions.md' : 'entry.html'
    writeFileSync(join(dir, entry), kind === 'guide' ? '# Guide\n![Image](asset.svg)' : '<img src="asset.svg">')
    writeFileSync(join(dir, 'asset.svg'), '<svg/>')
    const prepared = prepareBoardDrop(join(dir, entry), join(root, 'stored'), {}, kind)
    expect(prepared.endsWith(`/${kind}/${entry}`)).toBe(true)
    rmSync(dir, { recursive: true })
    expect(readFileSync(join(dirname(prepared), 'asset.svg'), 'utf8')).toBe('<svg/>')
  })

  it('copies a plain HTML file alone when it is not an artifact entrypoint', () => {
    const dir = join(root, 'plain'); mkdirSync(dir)
    writeFileSync(join(dir, 'plain.html'), '<p>Plain file</p>'); writeFileSync(join(dir, 'unrelated.txt'), 'leave')
    const prepared = prepareBoardDrop(join(dir, 'plain.html'), join(root, 'stored'))
    expect(readFileSync(prepared, 'utf8')).toContain('Plain file')
    expect(existsSync(join(dirname(prepared), 'unrelated.txt'))).toBe(false)
  })

  it('rejects symlinked sibling assets instead of following them while copying the artifact', () => {
    const dir = join(root, 'canvas'), storage = join(root, 'stored'); mkdirSync(dir)
    writeFileSync(join(dir, 'canvas.json'), '{}'); writeFileSync(join(dir, 'entry.html'), '<img src="asset">')
    writeFileSync(join(root, 'outside'), 'outside'); symlinkSync(join(root, 'outside'), join(dir, 'asset'))
    expect(() => prepareBoardDrop(join(dir, 'entry.html'), storage)).toThrow('symbolic links')
    expect(existsSync(storage)).toBe(false)
  })

  it('rejects an over-depth artifact directory without leaving a partial copy', () => {
    const dir = join(root, 'canvas'), storage = join(root, 'stored'); mkdirSync(dir)
    writeFileSync(join(dir, 'canvas.json'), '{}'); writeFileSync(join(dir, 'entry.html'), '<p>Canvas</p>')
    mkdirSync(join(dir, ...Array.from({ length: 65 }, () => 'nested')), { recursive: true })
    expect(() => prepareBoardDrop(join(dir, 'entry.html'), storage)).toThrow('Artifact directory exceeds snapshot entry/depth cap')
    expect(existsSync(storage)).toBe(false)
  })
})

describe('artifact copy boundaries', () => {
  it.each(['Downloads', 'symlinked Downloads', 'temp root', 'ancestor of temp root'])('copies only the entry when the artifact directory is %s', async (boundary) => {
    const os = await vi.importActual<typeof import('node:os')>('node:os')
    const home = join(root, 'home'), directory = boundary === 'Downloads' ? join(home, 'Downloads') : join(root, 'source')
    mkdirSync(home); mkdirSync(directory, { recursive: true })
    if (boundary === 'symlinked Downloads') symlinkSync(directory, join(home, 'Downloads'))
    const temp = boundary === 'ancestor of temp root' ? join(directory, 'T') : boundary === 'temp root' ? directory : os.tmpdir()
    if (boundary === 'ancestor of temp root') mkdirSync(temp)
    writeFileSync(join(directory, 'canvas.json'), '{}'); writeFileSync(join(directory, 'entry.html'), '<p>Entry</p>')
    const unrelated = join(directory, 'large-unrelated'); writeFileSync(unrelated, ''); truncateSync(unrelated, BOARD_DROP_FILE_LIMIT + 1)
    symlinkSync(join(root, 'missing'), join(directory, 'unrelated-link'))
    vi.mocked(homedir).mockReturnValue(home); vi.mocked(tmpdir).mockReturnValue(temp)
    vi.mocked(readdirSync).mockClear()
    try {
      const prepared = prepareBoardDropInput(join(directory, 'entry.html'), join(root, 'stored'), {}, 'canvas')
      expect(prepared).toMatchObject({ kind: 'file', copied: true })
      expect(readFileSync(prepared.path, 'utf8')).toContain('Entry')
      expect(existsSync(join(dirname(prepared.path), 'canvas.json'))).toBe(false)
      expect(existsSync(join(dirname(prepared.path), 'large-unrelated'))).toBe(false)
      expect(vi.mocked(readdirSync).mock.calls.some(([path]) => path === directory)).toBe(false)
    } finally { vi.mocked(homedir).mockImplementation(os.homedir); vi.mocked(tmpdir).mockImplementation(os.tmpdir) }
  })

  it('protects macOS per-user T roots and their ancestors while allowing artifact folders beneath them', () => {
    for (const path of ['/private/var/folders', '/private/var/folders/aa', '/private/var/folders/aa/user', '/private/var/folders/aa/user/T']) expect(boardDropArtifactDirectoryAllowed(path)).toBe(false)
    expect(boardDropArtifactDirectoryAllowed('/private/var/folders/aa/user/T/canvas')).toBe(true)
    expect(boardDropArtifactDirectoryAllowed('/tmp')).toBe(false)
    expect(boardDropArtifactDirectoryAllowed('/private/tmp')).toBe(false)
    expect(boardDropArtifactDirectoryAllowed('/')).toBe(false)
  })

  it('does not walk or read sibling files when an artifact is registered in place', () => {
    const project = realpathSync(mkdtempSync(join(process.cwd(), '.board-drop-project-')))
    try {
      writeFileSync(join(project, 'canvas.json'), '{}'); writeFileSync(join(project, 'entry.html'), '<p>Entry</p>')
      symlinkSync(root, join(project, 'node_modules'))
      const unrelated = join(project, 'large'); writeFileSync(unrelated, ''); truncateSync(unrelated, BOARD_DROP_FILE_LIMIT + 1)
      vi.mocked(readdirSync).mockClear(); vi.mocked(openSync).mockClear()
      expect(prepareBoardDropInput(join(project, 'entry.html'), join(root, 'stored'), {}, 'redline')).toEqual({ path: join(project, 'entry.html'), kind: 'redline', copied: false })
      expect(readdirSync).not.toHaveBeenCalled(); expect(openSync).not.toHaveBeenCalled()
      expect(existsSync(join(root, 'stored'))).toBe(false)
    } finally { rmSync(project, { recursive: true, force: true }) }
  })
})
