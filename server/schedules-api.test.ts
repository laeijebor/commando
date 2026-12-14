import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatSessionInfo } from '../shared/agent-chat.js'
import type { TmuxPane } from '../shared/protocol.js'
import { ScheduleStore } from './schedule-store.js'
import { callerScheduleAgent, SchedulesApi } from './schedules-api.js'
import { ScheduleService } from './schedules.js'

const TOKEN = 'a'.repeat(40)

describe('SchedulesApi', () => {
  let directory: string
  let server: Server
  let base: string
  let service: ScheduleService
  const pane = { id: '%7', targetId: 'target-7', sessionId: '$1', repo: { root: '/repo', name: 'repo', branch: 'main', isWorktree: false } } as unknown as TmuxPane

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'commando-schedules-api-'))
    service = new ScheduleService({
      store: new ScheduleStore(directory),
      now: () => Date.parse('2026-12-02T08:00:00Z'),
      // The calling pane is the run's chat, so it can report.
      createChat: async (request) => ({ targetId: 'target-7', paneId: '%7', sessionName: 's', cwd: request.cwd }),
      chat: () => ({ paneId: '%7' }), paneTarget: () => 'target-7', push: () => true, archive: async () => true, restore: async () => true,
      defaultAgent: async () => ({ provider: 'claude-chat', configDir: '/Users/me/.claude' }),
    })
    const api = new SchedulesApi({
      service, agentToken: TOKEN,
      pane: (id) => id === '%7' ? pane : undefined,
      callerAgent: async () => ({ provider: 'claude-chat', configDir: '/Users/me/.claudep' }),
      callerLabel: () => 'claude · Schedules',
    })
    server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      void (async () => {
        if (await api.handleAgent(request, response, url)) return
        if (await api.handleOwner(request, response, url)) return
        response.writeHead(404).end()
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })

  const agent = (path: string, init: RequestInit = {}): Promise<Response> => fetch(`${base}/api/schedules/agent${path}`, {
    ...init, headers: { Authorization: `Bearer ${TOKEN}`, 'X-Commando-Pane': '%7', 'Content-Type': 'application/json', ...init.headers },
  })

  it('lets an agent create a live schedule on its own profile and repo', async () => {
    const response = await agent('', { method: 'POST', body: JSON.stringify({ name: 'Release health', prompt: 'Check PRs.', cron: '0 9 * * 1-5', timezone: 'Europe/London' }) })
    expect(response.status).toBe(201)
    const { schedule } = await response.json() as { schedule: Record<string, unknown> }
    expect(schedule).toMatchObject({
      enabled: true, cwd: '/repo', agent: { provider: 'claude-chat', configDir: '/Users/me/.claudep', permissionMode: 'acceptEdits' },
      createdBy: { kind: 'agent', targetId: 'target-7', label: 'claude · Schedules' },
    })
    const listed = await (await agent('')).json() as { schedules: unknown[] }
    expect(listed.schedules).toHaveLength(1)
  })

  it('refuses agents without the token, a pane, or asking to bypass permissions', async () => {
    expect((await fetch(`${base}/api/schedules/agent`, { headers: { 'X-Commando-Pane': '%7' } })).status).toBe(401)
    expect((await agent('', { headers: { 'X-Commando-Pane': '%99' } })).status).toBe(404)
    const bypass = await agent('', { method: 'POST', body: JSON.stringify({ name: 'n', prompt: 'p', cron: '@daily', permissionMode: 'bypassPermissions' }) })
    expect(bypass.status).toBe(403)
    const bad = await agent('', { method: 'POST', body: JSON.stringify({ name: 'n', prompt: 'p', cron: 'every day' }) })
    expect(bad.status).toBe(400)
    expect((await agent('', { method: 'POST', body: JSON.stringify({ name: 'n', prompt: 'p', cron: '@daily', extra: 1 }) })).status).toBe(400)
  })

  it('edits, runs, reports and deletes through the agent routes', async () => {
    const { schedule } = await (await agent('', { method: 'POST', body: JSON.stringify({ name: 'Brief', prompt: 'p', at: '2026-12-02T15:00:00Z' }) })).json() as { schedule: { id: string } }
    const paused = await agent(`/${schedule.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    expect(await paused.json()).toMatchObject({ schedule: { enabled: false, nextRunAt: null } })
    // The form sends model null for "profile default"; a number is still refused.
    const pinned = await agent(`/${schedule.id}`, { method: 'PATCH', body: JSON.stringify({ model: 'sonnet' }) })
    expect(await pinned.json()).toMatchObject({ schedule: { agent: { model: 'sonnet' } } })
    const cleared = await (await agent(`/${schedule.id}`, { method: 'PATCH', body: JSON.stringify({ model: null }) })).json() as { schedule: { agent: object } }
    expect(cleared.schedule.agent).not.toHaveProperty('model')
    expect((await agent(`/${schedule.id}`, { method: 'PATCH', body: JSON.stringify({ model: 5 }) })).status).toBe(400)
    const run = await agent(`/${schedule.id}/run`, { method: 'POST' })
    expect(await run.json()).toMatchObject({ run: { status: 'running', reason: 'manual' } })
    expect((await agent(`/${schedule.id}/run`, { method: 'POST' })).status).toBe(409)
    const report = await agent('/report', { method: 'POST', body: JSON.stringify({ verdict: 'quiet', summary: 'All healthy.' }) })
    expect(await report.json()).toMatchObject({ run: { verdict: 'quiet', summary: 'All healthy.' } })
    expect((await agent(`/${schedule.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await agent(`/${schedule.id}`, { method: 'DELETE' })).status).toBe(404)
  })

  it('keeps agents away from schedules that bypass permissions', async () => {
    const owner = (path: string, init: RequestInit): Promise<Response> => fetch(`${base}/api/schedules${path}`, { ...init, headers: { 'Content-Type': 'application/json' } })
    const { schedule } = await (await owner('', { method: 'POST', body: JSON.stringify({ name: 'Ops', prompt: 'p', cron: '@daily', timezone: 'UTC', permissionMode: 'bypassPermissions' }) })).json() as { schedule: { id: string } }
    expect((await agent(`/${schedule.id}`, { method: 'PATCH', body: JSON.stringify({ prompt: 'Something else.' }) })).status).toBe(403)
    expect((await agent(`/${schedule.id}/run`, { method: 'POST' })).status).toBe(403)
    expect((await owner(`/${schedule.id}`, { method: 'PATCH', body: JSON.stringify({ prompt: 'Something else.' }) })).status).toBe(200)
    const { schedules } = await (await agent('')).json() as { schedules: Array<{ prompt: string }> }
    expect(schedules[0].prompt).toBe('Something else.')
  })

  it('names an unreadable store file instead of a generic failure', async () => {
    await writeFile(join(directory, 'schedules.json'), '{"version":1,')
    const response = await fetch(`${base}/api/schedules`)
    expect(response.status).toBe(503)
    expect((await response.json() as { error: string }).error).toContain(join(directory, 'schedules.json'))
  })

  it('serves the owner routes with the default profile', async () => {
    const created = await fetch(`${base}/api/schedules`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Daily', prompt: 'p', cron: '30 7 * * *', timezone: 'UTC' }) })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ schedule: { createdBy: { kind: 'user' }, agent: { configDir: '/Users/me/.claude' } } })
    expect((await fetch(`${base}/api/schedules/sch-nothere`)).status).toBe(404)
  })

  it('marks runs seen for the owner only and refuses to restore a run with no archived chat', async () => {
    const schedule = (await service.create({ name: 'Daily', prompt: 'p', cron: '30 7 * * *', timezone: 'UTC' }, { kind: 'user' }))
    const run = await service.runNow(schedule.id)
    const post = (path: string) => fetch(`${base}/api/schedules/runs/${path}`, { method: 'POST' })
    const seen = await post(`${run.id}/seen`)
    expect(seen.status).toBe(200)
    expect(await seen.json()).toMatchObject({ run: { id: run.id, seenAt: Date.parse('2026-12-02T08:00:00Z') } })
    expect((await post(`${run.id}/restore`)).status).toBe(409)
    expect((await post('run-000000000000/seen')).status).toBe(404)
    expect((await post('nope/seen')).status).toBe(404)
    expect((await agent(`/runs/${run.id}/seen`, { method: 'POST' })).status).toBe(404)
  })
})

describe('callerScheduleAgent', () => {
  const chat = (overrides: Partial<ChatSessionInfo>) => ({ paneId: '%1', provider: 'codex', cwd: '/', status: 'idle', hostPid: 1, hostVersion: 12, ...overrides }) as ChatSessionInfo
  const never = async () => { throw new Error('a chat is not read from ps') }

  it("takes a chat's own login: a Claude profile or a CODEX_HOME", async () => {
    expect(await callerScheduleAgent({ chat: chat({ codexHome: '/h/.codex-work' }), launch: never })).toEqual({ provider: 'codex-chat', codexHome: '/h/.codex-work' })
    expect(await callerScheduleAgent({ chat: chat({ provider: 'claude', configDir: '/h/.claudep', codexHome: '/h/.codex' }), launch: never })).toEqual({ provider: 'claude-chat', configDir: '/h/.claudep' })
    expect(await callerScheduleAgent({ chat: chat({}), launch: never })).toEqual({ provider: 'codex-chat' })
  })

  it("reads a terminal Codex's CODEX_HOME from its process, and names ~/.codex when it has none", async () => {
    const launch = (env: Record<string, string>) => async () => ({ args: ['codex'], env })
    expect(await callerScheduleAgent({ provider: 'codex', launch: launch({ CODEX_HOME: '/h/.codex-work' }) })).toEqual({ provider: 'codex-chat', codexHome: '/h/.codex-work' })
    expect(await callerScheduleAgent({ provider: 'codex', launch: launch({}) })).toEqual({ provider: 'codex-chat', codexHome: join(homedir(), '.codex') })
    // An unreadable process leaves the daemon's own CODEX_HOME.
    expect(await callerScheduleAgent({ provider: 'codex', launch: never })).toEqual({ provider: 'codex-chat' })
    expect(await callerScheduleAgent({ provider: 'claude', launch: launch({ CLAUDE_CONFIG_DIR: join(homedir(), '.claudew') }) })).toEqual({ provider: 'claude-chat', configDir: join(homedir(), '.claudew') })
    expect(await callerScheduleAgent({ provider: 'opencode', launch: never })).toBeUndefined()
  })
})
