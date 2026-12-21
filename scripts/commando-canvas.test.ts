import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('./commando-canvas', import.meta.url))
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })
async function fixture(errors: string[] = [], status = '200') {
  const dir = await mkdtemp(join(tmpdir(), 'commando-canvas-cli-')); dirs.push(dir)
  const bin = join(dir, 'bin'), artifact = join(dir, 'a board'), token = join(dir, 'token'), calls = join(dir, 'calls.jsonl')
  await mkdir(bin); await mkdir(artifact); await writeFile(token, 'test token')
  const curl = join(bin, 'curl')
  await writeFile(curl, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2), url = args.find(arg => arg.startsWith('http:'));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
let body, status;
if (url.endsWith('/api/redline/artifacts')) { body = {id:'0123456789abcdef',url:'http://127.0.0.1:4410/redline/artifacts/0123456789abcdef/'}; status='201'; }
else if (url.endsWith('/canvas')) {body = {manifest:{title:'Board',frames:[]},errors:${JSON.stringify(errors)}};status=${JSON.stringify(status)};}
else if (url.includes('/spotlight?')) {body={requestId:'sr-12345678',decision:'pending'};status='202';}
else if (url.endsWith('/threads')) {body={threads:[{id:'ct-one',status:'open'}]};status='200';}
else {body={webPaneId:'w-12345678'};status='201';}
fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(body));
process.stdout.write(status);
`)
  await chmod(curl, 0o755)
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMUX_PANE: '%12', COMMANDO_PORT: '4410', COMMANDO_AGENT_HOOK_TOKEN_PATH: token }
  delete env.BASH_ENV
  return { dir, artifact, calls, env }
}
async function run(args: string[], env: NodeJS.ProcessEnv) {
  return await new Promise<{ code: string | number; stdout: string; stderr: string }>((resolve) => {
    execFile('bash', [script, ...args], { env, timeout: 10000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }))
  })
}
describe('commando-canvas CLI', () => {
  it('registers, validates and opens a canvas with custom manifest, anchor, token and port', async () => {
    const f = await fixture(['frames[0].focus: must be a positive integer'])
    const result = await run([f.artifact, '--manifest', 'board.json'], f.env)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toBe('w-12345678\n')
    expect(result.stderr).toContain('frames[0].focus')
    const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[])
    expect(calls).toHaveLength(3)
    expect(calls[0]).toContain('Authorization: Bearer test token')
    expect(calls[1]).toContain('manifest=board.json')
    const body = JSON.parse(calls[2][calls[2].indexOf('--data') + 1])
    expect(body).toEqual({ url: 'http://127.0.0.1:4410/redline/artifacts/0123456789abcdef/', anchor: '%12', engine: 'webkit', content: { kind: 'canvas', artifactId: '0123456789abcdef', manifest: 'board.json' } })
  })
  it('with --inline registers and validates without opening a tile, and prints the Markdown line', async () => {
    const f = await fixture()
    delete f.env.TMUX_PANE
    const result = await run([f.artifact, '--inline'], f.env)
    expect(result.code, result.stderr).toBe(0)
    // The folder name has a space, so the address is in angle brackets; the title comes from the manifest.
    expect(result.stdout).toBe(`![Board](<${f.artifact}>)\n`)
    const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[])
    expect(calls.map((call) => call.find((arg) => arg.startsWith('http:')))).toEqual([
      'http://127.0.0.1:4410/api/redline/artifacts', 'http://127.0.0.1:4410/api/redline/artifacts/0123456789abcdef/canvas',
    ])
    const custom = await run([f.artifact, '--manifest', 'board.json', '--inline'], f.env)
    expect(custom.stdout).toBe(`![Board](<${f.artifact}/board.json>)\n`)
  })
  it('opens a tile with --tile as without a flag, and refuses both flags or a nested inline manifest', async () => {
    const f = await fixture()
    const result = await run(['--tile', f.artifact], f.env)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toBe('w-12345678\n')
    expect((await readFile(f.calls, 'utf8')).trim().split('\n')).toHaveLength(3)
    expect((await run([f.artifact, '--inline', '--tile'], f.env)).code).toBe(2)
    expect((await run([f.artifact, '--inline', '--manifest', 'boards/a.json'], f.env)).code).toBe(2)
  })
  it.each([
    ['canvas.json', 'canvas.json: must be valid JSON', '200'],
    ['canvas.json', 'canvas.json: not found', '404'],
    ['other.json', 'other.json: must be valid JSON', '200'],
    ['other.json', 'other.json: not found', '200'],
    ['other.json', 'other.json: not found', '404'],
    ['other.json', 'canvas.json: must be valid JSON', '200'],
  ])('does not open an unusable %s manifest: %s', async (manifest, error, status) => {
    const f = await fixture([error], status), result = await run([f.artifact, '--manifest', manifest], f.env)
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(error.replace(/^canvas\.json:/, manifest + ':'))
    expect((await readFile(f.calls, 'utf8')).trim().split('\n')).toHaveLength(2)
  })
  it('runs thread subcommands without requiring a tmux pane and escapes reply text', async () => {
    const f = await fixture(), threadId = 'ct-' + 'a'.repeat(24), id = 'w-12345678'
    delete f.env.TMUX_PANE
    const text = 'A "quoted" reply\nwith $literal `syntax`'
    expect((await run(['reply', id, threadId, text, '--resolve'], f.env)).code).toBe(0)
    expect((await run(['resolve', id, threadId], f.env)).code).toBe(0)
    const result = await run(['threads', id], f.env)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ threads: [{ id: 'ct-one', status: 'open' }] })
    const calls = (await readFile(f.calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[])
    expect(calls.map((call) => call.find((arg) => arg.startsWith('http:')))).toEqual([
      `http://127.0.0.1:4410/api/web-panes/${id}/threads/${threadId}/replies`,
      `http://127.0.0.1:4410/api/web-panes/${id}/threads/${threadId}/status`,
      `http://127.0.0.1:4410/api/web-panes/${id}/threads`,
    ])
    expect(JSON.parse(calls[0][calls[0].indexOf('--data') + 1])).toEqual({ text, resolve: true })
    expect(JSON.parse(calls[1][calls[1].indexOf('--data') + 1])).toEqual({ status: 'resolved' })
  })
  it('requests spotlight with frame/message/wait and prints a pending 202 result', async () => {
    const f = await fixture()
    const result = await run(['spotlight', 'w-12345678', 'Outlook row', '--frame', 'accounts', '--message', 'Updated "state"', '--wait', '30'], f.env)
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ requestId: 'sr-12345678', decision: 'pending' })
    const call = JSON.parse((await readFile(f.calls, 'utf8')).trim()) as string[]
    expect(call).toContain('http://127.0.0.1:4410/api/web-panes/w-12345678/spotlight?wait=30')
    expect(JSON.parse(call[call.indexOf('--data') + 1])).toEqual({ label: 'Outlook row', frame: 'accounts', message: 'Updated "state"' })
  })
  it.each([
    ['reply', 'w-12345678'], ['reply', 'w-12345678', 'ct-bad', 'Text'], ['threads', '../bad'],
    ['threads', 'w-12345678', '--resolve'], ['spotlight', 'w-12345678'],
    ['spotlight', 'w-12345678', 'Row', '--frame'], ['spotlight', 'w-12345678', 'Row', '--wait', '61'],
    ['spotlight', 'w-12345678', 'Row', '--wait', 'NaN'],
  ])('rejects invalid subcommand arguments %j', async (...args) => {
    const f = await fixture()
    expect((await run(args, f.env)).code).toBe(2)
  })
  it('reports missing token and daemon-down errors', async () => {
    const f = await fixture()
    expect((await run([f.artifact], { ...f.env, COMMANDO_AGENT_HOOK_TOKEN_PATH: join(f.dir, 'missing') })).stderr).toContain('agent hook token not readable')
    await writeFile(join(f.dir, 'bin/curl'), '#!/usr/bin/env bash\nexit 7\n')
    const result = await run([f.artifact], f.env)
    expect(result.code).toBe(1); expect(result.stderr).toContain('daemon unavailable at http://127.0.0.1:4410')
  })
})

it('documents checkout script locations and authenticated raw HTTP for every CLI action', () => {
  const skill = readFileSync(join(process.cwd(), 'skills/canvas/SKILL.md'), 'utf8')
  expect(skill).toContain('Commando repo checkout'); expect(skill).toContain('Authorization: Bearer <token>')
  for (const route of ['POST /api/redline/artifacts', 'GET /api/redline/artifacts/:id/canvas?manifest=', 'POST /api/web-panes', '/feedback?wait=30&cursor=', '/threads/:threadId/replies', '/threads/:threadId/status', '/spotlight?wait=30', '/spotlight-requests/:requestId?wait=30']) expect(skill).toContain(route)
  expect(skill).not.toContain('In hand mode')
})

describe('commando-canvas diagram', () => {
  it('makes an inert standalone frame, with local assets resolved by the installed renderer', async () => {
    const f = await fixture()
    const renderer = join(f.dir, 'test renderer.mjs'), file = join(f.artifact, 'plan.json')
    const title = 'What about "A" & <B>?'
    await writeFile(file, JSON.stringify({ type: 'screen-flow', title }))
    await writeFile(renderer, `
      import {writeFileSync} from 'node:fs'
      const [command, input, flag, dest] = process.argv.slice(2)
      if(command !== 'render' || input !== ${JSON.stringify(file)} || flag !== '--out') process.exit(1)
      writeFileSync(dest+'/plan.svg', '<svg viewBox="0 0 400 320"><script/></svg>')`)
    const env = { ...f.env, COMMANDO_PR_DIAGRAM_BIN: renderer, TMUX_PANE: '', COMMANDO_AGENT_HOOK_TOKEN_PATH: 'missing' }
    const result = await run(['diagram', file], env)
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ id: 'plan', title, src: 'plan.diagram.html', w: 400, h: 320, x: 0, y: 0, interactive: false })
    const path = join(f.artifact, 'plan.diagram.html'), html = await readFile(path, 'utf8')
    expect(html).toContain('data-canvas-label="What about &quot;A&quot; &amp; &lt;B&gt;?"')
    expect(html).toContain('data:image/svg+xml;base64,')
    expect(html).not.toContain('<script')
    await writeFile(renderer, 'process.exit(1)')
    expect((await run(['diagram', file], env)).code).not.toBe(0)
    expect(await readFile(path, 'utf8')).toBe(html)
  })
})
