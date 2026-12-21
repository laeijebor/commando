#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

const usage = `usage: commando-cron list [--json]
       commando-cron create --name N (--cron "M H DoM Mon DoW" [--tz Area/City] | --at ISO-8601)
                            (--prompt TEXT | --prompt-file PATH)
                            [--cwd DIR | --no-cwd] [--worktree] [--agent claude-chat|codex-chat|...]
                            [--config-dir ~/.claude…] [--model M | --no-model] [--permission-mode MODE] [--paused]
       commando-cron update <id> [any create flag] [--enable | --pause]
       commando-cron run <id>
       commando-cron delete <id>
       commando-cron report (--flag | --quiet) "one-line summary"`

const VALUE_FLAGS = { name: 'name', cron: 'cron', tz: 'timezone', at: 'at', prompt: 'prompt', 'prompt-file': null, cwd: 'cwd', agent: 'provider', 'config-dir': 'configDir', model: 'model', 'permission-mode': 'permissionMode' }
const BOOLEAN_FLAGS = new Set(['no-cwd', 'no-model', 'worktree', 'paused', 'enable', 'pause', 'json', 'flag', 'quiet'])

export class UsageError extends Error {}

/** Parses argv into one request: { method, path, body }. Throws UsageError on bad input. */
export function parseCronArgs(args, readText = (path) => readFileSync(path, 'utf8')) {
  const [command, ...rest] = args
  const positional = [], flags = {}
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const flag = arg.slice(2)
    if (Object.hasOwn(flags, flag)) throw new UsageError(`duplicate flag ${arg}`)
    if (BOOLEAN_FLAGS.has(flag)) { flags[flag] = true; continue }
    if (!Object.hasOwn(VALUE_FLAGS, flag)) throw new UsageError(`unknown flag ${arg}`)
    const value = rest[++index]
    if (value === undefined || (value.startsWith('--') && flag !== 'prompt')) throw new UsageError(`${arg} needs a value`)
    flags[flag] = value
  }
  const allow = (...names) => { for (const name of Object.keys(flags)) if (!names.includes(name)) throw new UsageError(`--${name} is not valid for ${command}`) }
  const id = () => {
    if (positional.length !== 1 || !/^sch-[0-9a-f]{12}$/.test(positional[0])) throw new UsageError(`${command} needs a schedule id (sch-…); see commando-cron list`)
    return positional[0]
  }
  const editable = ['name', 'cron', 'tz', 'at', 'prompt', 'prompt-file', 'cwd', 'no-cwd', 'worktree', 'agent', 'config-dir', 'model', 'no-model', 'permission-mode']
  const scheduleBody = () => {
    if (flags.prompt !== undefined && flags['prompt-file'] !== undefined) throw new UsageError('use --prompt or --prompt-file, not both')
    if (flags.cwd !== undefined && flags['no-cwd']) throw new UsageError('use --cwd or --no-cwd, not both')
    if (flags.model !== undefined && flags['no-model']) throw new UsageError('use --model or --no-model, not both')
    const body = {}
    for (const [flag, field] of Object.entries(VALUE_FLAGS)) if (field && flags[flag] !== undefined) body[field] = flags[flag]
    if (flags['prompt-file'] !== undefined) body.prompt = readText(flags['prompt-file'])
    if (flags['no-cwd']) body.cwd = null
    if (flags['no-model']) body.model = null
    if (flags.worktree) body.worktree = true
    return body
  }
  switch (command) {
    case 'list':
      allow('json')
      if (positional.length) throw new UsageError(usage)
      return { method: 'GET', path: '', json: !!flags.json }
    case 'create': {
      allow(...editable, 'paused')
      if (positional.length) throw new UsageError(usage)
      const body = scheduleBody()
      if (!body.name) throw new UsageError('--name is required')
      if (!body.prompt?.trim()) throw new UsageError('--prompt or --prompt-file is required')
      if ((body.cron === undefined) === (body.at === undefined)) throw new UsageError('give exactly one of --cron or --at')
      if (flags.paused) body.enabled = false
      return { method: 'POST', path: '', body }
    }
    case 'update': {
      allow(...editable, 'enable', 'pause')
      const path = `/${id()}`
      if (flags.enable && flags.pause) throw new UsageError('use --enable or --pause, not both')
      const body = scheduleBody()
      if (flags.enable) body.enabled = true
      if (flags.pause) body.enabled = false
      if (!Object.keys(body).length) throw new UsageError('nothing to update')
      return { method: 'PATCH', path, body }
    }
    case 'run': allow(); return { method: 'POST', path: `/${id()}/run` }
    case 'delete': allow(); return { method: 'DELETE', path: `/${id()}` }
    case 'report': {
      allow('flag', 'quiet')
      if (!!flags.flag === !!flags.quiet) throw new UsageError('report needs exactly one of --flag or --quiet')
      if (positional.length !== 1 || !positional[0].trim()) throw new UsageError('report needs one quoted summary line')
      return { method: 'POST', path: '/report', body: { verdict: flags.flag ? 'flagged' : 'quiet', summary: positional[0] } }
    }
    default: throw new UsageError(usage)
  }
}

const when = (ms) => ms == null ? '—' : new Date(ms).toLocaleString()
const trigger = (schedule) => schedule.trigger.kind === 'once' ? `once at ${when(schedule.trigger.at)}` : `${schedule.trigger.expression} (${schedule.trigger.timezone})`

export function formatList({ schedules, runs }) {
  if (!schedules.length) return 'No schedules.'
  return schedules.map((schedule) => {
    const recent = runs.filter((run) => run.scheduleId === schedule.id).slice(0, 3)
      .map((run) => `    #${run.number} ${run.status}${run.verdict ? ` (${run.verdict})` : ''} · ${when(run.startedAt ?? run.dueAt)}${run.summary ? ` · ${run.summary}` : run.detail ? ` · ${run.detail}` : ''}`)
    return [`${schedule.id}  ${schedule.name}  [${schedule.enabled ? 'on' : 'paused'}]`,
      `    ${trigger(schedule)} · ${schedule.agent.provider} ${schedule.agent.permissionMode} · next ${when(schedule.nextRunAt)}${schedule.cwd ? ` · ${schedule.cwd}` : ''}`, ...recent].join('\n')
  }).join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  if (!args.length || args[0] === '--help' || args[0] === '-h') { console.log(usage); return 0 }
  let request
  try { request = parseCronArgs(args) } catch (error) { console.error(`commando-cron: ${error.message}`); return 2 }
  const pane = process.env.TMUX_PANE
  if (!pane || !/^%\d+$/.test(pane)) { console.error('commando-cron: TMUX_PANE must identify your Commando pane'); return 1 }
  const port = process.env.COMMANDO_PORT ?? '4310'
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) { console.error('commando-cron: invalid COMMANDO_PORT'); return 1 }
  const tokenPath = process.env.COMMANDO_AGENT_HOOK_TOKEN_PATH ?? `${homedir()}/.commando/agent-hook-token`
  let token
  try { token = readFileSync(tokenPath, 'utf8').trim() } catch { console.error(`commando-cron: agent hook token not readable at ${tokenPath}; run npm run hooks:install first`); return 1 }
  let response
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/schedules/agent${request.path}`, {
      method: request.method,
      headers: { Authorization: `Bearer ${token}`, 'X-Commando-Pane': pane, 'Content-Type': 'application/json' },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      signal: AbortSignal.timeout(60_000),
    })
  } catch (error) {
    console.error(`commando-cron: Commando is not reachable on 127.0.0.1:${port} (${error?.cause?.code ?? error?.name ?? 'network error'}). Is it running? Retry once it is.`)
    return 1
  }
  const result = await response.json().catch(() => ({ ok: false, error: `Commando returned ${response.status}` }))
  if (!response.ok || result.ok === false) { console.error(`commando-cron: ${result.error ?? response.status}`); return 1 }
  // A run that could not open its chat is a failure, though the request itself succeeded.
  if (result.run?.status === 'failed') { console.error(`commando-cron: run #${result.run.number} failed: ${result.run.detail ?? 'unknown error'}`); return 1 }
  console.log(request.method === 'GET' && !request.json ? formatList(result) : JSON.stringify(result, null, 2))
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code }, (error) => { console.error(`commando-cron: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1 })
}
