import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('./commando-cron.mjs', import.meta.url))
let root: string, env: NodeJS.ProcessEnv

type Call = { url: string; method: string; pane: string; authorization: string; body: unknown }
const calls = (): Call[] => {
  try { return readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Call) } catch { return [] }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cron-cli-test-'))
  writeFileSync(join(root, 'token'), 'private-test-token')
  writeFileSync(join(root, 'fetch.mjs'), `
import fs from 'node:fs'
const root = ${JSON.stringify(root)}
globalThis.fetch = async (url, init) => {
  fs.appendFileSync(root + '/calls', JSON.stringify({ url: new URL(url).pathname, method: init.method, pane: init.headers['X-Commando-Pane'], authorization: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : undefined }) + '\\n')
  const result = fs.existsSync(root + '/result') ? JSON.parse(fs.readFileSync(root + '/result', 'utf8')) : { ok: true }
  const status = result.ok === false ? 400 : 200
  return { ok: status < 400, status, json: async () => result }
}
`)
  env = { ...process.env, HOME: root, TMUX_PANE: '%12', COMMANDO_PORT: '4410', COMMANDO_AGENT_HOOK_TOKEN_PATH: join(root, 'token') }
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function run(args: string[]): Promise<{ code: number | string; stdout: string; stderr: string }> {
  return new Promise((resolve) => execFile(process.execPath, ['--import', join(root, 'fetch.mjs'), script, ...args], { env, timeout: 10_000 },
    (error, stdout, stderr) => resolve({ code: (error as { code?: number } | null)?.code ?? 0, stdout, stderr })))
}

describe('commando-cron', () => {
  it('creates a schedule from a prompt file with the agent hook token', async () => {
    writeFileSync(join(root, 'brief.md'), 'Check my PRs merged yesterday.')
    const result = await run(['create', '--name', 'Release health', '--cron', '0 9 * * 1-5', '--tz', 'Europe/London', '--prompt-file', join(root, 'brief.md'), '--worktree'])
    expect(result.code).toBe(0)
    expect(calls()).toEqual([{ url: '/api/schedules/agent', method: 'POST', pane: '%12', authorization: 'Bearer private-test-token',
      body: { name: 'Release health', cron: '0 9 * * 1-5', timezone: 'Europe/London', prompt: 'Check my PRs merged yesterday.', worktree: true } }])
  })

  it('creates a paused one-off and edits, runs and deletes by id', async () => {
    expect((await run(['create', '--name', 'Deploy check', '--at', '2026-12-02T15:00:00Z', '--prompt', 'Is it live?', '--paused', '--no-cwd'])).code).toBe(0)
    expect((await run(['update', 'sch-0123456789ab', '--pause', '--permission-mode', 'acceptEdits'])).code).toBe(0)
    expect((await run(['run', 'sch-0123456789ab'])).code).toBe(0)
    expect((await run(['delete', 'sch-0123456789ab'])).code).toBe(0)
    expect(calls().map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: '/api/schedules/agent', method: 'POST', body: { name: 'Deploy check', at: '2026-12-02T15:00:00Z', prompt: 'Is it live?', cwd: null, enabled: false } },
      { url: '/api/schedules/agent/sch-0123456789ab', method: 'PATCH', body: { permissionMode: 'acceptEdits', enabled: false } },
      { url: '/api/schedules/agent/sch-0123456789ab/run', method: 'POST', body: undefined },
      { url: '/api/schedules/agent/sch-0123456789ab', method: 'DELETE', body: undefined },
    ])
  })

  it('reports a verdict', async () => {
    expect((await run(['report', '--flag', 'Checkout errors tripled'])).code).toBe(0)
    expect(calls()[0]).toMatchObject({ url: '/api/schedules/agent/report', body: { verdict: 'flagged', summary: 'Checkout errors tripled' } })
  })

  it('lists schedules readably', async () => {
    writeFileSync(join(root, 'result'), JSON.stringify({
      schedules: [{ id: 'sch-0123456789ab', name: 'Daily brief', enabled: true, trigger: { kind: 'cron', expression: '30 7 * * *', timezone: 'UTC' }, agent: { provider: 'claude-chat', permissionMode: 'auto' }, nextRunAt: null }],
      runs: [{ scheduleId: 'sch-0123456789ab', number: 2, status: 'done', verdict: 'quiet', dueAt: 0, summary: 'Nothing new' }],
    }))
    const result = await run(['list'])
    expect(result.stdout).toContain('sch-0123456789ab  Daily brief  [on]')
    expect(result.stdout).toContain('#2 done (quiet)')
    expect(result.stdout).toContain('Nothing new')
  })

  it('rejects bad usage before calling Commando', async () => {
    for (const args of [
      ['create', '--name', 'x', '--prompt', 'p'],
      ['create', '--name', 'x', '--prompt', 'p', '--cron', '@daily', '--at', '2026-12-02T15:00:00Z'],
      ['report', 'no verdict'],
      ['run', 'not-an-id'],
      ['update', 'sch-0123456789ab'],
      ['create', '--bogus', 'x'],
    ]) expect((await run(args)).code).toBe(2)
    expect(calls()).toEqual([])
  })

  it('fails a run that could not open its chat, and explains an unreachable Commando', async () => {
    writeFileSync(join(root, 'result'), JSON.stringify({ ok: true, run: { number: 3, status: 'failed', detail: 'Could not open the chat: tmux is not running' } }))
    const failed = await run(['run', 'sch-0123456789ab'])
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('run #3 failed: Could not open the chat')
    writeFileSync(join(root, 'fetch.mjs'), `globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }`)
    const down = await run(['report', '--quiet', 'ok'])
    expect(down.code).toBe(1)
    expect(down.stderr).toContain('not reachable on 127.0.0.1:4410 (ECONNREFUSED)')
  })

  it('surfaces daemon errors', async () => {
    writeFileSync(join(root, 'result'), JSON.stringify({ ok: false, error: 'cron must have five fields' }))
    const result = await run(['create', '--name', 'x', '--prompt', 'p', '--cron', 'daily'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('cron must have five fields')
  })
  it('switches a schedule back to the profile default model', async () => {
    expect((await run(['update', 'sch-0123456789ab', '--no-model'])).code).toBe(0)
    expect(calls()[0]).toMatchObject({ method: 'PATCH', body: { model: null } })
    const both = await run(['update', 'sch-0123456789ab', '--model', 'sonnet', '--no-model'])
    expect(both.code).not.toBe(0)
    expect(both.stderr).toMatch(/--model or --no-model/)
  })
})
