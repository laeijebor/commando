import { AskBriefer } from './ask-briefer.js'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionBrief } from '../shared/protocol.js'
import { SessionBriefApi } from './session-brief-api.js'
import { SessionBriefStore } from './session-briefs.js'
import { PaneScreenshotRegistry } from './pane-screenshots.js'

const token = 'session-brief-hook-token-that-is-at-least-32-characters'
let server: Server
let baseUrl: string
let directory: string
let changes: SessionBrief[]
let completed: string[]
let store: SessionBriefStore
let askBriefer: AskBriefer

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'commando-session-brief-api-'))
  store = new SessionBriefStore(join(directory, 'briefs.json'))
  changes = []
  completed = []
  askBriefer = new AskBriefer({ path: join(directory, 'ask-settings.json'), storePath: join(directory, 'ask-store.json'),
    getBrief: (id) => store.get(id), items: () => [], cwd: () => directory, run: vi.fn(async () => { throw new Error('Unexpected model call') }) })
  await askBriefer.update({ mode: 'off' })
  const api = new SessionBriefApi({
    attachBrief: (paneId, ask, brief) => askBriefer.attach(paneId, ask, brief),
    token,
    store,
    screenshots: new PaneScreenshotRegistry({ statePath: join(directory, 'screenshots.json'), now: () => 123 }),
    paneTarget: (paneId) => paneId === '%1'
      ? { sessionId: '$1', sessionName: 'commando' }
      : null,
    onChange: (brief) => changes.push(brief),
    onComplete: (paneId) => completed.push(paneId),
    now: () => 123,
  })
  server = createServer((request, response) => {
    void api.handle(request, response, new URL(request.url ?? '/', 'http://127.0.0.1'))
      .then((handled) => {
        if (!handled) {
          response.statusCode = 404
          response.end()
        }
      })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Test server did not bind')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  vi.restoreAllMocks()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  await rm(directory, { recursive: true, force: true })
})

function post(body: unknown, options: { token?: string; paneId?: string } = {}) {
  return fetch(`${baseUrl}/api/session-brief`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${options.token ?? token}`,
      'Content-Type': 'application/json',
      'X-Commando-Pane': options.paneId ?? '%1',
    },
    body: JSON.stringify(body),
  })
}

describe('SessionBriefApi', () => {
  it('normalises a title-only patch and records agent authorship', async () => {
    const response = await post({ title: '  Stable  conversation\n titles  ' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ brief: { title: 'Stable conversation titles', titleSource: 'agent' } })
  })

  it.each([null, 3, '', 'ab', 'a'.repeat(81), 'bad\u0000title'])('rejects invalid titles (%s)', async (title) => {
    const response = await post({ title })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'title is invalid' })
  })

  it('treats state complete as the agent declaring the work finished', async () => {
    const response = await post({ state: 'complete' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, brief: null })
    expect(completed).toEqual(['%1'])
    expect(changes).toEqual([])
  })

  it('does not declare the work complete when the rest of the patch fails', async () => {
    vi.spyOn(store, 'applyAgentPatch').mockRejectedValueOnce(new Error('disk full'))
    const response = await post({ state: 'complete', headline: 'All PRs open' })

    expect(response.status).toBe(500)
    expect(completed).toEqual([])
  })

  it('records the rest of a patch sent with state complete', async () => {
    const response = await post({ state: 'complete', headline: 'All PRs open' })

    expect(response.status).toBe(200)
    const body = await response.json() as { brief: SessionBrief }
    expect(body.brief).toMatchObject({ headline: 'All PRs open', state: 'working' })
    expect(completed).toEqual(['%1'])
  })

  it('records a bounded agent-authored update for the source pane', async () => {
    const response = await post({
      headline: 'Dry run verified',
      recapMarkdown: 'Validated the **footer capsule**.',
      next: 'Review screenshots',
      update: { kind: 'check', text: 'All checks passed', detail: 'typecheck and Vitest' },
    })

    expect(response.status).toBe(200)
    const body = await response.json() as { brief: SessionBrief }
    expect(body.brief).toMatchObject({
      paneId: '%1',
      sessionId: '$1',
      sessionName: 'commando',
      headline: 'Dry run verified',
      headlineSource: 'agent',
      recapMarkdown: 'Validated the **footer capsule**.',
      next: 'Review screenshots',
      updatedAt: 123,
    })
    expect(body.brief.updates[0]).toMatchObject({ paneId: '%1', kind: 'check', source: 'agent' })
    expect(store.get('%1')).toEqual(body.brief)
    expect(changes).toEqual([body.brief])
  })

  it('rejects unauthorized, unknown-pane, and malformed updates', async () => {
    await expect(post({ headline: 'No' }, { token: 'wrong' })).resolves.toMatchObject({ status: 401 })
    await expect(post({ headline: 'No' }, { paneId: '%99' })).resolves.toMatchObject({ status: 404 })
    await expect(post({ update: { kind: 'script', text: 'No' } })).resolves.toMatchObject({ status: 400 })
    await expect(post({ recapMarkdown: 'x'.repeat(2_001) })).resolves.toMatchObject({ status: 400 })
    expect(changes).toHaveLength(0)
  })

  it('publishes an absolute screenshot directory and rejects relative or missing paths', async () => {
    const shots = join(await realpath(directory), 'shots')
    await mkdir(shots)
    await writeFile(join(shots, 'one.png'), 'png')

    const response = await post({ screenshots: { dir: shots } })
    expect(response.status).toBe(200)
    const body = await response.json() as { brief: SessionBrief }
    expect(body.brief.screenshots?.[0]).toMatchObject({ dir: shots, topic: 'shots', imageCount: 1 })
    expect(body.brief.updates[0]).toMatchObject({
      kind: 'screenshots',
      screenshotFolderId: body.brief.screenshots?.[0]?.id,
      source: 'agent',
      text: 'Published shots · 1 images',
    })

    await expect(post({ screenshots: { dir: 'relative/shots' } })).resolves.toMatchObject({ status: 400 })
    await expect(post({ screenshots: { dir: join(directory, 'missing') } })).resolves.toMatchObject({ status: 400 })
  })

  it('tells the agent about a dismissed ask once, lists asks, and says when a dismissed question stays dismissed', async () => {
    const push = { key: 'push', question: 'Push now?', options: ['Yes', 'No'] }
    await post({ ask: push })
    await post({ ask: { key: 'later', question: 'Rebase later?', options: [] } })
    await store.dismissAsk('%1', 'push', undefined, 100)
    const notice = 'The user dismissed your question "Push now?" (key push) without answering; don\'t ask it again unless it becomes necessary.'
    const first = await (await post({ headline: 'Working' })).json()
    expect(first.notices).toEqual([notice])
    expect(await (await post({ headline: 'Still working' })).json()).not.toHaveProperty('notices')

    const raisedAgain = await (await post({ ask: push })).json()
    expect(raisedAgain.brief.asks.map((ask: { key: string }) => ask.key)).toEqual(['later'])
    expect(raisedAgain.notices).toEqual(['Not pinned: the user already dismissed "Push now?" (key push). Reword the question to ask again.'])

    const asks = await fetch(`${baseUrl}/api/session-brief/asks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Commando-Pane': '%1' },
      body: '{}',
    })
    expect(await asks.json()).toEqual({
      ok: true,
      asks: [{ key: 'later', question: 'Rebase later?' }],
      dismissed: [{ key: 'push', question: 'Push now?', dismissedAt: 100 }],
      notices: [],
    })
  })

  it('reports a new dismissal through the asks endpoint and requires the hook token there too', async () => {
    await post({ ask: { key: 'push', question: 'Push now?', options: [] } })
    await store.dismissAsk('%1', 'push', undefined, 100)
    const read = (bearer: string) => fetch(`${baseUrl}/api/session-brief/asks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'X-Commando-Pane': '%1' },
      body: '{}',
    })
    expect((await read('wrong-token-that-is-long-enough-to-check')).status).toBe(401)
    expect((await (await read(token)).json()).notices).toHaveLength(1)
    expect((await (await read(token)).json()).notices).toEqual([])
  })
})


describe('agent-attached ask briefs', () => {
  const content = { lede: 'Continue?', why: 'It blocks saving.', options: [{ option: 'Yes', effect: 'Save it' }], checks: [], gaps: [], timeline: [], sources: [], author: { kind: 'model', provider: 'claude', model: 'spoofed' }, questionHash: 'spoofed', createdAt: 9 }
  it('stores validated attachments as agent-authored with a server-computed hash', async () => {
    const result = await post({ ask: { key: 'decision', question: 'Continue?', options: ['Yes'], brief: content } })
    expect(result.status).toBe(200)
    const decorated = await askBriefer.decorate(store.get('%1')!)
    expect(decorated.asks?.[0]?.brief).toMatchObject({ state: 'ready', brief: { author: { kind: 'agent' } } })
    if (decorated.asks?.[0]?.brief?.state === 'ready') expect(decorated.asks[0].brief.brief.questionHash).not.toBe('spoofed')
  })
  it.each([{ lede: 'Incomplete' }, { ...content, options: [] }, { ...content, lede: 'bad\u0000' }])('rejects invalid attachments before raising the ask %#', async (brief) => {
    const result = await post({ ask: { key: 'decision', question: 'Continue?', options: ['Yes'], brief } })
    expect(result.status).toBe(400)
    expect(await result.json()).toMatchObject({ error: expect.stringContaining('ask.brief is invalid') })
    expect(store.get('%1')?.asks).toBeUndefined()
  })
})
