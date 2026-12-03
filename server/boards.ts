import { managedBoardDirectory, prepareBoardDrop, prepareBoardDropInput, reclaimBoardStorage, rollbackBoardStorage, storeBoardUpload, type BoardStoragePolicy, type PreparedBoardDropInput } from './board-drops.js'
import { isBuiltinPanelKey, parsePrPanelKey } from '../shared/web-pane-placement.js'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { BOARD_ARTIFACT_ID, BOARD_ID, BOARD_ITEM_KEY, BOARD_ITEM_KINDS, BOARD_SNAPSHOT_ID, boardPrRefForUrl, boardItemKeyForCanvas, boardItemKeyForClip, boardItemKeyForFile, boardItemKeyForGuide, boardItemKeyForPr, boardItemKeyForRedline, boardItemKeyForUrl, normalizeBoardUrl, parseWorkLink, workLinkTitle, type Board, type BoardGroup, type BoardItem, type BoardItemKind, type BoardItemSource, type BoardItemState, type BoardLink, type BoardPlacement, type BoardView } from '../shared/board.js'
import type { PrSummary } from '../shared/pr-types.js'
import { redlineArtifactId } from '../shared/chat-tile-events.js'
import { canvasRelativePath } from '../shared/canvas-manifest.js'
import { guideRelativePath } from '../shared/guide.js'
import { isCommandoTargetId } from '../shared/pane-target.js'
import { isReadOnlyWebPane, type AgentSessionRef, type SessionBrief, type WebPane } from '../shared/protocol.js'
import { closedWebPaneKind, revivable } from './closed-web-panes.js'
import { isPanePrRef } from './pane-pr-records.js'
import type { RedlineArtifactRegistry } from './redline-artifacts.js'
import type { OpenWebPaneInput, WebPaneService } from './web-panes.js'
import { CANVAS_SNAPSHOT_ENTRY_LIMIT, CANVAS_SNAPSHOT_FILE_LIMIT, CANVAS_SNAPSHOT_INPUT_LIMIT, CANVAS_SNAPSHOT_TOTAL_LIMIT } from './canvas-snapshots.js'

export const BOARD_AUTO_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_BOARD_ITEMS = 500
export const MAX_BOARD_HISTORY = 2000
export const MAX_BOARD_STATE_BYTES = 16 * 1024 * 1024
const fingerprintHash = (value: string) => /^sha256:[0-9a-f]{64}$/.test(value) ? value : `sha256:${createHash('sha256').update(value).digest('hex')}`
export const defaultBoardsPath = (port: number) => join(homedir(), '.commando', `boards-${port}`)
export const defaultBoardSnapshotsPath = (port: number) => join(homedir(), '.commando', `board-snapshots-${port}`)
export class BoardError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
const clone = <T>(value: T): T => structuredClone(value)
const sources = ['auto', 'agent', 'user']
export const BOARD_GROUP_TONES = ['accent', 'blue', 'green', 'amber', 'pink', 'teal']
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1e7
const safeText = (s: unknown, max = 8192): s is string => typeof s === 'string' && s.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const sourceValid = (v: unknown): v is BoardItemSource => typeof v === 'string' && sources.includes(v)
const overlaps = (a: Pick<BoardGroup, 'x' | 'y' | 'w' | 'h'>, b: Pick<BoardGroup, 'x' | 'y' | 'w' | 'h'>) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
export const isBoardFileItem = (item: BoardItem) => ['screenshot', 'video', 'file'].includes(item.kind) || (item.kind === 'diagram' && !!item.ref.path)

type UrlItem = Pick<BoardItem, 'key' | 'kind' | 'ref'>
/** Keys retain the original page identity when a snapshot changes its serving URL. */
function urlIdentity(item: UrlItem): { url: string; engine?: WebPane['engine'] } | undefined {
  if (!['page', 'redline', 'link'].includes(item.kind) || !item.ref.url) return
  const qualified = /^(?:page|redline):(webkit|chromium):(https?:.*)$/.exec(item.key)
  const legacy = /^(?:page|redline|url):(https?:.*)$/.exec(item.key)
  return { url: normalizeBoardUrl(qualified?.[2] ?? legacy?.[1] ?? item.ref.url), engine: item.ref.engine ?? qualified?.[1] as WebPane['engine'] | undefined }
}
function matchingUrlItem(items: readonly BoardItem[], input: UrlItem): BoardItem | undefined {
  const identity = urlIdentity(input)
  if (!identity) return
  const matches = items.filter((item) => urlIdentity(item)?.url === identity.url)
  if (identity.engine) return matches.find((item) => urlIdentity(item)?.engine === identity.engine) ?? matches.find((item) => !urlIdentity(item)?.engine)
  // Manual URL adds do not choose an engine. Prefer WebKit, then an existing
  // unbound card, then the first other engine; never create a third card.
  return matches.find((item) => urlIdentity(item)?.engine === 'webkit') ?? matches.find((item) => !urlIdentity(item)?.engine) ?? matches[0]
}

/** Normalize old raw engine keys and merge their aliases without losing Board references. */
function migrateUrlItems(board: Board, history: Record<string, string>): boolean {
  const before = JSON.stringify(board), original = board.items, aliases = new Map<string, string>(), items: BoardItem[] = []
  const priority = (item: BoardItem) => item.source === 'user' ? 2 : item.source === 'agent' ? 1 : 0
  // Resolve engine-qualified cards before attaching engine-unspecified manual adds.
  for (const old of [...original].sort((a, b) => Number(!!urlIdentity(b)?.engine) - Number(!!urlIdentity(a)?.engine))) {
    const item = clone(old), qualified = /^(page|redline):(webkit|chromium):(https?:.*)$/.exec(item.key)
    if (qualified) { item.key = `${qualified[1]}:${qualified[2]}:${normalizeBoardUrl(qualified[3])}`; item.ref.engine ??= qualified[2] as WebPane['engine'] }
    const existing = matchingUrlItem(items, item)
    if (!existing) { items.push(item); aliases.set(old.key, item.key); continue }
    const preferred = priority(item) > priority(existing) || priority(item) === priority(existing) && item.updatedAt > existing.updatedAt ? item : existing
    const other = preferred === item ? existing : item
    const bindings = [existing, item].filter((i) => i.ref.webPaneId).sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt))
    const bound = bindings[0] ?? (urlIdentity(existing)?.engine ? existing : item)
    const merged: BoardItem = { ...other, ...preferred, key: existing.key, kind: bound.kind, ref: { ...other.ref, ...preferred.ref, ...bound.ref }, addedAt: Math.min(existing.addedAt, item.addedAt), updatedAt: Math.max(existing.updatedAt, item.updatedAt) }
    if (existing.closedAt !== undefined || item.closedAt !== undefined) merged.closedAt = Math.max(existing.closedAt ?? 0, item.closedAt ?? 0)
    items[items.indexOf(existing)] = merged
    aliases.set(old.key, existing.key)
  }
  const order = new Map<string, number>(), placements: Board['placements'] = {}, scores = new Map<string, number>()
  original.forEach((item, index) => {
    const key = aliases.get(item.key)!
    order.set(key, Math.min(order.get(key) ?? index, index))
    const placement = board.placements[item.key], score = (placement?.fixed ? 10 : 0) + priority(item)
    if (placement && score > (scores.get(key) ?? -1)) { placements[key] = placement; scores.set(key, score) }
  })
  board.items = items.sort((a, b) => order.get(a.key)! - order.get(b.key)!)
  board.placements = placements
  board.links = board.links.map((link) => ({ ...link, from: aliases.get(link.from) ?? link.from, to: aliases.get(link.to) ?? link.to }))
  for (const [key, value] of Object.entries(history)) {
    const alias = aliases.get(key)
    if (alias && alias !== key) { delete history[key]; history[alias] = value }
  }
  return JSON.stringify(board) !== before
}

/** Absolute board coordinates; append into a free cell, including cells occupied by fixed items. */
export function packBoardItem(board: Board, key: string, groupId: string, after?: BoardPlacement): { placement: BoardPlacement; group: BoardGroup } {
  const group = board.groups.find((g) => g.id === groupId)
  if (!group) throw new BoardError(404, 'Group does not exist')
  const columns = Math.max(1, Math.floor((group.w - 24) / 220))
  const placed = Object.entries(board.placements).filter(([k, p]) => k !== key && p.group === groupId).map(([, p]) => p)
  let cell = 0
  // Appending preserves the reading order; fixed placements can occupy arbitrary cells.
  for (const p of placed) cell = Math.max(cell, Math.ceil(Math.max(0, p.y - group.y - 40) / 170) * columns + Math.ceil(Math.max(0, p.x - group.x - 12) / 220) + 1)
  if (after) {
    cell = Math.floor(Math.max(0, after.y - group.y - 40) / 170) * columns + Math.floor(Math.max(0, after.x - group.x - 12) / 220) + 1
    while (placed.some((p) => overlaps({ x: group.x + 12 + (cell % columns) * 220, y: group.y + 40 + Math.floor(cell / columns) * 170, w: 208, h: 158 }, { ...p, w: 208, h: 158 }))) cell++
  }
  const placement = { group: groupId, x: group.x + 12 + (cell % columns) * 220, y: group.y + 40 + Math.floor(cell / columns) * 170 }
  return { placement, group: { ...group, h: Math.max(group.h, placement.y - group.y + 170 + 12) } }
}

export function packBoardGroup(groups: readonly BoardGroup[], group: BoardGroup, near?: string): BoardGroup {
  const anchor = near ? groups.find((g) => g.id === near) : undefined
  if (near && !anchor) throw new BoardError(404, 'Near group does not exist')
  const result = { ...group, x: anchor ? anchor.x + anchor.w + 32 : 0, y: anchor ? anchor.y : groups.length ? Math.max(...groups.map((g) => g.y + g.h)) + 32 : 0 }
  for (;;) {
    const collisions = groups.filter((g) => overlaps(result, g))
    if (!collisions.length) return result
    result.y = Math.max(...collisions.map((g) => g.y + g.h + 32))
  }
}

function validItem(value: unknown): value is BoardItem {
  if (!record(value) || !safeText(value.key) || !BOARD_ITEM_KEY.test(value.key) || !BOARD_ITEM_KINDS.includes(value.kind as BoardItemKind) || !safeText(value.title, 500) || !value.title.trim() || !sourceValid(value.source) || !record(value.ref)) return false
  if (![value.addedAt, value.updatedAt].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) return false
  if (value.closedAt !== undefined && (typeof value.closedAt !== 'number' || !Number.isSafeInteger(value.closedAt) || value.closedAt < 0)) return false
  const ref = value.ref
  for (const key of ['url', 'path', 'manifest', 'file', 'artifactId', 'webPaneId', 'snapshotId']) if (ref[key] !== undefined && !safeText(ref[key])) return false
  if (ref.service !== undefined && !['linear', 'figma', 'jira', 'github-issue'].includes(ref.service as string)) return false
  if (ref.autoPlace !== undefined && ref.autoPlace !== false) return false
  if (ref.headRefName !== undefined && !safeText(ref.headRefName, 500)) return false
  if (ref.bodyExcerpt !== undefined && !safeText(ref.bodyExcerpt, 16000)) return false
  if (ref.engine !== undefined && !['webkit', 'chromium'].includes(ref.engine as string)) return false
  if (ref.url !== undefined) { try { normalizeBoardUrl(ref.url as string) } catch { return false } }
  if (ref.path !== undefined && !isAbsolute(ref.path as string)) return false
  if (ref.artifactId !== undefined && !BOARD_ARTIFACT_ID.test(ref.artifactId as string)) return false
  if (ref.snapshotAt !== undefined && (typeof ref.snapshotAt !== 'number' || !Number.isSafeInteger(ref.snapshotAt) || ref.snapshotAt < 0)) return false
  if (ref.snapshotId !== undefined && !BOARD_SNAPSHOT_ID.test(ref.snapshotId as string)) return false
  if (ref.webPaneId !== undefined && !/^w-[0-9a-f]{8}$/.test(ref.webPaneId as string)) return false
  if (ref.manifest !== undefined && !canvasRelativePath(ref.manifest)) return false
  if (ref.file !== undefined && !canvasRelativePath(ref.file)) return false
  if (ref.pr !== undefined && !isPanePrRef(ref.pr)) return false
  if (value.thumb !== undefined && (!record(value.thumb) || typeof value.thumb.hash !== 'string' || !/^[0-9a-f]{64}$/.test(value.thumb.hash) || ![value.thumb.w, value.thumb.h].every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 16384))) return false
  if (value.preview !== undefined && (!record(value.preview) || Object.entries(value.preview).some(([k, v]) => !['title', 'description', 'siteName', 'image', 'favicon'].includes(k) || !safeText(v, 2000) || (['image', 'favicon'].includes(k) && !/^[0-9a-f]{64}$/.test(v as string))))) return false
  if (value.caption !== undefined && !safeText(value.caption, 16000)) return false
  if (value.pinned !== undefined && typeof value.pinned !== 'boolean') return false
  if (value.tone !== undefined && !['decision', 'gotcha', 'note'].includes(value.tone as string)) return false
  if (value.origin !== undefined) {
    if (!record(value.origin) || !Number.isSafeInteger(value.origin.at) || (value.origin.at as number) < 0) return false
    for (const field of ['messageId', 'conversation', 'pageTitle']) if (value.origin[field] !== undefined && !safeText(value.origin[field], 500)) return false
    if (value.origin.prompt !== undefined && !safeText(value.origin.prompt)) return false
    const session = value.origin.agentSession
    if (session !== undefined && (!record(session) || !['claude', 'codex', 'opencode', 'cursor', 'muse', 'deepseek', 'unknown'].includes(session.provider as string) || typeof session.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(session.id))) return false
  }
  return true
}
export function validateBoard(value: unknown, targetId: string): value is Board {
  if (!record(value) || value.targetId !== targetId || !Number.isSafeInteger(value.rev) || (value.rev as number) < 0 || !Array.isArray(value.items) || value.items.length > MAX_BOARD_ITEMS || !value.items.every(validItem) || !Array.isArray(value.groups) || value.groups.length > 500 || !Array.isArray(value.links) || value.links.length > 2000 || !record(value.placements)) return false
  const keys = new Set(value.items.map((i) => i.key))
  const ids = new Set<string>()
  for (const g of value.groups) {
    if (!record(g) || typeof g.id !== 'string' || !BOARD_ID.test(g.id) || ids.has(g.id) || keys.has(g.id) || !safeText(g.title, 500) || !sourceValid(g.by) || ![g.x, g.y, g.w, g.h].every(finite) || (g.w as number) < 244 || (g.h as number) < 100 || (g.tone !== undefined && !BOARD_GROUP_TONES.includes(g.tone as string))) return false
    ids.add(g.id)
  }
  if (keys.size !== value.items.length) return false
  for (const [key, p] of Object.entries(value.placements)) if (!keys.has(key) || !record(p) || !finite(p.x) || !finite(p.y) || (p.fixed !== undefined && typeof p.fixed !== 'boolean') || (p.source !== undefined && !sourceValid(p.source)) || (p.caption !== undefined && !safeText(p.caption, 500)) || (p.group !== undefined && !ids.has(p.group as string))) return false
  const endpoints = new Set([...keys, ...ids]), links = new Set<string>()
  for (const l of value.links) {
    if (!record(l) || typeof l.id !== 'string' || !BOARD_ID.test(l.id) || links.has(l.id) || !endpoints.has(l.from as string) || !endpoints.has(l.to as string) || (l.label !== undefined && !safeText(l.label, 500))) return false
    links.add(l.id)
  }
  return true
}

type BoardPrCapture = {
  repo: string; number: number; title?: string; url?: string; updatedAt?: string; state?: string
  headRefName?: string; bodyExcerpt?: string
  preview?: Partial<Pick<PrSummary, 'headRefName' | 'bodyExcerpt'>>
}
/** PR lists nest full metadata in preview; direct and persisted refs may be flat. */
function normalizeBoardPr(input: BoardPrCapture) {
  const { preview, ...pr } = input
  return {
    ...pr,
    headRefName: (pr.headRefName ?? preview?.headRefName)?.slice(0, 500),
    bodyExcerpt: (pr.bodyExcerpt ?? preview?.bodyExcerpt)?.slice(0, 16000),
  }
}

type InputItem = Pick<BoardItem, 'key' | 'kind' | 'title' | 'source' | 'ref'> & Partial<Pick<BoardItem, 'origin' | 'caption' | 'tone' | 'pinned' | 'thumb' | 'preview'>>
type Options = {
  root?: string
  snapshotRoot?: string
  managedStorageLimit?: number
  origin?: string
  artifacts?: RedlineArtifactRegistry
  webPanes?: WebPaneService
  now?: () => number
  onChange?: (targetId: string, rev: number) => void
  onError?: (error: unknown) => void
  onRead?: (targetId: string) => void
  retainedBoards?: () => readonly Board[]
}

/** Per-target durable boards. Derived state is never written to disk. */
export class BoardStore {
  private readonly boards = new Map<string, Board>()
  private readonly observed = new Map<string, Record<string, string>>()
  private readonly backfilledClosedTabs = new Map<string, Set<string>>()
  private readonly folderScans = new Map<string, number>()
  private readonly folderErrors = new Map<string, Set<string>>()
  private readonly dirty = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly now: () => number
  constructor(private readonly options: Options = {}) {
    this.now = options.now ?? Date.now
    if (options.root) {
      try {
        for (const name of readdirSync(options.root)) {
          const targetId = name.replace(/\.json$/, '')
          if (name !== `${targetId}.json` || !isCommandoTargetId(targetId)) continue
          try {
            const path = join(options.root, name)
            if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) continue
            if (statSync(path).size > MAX_BOARD_STATE_BYTES) throw new Error(`Board state exceeds the 16 MiB limit: ${path}`)
            const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
            if (!record(data) || !validateBoard(data.board, targetId)) throw new Error(`Invalid board ${targetId}`)
            const board = clone(data.board)
            for (const item of board.items) delete (item as BoardItem & { state?: string }).state
            this.boards.set(targetId, board)
            if (Array.isArray(data.backfilledClosedTabs)) this.backfilledClosedTabs.set(targetId, new Set(data.backfilledClosedTabs.filter((id): id is string => typeof id === 'string' && /^w-[0-9a-f]{8}$/.test(id))))
            if (record(data.observed)) this.observed.set(targetId, Object.fromEntries(Object.entries(data.observed).filter(([k, v]) => BOARD_ITEM_KEY.test(k) && typeof v === 'string').slice(-MAX_BOARD_HISTORY).map(([k, v]) => [k, fingerprintHash(v as string)])) as Record<string, string>)
            if (migrateUrlItems(board, this.observed.get(targetId) ?? {})) this.save(board)
          } catch (error) { this.report(error) }
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.onError?.(error) }
    }
    this.prune()
  }
  private board(targetId: string): Board {
    if (!isCommandoTargetId(targetId)) throw new BoardError(400, 'Invalid board target id')
    return this.boards.get(targetId) ?? { targetId, rev: 0, items: [], groups: [], placements: {}, links: [] }
  }
  get(targetId: string): Board { this.prune(targetId); return clone(this.board(targetId)) }
  view(targetId: string): BoardView {
    const b = this.get(targetId)
    const paths = new Map<string, boolean>()
    this.options.onRead?.(targetId)
    return { ...b, items: b.items.map((i) => ({ ...i, state: this.state(i, targetId, paths) })) }
  }
  targets(): string[] { return [...this.boards.keys()] }
  /** Restore content exactly, keeping revisions monotonic for connected clients. */
  restore(snapshot: Board): void {
    this.save({ ...clone(snapshot), rev: this.get(snapshot.targetId).rev })
  }
  notify(targetId: string): void { this.save(this.get(targetId)) }
  /** Derived previews do not change source, user edits, placements, or auto-retention timestamps. */
  setPreview(targetId: string, key: string, patch: Pick<Partial<BoardItem>, 'thumb' | 'preview'>): void {
    const b = this.get(targetId), item = b.items.find((i) => i.key === key)
    if (!item) return
    const next = { ...item, ...patch }
    if (JSON.stringify(next) === JSON.stringify(item)) return
    if (!validItem(next)) throw new BoardError(400, 'Invalid board preview')
    b.items[b.items.indexOf(item)] = next
    this.save(b)
  }
  item(targetId: string, key: string): BoardItem {
    const item = this.get(targetId).items.find((i) => i.key === key)
    if (!item) throw new BoardError(404, 'Board item does not exist')
    return item
  }
  private report(error: unknown): void {
    if (this.options.onError) this.options.onError(error)
    else console.error('[commando] Board persistence failed', error)
  }
  private save(board: Board): void {
    if (!validateBoard({ ...board, rev: board.rev + 1 }, board.targetId)) throw new BoardError(400, 'Invalid completed board')
    const payload = JSON.stringify({ version: 1, board: { ...board, rev: board.rev + 1 }, backfilledClosedTabs: [...this.backfilledClosedTabs.get(board.targetId) ?? []], observed: {} })
    if (Buffer.byteLength(payload) > MAX_BOARD_STATE_BYTES) throw new BoardError(413, 'Board state exceeds the 16 MiB limit')
    const previous = this.boards.get(board.targetId)
    const removedManaged = this.options.root && previous?.items.some((item) => item.ref.path && managedBoardDirectory(this.storageRoot(), item.ref.path) && !board.items.some((next) => next.ref.path === item.ref.path))
    board.rev++
    this.boards.set(board.targetId, board)
    this.schedule(board.targetId)
    this.options.onChange?.(board.targetId, board.rev)
    if (removedManaged) this.flush()
  }
  private schedule(targetId: string): void {
    this.dirty.add(targetId)
    if (!this.timer && this.options.root) {
      this.timer = setTimeout(() => { this.timer = undefined; try { this.flush() } catch (error) { this.options.onError?.(error) } }, 250)
      this.timer.unref()
    }
  }
  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (!this.options.root) return
    mkdirSync(this.options.root, { recursive: true, mode: 0o700 })
    for (const targetId of this.dirty) {
      const path = join(this.options.root, `${targetId}.json`), tmp = `${path}.${randomUUID()}.tmp`
      try {
        writeFileSync(tmp, this.persistedBoard(this.board(targetId)), { mode: 0o600, flag: 'wx' })
        renameSync(tmp, path)
        this.dirty.delete(targetId)
      } finally { rmSync(tmp, { force: true }) }
    }
    if (existsSync(this.storageRoot())) reclaimBoardStorage(this.storageRoot(), this.storagePolicy(), 0, true)
    // All references are now durable; only this store's UUID folders are collectible.
    if (this.options.snapshotRoot) {
      const retained = this.retainedSnapshots()
      try {
        for (const id of readdirSync(this.options.snapshotRoot)) if (BOARD_SNAPSHOT_ID.test(id) && !retained.has(id)) rmSync(join(this.options.snapshotRoot, id), { recursive: true, force: true })
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.options.onError?.(error) }
    }
  }
  private persistedBoard(board: Board): string {
    const prefix = `{"version":1,"board":${JSON.stringify(board)},"backfilledClosedTabs":${JSON.stringify([...this.backfilledClosedTabs.get(board.targetId) ?? []])},"observed":{`
    let bytes = Buffer.byteLength(prefix) + 2
    if (bytes > MAX_BOARD_STATE_BYTES) {
      const error = new BoardError(413, `Board state exceeds the 16 MiB limit: ${board.targetId}`)
      this.report(error); throw error
    }
    const history = this.observed.get(board.targetId) ?? {}, retained: [string, string][] = []
    for (const [key, value] of Object.entries(history).slice(-MAX_BOARD_HISTORY).reverse()) {
      const entry = `${JSON.stringify(key)}:${JSON.stringify(value)}`
      const size = Buffer.byteLength(entry) + (retained.length ? 1 : 0)
      if (bytes + size > MAX_BOARD_STATE_BYTES) continue
      retained.push([key, value]); bytes += size
    }
    retained.reverse()
    this.observed.set(board.targetId, Object.fromEntries(retained))
    return prefix + retained.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',') + '}}'
  }
  private retainedSnapshots(): Set<string> {
    const retainedBoards = [...this.boards.values(), ...(this.options.retainedBoards?.() ?? [])]
    const ids = new Set(retainedBoards.flatMap((b) => b.items.flatMap((i) => i.ref.snapshotId ?? [])))
    if (!this.options.snapshotRoot) return ids
    const paths = retainedBoards.flatMap((b) => b.items.flatMap((i) => i.ref.path ?? []))
    for (const url of this.options.webPanes?.retainedUrls() ?? []) {
      const artifact = redlineArtifactId(url), dir = artifact && this.options.artifacts?.directory(artifact)
      if (dir) paths.push(dir)
    }
    for (const path of paths) {
      const rel = relative(this.options.snapshotRoot, path), id = rel.split(sep)[0]
      if (BOARD_SNAPSHOT_ID.test(id)) ids.add(id)
    }
    return ids
  }
  private drop(b: Board, key: string): void {
    b.items = b.items.filter((i) => i.key !== key)
    delete b.placements[key]
    const history = this.observed.get(b.targetId)
    if (history) delete history[key]
    b.links = b.links.filter((l) => l.from !== key && l.to !== key)
  }
  prune(targetId?: string): void {
    for (const b of targetId ? [this.board(targetId)] : [...this.boards.values()]) {
      const expired = b.items.filter((i) => i.source === 'auto' && !i.pinned && i.updatedAt <= this.now() - BOARD_AUTO_TTL_MS)
      if (expired.length) { for (const i of expired) this.drop(b, i.key); this.save(b) }
    }
  }
  upsert(targetId: string, input: InputItem, group?: string, beside?: string): BoardItem {
    const b = this.get(targetId), now = this.now(), current = matchingUrlItem(b.items, input) ?? b.items.find((i) => i.key === input.key)
    if (beside) this.besideTarget(b, current?.key ?? input.key, beside)
    if (group && !b.groups.some((g) => g.id === group)) throw new BoardError(404, 'Group does not exist')
    let next: BoardItem = { ...current, ...input, key: current?.key ?? input.key, ref: { ...current?.ref, ...input.ref }, addedAt: current?.addedAt ?? now, updatedAt: now }
    if (current?.ref.engine && !input.ref.engine && urlIdentity(input)) next = { ...next, kind: current.kind, ref: { ...input.ref, ...current.ref } }
    if (current && input.source === 'auto' && current.source !== 'auto') next = { ...next, title: current.title, source: current.source, caption: current.caption, pinned: current.pinned }
    const work = next.ref.url && parseWorkLink(next.ref.url)
    if (work) {
      next.ref.service = work.service
      if (next.title === next.ref.url || next.title === next.ref.url!.slice(0, 500)) next.title = (workLinkTitle(work) || next.title).slice(0, 500)
    }
    if (beside && b.placements[next.key]?.fixed) throw new BoardError(409, 'Cannot move fixed items')
    if (!validItem(next)) throw new BoardError(400, 'Invalid board item')
    if (current) b.items[b.items.indexOf(current)] = next
    else {
      if (b.items.length >= MAX_BOARD_ITEMS) {
        const victim = b.items.filter((i) => !i.pinned && i.source === 'auto').sort((a, z) => a.updatedAt - z.updatedAt || a.addedAt - z.addedAt)[0]
        if (!victim) throw new BoardError(409, 'Board is full; remove an item before adding another')
        this.drop(b, victim.key)
      }
      b.items.push(next)
    }
    if (group && !(input.source !== 'user' && b.placements[next.key]?.fixed)) {
      this.pack(b, next.key, group)
    }
    if (beside) this.insertBeside(b, next.key, beside, input.source)
    if (input.source === 'user' && b.placements[next.key]) Object.assign(b.placements[next.key], { fixed: true, source: 'user' })
    this.associateWorkLinks(b)
    this.save(b)
    return clone(next)
  }
  /** Compact, bounded capture fingerprints survive restart without extending retention. */
  capture(targetId: string, input: Omit<InputItem, 'source'>, fingerprint?: string): void {
    const seen = this.observed.get(targetId) ?? Object.create(null) as Record<string, string>
    const signature = fingerprintHash(fingerprint ?? JSON.stringify({ kind: input.kind, title: input.title, ref: input.ref }))
    if (seen[input.key] === signature) return
    this.upsert(targetId, { ...input, source: 'auto' })
    delete seen[input.key]
    seen[input.key] = signature
    for (const key of Object.keys(seen).slice(0, -MAX_BOARD_HISTORY)) delete seen[key]
    this.observed.set(targetId, seen)
    this.schedule(targetId)
  }
  patch(targetId: string, key: string, patch: Pick<Partial<BoardItem>, 'title' | 'caption' | 'pinned'>, by: BoardItemSource): BoardItem {
    const item = this.item(targetId, key)
    return this.upsert(targetId, { ...item, ...patch, source: by })
  }
  /** Keep the closed-tab backfill tombstones consistent for single, group and bulk removal. */
  private prepareRemoval(targetId: string, items: BoardItem[]): () => void {
    const closed = (this.options.webPanes?.closedEntries() ?? []).filter((entry) => entry.targetId === targetId && items.some((item) => {
      if (entry.pane.id === item.ref.webPaneId) return true
      if (entry.pane.content) return false
      const identity = urlIdentity(item)
      return !!identity?.engine && entry.pane.engine === identity.engine && normalizeBoardUrl(entry.pane.url) === identity.url
    }))
    for (const entry of closed) this.rememberClosedTab(targetId, entry.pane.id)
    return () => {
      if (!closed.length) return
      // Make the removal and markers durable before the separate web-pane writes.
      this.flush()
      for (const entry of closed) this.options.webPanes!.forgetClosed(targetId, entry.pane.id)
      if (this.options.root && existsSync(this.storageRoot())) reclaimBoardStorage(this.storageRoot(), this.storagePolicy(), 0, true)
    }
  }
  remove(targetId: string, key: string, by: BoardItemSource = 'user'): void {
    const item = this.item(targetId, key), b = this.get(targetId)
    if (by !== 'user' && (item.pinned || b.placements[key]?.fixed)) throw new BoardError(409, 'Agents cannot remove pinned or fixed items')
    const finish = this.prepareRemoval(targetId, [item])
    this.drop(b, key); this.save(b); finish()
  }
  private pack(b: Board, key: string, group: string): void {
    const result = packBoardItem(b, key, group)
    b.placements[key] = result.placement
    b.groups[b.groups.findIndex((g) => g.id === group)] = result.group
  }
  /** CLI grouping creates a named group once and preserves existing layout. */
  ensureGroup(targetId: string, id: string, by: BoardItemSource, near?: string): void {
    if (this.get(targetId).groups.some((g) => g.id === id)) return
    const anchor = near ?? (id === 'evidence' && this.get(targetId).groups.some((g) => g.id === 'spec') ? 'spec' : undefined)
    this.group(targetId, id, { title: id, ...(anchor ? { near: anchor } : {}) }, by, true)
  }
  private resolveBeside(b: Board, beside: string): BoardItem {
    const matches = /^#\d+$/.test(beside)
      ? b.items.filter((i) => i.kind === 'pr' && i.ref.pr?.number === Number(beside.slice(1)))
      : b.items.filter((i) => i.key === beside || (i.kind === 'pr' && i.key.toLowerCase() === beside.toLowerCase()))
    if (matches.length !== 1) throw new BoardError(matches.length ? 409 : 404, matches.length ? 'Beside PR number is ambiguous' : 'Beside item does not exist')
    return matches[0]
  }
  /** Reject relationship placement before an upsert can evict an item or update history. */
  private besideTarget(b: Board, key: string, beside: string): BoardItem {
    const target = this.resolveBeside(b, beside)
    if (key === target.key) throw new BoardError(400, 'Cannot place an item beside itself')
    if (b.placements[key]?.fixed) throw new BoardError(409, 'Cannot move fixed items')
    const anchor = b.placements[target.key]
    if (!anchor?.fixed && !b.groups.some((g) => g.id === anchor?.group) && b.groups.length >= 500) throw new BoardError(409, 'Too many groups')
    return target
  }
  private insertBeside(b: Board, key: string, beside: string, by: BoardItemSource): void {
    const target = this.besideTarget(b, key, beside)
    let anchor = b.placements[target.key]
    let group = b.groups.find((g) => g.id === anchor?.group)
    if (!group && anchor?.fixed) {
      // An ungrouped fixed PR remains byte-for-byte unchanged. Find free space for
      // the related link without allocating or relocating a group around the PR.
      const placement = { x: anchor.x + 220, y: anchor.y }
      const obstacles = [...b.groups, ...Object.entries(b.placements).filter(([k]) => k !== key).map(([, p]) => ({ ...p, w: 208, h: 158 }))]
      for (;;) {
        const collisions = obstacles.filter((p) => overlaps({ ...placement, w: 208, h: 158 }, p))
        if (!collisions.length) break
        placement.y = Math.max(...collisions.map((p) => p.y + p.h)) + 12
      }
      b.placements[key] = placement
      return
    }
    if (!group) {
      const base = target.ref.pr ? `pr-${target.ref.pr.number}` : `item-${createHash('sha256').update(target.key).digest('hex').slice(0, 12)}`
      let id = base, suffix = 2
      while (b.groups.some((g) => g.id === id)) id = `${base}-${suffix++}`
      group = packBoardGroup(b.groups, { id, title: target.ref.pr && target.title === `${target.ref.pr.repo}#${target.ref.pr.number}` ? `PR #${target.ref.pr.number}` : target.title, x: 0, y: 0, w: 464, h: 222, by })
      b.groups.push(group)
      this.pack(b, target.key, id)
      anchor = b.placements[target.key]
    }
    const tail = Object.entries(b.placements).filter(([k, p]) => k !== key && k !== target.key && p.group === group!.id && !p.fixed && (p.y > anchor.y || p.y === anchor.y && p.x > anchor.x)).sort((a, z) => a[1].y - z[1].y || a[1].x - z[1].x)
    delete b.placements[key]
    for (const [k] of tail) delete b.placements[k]
    for (const k of [key, ...tail.map(([k]) => k)]) {
      const packed = packBoardItem(b, k, group.id, anchor)
      const previous = tail.find(([key]) => key === k)?.[1]
      b.placements[k] = { ...previous, ...packed.placement }
      b.groups[b.groups.findIndex((g) => g.id === group!.id)] = packed.group
      anchor = packed.placement
    }
  }
  private associateWorkLinks(b: Board): void {
    for (const item of b.items) {
      if (b.placements[item.key] || item.ref.autoPlace === false || !item.ref.url) continue
      const work = parseWorkLink(item.ref.url)
      if (!work) continue
      const issueRepo = work.service === 'github-issue' ? new URL(item.ref.url).pathname.split('/').slice(1, 3).join('/') : undefined
      const matches = b.items.filter((pr) => pr.kind === 'pr' && pr.ref.pr).flatMap((pr) => {
        if (issueRepo && pr.ref.pr!.repo.toLowerCase() !== issueRepo.toLowerCase()) return []
        for (const [field, text] of [['title', pr.title], ['branch', pr.ref.headRefName], ['description', pr.ref.bodyExcerpt]] as const) {
          if (!text) continue
          const qualifiedIssue = issueRepo && new RegExp(`(?:^|[^\\w./-])${issueRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${work.id}\\b`, 'i').test(text)
          const bareIssue = issueRepo && field === 'description' && new RegExp(`(?:^|[^\\w/#-])${work.id}\\b`).test(text)
          const ticket = issueRepo ? qualifiedIssue || bareIssue : work.id && new RegExp(`\\b${work.id}\\b`, 'i').test(text)
          // URL tokenization avoids matching a URL that is only a prefix of another reference.
          const urls = text.match(/https?:\/\/[^\s<>"'`]+/g) ?? []
          const exact = urls.some((url) => { try { return normalizeBoardUrl(url.replace(/[),.;]+$/, '')) === normalizeBoardUrl(item.ref.url!) } catch { return false } })
          if (ticket || exact) return [{ pr, field }]
        }
        return []
      })
      if (matches.length !== 1) continue
      try { this.insertBeside(b, item.key, matches[0].pr.key, 'auto') }
      catch (error) { if (error instanceof BoardError) continue; throw error }
      b.placements[item.key].source = 'auto'
      b.placements[item.key].caption = `linked from PR #${matches[0].pr.ref.pr!.number} ${matches[0].field}`
    }
  }
  placeBeside(targetId: string, key: string, beside: string, by: BoardItemSource): void {
    const b = this.get(targetId)
    if (!b.items.some((i) => i.key === key)) throw new BoardError(404, 'Board item does not exist')
    this.insertBeside(b, key, beside, by)
    this.save(b)
  }
  place(targetId: string, key: string, p: Partial<BoardPlacement>, by: BoardItemSource): void {
    const b = this.get(targetId)
    if (!b.items.some((i) => i.key === key)) throw new BoardError(404, 'Board item does not exist')
    if (by !== 'user' && (b.placements[key]?.fixed || p.x !== undefined || p.y !== undefined || p.fixed !== undefined)) throw new BoardError(409, 'Agents cannot move fixed items or set coordinates')
    if ((p.x === undefined) !== (p.y === undefined) || (p.x !== undefined && (!finite(p.x) || !finite(p.y)))) throw new BoardError(400, 'x and y must be finite coordinates')
    if (p.group && !b.groups.some((g) => g.id === p.group)) throw new BoardError(404, 'Group does not exist')
    if (p.x !== undefined && p.y !== undefined) b.placements[key] = { ...p, x: p.x, y: p.y, fixed: true }
    else if (p.group) this.pack(b, key, p.group)
    else if (by === 'user' && p.fixed !== undefined && b.placements[key]) b.placements[key].fixed = p.fixed
    else delete b.placements[key]
    if (by === 'user') {
      const item = b.items.find((i) => i.key === key)!; item.ref.autoPlace = false; item.source = 'user'
      if (b.placements[key]) Object.assign(b.placements[key], { fixed: true, source: 'user' })
    }
    this.save(b)
  }
  group(targetId: string, id: string, patch: Partial<Omit<BoardGroup, 'id' | 'by'>> & { near?: string }, by: BoardItemSource, create = false): BoardGroup {
    if (typeof id !== 'string' || !BOARD_ID.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id)) throw new BoardError(400, 'Invalid group id')
    const b = this.get(targetId), current = b.groups.find((g) => g.id === id)
    if (!current && !create) throw new BoardError(404, 'Group does not exist')
    if (!current && b.groups.length >= 500) throw new BoardError(409, 'Too many groups')
    if (current?.by === 'user' && by !== 'user') throw new BoardError(409, 'Agents cannot edit user groups')
    const { near, ...fields } = patch
    if (by !== 'user' && current && Object.values(b.placements).some((p) => p.group === id && p.fixed) && ['x', 'y', 'w', 'h'].some((k) => Object.hasOwn(fields, k))) throw new BoardError(409, 'Agents cannot reposition groups with fixed items')
    if (by !== 'user' && ['x', 'y', 'w', 'h'].some((k) => Object.hasOwn(fields, k))) throw new BoardError(400, 'Agents place groups by relationship, not coordinates')
    let next: BoardGroup = { id, title: id, x: 0, y: 0, w: by === 'user' ? 684 : 464, h: 222, ...current, ...fields, by }
    if (!current || near) next = packBoardGroup(b.groups.filter((g) => g.id !== id), next, near)
    if (!current && by === 'user' && fields.x !== undefined && fields.y !== undefined) next = { ...next, x: fields.x, y: fields.y }
    if (!safeText(next.title, 500) || !next.title.trim() || (next.tone !== undefined && !BOARD_GROUP_TONES.includes(next.tone)) || ![next.x, next.y, next.w, next.h].every(finite) || next.w < 244 || next.h < 100) throw new BoardError(400, 'Invalid group')
    // Placements remain absolute: translate every member, including fixed cards.
    if (current) {
      const members = Object.values(b.placements).filter((p) => p.group === id)
      if (by !== 'user' && members.some((p) => p.fixed) && (next.x !== current.x || next.y !== current.y)) throw new BoardError(409, 'Agents cannot reposition groups with fixed items')
      const minW = Math.max(244, ...members.map((p) => p.x - current.x + 220))
      const minH = Math.max(100, ...members.map((p) => p.y - current.y + 170))
      if ((fields.w !== undefined || fields.h !== undefined) && (next.w < minW || next.h < minH)) throw new BoardError(400, 'Group must fit its items')
      for (const p of members) {
        p.x += next.x - current.x; p.y += next.y - current.y
        if (by === 'user') Object.assign(p, { fixed: true, source: 'user' })
      }
    }
    b.groups = [...b.groups.filter((g) => g.id !== id), next]
    this.save(b)
    return clone(next)
  }
  removeGroup(targetId: string, id: string, items: 'keep' | 'remove' = 'keep', by: BoardItemSource = 'user'): void {
    const b = this.get(targetId)
    const group = b.groups.find((g) => g.id === id)
    if (!group) throw new BoardError(404, 'Group does not exist')
    if (by !== 'user' && (group.by === 'user' || b.items.some((i) => b.placements[i.key]?.group === id && (i.pinned || b.placements[i.key].fixed)))) throw new BoardError(409, 'Agents cannot delete user groups or groups with pinned or fixed items')
    const finish = this.prepareRemoval(targetId, items === 'remove' ? b.items.filter((i) => b.placements[i.key]?.group === id) : [])
    for (const item of [...b.items]) if (b.placements[item.key]?.group === id) {
      if (items === 'remove') this.drop(b, item.key)
      else { delete b.placements[item.key]; item.ref.autoPlace = false; item.source = 'user' }
    }
    b.groups = b.groups.filter((g) => g.id !== id)
    b.links = b.links.filter((l) => l.from !== id && l.to !== id)
    this.save(b); finish()
  }
  /** Validate the entire batch before saving once; one gesture emits one revision. */
  bulk(targetId: string, keys: string[], action: { group?: string; newGroup?: Pick<BoardGroup, 'id' | 'title' | 'x' | 'y' | 'w' | 'h'>; caption?: string; pinned?: boolean; remove?: boolean }, by: BoardItemSource): void {
    const b = this.get(targetId)
    if (!keys.length || keys.length > MAX_BOARD_ITEMS || new Set(keys).size !== keys.length || keys.some((k) => !b.items.some((i) => i.key === k))) throw new BoardError(400, 'Invalid item keys')
    if (action.group !== undefined && (typeof action.group !== 'string' || !BOARD_ID.test(action.group))) throw new BoardError(400, 'Invalid group id')
    if (action.newGroup) {
      const g = action.newGroup
      if (by !== 'user' || action.group || b.groups.length >= 500 || typeof g.id !== 'string' || !BOARD_ID.test(g.id) || ['__proto__', 'constructor', 'prototype'].includes(g.id) || b.groups.some((group) => group.id === g.id) || !safeText(g.title, 500) || !g.title.trim() || ![g.x, g.y, g.w, g.h].every(finite) || g.w < 244 || g.h < 100) throw new BoardError(400, 'Invalid new group')
      b.groups.push({ ...g, by: 'user' })
      action = { ...action, group: g.id }
    }
    if (action.group && !b.groups.some((g) => g.id === action.group)) throw new BoardError(404, 'Group does not exist')
    if (action.caption !== undefined && !safeText(action.caption, 16000)) throw new BoardError(400, 'Invalid caption')
    if (by !== 'user' && keys.some((k) => b.placements[k]?.fixed)) throw new BoardError(409, 'Agents cannot move fixed items')
    if (by !== 'user' && action.remove && keys.some((key) => b.items.find((i) => i.key === key)?.pinned)) throw new BoardError(409, 'Agents cannot remove pinned items')
    const finish = this.prepareRemoval(targetId, action.remove ? b.items.filter((i) => keys.includes(i.key)) : [])
    for (const key of keys) {
      if (action.remove) { this.drop(b, key); continue }
      const item = b.items.find((i) => i.key === key)!
      if (action.group) this.pack(b, key, action.group)
      if (action.caption !== undefined) item.caption = action.caption
      if (action.pinned !== undefined) item.pinned = action.pinned
      item.source = by; item.updatedAt = this.now(); item.ref.autoPlace = false
      if (by === 'user' && b.placements[key]) Object.assign(b.placements[key], { fixed: true, source: 'user' })
    }
    this.save(b); finish()
  }
  keepPanelTab(targetId: string, tab: string, title: string, text: string): BoardItem {
    if (!isBuiltinPanelKey(tab) || !safeText(title, 500) || !title.trim() || !safeText(text, 4096)) throw new BoardError(400, 'Invalid panel tab')
    const pr = parsePrPanelKey(tab)
    if (pr) {
      const input = boardInput({ url: `https://github.com/${pr.repo}/pull/${pr.number}`, title, pinned: true }, 'user')
      input.title = this.get(targetId).items.find((i) => i.key === input.key)?.title ?? title
      return this.upsert(targetId, input)
    }
    return this.upsert(targetId, { key: `clip:panel-${tab}`, kind: 'clip', title, caption: text || title, pinned: true, source: 'user', ref: {}, origin: { at: this.now() } })
  }
  keepWebPane(targetId: string, id: string, anchorPaneId?: string): BoardItem {
    const pane = this.options.webPanes?.get(id)
    if (!pane || (pane.anchorPaneId !== anchorPaneId && this.options.webPanes?.closedTabHooks?.targetIdFor(pane.anchorPaneId) !== targetId)) throw new BoardError(404, 'Tile does not belong to this Board')
    if (pane.content?.kind === 'simulator') return this.upsert(targetId, { key: `clip:tile-${pane.id}`, kind: 'clip', title: pane.title || 'Simulator', caption: `Simulator · ${pane.content.udid}`, source: 'user', pinned: true, ref: { webPaneId: pane.id }, origin: { at: this.now() } })
    const key = this.captureWebPane(targetId, pane, pane.agentSession, pane.title)
    if (!key) throw new BoardError(400, 'This tile cannot be kept on Board')
    return this.patch(targetId, key, { pinned: true }, 'user')
  }
  link(targetId: string, from: string, to: string, label?: string, by: BoardItemSource = 'agent'): BoardLink {
    const b = this.get(targetId), endpoints = new Set([...b.items.map((i) => i.key), ...b.groups.map((g) => g.id)])
    if (!endpoints.has(from) || !endpoints.has(to) || (label !== undefined && !safeText(label, 500))) throw new BoardError(400, 'Link endpoints must exist and label must be valid')
    if (b.links.length >= 2000) throw new BoardError(409, 'Too many links')
    const link = { id: randomUUID(), from, to, by, fixed: by === 'user', ...(label !== undefined ? { label } : {}) }
    b.links.push(link); this.save(b); return link
  }
  patchLink(targetId: string, id: string, label: string, by: BoardItemSource): BoardLink {
    const b = this.get(targetId), link = b.links.find((l) => l.id === id)
    if (!link) throw new BoardError(404, 'Link does not exist')
    if (by !== 'user' && (link.fixed || link.by === 'user')) throw new BoardError(409, 'Agents cannot edit user links')
    if (!safeText(label, 500)) throw new BoardError(400, 'Invalid link label')
    Object.assign(link, { label, by, fixed: by === 'user' }); this.save(b); return clone(link)
  }
  private managedReferences(): Set<string> {
    const paths = new Set([...this.boards.values(), ...(this.options.retainedBoards?.() ?? [])].flatMap((board) => board.items.flatMap((item) => item.ref.path ?? [])))
    for (const url of this.options.webPanes?.retainedUrls() ?? []) {
      const id = redlineArtifactId(url), path = id && this.options.artifacts?.directory(id)
      if (path) paths.add(path)
    }
    return paths
  }
  private storagePolicy(): BoardStoragePolicy { return { retained: this.managedReferences(), limit: this.options.managedStorageLimit } }
  storeUpload(name: string, bytes: Buffer): string { return storeBoardUpload(this.storageRoot(), name, bytes, this.storagePolicy()) }
  prepareDrop(path: string, kind?: BoardItemKind): string { return prepareBoardDrop(path, this.storageRoot(), this.storagePolicy(), kind) }
  prepareDropInput(path: string, kind?: BoardItemKind): PreparedBoardDropInput { return prepareBoardDropInput(path, this.storageRoot(), this.storagePolicy(), kind) }
  rollbackStored(path: string): void { rollbackBoardStorage(this.storageRoot(), path, this.managedReferences()) }
  storageRoot(): string {
    if (!this.options.root) throw new BoardError(503, 'Board file storage unavailable')
    return `${this.options.root}-files`
  }
  removeLink(targetId: string, id: string, by: BoardItemSource = 'user'): void {
    const b = this.get(targetId)
    if (!b.links.some((l) => l.id === id)) throw new BoardError(404, 'Link does not exist')
    if (by !== 'user' && b.links.some((l) => l.id === id && (l.fixed || l.by === 'user'))) throw new BoardError(409, 'Agents cannot remove user links')
    b.links = b.links.filter((l) => l.id !== id); this.save(b)
  }
  artifactIds(): string[] { return [...new Set([...this.boards.values(), ...(this.options.retainedBoards?.() ?? [])].flatMap((b) => b.items.flatMap((i) => i.ref.artifactId ?? [])))] }
  private livePane(item: BoardItem, targetId?: string): WebPane | undefined {
    const service = this.options.webPanes
    return service?.list().find((p) => {
      if (!revivable(p)) return false
      const sameOwner = targetId && service.closedTabHooks?.targetIdFor(p.anchorPaneId) === targetId
      if (p.id !== item.ref.webPaneId && !sameOwner) return false
      if (item.ref.manifest) return p.content?.kind === 'canvas' && p.content.artifactId === item.ref.artifactId && p.content.manifest === item.ref.manifest
      if (item.kind === 'guide') return p.content?.kind === 'guide' && p.content.artifactId === item.ref.artifactId && p.content.file === item.ref.file
      try { return !p.content && (!item.ref.engine || p.engine === item.ref.engine) && !!item.ref.url && normalizeBoardUrl(p.url) === normalizeBoardUrl(item.ref.url) } catch { return false }
    })
  }
  private sourceExists(item: BoardItem): boolean {
    const { path, manifest, file } = item.ref
    if (!path) return false
    try {
      if (realpathSync(path) !== path) return false
      const child = manifest ?? file
      if (!child) { const info = statSync(path); return info.isFile() || info.isDirectory() }
      const resolved = realpathSync(join(path, child))
      return resolved.startsWith(path + sep) && statSync(resolved).isFile()
    } catch { return false }
  }
  /** Validated snapshot folder, shared by revival and Finder reveal. */
  snapshotDir(item: BoardItem): string | undefined {
    const { snapshotId, manifest, file } = item.ref
    if (!snapshotId || !BOARD_SNAPSHOT_ID.test(snapshotId) || !this.options.snapshotRoot) return undefined
    const path = join(this.options.snapshotRoot, snapshotId)
    try { if (!lstatSync(path).isSymbolicLink() && this.sourceExists({ ...item, ref: { path, manifest, file } })) return path } catch { /* Absent snapshots are missing. */ }
    return undefined
  }
  state(item: BoardItem, targetId?: string, paths = new Map<string, boolean>()): BoardItemState {
    if (['link', 'clip', 'pr'].includes(item.kind)) return 'open'
    if (isBoardFileItem(item)) {
      const path = item.ref.path
      if (!path) return 'missing'
      let available = paths.get(path)
      if (available === undefined) {
        try { available = !!statSync(path, { throwIfNoEntry: false }) } catch { available = false }
        paths.set(path, available)
      }
      return available ? 'open' : 'missing'
    }
    if (this.livePane(item, targetId)) return 'open'
    if (!item.ref.artifactId && item.ref.url) return 'closed'
    if (this.sourceExists(item)) return 'closed'
    if (this.snapshotDir(item)) return 'snapshot'
    return 'missing'
  }
  /** State-only changes (close/reopen) use the same revision stream without touching retention timestamps. */
  changed(targetId: string): void { if (this.boards.has(targetId)) this.save(this.get(targetId)) }

  captureWebPane(targetId: string, pane: WebPane, agentSession?: AgentSessionRef, title?: string): string | undefined {
    if (!revivable(pane)) return undefined
    const revived = this.board(targetId).items.find((i) => i.ref.webPaneId === pane.id && i.ref.snapshotId && i.ref.artifactId === (pane.content && pane.content.kind !== 'simulator' ? pane.content.artifactId : redlineArtifactId(pane.url)) && i.ref.url === pane.url)
    if (revived) return revived.key
    const kind = closedWebPaneKind(pane), content = pane.content
    const artifactId = content && content.kind !== 'simulator' ? content.artifactId : redlineArtifactId(pane.url)
    // The folder the tab was opened from, not the backup it may be showing after a restart.
    const path = artifactId ? this.options.artifacts?.registeredDirectory(artifactId) ?? undefined : undefined
    const manifest = content?.kind === 'canvas' ? content.manifest : undefined
    let file = content?.kind === 'guide' ? content.file : undefined
    if (!file && kind === 'redline') {
      try { file = decodeURIComponent(new URL(pane.url).pathname.split(`/artifacts/${artifactId}/`)[1] || 'index.html') } catch { return undefined }
    }
    const existing = this.board(targetId).items.find((i) => i.ref.webPaneId === pane.id && i.ref.url === pane.url && i.ref.artifactId === artifactId && i.ref.manifest === manifest && i.ref.file === file)
    const qualifiedKey = `${kind}:${pane.engine}:${normalizeBoardUrl(pane.url)}`
    const merged = !content ? matchingUrlItem(this.board(targetId).items, { key: qualifiedKey, kind, ref: { url: pane.url, engine: pane.engine } }) : undefined
    const key = existing?.key ?? merged?.key ?? (kind === 'canvas' || kind === 'slides' ? boardItemKeyForCanvas(path ?? `artifact:${artifactId}`, manifest) : kind === 'guide' ? boardItemKeyForGuide(path ?? `artifact:${artifactId}`, file!) : qualifiedKey)
    this.capture(targetId, { key, kind, title: (title || pane.title || (manifest ?? file ?? pane.url)).slice(0, 500), ref: { url: pane.url, webPaneId: pane.id, ...(!content ? { engine: pane.engine } : {}), ...(artifactId ? { artifactId } : {}), ...(path ? { path } : {}), ...(manifest ? { manifest } : {}), ...(file ? { file } : {}) }, origin: { at: this.now(), ...(agentSession ? { agentSession } : {}) } }, JSON.stringify([pane.id, pane.url, pane.content, title || pane.title, pane.openRevision]))
    return key
  }
  captureBrief(brief: SessionBrief): void {
    if (!brief.targetId) return
    for (const ref of brief.references ?? []) {
      const url = ['url', 'issue', 'deployment'].includes(ref.kind) ? ref.value : ref.url
      if (!url) continue
      this.capture(brief.targetId, { key: boardItemKeyForUrl(url), kind: 'link', title: (ref.label ?? ref.value).slice(0, 500), ref: { url }, origin: { at: this.now(), agentSession: brief.agentSession } }, JSON.stringify([url, ref.label, brief.agentSession]))
    }
    for (const folder of brief.screenshots ?? []) this.captureFolder(brief.targetId, folder.dir, folder.updatedAt, brief.agentSession)
  }
  captureFolder(targetId: string, dir: string, stamp: number, agentSession?: AgentSessionRef, group?: string): { captured: number; errors: string[] } {
    const result = { captured: 0, errors: [] as string[] }
    const scanKey = `${targetId}:${dir}`
    if (!group && this.folderScans.get(scanKey) === stamp) return result
    // Automatic briefs do not repeatedly rescan permanently bad files. Explicit
    // grouped requests may retry the scan, but each file is logged once per stamp.
    if (this.folderScans.get(scanKey) !== stamp) this.folderErrors.delete(scanKey)
    this.folderScans.set(scanKey, stamp)
    const report = (error: unknown, file = dir) => {
      result.errors.push(error instanceof Error ? error.message : String(error))
      const logged = this.folderErrors.get(scanKey) ?? new Set<string>()
      if (!logged.has(file)) { logged.add(file); this.folderErrors.set(scanKey, logged); this.options.onError?.(error) }
    }
    try {
      const root = realpathSync(dir), entries = opendirSync(root)
      let visited = 0, eligible = 0
      try {
        let entry
        while (visited++ < 500 && eligible < 24 && (entry = entries.readSync())) {
          if (!entry.isFile() || entry.name.startsWith('.')) continue
          try {
            const path = realpathSync(join(root, entry.name)), kind = inferBoardFileKind(path)
            if (!path.startsWith(root + sep) || (kind !== 'screenshot' && kind !== 'video') || statSync(path).size > 50 * 1024 * 1024) continue
            eligible++
            const key = boardItemKeyForFile(path)
            this.capture(targetId, { key, kind, title: entry.name, ref: { path }, origin: { at: this.now(), agentSession } }, JSON.stringify([stamp, statSync(path).mtimeMs, agentSession]))
            const board = this.get(targetId), placement = board.placements[key]
            if (!board.items.some((i) => i.key === key)) continue // Previously removed and unchanged.
            if (group && !placement?.fixed && placement?.group !== group) this.place(targetId, key, { group }, 'agent')
            result.captured++
          } catch (error) { report(error, entry.name) }
        }
      } finally { entries.closeSync() }
    } catch (error) { report(error) }
    return result
  }
  capturePr(targetId: string, input: BoardPrCapture, agentSession?: AgentSessionRef): void {
    if (!isPanePrRef(input)) return
    const pr = normalizeBoardPr(input)
    const key = boardItemKeyForPr(pr.repo, pr.number)
    // Bare persisted/hook refs must not replace a title already learned from GitHub.
    if (!pr.title && !pr.updatedAt && !pr.state && !pr.headRefName && !pr.bodyExcerpt && this.board(targetId).items.some((i) => i.key === key)) return
    this.capture(targetId, { key, kind: 'pr', title: pr.title ?? `${pr.repo}#${pr.number}`, ref: { ...(pr.headRefName !== undefined ? { headRefName: pr.headRefName } : {}), ...(pr.bodyExcerpt !== undefined ? { bodyExcerpt: pr.bodyExcerpt } : {}), pr: { repo: pr.repo, number: pr.number }, url: pr.url ?? `https://github.com/${pr.repo}/pull/${pr.number}` }, origin: { at: this.now(), agentSession } }, JSON.stringify([pr.repo.toLowerCase(), pr.number, pr.title, pr.url, pr.updatedAt, pr.state, pr.headRefName, pr.bodyExcerpt, agentSession]))
  }
  snapshotOnClose(targetId: string, pane: WebPane, title?: string, agentSession?: AgentSessionRef): void {
    const key = this.captureWebPane(targetId, pane, agentSession, title)
    if (!key) return
    const item = this.item(targetId, key)
    const closed = this.get(targetId)
    closed.items.find((i) => i.key === key)!.closedAt = this.now()
    this.save(closed)
    if (!isReadOnlyWebPane(pane) && item.ref.path && item.ref.artifactId && this.options.snapshotRoot) {
      const snapshotId = copyBoardSnapshot(item.ref.path, this.options.snapshotRoot, item.ref.manifest ?? item.ref.file)
      if (snapshotId) {
        const savedAt = this.now()
        const b = this.get(targetId), stored = b.items.find((i) => i.key === key)!, old = stored.ref.snapshotId
        stored.ref.snapshotId = snapshotId
        stored.ref.snapshotAt = savedAt
        stored.updatedAt = savedAt
        this.save(b)
        // Only delete an old folder once the replacement reference is durable.
        this.flush()
        if (old && !this.retainedSnapshots().has(old)) rmSync(join(this.options.snapshotRoot, old), { recursive: true, force: true })
      }
    }
    this.changed(targetId)
  }
  /** Migrate the old closed-tab affordance without refreshing retention on every restart. */
  backfillClosedTabs(): void {
    for (const entry of [...(this.options.webPanes?.closedEntries() ?? [])].reverse()) {
      try {
        const existing = this.board(entry.targetId).items.find((i) => i.ref.webPaneId === entry.pane.id)
        if (existing) {
          if (existing.closedAt !== entry.closedAt || (!entry.pane.content && existing.ref.engine !== entry.pane.engine)) {
            const b = this.get(entry.targetId), item = b.items.find((i) => i.key === existing.key)!
            item.closedAt = entry.closedAt
            if (!entry.pane.content) item.ref.engine = entry.pane.engine
            this.save(b)
          }
          if (!this.backfilledClosedTabs.get(entry.targetId)?.has(entry.pane.id)) this.rememberClosedTab(entry.targetId, entry.pane.id)
          continue
        }
        if (this.backfilledClosedTabs.get(entry.targetId)?.has(entry.pane.id)) continue
        const key = this.captureWebPane(entry.targetId, entry.pane, entry.pane.agentSession, entry.title)
        if (!key) continue
        const b = this.get(entry.targetId), item = b.items.find((i) => i.key === key)
        if (!item) continue
        item.closedAt = entry.closedAt
        item.addedAt = Math.min(item.addedAt, entry.closedAt)
        item.updatedAt = entry.closedAt
        this.rememberClosedTab(entry.targetId, entry.pane.id)
        this.save(b)
      } catch (error) { this.report(error) }
    }
  }
  private rememberClosedTab(targetId: string, id: string): void {
    const ids = this.backfilledClosedTabs.get(targetId) ?? new Set<string>()
    ids.delete(id)
    ids.add(id)
    // Keep markers independent of item eviction and capture fingerprints: an
    // interrupted forget can leave an older closed record on disk. The board
    // state's existing byte limit includes these markers.
    this.backfilledClosedTabs.set(targetId, ids)
    this.schedule(targetId)
  }

  /** Restore only a live saved-copy tab, preserving its pane id and discussions. */
  restoreSnapshot(webPaneId: string, destination: string): WebPane {
    const service = this.options.webPanes, artifacts = this.options.artifacts
    const pane = service?.get(webPaneId)
    if (!pane) throw new BoardError(404, 'Web pane does not exist')
    if (!isReadOnlyWebPane(pane)) throw new BoardError(409, 'This tab is not a saved copy')
    const artifactId = pane.content && pane.content.kind !== 'simulator' ? pane.content.artifactId : redlineArtifactId(pane.url)
    const source = artifactId && artifacts?.directory(artifactId)
    const root = this.options.snapshotRoot
    if (!source || !root || dirname(source) !== root || !BOARD_SNAPSHOT_ID.test(basename(source))) throw new BoardError(409, 'Saved copy is unavailable')
    if (!safeText(destination, 4096) || !isAbsolute(destination) || destination !== join(dirname(destination), basename(destination))) throw new BoardError(400, 'Destination must be an absolute folder path')
    let parent: string
    try { parent = realpathSync(dirname(destination)) } catch { throw new BoardError(400, 'Destination parent must exist') }
    if (parent === root || parent.startsWith(root + sep)) throw new BoardError(400, 'Choose a folder outside saved copies')
    const dest = join(parent, basename(destination))
    if (existsSync(dest)) throw new BoardError(409, 'Destination already exists; choose a new folder')
    const priority = pane.content?.kind === 'canvas' ? pane.content.manifest : pane.content?.kind === 'guide' ? pane.content.file : decodeURIComponent(new URL(pane.url).pathname.split(`/artifacts/${artifactId}/`)[1] || 'index.html')
    // Reuse the bounded, symlink-excluding snapshot copier before publishing anything.
    const copyId = copyBoardSnapshot(source, parent, priority)
    if (!copyId) throw new BoardError(409, 'Saved copy could not be restored')
    const staging = join(parent, copyId)
    let reserved = false
    try {
      try { mkdirSync(dest, { mode: 0o700 }); reserved = true }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new BoardError(409, 'Destination already exists; choose a new folder'); throw error }
      for (const name of readdirSync(staging)) cpSync(join(staging, name), join(dest, name), { recursive: true, force: false, errorOnExist: true })
      const restoredId = artifacts!.register(dest).id
      const url = new URL(pane.url)
      url.pathname = url.pathname.replace(`/artifacts/${artifactId}/`, `/artifacts/${restoredId}/`)
      const content = pane.content && pane.content.kind !== 'simulator' ? { ...pane.content, artifactId: restoredId } : undefined
      if (content) delete content.readOnly
      const restored = service!.replaceArtifact(webPaneId, { url: url.href, content, readOnly: undefined, snapshotSavedAt: undefined })
      // Update the original card rather than creating another card for this tab.
      for (const target of this.targets()) {
        const b = this.get(target), item = b.items.find((i) => i.ref.webPaneId === webPaneId)
        if (!item) continue
        item.ref = { ...item.ref, artifactId: restoredId, path: dest, url: url.href }
        this.save(b)
      }
      return restored
    } catch (error) {
      if (reserved && service?.get(webPaneId) === pane) rmSync(dest, { recursive: true, force: true })
      throw error
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  revive(targetId: string, key: string, anchor: Pick<OpenWebPaneInput, 'anchorPaneId' | 'sessionId' | 'windowId'>, by: 'agent' | 'user'): { webPaneId?: string; path?: string } {
    const item = this.item(targetId, key), state = this.state(item, targetId), webPanes = this.options.webPanes
    if (state === 'missing') throw new BoardError(409, 'Artifact source and snapshot are missing; this item cannot be revived')
    if (isBoardFileItem(item)) { this.changed(targetId); return { path: item.ref.path } }
    if (!webPanes) throw new BoardError(503, 'Web panes are unavailable')
    const live = this.livePane(item, targetId)
    if (live) { if (live.dock === 'panel') webPanes.setActiveTab(live.id); this.changed(targetId); return { webPaneId: live.id } }
    if (state === 'closed' && item.ref.webPaneId && (webPanes.closedTabs()[targetId] ?? []).some((p) => p.id === item.ref.webPaneId)) {
      const pane = webPanes.reopenClosed(targetId, item.ref.webPaneId, anchor)
      this.changed(targetId); return { webPaneId: pane.id }
    }
    const path = state === 'snapshot' ? this.snapshotDir(item) : item.ref.artifactId ? item.ref.path : undefined
    let url = item.ref.url, content: WebPane['content'], artifactId = item.ref.artifactId
    if (path) {
      artifactId = this.options.artifacts?.register(path, state === 'snapshot').id
      if (!artifactId) throw new BoardError(503, 'Artifact registry is unavailable')
      const parsed = new URL(url ?? this.options.origin ?? 'http://127.0.0.1/')
      parsed.pathname = `/redline/artifacts/${artifactId}/${(item.ref.file ?? '').split('/').map(encodeURIComponent).join('/')}`
      url = parsed.href
      if (item.ref.manifest) content = { kind: 'canvas', artifactId, manifest: item.ref.manifest }
      else if (item.kind === 'guide' && item.ref.file) content = { kind: 'guide', artifactId, file: item.ref.file }
    }
    if (!url) throw new BoardError(409, 'This item has no URL to open')
    if (state === 'snapshot' && content && content.kind !== 'simulator') content = { ...content, readOnly: true }
    const replacement = { url, content, ...(state === 'snapshot' ? { readOnly: true as const, snapshotSavedAt: item.ref.snapshotAt ?? item.closedAt ?? item.updatedAt } : {}) }
    const pane = item.ref.webPaneId && webPanes.closedEntries().some((e) => e.targetId === targetId && e.pane.id === item.ref.webPaneId)
      ? webPanes.reopenClosed(targetId, item.ref.webPaneId, anchor, replacement)
      : webPanes.open({ ...anchor, ...replacement, engine: item.ref.engine, openedBy: by })
    webPanes.setActiveTab(pane.id)
    const b = this.get(targetId), stored = b.items.find((i) => i.key === key)!
    stored.ref = { ...stored.ref, webPaneId: pane.id, url, ...(artifactId ? { artifactId } : {}) }
    this.save(b)
    return { webPaneId: pane.id }
  }
}

export function inferBoardFileKind(path: string): BoardItemKind {
  const ext = extname(path).toLowerCase()
  return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.heic'].includes(ext) ? 'screenshot' : ['.mp4', '.mov', '.webm', '.m4v'].includes(ext) ? 'video' : 'file'
}
export function boardInput(input: { url?: string; path?: string; text?: string; kind?: BoardItemKind; title?: string; caption?: string; tone?: BoardItem['tone']; pinned?: boolean }, source: BoardItemSource, artifacts?: RedlineArtifactRegistry, agentSession?: AgentSessionRef, now = Date.now()): InputItem {
  if ([input.url, input.path, input.text].filter((v) => v !== undefined).length !== 1) throw new BoardError(400, 'Supply exactly one of url, path or text')
  let kind: BoardItemKind, key: string, ref: BoardItem['ref'] = {}, title: string
  if (input.url !== undefined) {
    let url: string
    try { url = normalizeBoardUrl(input.url) } catch { throw new BoardError(400, 'Invalid http(s) URL') }
    const artifactId = redlineArtifactId(url), path = artifactId && artifacts?.registeredDirectory(artifactId)
    kind = artifactId ? 'redline' : boardPrRefForUrl(url) ? 'pr' : 'link'
    key = artifactId ? boardItemKeyForRedline(url) : boardItemKeyForUrl(url)
    const file = artifactId ? decodeURIComponent(new URL(url).pathname.split(`/artifacts/${artifactId}/`)[1] || 'index.html') : undefined
    ref = { url, ...(artifactId ? { artifactId } : {}), ...(path ? { path } : {}), ...(file ? { file } : {}) }; title = url.slice(0, 500)
  } else if (input.path !== undefined) {
    if (!isAbsolute(input.path) || !safeText(input.path, 4096)) throw new BoardError(400, 'path must be absolute')
    let path: string
    try { path = realpathSync(input.path) } catch { throw new BoardError(400, 'path must exist') }
    if (statSync(path).isDirectory()) {
      if (existsSync(join(path, 'canvas.json'))) { kind = 'canvas'; key = boardItemKeyForCanvas(path); ref = { path, manifest: 'canvas.json', artifactId: artifacts?.register(path).id } }
      else { kind = 'file'; key = boardItemKeyForFile(path); ref = { path } }
    } else {
      if (!statSync(path).isFile()) throw new BoardError(400, 'path must be a file or canvas directory')
      const parent = dirname(path)
      if (input.kind === 'slides' && extname(path).toLowerCase() === '.html') {
        kind = 'slides'; key = boardItemKeyForCanvas(parent, basename(path)); ref = { path: parent, manifest: basename(path), artifactId: artifacts?.register(parent).id }
      } else if (input.kind === 'guide' && guideRelativePath(basename(path))) {
        kind = 'guide'; key = boardItemKeyForGuide(parent, basename(path)); ref = { path: parent, file: basename(path), artifactId: artifacts?.register(parent).id }
      } else if (input.kind === 'redline' && extname(path).toLowerCase() === '.html') {
        kind = 'redline'; key = `redline:${path}`; ref = { path: parent, file: basename(path), artifactId: artifacts?.register(parent).id }
      } else if (extname(path).toLowerCase() === '.html' && existsSync(join(parent, 'canvas.json'))) {
        kind = 'canvas'; key = boardItemKeyForCanvas(parent); ref = { path: parent, manifest: 'canvas.json', artifactId: artifacts?.register(parent).id }
      } else { kind = inferBoardFileKind(path); key = boardItemKeyForFile(path); ref = { path } }
    }
    title = basename(path)
  } else {
    if (!safeText(input.text, 16000) || !input.text.trim()) throw new BoardError(400, 'text must be non-empty and at most 16000 characters')
    kind = 'clip'; key = boardItemKeyForClip(randomUUID()); title = input.text.slice(0, 100)
  }
  kind = input.kind ?? kind
  if (!BOARD_ITEM_KINDS.includes(kind)) throw new BoardError(400, 'Invalid item kind')
  if (kind === 'pr' && ref.url) {
    const url = new URL(ref.url), match = /^\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(url.pathname)
    if (url.hostname === 'github.com' && match && isPanePrRef({ repo: match[1], number: Number(match[2]) })) {
      ref.pr = { repo: match[1], number: Number(match[2]) }; key = boardItemKeyForPr(ref.pr.repo, ref.pr.number)
    }
  }
  if ((kind === 'pr' && !ref.pr) || (['canvas', 'slides'].includes(kind) && !ref.manifest) || (kind === 'guide' && !ref.file) || (['file', 'screenshot', 'video'].includes(kind) && !ref.path) || (kind === 'clip' && input.text === undefined)) throw new BoardError(400, 'kind does not match the supplied reference')
  if (ref.manifest && !canvasRelativePath(ref.manifest) || kind === 'guide' && ref.file && !guideRelativePath(ref.file)) throw new BoardError(400, 'Invalid artifact file')
  return { key, kind, title: input.title ?? title, source, ref, caption: input.caption ?? input.text, tone: input.tone, pinned: input.pinned, origin: { at: now, ...(agentSession ? { agentSession } : {}) } }
}

/** Independent folder snapshots: no dependency on the original registry/History lifecycle. */
export function copyBoardSnapshot(root: string, snapshotRoot: string, priority?: string): string | undefined {
  if (!isAbsolute(root)) return undefined
  try { if (lstatSync(root).isSymbolicLink() || realpathSync(root) !== root) return undefined } catch { return undefined }
  const id = randomUUID(), staging = join(snapshotRoot, `.${id}`)
  let total = 0, visited = 0, inputBytes = 0
  const paths: string[] = []
  const walk = (folder: string, depth = 0) => {
    if (depth >= 64 || visited >= CANVAS_SNAPSHOT_ENTRY_LIMIT) return
    // Revalidate every component before descending or opening a file.
    const confined = (file: string) => {
      let p = root
      if (lstatSync(p).isSymbolicLink() || realpathSync(p) !== root) return false
      for (const part of relative(root, file).split(sep)) { p = join(p, part); if (lstatSync(p).isSymbolicLink()) return false }
      return realpathSync(file).startsWith(root + sep)
    }
    if (folder !== root && !confined(folder)) return
    const dir = opendirSync(folder)
    try {
      let entry
      while (visited < CANVAS_SNAPSHOT_ENTRY_LIMIT && (entry = dir.readSync())) {
        visited++
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        const file = join(folder, entry.name)
        try {
          if (!confined(file)) continue
          if (entry.isDirectory()) walk(file, depth + 1)
          else if (entry.isFile()) paths.push(file)
        } catch { /* A disappearing source file is omitted. */ }
      }
    } finally { dir.closeSync() }
  }
  try {
    walk(root)
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    paths.sort((a, b) => Number(relative(root, b) === priority) - Number(relative(root, a) === priority) || a.localeCompare(b))
    for (const file of paths) {
      let fd: number | undefined
      try {
        let p = root, valid = !lstatSync(root).isSymbolicLink() && realpathSync(root) === root
        for (const part of relative(root, file).split(sep)) { p = join(p, part); if (lstatSync(p).isSymbolicLink()) valid = false }
        if (!valid || !realpathSync(file).startsWith(root + sep)) continue
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const s = fstatSync(fd), current = lstatSync(file)
        p = root
        if (lstatSync(root).isSymbolicLink() || realpathSync(root) !== root || !realpathSync(file).startsWith(root + sep)) continue
        for (const part of relative(root, file).split(sep)) { p = join(p, part); if (lstatSync(p).isSymbolicLink()) valid = false }
        if (!valid) continue
        if (!s.isFile() || s.size > CANVAS_SNAPSHOT_FILE_LIMIT || s.ino !== current.ino || s.dev !== current.dev || s.size + total > CANVAS_SNAPSHOT_TOTAL_LIMIT) continue
        if (inputBytes + s.size + 1 > CANVAS_SNAPSHOT_INPUT_LIMIT) break
        const buffer = Buffer.alloc(s.size + 1)
        let length = 0, n = 0
        do { n = readSync(fd, buffer, length, buffer.length - length, null); length += n } while (n && length < buffer.length)
        inputBytes += length
        if (length > s.size || length + total > CANVAS_SNAPSHOT_TOTAL_LIMIT) continue
        const dest = join(staging, relative(root, file))
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 }); writeFileSync(dest, buffer.subarray(0, length), { mode: 0o600 })
        total += length
      } finally { if (fd !== undefined) closeSync(fd) }
    }
    if (priority && (!canvasRelativePath(priority) || !existsSync(join(staging, priority)))) return undefined
    renameSync(staging, join(snapshotRoot, id))
    return id
  } finally { rmSync(staging, { recursive: true, force: true }) }
}
