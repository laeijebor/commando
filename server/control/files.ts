import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { CONTROL_ROUTES, type ControlFile, type ControlFilesResponse, type ControlUploadResponse } from '../../shared/control.js'
import { writeJson } from '../device-lock-api.js'

const MAX_UPLOAD_BYTES = 4 * 1024 ** 3
const MAX_LISTED = 50
/** What a file name may take up on APFS. */
const MAX_NAME_BYTES = 255
/** Downloads that browsers and this module are still writing. */
const PARTIAL = /\.(?:part|partial|crdownload|download|opdownload|tmp)$/i

const CONTENT_TYPES: Record<string, string> = {
  '.aac': 'audio/aac', '.csv': 'text/csv; charset=utf-8', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif', '.heic': 'image/heic', '.html': 'text/html; charset=utf-8', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg',
  '.json': 'application/json', '.m4a': 'audio/mp4', '.md': 'text/markdown; charset=utf-8', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4', '.pdf': 'application/pdf', '.png': 'image/png', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.wav': 'audio/wav', '.webp': 'image/webp',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.zip': 'application/zip',
}

class FileError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

/** Files between the phone and this Mac's Downloads folder: upload one, list the latest, fetch one. */
export class ControlFiles {
  private readonly directory: string
  private readonly maxBytes: number

  constructor(options: { directory?: string; maxBytes?: number } = {}) {
    this.directory = options.directory ?? join(homedir(), 'Downloads')
    this.maxBytes = options.maxBytes ?? MAX_UPLOAD_BYTES
  }

  /** `/api/control/files…`; the caller has already checked authorization. */
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    try {
      if (url.pathname === CONTROL_ROUTES.files) {
        if (request.method === 'GET') writeJson(response, 200, { files: await this.list() } satisfies ControlFilesResponse)
        else if (request.method === 'POST') writeJson(response, 201, await this.upload(request, url.searchParams.get('name') ?? '') satisfies ControlUploadResponse)
        else throw methodNotAllowed(response, 'GET, POST')
        return
      }
      if (request.method !== 'GET') throw methodNotAllowed(response, 'GET')
      await this.download(response, url.pathname.slice(CONTROL_ROUTES.files.length + 1))
    } catch (error) {
      this.fail(request, response, error)
    }
  }

  private async list(): Promise<ControlFile[]> {
    const entries = await readdir(this.directory, { withFileTypes: true })
    const files = await Promise.all(entries.filter((entry) => entry.isFile() && listable(entry.name)).map(async ({ name }) => {
      // A file can go between reading the folder and looking at it.
      const info = await lstat(join(this.directory, name)).catch(() => undefined)
      return info?.isFile() ? { name, size: info.size, modifiedAt: Math.round(info.mtimeMs) } : undefined
    }))
    return files.filter((file) => file !== undefined).sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, MAX_LISTED)
  }

  private async upload(request: IncomingMessage, requested: string): Promise<ControlUploadResponse> {
    const tooLarge = () => new FileError(413, `Files must be ${Math.round(this.maxBytes / 1024 ** 3)} GB or smaller`)
    if (Number(request.headers['content-length']) > this.maxBytes) throw tooLarge()
    await mkdir(this.directory, { recursive: true })
    // Hidden, so neither Finder nor the list shows a file that is still arriving.
    const partial = join(this.directory, `.commando-${randomBytes(8).toString('hex')}.part`)
    const handle = await open(partial, 'wx', 0o644)
    try {
      let size = 0
      const { maxBytes } = this
      // Written piece by piece; the request stays open on failure so the phone can be told why.
      await handle.writeFile((async function* () {
        for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          size += chunk.length
          if (size > maxBytes) throw tooLarge()
          yield chunk
        }
      })())
      await handle.close()
      return { name: await this.publish(partial, safeName(requested)), size }
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(partial, { force: true })
      throw error
    }
  }

  /** Gives the finished file its name, or "name 2.ext" and so on when that is taken. */
  private async publish(partial: string, name: string): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      const candidate = attempt === 1 ? name : numberedName(name, attempt)
      const path = join(this.directory, candidate)
      let reserved: FileHandle
      // Creating the name first claims it, so the rename can only ever replace this empty file.
      try { reserved = await open(path, 'wx', 0o644) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
      await reserved.close()
      try { await rename(partial, path) } catch (error) { await rm(path, { force: true }); throw error }
      return candidate
    }
  }

  private async download(response: ServerResponse, encoded: string): Promise<void> {
    const missing = () => new FileError(404, 'That file is not in Downloads any more')
    let name: string
    try { name = decodeURIComponent(encoded) } catch { throw missing() }
    if (!listable(name) || /[/\0]/.test(name)) throw missing()
    let handle: FileHandle
    // No links, so nothing outside Downloads can be reached; and don't wait on a pipe for someone to write to it.
    try { handle = await open(join(this.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch (error) {
      if (['ENOENT', 'ELOOP', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException).code ?? '')) throw missing()
      throw error
    }
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw missing()
      response.writeHead(200, {
        'Content-Type': CONTENT_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': info.size,
        // Always a download: a page from this folder must not run with the daemon's origin.
        'Content-Disposition': contentDisposition(name),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      // No further than the announced length, in case something is still adding to the file.
      if (info.size === 0) { response.end(); return }
      const file = handle.createReadStream({ end: info.size - 1, autoClose: false })
      await pipeline(file, response, { end: false })
      // A file cut short meanwhile ends early without an error: only closing tells the phone to stop waiting for the rest.
      if (file.bytesRead < info.size) response.destroy()
      else response.end()
    } finally {
      await handle.close()
    }
  }

  private fail(request: IncomingMessage, response: ServerResponse, error: unknown): void {
    // The phone went away part-way, or the download had already started: nobody is left to answer.
    if (response.headersSent || response.destroyed || (request.destroyed && !request.complete)) { response.destroy(); return }
    const [status, message] = failure(error)
    if (!(error instanceof FileError)) console.error('[control] file transfer failed', error)
    // The rest of a refused upload isn't read; closing tells the phone to stop sending it.
    if (!request.complete) {
      response.setHeader('Connection', 'close')
      response.once('finish', () => request.destroy())
    }
    writeJson(response, status, { error: message })
  }
}

function failure(error: unknown): [number, string] {
  if (error instanceof FileError) return [error.status, error.message]
  switch ((error as NodeJS.ErrnoException).code) {
    case 'EPERM': case 'EACCES':
      return [403, 'macOS does not let Commando use the Downloads folder. Allow it on the Mac in System Settings > Privacy & Security > Files & Folders.']
    case 'ENOSPC': return [507, 'The Mac is out of disk space']
    default: return [500, 'The file could not be transferred']
  }
}

function methodNotAllowed(response: ServerResponse, allow: string): FileError {
  response.setHeader('Allow', allow)
  return new FileError(405, 'Method not allowed')
}

function listable(name: string): boolean {
  return name !== '' && !name.startsWith('.') && !PARTIAL.test(name)
}

/** A name that stays in Downloads and is visible there, whatever the phone sent. */
function safeName(requested: string): string {
  // Finder shows ":" as "/", and a leading dot would hide the file.
  const name = requested.replace(/[/\\:]/g, '-').replace(/[\u0000-\u001f\u007f]/g, '').replace(/^[.\s]+/, '').trim()
  return shorten(name || 'File', MAX_NAME_BYTES)
}

function numberedName(name: string, number: number): string {
  const suffix = ` ${number}`
  const extension = extname(name)
  return shorten(name.slice(0, name.length - extension.length), MAX_NAME_BYTES - Buffer.byteLength(suffix + extension)) + suffix + extension
}

/** Cuts the part before the extension until the whole name fits in `bytes`. */
function shorten(name: string, bytes: number): string {
  if (Buffer.byteLength(name) <= bytes) return name
  let extension = extname(name)
  if (Buffer.byteLength(extension) > 32) extension = ''
  const characters = [...name.slice(0, name.length - extension.length)]
  while (characters.length && Buffer.byteLength(characters.join('') + extension) > bytes) characters.pop()
  return characters.join('') + extension
}

function contentDisposition(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`
}
