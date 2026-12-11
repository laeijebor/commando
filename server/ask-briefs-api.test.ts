import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionBrief, SessionAsk } from '../shared/protocol.js'
import { askBriefUrl } from '../shared/ask-briefs.js'
import type { AskBrief } from '../shared/ask-briefs.js'
import { AskBriefer } from './ask-briefer.js'
import { handleAskBriefPage, handleAskBriefsApi, renderAskBrief } from './ask-briefs-api.js'

let dir: string, briefer: AskBriefer
const base = 'http://localhost'
const ask: SessionAsk = { key: 'test', question: '<script>bad()</script>', options: ['<Yes>', 'No'], askedAt: 1, recommend: 0 }
const stored = { paneId: '%1', asks: [ask] } as SessionBrief
const content = { lede: '<img src=x onerror=bad()>', why: '<unsafe>', options: [{ option: '<Yes>', effect: '<Go>', undo: '<Revert>' }, { option: 'No', effect: 'Wait' }], change: '<script>', checks: ['<check>'], gaps: ['<gap>'], timeline: [{ ref: '<turn 1>', text: '<start>' }], sources: [{ kind: 'file', label: '<source>', ref: 'javascript:bad()' }], recommendation: 'Choose <Yes>' }
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ask-brief-api-'))
  briefer = new AskBriefer({ path: join(dir, 'settings.json'), storePath: join(dir, 'store.json'), getBrief: (id) => id === '%1' ? stored : undefined, items: () => [], cwd: () => dir, run: vi.fn(async () => JSON.stringify(content)) })
  await briefer.update({ mode: 'off' }); await briefer.start()
})
afterEach(async () => { await briefer.stop(); await briefer.idle(); await rm(dir, { recursive: true, force: true }) })

/** In-memory routing harness: no listener, cookies or bearer token. */
async function request(target: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}, ownerAuthorized = true): Promise<Response> {
  const req = Object.assign(Readable.from(options.body ? [options.body] : []), {
    method: options.method ?? 'GET',
    headers: Object.fromEntries(Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value])),
  }) as IncomingMessage
  let status = 200, headers = {}, text = '', sent = false
  const res = {
    get headersSent() { return sent },
    writeHead(code: number, values: Record<string, string>) { status = code; headers = values; sent = true; return this },
    end(value = '') { text = value; return this },
  } as unknown as ServerResponse
  const url = new URL(target)
  if (!(await handleAskBriefPage(req, res, url, briefer))) {
    if (!ownerAuthorized) return new Response('Unauthorized', { status: 401 })
    if (!(await handleAskBriefsApi(req, res, url, briefer))) return new Response('Not found', { status: 404 })
  }
  return new Response(text, { status, headers })
}

const put = (value: unknown) => request(`${base}/api/ask-briefs`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })
it('GET/PUT returns settings/status and persists partial updates', async () => {
  expect(await (await request(`${base}/api/ask-briefs`)).json()).toMatchObject({ settings: { mode: 'off', model: { provider: 'codex', model: 'gpt-6.2-sol' } }, status: { state: 'available' }, briefsToday: 0 })
  const result = await put({ sources: { prs: false }, maxAutoPerDay: 5 })
  expect(result.status).toBe(200); expect(await result.json()).toMatchObject({ settings: { sources: { transcript: true, prs: false, files: true }, maxAutoPerDay: 5 } })
})
it.each([{ mode: 'bad' }, { mode: null }, { model: { provider: 'other', model: 'bad' } }, { model: { provider: 'codex', model: 'bad model' } }, { sources: { prs: 1 } }, { sources: { bad: true } }, { maxAutoPerDay: -1 }, { maxAutoPerDay: 1.2 }, { maxAutoPerDay: null }, { extra: true }, []])('rejects settings %#', async (value) => {
  expect((await put(value)).status).toBe(400)
})
it('rejects invalid content types, write targets and unsupported methods', async () => {
  expect((await request(`${base}/api/ask-briefs`, { method: 'PUT', body: '{}' })).status).toBe(400)
  expect((await request(`${base}/api/ask-briefs`, { method: 'DELETE' })).status).toBe(405)
  expect((await request(`${base}/api/ask-briefs/write`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paneId: '%2', key: 'missing' }) })).status).toBe(400)
})
it('explicit write works in off mode with zero cap and retry returns available status', async () => {
  await put({ maxAutoPerDay: 0 })
  const response = await request(`${base}/api/ask-briefs/write`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paneId: '%1', key: 'test' }) })
  expect(response.status).toBe(202); await briefer.idle()
  expect((await briefer.decorate(stored)).asks![0]!.brief?.state).toBe('ready')
  expect(await (await request(`${base}/api/ask-briefs/retry`, { method: 'POST' })).json()).toMatchObject({ status: { state: 'available' } })
})
it('serves escaped self-contained read-only HTML and 404 without a ready brief', async () => {
  expect((await request(`${base}/ask-briefs/${'a'.repeat(22)}`)).status).toBe(404)
  await briefer.attach('%1', ask, content)
  const pageId = briefer.decorate(stored).asks![0]!.brief!.pageId!
  const url = `${base}${askBriefUrl(pageId)}`
  const response = await request(url, {}, false); expect(response.status).toBe(200)
  const html = await response.text()
  expect(html).toContain('&lt;img src=x onerror=bad()&gt;'); expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;')
  expect(html).toContain('&lt;Yes&gt; ★'); expect(html).toContain('Not in the conversation'); expect(html).toContain('Written by the asking agent')
  for (const heading of ['How we got here', 'Worth checking', 'Sources']) expect(html).toContain(`<h2>${heading}</h2>`)
  expect(html).not.toMatch(/<script|<img|<button|href="javascript:/)
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect((await request(`${base}/ask-briefs/${'b'.repeat(22)}`)).status).toBe(404)
})

it('serves the page without owner auth while settings and generation require owner auth', async () => {
  await briefer.attach('%1', ask, content)
  const pageId = briefer.decorate(stored).asks![0]!.brief!.pageId!
  expect((await request(`${base}${askBriefUrl(pageId)}`, {}, false)).status).toBe(200)
  for (const [path, method] of [['/api/ask-briefs', 'GET'], ['/api/ask-briefs', 'PUT'], ['/api/ask-briefs/retry', 'POST'], ['/api/ask-briefs/write', 'POST']]) {
    expect((await request(`${base}${path}`, { method }, false)).status).toBe(401)
  }
})
it('mounts only the read-only page before the production owner-auth gate', async () => {
  const source = await readFile(new URL('./index.ts', import.meta.url), 'utf8')
  const listener = source.slice(source.indexOf('  const requestListener ='))
  const redline = listener.indexOf('await redlineApi.handle(')
  const page = listener.indexOf('await handleAskBriefPage(')
  const gate = listener.indexOf("if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/sims/'))")
  const authorization = listener.indexOf('await requestIsAuthorized(', gate)
  const api = listener.indexOf('await handleAskBriefsApi(')
  expect(redline).toBeGreaterThan(-1)
  expect(page).toBeGreaterThan(redline)
  expect(gate).toBeGreaterThan(page)
  expect(authorization).toBeGreaterThan(gate)
  expect(api).toBeGreaterThan(authorization)
})

function render(overrides: Partial<AskBrief> = {}): string {
  return renderAskBrief(ask, {
    ...content, sources: [], author: { kind: 'model', provider: 'codex', model: 'gpt-6.2-sol' },
    questionHash: 'hash', createdAt: new Date(2026, 11, 11, 12, 23).getTime(), ...overrides,
  })
}

it('omits empty optional sections while retaining the question and options', () => {
  const html = render({ timeline: [], checks: [], gaps: [], sources: [] })
  for (const heading of ['How we got here', 'Worth checking', 'Not in the conversation', 'Sources']) expect(html).not.toContain(`<h2>${heading}</h2>`)
  expect(html).toContain("Why you're being asked")
  expect(html).toContain('Your options')
})

it.each([
  ['gpt-6.2-sol', 'Sol 6.2'], ['gpt-6.1-sol', 'Sol 6.1'], ['gpt-6-luna', 'Luna 6'],
  ['claude-sonnet-4', 'claude-sonnet-4'], ['<model>', '&lt;model&gt;'],
])('formats %s authorship and the daemon local time readably', (model, label) => {
  const html = render({ author: { kind: 'model', provider: 'codex', model } })
  expect(html).toContain(`<footer>Written by ${label} · 11 Dec, 12:23</footer>`)
  expect(html).not.toContain(new Date(2026, 11, 11, 12, 23).toISOString())
})

it('attributes agent-authored briefs with the same readable local time', () => {
  expect(render({ author: { kind: 'agent' } })).toContain('<footer>Written by the asking agent · 11 Dec, 12:23</footer>')
})

it.each([
  ['PR #304', '#304', 'PR #304'], ['PR #304', '304', 'PR #304'],
  ['docs/adr/0001.md', 'docs/adr/0001.md', 'docs/adr/0001.md'],
  ['PR #304', '#305', 'PR #304 · #305'], ['PR #304', '#30', 'PR #304 · #30'],
  ['Chat', undefined, 'Chat'],
])('avoids redundant source refs for %s / %s', (label, ref, expected) => {
  expect(render({ sources: [{ kind: 'pr', label, ...(ref ? { ref } : {}) }] })).toContain(`<li>${expected}</li>`)
})

it('links HTTPS sources using escaped labels and URLs, without repeating the URL', () => {
  const html = render({ sources: [{ kind: 'pr', label: '<PR #304>', ref: 'https://github.com/example/repo/pull/304?x=1&y=2' }] })
  expect(html).toContain('<li><a href="https://github.com/example/repo/pull/304?x=1&amp;y=2" rel="noopener noreferrer" target="_blank">&lt;PR #304&gt;</a></li>')
  expect(html).not.toContain(' · https:')
  expect(html).not.toContain('<script')
})

it.each(['javascript:alert("x")', 'data:text/html,<script>bad()</script>', 'http://example.com', 'https://'])('keeps non-HTTPS or invalid URL refs inert: %s', (ref) => {
  const html = render({ sources: [{ kind: 'file', label: '<source>', ref }] })
  expect(html).not.toContain('<a ')
  expect(html).toContain('&lt;source&gt; · ')
  expect(html).not.toContain('<script>')
})


it('rejects guessable old pane/key URLs and block-derived write requests', async () => {
  await briefer.attach('%1', ask, content)
  expect((await request(`${base}/ask-briefs/%251/test`, {}, false)).status).toBe(404)
  expect((await request(`${base}/ask-briefs/test`, {}, false)).status).toBe(404)
  const response = await request(`${base}/api/ask-briefs/write`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paneId: '%1', key: 'ui:derived' }) })
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: "Briefs aren't available for this question" })
})
