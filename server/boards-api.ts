import { BOARD_DROP_FILE_LIMIT } from './board-drops.js'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { BOARD_GROUP_TONES, BoardError, BoardStore, boardInput, inferBoardFileKind, isBoardFileItem } from './boards.js'
import { BOARD_ID, BOARD_ITEM_KEY, BOARD_ITEM_KINDS, type BoardGroup, type BoardItem, type BoardPlacement } from '../shared/board.js'
import { BOARD_THUMB_HASH, type BoardThumbCache } from './board-thumbs.js'
import { isCommandoTargetId } from '../shared/pane-target.js'
import type { AgentSessionRef } from '../shared/protocol.js'
import type { RedlineArtifactRegistry } from './redline-artifacts.js'
import type { BoardTidy } from './board-tidy.js'

const digest = (s: string) => createHash('sha256').update(s).digest()
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const MAX_BODY = 24 * 1024
const PANE_ID = /^%\d+$/
type Anchor = { id: string; targetId: string; sessionId: string; windowId: string }
type Dependencies = {
  store: BoardStore
  tidy?: BoardTidy
  thumbs?: Pick<BoardThumbCache, 'read'>
  agentToken: string
  ownerTokenAuthorized?: (request: IncomingMessage, url: URL) => boolean
  uploadOrigins?: readonly string[]
  ownerAuthorized: (request: IncomingMessage, url: URL) => Promise<boolean>
  paneForId: (paneId: string) => Anchor | undefined
  paneForTarget: (targetId: string) => Anchor | undefined
  agentSession: (paneId: string) => AgentSessionRef | undefined
  artifacts?: RedlineArtifactRegistry
  /** Omitted when capabilities.revealInFinder is false. */
  revealInFinder?: (path: string) => Promise<void>
  onRevive?: () => void
}
function json(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(body)
}
async function body(request: IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new BoardError(415, 'Content-Type must be application/json')
  if (Number(request.headers['content-length']) > limit) throw new BoardError(413, 'Request body is too large')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += b.length
    if (length > limit) throw new BoardError(413, 'Request body is too large')
    chunks.push(b)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!record(value)) throw new Error()
    return value
  } catch { throw new BoardError(400, 'Request body must be a JSON object') }
}
function text(b: Record<string, unknown>, k: string, max = 500, required = false): string | undefined {
  const v = b[k]
  if (v === undefined && !required) return undefined
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) throw new BoardError(400, `${k} is invalid`)
  return v
}
function bool(b: Record<string, unknown>, k: string): boolean | undefined {
  if (b[k] !== undefined && typeof b[k] !== 'boolean') throw new BoardError(400, `${k} must be boolean`)
  return b[k] as boolean | undefined
}
function number(b: Record<string, unknown>, k: string): number | undefined {
  if (b[k] !== undefined && (typeof b[k] !== 'number' || !Number.isFinite(b[k]) || Math.abs(b[k]) > 1e7)) throw new BoardError(400, `${k} must be a finite coordinate`)
  return b[k] as number | undefined
}
function groupId(b: Record<string, unknown>, key = 'group'): string | undefined {
  const id = text(b, key, 128)
  if (id !== undefined && !BOARD_ID.test(id)) throw new BoardError(400, `${key} is invalid`)
  return id
}
function fields(b: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(b).some((k) => !allowed.includes(k))) throw new BoardError(400, 'Unknown request field')
}

export class BoardsApi {
  private readonly tokenDigest: Buffer
  constructor(private readonly deps: Dependencies) {
    if (deps.agentToken.length < 32) throw new Error('Agent hook token must contain at least 32 characters')
    this.tokenDigest = digest(deps.agentToken)
  }
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== '/api/boards' && !url.pathname.startsWith('/api/boards/')) return false
    let explicitCapture = false
    let stagedPath: string | undefined
    let userMutation: { targetId: string; rev: number } | undefined
    try {
      const candidate = /^Bearer\s+([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1]
      const agent = !!candidate && candidate.length <= 1024 && timingSafeEqual(digest(candidate), this.tokenDigest)
      const owner = agent ? false : await this.deps.ownerAuthorized(request, url)
      if (!agent && !owner) { response.setHeader('WWW-Authenticate', 'Bearer realm="commando"'); throw new BoardError(401, 'Unauthorized') }
      let parts: string[]
      try { parts = url.pathname.slice('/api/boards/'.length).split('/').map(decodeURIComponent) } catch { throw new BoardError(400, 'Invalid path encoding') }
      if (parts[0] === 'thumbs') {
        if (request.method !== 'GET') throw new BoardError(405, 'Method not allowed')
        if (parts.length !== 3 || !BOARD_THUMB_HASH.test(parts[1]) || !['320', '960'].includes(parts[2])) throw new BoardError(400, 'Invalid thumbnail hash or width')
        const bytes = await this.deps.thumbs?.read(parts[1], Number(parts[2]))
        if (!bytes) throw new BoardError(404, 'Thumbnail not found')
        response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' })
        response.end(bytes); return true
      }
      let targetId: string, pane: Anchor | undefined
      if (parts[0] === 'by-pane') {
        const paneId = parts[1]
        if (!paneId || !PANE_ID.test(paneId)) throw new BoardError(400, 'Invalid pane id')
        pane = this.deps.paneForId(paneId)
        if (!pane) throw new BoardError(404, 'Tmux pane does not exist')
        targetId = pane.targetId; parts = parts.slice(2)
      } else {
        targetId = parts.shift() ?? ''
        if (!isCommandoTargetId(targetId)) throw new BoardError(400, 'Invalid board target id')
        pane = this.deps.paneForTarget(targetId)
      }
      if (agent) {
        const paneId = request.headers['x-commando-pane']
        const resolved = typeof paneId === 'string' && PANE_ID.test(paneId) ? this.deps.paneForId(paneId) : undefined
        if (!resolved || resolved.targetId !== targetId) throw new BoardError(403, 'Agent requests must identify the owning pane with X-Commando-Pane')
        pane = resolved
      }
      const source = owner ? 'user' : 'agent', store = this.deps.store, method = request.method
      if (parts.length === 0 && method === 'GET') { json(response, 200, { ...store.view(targetId), tidy: this.deps.tidy?.view(targetId), tidyAgent: this.deps.tidy?.agent(targetId) }); return true }
      const section = parts[0], key = parts[1]
      if (section === 'tidy' && method === 'POST') {
        const tidy = this.deps.tidy
        if (!tidy) throw new BoardError(503, 'Tidy is unavailable')
        if (parts.length === 1) {
          if (!owner) throw new BoardError(403, 'Only the owner can start Tidy')
          const b = await body(request); fields(b, ['scope'])
          if (b.scope !== 'unplaced' && b.scope !== 'all') throw new BoardError(400, 'Invalid Tidy scope')
          json(response, 201, tidy.request(targetId, b.scope))
          void tidy.tick().catch(() => {})
          return true
        }
        if (parts.length === 3 && parts[2] === 'done') {
          if (!agent) throw new BoardError(403, 'Only the owning pane agent can finish Tidy')
          const b = await body(request); fields(b, ['summary'])
          const summary = text(b, 'summary', 500, true)!
          if (/[\r\n\u2028\u2029]/.test(summary)) throw new BoardError(400, 'summary must be one line')
          tidy.done(targetId, key, summary)
        } else if (parts.length === 3 && ['stop', 'undo'].includes(parts[2])) {
          if (!owner) throw new BoardError(403, 'Only the owner can stop or undo Tidy')
          if (parts[2] === 'stop') tidy.stop(targetId, key)
          else {
            const b = request.headers['content-type'] === undefined ? {} : await body(request); fields(b, ['expectedUserChanges'])
            if (b.expectedUserChanges !== undefined && (!Number.isSafeInteger(b.expectedUserChanges) || (b.expectedUserChanges as number) < 0)) throw new BoardError(400, 'expectedUserChanges must be a non-negative integer')
            tidy.undo(targetId, key, b.expectedUserChanges as number | undefined)
          }
        } else throw new BoardError(405, 'Unsupported Tidy route')
        json(response, 200, tidy.view(targetId)); return true
      }
      if (owner && method !== 'GET') userMutation = { targetId, rev: store.get(targetId).rev }
      if (section === 'keep' && parts.length === 1 && method === 'POST') {
        if (!owner) throw new BoardError(403, 'Only the owner can keep tiles')
        const b = await body(request); fields(b, ['webPaneId', 'tab', 'title', 'text'])
        if (b.tab !== undefined) {
          if (b.webPaneId !== undefined || !pane) throw new BoardError(400, 'Choose one owning tile or panel tab')
          json(response, 200, store.keepPanelTab(targetId, text(b, 'tab', 200, true)!, text(b, 'title', 500, true)!, text(b, 'text', 4096) ?? '')); return true
        }
        json(response, 200, store.keepWebPane(targetId, text(b, 'webPaneId', 128, true)!, pane?.id)); return true
      }
      if (section === 'upload' && parts.length === 1 && method === 'POST') {
        if (!owner) throw new BoardError(403, 'Only the owner can upload Board files')
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') throw new BoardError(415, 'Content-Type must be application/octet-stream')
        if (!this.deps.ownerTokenAuthorized?.(request, url) && (typeof request.headers.origin !== 'string' || !(this.deps.uploadOrigins ?? [url.origin]).includes(request.headers.origin))) throw new BoardError(403, 'Upload Origin must match the app origin')
        if (Number(request.headers['content-length']) > BOARD_DROP_FILE_LIMIT) throw new BoardError(413, 'File exceeds snapshot per-file size cap')
        const group = url.searchParams.get('group') ?? undefined
        if (group && !store.get(targetId).groups.some((g) => g.id === group)) throw new BoardError(404, 'Group does not exist')
        const chunks: Buffer[] = []; let length = 0
        for await (const chunk of request) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); length += bytes.length
          if (length > BOARD_DROP_FILE_LIMIT) throw new BoardError(413, 'File exceeds snapshot per-file size cap')
          chunks.push(bytes)
        }
        const path = stagedPath = store.storeUpload(url.searchParams.get('name') ?? '', Buffer.concat(chunks))
        const item = boardInput({ path, kind: inferBoardFileKind(path) }, 'user', this.deps.artifacts)
        const added = store.upsert(targetId, item, group); stagedPath = undefined
        json(response, 201, added); return true
      }
      if (section === 'bulk' && parts.length === 1 && method === 'POST') {
        const b = await body(request, 5 * 1024 * 1024); fields(b, ['keys', 'group', 'newGroup', 'caption', 'pinned', 'remove'])
        if (!Array.isArray(b.keys) || !b.keys.every((k) => typeof k === 'string' && BOARD_ITEM_KEY.test(k))) throw new BoardError(400, 'Invalid item keys')
        let newGroup: Pick<BoardGroup, 'id' | 'title' | 'x' | 'y' | 'w' | 'h'> | undefined
        if (b.newGroup !== undefined) {
          if (!record(b.newGroup)) throw new BoardError(400, 'Invalid new group')
          const g = b.newGroup; fields(g, ['id', 'title', 'x', 'y', 'w', 'h'])
          newGroup = { id: text(g, 'id', 128, true)!, title: text(g, 'title', 500, true)!, x: number(g, 'x')!, y: number(g, 'y')!, w: number(g, 'w')!, h: number(g, 'h')! }
        }
        const caption = b.caption === '' ? '' : text(b, 'caption', 16000)
        store.bulk(targetId, b.keys as string[], { group: groupId(b), newGroup, caption, pinned: bool(b, 'pinned'), remove: bool(b, 'remove') }, source)
        json(response, 200, store.view(targetId)); return true
      }
      if (section === 'folders' && parts.length === 1 && method === 'POST') {
        explicitCapture = true
        const b = await body(request); fields(b, ['dir', 'group'])
        const dir = text(b, 'dir', 4096, true)!, group = groupId(b)
        if (!group) throw new BoardError(400, 'group is required')
        if (!dir.startsWith('/') || !(await stat(dir).catch(() => undefined))?.isDirectory()) throw new BoardError(400, 'dir must be an absolute directory')
        store.ensureGroup(targetId, group, source)
        const result = store.captureFolder(targetId, dir, Date.now(), pane && this.deps.agentSession(pane.id), group)
        json(response, 200, { ...store.view(targetId), ...result }); return true
      }
      if (section === 'items' && parts.length <= 3) {
        if (key !== undefined && !BOARD_ITEM_KEY.test(key)) throw new BoardError(400, 'Invalid item key')
        if (!key && method === 'POST') {
          const b = await body(request)
          explicitCapture = b.path !== undefined
          fields(b, ['kind', 'url', 'path', 'text', 'title', 'caption', 'tone', 'group', 'near', 'pinned', 'beside', 'origin', 'ref'])
          const kind = text(b, 'kind', 20)
          if (kind !== undefined && !BOARD_ITEM_KINDS.includes(kind as BoardItem['kind'])) throw new BoardError(400, 'Invalid kind')
          const tone = text(b, 'tone', 20)
          if (tone !== undefined && !['decision', 'gotcha', 'note'].includes(tone)) throw new BoardError(400, 'Invalid tone')
          const input = { kind: kind as BoardItem['kind'] | undefined, url: text(b, 'url', 8192), path: text(b, 'path', 4096), text: text(b, 'text', 16000), title: text(b, 'title'), caption: text(b, 'caption', 16000), tone: tone as BoardItem['tone'], pinned: bool(b, 'pinned') }
          if (owner && input.path !== undefined) {
            const prepared = store.prepareDropInput(input.path, input.kind)
            if (prepared.copied) stagedPath = prepared.path
            input.path = prepared.path; input.kind = prepared.kind
          }
          const item = boardInput(input, source, this.deps.artifacts, pane && this.deps.agentSession(pane.id))
          if (b.origin !== undefined) {
            if (!record(b.origin)) throw new BoardError(400, 'Invalid origin')
            fields(b.origin, ['messageId', 'conversation', 'pageTitle'])
            item.origin = { ...item.origin!, messageId: text(b.origin, 'messageId'), conversation: text(b.origin, 'conversation'), pageTitle: text(b.origin, 'pageTitle') }
          }
          if (b.ref !== undefined) {
            if (item.kind !== 'clip' || !record(b.ref)) throw new BoardError(400, 'Only clips accept a source URL')
            fields(b.ref, ['url'])
            item.ref.url = text(b.ref, 'url', 8192, true)
          }
          if (item.kind === 'pr' && b.title === undefined) item.title = store.get(targetId).items.find((i) => i.key === item.key)?.title ?? item.title
          const group = groupId(b), near = groupId(b, 'near'), beside = text(b, 'beside', 8192)
          if (beside && (group || near)) throw new BoardError(400, 'beside cannot be combined with group or near')
          if (near && !group) throw new BoardError(400, 'near requires group')
          if (group) store.ensureGroup(targetId, group, source, near)
          try {
            const added = store.upsert(targetId, item, group, beside)
            stagedPath = undefined
            json(response, 201, { ...added, ...(b.path ? { captured: 1, errors: [] } : {}) })
          } catch (error) {
            if (!b.path) throw error
            json(response, error instanceof BoardError ? error.status : 500, { captured: 0, errors: [error instanceof Error ? error.message : String(error)] })
          }
          return true
        }
        if (key && parts.length === 2 && method === 'PATCH') {
          const b = await body(request); fields(b, ['title', 'caption', 'pinned'])
          const patch: Pick<Partial<BoardItem>, 'title' | 'caption' | 'pinned'> = {}
          if (b.title !== undefined) patch.title = text(b, 'title')
          if (b.caption !== undefined) patch.caption = text(b, 'caption', 16000)
          if (b.pinned !== undefined) patch.pinned = bool(b, 'pinned')
          json(response, 200, store.patch(targetId, key, patch, source)); return true
        }
        if (key && parts.length === 2 && method === 'DELETE') { store.remove(targetId, key, source); json(response, 200, { ok: true }); return true }
        if (key && parts.length === 3 && parts[2] === 'reveal' && method === 'POST') {
          if (!owner) throw new BoardError(403, 'Only the owner can reveal board items')
          const item = store.item(targetId, key)
          const file = isBoardFileItem(item)
          const artifact = ['canvas', 'slides', 'guide', 'redline'].includes(item.kind)
          const path = file ? item.ref.path : artifact
            ? store.state(item, targetId) === 'snapshot' ? store.snapshotDir(item)
              : item.ref.artifactId ? this.deps.artifacts?.directory(item.ref.artifactId) : undefined
            : undefined
          if (!path) throw new BoardError(404, 'Board item has no revealable path')
          const info = await stat(path).catch(() => undefined)
          if (!info || (file ? !info.isFile() && !info.isDirectory() : !info.isDirectory())) throw new BoardError(404, 'Board item path does not exist')
          if (!this.deps.revealInFinder) throw new BoardError(501, 'Revealing files in Finder is unavailable on this host')
          await this.deps.revealInFinder(path)
          response.writeHead(204, { 'Cache-Control': 'no-store' }); response.end(); return true
        }
        if (key && parts.length === 3 && parts[2] === 'revive' && method === 'POST') {
          const b = await body(request); fields(b, ['anchorPaneId'])
          const id = text(b, 'anchorPaneId', 128, true)!
          const anchor = PANE_ID.test(id) ? this.deps.paneForId(id) : undefined
          if (!anchor || anchor.targetId !== targetId) throw new BoardError(400, 'anchorPaneId must own this board')
          const result = store.revive(targetId, key, { anchorPaneId: anchor.id, sessionId: anchor.sessionId, windowId: anchor.windowId }, source)
          this.deps.onRevive?.(); json(response, 200, result); return true
        }
      }
      if (section === 'place' && parts.length === 1 && method === 'POST') {
        const b = await body(request); fields(b, ['key', 'group', 'x', 'y', 'fixed', 'beside'])
        const beside = text(b, 'beside', 8192)
        if (beside) {
          if (['group', 'x', 'y', 'fixed'].some((k) => b[k] !== undefined)) throw new BoardError(400, 'beside cannot be combined with placement fields')
          store.placeBeside(targetId, text(b, 'key', 8192, true)!, beside, source)
          json(response, 200, store.view(targetId)); return true
        }
        const p: Partial<BoardPlacement> = { group: groupId(b) }
        if (b.x !== undefined) p.x = number(b, 'x')
        if (b.y !== undefined) p.y = number(b, 'y')
        if (b.fixed !== undefined) p.fixed = bool(b, 'fixed')
        const key = text(b, 'key', 8192, true)!
        store.item(targetId, key)
        if (p.group && (source === 'user' || (!store.get(targetId).placements[key]?.fixed && p.x === undefined && p.y === undefined && p.fixed === undefined))) store.ensureGroup(targetId, p.group, source)
        store.place(targetId, key, p, source); json(response, 200, store.view(targetId)); return true
      }
      if (section === 'groups' && parts.length <= 2) {
        if (key && !BOARD_ID.test(key)) throw new BoardError(400, 'Invalid group id')
        if ((method === 'POST' || method === 'PATCH') && (method !== 'PATCH' || key)) {
          const b = await body(request); fields(b, ['id', 'title', 'tone', 'near', 'x', 'y', 'w', 'h'])
          const tone = text(b, 'tone', 20)
          if (tone !== undefined && !BOARD_GROUP_TONES.includes(tone)) throw new BoardError(400, 'Invalid group tone')
          const patch: Partial<Omit<BoardGroup, 'id' | 'by'>> & { near?: string } = {}
          const title = text(b, 'title', 500, method === 'POST')
          if (title !== undefined) patch.title = title
          if (tone !== undefined) patch.tone = tone as BoardGroup['tone']
          if (b.near !== undefined) patch.near = groupId(b, 'near')
          for (const field of ['x', 'y', 'w', 'h'] as const) if (b[field] !== undefined) patch[field] = number(b, field)
          const id = key ?? groupId(b, 'id') ?? randomUUID()
          json(response, method === 'POST' ? 201 : 200, store.group(targetId, id, patch, source, method === 'POST')); return true
        }
        if (key && method === 'DELETE') { const mode = url.searchParams.get('items') ?? 'keep'; if (!['keep', 'remove'].includes(mode)) throw new BoardError(400, 'items must be keep or remove'); store.removeGroup(targetId, key, mode as 'keep' | 'remove', source); json(response, 200, { ok: true }); return true }
      }
      if (section === 'links' && parts.length <= 2) {
        if (!key && method === 'POST') {
          const b = await body(request); fields(b, ['from', 'to', 'label'])
          json(response, 201, store.link(targetId, text(b, 'from', 8192, true)!, text(b, 'to', 8192, true)!, text(b, 'label'), source)); return true
        }
        if (key && method === 'PATCH') {
          const b = await body(request); fields(b, ['label'])
          const label = b.label === '' ? '' : text(b, 'label', 500, true)!
          json(response, 200, store.patchLink(targetId, key, label, source)); return true
        }
        if (key && method === 'DELETE') { store.removeLink(targetId, key, source); json(response, 200, { ok: true }); return true }
      }
      throw new BoardError(405, 'Unsupported Board route or method')
    } catch (error) {
      const status = error instanceof BoardError ? error.status : record(error) && typeof error.status === 'number' ? error.status : 500
      const message = status === 500 ? 'Unable to update board' : error instanceof Error ? error.message : 'Invalid request'
      json(response, status, { error: message, ...(explicitCapture ? { captured: 0, errors: [message] } : {}) })
      return true
    } finally {
      if (stagedPath) this.deps.store.rollbackStored(stagedPath)
      if (userMutation && this.deps.store.get(userMutation.targetId).rev !== userMutation.rev) this.deps.tidy?.noteUserChange(userMutation.targetId)
    }
  }
}
