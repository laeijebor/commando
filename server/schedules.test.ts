import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isUnreadRun, SCHEDULE_RUN_HISTORY, type Schedule, type ScheduleRun } from '../shared/schedules.js'
import { ScheduleStore, ScheduleStoreError } from './schedule-store.js'
import { nextOccurrence, occurrencesBetween, validCronTrigger } from './schedule-timing.js'
import { SCHEDULE_RETENTION_MS, ScheduleConflictError, ScheduleService, scheduleRunBranch, scheduleRunPrompt, type ScheduleChatRequest, type ScheduleChatState } from './schedules.js'
import { commandoNodePath, ensureCommandoNode } from './commando-node.js'

const MINUTE = 60_000
const at = (iso: string): number => Date.parse(iso)

describe('schedule timing', () => {
  it('follows the timezone across a clock change', () => {
    const trigger = validCronTrigger('0 9 * * 1-5', 'Europe/London')
    // Friday 27 March 2026 is GMT; Monday 30 March is BST.
    expect(new Date(nextOccurrence(trigger, at('2026-03-27T10:00:00Z'))!).toISOString()).toBe('2026-03-30T08:00:00.000Z')
  })

  it('rejects six-field and malformed expressions and unknown zones', () => {
    expect(() => validCronTrigger('0 0 9 * * 1-5', 'UTC')).toThrow(/five fields/)
    expect(() => validCronTrigger('61 * * * *', 'UTC')).toThrow(/Invalid cron/)
    expect(() => validCronTrigger('0 9 * * *', 'Mars/Olympus')).toThrow(/Unknown timezone/)
    expect(validCronTrigger('  0   9 * *  * ', 'UTC').expression).toBe('0 9 * * *')
  })

  it('counts missed occurrences', () => {
    const trigger = validCronTrigger('0 * * * *', 'UTC')
    expect(occurrencesBetween(trigger, at('2026-12-01T00:00:00Z') - 1, at('2026-12-01T05:30:00Z'))).toEqual({ count: 6, last: at('2026-12-01T05:00:00Z') })
    expect(occurrencesBetween({ kind: 'once', at: 5 }, 4, 10)).toEqual({ count: 1, last: 5 })
  })

  it('reports the latest missed occurrence even past the count cap', () => {
    const trigger = validCronTrigger('* * * * *', 'UTC')
    expect(occurrencesBetween(trigger, at('2026-12-01T00:00:00Z'), at('2026-12-02T00:00:30Z'), 10)).toEqual({ count: 10, last: at('2026-12-02T00:00:00Z') })
  })
})

describe('ScheduleService', () => {
  let directory: string
  let now: number
  let chats: Map<string, ScheduleChatState>
  let created: ScheduleChatRequest[]
  let pushes: Array<{ title: string; body: string }>
  let archived: string[]
  let restored: string[]
  let service: ScheduleService
  let store: ScheduleStore

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'commando-schedules-'))
    now = at('2026-12-02T08:59:00Z')
    chats = new Map()
    created = []
    pushes = []
    archived = []
    restored = []
    store = new ScheduleStore(directory)
    let pane = 10
    service = new ScheduleService({
      store,
      now: () => now,
      cliPath: '/hooks/commando-cron.mjs',
      createChat: async (request) => {
        created.push(request)
        const paneId = `%${pane++}`, targetId = `t-${paneId.slice(1)}`
        chats.set(targetId, { paneId })
        return { targetId, paneId, sessionName: `run-${request.run.number}`, cwd: request.cwd }
      },
      chat: (targetId) => chats.get(targetId),
      paneTarget: (paneId) => [...chats].find(([, chat]) => chat.paneId === paneId)?.[0],
      push: (_paneId, title, body) => { pushes.push({ title, body }); return true },
      archive: async (targetId) => { archived.push(targetId); return true },
      restore: async (targetId) => { restored.push(targetId); return targetId !== 't-gone' },
      defaultAgent: async () => ({ provider: 'claude-chat', configDir: '/Users/me/.claude' }),
    })
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  const daily = (overrides: Partial<Parameters<ScheduleService['create']>[0]> = {}): Promise<Schedule> =>
    service.create({ name: 'Daily brief', prompt: 'Summarise my day.', cron: '0 9 * * *', timezone: 'UTC', ...overrides }, { kind: 'user' })

  it('defaults scheduled runs to the most autonomous launchable mode on the default profile', async () => {
    const schedule = await daily()
    expect(schedule.agent).toEqual({ provider: 'claude-chat', configDir: '/Users/me/.claude', permissionMode: 'acceptEdits' })
    expect(schedule.nextRunAt).toBe(at('2026-12-02T09:00:00Z'))
    expect((await service.create({ name: 'C', prompt: 'p', cron: '@daily', timezone: 'UTC', provider: 'codex-chat' }, { kind: 'user' })).agent)
      .toEqual({ provider: 'codex-chat', permissionMode: 'default' })
    // A new Claude chat can't be launched in auto, so a schedule must not be saved with it.
    await expect(daily({ permissionMode: 'auto' })).rejects.toThrow(/does not support permission mode auto/)
  })

  it("keeps the CODEX_HOME of the Codex agent that made a schedule, until its provider changes", async () => {
    const agent = { kind: 'agent' as const, targetId: 't-1', label: 'codex' }
    const schedule = await service.create({ name: 'Codex', prompt: 'p', cron: '@daily', timezone: 'UTC' }, agent, { provider: 'codex-chat', codexHome: '/Users/me/.codex-work' })
    expect(schedule.agent).toEqual({ provider: 'codex-chat', codexHome: '/Users/me/.codex-work', permissionMode: 'default' })
    expect((await service.update(schedule.id, { model: 'gpt-6.1-sol' })).agent.codexHome).toBe('/Users/me/.codex-work')
    expect((await service.update(schedule.id, { provider: 'claude-chat' })).agent).not.toHaveProperty('codexHome')
    // A Claude caller's schedule switched to Codex starts on the daemon's own CODEX_HOME.
    const claude = await service.create({ name: 'Claude', prompt: 'p', cron: '@daily', timezone: 'UTC', provider: 'codex-chat' }, agent, { provider: 'claude-chat', configDir: '/Users/me/.claudep' })
    expect(claude.agent).toEqual({ provider: 'codex-chat', permissionMode: 'default' })
  })

  it('fires a due schedule once, in the run folder, with run context', async () => {
    const schedule = await daily()
    now = at('2026-12-02T09:00:20Z')
    await service.tick()
    await service.tick()
    expect(created).toHaveLength(1)
    const [request] = created
    expect(request.cwd).toBe(join(directory, schedule.id, request.run.id))
    await expect(stat(request.cwd)).resolves.toBeTruthy()
    expect(request.prompt).toContain('run #1')
    expect(request.prompt).toContain('This is the first run')
    expect(request.prompt).toContain('report --flag')
    expect(request.prompt.endsWith('Summarise my day.')).toBe(true)
    const { schedules, runs } = await service.list()
    expect(runs).toMatchObject([{ number: 1, status: 'running', reason: 'schedule', chat: { paneId: '%10' } }])
    expect(schedules[0].nextRunAt).toBe(at('2026-12-03T09:00:00Z'))
  })

  it('catches up once after sleeping and records the rest as one skipped entry', async () => {
    await service.create({ name: 'Hourly', prompt: 'p', cron: '0 * * * *', timezone: 'UTC' }, { kind: 'user' })
    now = at('2026-12-02T13:30:00Z')
    await service.tick()
    const { runs, schedules } = await service.list()
    expect(created).toHaveLength(1)
    expect(created[0].run).toMatchObject({ reason: 'catch_up', dueAt: at('2026-12-02T13:00:00Z') })
    expect(created[0].prompt).toContain('catching up')
    expect(runs.find((run) => run.status === 'skipped')).toMatchObject({ missedCount: 4 })
    expect(schedules[0].nextRunAt).toBe(at('2026-12-02T14:00:00Z'))
  })

  it('skips an occurrence while the previous run is still going', async () => {
    await daily({ cron: '*/10 * * * *' })
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    now = at('2026-12-02T09:10:10Z')
    await service.tick()
    const { runs } = await service.list()
    expect(created).toHaveLength(1)
    expect(runs[0]).toMatchObject({ number: 2, status: 'skipped', detail: expect.stringMatching(/still going/) })
    await expect(service.runNow(runs[0].scheduleId)).rejects.toBeInstanceOf(ScheduleConflictError)
  })

  it('follows the chat and passes the previous summary to the next run', async () => {
    const schedule = await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    await service.observeStatus('%10', 'working')
    await service.observeStatus('%10', 'needs_input')
    expect((await service.list()).runs[0].status).toBe('needs_you')
    await service.report('t-10', { verdict: 'quiet', summary: 'Nothing new today.' })
    expect(pushes).toEqual([])
    await service.observeStatus('%10', 'done')
    expect((await service.list()).runs[0]).toMatchObject({ status: 'done', verdict: 'quiet', summary: 'Nothing new today.' })
    expect(service.isQuietRunChat('%10')).toBe(true)

    await service.runNow(schedule.id)
    expect(created[1].prompt).toContain('Previous run: #1')
    expect(created[1].prompt).toContain('Nothing new today.')
    await service.report('t-11', { verdict: 'flagged', summary: 'Checkout errors tripled after #268.' })
    expect(pushes).toEqual([{ title: '⏱ Daily brief', body: 'Checkout errors tripled after #268.' }])
  })

  it('ignores an idle done before the first turn', async () => {
    await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    await service.observeStatus('%10', 'done')
    expect((await service.list()).runs[0].status).toBe('running')
  })

  it('lets an error after an unreported done fail the run, but not a reported one', async () => {
    const schedule = await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    await service.observeStatus('%10', 'working')
    await service.observeStatus('%10', 'done', 'Claude is idle')
    await service.observeStatus('%10', 'failed', 'authentication_failed')
    expect((await service.list()).runs[0]).toMatchObject({ status: 'failed', summary: 'authentication_failed' })

    await service.runNow(schedule.id)
    await service.observeStatus('%11', 'working')
    await service.report('t-11', { verdict: 'quiet', summary: 'All good.' })
    await service.observeStatus('%11', 'done')
    await service.observeStatus('%11', 'failed')
    expect((await service.list()).runs.find((run) => run.number === 2)).toMatchObject({ status: 'done', summary: 'All good.' })
  })

  it('fails a run whose chat closed unreported and archives old runs but the latest', async () => {
    const schedule = await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    chats.delete('t-10')
    await service.tick()
    // One missing read (a tmux restart in progress) is not enough to give up on the run.
    expect((await service.list()).runs[0].status).toBe('running')
    await service.tick()
    expect((await service.list()).runs[0]).toMatchObject({ status: 'failed', detail: expect.stringMatching(/closed/) })

    await service.runNow(schedule.id)
    await service.observeStatus('%11', 'working')
    await service.observeStatus('%11', 'done')
    now += SCHEDULE_RETENTION_MS + MINUTE
    await store.transact((draft) => { draft.schedules[0].enabled = false; draft.schedules[0].nextRunAt = null })
    await service.tick()
    expect(archived).toEqual(['t-10'])
    expect((await service.list()).runs.find((run) => run.number === 1)?.archivedAt).toBe(now)

    // Restoring brings the chat back and restarts retention from now, so it isn't archived again at once.
    const first = (await service.list()).runs.find((run) => run.number === 1)!
    now += MINUTE
    expect(await service.restoreRun(first.id)).toMatchObject({ activeAt: now })
    expect(restored).toEqual(['t-10'])
    expect((await service.list()).runs.find((run) => run.number === 1)?.archivedAt).toBeUndefined()
    await service.tick()
    expect(archived).toEqual(['t-10'])
    await expect(service.restoreRun(first.id)).rejects.toThrow(/no archived chat/)
  })

  it('counts a finished run as unread until the owner opens it', async () => {
    const schedule = await daily()
    const run = await service.runNow(schedule.id)
    await service.observeStatus('%10', 'working')
    expect(isUnreadRun((await service.list()).runs[0])).toBe(false)
    await service.observeStatus('%10', 'done')
    expect(isUnreadRun((await service.list()).runs[0])).toBe(true)
    now += MINUTE
    expect(isUnreadRun(await service.markSeen(run.id))).toBe(false)
    await expect(service.markSeen('run-000000000000')).rejects.toThrow(/does not exist/)
  })

  it('keeps a chosen model across edits and clears it back to the profile default', async () => {
    const schedule = await daily({ model: 'sonnet' })
    expect(schedule.agent.model).toBe('sonnet')
    expect((await service.update(schedule.id, { name: 'Renamed' })).agent.model).toBe('sonnet')
    expect((await service.update(schedule.id, { model: null })).agent).toEqual({ provider: 'claude-chat', configDir: '/Users/me/.claude', permissionMode: 'acceptEdits' })
  })

  it('disables a one-off after it fires and validates input', async () => {
    const once = await service.create({ name: 'Check deploy', prompt: 'p', at: '2026-12-02T15:00:00Z' }, { kind: 'agent', targetId: 't-1', label: 'claude' })
    expect(once.trigger).toEqual({ kind: 'once', at: at('2026-12-02T15:00:00Z') })
    now = at('2026-12-02T15:00:05Z')
    await service.tick()
    expect((await service.list()).schedules[0]).toMatchObject({ enabled: false, nextRunAt: null })
    await expect(service.create({ name: 'x', prompt: 'p', at: '2026-12-01T00:00:00Z' }, { kind: 'user' })).rejects.toThrow(/future/)
    await expect(service.create({ name: 'x', prompt: 'p', cron: '0 9 * * *', timezone: 'UTC', permissionMode: 'plan', provider: 'muse-chat' }, { kind: 'user' })).rejects.toThrow(/does not support/)
    await expect(service.create({ name: 'x', prompt: 'p', cron: '0 9 * * *', timezone: 'UTC', worktree: true }, { kind: 'user' })).rejects.toThrow(/worktree/)
  })

  it('pauses without owing missed occurrences', async () => {
    const schedule = await daily()
    await service.update(schedule.id, { enabled: false })
    now = at('2026-12-05T12:00:00Z')
    const resumed = await service.update(schedule.id, { enabled: true })
    expect(resumed.nextRunAt).toBe(at('2026-12-06T09:00:00Z'))
    await service.tick()
    expect(created).toHaveLength(0)
  })

  it('marks a run that went idle without reporting, and still lets it push', async () => {
    await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    await service.observeStatus('%10', 'working')
    await service.observeStatus('%10', 'done')
    expect((await service.list()).runs[0]).toMatchObject({ status: 'done', detail: 'Finished without reporting' })
    expect(service.isQuietRunChat('%10')).toBe(false)
    await service.report('t-10', { verdict: 'quiet', summary: 'Late but fine.' })
    expect((await service.list()).runs[0].detail).toBeUndefined()
    expect(service.isQuietRunChat('%10')).toBe(true)
    now += 10 * MINUTE
    expect(service.isQuietRunChat('%10')).toBe(false)
  })

  it('follows a run by its target when tmux renumbers panes, and ignores a reused pane id', async () => {
    await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    chats.set('t-10', { paneId: '%99' })
    chats.set('t-other', { paneId: '%10' })
    await service.observeStatus('%10', 'done')
    expect(service.isQuietRunChat('%10')).toBe(false)
    await service.tick()
    expect((await service.list()).runs[0]).toMatchObject({ status: 'running', chat: { paneId: '%99', targetId: 't-10' } })
    await expect(service.report('t-other', { verdict: 'flagged', summary: 'x' })).rejects.toThrow(/not a scheduled run/)
    await service.report('t-10', { verdict: 'quiet', summary: 'ok' })
    await service.observeStatus('%99', 'working')
    await service.observeStatus('%99', 'done')
    expect((await service.list()).runs[0]).toMatchObject({ status: 'done', verdict: 'quiet' })
  })

  it('takes a finished run from the chat after a restart, and fails an interrupted start', async () => {
    const schedule = await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    // A fresh service has not seen the run working; the chat's status is all it has.
    const restarted = new ScheduleService({ store, now: () => now, createChat: async () => { throw new Error('no') }, chat: (targetId) => chats.get(targetId),
      paneTarget: (paneId) => [...chats].find(([, chat]) => chat.paneId === paneId)?.[0], push: () => true, archive: async () => true, restore: async () => true, defaultAgent: async () => ({ provider: 'claude-chat' }) })
    chats.set('t-10', { paneId: '%10', status: 'done' })
    now += 3 * MINUTE
    await restarted.tick()
    expect((await service.list()).runs[0].status).toBe('done')

    await store.transact((draft) => { draft.runs.push({ id: 'run-0000000000aa', scheduleId: schedule.id, number: 2, reason: 'manual', dueAt: now, status: 'starting', startedAt: now }) })
    now += 6 * MINUTE
    await service.tick()
    expect((await service.list()).runs.find((run) => run.number === 2)).toMatchObject({ status: 'failed', detail: 'Interrupted while starting' })
  })

  it('catches up after a restart when the previous run finished while Commando was down', async () => {
    await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    // The daemon stops; the chat finishes; the daemon comes back after the next day's 09:00.
    chats.set('t-10', { paneId: '%10', status: 'done' })
    now = at('2026-12-03T09:30:00Z')
    const restarted = new ScheduleService({ store, now: () => now, createChat: async (request) => { created.push(request); chats.set('t-20', { paneId: '%20' }); return { targetId: 't-20', paneId: '%20', sessionName: 's', cwd: request.cwd } },
      chat: (targetId) => chats.get(targetId), paneTarget: (paneId) => [...chats].find(([, chat]) => chat.paneId === paneId)?.[0],
      push: () => true, archive: async () => true, restore: async () => true, defaultAgent: async () => ({ provider: 'claude-chat' }) })
    await restarted.tick()
    const { runs } = await restarted.list()
    expect(runs.map((run) => [run.number, run.status, run.reason])).toEqual([[2, 'running', 'catch_up'], [1, 'done', 'schedule']])
  })

  it('waits for a run whose chat vanished instead of skipping the next occurrence', async () => {
    await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    chats.delete('t-10')
    now = at('2026-12-03T09:30:00Z')
    await service.tick()
    expect((await service.list()).runs.map((run) => [run.number, run.status])).toEqual([[1, 'running']])
    await service.tick()
    const { runs } = await service.list()
    expect(runs.map((run) => [run.number, run.status, run.reason])).toEqual([[2, 'running', 'catch_up'], [1, 'failed', 'schedule']])
  })

  it('leaves runs alone while the tmux view is not ready', async () => {
    let ready = false
    const waiting = new ScheduleService({ store, now: () => now, createChat: async () => ({ targetId: 't-1', paneId: '%1', sessionName: 's', cwd: '/' }), chat: () => undefined,
      paneTarget: () => undefined, ready: () => ready, push: () => true, archive: async () => true, restore: async () => true, defaultAgent: async () => ({ provider: 'claude-chat' }) })
    const schedule = await waiting.create({ name: 'n', prompt: 'p', cron: '0 9 * * *', timezone: 'UTC' }, { kind: 'user' })
    await waiting.runNow(schedule.id)
    now = at('2026-12-02T09:30:00Z')
    await waiting.tick(); await waiting.tick()
    // Not ready: the due 09:00 occurrence waits, and the run is not closed off.
    expect((await waiting.list()).runs.map((run) => run.status)).toEqual(['running'])
    ready = true
    await waiting.tick(); await waiting.tick()
    expect((await waiting.list()).runs.find((run) => run.number === 1)?.status).toBe('failed')
  })

  it('re-times an edited schedule only when its timing changes', async () => {
    const schedule = await daily()
    expect((await service.update(schedule.id, { name: 'Renamed', cron: '0 9 * * *', timezone: 'UTC' })).nextRunAt).toBe(at('2026-12-02T09:00:00Z'))
    expect((await service.update(schedule.id, { cron: '0 18 * * *' })).trigger).toEqual({ kind: 'cron', expression: '0 18 * * *', timezone: 'UTC' })
    expect((await service.list()).schedules[0].nextRunAt).toBe(at('2026-12-02T18:00:00Z'))
    expect((await service.update(schedule.id, { timezone: 'Europe/Paris' })).nextRunAt).toBe(at('2026-12-02T17:00:00Z'))
  })

  it('keeps a fired one-off editable but will not re-enable it at a past time', async () => {
    const once = await service.create({ name: 'Check deploy', prompt: 'p', at: '2026-12-02T15:00:00Z' }, { kind: 'user' })
    now = at('2026-12-02T15:00:05Z')
    await service.tick()
    expect((await service.update(once.id, { name: 'Deploy check', at: '2026-12-02T15:00:00Z' })).name).toBe('Deploy check')
    await expect(service.update(once.id, { enabled: true })).rejects.toThrow(/already run/)
    expect((await service.update(once.id, { enabled: true, at: '2026-12-03T15:00:00Z' })).nextRunAt).toBe(at('2026-12-03T15:00:00Z'))
  })

  it('persists across a restart and refuses to overwrite an unreadable file', async () => {
    const schedule = await daily()
    expect((await new ScheduleStore(directory).read()).schedules.map((stored) => stored.id)).toEqual([schedule.id])
    await writeFile(join(directory, 'schedules.json'), 'not json')
    const reopened = new ScheduleStore(directory)
    await expect(reopened.read()).rejects.toBeInstanceOf(ScheduleStoreError)
    await expect(reopened.transact(() => undefined)).rejects.toThrow(/Unreadable schedules file/)
    expect(await readFile(join(directory, 'schedules.json'), 'utf8')).toBe('not json')
  })

  it('counts runs from before read tracking as read, but not runs that finish after it', async () => {
    const schedule = await daily()
    const old: ScheduleRun = { id: 'run-000000000001', scheduleId: schedule.id, number: 1, reason: 'schedule', dueAt: now, status: 'done', endedAt: now }
    const file = JSON.parse(await readFile(join(directory, 'schedules.json'), 'utf8'))
    await writeFile(join(directory, 'schedules.json'), JSON.stringify({ version: 1, schedules: file.schedules, runs: [old] }))
    const reopened = new ScheduleStore(directory)
    expect((await reopened.read()).runs.map(isUnreadRun)).toEqual([false])
    await reopened.transact((draft) => { draft.runs.push({ ...old, id: 'run-000000000002', number: 2, seenAt: undefined }) })
    expect((await new ScheduleStore(directory).read()).runs.map((run) => [run.number, isUnreadRun(run)])).toEqual([[2, true], [1, false]])
  })

  it('never trims a live run from history', async () => {
    const schedule = await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    await store.transact((draft) => {
      for (let number = 2; number <= 120; number++) draft.runs.push({ id: `run-${number.toString(16).padStart(12, '0')}`, scheduleId: schedule.id, number, reason: 'schedule', dueAt: now + number, status: 'skipped', endedAt: now })
    })
    const { runs } = await service.list()
    expect(runs).toHaveLength(SCHEDULE_RUN_HISTORY + 1)
    expect(runs.find((run) => run.number === 1)?.status).toBe('running')
  })

  it('keeps a finished run chat someone is still using', async () => {
    const schedule = await daily()
    now = at('2026-12-02T09:00:10Z')
    await service.tick()
    await service.observeStatus('%10', 'working')
    await service.observeStatus('%10', 'done')
    await store.transact((draft) => { draft.schedules[0].enabled = false; draft.schedules[0].nextRunAt = null })
    await service.runNow(schedule.id)
    // Six days on, the user picks the first run's conversation back up.
    now += 6 * 24 * 60 * MINUTE
    await service.observeStatus('%10', 'working')
    expect((await service.list()).runs.find((run) => run.number === 1)?.activeAt).toBe(now)
    now += 2 * 24 * 60 * MINUTE
    await service.tick()
    expect(archived).toEqual([])
    // A week after that activity it is retired, but not while the chat is busy.
    now += 6 * 24 * 60 * MINUTE
    chats.set('t-10', { paneId: '%10', status: 'needs_input' })
    await service.tick()
    expect(archived).toEqual([])
    chats.set('t-10', { paneId: '%10', status: 'done' })
    await service.tick()
    expect(archived).toEqual(['t-10'])
  })

  it('retries a failed archive before giving up', async () => {
    let attempts = 0
    const flaky = new ScheduleService({ store, now: () => now, createChat: async () => ({ targetId: 't-1', paneId: '%1', sessionName: 's', cwd: '/' }), chat: () => ({ paneId: '%1' }),
      paneTarget: () => 't-1', push: () => true, archive: async () => { attempts++; throw new Error('tmux busy') }, restore: async () => true, defaultAgent: async () => ({ provider: 'claude-chat' }), log: vi.fn() })
    const schedule = await flaky.create({ name: 'n', prompt: 'p', cron: '0 9 * * *', timezone: 'UTC', enabled: false }, { kind: 'user' })
    await store.transact((draft) => {
      for (const number of [1, 2]) draft.runs.push({ id: `run-00000000000${number}`, scheduleId: schedule.id, number, reason: 'manual', dueAt: now, status: 'done', endedAt: now, chat: { targetId: 't-1', paneId: '%1', sessionName: 's', cwd: '/' } })
    })
    now += SCHEDULE_RETENTION_MS + MINUTE
    await flaky.tick()
    expect((await flaky.list()).runs.find((run) => run.number === 1)?.archivedAt).toBeUndefined()
    await flaky.tick(); await flaky.tick()
    expect(attempts).toBe(3)
    expect((await flaky.list()).runs.find((run) => run.number === 1)?.archivedAt).toBe(now)
  })

  it('records a failed run when the chat cannot open', async () => {
    const failing = new ScheduleService({
      store, now: () => now, chat: () => undefined, paneTarget: () => undefined, push: () => true, archive: async () => true, restore: async () => true,
      defaultAgent: async () => ({ provider: 'claude-chat' }), log: vi.fn(),
      createChat: async () => { throw new Error('tmux is not running') },
    })
    const schedule = await failing.create({ name: 'n', prompt: 'p', cron: '0 9 * * *', timezone: 'UTC' }, { kind: 'user' })
    const run = await failing.runNow(schedule.id)
    expect(run).toMatchObject({ status: 'failed', detail: expect.stringMatching(/tmux is not running/) })
  })
})

describe('scheduleRunBranch', () => {
  it('keeps same-named schedules on separate branches', () => {
    const first = scheduleRunBranch({ name: 'Release health' }, { number: 3, id: 'run-0123456789ab' })
    expect(first).toBe('cron-release-health-run-3-0123456789ab')
    expect(scheduleRunBranch({ name: 'Release health' }, { number: 3, id: 'run-ba9876543210' })).not.toBe(first)
  })
})

describe('scheduleRunPrompt', () => {
  it('formats due times in the schedule timezone', () => {
    const schedule: Schedule = {
      id: 'sch-000000000000', name: 'Brief', prompt: 'Go.', trigger: { kind: 'cron', expression: '30 7 * * *', timezone: 'Europe/London' },
      agent: { provider: 'claude-chat', permissionMode: 'acceptEdits' }, worktree: false, enabled: true, nextRunAt: null, createdAt: 0, updatedAt: 0, createdBy: { kind: 'user' },
    }
    const prompt = scheduleRunPrompt({ schedule, run: { id: 'run-000000000000', scheduleId: schedule.id, number: 3, reason: 'schedule', dueAt: at('2026-07-01T06:30:00Z'), status: 'starting' }, outputDir: '/out', cliPath: '/c.mjs' })
    expect(prompt).toContain('07:30 Europe/London')
    expect(prompt).toContain('Save any files you produce (briefs, decks, data) in /out.')
  })

  it('tells a Codex run to report with Commando\'s Node link, which its sandbox rules allow', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'schedule-node-')))
    vi.stubEnv('HOME', home)
    try {
      await writeFile(join(home, 'node'), '')
      await ensureCommandoNode(home, join(home, 'node'))
      const schedule = (provider: 'claude-chat' | 'codex-chat'): Schedule => ({
        id: 'sch-000000000000', name: 'Brief', prompt: 'Go.', trigger: { kind: 'cron', expression: '30 7 * * *', timezone: 'Europe/London' },
        agent: { provider, permissionMode: 'default' }, worktree: false, enabled: true, nextRunAt: null, createdAt: 0, updatedAt: 0, createdBy: { kind: 'user' },
      })
      const prompt = (provider: 'claude-chat' | 'codex-chat') => scheduleRunPrompt({ schedule: schedule(provider), run: { id: 'run-000000000000', scheduleId: 'sch-000000000000', number: 1, reason: 'schedule', dueAt: 0, status: 'starting' }, outputDir: '/out', cliPath: '/c.mjs' })
      expect(prompt('codex-chat')).toContain(`- ${commandoNodePath(home)} "/c.mjs" report --flag`)
      expect(prompt('claude-chat')).toContain('- node "/c.mjs" report --flag')
    } finally {
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  })
})
