import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BoardsApi } from './boards-api.js'
import { BoardTidy } from './board-tidy.js'
import { BoardStore } from './boards.js'
import { RedlineArtifactRegistry } from './redline-artifacts.js'
import { WebPaneService } from './web-panes.js'
import type { BoardItemKind } from '../shared/board.js'
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()
  return { ...os, homedir: vi.fn(os.homedir), tmpdir: vi.fn(os.tmpdir) }
})
const target = '00000000-0000-4000-8000-000000000001'
const other = '00000000-0000-4000-8000-000000000002'
const agentToken = 'a'.repeat(64)
const anchor = { id: '%1', targetId: target, sessionId: '$1', windowId: '@1' }
let api: BoardsApi, root: string, store: BoardStore, panes: WebPaneService
let tidy: BoardTidy
let artifacts: RedlineArtifactRegistry
let revealed: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>
const base = 'http://localhost'
let changed: ReturnType<typeof vi.fn<(targetId: string, rev: number) => void>>, revived: ReturnType<typeof vi.fn<() => void>>
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'board-api-test-')))
  changed = vi.fn(); revived = vi.fn()
  artifacts = new RedlineArtifactRegistry()
  revealed = vi.fn(async () => {})
  panes = new WebPaneService(join(root, 'web.json'))
  store = new BoardStore({ root: join(root, 'boards'), snapshotRoot: join(root, 'snapshots'), artifacts, webPanes: panes, onChange: changed })
  tidy = new BoardTidy({ store, agent: () => ({ paneId: '%1', provider: 'codex', sessionId: 'session-one', working: false }), deliver: async () => true })
  api = makeApi(revealed)

})
function makeApi(revealInFinder?: (path: string) => Promise<void>) {
  return new BoardsApi({ store, tidy, artifacts, agentToken, ownerTokenAuthorized: (r, url) => r.headers.authorization === 'Bearer owner' || url.searchParams.get('token') === 'owner', uploadOrigins: [base], ownerAuthorized: async (r) => r.headers.authorization === 'Bearer owner' || r.headers.cookie === 'owner-session', paneForId: (id) => id === '%1' ? anchor : id === '%2' ? { ...anchor, id: '%2', targetId: other } : undefined, paneForTarget: (t) => t === target ? anchor : undefined, agentSession: () => ({ provider: 'codex', id: 'session-one' }), onRevive: revived, revealInFinder })
}
afterEach(async () => { store.flush(); await panes.flush(); rmSync(root, { recursive: true, force: true }) })
async function http(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const request = Readable.from(init.body === undefined ? [] : [Buffer.from(init.body)]) as IncomingMessage
  request.method = init.method ?? 'GET'
  request.headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
  let status = 200, output = ''
  const response = { setHeader: () => undefined, writeHead: (code: number) => { status = code }, end: (b: string) => { output = b } } as unknown as ServerResponse
  const handled = await api.handle(request, response, new URL(url))
  return { status: handled ? status : 404, json: async () => output ? JSON.parse(output) : null }
}
async function request(path = '', method = 'GET', data?: unknown, auth = 'owner', byPane = false) {
  const res = await http(`${base}/api/boards/${byPane ? 'by-pane/%251' : target}${path}`, { method, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(auth === agentToken ? { 'X-Commando-Pane': '%1' } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: data === undefined ? undefined : JSON.stringify(data) })
  return { status: res.status, data: await res.json() }
}

describe('BoardsApi', () => {
  it('counts owner mutations while queued and running, and preserves their warning through completion', async () => {
    const queued = vi.spyOn(tidy, 'tick').mockResolvedValue(undefined)
    const created = await request('/tidy', 'POST', { scope: 'unplaced' }), id = created.data.id
    await request('/items', 'POST', { text: 'Added while queued' })
    expect((await request('')).data.tidy).toMatchObject({ status: 'queued', userChangesSince: 1 })
    queued.mockRestore(); await tidy.tick()
    await request('/groups', 'POST', { id: 'owner-group', title: 'Added while running' })
    expect((await request('')).data.tidy).toMatchObject({ status: 'running', userChangesSince: 2 })
    expect((await request(`/tidy/${id}/done`, 'POST', { summary: 'Done' }, agentToken)).status).toBe(200)
    expect((await request('')).data.tidy).toMatchObject({ status: 'done', userChangesSince: 2 })
    expect((await request(`/tidy/${id}/undo`, 'POST', { expectedUserChanges: 0 })).status).toBe(409)
    expect(store.get(target).items).toHaveLength(1); expect(store.get(target).groups).toHaveLength(1)
    expect((await request(`/tidy/${id}/undo`, 'POST', { expectedUserChanges: 2 })).status).toBe(200)
    expect(store.get(target).items).toEqual([]); expect(store.get(target).groups).toEqual([])
  })
  it('authorizes Tidy creation and completion only for the owning pane, hides the undo blob and counts later owner edits', async () => {
    expect((await request('/tidy', 'POST', { scope: 'all' }, agentToken)).status).toBe(403)
    expect((await request('/tidy', 'POST', { scope: 'bad' })).status).toBe(400)
    const created = await request('/tidy', 'POST', { scope: 'unplaced' })
    expect(created.status).toBe(201)
    const id = created.data.id
    await tidy.tick()
    expect((await request('')).data).toMatchObject({ tidy: { id, status: 'running' }, tidyAgent: { provider: 'codex' } })
    expect((await request('')).data.tidy).not.toHaveProperty('before')
    expect((await request('/tidy', 'POST', { scope: 'all' })).status).toBe(409)
    expect((await request(`/tidy/${id}/done`, 'POST', { summary: 'Done' })).status).toBe(403)
    const wrongPane = await http(`${base}/api/boards/${target}/tidy/${id}/done`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken}`, 'X-Commando-Pane': '%2', 'Content-Type': 'application/json' }, body: JSON.stringify({ summary: 'Done' }) })
    expect(wrongPane.status).toBe(403)
    expect((await request('/tidy/wrong/done', 'POST', { summary: 'Done' }, agentToken, true)).status).toBe(404)
    expect((await request(`/tidy/${id}/done`, 'POST', { summary: 'Two\nlines' }, agentToken, true)).status).toBe(400)
    expect((await request(`/tidy/${id}/done`, 'POST', { summary: 'Sorted evidence' }, agentToken, true)).status).toBe(200)
    await request('/items', 'POST', { text: 'User edit' })
    expect((await request('')).data.tidy.userChangesSince).toBe(1)
    expect((await request(`/tidy/${id}/undo`, 'POST', { expectedUserChanges: 1 }, agentToken)).status).toBe(403)
    expect((await request(`/tidy/${id}/undo`, 'POST', { expectedUserChanges: 0 })).status).toBe(409)
    expect((await request(`/tidy/${id}/undo`, 'POST', { expectedUserChanges: 1 })).data).toMatchObject({ undone: true, status: 'done' })
    expect(store.get(target).items).toEqual([])
  })
  it('allows only the owner to stop Tidy, preserving normal fixed/user protections while it runs', async () => {
    const item = await request('/items', 'POST', { text: 'User item', pinned: true })
    const created = await request('/tidy', 'POST', { scope: 'all' })
    await tidy.tick()
    expect((await request(`/items/${encodeURIComponent(item.data.key)}`, 'DELETE', undefined, agentToken)).status).toBe(409)
    expect((await request(`/tidy/${created.data.id}/stop`, 'POST', undefined, agentToken)).status).toBe(403)
    expect((await request(`/tidy/${created.data.id}/stop`, 'POST')).data).toMatchObject({ status: 'stopped', undoAvailable: true })
  })
  it('returns explicit folder capture counts and per-file failures, including total failure', async () => {
    const dir = join(root, 'evidence'); mkdirSync(dir)
    writeFileSync(join(dir, 'one.png'), 'one'); writeFileSync(join(dir, 'two.png'), 'two')
    const capture = store.capture.bind(store)
    const spy = vi.spyOn(store, 'capture').mockImplementation((...args) => {
      if (args[1].ref.path?.endsWith('two.png')) throw new Error('Board is full')
      return capture(...args)
    })
    const partial = await request('/folders', 'POST', { dir, group: 'evidence' }, agentToken, true)
    expect(partial.data).toMatchObject({ captured: 1, errors: ['Board is full'] })
    spy.mockImplementation(() => { throw new Error('Capture failed') })
    const failed = await request('/folders', 'POST', { dir, group: 'evidence' }, agentToken, true)
    expect(failed.data).toMatchObject({ captured: 0, errors: ['Capture failed', 'Capture failed'] })
    spy.mockRestore()
    expect((await request('/folders', 'POST', { dir, group: 'evidence' }, agentToken, true)).data).toMatchObject({ captured: 2, errors: [] })
  })
  it('reports explicit add-path success and errors instead of claiming a failed capture was added', async () => {
    const path = join(root, 'image.png'); writeFileSync(path, 'image')
    expect((await request('/items', 'POST', { path }, agentToken, true)).data).toMatchObject({ captured: 1, errors: [] })
    const spy = vi.spyOn(store, 'upsert').mockImplementation(() => { throw new Error('Board is full') })
    const failed = await request('/items', 'POST', { path }, agentToken, true)
    expect(failed.data).toMatchObject({ captured: 0, errors: ['Board is full'] })
    spy.mockRestore()
    expect((await request('/items', 'POST', { path: join(root, 'gone.png') }, agentToken, true)).data).toMatchObject({ captured: 0, errors: ['path must exist'] })
  })
  it('creates named groups for one-command artifact placement and evidence adds without moving existing groups', async () => {
    const artifact = await request('/items', 'POST', { url: 'https://example.com/spec', kind: 'page' }, agentToken, true)
    const placed = await request('/place', 'POST', { key: artifact.data.key, group: 'spec' }, agentToken, true)
    expect(placed.status).toBe(200)
    expect(placed.data.placements[artifact.data.key].group).toBe('spec')
    const recording = join(root, 'demo.mp4'); writeFileSync(recording, 'recording')
    const added = await request('/items', 'POST', { path: recording, group: 'evidence', near: 'spec', caption: 'Verified flow' }, agentToken, true)
    expect(added.status).toBe(201)
    const board = store.get(target), group = board.groups.find((g) => g.id === 'evidence')!
    expect(group).toMatchObject({ x: 496, y: 0 })
    expect(board.placements[added.data.key].group).toBe('evidence')
    await request('/items', 'POST', { path: recording, group: 'evidence', near: 'spec' }, agentToken, true)
    expect(store.get(target).groups.find((g) => g.id === 'evidence')?.x).toBe(group.x)
  })
  it('groups a published screenshot folder and recordings beside spec, respecting fixed placements', async () => {
    store.group(target, 'spec', { title: 'Spec' }, 'agent', true)
    const dir = join(root, 'shots'); mkdirSync(dir)
    const image = join(dir, 'one.png'), video = join(dir, 'demo.mp4')
    writeFileSync(image, 'image'); writeFileSync(video, 'video'); writeFileSync(join(dir, 'noise.txt'), 'noise')
    store.captureFolder(target, dir, 123)
    store.place(target, `file:${image}`, { x: 42, y: 50 }, 'user')
    const result = await request('/folders', 'POST', { dir, group: 'evidence' }, agentToken, true)
    expect(result.status).toBe(200)
    expect(result.data.groups.find((g: { id: string }) => g.id === 'evidence')).toMatchObject({ x: 496, y: 0 })
    expect(result.data.placements[`file:${video}`].group).toBe('evidence')
    expect(result.data.placements[`file:${image}`]).toMatchObject({ x: 42, y: 50, fixed: true })
    const rev = store.get(target).rev
    await request('/folders', 'POST', { dir, group: 'evidence' }, agentToken, true)
    expect(store.get(target).placements[`file:${video}`]).toEqual(result.data.placements[`file:${video}`])
    expect(store.get(target).items).toHaveLength(2)
    expect(store.get(target).rev).toBeGreaterThanOrEqual(rev)
    expect((await request('/folders', 'POST', { dir: 'relative', group: 'evidence' }, agentToken, true)).status).toBe(400)
    expect((await request('/folders', 'POST', { dir, group: '../bad' }, agentToken, true)).status).toBe(400)
  })
  it('requires owner or hook auth, scopes hook requests to a pane and accepts owner detached reads', async () => {
    expect((await request('', 'GET', undefined, '')).status).toBe(401)
    expect((await http(`${base}/api/boards/${target}`, { headers: { Authorization: `Bearer ${agentToken}` } })).status).toBe(403)
    expect((await request('', 'GET', undefined, agentToken, true)).data).toMatchObject({ targetId: target, rev: 0, items: [] })
    const detached = await http(`${base}/api/boards/${other}`, { headers: { Authorization: 'Bearer owner' } })
    expect(detached.status).toBe(200)
    const mismatched = await http(`${base}/api/boards/${other}`, { headers: { Authorization: `Bearer ${agentToken}`, 'X-Commando-Pane': '%1' } })
    expect(mismatched.status).toBe(403)
  })
  it('requires the same owning-pane header for the by-pane alias and refuses mismatches without mutation', async () => {
    const item = store.upsert(other, { key: 'clip:other', title: 'Keep', kind: 'clip', source: 'user', ref: {} })
    const url = `${base}/api/boards/by-pane/%252/items/${encodeURIComponent(item.key)}`
    for (const pane of [undefined, '%1', 'invalid', '%999']) {
      const res = await http(url, { method: 'DELETE', headers: { Authorization: `Bearer ${agentToken}`, ...(pane ? { 'X-Commando-Pane': pane } : {}) } })
      expect(res.status).toBe(403)
      expect(store.item(other, item.key).title).toBe('Keep')
    }
    expect((await http(url, { method: 'DELETE', headers: { Authorization: `Bearer ${agentToken}`, 'X-Commando-Pane': '%2' } })).status).toBe(200)
  })
  it('infers GitHub PR identities for CLI-style URL adds and attaches instead of duplicating', async () => {
    store.capturePr(target, { repo: 'owner/repo', number: 12, title: 'Known PR' })
    const result = await request('/items', 'POST', { url: 'https://github.com/Owner/Repo/pull/12?utm_source=chat' }, agentToken, true)
    expect(result.status).toBe(201)
    expect(result.data).toMatchObject({ title: 'Known PR', key: 'pr:owner/repo#12', kind: 'pr', ref: { pr: { repo: 'Owner/Repo', number: 12 } } })
    expect(store.get(target).items).toHaveLength(1)
  })
  it('adds, patches, reads and deletes encoded canonical keys, notifying each mutation', async () => {
    const added = await request('/items', 'POST', { url: 'https://EXAMPLE.com/a/?utm_source=x', title: 'Example', pinned: true })
    expect(added.status).toBe(201); expect(added.data).toMatchObject({ key: 'url:https://example.com/a', source: 'user', origin: { agentSession: { id: 'session-one' } } })
    const key = encodeURIComponent(added.data.key)
    expect((await request(`/items/${key}`, 'PATCH', { title: 'New', caption: 'Caption', pinned: false })).status).toBe(200)
    expect((await request()).data.items[0]).toMatchObject({ title: 'New', caption: 'Caption', pinned: false, state: 'open' })
    expect((await request(`/items/${key}`, 'DELETE')).status).toBe(200)
    expect((await request()).data).toMatchObject({ rev: 3, items: [] }); expect(changed).toHaveBeenCalledTimes(3)
  })
  it.each(['page', 'redline'] as const)('merges manual %s URL adds with closed engine-qualified cards in either order', async (kind) => {
    let url = 'http://localhost/x'
    if (kind === 'redline') {
      const dir = join(root, 'artifact'); mkdirSync(dir); writeFileSync(join(dir, 'index.html'), '<h1>Review</h1>')
      url = `http://localhost/redline/artifacts/${artifacts.register(dir).id}/index.html`
    }
    panes.closedTabHooks = { targetIdFor: () => target, onClosed: (t, pane) => store.snapshotOnClose(t, pane) }
    const openAndClose = (engine: 'webkit' | 'chromium', value = url) => {
      const pane = panes.open({ anchorPaneId: '%1', sessionId: '$1', windowId: '@1', url: value, engine, openedBy: 'user' })
      panes.close(pane.id)
      return pane
    }
    const chrome = openAndClose('chromium', `${url}?utm_source=chat#notes`)
    const added = await request('/items', 'POST', { url, title: 'My page', caption: 'My note', pinned: true })
    expect(added.status).toBe(201)
    expect(added.data.key).toBe(`${kind}:chromium:${url}`)
    expect(store.get(target).items).toHaveLength(1)
    expect(added.data).toMatchObject({ kind, source: 'user', title: 'My page', caption: 'My note', pinned: true, ref: { webPaneId: chrome.id, engine: 'chromium' } })
    const webkit = openAndClose('webkit')
    expect(store.get(target).items).toHaveLength(2)
    const again = await request('/items', 'POST', { url: `${url}?utm_campaign=second#discard`, title: 'Prefer WebKit' })
    expect(again.data.ref).toMatchObject({ engine: 'webkit', webPaneId: webkit.id })
    expect(store.get(target).items).toHaveLength(2)
    expect((await request(`/items/${encodeURIComponent(again.data.key)}`, 'PATCH', { caption: 'Edited' })).status).toBe(200)
    expect((await request(`/items/${encodeURIComponent(again.data.key)}`, 'DELETE')).status).toBe(200)
    expect(store.get(target).items[0].ref.engine).toBe('chromium')
  })
  it('lets agents create groups, clips, relationships and placements, but protects user drags', async () => {
    const group = await request('/groups', 'POST', { id: 'evidence', title: 'Evidence', tone: 'green' }, agentToken, true)
    expect(group.status).toBe(201)
    const clip = await request('/items', 'POST', { text: 'Keep this decision', tone: 'decision', group: 'evidence' }, agentToken, true)
    expect(clip.data).toMatchObject({ kind: 'clip', source: 'agent', caption: 'Keep this decision' })
    expect((await request('/groups', 'POST', { id: 'next', title: 'Next', near: 'evidence' }, agentToken, true)).status).toBe(201)
    const link = await request('/links', 'POST', { from: 'evidence', to: 'next', label: 'Then' }, agentToken, true)
    expect(link.status).toBe(201)
    const drag = await request('/place', 'POST', { key: clip.data.key, group: 'evidence', x: 50, y: 60 })
    expect(drag.data.placements[clip.data.key]).toMatchObject({ x: 50, y: 60, fixed: true })
    expect((await request('/place', 'POST', { key: clip.data.key, group: 'next' }, agentToken, true)).status).toBe(409)
    expect((await request('/groups/evidence', 'PATCH', { x: 20 }, agentToken, true)).status).toBe(409)
    expect((await request('/groups/evidence', 'PATCH', { title: 'Findings' }, agentToken, true)).status).toBe(200)
    expect((await request(`/links/${link.data.id}`, 'DELETE')).status).toBe(200)
    expect((await request('/groups/evidence', 'DELETE')).status).toBe(200)
    expect((await request()).data.placements).toEqual({})
  })
  it('creates narrow agent groups below existing ones unless near is explicit', async () => {
    const first = await request('/groups', 'POST', { id: 'first', title: 'First' }, agentToken, true)
    expect(first.data).toMatchObject({ w: 464, x: 0, y: 0 })
    const second = await request('/groups', 'POST', { id: 'second', title: 'Second' }, agentToken, true)
    expect(second.data).toMatchObject({ w: 464, x: 0, y: first.data.h + 32 })
    const near = await request('/groups', 'POST', { id: 'near', title: 'Near', near: 'first' }, agentToken, true)
    expect(near.data).toMatchObject({ w: 464, x: 496, y: 0 })
    const custom = await request('/groups', 'POST', { id: 'custom', title: 'Custom', w: 1000 })
    expect(custom.data.w).toBe(1000)
  })
  it('returns available links, clips and PRs while an untabbed page stays closed', async () => {
    await request('/items', 'POST', { url: 'https://example.com' })
    await request('/items', 'POST', { text: 'A decision' })
    await request('/items', 'POST', { url: 'https://github.com/owner/repo/pull/12', kind: 'pr' })
    await request('/items', 'POST', { url: 'https://example.com/page', kind: 'page' })
    expect((await request()).data.items.map((i: { kind: string; state: string }) => [i.kind, i.state])).toEqual([['link', 'open'], ['clip', 'open'], ['pr', 'open'], ['page', 'closed']])
  })
  it.each(['screenshot', 'video', 'file', 'diagram'] as const)('reads %s availability and keeps file revival returning its path', async (kind) => {
    const path = join(root, `${kind}.dat`); writeFileSync(path, 'file')
    const added = await request('/items', 'POST', { path, kind })
    expect(added.status).toBe(201)
    expect((await request()).data.items[0]).toMatchObject({ kind, state: 'open' })
    const endpoint = `/items/${encodeURIComponent(added.data.key)}/revive`
    expect((await request(endpoint, 'POST', { anchorPaneId: '%1' })).data).toEqual({ path: added.data.ref.path })
    expect(panes.list()).toEqual([])
    expect(added.data.ref.path).not.toBe(path)
    rmSync(added.data.ref.path)
    expect((await request()).data.items[0].state).toBe('missing')
    expect((await request(endpoint, 'POST', { anchorPaneId: '%1' })).status).toBe(409)
  })
  it('revives URL with confirmation and returns a file path without opening it', async () => {
    const link = await request('/items', 'POST', { url: 'https://example.com' })
    const result = await request(`/items/${encodeURIComponent(link.data.key)}/revive`, 'POST', { anchorPaneId: '%1' })
    expect(result.status).toBe(200); expect(panes.get(result.data.webPaneId)?.status).toBe('pending'); expect(revived).toHaveBeenCalled()
    const path = join(root, 'image.png'); writeFileSync(path, 'image')
    const image = await request('/items', 'POST', { path })
    const endpoint = `/items/${encodeURIComponent(image.data.key)}/revive`
    expect((await request(endpoint, 'POST', { anchorPaneId: '%1' })).data).toEqual({ path: image.data.ref.path })
    expect((await request(endpoint, 'POST', { anchorPaneId: '%999' })).status).toBe(400)
    rmSync(image.data.ref.path)
    const missing = await request(endpoint, 'POST', { anchorPaneId: '%1' })
    expect(missing.status).toBe(409); expect(missing.data.error).toContain('missing')
  })
  describe('reveal', () => {
    const endpoint = (key: string) => `/items/${encodeURIComponent(key)}/reveal`
    it.each(['file', 'screenshot', 'video', 'diagram'] as const)('reveals a %s without a body or board mutation', async (kind) => {
      const path = join(root, 'local file.png'); writeFileSync(path, 'file')
      const item = store.upsert(target, { key: `file:${path}`, kind, title: 'File', ref: { path }, source: 'user' })
      const board = store.get(target)
      const result = await request(endpoint(item.key), 'POST')
      expect(result).toEqual({ status: 204, data: null })
      expect(revealed).toHaveBeenCalledExactlyOnceWith(path)
      expect(store.get(target)).toEqual(board)
    })
    it.each(['canvas', 'slides', 'guide', 'redline'] as const)('reveals the registered artifact directory for %s', async (kind) => {
      const dir = join(root, 'artifact'); mkdirSync(dir)
      const artifactId = artifacts.register(dir).id
      const item = store.upsert(target, { key: `canvas:${kind}`, kind, title: 'Artifact', source: 'user', ref: { artifactId, path: join(root, 'stale-path') } })
      expect((await request(endpoint(item.key), 'POST')).status).toBe(204)
      expect(revealed).toHaveBeenCalledExactlyOnceWith(dir)
    })
    it.each(['canvas', 'slides', 'guide', 'redline'] as const)('reveals the snapshot folder for a %s snapshot', async (kind) => {
      const source = join(root, 'removed-artifact'); mkdirSync(source)
      const artifactId = artifacts.register(source).id
      const snapshotId = '00000000-0000-4000-8000-000000000003', snapshot = join(root, 'snapshots', snapshotId)
      mkdirSync(snapshot, { recursive: true }); writeFileSync(join(snapshot, 'index.html'), 'snapshot')
      rmSync(source, { recursive: true })
      const item = store.upsert(target, { key: `canvas:${kind}`, kind, title: 'Snapshot', source: 'user', ref: { path: source, artifactId, file: 'index.html', snapshotId } })
      expect(store.state(item, target)).toBe('snapshot')
      expect((await request(endpoint(item.key), 'POST')).status).toBe(204)
      expect(revealed).toHaveBeenCalledExactlyOnceWith(snapshot)
      rmSync(snapshot, { recursive: true })
      expect((await request(endpoint(item.key), 'POST')).status).toBe(404)
      expect(revealed).toHaveBeenCalledTimes(1)
    })
    it('supports the by-pane alias and rejects agents and unauthenticated callers', async () => {
      const path = join(root, 'file'); writeFileSync(path, 'file')
      const item = store.upsert(target, { key: `file:${path}`, kind: 'file', title: 'File', ref: { path }, source: 'user' })
      expect((await request(endpoint(item.key), 'POST', undefined, '', true)).status).toBe(401)
      expect((await request(endpoint(item.key), 'POST', undefined, agentToken, true)).status).toBe(403)
      const directAgent = await http(`${base}/api/boards/${target}${endpoint(item.key)}`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken}`, 'X-Commando-Pane': '%1' } })
      expect(directAgent.status).toBe(403); expect(revealed).not.toHaveBeenCalled()
      expect((await request(endpoint(item.key), 'POST', undefined, 'owner', true)).status).toBe(204)
      expect(revealed).toHaveBeenCalledExactlyOnceWith(path)
    })
    it('returns 404 for absent items and files that disappeared', async () => {
      expect((await request(endpoint('file:/absent'), 'POST')).status).toBe(404)
      const path = join(root, 'removed.png'); writeFileSync(path, 'file')
      const item = store.upsert(target, { key: `file:${path}`, kind: 'screenshot', title: 'Missing', ref: { path }, source: 'user' })
      rmSync(path)
      expect((await request(endpoint(item.key), 'POST')).status).toBe(404)
      expect(revealed).not.toHaveBeenCalled()
    })
    it('returns 404 for missing and unregistered artifact directories', async () => {
      const dir = join(root, 'artifact'); mkdirSync(dir)
      const artifactId = artifacts.register(dir).id
      const item = store.upsert(target, { key: 'canvas:missing', kind: 'canvas', title: 'Missing', source: 'user', ref: { artifactId, path: dir } })
      artifacts.unregister(artifactId)
      expect((await request(endpoint(item.key), 'POST')).status).toBe(404)
      const otherId = artifacts.register(dir).id
      store.upsert(target, { ...item, ref: { artifactId: otherId, path: dir } })
      rmSync(dir, { recursive: true })
      expect((await request(endpoint(item.key), 'POST')).status).toBe(404)
      expect(revealed).not.toHaveBeenCalled()
    })
    it.each(['pr', 'link', 'clip', 'page', 'diagram'] satisfies BoardItemKind[])('returns 404 for a %s without a revealable path', async (kind) => {
      const item = store.upsert(target, { key: 'clip:no-path', kind, title: 'No path', source: 'user', ref: kind === 'diagram' ? {} : { path: root } })
      expect((await request(endpoint(item.key), 'POST')).status).toBe(404)
      expect(revealed).not.toHaveBeenCalled()
    })
    it('returns 501 when the host does not provide Finder reveal', async () => {
      const path = join(root, 'file'); writeFileSync(path, 'file')
      const item = store.upsert(target, { key: `file:${path}`, kind: 'file', title: 'File', ref: { path }, source: 'user' })
      api = makeApi()
      expect((await request(endpoint(item.key), 'POST')).status).toBe(501)
      expect(revealed).not.toHaveBeenCalled()
    })
    it('rejects non-POST methods and reports Finder failures without a board mutation', async () => {
      const path = join(root, 'file'); writeFileSync(path, 'file')
      const item = store.upsert(target, { key: `file:${path}`, kind: 'file', title: 'File', ref: { path }, source: 'user' }), board = store.get(target)
      expect((await request(endpoint(item.key))).status).toBe(405)
      expect(revealed).not.toHaveBeenCalled()
      revealed.mockRejectedValue(new Error('Finder failed'))
      expect((await request(endpoint(item.key), 'POST')).status).toBe(500)
      expect(store.get(target)).toEqual(board)
    })
  })
  it.each([
    ['/items', { url: 'javascript:alert(1)' }],
    ['/items', { path: 'relative' }],
    ['/items', { path: '/no/such/board-file' }],
    ['/items', { text: 'a', url: 'https://example.com' }],
    ['/items', { text: 'a', tone: 'bad' }],
    ['/items', { text: 'a', pinned: 'yes' }],
    ['/items', { text: 'a', arbitrary: true }],
    ['/groups', { id: '../bad', title: 'Group' }],
    ['/groups', { title: 'Group', w: 1 }],
    ['/links', { from: 'absent', to: 'also-absent' }],
    ['/place', { key: 'url:https://example.com', x: 20 }],
  ])('rejects invalid input on %s', async (path, data) => expect((await request(path, 'POST', data)).status).toBeGreaterThanOrEqual(400))
  it('bounds request size and rejects bad JSON/content type/encoding without mutation', async () => {
    expect((await request('/items', 'POST', { text: 'a'.repeat(25000) })).status).toBe(413)
    const plain = await http(`${base}/api/boards/${target}/items`, { method: 'POST', headers: { Authorization: 'Bearer owner', 'Content-Type': 'text/plain' }, body: '{}' })
    expect(plain.status).toBe(415)
    const bad = await http(`${base}/api/boards/${target}/items`, { method: 'POST', headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: '{bad' })
    expect(bad.status).toBe(400)
    expect((await request('/items/%ZZ')).status).toBe(400)
    expect(store.get(target).rev).toBe(0)
  })
})

it('adds and places beside PR references and rejects ambiguous or conflicting requests atomically', async () => {
  store.capturePr(target, { repo: 'owner/repo', number: 231, title: 'Fix profiles' })
  const added = await request('/items', 'POST', { url: 'https://linear.app/t/issue/KEY-123/fix-profiles', beside: '#231' }, agentToken)
  expect(added.status).toBe(201)
  expect(added.data).toMatchObject({ ref: { service: 'linear' }, title: 'KEY-123 · Fix profiles' })
  expect(store.get(target).placements[added.data.key]?.group).toBe('pr-231')
  const second = await request('/items', 'POST', { url: 'https://figma.com/design/key/Profile' }, agentToken)
  expect((await request('/place', 'POST', { key: second.data.key, beside: 'pr:owner/repo#231' }, agentToken)).status).toBe(200)
  const before = store.get(target)
  expect((await request('/items', 'POST', { url: 'https://example.com/invalid', beside: '#999' }, agentToken)).status).toBe(404)
  expect(store.get(target)).toEqual(before)
  expect((await request('/items', 'POST', { url: 'https://example.com/invalid', beside: '#231', group: 'g' }, agentToken)).status).toBe(400)
  expect((await request('/place', 'POST', { key: second.data.key, beside: '#231', x: 5, y: 5 }, agentToken)).status).toBe(400)
  store.capturePr(target, { repo: 'other/repo', number: 231 })
  expect((await request('/place', 'POST', { key: second.data.key, beside: '#231' }, agentToken)).status).toBe(409)
})

it.each(['https://figma.com/design/key/%00', 'https://figma.com/design/key/Name%00Here', 'https://linear.app/t/issue/KEY-123/%00', 'https://figma.com/design/key/%ZZ'])('accepts work URL names requiring sanitization: %s', async (url) => {
  const res = await request('/items', 'POST', { url }, agentToken)
  expect(res.status).toBe(201)
  expect(res.data.title).not.toMatch(/[\u0000-\u001f]/)
  expect(res.data.title).not.toBe(url)
})
it('rejects group overflow without altering the board or an existing item', async () => {
  store.capturePr(target, { repo: 'owner/repo', number: 231, title: 'Fix profiles' })
  const existing = await request('/items', 'POST', { url: 'https://example.com/existing', caption: 'Original' }, agentToken)
  for (let n = 0; n < 500; n++) store.ensureGroup(target, `g-${n}`, 'agent')
  const before = store.get(target)
  const rejected = await request('/items', 'POST', { url: 'https://example.com/new', beside: '#231' }, agentToken)
  expect(rejected.status).toBe(409)
  expect(store.get(target)).toEqual(before)
  expect((await request('/items', 'POST', { url: 'https://example.com/existing', caption: 'Changed', beside: '#231' }, agentToken)).status).toBe(409)
  expect(store.get(target)).toEqual(before)
  expect((await request('/place', 'POST', { key: existing.data.key, beside: '#231' }, agentToken)).status).toBe(409)
  expect(store.get(target)).toEqual(before)
})

describe('Board arrange API', () => {
  it('saves clips with their message and page citation and validates source URLs', async () => {
    const origin = { messageId: '42', conversation: 'conversation-one', pageTitle: 'Identity docs' }
    const clip = await request('/items', 'POST', { text: 'Compare IDs', tone: 'gotcha', ref: { url: 'https://example.com/docs' }, origin })
    expect(clip.status).toBe(201)
    expect(clip.data).toMatchObject({ source: 'user', tone: 'gotcha', ref: { url: 'https://example.com/docs' }, origin })
    expect((await request('/items', 'POST', { text: 'bad', ref: { url: 'javascript:alert(1)' } })).status).toBe(400)
  })
  it('accepts item link endpoints, label PATCH, bulk placement and both group deletion modes', async () => {
    const a = (await request('/items', 'POST', { text: 'A' })).data, b = (await request('/items', 'POST', { text: 'B' })).data
    await request('/groups', 'POST', { id: 'g', title: 'Group' })
    const link = await request('/links', 'POST', { from: a.key, to: b.key })
    expect(link.status).toBe(201); expect(link.data).toMatchObject({ by: 'user', fixed: true })
    expect((await request(`/links/${link.data.id}`, 'PATCH', { label: 'because' })).data.label).toBe('because')
    expect((await request('/links', 'POST', { from: a.key, to: 'clip:missing' })).status).toBe(400)
    const rev = store.get(target).rev
    const bulk = await request('/bulk', 'POST', { keys: [a.key, b.key], group: 'g' })
    expect(bulk.status).toBe(200); expect(bulk.data.rev).toBe(rev + 1)
    expect((await request('/groups/g?items=bad', 'DELETE')).status).toBe(400)
    expect((await request('/groups/g?items=keep', 'DELETE')).status).toBe(200)
    expect(store.get(target).placements).toEqual({}); expect(store.get(target).items).toHaveLength(2)
    await request('/groups', 'POST', { id: 'g', title: 'Group' }); await request('/bulk', 'POST', { keys: [a.key, b.key], group: 'g' })
    expect((await request('/groups/g?items=remove', 'DELETE')).status).toBe(200)
    expect(store.get(target).items).toHaveLength(0); expect(store.get(target).links).toHaveLength(0)
  })
  it('keeps the exact owning tile once and pins it as a user item', async () => {
    const pane = panes.open({ anchorPaneId: '%1', sessionId: '$1', windowId: '@1', url: 'http://localhost:9999/docs', openedBy: 'agent' })
    const first = await request('/keep', 'POST', { webPaneId: pane.id })
    expect(first.status).toBe(200); expect(first.data).toMatchObject({ source: 'user', pinned: true, ref: { webPaneId: pane.id } })
    expect((await request('/keep', 'POST', { webPaneId: pane.id })).data.key).toBe(first.data.key)
    expect(store.get(target).items).toHaveLength(1)
    expect((await request('/keep', 'POST', { webPaneId: pane.id }, agentToken, true)).status).toBe(403)
    expect((await request('/keep', 'POST', { webPaneId: 'w-99999999' })).status).toBe(404)
  })
  it('streams owner-only uploads, caps bytes and files them straight into a group', async () => {
    await request('/groups', 'POST', { id: 'g', title: 'Group' })
    const upload = (auth: string, name = 'proof.txt', body = 'bytes', headers: Record<string, string> = {}) => http(`${base}/api/boards/${target}/upload?name=${encodeURIComponent(name)}&group=g`, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/octet-stream', ...(auth === agentToken ? { 'x-commando-pane': '%1' } : {}), ...headers }, body })
    expect((await upload(agentToken)).status).toBe(403)
    expect((await upload('owner', '../bad')).status).toBe(400)
    expect((await upload('owner', 'big', '', { 'content-length': String(5 * 1024 * 1024 + 1) })).status).toBe(413)
    expect((await upload('owner', 'big', 'x'.repeat(5 * 1024 * 1024 + 1))).status).toBe(413)
    const response = await upload('owner'), item = await response.json()
    expect(response.status).toBe(201); expect(item.source).toBe('user'); expect(item.ref.path).toContain('boards-files/')
    expect(store.get(target).placements[item.key]).toMatchObject({ group: 'g', fixed: true, source: 'user' })
  })
})

it('keeps built-in tabs as stable pinned snapshots and PR tabs as PR items', async () => {
  const first = await request('/keep', 'POST', { tab: 'changes', title: 'Changes', text: '+12 −4 in board.ts' })
  expect(first.status).toBe(200); expect(first.data).toMatchObject({ key: 'clip:panel-changes', kind: 'clip', source: 'user', pinned: true })
  const second = await request('/keep', 'POST', { tab: 'changes', title: 'Changes', text: 'Updated diff' })
  expect(second.data.key).toBe(first.data.key); expect(store.get(target).items).toHaveLength(1)
  expect(second.data.caption).toBe('Updated diff')
  const pr = await request('/keep', 'POST', { tab: 'pr:owner:repo:123', title: '#123', text: 'PR contents' })
  expect(pr.status).toBe(200); expect(pr.data).toMatchObject({ key: 'pr:owner/repo#123', kind: 'pr', pinned: true, source: 'user' })
  expect((await request('/keep', 'POST', { tab: 'arbitrary', title: 'bad', text: 'bad' })).status).toBe(400)
})

it('accepts a bounded real-path folder, copying temp input before its source disappears', async () => {
  const path = join(root, 'folder'); mkdirSync(path); writeFileSync(join(path, 'notes.txt'), 'Notes')
  const result = await request('/items', 'POST', { path })
  expect(result.status).toBe(201); expect(result.data.kind).toBe('file'); expect(result.data.ref.path).not.toBe(path)
  rmSync(path, { recursive: true })
  expect(store.view(target).items[0].state).toBe('open')
  expect((await request(`/items/${encodeURIComponent(result.data.key)}/revive`, 'POST', { anchorPaneId: '%1' })).data).toEqual({ path: result.data.ref.path })
})

describe('Board review protections', () => {
  it('requires binary content and an exact app Origin for cookie uploads, while owner tokens need no Origin', async () => {
    const upload = (headers: Record<string, string>) => http(`${base}/api/boards/${target}/upload?name=notes.txt`, { method: 'POST', headers, body: 'notes' })
    const cookie = { cookie: 'owner-session', 'content-type': 'application/octet-stream' }
    for (const origin of [undefined, 'null', 'http://localhost:9999', 'http://127.0.0.1', 'https://localhost', `${base}/path`]) {
      const response = await upload({ ...cookie, ...(origin ? { origin } : {}) })
      expect(response.status).toBe(403)
    }
    expect((await upload({ cookie: 'owner-session', origin: base, 'content-type': 'text/plain' })).status).toBe(415)
    expect((await upload({ ...cookie, origin: base })).status).toBe(201)
    expect((await upload({ authorization: 'Bearer owner', origin: 'http://localhost:9999', 'content-type': 'application/octet-stream' })).status).toBe(201)
    expect((await upload({ authorization: 'Bearer owner', 'content-type': 'text/plain' })).status).toBe(415)
  })

  it.each([undefined, null, 123, {}, ['group']])('rejects a non-string bulk group ID (%j) before changing or persisting the board', async (id) => {
    const item = (await request('/items', 'POST', { text: 'Keep' })).data
    store.flush(); const before = store.get(target), path = join(root, 'boards', `${target}.json`), disk = readFileSync(path, 'utf8')
    const response = await request('/bulk', 'POST', { keys: [item.key], newGroup: { id, title: 'Invalid', x: 0, y: 0, w: 464, h: 222 } })
    expect(response.status).toBe(400); expect(store.get(target)).toEqual(before)
    store.flush(); expect(readFileSync(path, 'utf8')).toBe(disk)
  })

  it.each(['keep', 'remove'])('does not let agents delete a user group or pinned/fixed members via items=%s', async (mode) => {
    for (const protection of ['user group', 'pinned item', 'fixed item']) {
      const id = protection.replace(' ', '-')
      await request('/groups', 'POST', { id, title: protection }, protection === 'user group' ? 'owner' : agentToken, true)
      const item = (await request('/items', 'POST', { text: protection, group: id }, agentToken, true)).data
      if (protection === 'pinned item') await request(`/items/${encodeURIComponent(item.key)}`, 'PATCH', { pinned: true })
      if (protection === 'fixed item') await request('/place', 'POST', { key: item.key, group: id })
      const before = store.get(target)
      expect((await request(`/groups/${id}?items=${mode}`, 'DELETE', undefined, agentToken, true)).status).toBe(409)
      expect(store.get(target)).toEqual(before)
      expect((await request(`/groups/${id}?items=${mode}`, 'DELETE')).status).toBe(200)
    }
  })

  it('rejects agent near/coordinate moves of fixed group members, retaining owner drag behavior', async () => {
    await request('/groups', 'POST', { id: 'g', title: 'Group' }, agentToken, true)
    await request('/groups', 'POST', { id: 'h', title: 'Anchor' }, agentToken, true)
    const item = (await request('/items', 'POST', { text: 'Fixed', group: 'g' })).data
    const before = store.get(target)
    for (const patch of [{ near: 'h' }, { x: 20 }, { y: 20 }, { w: 800 }, { h: 400 }]) {
      expect((await request('/groups/g', 'PATCH', patch, agentToken, true)).status).toBe(409)
      expect(store.get(target)).toEqual(before)
    }
    expect((await request('/groups/g', 'PATCH', { x: 50, y: 100 })).status).toBe(200)
    expect(store.get(target).placements[item.key]).toMatchObject({ x: before.placements[item.key].x + 50, y: before.placements[item.key].y + 100, fixed: true })
  })

  it.each(['upload', 'path'])('rolls back a managed %s when capture fails and preserves its source', async (kind) => {
    const path = join(root, 'source.txt'); writeFileSync(path, 'source')
    const spy = vi.spyOn(store, 'upsert').mockImplementation(() => { throw new Error('Capture failed') })
    const response = kind === 'upload'
      ? await http(`${base}/api/boards/${target}/upload?name=notes.txt`, { method: 'POST', headers: { authorization: 'Bearer owner', 'content-type': 'application/octet-stream' }, body: 'notes' })
      : await http(`${base}/api/boards/${target}/items`, { method: 'POST', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify({ path }) })
    expect(response.status).toBe(500); expect(existsSync(path)).toBe(true)
    expect(readdirSync(store.storageRoot())).toEqual([])
    spy.mockRestore()
  })

  it('also rolls back a copied path when later field validation fails', async () => {
    const path = join(root, 'source.txt'); writeFileSync(path, 'source')
    expect((await request('/items', 'POST', { path, origin: { bad: true } })).status).toBe(400)
    expect(readFileSync(path, 'utf8')).toBe('source')
    expect(readdirSync(store.storageRoot())).toEqual([])
  })
})

describe('temporary artifact entrypoints', () => {
  it.each([undefined, 'canvas'] as const)('keeps an HTML canvas, manifest and assets together (kind=%s)', async (kind) => {
    const dir = join(root, 'canvas'); mkdirSync(dir)
    writeFileSync(join(dir, 'canvas.json'), JSON.stringify({ title: 'Canvas', frames: [{ id: 'one', src: 'entry.html', x: 0, y: 0, w: 320, h: 200 }] }))
    writeFileSync(join(dir, 'entry.html'), '<img src="asset.svg">'); writeFileSync(join(dir, 'asset.svg'), '<svg/>')
    const result = await request('/items', 'POST', { path: join(dir, 'entry.html'), kind })
    expect(result.status).toBe(201)
    expect(result.data).toMatchObject({ kind: 'canvas', source: 'user', ref: { manifest: 'canvas.json' } })
    const { path, artifactId } = result.data.ref
    expect(path).not.toBe(dir); expect(artifacts.directory(artifactId)).toBe(path)
    expect(artifacts.hasDirectory(dir)).toBe(false)
    rmSync(dir, { recursive: true })
    expect(readFileSync(artifacts.resolve(artifactId, 'canvas.json')!, 'utf8')).toContain('entry.html')
    expect(readFileSync(artifacts.resolve(artifactId, 'entry.html')!, 'utf8')).toContain('asset.svg')
    expect(readFileSync(artifacts.resolve(artifactId, 'asset.svg')!, 'utf8')).toBe('<svg/>')
    expect(store.view(target).items[0].state).toBe('closed')
    const reopened = await request(`/items/${encodeURIComponent(result.data.key)}/revive`, 'POST', { anchorPaneId: '%1' })
    expect(reopened.status).toBe(200)
    expect(panes.get(reopened.data.webPaneId)?.content).toMatchObject({ kind: 'canvas', artifactId, manifest: 'canvas.json' })
  })

  it.each(['slides', 'guide', 'redline'] as const)('preserves an explicit %s entrypoint and its sibling assets', async (kind) => {
    const dir = join(root, kind); mkdirSync(dir)
    const entry = kind === 'guide' ? 'instructions.md' : 'entry.html'
    writeFileSync(join(dir, entry), kind === 'guide' ? '# Guide' : '<img src="asset.svg">'); writeFileSync(join(dir, 'asset.svg'), '<svg/>')
    const result = await request('/items', 'POST', { path: join(dir, entry), kind })
    expect(result.status).toBe(201); expect(result.data.kind).toBe(kind)
    const { path, artifactId } = result.data.ref
    expect(path).not.toBe(dir)
    expect(result.data.ref[kind === 'slides' ? 'manifest' : 'file']).toBe(entry)
    rmSync(dir, { recursive: true })
    expect(readFileSync(artifacts.resolve(artifactId, entry)!, 'utf8')).not.toBe('')
    expect(readFileSync(artifacts.resolve(artifactId, 'asset.svg')!, 'utf8')).toBe('<svg/>')
    const reopened = await request(`/items/${encodeURIComponent(result.data.key)}/revive`, 'POST', { anchorPaneId: '%1' })
    expect(reopened.status).toBe(200)
    if (kind === 'redline') expect(panes.get(reopened.data.webPaneId)?.url).toContain(`/artifacts/${artifactId}/${entry}`)
  })

  it.each(['per-file', 'aggregate'])('rejects the whole artifact when sibling assets exceed the %s cap', async (cap) => {
    const dir = join(root, 'canvas'); mkdirSync(dir)
    writeFileSync(join(dir, 'canvas.json'), '{}'); writeFileSync(join(dir, 'entry.html'), '<p>Canvas</p>')
    for (let i = 0; i < (cap === 'aggregate' ? 11 : 1); i++) {
      const file = join(dir, `asset-${i}`); writeFileSync(file, '')
      truncateSync(file, 5 * 1024 * 1024 + (cap === 'per-file' ? 1 : 0))
    }
    const before = store.get(target)
    const result = await request('/items', 'POST', { path: join(dir, 'entry.html'), kind: 'canvas' })
    expect(result.status).toBe(413); expect(result.data.error).toBe('Artifact directory exceeds snapshot size cap')
    expect(store.get(target)).toEqual(before)
    expect(artifacts.hasDirectory(dir)).toBe(false)
    expect(!existsSync(store.storageRoot()) || readdirSync(store.storageRoot()).length === 0).toBe(true)
    expect(readFileSync(join(dir, 'entry.html'), 'utf8')).toContain('Canvas')
  })
})

describe('artifact root and in-place regressions', () => {
  it.each([undefined, 'canvas', 'slides', 'guide', 'redline'] as const)('adds an entry at Downloads itself as a plain file despite kind=%s', async (kind) => {
    const os = await vi.importActual<typeof import('node:os')>('node:os')
    const home = join(root, 'home'), downloads = join(home, 'Downloads'); mkdirSync(downloads, { recursive: true })
    const name = kind === 'guide' ? 'report.md' : 'report.html'
    writeFileSync(join(downloads, 'canvas.json'), '{}'); writeFileSync(join(downloads, name), 'Report')
    const unrelated = join(downloads, 'large-unrelated'); writeFileSync(unrelated, ''); truncateSync(unrelated, 5 * 1024 * 1024 + 1)
    symlinkSync(join(root, 'missing'), join(downloads, 'unrelated-link'))
    vi.mocked(homedir).mockReturnValue(home)
    try {
      const result = await request('/items', 'POST', { path: join(downloads, name), kind })
      expect(result.status).toBe(201); expect(result.data.kind).toBe('file')
      const path = result.data.ref.path
      expect(path).not.toBe(join(downloads, name)); expect(readFileSync(path, 'utf8')).toBe('Report')
      expect(result.data.ref.manifest).toBeUndefined(); expect(result.data.ref.artifactId).toBeUndefined()
      expect(readdirSync(join(path, '..'))).toEqual([name])
      expect(artifacts.hasDirectory(downloads)).toBe(false)
    } finally { vi.mocked(homedir).mockImplementation(os.homedir) }
  })

  it.each([undefined, 'redline'] as const)('registers an artifact outside temporary roots in place without traversing the project (kind=%s)', async (kind) => {
    const project = realpathSync(mkdtempSync(join(process.cwd(), '.board-drop-project-')))
    try {
      writeFileSync(join(project, 'canvas.json'), '{}'); writeFileSync(join(project, 'entry.html'), '<p>Project entry</p>')
      symlinkSync(root, join(project, 'node_modules'))
      const large = join(project, 'large'); writeFileSync(large, ''); truncateSync(large, 5 * 1024 * 1024 + 1)
      const result = await request('/items', 'POST', { path: join(project, 'entry.html'), kind })
      expect(result.status).toBe(201); expect(result.data.kind).toBe(kind ?? 'canvas')
      expect(result.data.ref.path).toBe(project)
      expect(artifacts.directory(result.data.ref.artifactId)).toBe(project)
      expect(store.view(target).items[0].state).toBe('closed')
      expect(!existsSync(store.storageRoot()) || readdirSync(store.storageRoot()).length === 0).toBe(true)
    } finally { rmSync(project, { recursive: true, force: true }) }
  })
})
