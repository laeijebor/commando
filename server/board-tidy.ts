import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Board, BoardTidyScope, BoardTidySession, BoardTidyView } from '../shared/board.js'
import { isCommandoTargetId } from '../shared/pane-target.js'
import { BoardError, BoardStore, MAX_BOARD_STATE_BYTES, validateBoard } from './boards.js'

export const TIDY_TIMEOUT = 15 * 60_000
export const TIDY_UNDO_TTL = 24 * 60 * 60_000
const active = (s: BoardTidySession) => s.status === 'queued' || s.status === 'running'

export function boardTidyPrompt(id: string, scope: BoardTidyScope): string {
  return `Tidy this pane's Board: sort ${scope === 'all' ? 'all non-fixed items, including existing groups' : 'the Unplaced items'} into well-named groups next to related items/PRs. Add one-line captions to evidence; remove duplicate or noise links. Use --beside for tickets/Figma next to their PR; add arrows where they help. Never move fixed/user items or edit user groups/links. Use groups, not pixels. Leave anything unsure in Unplaced.\nUse node "$HOME/.commando/hooks/commando-board.mjs" list --json, then group/place/link/clip/remove (add <existing URL/path> --caption "..." updates evidence). Finish with node "$HOME/.commando/hooks/commando-board.mjs" tidy-done ${id} --summary "<one line>". Stop making Tidy changes if this session is stopped or expired (check list --json).`
}

type Options = {
  root?: string
  store: BoardStore | (() => BoardStore)
  agent: (targetId: string) => { paneId: string; provider: string; working: boolean } | undefined
  deliver: (paneId: string, prompt: string, requestId: string) => Promise<boolean>
  onError?: (error: unknown) => void
}

/** One durable undo point and owed prompt per board, independent of canvas feedback journals. */
export class BoardTidy {
  private readonly sessions = new Map<string, BoardTidySession>()
  private readonly sending = new Set<string>()
  private timer?: ReturnType<typeof setInterval>
  private get store(): BoardStore { return typeof this.options.store === 'function' ? this.options.store() : this.options.store }
  constructor(private readonly options: Options) {
    if (!options.root) return
    try {
      for (const file of readdirSync(options.root)) {
        const target = file.replace(/\.json$/, '')
        if (!isCommandoTargetId(target) || file !== `${target}.json`) continue
        try {
          const path = join(options.root, file), stat = lstatSync(path)
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BOARD_STATE_BYTES + 4096) continue
          const s = JSON.parse(readFileSync(path, 'utf8')) as BoardTidySession
          if (!validateBoard(s.before, target) || !/^[0-9a-f-]{36}$/.test(s.id) || !['unplaced', 'all'].includes(s.scope) || !['queued', 'running', 'done', 'stopped', 'expired'].includes(s.status) || !Number.isSafeInteger(s.requestedAt) || !Number.isSafeInteger(s.userChangesSince) || s.userChangesSince < 0 || (s.status === 'running' && !Number.isSafeInteger(s.startedAt))) throw new Error('Invalid Tidy session')
          this.sessions.set(target, s)
        } catch (error) { options.onError?.(error) }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.onError?.(error) }
  }
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => { void this.tick().catch((error) => this.options.onError?.(error)) }, 1000)
    this.timer.unref()
    void this.tick().catch((error) => this.options.onError?.(error))
  }
  close(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined }
  agent(targetId: string) { const a = this.options.agent(targetId); return a && { provider: a.provider, working: a.working } }
  view(targetId: string): BoardTidyView | undefined {
    const s = this.sessions.get(targetId)
    if (!s) return
    const { before: _before, ...view } = s
    return { ...view, undoAvailable: !active(s) && !s.undone && Date.now() - s.requestedAt < TIDY_UNDO_TTL }
  }
  retainedBoards(): Board[] {
    return [...this.sessions.values()].filter((s) => !s.undone && Date.now() - s.requestedAt < TIDY_UNDO_TTL).map((s) => s.before)
  }
  request(targetId: string, scope: BoardTidyScope): BoardTidyView {
    if (this.sessions.has(targetId) && active(this.sessions.get(targetId)!)) throw new BoardError(409, 'This board already has an active Tidy')
    if (!this.options.agent(targetId)) throw new BoardError(409, 'This pane has no agent')
    const s: BoardTidySession = { id: randomUUID(), scope, status: 'queued', requestedAt: Date.now(), before: this.store.get(targetId), userChangesSince: 0 }
    this.persist(s)
    this.sessions.set(targetId, s)
    this.store.notify(targetId)
    return this.view(targetId)!
  }
  private session(target: string, id: string): BoardTidySession {
    const s = this.sessions.get(target)
    if (!s || s.id !== id) throw new BoardError(404, 'Tidy is not the most recent session for this board')
    return s
  }
  done(target: string, id: string, summary: string): void {
    const s = this.session(target, id)
    if (s.status === 'running' && Date.now() - s.startedAt! >= TIDY_TIMEOUT) this.finish(s, 'expired', 'Tidy finished without a summary')
    if (s.status !== 'running') throw new BoardError(409, 'Tidy is not running')
    this.finish(s, 'done', summary)
  }
  stop(target: string, id: string): void {
    const s = this.session(target, id)
    if (!active(s)) throw new BoardError(409, 'Tidy has already finished')
    this.finish(s, 'stopped', 'Tidy stopped · changes so far kept')
  }
  undo(target: string, id: string, expectedUserChanges?: number): void {
    const s = this.session(target, id)
    if (!this.view(target)?.undoAvailable) throw new BoardError(409, 'Tidy undo is unavailable')
    if (expectedUserChanges !== undefined && expectedUserChanges !== s.userChangesSince) throw new BoardError(409, 'Board changed; review Undo again')
    this.store.restore(s.before)
    s.undone = true
    this.changed(s)
  }
  noteUserChange(target: string): void {
    const s = this.sessions.get(target)
    if (!s || active(s) || s.undone) return
    s.userChangesSince++
    this.changed(s)
  }
  private finish(s: BoardTidySession, status: 'done' | 'stopped' | 'expired', summary: string): void {
    Object.assign(s, { status, summary, finishedAt: Date.now(), userChangesSince: 0 })
    this.changed(s)
  }
  private changed(s: BoardTidySession): void { this.persist(s); this.store.notify(s.before.targetId) }
  private persist(s: BoardTidySession): void {
    if (!this.options.root) return
    mkdirSync(this.options.root, { recursive: true, mode: 0o700 })
    const path = join(this.options.root, `${s.before.targetId}.json`), tmp = `${path}.${randomUUID()}.tmp`
    try { writeFileSync(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' }); renameSync(tmp, path) }
    finally { rmSync(tmp, { force: true }) }
  }
  async tick(): Promise<void> {
    for (const [target, s] of this.sessions) {
      if (s.status === 'running' && Date.now() - s.startedAt! >= TIDY_TIMEOUT) this.finish(s, 'expired', 'Tidy finished without a summary')
      if (s.status !== 'queued' || this.sending.has(target)) continue
      const agent = this.options.agent(target)
      if (!agent) continue
      this.sending.add(target)
      try {
        // Failed submissions stay owed; CanvasPush handles host/terminal availability.
        if (await this.options.deliver(agent.paneId, boardTidyPrompt(s.id, s.scope), `board-tidy-${s.id}`) && s.status === 'queued') {
          s.status = 'running'; s.startedAt = Date.now(); this.changed(s)
        }
      } finally { this.sending.delete(target) }
    }
  }
}
