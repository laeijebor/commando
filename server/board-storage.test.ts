import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOARD_STORAGE_LIMIT, reclaimBoardStorage, rollbackBoardStorage, storeBoardUpload } from './board-drops.js'
import { BoardStore, MAX_BOARD_ITEMS, boardInput } from './boards.js'
import { RedlineArtifactRegistry } from './redline-artifacts.js'
import type { WebPaneService } from './web-panes.js'
const target = '00000000-0000-4000-8000-000000000001', other = '00000000-0000-4000-8000-000000000002'
let root: string
const stores: BoardStore[] = []
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'board-storage-'))) })
afterEach(() => { for (const store of stores.splice(0)) store.flush(); rmSync(root, { recursive: true, force: true }) })
function store(options: ConstructorParameters<typeof BoardStore>[0] = {}) {
  const s = new BoardStore({ root: join(root, 'boards'), ...options }); stores.push(s); return s
}

describe('managed Board storage', () => {
  it('enforces an aggregate quota and collects oldest unreferenced copies first', () => {
    expect(BOARD_STORAGE_LIMIT).toBe(1024 ** 3)
    const dir = join(root, 'managed')
    const oldest = storeBoardUpload(dir, 'old', Buffer.from('aaa')), retained = storeBoardUpload(dir, 'kept', Buffer.from('bbb')), newer = storeBoardUpload(dir, 'new', Buffer.from('ccc'))
    utimesSync(dirname(oldest), 100, 100); utimesSync(dirname(retained), 200, 200); utimesSync(dirname(newer), 300, 300)
    const policy = { limit: 9, retained: new Set([retained]) }
    const added = storeBoardUpload(dir, 'added', Buffer.from('ddd'), policy)
    expect(existsSync(oldest)).toBe(false); expect(existsSync(newer)).toBe(true)
    expect(readFileSync(retained, 'utf8')).toBe('bbb'); expect(readFileSync(added, 'utf8')).toBe('ddd')
    const before = readdirSync(dir)
    expect(() => storeBoardUpload(dir, 'over', Buffer.from('x'), { limit: 9, retained: new Set([retained, newer, added]) })).toThrow('quota')
    expect(readdirSync(dir)).toEqual(before)
  })

  it('applies the same quota to temp copies and keeps referenced files across targets', () => {
    const s = store({ managedStorageLimit: 6 }), source = join(root, 'source'); writeFileSync(source, 'abc')
    const copy = s.prepareDrop(source), item = boardInput({ path: copy }, 'user')
    s.upsert(target, item); s.upsert(other, item)
    const uploaded = s.storeUpload('upload', Buffer.from('def')); s.upsert(target, boardInput({ path: uploaded }, 'user'))
    expect(() => s.prepareDrop(source)).toThrow('quota')
    s.remove(target, item.key); expect(existsSync(copy)).toBe(true)
    s.remove(other, item.key); expect(existsSync(copy)).toBe(false)
    expect(readFileSync(source, 'utf8')).toBe('abc')
    expect(existsSync(s.prepareDrop(source))).toBe(true)
  })

  it('reclaims managed copies when automatic items are evicted', () => {
    let now = 1
    const s = store({ now: () => now++ }), path = s.storeUpload('proof', Buffer.from('abc'))
    s.upsert(target, boardInput({ path }, 'auto'))
    for (let i = 0; i < MAX_BOARD_ITEMS; i++) s.upsert(target, { key: `clip:user-${i}`, kind: 'clip', title: 'Keep', source: 'user', pinned: true, ref: {} })
    expect(s.get(target).items).toHaveLength(MAX_BOARD_ITEMS)
    expect(existsSync(path)).toBe(false)
  })

  it('preserves a managed artifact still referenced by a live tile', () => {
    const artifacts = new RedlineArtifactRegistry(), urls: string[] = []
    const webPanes = { retainedUrls: () => urls, closedEntries: () => [] } as unknown as WebPaneService
    const s = store({ artifacts, webPanes }), source = join(root, 'canvas'); mkdirSync(source); writeFileSync(join(source, 'canvas.json'), '{}')
    const path = s.prepareDrop(source), item = boardInput({ path }, 'user', artifacts)
    urls.push(`http://localhost/redline/artifacts/${item.ref.artifactId}/index.html`)
    s.upsert(target, item); s.remove(target, item.key)
    expect(existsSync(path)).toBe(true)
    urls.length = 0; s.flush(); expect(existsSync(path)).toBe(false)
  })

  it('never deletes external paths, non-managed directories or symlink targets', () => {
    const dir = join(root, 'managed'), source = join(root, 'source'); mkdirSync(dir); writeFileSync(source, 'keep')
    const otherDir = join(dir, 'not-managed'); mkdirSync(otherDir); writeFileSync(join(otherDir, 'keep'), 'keep')
    symlinkSync(root, join(dir, '00000000-0000-4000-8000-000000000001'))
    rollbackBoardStorage(dir, source, new Set()); reclaimBoardStorage(dir, {}, 0, true)
    expect(readFileSync(source, 'utf8')).toBe('keep'); expect(existsSync(otherDir)).toBe(true)
  })

  it('rejects an invalid completed bulk mutation before changing durable or in-memory state', () => {
    const s = store(), item = s.upsert(target, { key: 'clip:keep', title: 'Keep', kind: 'clip', source: 'user', ref: {} })
    s.flush(); const before = s.get(target), path = join(root, 'boards', `${target}.json`), disk = readFileSync(path, 'utf8')
    expect(() => s.bulk(target, [item.key], { pinned: 'invalid' as unknown as boolean }, 'user')).toThrow('Invalid completed board')
    expect(s.get(target)).toEqual(before); s.flush(); expect(readFileSync(path, 'utf8')).toBe(disk)
    expect(() => s.bulk(target, [item.key], { group: 123 as unknown as string }, 'user')).toThrow('group id')
    expect(s.get(target)).toEqual(before)
  })
})
