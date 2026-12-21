import { mkdtemp, readFile, rm, mkdir, writeFile, symlink, rename, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { NameRunner } from './session-namer.js'
import type { BriefCommandRunner } from './ask-briefer.js'
import type { SessionAsk, SessionBrief } from '../shared/protocol.js'
import type { ChatItem } from '../shared/agent-chat.js'
import { askBriefHash } from '../shared/ask-briefs.js'
import { AskBriefer, askBriefPrompt, askTranscript } from './ask-briefer.js'
import { NamingFailure } from './session-namer.js'
import { SessionBriefStore } from './session-briefs.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile), writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename), stat: vi.fn(actual.stat) }
})

const content = (options = ['Yes', 'No']) => ({ lede: 'Approve this?', why: 'It blocks the next step.', options: options.map((option) => ({ option, effect: 'An effect' })), checks: [], gaps: [], timeline: [], sources: [] })
const ask = (key = 'approve'): SessionAsk => ({ key, question: 'Approve?', options: ['Yes', 'No'], askedAt: 100 })
let dir: string
let current: SessionBrief
let now: number
let run: Mock<NameRunner>
let command: Mock<BriefCommandRunner>
let briefer: AskBriefer
function make(overrides: Partial<ConstructorParameters<typeof AskBriefer>[0]> = {}) {
  return new AskBriefer({ path: join(dir, 'settings.json'), storePath: join(dir, 'store.json'), now: () => now,
    run, command, briefs: () => [current], getBrief: (id) => id === '%1' ? current : undefined, items: () => [], cwd: () => dir, log: vi.fn(), ...overrides })
}
async function decorated() { await briefer.sync('%1'); return briefer.decorate(current).asks! }
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ask-briefer-')); now = new Date(2026, 0, 1, 12).getTime()
  current = { paneId: '%1', sessionId: '$1', sessionName: 'test', asks: [ask()], state: 'needs_input', headlineSource: 'agent', headline: '', updates: [], updatedAt: 1 }
  run = vi.fn<NameRunner>(async () => JSON.stringify(content())); command = vi.fn<BriefCommandRunner>(async () => '{}'); briefer = make(); await briefer.start()
})
afterEach(async () => { await briefer.stop(); await briefer.idle(); vi.useRealTimers(); await rm(dir, { recursive: true, force: true }) })

describe('AskBriefer', () => {
  it('keeps a stable re-raise and rewrites changed hashes with previous', async () => {
    await decorated(); await briefer.idle()
    const ready = (await decorated())[0]!.brief
    expect(ready?.state).toBe('ready'); expect(run).toHaveBeenCalledTimes(1)
    current = { ...current, asks: [{ ...ask(), askedAt: 200 }] }; await decorated(); await briefer.idle()
    expect(run).toHaveBeenCalledTimes(1)
    current = { ...current, asks: [{ ...ask(), question: 'Approve now?' }] }
    const writing = (await decorated())[0]!.brief
    expect(writing).toMatchObject({ state: 'writing', previous: ready?.state === 'ready' ? ready.brief : undefined })
    await briefer.idle(); expect(run).toHaveBeenCalledTimes(2)
    expect((await decorated())[0]!.brief).toMatchObject({ state: 'ready', brief: { questionHash: askBriefHash(current.asks![0]!) } })
  })
  it.each(['resolved', 'answered', 'dismissed'])('drops %s asks and persisted records', async () => {
    await decorated(); await briefer.idle(); current = { ...current, asks: [] }; await decorated()
    expect(JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')).entries).toEqual([])
  })
  it.each(['off', 'click'] as const)('does not auto-write in %s but explicit clicks work and retain intent across changes', async (mode) => {
    await briefer.update({ mode, maxAutoPerDay: 0 }); await decorated(); await briefer.idle(); expect(run).not.toHaveBeenCalled()
    await briefer.write('%1', 'approve'); await briefer.idle(); expect(run).toHaveBeenCalledTimes(1)
    current = { ...current, asks: [{ ...ask(), question: 'Changed?' }] }; await decorated(); await briefer.idle()
    expect(run).toHaveBeenCalledTimes(2); expect((await briefer.describe()).briefsToday).toBe(0)
  })
  it('applies the heuristic, cap, local midnight reset and block exclusion', async () => {
    const full = 'The result is saved to disk and can be restored from the original copy.'
    current = { ...current, asks: [{ ...ask('self'), context: full }, ask('thin'), { ...ask('ui:test'), block: { itemId: 'i', component: 'choice' } }, ask('extra'), ask('capped')] }
    await briefer.update({ maxAutoPerDay: 1 }); await decorated(); await briefer.idle()
    expect(run).toHaveBeenCalledTimes(1); expect((await briefer.describe()).briefsToday).toBe(1)
    await briefer.write('%1', 'extra'); await briefer.idle(); expect(run).toHaveBeenCalledTimes(2)
    now += 24 * 60 * 60_000; await decorated(); await briefer.idle()
    expect(run).toHaveBeenCalledTimes(3); expect((await briefer.describe()).briefsToday).toBe(1)
    await briefer.update({ mode: 'all' }); current = { ...current, asks: [...current.asks!, { ...ask('ui:other') }] }; await decorated(); await briefer.idle()
    expect(run).toHaveBeenCalledTimes(3)
  })
  it('all mode briefs self-contained asks', async () => {
    await briefer.update({ mode: 'all' }); current.asks![0]!.context = 'This answer changes only the saved file and can be reverted later.'
    await decorated(); await briefer.idle(); expect(run).toHaveBeenCalledOnce()
  })
  it('stores agent authorship, overrides metadata, survives reload and suppresses auto', async () => {
    await briefer.attach('%1', ask(), { ...content(), author: { kind: 'model' }, questionHash: 'wrong' })
    await decorated(); await briefer.idle(); expect(run).not.toHaveBeenCalled()
    briefer = make(); await briefer.start(); expect((await decorated())[0]!.brief).toMatchObject({ state: 'ready', brief: { author: { kind: 'agent' }, questionHash: askBriefHash(ask()) } })
    await expect(briefer.attach('%1', ask(), { ...content(), options: [] })).rejects.toThrow('options')
  })
  it('fails invalid JSON and rests after consecutive failures; clicks and retry work', async () => {
    run.mockResolvedValue('not json'); await decorated(); await briefer.idle()
    expect((await decorated())[0]!.brief).toMatchObject({ state: 'failed', reason: 'The brief model returned invalid JSON' })
    run.mockRejectedValue(new NamingFailure('hard', 'Not logged in'))
    await briefer.write('%1', 'approve'); await briefer.idle(); expect((await briefer.describe()).status.state).toBe('resting')
    current.asks!.push(ask('paused')); await decorated(); await briefer.idle(); expect(run).toHaveBeenCalledTimes(2)
    run.mockResolvedValue(JSON.stringify(content())); await briefer.write('%1', 'approve'); await briefer.idle()
    expect((await briefer.describe()).status.state).toBe('available')
    await briefer.retry(); expect((await briefer.describe()).status.state).toBe('available')
  })
  it('limits concurrency to two, deduplicates requests, ignores stale completions and removes in-flight asks', async () => {
    const releases: (() => void)[] = []; let active = 0; let max = 0
    run.mockImplementation(() => new Promise<string>((resolve) => { active++; max = Math.max(max, active); releases.push(() => { active--; resolve(JSON.stringify(content())) }) }))
    current.asks = [ask('one'), ask('two'), ask('three')]; await decorated()
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    await briefer.write('%1', 'one'); expect(run).toHaveBeenCalledTimes(2)
    current.asks = [{ ...ask('one'), question: 'Changed?' }, ask('three')]; await decorated()
    releases.splice(0).forEach((release) => release())
    await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0))
    // Both replacement jobs eventually complete; aborted jobs cannot restore the removed ask.
    for (let i = 0; i < 5; i++) { releases.splice(0).forEach((release) => release()); await new Promise((resolve) => setTimeout(resolve, 10)) }
    await briefer.idle(); expect(max).toBeLessThanOrEqual(2)
    expect((await decorated()).map((value) => value.key)).toEqual(['one', 'three'])
    expect((await decorated())[0]!.brief).toMatchObject({ state: 'ready', brief: { questionHash: askBriefHash(current.asks![0]!) } })
  })
  it('gates sources, caps PRs/files, bounds files and excludes symlink escapes', async () => {
    await mkdir(join(dir, 'docs', 'adr'), { recursive: true }); await writeFile(join(dir, 'docs/adr/0001-test.md'), 'Decision content')
    await writeFile(join(dir, 'safe.md'), 'x'.repeat(9000)); await symlink('/etc/hosts', join(dir, 'escape.md'))
    current.asks = [{ ...ask(), question: '#1 #2 #3 #4 ADR 0001 safe.md escape.md' }]
    command.mockResolvedValue(JSON.stringify({ title: 'Title', body: 'b'.repeat(5000) }))
    await decorated(); await briefer.idle(); expect(command).toHaveBeenCalledTimes(3)
    const prompt = run.mock.calls[0]![1] as string
    expect(prompt).toContain('Decision content'); expect(prompt).toContain('File safe.md:'); expect(prompt).not.toContain('File escape.md:')
    expect(prompt).not.toContain('b'.repeat(4001)); expect(prompt).not.toContain('x'.repeat(8001))
    command.mockClear(); run.mockClear(); briefer = make({ githubDisabledReason: () => 'Disabled' }); await briefer.start()
    current.asks = [{ ...ask(), question: 'new #7' }]; await decorated(); await briefer.idle(); expect(command).not.toHaveBeenCalled()
    expect((await decorated())[0]!.brief).toMatchObject({ state: 'ready', brief: { gaps: expect.arrayContaining([expect.stringContaining('GitHub is disabled')]) } })
  })
  it('disables transcript, files and PR commands when sources are off and accepts fenced JSON', async () => {
    const items = vi.fn(() => []); briefer = make({ items }); await briefer.start()
    await briefer.update({ sources: { transcript: false, prs: false, files: false } }); run.mockResolvedValue('```json\n' + JSON.stringify(content()) + '\n```')
    await decorated(); await briefer.idle(); expect(items).not.toHaveBeenCalled(); expect(command).not.toHaveBeenCalled()
    expect((await decorated())[0]!.brief?.state).toBe('ready')
  })
})

it('anchors transcripts, keeps newest first and bounds text', () => {
  const item = (id: string, turnId: string, createdAt: number, kind: 'user_message' | 'assistant_message', text: string): ChatItem => ({ id, turnId, createdAt, updatedAt: createdAt, status: 'completed', kind, text })
  const items = [item('u', 'a', 1, 'user_message', 'First'), item('a', 'a', 2, 'assistant_message', 'Answer'), item('u2', 'b', 200, 'user_message', 'Future')]
  expect(askTranscript(items, ask())).toBe('turn 1 Assistant: Answer\n\nturn 1 User: First')
  expect(askTranscript([item('a', 'a', 1, 'assistant_message', 'x'.repeat(70_000))], ask()).length).toBe(60_000)
  // Raised mid-turn, before that turn's reply: the current request still counts.
  const midTurn = [item('u', 'a', 1, 'user_message', 'First'), item('a', 'a', 2, 'assistant_message', 'Answer'), item('u2', 'b', 50, 'user_message', 'Current request'), item('u3', 'c', 200, 'user_message', 'Later')]
  expect(askTranscript(midTurn, ask())).toBe('turn 2 User: Current request\n\nturn 1 Assistant: Answer\n\nturn 1 User: First')
  // The turn's reply, published after the ask, is still included.
  const replied = [...midTurn.slice(0, 3), item('a2', 'b', 150, 'assistant_message', 'Reply'), midTurn[3]!]
  expect(askTranscript(replied, ask())).toBe('turn 2 Assistant: Reply\n\nturn 2 User: Current request\n\nturn 1 Assistant: Answer\n\nturn 1 User: First')
})


function holdModels() {
  const pending: { resolve: (value: string) => void; reject: (error: Error) => void; signal: AbortSignal }[] = []
  run.mockImplementation((_model, _prompt, _images, signal) => new Promise<string>((resolve, reject) => {
    pending.push({ resolve, reject, signal })
    signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
  }))
  return pending
}

it('keeps agent attachments across concurrent syncs, stale projections and model completion', async () => {
  const pending = holdModels()
  await briefer.sync('%1'); await vi.waitFor(() => expect(pending).toHaveLength(1))
  const stale = structuredClone(current)
  current = { ...current, asks: [{ ...ask(), question: 'A newer question?' }] }
  await Promise.all([briefer.sync('%1'), briefer.attach('%1', current.asks![0]!, content()), briefer.sync('%1')])
  pending.forEach((job) => job.resolve(JSON.stringify(content())))
  await briefer.idle()
  const before = await readFile(join(dir, 'store.json'), 'utf8')
  for (let i = 0; i < 20; i++) expect(briefer.decorate(stale).asks![0]!.brief).toBeUndefined()
  expect(briefer.decorate(current).asks![0]!.brief).toMatchObject({ state: 'ready', brief: { author: { kind: 'agent' } } })
  const projected = briefer.decorate(current).asks![0]!.brief!
  if (projected.state === 'ready') projected.brief.lede = 'Corrupted by a client'
  expect(briefer.decorate(current).asks![0]!.brief).toMatchObject({ state: 'ready', brief: { lede: 'Approve this?' } })
  expect(await readFile(join(dir, 'store.json'), 'utf8')).toBe(before)
})

it('decoration alone never loads, creates entries or schedules work', async () => {
  briefer = make({ storePath: join(dir, 'unloaded-store.json') })
  expect(briefer.decorate(current).asks![0]!.needsContext).toBe(true)
  expect(briefer.decorate(current).asks![0]!.brief).toBeUndefined()
  expect(run).not.toHaveBeenCalled()
  await expect(readFile(join(dir, 'unloaded-store.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('persists random page capabilities for the entry lifetime and revokes them on removal', async () => {
  await briefer.update({ mode: 'off' }); await briefer.attach('%1', ask(), content())
  const pageId = briefer.decorate(current).asks![0]!.brief!.pageId!
  expect(pageId).toMatch(/^[A-Za-z0-9_-]{22}$/)
  current.asks![0]!.askedAt = 200; await briefer.sync('%1')
  expect(briefer.decorate(current).asks![0]!.brief!.pageId).toBe(pageId)
  current.asks![0]!.recommend = 0; await briefer.sync('%1')
  // The old brief no longer answers the question, so its page is neither offered nor served.
  expect(briefer.decorate(current).asks![0]!.brief).toMatchObject({ state: 'failed', previous: { lede: 'Approve this?' } })
  expect(briefer.decorate(current).asks![0]!.brief).not.toHaveProperty('pageId')
  expect(briefer.page(pageId)).toBeUndefined()
  await briefer.attach('%1', current.asks![0]!, content())
  briefer = make(); await briefer.start(); await briefer.load()
  expect(briefer.page(pageId)?.ask.recommend).toBe(0)
  current.asks = []; await briefer.sync('%1'); expect(briefer.page(pageId)).toBeUndefined()
  current.asks = [ask()]; await briefer.attach('%1', ask(), content())
  expect(briefer.decorate(current).asks![0]!.brief!.pageId).not.toBe(pageId)
})

it('reconsiders asks first seen off or capped when settings change', async () => {
  await briefer.update({ mode: 'off' }); await briefer.sync('%1'); expect(run).not.toHaveBeenCalled()
  await briefer.update({ mode: 'all', maxAutoPerDay: 0 }); await briefer.idle(); expect(run).not.toHaveBeenCalled()
  await briefer.update({ maxAutoPerDay: 1 }); await briefer.idle(); expect(run).toHaveBeenCalledTimes(1)
})

it('reconsiders skipped and failed asks on retry and rest expiry', async () => {
  current.asks = [ask('one'), ask('two'), ask('waiting')]
  run.mockRejectedValue(new NamingFailure('hard', 'Not logged in'))
  await briefer.sync('%1'); await briefer.idle()
  expect(run).toHaveBeenCalledTimes(2)
  expect((await briefer.describe()).status.state).toBe('resting')
  run.mockResolvedValue(JSON.stringify(content()))
  now += 61 * 60_000; await briefer.sync('%1'); await briefer.idle()
  expect(run).toHaveBeenCalledTimes(5)
  expect(briefer.decorate(current).asks!.every((ask) => ask.brief?.state === 'ready')).toBe(true)
  current.asks!.push(ask('retry'))
  run.mockRejectedValue(new NamingFailure('hard', 'Not logged in'))
  await briefer.sync('%1'); await briefer.idle(); expect((await briefer.describe()).status.state).toBe('unavailable')
  current.asks!.push(ask('skipped')); await briefer.sync('%1')
  run.mockResolvedValue(JSON.stringify(content())); await briefer.retry(); await briefer.idle()
  expect(briefer.decorate(current).asks!.every((ask) => ask.brief?.state === 'ready')).toBe(true)
})

it('drops queued automatic jobs after Off without charging the daily cap', async () => {
  current.asks = [ask('one'), ask('two'), ask('queued')]
  const pending = holdModels(); await briefer.sync('%1')
  await vi.waitFor(() => expect(pending).toHaveLength(2))
  expect((await briefer.describe()).briefsToday).toBe(2)
  await briefer.update({ mode: 'off' })
  expect(briefer.decorate(current).asks![2]!.brief).toBeUndefined()
  pending.forEach((job) => job.resolve(JSON.stringify(content())))
  await briefer.idle(); expect(run).toHaveBeenCalledTimes(2)
  expect((await briefer.describe()).briefsToday).toBe(2)
})

it('drops queued automatic work when running jobs enter backoff', async () => {
  current.asks = [ask('one'), ask('two'), ask('queued')]
  const pending = holdModels(); await briefer.sync('%1')
  await vi.waitFor(() => expect(pending).toHaveLength(2))
  pending.forEach((job) => job.reject(new NamingFailure('hard', 'Not logged in')))
  await briefer.idle()
  expect(run).toHaveBeenCalledTimes(2)
  expect((await briefer.describe()).status.state).toBe('resting')
  expect(briefer.decorate(current).asks![2]!.brief).toBeUndefined()
  expect((await briefer.describe()).briefsToday).toBe(2)
})

it('keeps serving the last brief page while it is rewritten and after a rewrite fails', async () => {
  await briefer.update({ mode: 'off' }); await briefer.attach('%1', ask(), content())
  const pageId = briefer.decorate(current).asks![0]!.brief!.pageId!
  const pending = holdModels(); await briefer.write('%1', 'approve')
  await vi.waitFor(() => expect(pending).toHaveLength(1))
  expect(briefer.decorate(current).asks![0]!.brief).toMatchObject({ state: 'writing', pageId })
  expect(briefer.page(pageId)?.brief.lede).toBe('Approve this?')
  pending[0]!.resolve('not json'); await briefer.idle()
  expect(briefer.decorate(current).asks![0]!.brief).toMatchObject({ state: 'failed', pageId })
  expect(briefer.page(pageId)?.brief.lede).toBe('Approve this?')
})

it('starts queued explicit jobs with current model and source settings even in Off mode', async () => {
  current.asks = [ask('one'), ask('two'), ask('explicit')]
  const pending = holdModels(); await briefer.sync('%1')
  await vi.waitFor(() => expect(pending).toHaveLength(2))
  await briefer.write('%1', 'explicit')
  await briefer.update({ mode: 'off', model: { provider: 'claude', model: 'haiku' }, sources: { transcript: false, prs: false, files: false } })
  pending.slice(0, 2).forEach((job) => job.resolve(JSON.stringify(content())))
  await vi.waitFor(() => expect(pending).toHaveLength(3))
  expect(run.mock.calls[2]![0]).toEqual({ provider: 'claude', model: 'haiku' })
  expect(run.mock.calls[2]![1]).toContain('Available sources: []')
  expect(run.mock.calls[2]![1]).not.toContain('No chat transcript')
  pending[2]!.resolve(JSON.stringify(content())); await briefer.idle()
  expect((await briefer.describe()).briefsToday).toBe(2)
})

it('separates runtime state between stores and merges PUTs from fresh shared settings', async () => {
  run.mockRejectedValue(new NamingFailure('hard', 'Not logged in'))
  await briefer.update({ mode: 'all' }); await briefer.idle()
  const other = make({ storePath: join(dir, 'other-store.json'), getBrief: () => undefined, briefs: () => [] })
  await other.load()
  expect(await other.describe()).toMatchObject({ briefsToday: 0, status: { state: 'available' } })
  await other.update({ sources: { files: false } })
  await briefer.update({ maxAutoPerDay: 7 })
  expect((await briefer.describe()).settings).toMatchObject({ mode: 'all', sources: { files: false }, maxAutoPerDay: 7 })
  const settings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
  expect(Object.keys(settings)).toEqual(['settings'])
  expect(JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')).runtime).toMatchObject({ briefsToday: 1, failures: 1, status: { state: 'unavailable' } })
  expect(JSON.parse(await readFile(join(dir, 'other-store.json'), 'utf8')).runtime).toMatchObject({ briefsToday: 0, failures: 0 })
})

it('migrates the old combined settings and array store into scoped runtime and entry records', async () => {
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ settings: { mode: 'off' }, day: '2026-0-1', briefsToday: 7, lastBriefAt: 123, failures: 2, status: { state: 'resting', until: now + 60_000 } }))
  await writeFile(join(dir, 'store.json'), JSON.stringify([[JSON.stringify(['%1', 'approve']), { hash: askBriefHash(ask()), requested: false, value: { state: 'ready', brief: { ...content(), author: { kind: 'agent' }, questionHash: askBriefHash(ask()), createdAt: 1 } } }]]))
  briefer = make(); await briefer.start(); await briefer.load()
  expect(await briefer.describe()).toMatchObject({ briefsToday: 7, lastBriefAt: 123, status: { state: 'resting' } })
  expect(Object.keys(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')))).toEqual(['settings'])
  expect(briefer.decorate(current).asks![0]!.brief?.pageId).toMatch(/^[A-Za-z0-9_-]{22}$/)
  await briefer.update({ maxAutoPerDay: 9 })
  expect(Object.keys(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')))).toEqual(['settings'])
  expect(JSON.parse(await readFile(join(dir, 'store.json'), 'utf8'))).toMatchObject({ version: 2, runtime: { briefsToday: 7, lastBriefAt: 123 } })
})

it('prunes closed panes on load/sync and evicts the oldest entries above 500', async () => {
  const records = new Map<string, SessionBrief>()
  const rows = Array.from({ length: 601 }, (_, index) => {
    const paneId = `%${index}`
    if (index < 600) records.set(paneId, { ...current, paneId })
    return [JSON.stringify([paneId, 'approve']), { hash: askBriefHash(ask()), createdAt: index, touchedAt: index, requested: false,
      value: { state: 'ready', brief: { ...content(), author: { kind: 'agent' }, questionHash: askBriefHash(ask()), createdAt: index } } }]
  })
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ settings: { mode: 'off' } }))
  await writeFile(join(dir, 'store.json'), JSON.stringify(rows))
  briefer = make({ getBrief: (id) => records.get(id), briefs: () => [...records.values()] }); await briefer.start(); await briefer.load()
  let saved = JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')).entries as [string, unknown][]
  expect(saved).toHaveLength(500); expect(saved.some(([id]) => id === JSON.stringify(['%600', 'approve']))).toBe(false)
  expect(saved[0]![0]).toBe(JSON.stringify(['%100', 'approve']))
  records.delete('%599'); await briefer.sync('%599')
  saved = JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')).entries
  expect(saved).toHaveLength(499)
  records.set('%700', { ...current, paneId: '%700' }); records.set('%701', { ...current, paneId: '%701' })
  await briefer.sync('%700'); await briefer.sync('%701')
  saved = JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')).entries
  expect(saved).toHaveLength(500); expect(saved.some(([id]) => id === JSON.stringify(['%100', 'approve']))).toBe(false)
})

it('syncs from the central session-store change notification for patches, answers, dismissals and removal', async () => {
  const store = new SessionBriefStore(join(dir, 'sessions.json'))
  briefer = make({ getBrief: (id) => store.get(id), briefs: () => store.values() }); await briefer.start()
  await briefer.update({ mode: 'off' })
  let pending = Promise.resolve()
  const unsubscribe = store.onChange(() => { pending = briefer.sync() })
  for (const key of ['answer', 'dismiss', 'resolve', 'close']) {
    await store.applyAgentPatch('$1', 'test', '%1', { ask: ask(key) }, now); await pending
  }
  await store.answerAsks('%1', ['answer']); await pending
  await store.dismissAsk('%1', 'dismiss'); await pending
  await store.applyAgentPatch('$1', 'test', '%1', { resolveAsk: 'resolve' }, now); await pending
  expect(JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')).entries).toHaveLength(1)
  await store.removeMissingSessions([]); await pending
  expect(JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')).entries).toHaveLength(0)
  unsubscribe()
})

it('bounds the aggregate prompt, truncating transcript before files and files before PRs', () => {
  const transcript = 'T'.repeat(60_000), files = ['F'.repeat(8000), 'G'.repeat(8000), 'H'.repeat(8000)], prs = ['P'.repeat(16_000), 'Q'.repeat(16_000), 'R'.repeat(16_000)]
  const prompt = askBriefPrompt(ask(), [], [], transcript, files, prs)
  expect(prompt.length).toBeLessThanOrEqual(100_000)
  for (const chunk of [...files, ...prs]) expect(prompt).toContain(chunk)
  expect(prompt).not.toContain(transcript)
  const oversizedFiles = askBriefPrompt(ask(), [], [], transcript, ['F'.repeat(70_000)], ['P'.repeat(70_000)])
  expect(oversizedFiles.length).toBeLessThanOrEqual(100_000); expect(oversizedFiles).toContain('P'.repeat(70_000))
  expect(oversizedFiles).not.toContain('Conversation (newest first)')
  const oversizedPr = askBriefPrompt(ask(), [], [], transcript, files, ['P'.repeat(120_000)])
  expect(oversizedPr.length).toBeLessThanOrEqual(100_000); expect(oversizedPr).not.toContain('F'.repeat(8000))
  expect(oversizedPr).toContain('Ask: {"question":"Approve?"')
  // CJK takes three bytes a character: the prompt is one CLI argument, so it is bounded in bytes.
  const wide = askBriefPrompt(ask(), [], [], '会'.repeat(60_000), ['文'.repeat(8000)], ['议'.repeat(16_000)])
  expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(100_000)
  expect(wide).toContain('Ask: {"question":"Approve?"')
})

it('applies the aggregate budget to the prompt actually sent to the model', async () => {
  current.asks = [{ ...ask(), question: '#1 #2 #3 a.md b.md c.md' }]
  await Promise.all(['a', 'b', 'c'].map((name) => writeFile(join(dir, `${name}.md`), name.repeat(9000))))
  command.mockResolvedValue(JSON.stringify({ body: 'body', files: [{ path: 'file', patch: 'P'.repeat(30_000) }] }))
  const item: ChatItem = { id: 'reply', turnId: 'turn', kind: 'assistant_message', text: 'T'.repeat(70_000), createdAt: 1, updatedAt: 1, status: 'completed' }
  briefer = make({ items: () => [item] }); await briefer.start()
  await briefer.sync('%1'); await briefer.idle()
  const prompt = run.mock.calls[0]![1]
  expect(prompt.length).toBeLessThanOrEqual(100_000)
  for (const name of ['a', 'b', 'c']) expect(prompt).toContain(name.repeat(8000))
  for (const number of [1, 2, 3]) expect(prompt).toContain(`PR #${number}:`)
  expect(prompt).not.toContain('T'.repeat(60_000))
})

it('rejects block-derived or missing questions with the explicit availability error', async () => {
  await expect(briefer.write('%1', 'ui:test')).rejects.toThrow("Briefs aren't available for this question")
  current.asks!.push({ ...ask('block'), block: { itemId: 'x', component: 'choice' } })
  await expect(briefer.write('%1', 'block')).rejects.toThrow("Briefs aren't available for this question")
})


it('does no writes or notifications for unchanged syncs and describe calls', async () => {
  const changed = vi.fn()
  briefer = make({ changed }); await briefer.start()
  await briefer.update({ mode: 'off' }); await briefer.attach('%1', ask(), content()); await briefer.idle()
  changed.mockClear(); vi.mocked(writeFile).mockClear(); vi.mocked(rename).mockClear(); vi.mocked(readFile).mockClear()
  for (let index = 0; index < 10; index++) {
    current = { ...current, headline: `Status ${index}`, updatedAt: now + index }
    await briefer.sync()
    await briefer.describe()
  }
  expect(writeFile).not.toHaveBeenCalled()
  expect(rename).not.toHaveBeenCalled()
  expect(readFile).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('does not rewrite unchanged state on reload, no-op PUT, retry or identical attachment', async () => {
  await briefer.update({ mode: 'off' }); await briefer.attach('%1', ask(), content())
  const changed = vi.fn()
  vi.mocked(writeFile).mockClear(); vi.mocked(rename).mockClear()
  briefer = make({ changed }); await briefer.start(); await briefer.load(); await briefer.sync('%1'); await briefer.describe()
  await briefer.update({ mode: 'off' }); await briefer.retry(); await briefer.attach('%1', ask(), content())
  expect(writeFile).not.toHaveBeenCalled()
  expect(rename).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('stats settings once per sync and reads them again only after their mtime changes', async () => {
  await briefer.update({ mode: 'off' })
  const settings = (await briefer.describe()).settings, path = join(dir, 'settings.json')
  const stamp = (await stat(path)).mtimeMs
  vi.mocked(readFile).mockClear(); vi.mocked(stat).mockClear()
  for (let index = 0; index < 5; index++) await briefer.sync()
  expect(readFile).not.toHaveBeenCalled()
  expect(vi.mocked(stat).mock.calls.filter(([file]) => file === path)).toHaveLength(5)
  await writeFile(path, JSON.stringify({ settings: { ...settings, sources: { ...settings.sources, files: false } } }))
  await utimes(path, new Date(stamp + 1000), new Date(stamp + 1000))
  vi.mocked(stat).mockClear()
  await briefer.sync()
  expect(vi.mocked(stat).mock.calls.filter(([file]) => file === path)).toHaveLength(1)
  expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(1)
  expect((await briefer.describe()).settings.sources.files).toBe(false)
  await briefer.sync()
  expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(1)
})

it('always re-reads settings before PUT, even when another writer preserved the mtime', async () => {
  await briefer.update({ mode: 'off' })
  const settings = (await briefer.describe()).settings, path = join(dir, 'settings.json')
  const stamp = new Date(2025, 0, 1).getTime()
  await utimes(path, new Date(stamp), new Date(stamp)); await briefer.sync()
  await writeFile(path, JSON.stringify({ settings: { ...settings, sources: { ...settings.sources, prs: false } } }))
  await utimes(path, new Date(stamp), new Date(stamp))
  vi.mocked(readFile).mockClear()
  await briefer.sync()
  expect(readFile).not.toHaveBeenCalled()
  const response = await briefer.update({ maxAutoPerDay: 7 })
  expect(response.settings).toMatchObject({ sources: { prs: false }, maxAutoPerDay: 7 })
  expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(1)
  await briefer.sync()
  expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(1)
})

it('caches missing settings and notices when the settings file is created or removed', async () => {
  current.asks = []; await briefer.sync()
  const path = join(dir, 'settings.json')
  vi.mocked(readFile).mockClear()
  await briefer.sync(); await briefer.sync()
  expect(readFile).not.toHaveBeenCalled()
  await writeFile(path, JSON.stringify({ settings: { mode: 'off' } })); await briefer.sync()
  expect((await briefer.describe()).settings.mode).toBe('off')
  expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(1)
  await rm(path); await briefer.sync()
  expect((await briefer.describe()).settings.mode).toBe('needs-context')
  await briefer.sync()
  expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(2)
})

it('notifies only the pane whose decorated asks changed, including progress and removal', async () => {
  const other = { ...current, paneId: '%2', asks: [ask('other')] }
  const records = new Map([['%1', current], ['%2', other]])
  const changed = vi.fn()
  briefer = make({ getBrief: (id) => records.get(id), briefs: () => [...records.values()], changed }); await briefer.start()
  await briefer.update({ mode: 'off' })
  await briefer.attach('%1', ask(), content()); await briefer.attach('%2', other.asks[0]!, content())
  changed.mockClear()
  current.asks = [{ ...ask(), question: 'Changed?' }]
  await briefer.sync()
  expect(changed.mock.calls).toEqual([['%1']])
  changed.mockClear()
  await briefer.write('%1', 'approve'); await briefer.idle()
  expect(changed.mock.calls.length).toBeGreaterThan(1)
  expect(changed.mock.calls.every(([id]) => id === '%1')).toBe(true)
  changed.mockClear(); current.asks = []; await briefer.sync()
  expect(changed.mock.calls).toEqual([['%1']])
  changed.mockClear(); await briefer.sync(); await briefer.describe()
  expect(changed).not.toHaveBeenCalled()
})


it('queues automatic and explicit work before start without collecting incomplete context', async () => {
  await briefer.stop()
  let ready = false
  const restored: ChatItem = { id: 'reply', turnId: 'turn', kind: 'assistant_message', text: 'Restored chat context', createdAt: 1, updatedAt: 1, status: 'completed' }
  const items = vi.fn(() => ready ? [restored] : [])
  briefer = make({ cwd: () => ready ? dir : undefined, items })
  await briefer.load(); await briefer.sync('%1'); await briefer.write('%1', 'approve'); await briefer.idle()
  expect(run).not.toHaveBeenCalled(); expect(items).not.toHaveBeenCalled()
  expect(briefer.decorate(current).asks![0]!.brief?.state).toBe('writing')
  expect((await briefer.describe()).briefsToday).toBe(0)
  ready = true
  await briefer.start(); await briefer.idle()
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0]![1]).toContain('Restored chat context')
})

it('retries a missing cwd after five seconds and then runs with the restored context', async () => {
  await briefer.stop(); vi.useFakeTimers()
  let ready = false
  const restored: ChatItem = { id: 'reply', turnId: 'turn', kind: 'assistant_message', text: 'Context after reattach', createdAt: 1, updatedAt: 1, status: 'completed' }
  briefer = make({ cwd: () => ready ? dir : undefined, items: () => ready ? [restored] : [] })
  await briefer.sync('%1'); await briefer.start(); await briefer.idle()
  expect(run).not.toHaveBeenCalled()
  expect((await briefer.describe()).briefsToday).toBe(0)
  await vi.advanceTimersByTimeAsync(4999); await briefer.idle(); expect(run).not.toHaveBeenCalled()
  ready = true
  await vi.advanceTimersByTimeAsync(1); await briefer.idle()
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0]![1]).toContain('Context after reattach')
  expect(run.mock.calls[0]![1]).not.toContain('No chat transcript is available')
  expect(run.mock.calls[0]![1]).not.toContain('working directory is unavailable')
  expect((await briefer.describe()).briefsToday).toBe(1)
})

it('waits for a reconnecting chat snapshot even when its cwd is already known', async () => {
  await briefer.stop(); vi.useFakeTimers()
  let restored = false
  briefer = make({ contextReady: () => restored })
  await briefer.sync('%1'); await briefer.start(); await briefer.idle()
  expect(run).not.toHaveBeenCalled()
  restored = true
  await vi.advanceTimersByTimeAsync(5000); await briefer.idle()
  expect(run).toHaveBeenCalledTimes(1)
})

it('bounds missing-context retries at six without charging quota or resting the model', async () => {
  await briefer.stop(); vi.useFakeTimers()
  briefer = make({ cwd: () => undefined })
  await briefer.sync('%1'); await briefer.start()
  for (let retry = 0; retry < 6; retry++) { await vi.advanceTimersByTimeAsync(5000); await briefer.idle() }
  expect(run).not.toHaveBeenCalled()
  expect(briefer.decorate(current).asks![0]!.brief).toMatchObject({ state: 'failed', reason: 'Pane context is unavailable; try again' })
  expect(await briefer.describe()).toMatchObject({ briefsToday: 0, status: { state: 'available' } })
  expect(vi.getTimerCount()).toBe(0)
})

it('cancels deferred context retries during shutdown', async () => {
  await briefer.stop(); vi.useFakeTimers()
  briefer = make({ cwd: () => undefined })
  await briefer.sync('%1'); await briefer.start(); await briefer.stop()
  await vi.advanceTimersByTimeAsync(60_000); await briefer.idle()
  expect(run).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0)
})
