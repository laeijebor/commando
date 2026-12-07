import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isRedlinePath, RedlineApi, rewriteDaemonLoopbackUrls } from './redline-api.js'
import { RedlineArtifactRegistry } from './redline-artifacts.js'
import { FolderBackups } from './durable-decks.js'

const AGENT_TOKEN = 'agent-hook-token-with-at-least-32-characters'
const REDLINE_BASE_URL = 'http://127.0.0.1:4310'
const servers: Server[] = []
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

async function artifactDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'redline-api-'))
  temporaryDirectories.push(dir)
  await writeFile(join(dir, 'index.html'), '<h1>hi</h1>')
  return dir
}

async function startApi(backupOptions?: { home: string; tempRoots: readonly string[] }, onRegistered?: (id: string) => void): Promise<{ baseUrl: string; artifacts: RedlineArtifactRegistry }> {
  const artifacts = new RedlineArtifactRegistry()
  const api = new RedlineApi({
    agentToken: AGENT_TOKEN,
    ownerAuthorized: async (request) => request.headers['x-test-owner'] === 'yes',
    artifacts,
    baseUrl: REDLINE_BASE_URL,
    backups: backupOptions && new FolderBackups(artifacts, backupOptions),
    onRegistered,
  })
  const server = createServer((request, response) => {
    void api.handle(request, response, new URL(request.url ?? '/', 'http://127.0.0.1'))
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, artifacts }
}

function post(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

/** Issues a request with a literal, unnormalized path — `fetch`/`URL` would collapse `..` segments before the request ever reaches the server, defeating a test of the server's own traversal guard. */
function rawGet(baseUrl: string, rawPath: string): Promise<{ status: number }> {
  const { hostname, port } = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname, port, path: rawPath, method: 'GET' }, (response) => {
      response.resume()
      response.on('end', () => resolve({ status: response.statusCode ?? 0 }))
    })
    request.on('error', reject)
    request.end()
  })
}

const agentAuth = { Authorization: `Bearer ${AGENT_TOKEN}` }

describe('isRedlinePath', () => {
  it('matches /redline and /api/redline paths only', () => {
    expect(isRedlinePath('/redline/sdk.js')).toBe(true)
    expect(isRedlinePath('/api/redline/artifacts')).toBe(true)
    expect(isRedlinePath('/api/web-panes')).toBe(false)
  })
})

describe('RedlineApi static routes', () => {
  it('serves the scoped default artifact theme', async () => {
    const { baseUrl } = await startApi()
    const response = await fetch(`${baseUrl}/redline/design/default.css`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/css/)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    const body = await response.text()
    expect(body).toContain('@layer redline-default')
    expect(body).toContain('html[data-redline-theme="commando"]')
    expect(body).toContain('.redline-panel')
    expect(body).toContain('redline-nav')
    expect(body).toMatch(/body \{[\s\S]*?font-family: var\(--redline-page-sans\);/)
    expect(body).toContain('@media (prefers-reduced-motion: reduce)')
  })

  it('serves daisyui.css', async () => {
    const { baseUrl } = await startApi()
    const response = await fetch(`${baseUrl}/redline/design/daisyui.css`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/css/)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    const body = await response.text()
    expect(body.length).toBeGreaterThan(0)
  })

  it('serves tailwind.js', async () => {
    const { baseUrl } = await startApi()
    const response = await fetch(`${baseUrl}/redline/design/tailwind.js`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/javascript/)
  })

  it('serves a mermaid dist chunk', async () => {
    const { baseUrl } = await startApi()
    const response = await fetch(`${baseUrl}/redline/design/mermaid/mermaid.esm.min.mjs`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/javascript/)
  })

  it('blocks traversal under the mermaid dist tree', async () => {
    const { baseUrl } = await startApi()
    const response = await rawGet(baseUrl, '/redline/design/mermaid/../../package.json')
    expect(response.status).toBe(404)
  })

  it('serves the redline sdk placeholder', async () => {
    const { baseUrl } = await startApi()
    const response = await fetch(`${baseUrl}/redline/sdk.js`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/javascript/)
  })

  it('404s unknown static paths and 405s wrong methods', async () => {
    const { baseUrl } = await startApi()
    const notFound = await fetch(`${baseUrl}/redline/nope`)
    expect(notFound.status).toBe(404)
    const wrongMethod = await fetch(`${baseUrl}/redline/sdk.js`, { method: 'POST' })
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('GET')
  })
})

describe('RedlineApi artifact routes', () => {
  it('registers, serves, and unregisters an artifact directory with agent auth', async () => {
    const { baseUrl } = await startApi()
    const dir = await artifactDir()

    const registerResponse = await post(baseUrl, '/api/redline/artifacts', { dir }, agentAuth)
    expect(registerResponse.status).toBe(201)
    const registered = await registerResponse.json() as { ok: boolean; id: string; url: string }
    expect(registered.ok).toBe(true)
    expect(registered.url).toBe(`${REDLINE_BASE_URL}/redline/artifacts/${registered.id}/`)

    const fileResponse = await fetch(`${baseUrl}/redline/artifacts/${registered.id}/index.html`)
    expect(fileResponse.status).toBe(200)
    expect(fileResponse.headers.get('content-type')).toMatch(/^text\/html/)

    const deleteResponse = await fetch(`${baseUrl}/api/redline/artifacts/${registered.id}`, {
      method: 'DELETE',
      headers: agentAuth,
    })
    expect(deleteResponse.status).toBe(200)
    expect(await deleteResponse.json()).toEqual({ ok: true })

    const afterDelete = await fetch(`${baseUrl}/redline/artifacts/${registered.id}/index.html`)
    expect(afterDelete.status).toBe(404)
    expect((await afterDelete.json() as { error: string }).error).toMatch(/^Commando no longer has this folder/)
  })

  it('backs up a temporary folder registered with keep, and serves the backup once the folder is gone', async () => {
    const temp = await artifactDir(), home = await artifactDir()
    const registered: string[] = []
    const { baseUrl } = await startApi({ home, tempRoots: [temp] }, (id) => registered.push(id))
    const dir = join(temp, 'deck')
    await mkdir(dir)
    await writeFile(join(dir, 'index.html'), '<h1>kept</h1>')

    const kept = await (await post(baseUrl, '/api/redline/artifacts', { dir, keep: true }, agentAuth)).json() as { id: string; backup: string }
    expect(kept.backup.startsWith(join(await realpath(home), '.commando', 'deck-backups') + '/')).toBe(true)
    expect(registered).toEqual([kept.id])
    await rm(dir, { recursive: true, force: true })
    expect(await (await fetch(`${baseUrl}/redline/artifacts/${kept.id}/index.html`)).text()).toBe('<h1>kept</h1>')

    // Without keep, nothing is backed up; keep must be a boolean.
    const other = join(temp, 'other')
    await mkdir(other)
    const plain = await (await post(baseUrl, '/api/redline/artifacts', { dir: other }, agentAuth)).json() as Record<string, unknown>
    expect(plain.backup).toBeUndefined()
    expect((await post(baseUrl, '/api/redline/artifacts', { dir: other, keep: 'yes' }, agentAuth)).status).toBe(400)
  })

  it('says a registered folder is gone with 410, and a missing file in a live folder with 404', async () => {
    const { baseUrl } = await startApi()
    const dir = await artifactDir()
    const { id } = await (await post(baseUrl, '/api/redline/artifacts', { dir }, agentAuth)).json() as { id: string }
    expect((await fetch(`${baseUrl}/redline/artifacts/${id}/missing.html`)).status).toBe(404)
    await rm(dir, { recursive: true, force: true })
    const gone = await fetch(`${baseUrl}/redline/artifacts/${id}/index.html`)
    expect(gone.status).toBe(410)
    expect((await gone.json() as { error: string }).error).toContain('This folder no longer exists')
  })

  it('rejects registration without auth or with a bad token', async () => {
    const { baseUrl } = await startApi()
    const dir = await artifactDir()

    const noAuth = await post(baseUrl, '/api/redline/artifacts', { dir })
    expect(noAuth.status).toBe(401)

    const badToken = await post(baseUrl, '/api/redline/artifacts', { dir }, {
      Authorization: 'Bearer wrong-token-that-is-long-enough-to-check',
    })
    expect(badToken.status).toBe(401)
  })

  it('makes daemon loopback URLs root-relative only for a reader on another host name', async () => {
    const { baseUrl, artifacts } = await startApi()
    const dir = await artifactDir()
    const page = '<script src="http://127.0.0.1:4310/redline/sdk.js"></script><p>http://127.0.0.1:4310/</p>'
    await writeFile(join(dir, 'page.html'), page)
    const { id } = artifacts.register(dir)
    const read = (host: string) => new Promise<string>((resolve, reject) => {
      const target = new URL(`${baseUrl}/redline/artifacts/${id}/page.html`)
      const request = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname, headers: { host } }, (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => { body += chunk })
        response.on('end', () => resolve(body))
      })
      request.on('error', reject)
      request.end()
    })
    expect(await read('127.0.0.1:4310')).toBe(page)
    expect(await read('studio.tail-1a2b.ts.net:4310'))
      .toBe('<script src="/redline/sdk.js"></script><p>http://127.0.0.1:4310/</p>')
  })

  it('rejects a non-absolute dir', async () => {
    const { baseUrl } = await startApi()
    const response = await post(baseUrl, '/api/redline/artifacts', { dir: 'relative' }, agentAuth)
    expect(response.status).toBe(400)
  })
})

describe('rewriteDaemonLoopbackUrls', () => {
  it('rewrites src and href attributes that point at this daemon on any loopback name', () => {
    expect(rewriteDaemonLoopbackUrls(
      `<link href='http://localhost:4310/redline/design/x.css'><img SRC = "http://[::1]:4310/a.png">`,
      'http://127.0.0.1:4310',
    )).toBe(`<link href='/redline/design/x.css'><img SRC = "/a.png">`)
  })

  it('leaves other ports, other hosts and plain text alone', () => {
    const html = '<script src="http://127.0.0.1:5173/x.js"></script><a href="https://example.com/">x</a> http://127.0.0.1:4310/y'
    expect(rewriteDaemonLoopbackUrls(html, 'http://127.0.0.1:4310')).toBe(html)
  })
})
