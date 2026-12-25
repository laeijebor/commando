import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ControlStatus } from '../../shared/control.js'
import { ControlApi } from './api.js'
import { ControlFiles } from './files.js'
import type { ControlHub } from './hub.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function setup(options: { enabled?: boolean; maxBytes?: number; owner?: boolean; trusted?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'commando-control-files-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const downloads = join(root, 'Downloads')
  await mkdir(downloads)
  let status: ControlStatus = { supported: true, enabled: options.enabled ?? true, helper: { installed: true, running: true, version: '1' }, permissions: null, session: null }
  const hub = {
    status: () => status,
    setEnabled: vi.fn((enabled: boolean) => { status = { ...status, enabled } }),
    disconnect: vi.fn(),
    requestPermission: vi.fn(async () => {}),
  }
  const api = new ControlApi({
    hub: hub as unknown as ControlHub, files: new ControlFiles({ directory: downloads, maxBytes: options.maxBytes }),
    ownerAuthorized: async () => options.owner ?? true, trustedMutation: () => options.trusted ?? true,
  })
  const server = createServer((request, response) => {
    void api.handle(request, response, new URL(request.url ?? '/', 'http://127.0.0.1')).then((handled) => { if (!handled) { response.writeHead(418); response.end() } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
  const port = (server.address() as AddressInfo).port
  const call = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}/api/control/${path}`, init)
  const json = (path: string, method: string, value: unknown) => call(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })
  const upload = async (name: string, body: BodyInit) => {
    const response = await call(`files?name=${encodeURIComponent(name)}`, { method: 'POST', body })
    return { status: response.status, body: await response.json() as { name?: string; size?: number; error?: string } }
  }
  /** Sends the path as written; `fetch` would tidy away `..` before it left. */
  const raw = (path: string) => new Promise<number | undefined>((resolve, reject) => {
    httpRequest({ port, host: '127.0.0.1', path: `/api/control/${path}` }, (response) => { response.resume(); resolve(response.statusCode) }).on('error', reject).end()
  })
  return { root, downloads, port, hub, call, json, upload, raw }
}

describe('status and settings', () => {
  it('reports status, changes the setting, asks for permissions and disconnects', async () => {
    const { call, json, hub } = await setup()
    expect(await (await call('status')).json()).toMatchObject({ supported: true, enabled: true })
    expect((await json('permissions', 'POST', { kind: 'accessibility' })).status).toBe(200)
    expect(hub.requestPermission).toHaveBeenCalledWith('accessibility')
    expect(await (await json('settings', 'PATCH', { enabled: false })).json()).toMatchObject({ enabled: false })
    expect(hub.setEnabled).toHaveBeenCalledWith(false)
    expect((await json('disconnect', 'POST', {})).status).toBe(200)
    expect(hub.disconnect).toHaveBeenCalledOnce()
  })

  it('refuses bad input and unknown routes, and passes on why the helper could not ask', async () => {
    const { call, json, hub } = await setup()
    expect((await json('settings', 'PATCH', { enabled: 'yes' })).status).toBe(400)
    expect((await json('permissions', 'POST', { kind: 'camera' })).status).toBe(400)
    expect((await call('status', { method: 'POST' })).status).toBe(404)
    expect((await call('nope')).status).toBe(404)
    hub.requestPermission.mockRejectedValueOnce(new Error('The remote control app is not installed on this Mac.'))
    const failed = await json('permissions', 'POST', { kind: 'accessibility' })
    expect([failed.status, await failed.json()]).toEqual([503, { error: 'The remote control app is not installed on this Mac.' }])
  })

  it('lets only the owner change the setting, and no other page change anything', async () => {
    const device = await setup({ owner: false })
    expect((await device.json('settings', 'PATCH', { enabled: true })).status).toBe(403)
    expect(device.hub.setEnabled).not.toHaveBeenCalled()
    expect((await device.json('permissions', 'POST', { kind: 'accessibility' })).status).toBe(403)
    expect(device.hub.requestPermission).not.toHaveBeenCalled()
    expect((await device.json('disconnect', 'POST', {})).status).toBe(200)
    const page = await setup({ trusted: false })
    for (const [path, method] of [['settings', 'PATCH'], ['permissions', 'POST'], ['disconnect', 'POST'], ['files?name=a', 'POST']]) {
      expect((await page.json(path, method, {})).status, path).toBe(403)
    }
    expect((await page.call('status')).status).toBe(200)
    expect(await readdir(page.downloads)).toEqual([])
  })
})

describe('files', () => {
  it('saves uploads under the first free name', async () => {
    const { upload, downloads } = await setup()
    expect(await upload('Report.final.pdf', 'one')).toEqual({ status: 201, body: { name: 'Report.final.pdf', size: 3 } })
    expect((await upload('Report.final.pdf', 'two')).body.name).toBe('Report.final 2.pdf')
    expect((await upload('Report.final.pdf', 'three')).body.name).toBe('Report.final 3.pdf')
    expect((await upload('empty', '')).body).toEqual({ name: 'empty', size: 0 })
    expect((await upload('empty', '')).body.name).toBe('empty 2')
    expect(await readFile(join(downloads, 'Report.final.pdf'), 'utf8')).toBe('one')
    expect(await readFile(join(downloads, 'Report.final 2.pdf'), 'utf8')).toBe('two')
    // Simultaneous uploads of one name all survive.
    const names = (await Promise.all(Array.from({ length: 6 }, (_, index) => upload('photo.heic', `photo ${index}`)))).map(({ body }) => body.name)
    expect(new Set(names).size).toBe(6)
    expect((await readdir(downloads)).filter((name) => name.startsWith('.'))).toEqual([])
  })

  it('keeps names inside Downloads, visible and short enough', async () => {
    const { upload, downloads, root } = await setup()
    const saved = async (name: string) => (await upload(name, 'x')).body.name
    expect(await saved('../../escape.txt')).toBe('-..-escape.txt')
    expect(await saved('/etc/passwd')).toBe('-etc-passwd')
    expect(await saved('.hidden')).toBe('hidden')
    expect(await saved('a:b\u0000\n.txt')).toBe('a-b.txt')
    expect(await saved('..')).toBe('File')
    expect(await saved('')).toBe('File 2')
    const long = await saved(`${'é😀'.repeat(100)}.jpeg`)
    expect(Buffer.byteLength(long!)).toBeLessThanOrEqual(255)
    expect(long).toMatch(/\.jpeg$/)
    const second = await saved(`${'é😀'.repeat(100)}.jpeg`)
    expect(Buffer.byteLength(second!)).toBeLessThanOrEqual(255)
    expect(second).toMatch(/ 2\.jpeg$/)
    expect(await readdir(root)).toEqual(['Downloads'])
    expect(await readdir(downloads)).toHaveLength(8)
  })

  it('refuses a file over the limit, announced or not, and leaves nothing behind', async () => {
    const { upload, port, downloads } = await setup({ maxBytes: 1024 })
    expect((await upload('big.bin', new Uint8Array(1025))).status).toBe(413)
    // Without an announced length it has to be counted; the connection ends while the phone is still sending.
    const status = await new Promise<number | undefined>((resolve) => {
      const request = httpRequest({ port, host: '127.0.0.1', method: 'POST', path: '/api/control/files?name=stream.bin' }, (response) => { response.resume(); resolve(response.statusCode) })
      const sending = setInterval(() => request.write(Buffer.alloc(600)), 5)
      request.on('close', () => clearInterval(sending)).on('error', () => {})
    })
    expect(status).toBe(413)
    expect((await upload('fits.bin', new Uint8Array(1024))).status).toBe(201)
    expect(await readdir(downloads)).toEqual(['fits.bin'])
  })

  it('removes the partial file when the phone stops part-way', async () => {
    const { port, downloads } = await setup()
    const request = httpRequest({ port, host: '127.0.0.1', method: 'POST', path: '/api/control/files?name=movie.mov', headers: { 'Content-Length': 1_000_000 } })
    request.on('error', () => {})
    request.write(Buffer.alloc(100_000))
    await vi.waitFor(async () => expect(await readdir(downloads)).toEqual([expect.stringMatching(/^\.commando-.*\.part$/)]), { timeout: 5_000 })
    request.destroy()
    await vi.waitFor(async () => expect(await readdir(downloads)).toEqual([]), { timeout: 5_000 })
  })

  it('lists the 50 newest files, without folders, links, hidden and unfinished ones', async () => {
    const { call, downloads, root } = await setup()
    await writeFile(join(root, 'secret'), 'secret')
    await symlink(join(root, 'secret'), join(downloads, 'link.txt'))
    await mkdir(join(downloads, 'Folder'))
    for (const name of ['.DS_Store', 'film.mp4.crdownload', 'film.part', 'a.download']) await writeFile(join(downloads, name), '')
    for (let index = 0; index < 55; index++) {
      const path = join(downloads, `file ${index}.txt`)
      await writeFile(path, 'x'.repeat(index))
      await utimes(path, 1_700_000_000 + index, 1_700_000_000 + index)
    }
    const { files } = await (await call('files')).json() as { files: Array<{ name: string; size: number; modifiedAt: number }> }
    expect(files).toHaveLength(50)
    expect(files[0]).toEqual({ name: 'file 54.txt', size: 54, modifiedAt: 1_700_000_054_000 })
    expect(files.at(-1)?.name).toBe('file 5.txt')
  })

  it('streams a file back with its type and name', async () => {
    const { call, downloads } = await setup()
    const name = "Ünïcode 100% \"it's\".pdf"
    const bytes = Buffer.alloc(3 * 1024 * 1024, 7)
    await writeFile(join(downloads, name), bytes)
    const response = await call(`files/${encodeURIComponent(name)}`)
    expect(response.status).toBe(200)
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'application/pdf', 'content-length': String(bytes.length), 'x-content-type-options': 'nosniff',
      'content-disposition': `attachment; filename="_n_code 100_ _it's_.pdf"; filename*=UTF-8''%C3%9Cn%C3%AFcode%20100%25%20%22it%27s%22.pdf`,
    })
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true)
    await writeFile(join(downloads, 'none.xyz'), '')
    const empty = await call('files/none.xyz')
    expect([empty.status, empty.headers.get('content-type'), await empty.text()]).toEqual([200, 'application/octet-stream', ''])
    expect((await call(`files/${encodeURIComponent(name)}`, { method: 'DELETE' })).status).toBe(405)
  })

  it('serves nothing outside Downloads', async () => {
    const { raw, downloads, root } = await setup()
    await writeFile(join(root, 'secret'), 'secret')
    await symlink(join(root, 'secret'), join(downloads, 'link.txt'))
    await symlink(root, join(downloads, 'up'))
    await mkdir(join(downloads, 'Folder'))
    await writeFile(join(downloads, 'Folder', 'inner.txt'), 'inner')
    await writeFile(join(downloads, '.hidden'), 'hidden')
    for (const path of ['link.txt', '..%2Fsecret', 'up%2Fsecret', 'up/secret', 'Folder', 'Folder%2Finner.txt', '%2e%2e', '.hidden', 'a%00b', '%zz', 'missing.txt', '']) {
      expect(await raw(`files/${path}`), path).toBe(404)
    }
  })

  it('goes quiet while remote control is off', async () => {
    const { call, json, hub, upload, downloads } = await setup({ enabled: false })
    expect((await json('permissions', 'POST', { kind: 'accessibility' })).status).toBe(403)
    expect(hub.requestPermission).not.toHaveBeenCalled()
    await writeFile(join(downloads, 'a.txt'), 'a')
    expect((await call('files')).status).toBe(403)
    expect((await call('files/a.txt')).status).toBe(403)
    expect((await upload('b.txt', 'b')).body).toEqual({ error: 'Remote control is turned off on the Mac' })
    expect(await readdir(downloads)).toEqual(['a.txt'])
  })

  it('answers a file cut short while it is sent by ending the connection, not by hanging', async () => {
    const { call, downloads } = await setup()
    const path = join(downloads, 'growing.bin')
    await writeFile(path, Buffer.alloc(64 * 1024 * 1024))
    const response = await call('files/growing.bin')
    await truncate(path, 1024)
    await expect(response.arrayBuffer()).rejects.toThrow()
  })
})
