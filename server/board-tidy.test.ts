import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BoardTidy, boardTidyPrompt, TIDY_TIMEOUT, TIDY_UNDO_TTL } from './board-tidy.js'
import { BoardStore, boardInput } from './boards.js'
import { CanvasPush } from './canvas-push.js'
import type { AgentStatus } from '../shared/protocol.js'
const target = '00000000-0000-4000-8000-000000000001'
let root: string, store: BoardStore, tidy: BoardTidy
let status: AgentStatus, idle: boolean, chat: boolean
let terminal: ReturnType<typeof vi.fn<() => Promise<void>>>, sendChat: ReturnType<typeof vi.fn<() => boolean>>
let push: CanvasPush
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-03T12:00:00Z'))
  root = realpathSync(mkdtempSync(join(tmpdir(), 'board-tidy-')))
  status = { paneId: '%1', provider: 'codex', status: 'working' } as AgentStatus
  idle = true; chat = false; terminal = vi.fn(async () => {}); sendChat = vi.fn(() => true)
  store = new BoardStore({ root: join(root, 'boards'), snapshotRoot: join(root, 'snapshots'), retainedBoards: () => tidy?.retainedBoards() ?? [] })
  push = new CanvasPush({ pane: () => undefined, title: () => '', owns: () => chat, status: () => status, sendChat, sendTerminal: terminal, chatIdle: () => idle })
  tidy = makeTidy()
})
function makeTidy() {
  return new BoardTidy({ root: join(root, 'tidy'), store, agent: () => ({ paneId: '%1', provider: 'codex', working: status.status !== 'done' }), deliver: (pane, text, id) => push.deliverPrompt(pane, text, id) })
}
afterEach(() => { tidy.close(); store.flush(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }) })
describe('Board Tidy', () => {
  it('owes a busy terminal, persists queued state across restart, delivers once and finishes', async () => {
    const s = tidy.request(target, 'unplaced')
    expect(s).toMatchObject({ status: 'queued', undoAvailable: false }); expect(s).not.toHaveProperty('before')
    await tidy.tick(); expect(terminal).not.toHaveBeenCalled()
    tidy = makeTidy(); expect(tidy.view(target)?.id).toBe(s.id)
    status.status = 'done'; await Promise.all([tidy.tick(), tidy.tick()]); await tidy.tick()
    expect(terminal).toHaveBeenCalledExactlyOnceWith('%1', boardTidyPrompt(s.id, 'unplaced'))
    expect(tidy.view(target)).toMatchObject({ status: 'running', startedAt: Date.now() })
    tidy.done(target, s.id, 'Sorted 3 items')
    expect(tidy.view(target)).toMatchObject({ status: 'done', summary: 'Sorted 3 items', undoAvailable: true })
    expect(() => tidy.done(target, s.id, 'Again')).toThrow('not running')
  })
  it('waits for a chat turn and retries disconnected delivery through the same host sender', async () => {
    chat = true; idle = false
    tidy.request(target, 'all'); await tidy.tick(); expect(sendChat).not.toHaveBeenCalled()
    idle = true; sendChat.mockReturnValueOnce(false)
    await tidy.tick(); expect(tidy.view(target)?.status).toBe('queued')
    await tidy.tick(); expect(tidy.view(target)?.status).toBe('running')
    expect(sendChat).toHaveBeenCalledTimes(2); expect(terminal).not.toHaveBeenCalled()
  })
  it('allows one active session and stopping cancels an owed prompt', async () => {
    const s = tidy.request(target, 'unplaced')
    expect(() => tidy.request(target, 'all')).toThrow('already has an active')
    tidy.stop(target, s.id); status.status = 'done'; await tidy.tick()
    expect(terminal).not.toHaveBeenCalled(); expect(tidy.view(target)?.status).toBe('stopped')
    const latest = tidy.request(target, 'all'); expect(latest.id).not.toBe(s.id)
    expect(() => tidy.undo(target, s.id, 0)).toThrow('most recent')
  })
  it('stops running Tidy, keeping partial changes and undo', async () => {
    status.status = 'done'; const s = tidy.request(target, 'all'); await tidy.tick()
    store.group(target, 'evidence', { title: 'Evidence' }, 'agent', true)
    tidy.stop(target, s.id); expect(store.get(target).groups).toHaveLength(1)
    expect(tidy.view(target)).toMatchObject({ status: 'stopped', undoAvailable: true })
    tidy.undo(target, s.id, 0); expect(store.get(target).groups).toEqual([])
    expect(tidy.view(target)).toMatchObject({ status: 'stopped', undone: true, undoAvailable: false })
  })
  it('expires 15 minutes after delivery, never while queued, with undo for 24h', async () => {
    const s = tidy.request(target, 'all'); tidy.start()
    await vi.advanceTimersByTimeAsync(TIDY_TIMEOUT + 1000); expect(tidy.view(target)?.status).toBe('queued')
    status.status = 'done'; await tidy.tick()
    await vi.advanceTimersByTimeAsync(TIDY_TIMEOUT - 1); expect(tidy.view(target)?.status).toBe('running')
    await vi.advanceTimersByTimeAsync(1001)
    expect(tidy.view(target)).toMatchObject({ status: 'expired', summary: 'Tidy finished without a summary', undoAvailable: true })
    vi.setSystemTime(s.requestedAt + TIDY_UNDO_TTL)
    expect(() => tidy.undo(target, s.id, 0)).toThrow('unavailable'); expect(tidy.retainedBoards()).toEqual([])
  })
  it('restores removed items, captions, groups, placements and arrows exactly, retaining managed files', async () => {
    const path = store.storeUpload('evidence.png', Buffer.from('image'))
    const a = store.upsert(target, boardInput({ path, caption: 'Before caption' }, 'agent'))
    const b = store.upsert(target, boardInput({ text: 'Second caption' }, 'agent'))
    store.group(target, 'spec', { title: 'Spec' }, 'agent', true)
    store.place(target, a.key, { group: 'spec' }, 'agent'); store.link(target, a.key, b.key, 'supports')
    const before = store.get(target)
    status.status = 'done'; const s = tidy.request(target, 'all'); await tidy.tick()
    store.patch(target, b.key, { caption: 'Changed' }, 'agent'); store.remove(target, a.key, 'agent'); store.removeGroup(target, 'spec', 'keep', 'agent'); store.flush()
    expect(existsSync(path)).toBe(true)
    tidy.done(target, s.id, 'Done')
    store.patch(target, b.key, { caption: 'User edit' }, 'user'); tidy.noteUserChange(target)
    expect(tidy.view(target)?.userChangesSince).toBe(1)
    expect(() => tidy.undo(target, s.id, 0)).toThrow('Board changed')
    tidy.undo(target, s.id, 1)
    const after = store.get(target)
    expect({ ...after, rev: before.rev }).toEqual(before); expect(after.rev).toBeGreaterThan(before.rev)
    tidy = makeTidy(); expect(tidy.view(target)).toMatchObject({ status: 'done', undone: true })
  })
  it('does not relabel a stopped in-flight delivery as running', async () => {
    status.status = 'done'; let finish!: () => void
    terminal.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const s = tidy.request(target, 'all'), delivery = tidy.tick()
    tidy.stop(target, s.id); finish(); await delivery; expect(tidy.view(target)?.status).toBe('stopped')
  })
  it('reloads a running session and expires it rather than submitting the prompt again', async () => {
    status.status = 'done'; const s = tidy.request(target, 'all'); await tidy.tick()
    tidy = makeTidy(); expect(tidy.view(target)?.status).toBe('running')
    vi.setSystemTime(Date.now() + TIDY_TIMEOUT); await tidy.tick()
    expect(tidy.view(target)).toMatchObject({ id: s.id, status: 'expired', undoAvailable: true })
    expect(terminal).toHaveBeenCalledTimes(1)
  })
  it('keeps terminal failures owed and respects the shared canvas paste lock', async () => {
    status.status = 'done'; terminal.mockRejectedValueOnce(new Error('No terminal'))
    tidy.request(target, 'unplaced'); await tidy.tick(); expect(tidy.view(target)?.status).toBe('queued')
    await tidy.tick(); expect(tidy.view(target)?.status).toBe('running')
    const sending = new Set(['%1'])
    const locked = new CanvasPush({ sending, pane: () => undefined, title: () => '', owns: () => false, status: () => status, sendChat, sendTerminal: terminal })
    expect(await locked.deliverPrompt('%1', 'Tidy', 'id')).toBe(false)
    sending.clear(); expect(await locked.deliverPrompt('%1', 'Tidy', 'id')).toBe(true)
  })
  it('snapshots the short prompt with hard rules and completion id', () => {
    expect(boardTidyPrompt('session-id', 'unplaced')).toMatchInlineSnapshot(`
      "Tidy this pane's Board: sort the Unplaced items into well-named groups next to related items/PRs. Add one-line captions to evidence; remove duplicate or noise links. Use --beside for tickets/Figma next to their PR; add arrows where they help. Never move fixed/user items or edit user groups/links. Use groups, not pixels. Leave anything unsure in Unplaced.
      Use node \"$HOME/.commando/hooks/commando-board.mjs\" list --json, then group/place/link/clip/remove (add <existing URL/path> --caption \"...\" updates evidence). Finish with node \"$HOME/.commando/hooks/commando-board.mjs\" tidy-done session-id --summary \"<one line>\". Stop making Tidy changes if this session is stopped or expired (check list --json)."
    `)
    expect(boardTidyPrompt('id', 'all')).toContain('all non-fixed items, including existing groups')
  })
})
