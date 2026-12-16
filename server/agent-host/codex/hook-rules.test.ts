import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { commandoNodePath } from '../../commando-node.js'
import { CODEX_HOOK_CLI_FILENAMES, CODEX_HOOK_RULES_FILENAME, codexHookRules, codexSandboxWritableDirs, syncCodexHookRules } from './hook-rules.js'

const HOOKS = '/Users/me/.commando/hooks'
const NODE = '/opt/homebrew/bin/node'

describe('codexHookRules', () => {
  it('allows exactly `<node binary> <hooks>/<script>` for each script, never a bare `node`', () => {
    const rules = codexHookRules(HOOKS, ['commando-session-update.mjs', 'commando-board.mjs'], NODE)
    const patterns = [...rules.matchAll(/prefix_rule\(pattern = (\[[^\]]*\]), decision = "allow"/gu)].map((match) => JSON.parse(match[1]!))
    expect(patterns).toEqual([
      [NODE, `${HOOKS}/commando-session-update.mjs`],
      [NODE, `${HOOKS}/commando-board.mjs`],
    ])
    expect(rules).toContain('host_executable(name = "node", paths = [])')
    expect(rules.startsWith('# Managed by Commando.')).toBe(true)
    expect(rules).not.toMatch(/decision = "(?!allow)/u)
  })

  it('refuses paths that would need escaping or carry `..`', () => {
    expect(() => codexHookRules(HOOKS, ['a.mjs'], 'node')).toThrow(/plain/)
    expect(() => codexHookRules(HOOKS, ['a.mjs'], '/opt/"x"/node')).toThrow(/plain/)
    expect(() => codexHookRules('/Users/me/.commando/../x/hooks', ['a.mjs'], NODE)).toThrow(/plain/)
    expect(() => codexHookRules('/Users/"me"/.commando/hooks', ['a.mjs'], NODE)).toThrow(/plain/)
    expect(() => codexHookRules('/Users/me\\/hooks', ['a.mjs'], NODE)).toThrow(/plain/)
    expect(() => codexHookRules('/Users/me\n/hooks', ['a.mjs'], NODE)).toThrow(/plain/)
    expect(() => codexHookRules('relative/hooks', ['a.mjs'], NODE)).toThrow(/plain/)
    expect(() => codexHookRules(HOOKS, ['../a.mjs'], NODE)).toThrow(/plain/)
    expect(() => codexHookRules(HOOKS, ['a.sh'], NODE)).toThrow(/plain/)
  })

  it('lists only the pane CLIs agents run, not the harness bridges', () => {
    expect(CODEX_HOOK_CLI_FILENAMES).toContain('commando-session-update.mjs')
    expect(CODEX_HOOK_CLI_FILENAMES).toContain('commando-pr-marker.mjs')
    expect(CODEX_HOOK_CLI_FILENAMES.some((name) => /status|notify/u.test(name))).toBe(false)
  })
})

/** Codex's own matcher, when the CLI is installed: the rules file is what Codex will load. */
const codex = (() => {
  try { execFileSync('codex', ['execpolicy', '--help'], { stdio: 'ignore' }); return true } catch { return false }
})()

describe.skipIf(!codex)('codexHookRules under `codex execpolicy check`', () => {
  let dir: string
  let rulesFile: string
  const decision = (...command: string[]) => {
    const output = execFileSync('codex', ['execpolicy', 'check', '--resolve-host-executables', '--rules', rulesFile, '--', ...command], { encoding: 'utf8' })
    return (JSON.parse(output) as { decision?: string }).decision ?? 'unmatched'
  }
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codex-hook-rules-'))
    rulesFile = join(dir, 'commando.rules')
    await writeFile(rulesFile, codexHookRules(HOOKS, ['commando-session-update.mjs'], NODE))
  })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('allows the hook script with any arguments', () => {
    expect(decision(NODE, `${HOOKS}/commando-session-update.mjs`)).toBe('allow')
    expect(decision(NODE, `${HOOKS}/commando-session-update.mjs`, '--title', 'Two words')).toBe('allow')
  })

  it('leaves a bare `node` in the sandbox: PATH, or a version-manager shim, picks which binary runs', () => {
    expect(decision('node', `${HOOKS}/commando-session-update.mjs`)).toBe('unmatched')
  })

  it('matches nothing else', () => {
    expect(decision(NODE, '-e', 'fetch("http://127.0.0.1:4400")', `${HOOKS}/commando-session-update.mjs`)).toBe('unmatched')
    expect(decision(NODE, `${HOOKS}/../hooks/commando-session-update.mjs`)).toBe('unmatched')
    expect(decision(NODE, `${HOOKS}/commando-session-update.mjs.bak`)).toBe('unmatched')
    expect(decision(NODE, `${HOOKS}/commando-codex-notify.mjs`)).toBe('unmatched')
    expect(decision(NODE, '/tmp/.commando/hooks/commando-session-update.mjs')).toBe('unmatched')
    expect(decision(NODE, '~/.commando/hooks/commando-session-update.mjs')).toBe('unmatched')
    expect(decision('bash', `${HOOKS}/commando-session-update.mjs`)).toBe('unmatched')
    // Any other binary named node, such as one planted in /tmp, stays sandboxed.
    expect(decision('/tmp/x/node', `${HOOKS}/commando-session-update.mjs`)).toBe('unmatched')
    expect(decision(`${NODE}x`, `${HOOKS}/commando-session-update.mjs`)).toBe('unmatched')
  })
})

describe('syncCodexHookRules', () => {
  let root: string
  let home: string
  let codexHome: string
  let hooks: string
  let rulesPath: string
  let writable: string
  let nodeBin: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-hook-sync-'))
    home = join(root, 'home')
    codexHome = join(home, '.codex')
    hooks = join(home, '.commando', 'hooks')
    rulesPath = join(codexHome, 'rules', CODEX_HOOK_RULES_FILENAME)
    writable = join(root, 'writable')
    await mkdir(codexHome, { recursive: true })
    await mkdir(hooks, { recursive: true })
    await mkdir(writable)
    nodeBin = join(root, 'bin', 'node')
    await mkdir(join(root, 'bin'))
    await writeFile(nodeBin, '')
  })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })
  // The test home lives under the OS temp folder, which a real chat's sandbox could write.
  const sync = (overrides: Partial<Parameters<typeof syncCodexHookRules>[0]> = {}) =>
    syncCodexHookRules({ codexHome, home, nodePath: nodeBin, writableDirs: [writable], ...overrides })

  it('writes a rule for each pane CLI that exists, then leaves an up-to-date file alone', async () => {
    await writeFile(join(hooks, 'commando-session-update.mjs'), '')
    await writeFile(join(hooks, 'commando-board.mjs'), '')
    await writeFile(join(hooks, 'commando-claude-agent-status.mjs'), '')
    await symlink(join(hooks, 'commando-board.mjs'), join(hooks, 'commando-chat.mjs'))
    expect(await sync()).toEqual({ action: 'written', path: rulesPath })
    const content = await readFile(rulesPath, 'utf8')
    expect(content).toBe(codexHookRules(hooks, ['commando-session-update.mjs', 'commando-board.mjs'], commandoNodePath(home)))
    expect(await readlink(commandoNodePath(home))).toBe(await realpath(nodeBin))
    expect(await sync()).toEqual({ action: 'unchanged', path: rulesPath })
  })

  it('follows the scripts on disk and removes its file when none is left', async () => {
    await writeFile(join(hooks, 'commando-session-update.mjs'), '')
    await sync()
    await writeFile(join(hooks, 'commando-pr-marker.mjs'), '')
    expect(await sync()).toMatchObject({ action: 'written' })
    expect(await readFile(rulesPath, 'utf8')).toContain('commando-pr-marker.mjs')
    await rm(hooks, { recursive: true })
    expect(await sync()).toEqual({ action: 'removed', path: rulesPath })
    expect(await readdir(join(codexHome, 'rules'))).toEqual([])
  })

  it('never touches the user\'s rules, nor a commando.rules it did not write', async () => {
    await writeFile(join(hooks, 'commando-session-update.mjs'), '')
    await mkdir(join(codexHome, 'rules'))
    await writeFile(join(codexHome, 'rules', 'default.rules'), 'prefix_rule(pattern = ["git"], decision = "allow")\n')
    await sync()
    expect(await readFile(join(codexHome, 'rules', 'default.rules'), 'utf8')).toBe('prefix_rule(pattern = ["git"], decision = "allow")\n')
    await writeFile(rulesPath, '# mine\n')
    expect(await sync()).toMatchObject({ action: 'skipped' })
    expect(await readFile(rulesPath, 'utf8')).toBe('# mine\n')
  })

  it('counts the chat\'s workspace as sandbox-writable, alongside /tmp and TMPDIR', () => {
    expect(codexSandboxWritableDirs('/Users/dev/repo', '/var/tmp/x')).toEqual(['/tmp', '/var/tmp/x', '/Users/dev/repo'])
  })

  // `/tmp` itself is left out here: on Linux the test home lives under it.
  it('writes no rule for a chat started in the home folder, whose workspace holds the hooks', async () => {
    await writeFile(join(hooks, 'commando-session-update.mjs'), '')
    expect(await sync({ writableDirs: [writable, join(root, 'repo')] })).toMatchObject({ action: 'written' })
    expect(await sync({ writableDirs: [writable, home] })).toEqual({ action: 'removed', path: rulesPath })
    expect(await sync({ writableDirs: [writable, hooks] })).toMatchObject({ action: 'skipped', reason: expect.stringContaining('sandbox-writable') })
  })

  it('keeps a working Node link, repoints a dangling one, and refuses one the sandbox could replace', async () => {
    await writeFile(join(hooks, 'commando-session-update.mjs'), '')
    const link = commandoNodePath(home)
    await sync()
    // Another host on another Node version leaves the working link alone.
    const other = join(root, 'bin', 'other-node')
    await writeFile(other, '')
    expect(await sync({ nodePath: other })).toEqual({ action: 'unchanged', path: rulesPath })
    expect(await readlink(link)).toBe(await realpath(nodeBin))
    // An upgrade removed the old binary: the next host points the link at its own.
    await rm(nodeBin)
    expect(await sync({ nodePath: other })).toEqual({ action: 'unchanged', path: rulesPath })
    expect(await readlink(link)).toBe(await realpath(other))
    // A binary the sandbox can write is refused, and never becomes the shared link.
    await rm(link)
    const planted = join(writable, 'node')
    await writeFile(planted, '')
    expect(await sync({ nodePath: planted })).toEqual({ action: 'removed', path: rulesPath })
    await expect(lstat(link)).rejects.toThrow()
    // So is a link folder the sandbox can write, by name or through a symlink.
    expect(await sync({ nodePath: other, writableDirs: [writable, join(home, '.commando', 'bin')] })).toMatchObject({ action: 'skipped', reason: `${link} is inside the sandbox-writable ${join(home, '.commando', 'bin')}` })
    await rm(join(home, '.commando', 'bin'), { recursive: true })
    await mkdir(join(writable, 'bin'))
    await symlink(join(writable, 'bin'), join(home, '.commando', 'bin'))
    expect(await sync({ nodePath: other })).toMatchObject({ action: 'skipped', reason: `${join(home, '.commando', 'bin')} is inside the sandbox-writable ${writable}` })
  })

  it('writes no rule without a host Node binary, or with something not Commando\'s at the link path', async () => {
    await writeFile(join(hooks, 'commando-session-update.mjs'), '')
    await sync()
    expect(await sync({ nodePath: join(root, 'missing', 'node') })).toEqual({ action: 'removed', path: rulesPath })
    await rm(commandoNodePath(home))
    await writeFile(commandoNodePath(home), '')
    expect(await sync()).toMatchObject({ action: 'skipped', reason: expect.stringContaining("can't name a Node binary") })
  })

  it('writes no rule for a hooks folder the sandbox can write, and drops an old one', async () => {
    await writeFile(join(hooks, 'commando-session-update.mjs'), '')
    await sync()
    expect(await sync({ writableDirs: [root] })).toEqual({ action: 'removed', path: rulesPath })
    expect(await sync({ writableDirs: [root] })).toMatchObject({ action: 'skipped', reason: expect.stringContaining('sandbox-writable') })
  })

  it('treats a hooks folder linked into a writable folder as writable', async () => {
    const linkedHome = join(root, 'linked-home')
    await mkdir(join(linkedHome, '.commando'), { recursive: true })
    await mkdir(join(writable, 'hooks'))
    await writeFile(join(writable, 'hooks', 'commando-session-update.mjs'), '')
    await symlink(join(writable, 'hooks'), join(linkedHome, '.commando', 'hooks'))
    expect(await sync({ home: linkedHome })).toMatchObject({ action: 'skipped', reason: expect.stringContaining('sandbox-writable') })
  })

  it('leaves a Codex home that does not exist yet alone', async () => {
    await writeFile(join(hooks, 'commando-session-update.mjs'), '')
    const missing = join(root, 'no-codex')
    expect(await sync({ codexHome: missing })).toMatchObject({ action: 'skipped' })
    await expect(readdir(missing)).rejects.toThrow()
  })
})
