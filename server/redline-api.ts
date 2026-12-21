import { parseCanvasSource } from '../shared/deck.js'
import { deckThemes, exportDeck, revealSavedExport } from './deck-export.js'
import { encodeCanvasPath } from '../shared/canvas-manifest.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canvasRelativePath, parseCanvasManifest } from '../shared/canvas-manifest.js'
import { RedlineArtifactError, type RedlineArtifactRegistry } from './redline-artifacts.js'
import { canvasContentHash, writeCanvas } from './canvas-write.js'
import type { CanvasSnapshotsStore } from './canvas-snapshots.js'
import { WebPaneError } from './web-panes.js'
import type { FolderBackups } from './durable-decks.js'

const require_ = createRequire(import.meta.url)
/** An artifact id the registry no longer knows at all. */
const UNKNOWN_ARTIFACT = 'Commando no longer has this folder: it was deleted, moved, or not opened for over a week. Ask the agent to open it again.'
const staticDir = join(dirname(fileURLToPath(import.meta.url)), 'static')

const MAX_REQUEST_BYTES = 16 * 1024
const ARTIFACT_ID = /^[0-9a-f]{16}$/

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

function packageRoot(name: string): string {
  return dirname(require_.resolve(`${name}/package.json`))
}

/** Static design-kit files served locally — resolved lazily and cached. */
const designFiles: Record<string, () => string> = {
  'default.css': () => join(staticDir, 'redline-default.css'),
  'tailwind.js': () => join(packageRoot('@tailwindcss/browser'), 'dist', 'index.global.js'),
  'daisyui.css': () => join(packageRoot('daisyui'), 'daisyui.css'),
  'daisyui-themes.css': () => join(packageRoot('daisyui'), 'themes.css'),
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function bearerToken(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization
  if (!authorization) return null
  return /^Bearer\s+([^\s]+)$/i.exec(authorization)?.[1] ?? null
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])

function requestIsLoopback(request: IncomingMessage): boolean {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${request.headers.host ?? ''}`).hostname.toLowerCase())
  } catch {
    return true
  }
}

/**
 * Artifacts load the SDK and design assets by absolute loopback URL
 * (`http://127.0.0.1:4310/redline/sdk.js`), which names the reader's own
 * machine. A client reaching the daemon by another name — the companion app's
 * WebView over Tailscale — gets those attribute URLs root-relative instead, so
 * they resolve against the daemon it is actually talking to. Loopback readers
 * get the file byte for byte.
 */
export function rewriteDaemonLoopbackUrls(html: string, daemonBaseUrl: string): string {
  let port: string
  try {
    port = new URL(daemonBaseUrl).port
  } catch {
    return html
  }
  if (!port) return html
  const pattern = new RegExp(`(\\s(?:src|href)\\s*=\\s*["'])https?://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}/`, 'gi')
  return html.replace(pattern, '$1/')
}

export function isRedlinePath(pathname: string): boolean {
  return pathname === '/redline' || pathname.startsWith('/redline/') ||
    pathname === '/api/redline' || pathname.startsWith('/api/redline/')
}

type RedlineApiDependencies = {
  /** The agent hook token — same secret agents use for the web-panes API. */
  agentToken: string
  ownerAuthorized: (request: IncomingMessage, url: URL) => Promise<boolean>
  artifacts: RedlineArtifactRegistry
  readOnlyArtifact?: (artifactId: string) => boolean
  /** Origin artifacts are reachable at, e.g. http://127.0.0.1:4310 */
  baseUrl: string
  snapshots?: CanvasSnapshotsStore
  screenshot?: (url: string, width: number, height: number) => Promise<Buffer>
  /** Backs up folders registered with `keep` that are in a temporary folder. */
  backups?: Pick<FolderBackups, 'keep'>
  /** A folder was registered: tabs already showing it (a rebuilt folder, say) reload. */
  onRegistered?: (artifactId: string) => void
}

/**
 * Redline routes. `/redline/*` is unauthenticated read-only static serving
 * (the daemon is loopback/tailscale-gated upstream and the content is the
 * user's own artifacts plus public npm assets); `/api/redline/*` mutations
 * require the agent token or owner auth.
 */
export class RedlineApi {
  private readonly agentTokenDigest: Buffer
  private readonly fileCache = new Map<string, Buffer>()

  constructor(private readonly dependencies: RedlineApiDependencies) {
    if (dependencies.agentToken.length < 32) {
      throw new Error('Agent hook token must contain at least 32 characters')
    }
    this.agentTokenDigest = digest(dependencies.agentToken)
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (!isRedlinePath(url.pathname)) return false
    try {
      if (url.pathname.startsWith('/api/redline')) {
        await this.handleApi(request, response, url)
        return true
      }
      this.handleStatic(request, response, url, !requestIsLoopback(request))
      return true
    } catch (error) {
      if (error instanceof HttpError || error instanceof RedlineArtifactError || error instanceof WebPaneError) {
        if (error.status === 401) response.setHeader('WWW-Authenticate', 'Bearer realm="commando"')
        if (error.status === 405) {
          response.setHeader('Allow', /\/canvas\/(frames|sections)$/.test(url.pathname) ? 'PATCH' : /\/canvas\/(snapshots|frames\/[^/]+\.png)$/.test(url.pathname) ? 'GET' : url.pathname.startsWith('/api/redline') ? 'GET, POST, DELETE' : 'GET')
        }
        this.writeJson(response, error.status, { error: error.message })
        return true
      }
      this.writeJson(response, 500, { error: 'Redline request failed' })
      return true
    }
  }

  private handleStatic(request: IncomingMessage, response: ServerResponse, url: URL, remoteReader = false): void {
    const { pathname } = url
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed')
    if (pathname === '/redline/sdk.js') {
      this.serveFile(response, join(staticDir, 'redline-sdk.js'))
      return
    }
    if (pathname === '/redline/capture.html') {
      // Blank same-origin host page for headless frame captures (see ChromiumEngine.screenshot).
      const body = Buffer.from('<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{border:0;display:block}</style></head><body></body></html>')
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      response.end(body)
      return
    }
    if (pathname === '/redline/canvas-frame.js') {
      this.serveFile(response, join(staticDir, 'canvas-frame.js'))
      return
    }
    if (pathname === '/redline/embed-frame.js') {
      this.serveFile(response, join(staticDir, 'embed-frame.js'))
      return
    }
    const design = /^\/redline\/design\/([^/]+)$/.exec(pathname)
    if (design && designFiles[design[1]]) {
      this.serveFile(response, designFiles[design[1]]())
      return
    }
    const mermaid = /^\/redline\/design\/mermaid\/(.+)$/.exec(pathname)
    if (mermaid) {
      this.serveTreeFile(response, join(packageRoot('mermaid'), 'dist'), mermaid[1])
      return
    }
    const artifact = /^\/redline\/artifacts\/([0-9a-f]{16})\/(.*)$/.exec(pathname)
    const snapshot = /^\/redline\/canvas-snapshots\/([0-9a-f]{16})\/([0-9a-f-]{36})\/(.*)$/.exec(pathname)
    if (artifact || snapshot) {
      const file = artifact ? this.dependencies.artifacts.resolve(artifact[1], artifact[2])
        : this.dependencies.snapshots?.resolve(snapshot![1], snapshot![2], snapshot![3])
      if (!file) {
        // 410 says the whole folder is gone, with why; 404 is one missing file in a folder that is still there.
        const reason = artifact ? this.dependencies.artifacts.unavailableReason(artifact[1]) : null
        if (reason) throw new HttpError(410, reason)
        if (artifact && !this.dependencies.artifacts.directory(artifact[1])) throw new HttpError(404, UNKNOWN_ARTIFACT)
        throw new HttpError(404, 'Not found')
      }
      // Artifacts change during a review loop — never cache them.
      const frameId = url.searchParams.get('canvas-frame')
      if (frameId !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(frameId)) throw new HttpError(400, 'Invalid canvas frame id')
      const chatEmbed = url.searchParams.get('chat-embed') === '1'
      this.serveFile(response, file, { cache: 'no-store', cached: false, frameId: frameId ?? undefined, chatEmbed, rewriteLoopback: remoteReader })
      return
    }
    throw new HttpError(404, 'Not found')
  }

  /**
   * Serves a file strictly under a root directory (for mermaid's chunk tree).
   * Unlike redline-artifacts.ts, this does not realpath-check for symlink
   * escapes: the tree is npm-managed package content, not user-supplied, so
   * there's nothing here an attacker could plant a symlink into.
   */
  private serveTreeFile(response: ServerResponse, root: string, requestPath: string): void {
    let decoded: string
    try {
      decoded = decodeURIComponent(requestPath)
    } catch {
      throw new HttpError(404, 'Not found')
    }
    const normalized = normalize(decoded)
    if (normalized.includes('\0') || normalized === '..' || normalized.startsWith(`..${sep}`) || normalized.startsWith(sep)) {
      throw new HttpError(404, 'Not found')
    }
    // The mermaid dist tree is 1000+ files across chunk imports — skip the
    // daemon-side memory cache (browser caching via Cache-Control still
    // applies) so it can't grow unbounded or accumulate case-variant dupes.
    this.serveFile(response, join(root, normalized), { cached: false })
  }

  private serveFile(
    response: ServerResponse,
    filePath: string,
    options: { cache?: string; cached?: boolean; frameId?: string; chatEmbed?: boolean; rewriteLoopback?: boolean } = {},
  ): void {
    const cached = options.cached ?? true
    let body = cached ? this.fileCache.get(filePath) : undefined
    if (!body) {
      try {
        body = readFileSync(filePath)
      } catch {
        throw new HttpError(404, 'Not found')
      }
      if (cached) this.fileCache.set(filePath, body)
    }
    const extension = extname(filePath).toLowerCase()
    if ((options.frameId && extension === '.html') || (options.chatEmbed && (extension === '.html' || extension === '.htm'))) {
      const script = [
        options.frameId ? `<script src="/redline/canvas-frame.js" data-canvas-frame="${options.frameId}"></script>` : '',
        // A page a chat reply shows inline relays Esc out of its sandbox (src/chat/EmbedFrame.tsx).
        options.chatEmbed ? '<script src="/redline/embed-frame.js"></script>' : '',
      ].join('')
      const html = body.toString('utf8')
      const end = [...html.matchAll(/<\/body\s*>/gi)].at(-1)
      body = Buffer.from(end ? html.slice(0, end.index) + script + html.slice(end.index) : html + script)
    }
    if (options.rewriteLoopback && extname(filePath).toLowerCase() === '.html') {
      body = Buffer.from(rewriteDaemonLoopbackUrls(body.toString('utf8'), this.dependencies.baseUrl))
    }
    response.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': options.cache ?? 'public, max-age=300',
      'Content-Length': body.length,
      'Content-Type': CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      ...(options.cache === 'no-store' && extname(filePath).toLowerCase() === '.json' ? { ETag: `"${canvasContentHash(body)}"`, 'Access-Control-Expose-Headers': 'ETag' } : {}),
    })
    response.end(body)
  }

  private async handleApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const png = /^\/api\/redline\/artifacts\/([0-9a-f]{16})\/canvas\/frames\/([A-Za-z0-9_-]{1,64})\.png$/.exec(url.pathname)
    if (png) {
      if (!await this.dependencies.ownerAuthorized(request, url)) throw new HttpError(401, 'Owner authorization required')
      if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const manifestPath = canvasRelativePath(url.searchParams.get('manifest') ?? 'canvas.json')
      if (!manifestPath) throw new HttpError(400, 'Invalid manifest path')
      const file = this.dependencies.artifacts.resolve(png[1], encodeCanvasPath(manifestPath))
      if (!file) throw new HttpError(404, 'Canvas manifest not found')
      const frame = parseCanvasSource(readFileSync(file, 'utf8'), manifestPath).manifest.frames.find((f) => f.id === png[2])
      if (!frame || !this.dependencies.artifacts.resolve(png[1], encodeCanvasPath(frame.src))) throw new HttpError(404, 'Canvas frame not found')
      if (!this.dependencies.screenshot) throw new HttpError(503, 'Chromium engine is not available for PNG export')
      const theme = url.searchParams.get('theme')
      if (theme !== null && !/^[a-z0-9-]{1,40}$/.test(theme)) throw new HttpError(400, 'Invalid theme')
      const frameUrl = `${this.dependencies.baseUrl}/redline/artifacts/${png[1]}/${encodeCanvasPath(frame.src)}${theme ? `?theme=${theme}` : ''}${frame.slide ? `#${frame.slide}` : ''}`
      const body = await this.dependencies.screenshot(frameUrl, frame.w, frame.h)
      response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': body.length, 'X-Content-Type-Options': 'nosniff' })
      response.end(body)
      return
    }
    const write = /^\/api\/redline\/artifacts\/([0-9a-f]{16})\/canvas\/(frames|annotations|sections)$/.exec(url.pathname)
    if (write) {
      // Owner only: the agent token is deliberately not accepted for user layout edits.
      if (!await this.dependencies.ownerAuthorized(request, url)) throw new HttpError(401, 'Owner authorization required')
      if (request.method !== 'PATCH') throw new HttpError(405, 'Method not allowed')
      if (this.dependencies.readOnlyArtifact?.(write[1])) throw new HttpError(409, 'This saved copy is read-only; restore it to a folder before editing')
      this.writeJson(response, 200, writeCanvas(this.dependencies.artifacts, write[1], await this.readJson(request), write[2] as 'frames' | 'annotations' | 'sections'))
      return
    }
    await this.authenticate(request, url)
    const deckRoute = /^\/api\/redline\/artifacts\/([0-9a-f]{16})\/(deck-themes|deck-export|deck-reveal)$/.exec(url.pathname)
    if (deckRoute) {
      if (deckRoute[2] === 'deck-themes') {
        if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed')
        this.writeJson(response, 200, deckThemes(this.dependencies.artifacts, deckRoute[1], url.searchParams.get('deck')))
      } else {
        if (!await this.dependencies.ownerAuthorized(request, url)) throw new HttpError(401, 'Owner authorization required')
        if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed')
        const body = await this.readJson(request)
        if (deckRoute[2] === 'deck-reveal') { await revealSavedExport(body.path); this.writeJson(response, 200, { ok: true }) }
        else await exportDeck(this.dependencies.artifacts, deckRoute[1], body, response)
      }
      return
    }
    const snapshots = /^\/api\/redline\/artifacts\/([0-9a-f]{16})\/canvas\/snapshots$/.exec(url.pathname)
    if (snapshots) {
      if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed')
      if (!this.dependencies.artifacts.directory(snapshots[1])) throw new HttpError(404, 'Artifact not found')
      this.writeJson(response, 200, { snapshots: this.dependencies.snapshots?.list(snapshots[1]) ?? [] })
      return
    }
    if (url.pathname === '/api/redline/artifacts') {
      if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await this.readJson(request)
      if (typeof body.dir !== 'string') throw new HttpError(400, 'dir must be a string')
      if (body.keep !== undefined && typeof body.keep !== 'boolean') throw new HttpError(400, 'keep must be a boolean')
      const { id } = this.dependencies.artifacts.register(body.dir)
      // With `keep`, a folder in /tmp gets a backup that its tabs show once a restart has emptied /tmp.
      const kept = body.keep && this.dependencies.backups ? await this.dependencies.backups.keep(id) : {}
      this.dependencies.onRegistered?.(id)
      this.writeJson(response, 201, {
        ok: true,
        id,
        url: `${this.dependencies.baseUrl}/redline/artifacts/${id}/`,
        ...kept,
      })
      return
    }
    const canvas = /^\/api\/redline\/artifacts\/([0-9a-f]{16})\/canvas$/.exec(url.pathname)
    if (canvas) {
      if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const manifestPath = canvasRelativePath(url.searchParams.get('manifest') ?? 'canvas.json')
      if (!manifestPath) throw new HttpError(400, 'manifest must be a relative path inside the canvas folder')
      const file = this.dependencies.artifacts.resolve(canvas[1], encodeCanvasPath(manifestPath))
      if (!file) {
        this.writeJson(response, 404, { ...parseCanvasManifest({ title: '', frames: [] }), errors: [`${manifestPath}: not found`] })
        return
      }
      const text = readFileSync(file, 'utf8')
      this.writeJson(response, 200, { ...parseCanvasSource(text, manifestPath), contentHash: canvasContentHash(text) })
      return
    }
    const single = /^\/api\/redline\/artifacts\/([0-9a-f]{16})$/.exec(url.pathname)
    if (single && ARTIFACT_ID.test(single[1])) {
      if (request.method !== 'DELETE') throw new HttpError(405, 'Method not allowed')
      if (!this.dependencies.artifacts.unregister(single[1])) throw new HttpError(404, 'Not found')
      this.dependencies.snapshots?.prune()
      this.writeJson(response, 200, { ok: true })
      return
    }
    throw new HttpError(404, 'Not found')
  }

  private async authenticate(request: IncomingMessage, url: URL): Promise<void> {
    if (await this.dependencies.ownerAuthorized(request, url)) return
    const candidate = bearerToken(request)
    if (
      candidate !== null && candidate.length <= 1_024 &&
      timingSafeEqual(digest(candidate), this.agentTokenDigest)
    ) {
      return
    }
    throw new HttpError(401, 'Unauthorized')
  }

  private writeJson(response: ServerResponse, status: number, value: unknown): void {
    const body = `${JSON.stringify(value)}\n`
    response.writeHead(status, {
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    })
    response.end(body)
  }

  private async readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
    const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json')
    const chunks: Buffer[] = []
    let byteLength = 0
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      byteLength += buffer.length
      if (byteLength > MAX_REQUEST_BYTES) throw new HttpError(413, 'Request body is too large')
      chunks.push(buffer)
    }
    if (byteLength === 0) throw new HttpError(400, 'Request body is required')
    let value: unknown
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    } catch {
      throw new HttpError(400, 'Request body is not valid JSON')
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new HttpError(400, 'Request body must be a JSON object')
    }
    return value as Record<string, unknown>
  }
}
