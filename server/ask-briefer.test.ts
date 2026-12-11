import { mkdtemp, readFile, rm, mkdir, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { NameRunner } from './session-namer.js'
import type { BriefCommandRunner } from './ask-briefer.js'
import type { SessionAsk, SessionBrief } from '../shared/protocol.js'
import type { ChatItem } from '../shared/agent-chat.js'
import { askBriefHash } from '../shared/ask-briefs.js'
import { AskBriefer, askTranscript } from './ask-briefer.js'
import { NamingFailure } from './session-namer.js'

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
    run, command, getBrief: (id) => id === '%1' ? current : undefined, items: () => [], cwd: () => dir, log: vi.fn(), ...overrides })
}
async function decorated() { return (await briefer.decorate(current)).asks! }
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ask-briefer-')); now = new Date(2026, 0, 1, 12).getTime()
  current = { paneId: '%1', sessionId: '$1', sessionName: 'test', asks: [ask()], state: 'needs_input', headlineSource: 'agent', headline: '', updates: [], updatedAt: 1 }
  run = vi.fn<NameRunner>(async () => JSON.stringify(content())); command = vi.fn<BriefCommandRunner>(async () => '{}'); briefer = make()
})
afterEach(async () => { await briefer.idle(); await rm(dir, { recursive: true, force: true }) })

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
    expect(JSON.parse(await readFile(join(dir, 'store.json'), 'utf8'))).toEqual([])
  })
  it.each(['off', 'click'] as const)('does not auto-write in %s but explicit clicks work and retain intent across changes', async (mode) => {
    await briefer.update({ mode, maxAutoPerDay: 0 }); await decorated(); await briefer.idle(); expect(run).not.toHaveBeenCalled()
    await briefer.write('%1', 'approve'); await briefer.idle(); expect(run).toHaveBeenCalledTimes(1)
    current = { ...current, asks: [{ ...ask(), question: 'Changed?' }] }; await decorated(); await briefer.idle()
    expect(run).toHaveBeenCalledTimes(2); expect((await briefer.describe()).briefsToday).toBe(0)
  })
  it('applies the heuristic, cap, local midnight reset and block exclusion', async () => {
    const full = 'The result is saved to disk and can be restored from the original copy.'
    current = { ...current, asks: [{ ...ask('self'), context: full }, ask('thin'), { ...ask('ui:test'), block: { itemId: 'i', component: 'choice' } }, ask('extra')] }
    await briefer.update({ maxAutoPerDay: 1 }); await decorated(); await briefer.idle()
    expect(run).toHaveBeenCalledTimes(1); expect((await briefer.describe()).briefsToday).toBe(1)
    await briefer.write('%1', 'extra'); await briefer.idle(); expect(run).toHaveBeenCalledTimes(2)
    now += 24 * 60 * 60_000; current = { ...current, asks: [...current.asks!, ask('tomorrow')] }; await decorated(); await briefer.idle()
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
    briefer = make(); expect((await decorated())[0]!.brief).toMatchObject({ state: 'ready', brief: { author: { kind: 'agent' }, questionHash: askBriefHash(ask()) } })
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
    command.mockClear(); run.mockClear(); briefer = make({ githubDisabledReason: () => 'Disabled' })
    current.asks = [{ ...ask(), question: 'new #7' }]; await decorated(); await briefer.idle(); expect(command).not.toHaveBeenCalled()
    expect((await decorated())[0]!.brief).toMatchObject({ state: 'ready', brief: { gaps: expect.arrayContaining([expect.stringContaining('GitHub is disabled')]) } })
  })
  it('disables transcript, files and PR commands when sources are off and accepts fenced JSON', async () => {
    const items = vi.fn(() => []); briefer = make({ items })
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
})
