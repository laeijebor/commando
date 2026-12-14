import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentHookInstaller,
  CHAT_IMAGE_INSTRUCTIONS,
  CLAUDE_HOOK_EVENTS,
  MUSE_HOOK_EVENTS,
  OPENCODE_HOOK_EVENTS,
  mergeCodexNotify,
  generatedSimCli,
  generatedChatCli,
  generatedSessionBriefCli,
  repairAgentStatusHooks,
} from './agent-hook-installer.js'
import { formatSimLabel } from './sim-leases.js'
import { AGENT_HOOK_TOKEN_PATH_ENV, AgentHookTokenStore } from './agent-hook-token.js'
import { SANDBOXED_AGENT_PROFILE_ENV } from './test-env-sandbox.js'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await Promise.all(cleanup.splice(0).map((task) => task()))
})

async function temporaryHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'commando-hook-home-'))
  cleanup.push(() => rm(home, { recursive: true, force: true }))
  // Installer paths must stay inside this home even when the caller constructs an installer
  // without options: an inherited profile variable would otherwise point a real settings file
  // at the bridge below, which cleanup deletes.
  vi.stubEnv('HOME', home)
  for (const name of SANDBOXED_AGENT_PROFILE_ENV) vi.stubEnv(name, undefined)
  return home
}

type OpenCodeEvent = {
  type: string
  properties: Record<string, unknown>
}

type GeneratedOpenCodeHooks = {
  'experimental.chat.system.transform': (input: { sessionID?: string }, output: { system: string[] }) => Promise<void>
  event: (input: { event: OpenCodeEvent }) => Promise<void> | undefined
  'chat.message': (
    input: { sessionID: string },
    output: { message?: unknown; parts: unknown[] },
  ) => Promise<void> | undefined
  'tool.execute.before': (
    input: { tool: string; sessionID: string; callID?: string },
    output: { args: Record<string, unknown> },
  ) => Promise<void> | undefined
  'tool.execute.after': (
    input: { tool: string; sessionID: string; callID?: string; args: Record<string, unknown> },
    output: { title?: string; output?: string; metadata?: unknown },
  ) => Promise<void> | undefined
  'experimental.text.complete': (
    input: { sessionID: string; messageID?: string; partID?: string },
    output: { text: string },
  ) => void
}

async function loadOpenCodePlugin(
  path: string,
  client?: Record<string, unknown>,
): Promise<GeneratedOpenCodeHooks> {
  const source = await readFile(path, 'utf8')
  const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`) as {
    CommandoAgentStatusPlugin: (
      context: { directory: string; client?: Record<string, unknown> },
    ) => Promise<GeneratedOpenCodeHooks>
  }
  return module.CommandoAgentStatusPlugin({ directory: '/workspace', client })
}

describe('portable Board CLI', () => {
  it('installs a standalone private CLI and points agent instructions at it', async () => {
    const home = await temporaryHome(), paths = await new AgentHookInstaller({ home }).install()
    const source = await readFile(paths.boardCliPath, 'utf8')
    expect(source).toContain('commando-board add')
    expect(source).toContain(JSON.stringify(paths.tokenPath))
    expect((await stat(paths.boardCliPath)).mode & 0o777).toBe(0o700)
    const bridge = await readFile(paths.claudeBridgePath, 'utf8')
    expect(bridge).toContain(paths.boardCliPath)
    const result = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn(process.execPath, [paths.boardCliPath, '--help'], { cwd: home })
      let text = ''; child.stdout.on('data', (chunk) => { text += chunk })
      child.on('close', (code) => resolve({ code, text }))
    })
    expect(result.code).toBe(0); expect(result.text).toContain('commando-board group')
  })
})

describe('agent hook token', () => {
  it('persists a private token in a private directory', async () => {
    const home = await temporaryHome()
    const store = new AgentHookTokenStore({ home })
    const first = await store.loadOrCreate()
    const second = await store.loadOrCreate()

    expect(first.length).toBeGreaterThanOrEqual(32)
    expect(second).toBe(first)
    expect((await stat(join(home, '.commando'))).mode & 0o777).toBe(0o700)
    expect((await stat(store.path)).mode & 0o777).toBe(0o600)
  })

  it('rejects an existing token shorter than 32 characters', async () => {
    const home = await temporaryHome()
    const path = join(home, 'secrets', 'hook-token')
    await mkdir(join(home, 'secrets'))
    await writeFile(path, 'too-short\n')

    await expect(new AgentHookTokenStore({ path }).loadOrCreate()).rejects.toThrow(
      'must contain at least 32 characters',
    )
  })

  it('uses an explicit home independently of the process token path', async () => {
    const home = await temporaryHome()
    vi.stubEnv(AGENT_HOOK_TOKEN_PATH_ENV, join(home, 'outside-test-home'))

    expect(new AgentHookTokenStore({ home }).path).toBe(
      join(home, '.commando', 'agent-hook-token'),
    )
    expect(new AgentHookInstaller({ home }).paths.tokenPath).toBe(
      join(home, '.commando', 'agent-hook-token'),
    )
  })

  it('does not change permissions on a custom token directory', async () => {
    const home = await temporaryHome()
    const directory = join(home, 'shared')
    const path = join(directory, 'hook-token')
    await mkdir(directory, { mode: 0o750 })

    await new AgentHookTokenStore({ path }).loadOrCreate()

    expect((await stat(directory)).mode & 0o777).toBe(0o750)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })
})

describe('Codex notify merge', () => {
  const bridgePath = '/home/agent/.commando/hooks/commando-codex-notify.mjs'
  const managed = `notify = ["node", "${bridgePath}"]`

  it('adds a managed block to the top-level region without reordering anything', () => {
    const merged = mergeCodexNotify(
      'model = "gpt-5"\napproval_policy = "on-request"\n\n[tui]\nnotifications = true\n',
      bridgePath,
    )

    expect(merged.changed).toBe(true)
    expect(merged.forwardTo).toBeNull()
    expect(merged.warning).toBeNull()
    expect(merged.content).toBe([
      'model = "gpt-5"',
      'approval_policy = "on-request"',
      '',
      '# commando:codex-notify v1',
      managed,
      '',
      '[tui]',
      'notifications = true',
      '',
    ].join('\n'))
  })

  it('creates the file, stays idempotent, and never touches tables', () => {
    const first = mergeCodexNotify('', bridgePath)
    const second = mergeCodexNotify(first.content, bridgePath)

    expect(first.content).toBe(`# commando:codex-notify v1\n${managed}\n`)
    expect(second.changed).toBe(false)
    expect(second.content).toBe(first.content)

    const scoped = mergeCodexNotify('[profiles.work]\nnotify = ["their-notifier"]\n', bridgePath)
    expect(scoped.forwardTo).toBeNull()
    expect(scoped.content).toBe(
      `# commando:codex-notify v1\n${managed}\n\n[profiles.work]\nnotify = ["their-notifier"]\n`,
    )
  })

  it('wraps a pre-existing notifier and remembers it across reruns', () => {
    const first = mergeCodexNotify(
      'model = "x"\nnotify = [\n  "notify-send",\n  "Codex",  # label\n]\nsandbox_mode = "workspace-write"\n',
      bridgePath,
    )

    expect(first.forwardTo).toEqual(['notify-send', 'Codex'])
    expect(first.content).toBe([
      'model = "x"',
      '# commando:codex-notify v1 wrapped=["notify-send","Codex"]',
      managed,
      'sandbox_mode = "workspace-write"',
      '',
    ].join('\n'))

    const rerun = mergeCodexNotify(first.content, bridgePath)
    expect(rerun.changed).toBe(false)
    expect(rerun.forwardTo).toEqual(['notify-send', 'Codex'])

    // A hand-edited notify is the newer intent, so it is wrapped in turn.
    const edited = mergeCodexNotify(
      first.content.replace(managed, 'notify = ["their-notifier"]'),
      bridgePath,
    )
    expect(edited.forwardTo).toEqual(['their-notifier'])
    expect(edited.content).toBe([
      'model = "x"',
      '# commando:codex-notify v1 wrapped=["their-notifier"]',
      managed,
      'sandbox_mode = "workspace-write"',
      '',
    ].join('\n'))
  })

  it('leaves a notify it cannot parse alone and reports it', () => {
    const merged = mergeCodexNotify('notify = [42, "Codex"]\nmodel = "x"\n', bridgePath)

    expect(merged.changed).toBe(false)
    expect(merged.content).toBe('notify = [42, "Codex"]\nmodel = "x"\n')
    expect(merged.warning).toContain('cannot safely rewrite')
  })

  it('does not mistake bracketed text inside a multi-line string for a table', () => {
    const merged = mergeCodexNotify(
      'instructions = """\n[not a table]\nnotify = ["not a key"]\n"""\nmodel = "x"\n',
      bridgePath,
    )

    expect(merged.content).toBe([
      'instructions = """',
      '[not a table]',
      'notify = ["not a key"]',
      '"""',
      'model = "x"',
      '',
      '# commando:codex-notify v1',
      managed,
      '',
    ].join('\n'))
  })
})

describe('agent hook installer', () => {
  it('injects PR ownership and worklog guidance in OpenCode only inside tmux', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const hooks = await loadOpenCodePlugin(paths.openCodePluginPath)
    const output = { system: ['Existing instructions'] }
    vi.stubEnv('TMUX_PANE', '')
    await hooks['experimental.chat.system.transform']({}, output)
    expect(output.system).toEqual(['Existing instructions'])
    vi.stubEnv('TMUX_PANE', '%42')
    await hooks['experimental.chat.system.transform']({}, output)
    await hooks['experimental.chat.system.transform']({}, output)
    expect(output.system).toHaveLength(2)
    expect(output.system[1]).toContain(paths.prMarkerCliPath)
    expect(output.system[1]).toContain('Append its exact HTML comment')
    expect(output.system[1]).toContain(paths.sessionBriefCliPath)
    expect(output.system[1]).toContain('After the first substantive exchange, set a 3–6 word title')
    expect(output.system[1]).toContain(paths.simCliPath)
    expect(output.system[1]).toContain(paths.chatCliPath)
    expect(output.system[1]).toContain('Never open chats the user did not ask for')
    expect(output.system[1]).toContain('default location is a new session on its own worktree')
    expect(output.system[1]).toContain('--metro <port> --backend <port>')
    expect(output.system[1]).toContain('update when purpose, ports, or branch change')
    expect(output.system[1]).toContain('slim and labelled with the session and task')
    expect(output.system[1]).toMatch(/Release them with node "[^"]+commando-sim\.mjs" release when done\./)
    expect(output.system[1]).toContain('unless requested by the user')
  })

  it('hands opencode its exact resume command once the session id is known', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    vi.stubEnv('TMUX_PANE', '%42')
    const hooks = await loadOpenCodePlugin(paths.openCodePluginPath)
    const output = { system: ['base'] }
    await hooks['experimental.chat.system.transform']({}, output)
    expect(output.system[1]).not.toContain('Resume command')
    await hooks['experimental.chat.system.transform']({ sessionID: 'ses_f08700672ffenN8gLm9kPx2xb6' }, output)
    expect(output.system.at(-1)).toContain('Resume command for this conversation: opencode --yolo -s ses_f08700672ffenN8gLm9kPx2xb6')
    await hooks['experimental.chat.system.transform']({ sessionID: 'ses_x; rm -rf /' }, output)
    expect(output.system.at(-1)).not.toContain('rm -rf')
  })

  it.each([
    ['/Users/leo/.claudep', 'claudep'],
    ['/Users/leo/.claudew/', 'claudew'],
    ['/Users/leo/.claude', 'claude'],
    [undefined, 'claude'],
  ])('tells Claude its resume command for config dir %s on session start only', async (configDir, launcher) => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const settings = JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8'))
    const run = async (event: string) => {
      const command = settings.hooks[event][0].hooks[0]
      const env: NodeJS.ProcessEnv = { ...process.env, COMMANDO_PORT: '1', TMUX_PANE: '%42' }
      delete env.COMMANDO_CHAT_RESUME
      if (configDir) env.CLAUDE_CONFIG_DIR = configDir
      else delete env.CLAUDE_CONFIG_DIR
      const child = spawn(command.command, command.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: 'd227943a-841a-4dfa-94c7-afe2e0774487', prompt: 'hi' }))
      await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) })
      return JSON.parse(stdout).hookSpecificOutput.additionalContext as string
    }
    expect(await run('SessionStart')).toContain(`Resume command for this conversation: ${launcher} --resume d227943a-841a-4dfa-94c7-afe2e0774487`)
    expect(await run('UserPromptSubmit')).not.toContain('Resume command')
    expect(await run('UserPromptSubmit')).toContain('Add --brief-file <json> with a one-page brief when the question depends on a long thread.')
    // A terminal pane doesn't draw Markdown images.
    expect(await run('SessionStart')).not.toContain(CHAT_IMAGE_INSTRUCTIONS)
  })

  it('describes the chat conventions accurately and briefly', () => {
    const text = CHAT_IMAGE_INSTRUCTIONS
    expect(text.split(/(?<=\.)\s+/).length).toBeLessThanOrEqual(7)
    for (const convention of ['![Slide preview](', 'SVG', 'backticked path', ':line', 'card list', '```mermaid', '```pr-diagram', '```commando-ui',
      'choice, approve, checklist, table or stats', 'at most one interactive block per reply', 'never repeat its question in prose', 'commando-ui skill']) {
      expect(text).toContain(convention)
    }
    // Backticked existing paths are chips now, so the old advice would mislead.
    expect(text).not.toContain('is not shown')
    expect(text).not.toContain('Keep listing paths')
  })

  it('gives a chat pane its own resume command instead of the TUI launcher', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const settings = JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8'))
    const command = settings.hooks.SessionStart[0].hooks[0]
    const env: NodeJS.ProcessEnv = { ...process.env, COMMANDO_PORT: '1', TMUX_PANE: '%42', CLAUDE_CONFIG_DIR: '/Users/leo/.claudep', COMMANDO_CHAT_RESUME: '/c/scripts/commando-agent claude --config-dir /Users/leo/.claudep' }
    const child = spawn(command.command, command.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'd227943a-841a-4dfa-94c7-afe2e0774487' }))
    await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) })
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain('Resume command for this conversation: /c/scripts/commando-agent claude --config-dir /Users/leo/.claudep --resume d227943a-841a-4dfa-94c7-afe2e0774487')
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain(CHAT_IMAGE_INSTRUCTIONS)
  })

  it('emits Claude context through the installed startup/prompt command without changing permission output', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const settings = JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8'))
    const server = createServer((_request, response) => { response.writeHead(200); response.end('{}') })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse']) {
      const command = settings.hooks[event][0].hooks[0]
      const child = spawn(command.command, command.args, {
        env: { ...process.env, COMMANDO_PORT: String(address.port), TMUX_PANE: '%42' },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: 'test', prompt: 'Create the requested PR' }))
      const code = await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) })
      expect(code).toBe(0)
      if (event === 'PostToolUse') expect(stdout).toBe('')
      else expect(JSON.parse(stdout)).toMatchObject({ hookSpecificOutput: {
        hookEventName: event, additionalContext: expect.stringContaining(paths.prMarkerCliPath),
      } })
    }
  })

  it('tells Claude on its next prompt about the asks the user dismissed', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const settings = JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8'))
    const notice = 'The user dismissed your question "Push now?" (key push) without answering; don\'t ask it again unless it becomes necessary.'
    const asked: Array<string | undefined> = []
    const server = createServer((request, response) => {
      asked.push(request.url)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(request.url === '/api/session-brief/asks' ? JSON.stringify({ notices: [notice] }) : '{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')
    const run = async (event: string) => {
      const command = settings.hooks[event][0].hooks[0]
      const child = spawn(command.command, command.args, { env: { ...process.env, COMMANDO_PORT: String(address.port), TMUX_PANE: '%42' }, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: 'test', prompt: 'next' }))
      await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) })
      return JSON.parse(stdout).hookSpecificOutput.additionalContext as string
    }
    expect(await run('UserPromptSubmit')).toContain(`\n${notice}`)
    expect(asked).toContain('/api/session-brief/asks')
    // Only a prompt reads them: the daemon marks each told once it hands it out.
    asked.length = 0
    expect(await run('SessionStart')).not.toContain(notice)
    expect(asked).not.toContain('/api/session-brief/asks')
  })

  it('keeps installer writes inside the test home when profile variables are inherited', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'commando-hook-outside-'))
    cleanup.push(() => rm(outside, { recursive: true, force: true }))
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(outside, 'claude'))
    vi.stubEnv(AGENT_HOOK_TOKEN_PATH_ENV, join(outside, 'token'))

    const home = await temporaryHome()
    const installed = await new AgentHookInstaller().install()

    expect(installed.claudeSettingsPath).toBe(join(home, '.claude', 'settings.json'))
    expect(installed.claudeBridgePath).toBe(
      join(home, '.commando', 'hooks', 'commando-claude-agent-status.mjs'),
    )
    expect(installed.tokenPath).toBe(join(home, '.commando', 'agent-hook-token'))
    await expect(readdir(outside)).resolves.toEqual([])
  })

  it('ignores profile variables that point outside an overridden HOME', async () => {
    const realHome = await mkdtemp(join(tmpdir(), 'commando-hook-real-home-'))
    const isolatedHome = await mkdtemp(join(tmpdir(), 'commando-hook-isolated-home-'))
    cleanup.push(() => rm(realHome, { recursive: true, force: true }))
    cleanup.push(() => rm(isolatedHome, { recursive: true, force: true }))
    vi.stubEnv('HOME', isolatedHome)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(realHome, '.claudep'))
    vi.stubEnv('CODEX_HOME', join(realHome, '.codex'))
    vi.stubEnv(AGENT_HOOK_TOKEN_PATH_ENV, join(realHome, '.commando', 'agent-hook-token'))

    const installed = await new AgentHookInstaller().install()

    expect(installed.claudeSettingsPath).toBe(join(isolatedHome, '.claude', 'settings.json'))
    expect(installed.codexConfigPath).toBe(join(isolatedHome, '.codex', 'config.toml'))
    expect(installed.tokenPath).toBe(join(isolatedHome, '.commando', 'agent-hook-token'))
    await expect(readdir(realHome)).resolves.toEqual([])
  })

  it('honors CLAUDE_CONFIG_DIR for explicit Claude profiles', async () => {
    const home = await temporaryHome()
    const profile = join(home, '.claudep')
    vi.stubEnv('HOME', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', profile)

    const installed = await new AgentHookInstaller().install()

    expect(installed.claudeSettingsPath).toBe(join(profile, 'settings.json'))
    const settings = JSON.parse(await readFile(installed.claudeSettingsPath, 'utf8'))
    expect(settings.hooks.SessionStart).toBeDefined()
  })

  it('rejects an explicitly empty CLAUDE_CONFIG_DIR', () => {
    vi.stubEnv('HOME', '/tmp/commando-home')
    vi.stubEnv('CLAUDE_CONFIG_DIR', '   ')

    expect(() => new AgentHookInstaller()).toThrow('CLAUDE_CONFIG_DIR must not be empty')
  })

  it('preserves unrelated Claude settings and hooks', async () => {
    const home = await temporaryHome()
    const settingsPath = join(home, '.claude', 'settings.json')
    await mkdir(join(home, '.claude'))
    await writeFile(settingsPath, `${JSON.stringify({
      theme: 'dark',
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: '/usr/local/bin/existing-hook' }],
        }],
        CustomEvent: [{ matcher: 'custom', hooks: [] }],
      },
    }, null, 2)}\n`)

    const installed = await new AgentHookInstaller({ home }).install()
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'))

    expect(settings.theme).toBe('dark')
    expect(settings.hooks.CustomEvent).toEqual([{ matcher: 'custom', hooks: [] }])
    expect(settings.hooks.PreToolUse[0]).toEqual({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: '/usr/local/bin/existing-hook' }],
    })
    for (const event of CLAUDE_HOOK_EVENTS) {
      expect(settings.hooks[event]).toContainEqual({
        matcher: '',
        hooks: [{
          type: 'command',
          command: 'node',
          args: [installed.claudeBridgePath, '--commando-agent-status-hook'],
        }],
      })
    }
  })

  it('is idempotent and preserves files it does not own', async () => {
    const home = await temporaryHome()
    const installer = new AgentHookInstaller({ home })
    const unrelatedPlugin = join(home, '.config', 'opencode', 'plugins', 'unrelated.js')
    const unrelatedHook = join(home, '.commando', 'hooks', 'unrelated.sh')
    await mkdir(join(home, '.config', 'opencode', 'plugins'), { recursive: true })
    await mkdir(join(home, '.commando', 'hooks'), { recursive: true })
    await writeFile(unrelatedPlugin, 'export const unrelated = true\n')
    await writeFile(unrelatedHook, '#!/bin/sh\n')

    const paths = await installer.install()
    const firstSettings = await readFile(paths.claudeSettingsPath, 'utf8')
    const firstBridge = await readFile(paths.claudeBridgePath, 'utf8')
    const firstPlugin = await readFile(paths.openCodePluginPath, 'utf8')
    const firstCodexConfig = await readFile(paths.codexConfigPath, 'utf8')
    const firstCodexBridge = await readFile(paths.codexBridgePath, 'utf8')
    await installer.install()

    expect(await readFile(paths.claudeSettingsPath, 'utf8')).toBe(firstSettings)
    expect(await readFile(paths.claudeBridgePath, 'utf8')).toBe(firstBridge)
    expect(await readFile(paths.openCodePluginPath, 'utf8')).toBe(firstPlugin)
    expect(await readFile(paths.codexConfigPath, 'utf8')).toBe(firstCodexConfig)
    expect(await readFile(paths.codexBridgePath, 'utf8')).toBe(firstCodexBridge)
    expect(await readFile(unrelatedPlugin, 'utf8')).toBe('export const unrelated = true\n')
    expect(await readFile(unrelatedHook, 'utf8')).toBe('#!/bin/sh\n')

    const settings = JSON.parse(firstSettings)
    for (const event of CLAUDE_HOOK_EVENTS) {
      const installedHooks = settings.hooks[event]
        .flatMap((entry: { hooks?: unknown[] }) => entry.hooks ?? [])
        .filter((hook: { args?: unknown[] }) => hook.args?.includes('--commando-agent-status-hook'))
      expect(installedHooks).toHaveLength(1)
    }
  })

  it('generates provider bridges without embedding the hook token', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const token = (await readFile(paths.tokenPath, 'utf8')).trim()
    const claudeBridge = await readFile(paths.claudeBridgePath, 'utf8')
    const openCodePlugin = await readFile(paths.openCodePluginPath, 'utf8')
    const sessionBriefCli = await readFile(paths.sessionBriefCliPath, 'utf8')
    const prMarkerCli = await readFile(paths.prMarkerCliPath, 'utf8')
    const simCli = await readFile(paths.simCliPath, 'utf8')

    expect(claudeBridge).toContain('const PROVIDER = "claude"')
    expect(claudeBridge).toContain('/api/agent-status/hooks/${PROVIDER}')
    expect(claudeBridge).toContain('X-Commando-Pane')
    expect(claudeBridge).toContain('for await (const chunk of process.stdin)')
    expect(claudeBridge).toContain('prompt_id: boundedText(input.prompt_id, 200)')
    expect(claudeBridge).toContain('backgroundTasks: Array.isArray(input.background_tasks)')
    expect(claudeBridge).not.toContain('transcript_path')
    expect(openCodePlugin).toContain('/api/agent-status/hooks/opencode')
    expect(openCodePlugin).toContain("type: 'commando.turn.started'")
    expect(openCodePlugin).toContain("type: 'commando.activity.started'")
    expect(openCodePlugin).toContain("type: 'commando.activity.completed'")
    expect(openCodePlugin).toContain("'experimental.text.complete':")
    expect(openCodePlugin).not.toContain('output.output')
    expect(sessionBriefCli).toContain('/api/session-brief')
    expect(sessionBriefCli).toContain('X-Commando-Pane')
    expect(sessionBriefCli).toContain("flag === '--screenshots'")
    expect(sessionBriefCli).toContain('resolve(valueAfter(index++, flag))')
    expect(simCli).toContain('/api/sim-leases')
    expect(simCli).toContain('X-Commando-Pane')
    expect(simCli).not.toContain(token)
    expect(paths.simCliPath).toBe(join(home, '.commando', 'hooks', 'commando-sim.mjs'))
    expect((await stat(paths.simCliPath)).mode & 0o777).toBe(0o700)
    expect(prMarkerCli).toContain('/api/pane-target-marker')
    expect(prMarkerCli).toContain('X-Commando-Pane')
    for (const event of OPENCODE_HOOK_EVENTS) expect(openCodePlugin).toContain(event)
    expect(claudeBridge).not.toContain(token)
    expect(openCodePlugin).not.toContain(token)
    expect(sessionBriefCli).not.toContain(token)
    expect(prMarkerCli).not.toContain(token)
    expect((await stat(paths.claudeBridgePath)).mode & 0o777).toBe(0o600)
    expect((await stat(paths.openCodePluginPath)).mode & 0o777).toBe(0o600)
    expect((await stat(paths.sessionBriefCliPath)).mode & 0o777).toBe(0o700)
    expect((await stat(paths.prMarkerCliPath)).mode & 0o777).toBe(0o700)
    const cliExit = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [paths.sessionBriefCliPath], {
        env: { ...process.env, TMUX_PANE: '%1' },
        stdio: 'ignore',
      })
      child.on('exit', resolve)
    })
    expect(cliExit).toBe(2)
  })

  it('maps --session and --remove-session to session reference patches', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const bodies: unknown[] = []
    const server = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => { raw += chunk })
      request.on('end', () => { bodies.push(JSON.parse(raw)); response.writeHead(200); response.end('{}') })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')
    const run = (...args: string[]) => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [paths.sessionBriefCliPath, ...args], {
        env: { ...process.env, COMMANDO_PORT: String(address.port), TMUX_PANE: '%1' },
        stdio: 'ignore',
      })
      child.on('exit', resolve)
    })
    expect(await run('--session', 'claudep --resume d227943a-841a-4dfa-94c7-afe2e0774487')).toBe(0)
    expect(await run('--remove-session', 'claudep --resume d227943a-841a-4dfa-94c7-afe2e0774487')).toBe(0)
    expect(bodies).toEqual([
      { reference: { action: 'upsert', kind: 'session', value: 'claudep --resume d227943a-841a-4dfa-94c7-afe2e0774487' } },
      { reference: { action: 'remove', kind: 'session', value: 'claudep --resume d227943a-841a-4dfa-94c7-afe2e0774487' } },
    ])
  })

  it("links an aside's PRs to its main pane", async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const marker = '<!-- commando:v1 target=f6cd7500-3b37-431a-b20e-00220177d293 relation=created -->'
    const panes: unknown[] = []
    const server = createServer((request, response) => {
      panes.push(request.headers['x-commando-pane'])
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ marker }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')
    const run = (env: Record<string, string>) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [paths.prMarkerCliPath], {
        env: { ...process.env, COMMANDO_PORT: String(address.port), ...env },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('exit', (code) => resolve({ code, stdout, stderr }))
    })
    expect(await run({ COMMANDO_ASIDE: 'abcd1234', COMMANDO_ASIDE_PANE: '%7' })).toEqual({ code: 0, stdout: `${marker}\n`, stderr: '' })
    expect(panes).toEqual(['%7'])
    const unknown = await run({ COMMANDO_ASIDE: 'abcd1234' })
    expect(unknown.code).toBe(1)
    expect(unknown.stderr).toContain('This aside does not know its main pane')
    expect(panes).toHaveLength(1)
  })

  it('installs the Codex notify bridge into config.toml', async () => {
    const home = await temporaryHome()
    await mkdir(join(home, '.codex'), { recursive: true })
    await writeFile(
      join(home, '.codex', 'config.toml'),
      'model = "gpt-5"\n\n[tui]\nnotifications = true\n',
    )
    const paths = await new AgentHookInstaller({ home }).install()
    const token = (await readFile(paths.tokenPath, 'utf8')).trim()
    const bridge = await readFile(paths.codexBridgePath, 'utf8')

    expect(paths.codexBridgePath).toBe(
      join(home, '.commando', 'hooks', 'commando-codex-notify.mjs'),
    )
    expect(await readFile(paths.codexConfigPath, 'utf8')).toBe([
      'model = "gpt-5"',
      '',
      '# commando:codex-notify v1',
      `notify = ["node", "${paths.codexBridgePath}"]`,
      '',
      '[tui]',
      'notifications = true',
      '',
    ].join('\n'))
    expect(bridge).toContain('/api/agent-status/hooks/codex')
    expect(bridge).toContain('X-Commando-Pane')
    expect(bridge).toContain('const forwardTo = null')
    expect(bridge).not.toContain(token)
    expect((await stat(paths.codexBridgePath)).mode & 0o777).toBe(0o600)

    // Running it without a payload or a pane must stay silent and successful.
    const exit = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [paths.codexBridgePath], {
        env: { ...process.env, TMUX_PANE: '' },
        stdio: 'ignore',
      })
      child.on('exit', resolve)
    })
    expect(exit).toBe(0)
  })

  it('honors CODEX_HOME and leaves an unparseable notify to the operator', async () => {
    const home = await temporaryHome()
    const codexHome = join(home, 'codex-profile')
    await mkdir(codexHome, { recursive: true })
    await writeFile(join(codexHome, 'config.toml'), 'notify = [42]\n')
    vi.stubEnv('HOME', home)
    vi.stubEnv('CODEX_HOME', codexHome)

    const installed = await new AgentHookInstaller().install()

    expect(installed.codexConfigPath).toBe(join(codexHome, 'config.toml'))
    expect(await readFile(installed.codexConfigPath, 'utf8')).toBe('notify = [42]\n')
    expect(installed.codexNotifyWarning).toContain(installed.codexConfigPath)

    vi.stubEnv('CODEX_HOME', '   ')
    expect(() => new AgentHookInstaller()).toThrow('CODEX_HOME must not be empty')
  })

  it('forwards only bounded sanitized Codex metadata and chains the previous notifier', async () => {
    const home = await temporaryHome()
    const previousNotifier = join(home, 'previous-notifier.mjs')
    const forwarded = join(home, 'forwarded.txt')
    await mkdir(join(home, '.codex'), { recursive: true })
    await writeFile(
      previousNotifier,
      `import { appendFile } from 'node:fs/promises'\n` +
      `await appendFile(${JSON.stringify(forwarded)}, process.argv.slice(2).join(' ') + '\\n')\n`,
    )
    await writeFile(
      join(home, '.codex', 'config.toml'),
      `notify = ["node", ${JSON.stringify(previousNotifier)}]\n`,
    )
    const paths = await new AgentHookInstaller({ home }).install()
    const token = (await readFile(paths.tokenPath, 'utf8')).trim()
    const received: Array<{
      authorization: string | undefined
      body: Record<string, unknown>
      pane: string | undefined
    }> = []
    const server = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += chunk
        received.push({
          authorization: request.headers.authorization,
          body: JSON.parse(body),
          pane: request.headers['x-commando-pane'] as string | undefined,
        })
        response.writeHead(200)
        response.end()
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')

    try {
      expect(await readFile(paths.codexConfigPath, 'utf8')).toBe([
        `# commando:codex-notify v1 wrapped=["node",${JSON.stringify(previousNotifier)}]`,
        `notify = ["node", "${paths.codexBridgePath}"]`,
        '',
      ].join('\n'))

      const payload = JSON.stringify({
        type: 'agent-turn-complete',
        'turn-id': 'turn-1',
        'session-id': 'legacy-thread',
        cwd: '/repo',
        client: 'codex-tui',
        'input-messages': ['Rename foo\nOPENAI_API_KEY=raw-input-secret'],
        'last-assistant-message': 'Renamed foo.\nghp_1234567890abcdefghijkl\n🟢 Renamed foo to bar',
        'raw-transcript': 'raw-transcript-content',
      })
      const child = spawn(process.execPath, [paths.codexBridgePath, payload], {
        env: { ...process.env, COMMANDO_PORT: String(address.port), TMUX_PANE: '%42' },
        stdio: 'ignore',
      })
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code) => code === 0
          ? resolve()
          : reject(new Error(`Bridge exited ${code}`)))
      })
      await vi.waitFor(() => expect(received).toHaveLength(1))
      await vi.waitFor(async () => expect(await readFile(forwarded, 'utf8')).toContain(payload))

      expect(received[0].pane).toBe('%42')
      expect(received[0].authorization).toBe(`Bearer ${token}`)
      expect(received[0].body.receivedAt).toBeTypeOf('number')
      expect(received[0].body.event).toEqual({
        type: 'agent-turn-complete',
        'turn-id': 'turn-1',
        'thread-id': 'legacy-thread',
        cwd: '/repo',
        client: 'codex-tui',
        'input-messages': ['Rename foo OPENAI_API_KEY=[REDACTED]'],
        'last-assistant-message': 'Renamed foo.\n[REDACTED]\n🟢 Renamed foo to bar',
      })
      expect(JSON.stringify(received[0].body)).not.toContain('raw-transcript-content')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('forwards only bounded sanitized Claude metadata', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const token = (await readFile(paths.tokenPath, 'utf8')).trim()
    const received: Array<{
      authorization: string | undefined
      body: Record<string, unknown>
      pane: string | undefined
    }> = []
    const server = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += chunk
        // A prompt also reads the asks the user dismissed; that is not a status hook.
        if (request.url === '/api/session-brief/asks') {
          response.writeHead(200, { 'Content-Type': 'application/json' })
          response.end('{"notices":[]}')
          return
        }
        received.push({
          authorization: request.headers.authorization,
          body: JSON.parse(body),
          pane: request.headers['x-commando-pane'] as string | undefined,
        })
        response.writeHead(200)
        response.end()
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')

    try {
      const send = async (input: Record<string, unknown>) => {
        const child = spawn(process.execPath, [paths.claudeBridgePath], {
          env: { ...process.env, COMMANDO_PORT: String(address.port), TMUX_PANE: '%42' },
          stdio: ['pipe', 'ignore', 'inherit'],
        })
        child.stdin.end(JSON.stringify({ session_id: 'claude-session', ...input }))
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject)
          child.once('exit', (code) => code === 0
            ? resolve()
            : reject(new Error(`Bridge exited ${code}`)))
        })
      }

      await send({
        hook_event_name: 'UserPromptSubmit',
        prompt_id: 'prompt-1',
        source: 'startup',
        prompt: [
          'Inspect',
          'OPENAI_API_KEY=raw-prompt-secret',
          '{"api_key":"raw-json-secret"}',
          'password: raw multiword secret',
          'https://user:raw-url-secret@example.com',
          'ghp_1234567890abcdefghijkl',
        ].join('\n'),
      })
      await send({
        hook_event_name: 'UserPromptSubmit',
        prompt_id: 'synthetic-task-notification',
        prompt: '<task-notification><task-id>task-1</task-id><tool-use-id>tool-1</tool-use-id><output-file>/tmp/task.output</output-file></task-notification>',
      })
      await send({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'tool-1',
        tool_input: {
          command: 'TOKEN=raw-command-secret npm test -- raw-command-argument',
          description: 'raw command description',
        },
      })
      await send({
        hook_event_name: 'PostToolUse',
        tool_name: 'Write',
        tool_input: { file_path: '/repo/src/private.ts', content: 'raw-file-content' },
        tool_response: { content: 'raw-tool-output', diff: 'raw-diff' },
      })
      await send({
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: {
          command: 'rm raw-permission-command',
          description: 'Approve this\nSECRET=raw-attention-secret',
        },
      })
      await send({
        hook_event_name: 'TaskCreated',
        task_id: 'task-1',
        task_subject: 'Implement login\nTOKEN=raw-task-secret',
        task_description: 'raw-task-description',
      })
      await send({
        hook_event_name: 'PostToolUse',
        tool_name: 'TodoWrite',
        tool_input: {
          todos: [
            { content: 'Map current behavior', status: 'completed' },
            { content: 'Build plan support', status: 'in_progress' },
          ],
        },
        tool_response: { content: 'raw-todo-output' },
      })
      await send({
        hook_event_name: 'PostToolUse',
        tool_name: 'TaskUpdate',
        tool_input: { taskId: 'task-1', status: 'in_progress' },
        tool_response: { success: true, taskId: 'task-1' },
      })
      await send({
        hook_event_name: 'Stop',
        last_assistant_message: `Finished\nBearer raw-final-secret ${'y'.repeat(2100)}\n🟢 Shipped safely`,
        background_tasks: [{ command: 'raw-background-command' }, { prompt: 'raw-background-prompt' }],
      })

      expect(received).toHaveLength(8)
      expect(received.some(({ body }) => body.prompt_id === 'synthetic-task-notification')).toBe(false)
      for (const request of received) {
        expect(request.authorization).toBe(`Bearer ${token}`)
        expect(request.pane).toBe('%42')
      }

      const bodies = new Map(received.map(({ body }) => [body.hook_event_name, body]))
      const prompt = bodies.get('UserPromptSubmit')
      expect(prompt).toMatchObject({
        session_id: 'claude-session',
        prompt_id: 'prompt-1',
        source: 'startup',
      })
      expect(String(prompt?.intent).length).toBeLessThanOrEqual(240)
      expect(String(prompt?.intent)).toContain('Inspect OPENAI_API_KEY=[REDACTED]')
      expect(bodies.get('PreToolUse')).toMatchObject({
        activityId: 'tool-1',
        activity: { label: 'Running tests', kind: 'check', state: 'running' },
        check: { label: 'tests', status: 'running' },
      })
      const write = received.find(({ body }) => body.tool_name === 'Write')?.body
      expect(write).toMatchObject({
        activity: { label: 'Editing private.ts', kind: 'edit', state: 'completed' },
        filePath: '/repo/src/private.ts',
      })
      expect(bodies.get('PermissionRequest')).toMatchObject({
        attention: 'Approve this SECRET=[REDACTED]',
      })
      expect(bodies.get('TaskCreated')).toMatchObject({
        task: {
          id: 'task-1',
          subject: 'Implement login TOKEN=[REDACTED]',
          state: 'created',
        },
      })
      const todoWrite = received.find(({ body }) => body.tool_name === 'TodoWrite')?.body
      expect(todoWrite).toMatchObject({
        taskSnapshot: [
          { content: 'Map current behavior', status: 'completed', priority: 'medium' },
          { content: 'Build plan support', status: 'in_progress', priority: 'medium' },
        ],
      })
      const taskUpdate = received.find(({ body }) => body.tool_name === 'TaskUpdate')?.body
      expect(taskUpdate).toMatchObject({
        taskPatch: { id: 'task-1', status: 'in_progress' },
      })
      expect(String(bodies.get('Stop')?.finalMessage).length).toBeLessThanOrEqual(2000)
      expect(String(bodies.get('Stop')?.finalMessage)).toMatch(/\n🟢 Shipped safely$/)
      expect(bodies.get('Stop')).toMatchObject({ backgroundTasks: 2 })

      const serialized = JSON.stringify(received)
      for (const rawValue of [
        'raw-prompt-secret',
        'raw-json-secret',
        'raw multiword secret',
        'raw-url-secret',
        'ghp_1234567890abcdefghijkl',
        'raw-command-secret',
        'raw-command-argument',
        'raw-file-content',
        'raw-tool-output',
        'raw-diff',
        'raw-attention-secret',
        'raw-task-secret',
        'raw-task-description',
        'raw-todo-output',
        'raw-final-secret',
        'raw-background-command',
        'raw-background-prompt',
      ]) expect(serialized).not.toContain(rawValue)
      expect(serialized).not.toContain('tool_input')
      expect(serialized).not.toContain('tool_response')
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  it('reports PRs the agent just created from its own tool output', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const received: Array<Record<string, unknown>> = []
    const server = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += chunk
        received.push(JSON.parse(body) as Record<string, unknown>)
        response.writeHead(200)
        response.end()
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')
    try {
      const send = async (input: Record<string, unknown>) => {
        const child = spawn(process.execPath, [paths.claudeBridgePath], {
          env: { ...process.env, COMMANDO_PORT: String(address.port), TMUX_PANE: '%42' },
          stdio: ['pipe', 'ignore', 'inherit'],
        })
        child.stdin.end(JSON.stringify({ session_id: 'claude-session', hook_event_name: 'PostToolUse', ...input }))
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject)
          child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Bridge exited ${code}`)))
        })
      }
      await send({ tool_name: 'Bash', tool_input: { command: 'gh pr create --title x --body-file /tmp/b.md' },
        tool_response: { stdout: 'https://github.com/acme/widgets/pull/42\nhttps://github.com/acme/widgets/pull/42\n', stderr: '' } })
      await send({ tool_name: 'mcp__github__create_pull_request', tool_input: {},
        tool_response: [{ type: 'text', text: '{"html_url":"https://github.com/acme/gadgets/pull/7"}' }] })
      await send({ tool_name: 'Bash', tool_input: { command: 'gh pr view 9' },
        tool_response: { stdout: 'https://github.com/acme/widgets/pull/9', stderr: '' } })
      await send({ tool_name: 'Read', tool_input: { file_path: '/repo/notes.md' }, tool_response: 'https://github.com/acme/widgets/pull/8' })

      expect(received.map((body) => body.createdPullRequests)).toEqual([
        [{ repo: 'acme/widgets', number: 42 }],
        [{ repo: 'acme/gadgets', number: 7 }],
        undefined,
        undefined,
      ])
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  it('reports PRs the agent pushed to or commented on', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const received: Array<Record<string, unknown>> = []
    const server = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += chunk
        received.push(JSON.parse(body) as Record<string, unknown>)
        response.writeHead(200)
        response.end()
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')
    try {
      const send = async (input: Record<string, unknown>) => {
        const child = spawn(process.execPath, [paths.claudeBridgePath], {
          env: { ...process.env, COMMANDO_PORT: String(address.port), TMUX_PANE: '%42' },
          stdio: ['pipe', 'ignore', 'inherit'],
        })
        child.stdin.end(JSON.stringify({ session_id: 'claude-session', hook_event_name: 'PostToolUse', cwd: '/work/app', ...input }))
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject)
          child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Bridge exited ${code}`)))
        })
      }
      await send({ tool_name: 'Bash', tool_input: { command: 'cd ../api && git push -u origin feat 2>&1 | tail -2' }, tool_response: { stdout: '', stderr: '' } })
      await send({ tool_name: 'Bash', tool_input: { command: "gh pr review https://github.com/acme/widgets/pull/5 --approve -b 'raw-review-body'" }, tool_response: { stdout: '', stderr: '' } })
      await send({ tool_name: 'Bash', tool_input: { command: 'echo "git push origin feat"' }, tool_response: { stdout: '', stderr: '' } })

      expect(received.map((body) => [body.impactedPullRequests, body.cwd])).toEqual([
        [[{ relation: 'pushed', cwd: '/work/app/../api', remote: 'origin', branch: 'feat' }], '/work/app'],
        [[{ relation: 'reviewed', cwd: '/work/app', repo: 'acme/widgets', number: 5 }], '/work/app'],
        [undefined, undefined],
      ])
      expect(JSON.stringify(received)).not.toContain('raw-review-body')
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  it('returns Claude question answers through PermissionRequest hook output', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const received: Record<string, unknown>[] = []
    const server = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += chunk
        received.push(JSON.parse(body) as Record<string, unknown>)
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({
          answer: { action: 'answer', answers: [['Production']] },
        }))
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')

    try {
      const child = spawn(process.execPath, [paths.claudeBridgePath], {
        env: { ...process.env, COMMANDO_PORT: String(address.port), TMUX_PANE: '%42' },
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      let output = ''
      child.stdout.on('data', (chunk) => { output += chunk })
      child.stdin.end(JSON.stringify({
        hook_event_name: 'PermissionRequest',
        session_id: 'claude-session',
        session_title: 'Release review',
        tool_name: 'AskUserQuestion',
        tool_input: {
          questions: [{
            header: 'Target',
            question: 'Which target?',
            options: [
              { label: 'Production', description: 'Ship now' },
              { label: 'Staging', description: 'Review first' },
            ],
            multiSelect: false,
          }],
        },
      }))
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code) => code === 0
          ? resolve()
          : reject(new Error(`Bridge exited ${code}`)))
      })

      expect(received[0]).toMatchObject({
        session_title: 'Release review',
        request: {
          kind: 'question',
          prompt: 'Which target?',
          questions: [{
            question: 'Which target?',
            options: [{ label: 'Production' }, { label: 'Staging' }],
          }],
        },
      })
      expect(JSON.parse(output)).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'allow',
            updatedInput: {
              questions: [{
                header: 'Target',
                question: 'Which target?',
                options: [
                  { label: 'Production', description: 'Ship now' },
                  { label: 'Staging', description: 'Review first' },
                ],
                multiSelect: false,
              }],
              answers: { 'Which target?': 'Production' },
            },
          },
        },
      })
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  it('answers OpenCode permission and question events through its SDK client', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const permissionReply = vi.fn(async () => ({ data: true }))
    const questionReply = vi.fn(async () => ({ data: true }))
    vi.stubEnv('TMUX_PANE', '%42')
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { event: OpenCodeEvent }
      const answer = body.event.type === 'permission.asked'
        ? { action: 'allow_once' }
        : { action: 'answer', answers: [['Production']] }
      return new Response(JSON.stringify({ answer }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))
    const plugin = await loadOpenCodePlugin(paths.openCodePluginPath, {
      permission: { reply: permissionReply },
      question: { reply: questionReply },
    })

    plugin.event({
      event: {
        type: 'session.created',
        properties: { info: { id: 'main', title: 'Release review' } },
      },
    })
    await plugin.event({
      event: {
        type: 'permission.asked',
        properties: { sessionID: 'main', id: 'permission-1', permission: 'bash' },
      },
    })
    await plugin.event({
      event: {
        type: 'question.asked',
        properties: {
          sessionID: 'main',
          id: 'question-1',
          questions: [{
            header: 'Target',
            question: 'Which target?',
            options: [{ label: 'Production', description: 'Ship now' }],
          }],
        },
      },
    })

    expect(permissionReply).toHaveBeenCalledWith({
      requestID: 'permission-1',
      directory: '/workspace',
      reply: 'once',
    })
    expect(questionReply).toHaveBeenCalledWith({
      requestID: 'question-1',
      directory: '/workspace',
      answers: [['Production']],
    })
  })

  it('delivers OpenCode question replies while the original ask is still waiting', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const requests: OpenCodeEvent[] = []
    let releaseAsk: (() => void) | undefined
    let markAskStarted: (() => void) | undefined
    const askStarted = new Promise<void>((resolve) => {
      markAskStarted = resolve
    })
    const askReleased = new Promise<void>((resolve) => {
      releaseAsk = resolve
    })
    vi.stubEnv('TMUX_PANE', '%42')
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { event: OpenCodeEvent }
      requests.push(body.event)
      if (body.event.type === 'question.asked') {
        markAskStarted?.()
        await askReleased
      }
      return new Response(null, { status: 200 })
    }))
    const plugin = await loadOpenCodePlugin(paths.openCodePluginPath)
    plugin.event({
      event: {
        type: 'session.created',
        properties: { info: { id: 'main', title: 'Release review' } },
      },
    })

    const asking = plugin.event({
      event: {
        type: 'question.asked',
        properties: {
          sessionID: 'main',
          id: 'question-1',
          questions: [{ question: 'Which target?', options: [] }],
        },
      },
    })
    await askStarted
    await plugin.event({
      event: {
        type: 'question.replied',
        properties: { sessionID: 'main', requestID: 'question-1' },
      },
    })

    expect(requests.map((event) => event.type)).toEqual(['question.asked', 'question.replied'])
    releaseAsk?.()
    await asking
  })

  it('serializes sanitized OpenCode metadata and filters child sessions', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const requests: Array<{ directory: string; event: OpenCodeEvent }> = []
    vi.stubEnv('TMUX_PANE', '%42')
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as { directory: string; event: OpenCodeEvent }
      if (requests.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      requests.push(request)
      return new Response(null, { status: 200 })
    }))
    const plugin = await loadOpenCodePlugin(paths.openCodePluginPath)
    const send = (type: string, sessionID: string, properties: Record<string, unknown> = {}) =>
      plugin.event({ event: { type, properties: { sessionID, ...properties } } })

    plugin.event({
      event: {
        type: 'session.created',
        properties: { sessionID: 'child', info: { id: 'child', parentID: 'main' } },
      },
    })
    const deliveries = [
      send('session.status', 'main', { status: { type: 'busy' } }),
      plugin['chat.message'](
        { sessionID: 'main' },
        {
          message: { parts: ['raw-message-array'] },
          parts: [{ type: 'text', text: 'Fix login\nAPI_TOKEN=raw-intent-secret' }],
        },
      ),
      plugin['tool.execute.before'](
        { tool: 'bash', sessionID: 'main', callID: 'call-typecheck' },
        { args: { command: 'npm run typecheck -- raw-command-argument' } },
      ),
      plugin['tool.execute.after'](
        {
          tool: 'bash',
          sessionID: 'main',
          callID: 'call-typecheck',
          args: { command: 'npm run typecheck -- raw-command-argument' },
        },
        { output: 'raw-tool-output', metadata: { exit: 0 } },
      ),
      plugin['tool.execute.before'](
        { tool: 'edit', sessionID: 'main' },
        { args: { filePath: '/repo/src/app.ts', content: 'raw-file-content' } },
      ),
      plugin['tool.execute.after'](
        {
          tool: 'edit',
          sessionID: 'main',
          args: { filePath: '/repo/src/app.ts', content: 'raw-file-content' },
        },
        { output: 'raw-edit-output' },
      ),
      send('permission.asked', 'main', {
        id: 'permission-1',
        permission: 'shell\nTOKEN=raw-permission-secret',
        patterns: ['raw-permission-pattern'],
      }),
      send('question.asked', 'main', {
        id: 'question-1',
        questions: [{
          question: 'Choose target\nSECRET=raw-question-secret',
          options: [{ label: 'Deploy\nTOKEN=raw-question-option-secret' }],
        }],
      }),
      send('session.status', 'main', {
        status: {
          type: 'retry',
          attempt: 2,
          next: 10,
          message: 'Retrying\nBearer raw-retry-secret',
          action: { message: 'raw-retry-action' },
        },
      }),
      send('session.error', 'main', {
        error: {
          name: 'APIError',
          data: { message: 'Failed\nAPI_KEY=raw-error-secret', responseBody: 'raw-error-body' },
        },
      }),
      send('todo.updated', 'main', {
        todos: Array.from({ length: 21 }, (_, index) => ({
          id: `todo-${index}`,
          content: index === 0
            ? 'Implement auth\nTOKEN=raw-todo-secret'
            : `Todo ${index}`,
          status: index === 0 ? 'in_progress' : 'pending',
          priority: 'high',
          createdAt: 100 + index,
          updatedAt: 200 + index,
          output: 'raw-todo-output',
        })),
      }),
      send('session.diff', 'main', {
        diff: Array.from({ length: 21 }, (_, index) => ({
          file: `src/file-${index}.ts`,
          additions: index + 1,
          deletions: index,
          patch: 'raw-diff-patch',
        })),
      }),
      plugin.event({
        event: {
          type: 'file.edited',
          properties: { file: '/repo/src/app.ts', content: 'raw-edited-content' },
        },
      }),
      send('session.status', 'child', { status: { type: 'busy' } }),
      plugin['chat.message'](
        { sessionID: 'child' },
        { parts: [{ type: 'text', text: 'raw-child-prompt' }] },
      ),
      plugin['tool.execute.before'](
        { tool: 'bash', sessionID: 'child' },
        { args: { command: 'npm test raw-child-command' } },
      ),
    ].filter((delivery): delivery is Promise<void> => delivery !== undefined)

    plugin['experimental.text.complete'](
      { sessionID: 'main' },
      { text: 'Completed work\nBearer raw-final-secret\n🟢 Shipped safely' },
    )
    const finalDeliveries = [
      send('session.idle', 'main'),
      send('session.status', 'next', { status: { type: 'busy' } }),
    ].filter((delivery): delivery is Promise<void> => delivery !== undefined)
    deliveries.push(...finalDeliveries)
    await Promise.all(deliveries)

    expect(requests.map(({ event }) => event.type)).toEqual([
      'session.status',
      'commando.turn.started',
      'commando.activity.started',
      'commando.activity.completed',
      'commando.activity.started',
      'commando.activity.completed',
      'permission.asked',
      'question.asked',
      'session.status',
      'session.error',
      'todo.updated',
      'session.diff',
      'file.edited',
      'session.idle',
      'session.status',
    ])
    expect(requests.every(({ directory }) => directory === '/workspace')).toBe(true)
    const events = requests.map(({ event }) => event)
    expect(events[1]?.properties).toMatchObject({
      sessionID: 'main',
      intent: 'Fix login API_TOKEN=[REDACTED]',
    })
    expect(events[2]?.properties).toMatchObject({
      activityId: 'call-typecheck',
      activity: { label: 'Running typecheck', kind: 'check', state: 'running' },
      check: { label: 'typecheck', status: 'running' },
    })
    expect(events[3]?.properties).toMatchObject({
      activityId: 'call-typecheck',
      activity: { label: 'Running typecheck', kind: 'check', state: 'completed' },
      check: { label: 'typecheck', status: 'passed' },
    })
    expect(events[4]?.properties).toMatchObject({
      activity: { label: 'Editing app.ts', kind: 'edit', state: 'running' },
      filePath: '/repo/src/app.ts',
    })
    expect(events[6]?.properties).toMatchObject({
      attention: 'shell TOKEN=[REDACTED]',
    })
    expect(events[7]?.properties).toMatchObject({
      attention: 'Choose target SECRET=[REDACTED]',
    })
    expect(events[8]?.properties.status).toEqual({
      type: 'retry',
      attempt: 2,
      next: 10,
      message: 'Retrying Bearer [REDACTED]',
    })
    expect(events[9]?.properties.error).toBe('Failed API_KEY=[REDACTED]')
    expect(events[10]?.properties.todos).toHaveLength(20)
    expect(events[10]?.properties.todos).toContainEqual({
      id: 'todo-0',
      content: 'Implement auth TOKEN=[REDACTED]',
      status: 'in_progress',
      priority: 'high',
      createdAt: 100,
      updatedAt: 200,
    })
    expect(events[11]?.properties.diff).toHaveLength(20)
    expect(events[11]?.properties.diff).toContainEqual({
      file: 'src/file-0.ts',
      additions: 1,
      deletions: 0,
    })
    expect(events[12]?.properties).toMatchObject({
      sessionID: 'main',
      filePath: '/repo/src/app.ts',
    })
    expect(events[13]?.properties).toMatchObject({
      sessionID: 'main',
      finalMessage: 'Completed work\nBearer [REDACTED]\n🟢 Shipped safely',
    })
    expect(events[13]?.properties.todos).toEqual(events[10]?.properties.todos)
    expect(events[13]?.properties.diff).toEqual(events[11]?.properties.diff)
    expect(events[14]?.properties.sessionID).toBe('next')

    const serialized = JSON.stringify(requests)
    for (const rawValue of [
      'raw-message-array',
      'raw-intent-secret',
      'raw-command-argument',
      'raw-tool-output',
      'raw-file-content',
      'raw-edit-output',
      'raw-permission-secret',
      'raw-permission-pattern',
      'raw-question-secret',
      'raw-question-option-secret',
      'raw-retry-secret',
      'raw-retry-action',
      'raw-error-secret',
      'raw-error-body',
      'raw-todo-secret',
      'raw-todo-output',
      'raw-diff-patch',
      'raw-edited-content',
      'raw-child-prompt',
      'raw-child-command',
      'raw-final-secret',
    ]) expect(serialized).not.toContain(rawValue)
    expect(serialized).not.toContain('"args"')
    expect(serialized).not.toContain('"output"')
    expect(serialized).not.toContain('"parts"')
  })

  it('clears OpenCode turn caches, redacts common credentials, and reports failed checks', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const requests: OpenCodeEvent[] = []
    vi.stubEnv('TMUX_PANE', '%42')
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as { event: OpenCodeEvent }
      requests.push(request.event)
      return new Response(null, { status: 200 })
    }))
    const plugin = await loadOpenCodePlugin(paths.openCodePluginPath)
    const send = (type: string, properties: Record<string, unknown> = {}) =>
      plugin.event({ event: { type, properties: { sessionID: 'main', ...properties } } })

    const firstTurn = [
      plugin['chat.message'](
        { sessionID: 'main' },
        {
          parts: [{
            type: 'text',
            text: [
              '{"api_key":"raw-json-secret"}',
              'password: raw multiword secret',
              'https://user:raw-url-secret@example.com',
              'ghp_1234567890abcdefghijkl',
              'AWS_SECRET_ACCESS_KEY=raw-aws-secret-key',
              'ASIA1234567890ABCDEF',
              'eyJheader123.payload123.signature123',
              '-----BEGIN PRIVATE KEY-----\nraw-private-key\n-----END PRIVATE KEY-----',
            ].join('\n'),
          }],
        },
      ),
      plugin['tool.execute.before'](
        { tool: 'bash', sessionID: 'main', callID: 'failed-check' },
        { args: { command: 'npm test' } },
      ),
      plugin['tool.execute.after'](
        { tool: 'bash', sessionID: 'main', callID: 'failed-check', args: { command: 'npm test' } },
        { metadata: { exit: null } },
      ),
      send('todo.updated', {
        todos: [{ content: 'First turn todo', status: 'completed', priority: 'high' }],
      }),
      send('session.diff', {
        diff: [{ file: 'src/private.ts', additions: 1, deletions: 0 }],
      }),
    ].filter((delivery): delivery is Promise<void> => delivery !== undefined)
    plugin['experimental.text.complete'](
      { sessionID: 'main' },
      { text: 'First turn result' },
    )
    firstTurn.push(send('session.idle') as Promise<void>)
    await Promise.all(firstTurn)

    await plugin['chat.message'](
      { sessionID: 'main' },
      { parts: [{ type: 'text', text: 'Second turn' }] },
    )
    await send('session.idle')

    const failedCheck = requests.find((event) => (
      event.type === 'commando.activity.completed' && event.properties.activityId === 'failed-check'
    ))
    expect(failedCheck?.properties).toMatchObject({
      activity: { state: 'failed' },
      check: { label: 'tests', status: 'failed' },
    })
    const idleEvents = requests.filter((event) => event.type === 'session.idle')
    expect(idleEvents[0]?.properties).toMatchObject({
      finalMessage: 'First turn result',
      todos: [{ content: 'First turn todo' }],
      diff: [{ file: 'src/private.ts' }],
    })
    expect(idleEvents[1]?.properties).not.toHaveProperty('finalMessage')
    expect(idleEvents[1]?.properties).not.toHaveProperty('todos')
    expect(idleEvents[1]?.properties).not.toHaveProperty('diff')

    const serialized = JSON.stringify(requests)
    for (const secret of [
      'raw-json-secret',
      'raw multiword secret',
      'raw-url-secret',
      'ghp_1234567890abcdefghijkl',
      'raw-aws-secret-key',
      'ASIA1234567890ABCDEF',
      'eyJheader123.payload123.signature123',
      'raw-private-key',
    ]) expect(serialized).not.toContain(secret)
  })
})

describe('Muse hooks', () => {
  async function museHome(settings?: Record<string, unknown>): Promise<string> {
    const home = await temporaryHome()
    await mkdir(join(home, '.config', 'muse'), { recursive: true })
    if (settings) await writeFile(join(home, '.config', 'muse', 'settings.json'), JSON.stringify(settings))
    return home
  }

  async function runMuseHook(command: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv) {
    // Muse runs hook commands through the shell.
    const child = spawn('/bin/sh', ['-c', command], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stdin.end(JSON.stringify(input))
    const code = await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) })
    return { code, stdout }
  }

  it('skips Muse until it has created its config folder', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    expect(paths.museHooksInstalled).toBe(false)
    await expect(stat(paths.museSettingsPath)).rejects.toThrow()
    await expect(stat(paths.museBridgePath)).rejects.toThrow()
  })

  it('adds shell-command hooks for every supported event and keeps the user\'s own settings', async () => {
    const home = await museHome({
      schema_version: 1,
      contributor_mode_enabled: true,
      hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'say done' }] }] },
    })
    const paths = await new AgentHookInstaller({ home }).install()
    expect(paths.museHooksInstalled).toBe(true)
    expect(paths.museSettingsPath).toBe(join(home, '.config', 'muse', 'settings.json'))
    await new AgentHookInstaller({ home }).install()
    const settings = JSON.parse(await readFile(paths.museSettingsPath, 'utf8'))
    expect(settings.schema_version).toBe(1)
    expect(settings.contributor_mode_enabled).toBe(true)
    expect(Object.keys(settings.hooks).sort()).toEqual([...MUSE_HOOK_EVENTS].sort())
    const ours = { matcher: '', hooks: [{ type: 'command', command: `node '${paths.museBridgePath}' --commando-agent-status-hook` }] }
    expect(settings.hooks.Stop).toEqual([{ matcher: '', hooks: [{ type: 'command', command: 'say done' }] }, ours])
    for (const event of MUSE_HOOK_EVENTS) expect(settings.hooks[event].at(-1)).toEqual(ours)
    expect((await stat(paths.museBridgePath)).mode & 0o777).toBe(0o600)
  })

  it('creates a versioned settings file and honors XDG_CONFIG_HOME inside the home', async () => {
    const home = await temporaryHome()
    const config = join(home, 'xdg')
    await mkdir(join(config, 'muse'), { recursive: true })
    vi.stubEnv('XDG_CONFIG_HOME', config)
    const paths = await new AgentHookInstaller().install()
    expect(paths.museSettingsPath).toBe(join(config, 'muse', 'settings.json'))
    expect(JSON.parse(await readFile(paths.museSettingsPath, 'utf8')).schema_version).toBe(1)
  })

  it('reports the main Muse conversation as muse and ignores its background threads', async () => {
    const home = await museHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const command = JSON.parse(await readFile(paths.museSettingsPath, 'utf8')).hooks.SessionStart[0].hooks[0].command
    const received: Array<{ url: string | undefined; body: Record<string, unknown> }> = []
    const server = createServer((request, response) => {
      void (async () => {
        let body = ''
        for await (const chunk of request) body += chunk
        received.push({ url: request.url, body: JSON.parse(body) })
        response.writeHead(200)
        response.end('{}')
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not bind')
    const session = '01a14d9e-e25f-7530-a907-d8b1d5347eda'
    const env = { COMMANDO_PORT: String(address.port), TMUX_PANE: '%42', MUSE_SESSION_ID: session }

    const start = await runMuseHook(command, { hook_event_name: 'SessionStart', session_id: session }, { ...env, MUSE_THREAD_ID: session })
    expect(start.code).toBe(0)
    const context = JSON.parse(start.stdout).hookSpecificOutput.additionalContext
    expect(context).toContain(paths.prMarkerCliPath)
    expect(context).toContain(`Resume command for this conversation: muse --yolo resume ${session}`)

    const reminder = await runMuseHook(command, { hook_event_name: 'SubagentStart', session_id: 'child', subagent_id: 'skill-reminder' }, { ...env, MUSE_THREAD_ID: 'child' })
    expect(reminder).toEqual({ code: 0, stdout: '' })
    await runMuseHook(command, { hook_event_name: 'PermissionRequest', session_id: session, tool_name: 'shell', tool_input: { command: 'ls' } }, { ...env, MUSE_THREAD_ID: session })

    // Muse strips TMUX_PANE and COMMANDO_PORT from a hook's environment; the bridge
    // reads them from the Muse process instead, played here by a node parent.
    const parent = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process')
      const env = { ...process.env }
      delete env.TMUX_PANE
      delete env.COMMANDO_PORT
      const child = spawn('/bin/sh', ['-c', process.argv[1]], { env, stdio: ['pipe', 'inherit', 'inherit'] })
      process.stdin.pipe(child.stdin)
      child.on('exit', (code) => process.exit(code))
    `, command], { env: { ...process.env, ...env, MUSE_THREAD_ID: session }, stdio: ['pipe', 'ignore', 'inherit'] })
    parent.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: session, last_assistant_message: 'Done' }))
    expect(await new Promise((resolve, reject) => { parent.on('exit', resolve); parent.on('error', reject) })).toBe(0)

    expect(received.map((entry) => [entry.url, entry.body.hook_event_name, entry.body.session_id])).toEqual([
      ['/api/agent-status/hooks/muse', 'SessionStart', session],
      ['/api/agent-status/hooks/muse', 'PermissionRequest', session],
      ['/api/agent-status/hooks/muse', 'Stop', session],
    ])
    // Muse prompts are answered in Muse; the bridge never holds one open.
    expect(received[1]!.body.request).toBeUndefined()
  })

  it('skips a Muse config it cannot safely update and still installs every other agent', async () => {
    const home = await temporaryHome()
    const real = join(home, 'dotfiles-muse.json')
    await writeFile(real, '{"schema_version":1}')
    await mkdir(join(home, '.config', 'muse'), { recursive: true })
    await symlink(real, join(home, '.config', 'muse', 'settings.json'))
    const paths = await new AgentHookInstaller({ home }).install()
    expect(paths).toMatchObject({ museHooksInstalled: false, museHooksWarning: expect.stringContaining('symbolic link') })
    expect(JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8')).hooks.Stop).toHaveLength(1)
    expect(await readFile(real, 'utf8')).toBe('{"schema_version":1}')
  })

  it('tells a Muse chat its chat resume command, read from the Muse process', async () => {
    const home = await museHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const command = JSON.parse(await readFile(paths.museSettingsPath, 'utf8')).hooks.SessionStart[0].hooks[0].command
    const chat = '/c/scripts/commando-agent muse --permission-mode default'
    const session = '01a14d9e-e25f-7530-a907-d8b1d5347eda'
    // The node parent plays the Muse process: it has the variables, the hook does not.
    const parent = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process')
      const env = { ...process.env }
      for (const name of ['TMUX_PANE', 'COMMANDO_PORT', 'COMMANDO_CHAT_RESUME', 'COMMANDO_CHAT_RESUME_B64']) delete env[name]
      const child = spawn('/bin/sh', ['-c', process.argv[1]], { env, stdio: ['pipe', 'inherit', 'inherit'] })
      process.stdin.pipe(child.stdin)
      child.on('exit', (code) => process.exit(code))
    `, command], { env: { ...process.env, TMUX_PANE: '%42', COMMANDO_PORT: '1', MUSE_SESSION_ID: session, MUSE_THREAD_ID: session, COMMANDO_CHAT_RESUME_B64: Buffer.from(chat).toString('base64') }, stdio: ['pipe', 'pipe', 'inherit'] })
    let stdout = ''
    parent.stdout.on('data', (chunk) => { stdout += chunk })
    parent.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: session }))
    await new Promise((resolve, reject) => { parent.on('exit', resolve); parent.on('error', reject) })
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain(`Resume command for this conversation: ${chat} --resume ${session}`)
  })

  it('repairs Muse hooks left pointing at a departed bridge', async () => {
    const home = await museHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const departed = join(home, "it's gone", 'commando-muse-agent-status.mjs')
    const settings = JSON.parse(await readFile(paths.museSettingsPath, 'utf8'))
    for (const event of MUSE_HOOK_EVENTS) settings.hooks[event].at(-1).hooks[0].command = `node '${departed.replaceAll("'", `'"'"'`)}' --commando-agent-status-hook`
    await writeFile(paths.museSettingsPath, JSON.stringify(settings))

    expect(await repairAgentStatusHooks({ home })).toEqual({ repaired: true, staleBridgePaths: [departed] })
    const repaired = JSON.parse(await readFile(paths.museSettingsPath, 'utf8'))
    for (const event of MUSE_HOOK_EVENTS) {
      expect(repaired.hooks[event]).toEqual([{ matcher: '', hooks: [{ type: 'command', command: `node '${paths.museBridgePath}' --commando-agent-status-hook` }] }])
    }
    expect(await repairAgentStatusHooks({ home })).toEqual({ repaired: false, staleBridgePaths: [] })
  })
})

describe('agent hook repair', () => {
  it('rewrites hooks left pointing at a bridge that no longer exists', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const departed = join(home, 'departed', 'commando-claude-agent-status.mjs')
    const settings = JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8'))
    for (const event of CLAUDE_HOOK_EVENTS) {
      settings.hooks[event].at(-1).hooks[0].args[0] = departed
    }
    await writeFile(paths.claudeSettingsPath, `${JSON.stringify(settings, null, 2)}\n`)

    const repair = await repairAgentStatusHooks({ home })

    expect(repair).toEqual({ repaired: true, staleBridgePaths: [departed] })
    const repaired = JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8'))
    for (const event of CLAUDE_HOOK_EVENTS) {
      expect(repaired.hooks[event].at(-1).hooks[0].args).toEqual([
        paths.claudeBridgePath,
        '--commando-agent-status-hook',
      ])
    }
  })

  it('restores a bridge deleted from underneath healthy settings', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    await rm(paths.claudeBridgePath)

    const repair = await repairAgentStatusHooks({ home })

    expect(repair).toEqual({ repaired: true, staleBridgePaths: [paths.claudeBridgePath] })
    expect((await stat(paths.claudeBridgePath)).mode & 0o777).toBe(0o600)
  })

  it('leaves installed hooks and profiles without Commando hooks untouched', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()

    expect(await repairAgentStatusHooks({ home })).toEqual({
      repaired: false,
      staleBridgePaths: [],
    })

    const foreign = await temporaryHome()
    const foreignSettingsPath = join(foreign, '.claude', 'settings.json')
    const foreignSettings = `${JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/local/bin/other-hook' }] }] },
    }, null, 2)}\n`
    await mkdir(join(foreign, '.claude'), { recursive: true })
    await writeFile(foreignSettingsPath, foreignSettings)

    expect(await repairAgentStatusHooks({ home: foreign })).toEqual({
      repaired: false,
      staleBridgePaths: [],
    })
    expect(await readFile(foreignSettingsPath, 'utf8')).toBe(foreignSettings)
    await expect(stat(join(foreign, '.commando', 'hooks'))).rejects.toThrow()
    expect(paths.claudeBridgePath).not.toBe(join(foreign, '.commando', 'hooks'))
  })

  it('rewrites a Codex notify left pointing at a departed bridge', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const departed = join(home, 'departed', 'commando-codex-notify.mjs')
    await writeFile(paths.codexConfigPath, [
      '# commando:codex-notify v1',
      `notify = ["node", "${departed}"]`,
      '',
    ].join('\n'))

    const repair = await repairAgentStatusHooks({ home })

    expect(repair).toEqual({ repaired: true, staleBridgePaths: [departed] })
    expect(await readFile(paths.codexConfigPath, 'utf8')).toBe([
      '# commando:codex-notify v1',
      `notify = ["node", "${paths.codexBridgePath}"]`,
      '',
    ].join('\n'))
    expect((await stat(paths.codexBridgePath)).mode & 0o777).toBe(0o600)
  })

  it('restores a Codex bridge deleted from underneath a healthy notify', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const notify = await readFile(paths.codexConfigPath, 'utf8')
    await rm(paths.codexBridgePath)

    const repair = await repairAgentStatusHooks({ home })

    expect(repair).toEqual({ repaired: true, staleBridgePaths: [paths.codexBridgePath] })
    expect(await readFile(paths.codexConfigPath, 'utf8')).toBe(notify)
    expect((await stat(paths.codexBridgePath)).mode & 0o777).toBe(0o600)
  })

  it('keeps a notify Commando does not manage out of a Claude repair', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const foreignNotify = 'notify = ["/usr/local/bin/my-notifier"]\n'
    await writeFile(paths.codexConfigPath, foreignNotify)
    await rm(paths.claudeBridgePath)

    const repair = await repairAgentStatusHooks({ home })

    expect(repair).toEqual({ repaired: true, staleBridgePaths: [paths.claudeBridgePath] })
    expect(await readFile(paths.codexConfigPath, 'utf8')).toBe(foreignNotify)
  })

  it('never creates a Codex config for a home that has none', async () => {
    const home = await temporaryHome()
    const settingsPath = join(home, '.claude', 'settings.json')
    await mkdir(join(home, '.claude'), { recursive: true })
    await writeFile(settingsPath, `${JSON.stringify({
      hooks: {
        Stop: [{
          matcher: '',
          hooks: [{
            type: 'command',
            command: 'node',
            args: [join(home, 'gone.mjs'), '--commando-agent-status-hook'],
          }],
        }],
      },
    }, null, 2)}\n`)

    const repair = await repairAgentStatusHooks({ home })

    expect(repair).toEqual({ repaired: true, staleBridgePaths: [join(home, 'gone.mjs')] })
    await expect(stat(join(home, '.codex', 'config.toml'))).rejects.toThrow()
  })

  it('never repairs a Codex config outside the running home', async () => {
    const elsewhere = await temporaryHome()
    const elsewherePaths = await new AgentHookInstaller({ home: elsewhere }).install()
    const before = await readFile(elsewherePaths.codexConfigPath, 'utf8')
    await rm(elsewherePaths.codexBridgePath)

    await temporaryHome()
    vi.stubEnv('CODEX_HOME', join(elsewhere, '.codex'))

    expect(await repairAgentStatusHooks()).toEqual({ repaired: false, staleBridgePaths: [] })
    expect(await readFile(elsewherePaths.codexConfigPath, 'utf8')).toBe(before)
    await expect(stat(elsewherePaths.codexBridgePath)).rejects.toThrow()
  })

  it('never repairs a profile outside the running home', async () => {
    const elsewhere = await temporaryHome()
    const elsewherePaths = await new AgentHookInstaller({ home: elsewhere }).install()
    const before = await readFile(elsewherePaths.claudeSettingsPath, 'utf8')
    await rm(elsewherePaths.claudeBridgePath)

    const home = await temporaryHome()
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(elsewhere, '.claude'))

    expect(await repairAgentStatusHooks()).toEqual({ repaired: false, staleBridgePaths: [] })
    expect(await readFile(elsewherePaths.claudeSettingsPath, 'utf8')).toBe(before)
    await expect(stat(join(home, '.commando', 'hooks'))).rejects.toThrow()
  })

  it('repairs the profile named by CLAUDE_CONFIG_DIR', async () => {
    const home = await temporaryHome()
    const profile = join(home, '.claudew')
    vi.stubEnv('CLAUDE_CONFIG_DIR', profile)
    const paths = await new AgentHookInstaller().install()
    const settings = JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8'))
    settings.hooks.Stop.at(-1).hooks[0].args[0] = join(home, 'gone.mjs')
    await writeFile(paths.claudeSettingsPath, `${JSON.stringify(settings, null, 2)}\n`)

    const repair = await repairAgentStatusHooks()

    expect(paths.claudeSettingsPath).toBe(join(profile, 'settings.json'))
    expect(repair).toEqual({ repaired: true, staleBridgePaths: [join(home, 'gone.mjs')] })
    const repaired = JSON.parse(await readFile(paths.claudeSettingsPath, 'utf8'))
    expect(repaired.hooks.Stop.at(-1).hooks[0].args[0]).toBe(paths.claudeBridgePath)
  })
})

type SimCliDependencies = {
  request: (method: string, suffix: string, body?: Record<string, unknown>) => Promise<unknown>
  run: (file: string, args: string[], cwd?: string) => Promise<string>
  exists: (path: string) => Promise<boolean>
  onPath: (name: string) => Promise<boolean>
}
type SimCliModule = {
  formatLabel: (session: string, task?: string) => string
  chooseDevice: (listing: unknown, held: string[], requested?: string, members?: Array<{ udid: string; name: string; projects?: Array<{ root: string; name: string; lastUsedAt: number }> }>, repoRoot?: string) => { udid: string; name: string } | null
  verifySlim: (output: string, udid: string) => void
  runSimCommand: (args: string[], dependencies: SimCliDependencies) => Promise<unknown>
}

async function loadSimCli(): Promise<SimCliModule> {
  const source = generatedSimCli('/test/token').replace(/^#![^\n]*\n/, '')
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`) as Promise<SimCliModule>
}

const simUdid = '11111111-1111-1111-1111-111111111111'
const secondSimUdid = '22222222-2222-2222-2222-222222222222'
const disableDictationCall = ['xcrun', ['simctl', 'spawn', simUdid, 'defaults', 'write', 'com.apple.assistant.support', 'Dictation Enabled', '-bool', 'false']]
const fakeDevice = { udid: simUdid, name: 'iPhone 17', state: 'Shutdown', isAvailable: true }
const fakeDevices = { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [fakeDevice] } }
const fakeSlim = `${simUdid}  iPhone 17  iOS 26.5   booted · 170/170 slim\n`
const fakeLease = { udid: simUdid, originalName: 'iPhone 17', task: 'previous task', label: 'Session · previous task', via: 'simslim', repo: { root: '/original-main' } }

function simDependencies(
  lease: typeof fakeLease | null = null,
  listing: { devices: Record<string, typeof fakeDevice[]> } = lease
    ? { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ ...fakeDevice, state: 'Booted' }] } }
    : fakeDevices,
) {
  const context = { sessionName: ' Session\n name ', repo: { root: '/main' }, lease, heldUdids: [] as string[] }
  const request = vi.fn(async (method: string, suffix: string, body?: Record<string, unknown>) => {
    if (suffix === '/pool') return { members: [{ udid: simUdid, name: 'Commando Pool 1', addedAt: 1, created: false }] }
    if (suffix === '/context') return context
    if (suffix === '/reservation') return method === 'POST' ? { operation: 'operation-id' } : { ok: true }
    if (method === 'GET') return { leases: lease ? [lease] : [], ended: [] }
    if (method === 'PUT' || method === 'PATCH') return { lease: { ...fakeLease, ...body, label: 'Session name' + (body?.task ? ' · ' + body.task : '') } }
    return { ok: true }
  })
  const run = vi.fn(async (file: string, args: string[], _cwd?: string) => {
    if (file === 'xcrun' && args[1] === 'list') return JSON.stringify(listing)
    if (file === 'simslim' && args[0] === 'list') return fakeSlim
    return ''
  })
  return { context, request, run, exists: vi.fn(async (_path: string) => false), onPath: vi.fn(async (_name: string) => false) }
}

describe('generated simulator lease CLI', () => {
  it('adopts a booted unslimmed simulator with metadata and reuses its ended original name', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies(null, { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
      { ...fakeDevice, name: 'Former session · old task', state: 'Booted' },
    ] } })
    Object.assign(deps.context, { ended: [{ udid: simUdid, originalName: 'Stock iPhone' }] })
    const result = await cli.runSimCommand(['adopt', simUdid, '--task', 'review', '--metro', '8101', '--backend', '3101', '--port', 'inspector=9000', '--branch', 'feature'], deps)
    expect(result).toEqual({ udid: simUdid, label: 'Session name · review', originalName: 'Stock iPhone' })
    expect(deps.request).toHaveBeenCalledWith('POST', '/reservation', { udid: simUdid, requireUnleased: true })
    expect(deps.request).toHaveBeenCalledWith('PUT', '', expect.objectContaining({ udid: simUdid, originalName: 'Stock iPhone', via: 'adopted', adopted: true,
      task: 'review', branchOverride: 'feature', ports: [{ name: 'metro', port: 8101 }, { name: 'backend', port: 3101 }, { name: 'inspector', port: 9000 }] }))
    expect(deps.run.mock.calls).toEqual([
      ['xcrun', ['simctl', 'list', 'devices', '--json']], ['xcrun', ['simctl', 'list', 'devices', '--json']],
      ['xcrun', ['simctl', 'rename', simUdid, 'Session name · review']],
    ])
    expect(deps.exists).not.toHaveBeenCalled()
    expect(deps.onPath).not.toHaveBeenCalled()
  })

  it('uses the current name when adopting without ended history and restores it on a recording failure', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies(null, { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ ...fakeDevice, name: 'Running phone', state: 'Booted' }] } })
    await cli.runSimCommand(['adopt', simUdid], deps)
    expect(deps.request).toHaveBeenCalledWith('PUT', '', expect.objectContaining({ originalName: 'Running phone', task: '', adopted: true }))
    const request = deps.request.getMockImplementation()!
    deps.request.mockImplementation(async (method, suffix, body) => {
      if (method === 'PUT') throw new Error('record failed')
      return request(method, suffix, body)
    })
    Object.assign(deps.context, { ended: [{ udid: simUdid, originalName: 'Stock phone' }] })
    deps.run.mockClear()
    await expect(cli.runSimCommand(['adopt', simUdid], deps)).rejects.toThrow('record failed')
    expect(deps.run.mock.calls.filter(([, args]) => args[1] !== 'list')).toEqual([
      ['xcrun', ['simctl', 'rename', simUdid, 'Session name']], ['xcrun', ['simctl', 'rename', simUdid, 'Running phone']],
    ])
    expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
  })

  it('rejects adoption for an occupied pane, a held or nonbooted device, and reservation races', async () => {
    const cli = await loadSimCli()
    const occupied = simDependencies(fakeLease)
    await expect(cli.runSimCommand(['adopt', simUdid], occupied)).rejects.toThrow('Release this pane')
    expect(occupied.run).not.toHaveBeenCalled()
    for (const deps of [simDependencies(), simDependencies(null, { devices: {} })]) {
      await expect(cli.runSimCommand(['adopt', simUdid], deps)).rejects.toThrow('must exist and be Booted')
      expect(deps.request).not.toHaveBeenCalledWith('POST', '/reservation', expect.anything())
    }
    const held = simDependencies(null, { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ ...fakeDevice, state: 'Booted' }] } })
    held.context.heldUdids.push(simUdid)
    await expect(cli.runSimCommand(['adopt', simUdid], held)).rejects.toThrow('another pane')
    held.context.heldUdids = []
    const request = held.request.getMockImplementation()!
    held.request.mockImplementation(async (method, suffix, body) => {
      if (method === 'POST') throw new Error('reservation race')
      return request(method, suffix, body)
    })
    await expect(cli.runSimCommand(['adopt', simUdid], held)).rejects.toThrow('reservation race')
    expect(held.run.mock.calls.every(([, args]) => args[1] === 'list')).toBe(true)
    for (const args of [['adopt'], ['adopt', 'bad'], ['adopt', simUdid, '--device', simUdid], ['adopt', simUdid, '--clear-ports']]) {
      await expect(cli.runSimCommand(args, simDependencies())).rejects.toThrow()
    }
  })

  it('rechecks Booted state under reservation before adopting', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies(null, { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ ...fakeDevice, state: 'Booted' }] } })
    const run = deps.run.getMockImplementation()!
    let lists = 0
    deps.run.mockImplementation(async (file, args, cwd) => {
      if (args[1] === 'list' && ++lists === 2) return JSON.stringify(fakeDevices)
      return run(file, args, cwd)
    })
    await expect(cli.runSimCommand(['adopt', simUdid], deps)).rejects.toThrow('must exist and be Booted')
    expect(deps.run.mock.calls.every(([, args]) => args[1] === 'list')).toBe(true)
    expect(deps.request).not.toHaveBeenCalledWith('PUT', '', expect.anything())
    expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
  })

  it('releases adopted sims without shutdown, skips slim verification on reuse, and refuses implicit boot', async () => {
    const cli = await loadSimCli()
    const lease = { ...fakeLease, via: 'adopted', adopted: true }
    const release = simDependencies(lease)
    await cli.runSimCommand(['release'], release)
    expect(release.run.mock.calls).toEqual([
      ['xcrun', ['simctl', 'list', 'devices', '--json']], ['xcrun', ['simctl', 'rename', simUdid, 'iPhone 17']],
    ])
    expect(release.request).toHaveBeenCalledWith('DELETE', '', { operation: 'operation-id' })
    const reuse = simDependencies(lease)
    await cli.runSimCommand(['lease', '--task', 'updated'], reuse)
    expect(reuse.run.mock.calls.every(([file]) => file === 'xcrun')).toBe(true)
    for (const listing of [fakeDevices, { devices: {} }]) {
      const deps = simDependencies(lease, listing)
      await expect(cli.runSimCommand(['lease'], deps)).rejects.toThrow('run release, then lease again')
      expect(deps.run.mock.calls).toEqual([['xcrun', ['simctl', 'list', 'devices', '--json']]])
      expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
      await expect(cli.runSimCommand(['release'], deps)).resolves.toEqual({ ok: true })
    }
  })

  it('declares ports and branch at lease time and merges or clears ports on update without device actions', async () => {
    const cli = await loadSimCli()
    const initial = simDependencies()
    await cli.runSimCommand(['lease', '--task', 'purpose', '--metro', '8101', '--backend', '3001', '--port', 'inspector=9000', '--branch', 'feature/test'], initial)
    expect(initial.request).toHaveBeenCalledWith('PUT', '', expect.objectContaining({
      task: 'purpose', branchOverride: 'feature/test',
      ports: [{ name: 'metro', port: 8101 }, { name: 'backend', port: 3001 }, { name: 'inspector', port: 9000 }],
    }))
    const deps = simDependencies({ ...fakeLease, ports: [{ name: 'metro', port: 8101 }, { name: 'backend', port: 3001 }] } as typeof fakeLease)
    await cli.runSimCommand(['update', '--metro', '8102', '--port', 'inspector=9000', '--branch', 'new-branch'], deps)
    expect(deps.run).not.toHaveBeenCalled()
    expect(deps.request).toHaveBeenCalledWith('PATCH', '', { operation: 'operation-id', branchOverride: 'new-branch',
      ports: [{ name: 'metro', port: 8102 }, { name: 'backend', port: 3001 }, { name: 'inspector', port: 9000 }] })
    await cli.runSimCommand(['update', '--clear-ports', '--backend', '3002'], deps)
    expect(deps.request).toHaveBeenCalledWith('PATCH', '', { operation: 'operation-id', ports: [{ name: 'backend', port: 3002 }] })
    await cli.runSimCommand(['update', '--clear-ports'], deps)
    expect(deps.request).toHaveBeenCalledWith('PATCH', '', { operation: 'operation-id', ports: [] })
    expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
  })

  it('renames on an actual purpose change, preserves omitted metadata and uses label boot checks', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies(fakeLease)
    await cli.runSimCommand(['update', '--task', ' previous   task '], deps)
    expect(deps.run).not.toHaveBeenCalled()
    expect(deps.request).toHaveBeenCalledWith('PATCH', '', { operation: 'operation-id', task: ' previous   task ' })
    await cli.runSimCommand(['update', '--task', 'review purpose'], deps)
    expect(deps.run).toHaveBeenLastCalledWith('xcrun', ['simctl', 'rename', simUdid, 'Session name · review purpose'])
    expect(deps.request).toHaveBeenCalledWith('PATCH', '', { operation: 'operation-id', task: 'review purpose' })
    const shutdown = simDependencies(fakeLease, fakeDevices)
    await expect(cli.runSimCommand(['update', '--task', 'changed'], shutdown)).rejects.toThrow('not Booted')
    expect(shutdown.request).not.toHaveBeenCalledWith('PATCH', '', expect.anything())
    expect(shutdown.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
    await expect(cli.runSimCommand(['update', '--metro', '8101'], simDependencies())).rejects.toThrow('no simulator lease')
  })

  it('rejects invalid metadata before device mutation and unlocks failed metadata updates', async () => {
    const cli = await loadSimCli()
    for (const args of [
      ['--metro', '0'], ['--backend', '65536'], ['--metro', '1.5'], ['--metro', '1x'],
      ['--port', 'Metro=8101'], ['--port', 'bad_name=8101'], ['--port', 'metro='],
      ['--metro', '8101', '--port', 'metro=8102'], ['--branch', 'a'.repeat(201)], ['--branch', 'bad\nbranch'],
      Array.from({ length: 7 }, (_, i) => ['--port', `port-${i}=8101`]).flat(),
    ]) {
      for (const command of ['lease', 'update']) {
        const deps = simDependencies(fakeLease)
        await expect(cli.runSimCommand([command, ...args], deps)).rejects.toThrow()
        expect(deps.run).not.toHaveBeenCalled()
        expect(deps.request.mock.calls.some(([, suffix]) => suffix === '/reservation')).toBe(false)
      }
    }
    const deps = simDependencies(fakeLease)
    const request = deps.request.getMockImplementation()!
    deps.request.mockImplementation(async (method, suffix, body) => {
      if (method === 'PATCH') throw new Error('update failed')
      return request(method, suffix, body)
    })
    await expect(cli.runSimCommand(['update', '--branch', 'changed'], deps)).rejects.toThrow('update failed')
    expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
  })

  it('ignores personal devices and prefers the lowest free pool number across runtimes', async () => {
    const cli = await loadSimCli()
    const listing = { devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-9': [fakeDevice],
      'com.apple.CoreSimulator.SimRuntime.iOS-26-10': [{ ...fakeDevice, udid: secondSimUdid }],
      'com.apple.CoreSimulator.SimRuntime.tvOS-28-0': [{ ...fakeDevice, udid: '33333333-3333-3333-3333-333333333333' }],
    } }
    const members = [{ udid: secondSimUdid, name: 'Commando Pool 10' }, { udid: simUdid, name: 'Commando Pool 2' }]
    expect(cli.chooseDevice(listing, [], undefined, members)?.udid).toBe(simUdid)
    expect(cli.chooseDevice(listing, [simUdid], undefined, members)?.udid).toBe(secondSimUdid)
    expect(cli.chooseDevice(listing, [], undefined, members.slice(0, 1))?.udid).toBe(secondSimUdid)
    expect(cli.chooseDevice(listing, [])).toBeNull()
    expect(cli.chooseDevice(listing, [simUdid, secondSimUdid], undefined, members)).toBeNull()
    expect(cli.chooseDevice(listing, [], simUdid)?.udid).toBe(simUdid)
    expect(() => cli.chooseDevice(listing, [simUdid], simUdid)).toThrow('held by another pane')
    expect(cli.chooseDevice({ devices: {} }, [])).toBeNull()
    expect(cli.chooseDevice({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ ...fakeDevice, name: 'iPad Pro' }] } }, [], simUdid)?.udid).toBe(simUdid)
  })

  it('formats labels and verifies the exact UDID, boot state and complete slim counts', async () => {
    const cli = await loadSimCli()
    expect(cli.formatLabel(' Session\n name\u0000 ', ' check\t state\u0001 ')).toBe('Session name · check state')
    expect(cli.formatLabel('Session')).toBe('Session')
    for (const text of ['c \u0000 d', 't\n\t f', '😀'.repeat(80), '  ']) {
      expect(cli.formatLabel('a \u0001 b', text)).toBe(formatSimLabel('a \u0001 b', text))
    }
    expect(Array.from(cli.formatLabel('😀'.repeat(100)))).toHaveLength(60)
    expect(() => cli.verifySlim(fakeSlim, simUdid.toLowerCase())).not.toThrow()
    // liveactivitiesd and assistantd stay enabled on newly slimmed devices; older leases kept only liveactivitiesd.
    expect(() => cli.verifySlim(fakeSlim.replace('170/170', '168/170'), simUdid)).not.toThrow()
    expect(() => cli.verifySlim(fakeSlim.replace('170/170', '169/170'), simUdid)).not.toThrow()
    for (const output of ['', fakeSlim.replace('170/170', '167/170'), fakeSlim.replace('170/170', '171/170'), fakeSlim.replace('170/170', '0/0'),
      fakeSlim.replace('booted', 'shutdown'), fakeSlim.replace(simUdid, secondSimUdid)]) {
      expect(() => cli.verifySlim(output, simUdid)).toThrow('not booted and fully slim')
    }
  })

  it('boots via simslim, verifies before renaming and registering, and prints lease metadata', async () => {
    const cli = await loadSimCli()
    const dependencies = simDependencies()
    expect(await cli.runSimCommand(['lease', '--task', 'check empty state'], dependencies)).toEqual({
      udid: simUdid, label: 'Session name · check empty state', originalName: 'Commando Pool 1',
    })
    expect(dependencies.run.mock.calls).toEqual([
      ['xcrun', ['simctl', 'list', 'devices', '--json']], ['simslim', ['on', simUdid, '--keep', 'com.apple.liveactivitiesd,com.apple.assistantd']], disableDictationCall,
      ['simslim', ['list', '--booted']], ['xcrun', ['simctl', 'rename', simUdid, 'Session name · check empty state']],
    ])
    expect(dependencies.request.mock.calls).toEqual([
      ['GET', '/context'], ['GET', '/pool'], ['POST', '/reservation', { udid: simUdid }],
      ['PUT', '', { operation: 'operation-id', udid: simUdid, originalName: 'Commando Pool 1', via: 'simslim', task: 'check empty state' }],
      ['DELETE', '/reservation', { operation: 'operation-id' }],
    ])
    const calls = dependencies.run.mock.invocationCallOrder
    expect(dependencies.request.mock.invocationCallOrder[2]).toBeLessThan(calls[1])
    expect(calls[2]).toBeLessThan(calls[3])
    expect(calls[3]).toBeLessThan(dependencies.request.mock.invocationCallOrder[3])
  })

  it('uses simfleet only with a main-checkout project and executable, then releases through the original repo', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies()
    deps.exists.mockResolvedValue(true)
    deps.onPath.mockResolvedValue(true)
    await cli.runSimCommand(['lease', '--device', simUdid], deps)
    expect(deps.exists).toHaveBeenCalledWith('/main/.sim-fleet/project.json')
    expect(deps.onPath).toHaveBeenCalledWith('simfleet')
    expect(deps.run.mock.calls.slice(1)).toEqual([
      ['simfleet', ['sim', 'boot', simUdid], '/main'], ['simfleet', ['claim', simUdid, 'Session name'], '/main'],
      disableDictationCall, ['simslim', ['list', '--booted']], ['xcrun', ['simctl', 'rename', simUdid, 'Session name']],
    ])
    expect(deps.request).toHaveBeenCalledWith('PUT', '', expect.objectContaining({ via: 'simfleet' }))
    const release = simDependencies({ ...fakeLease, via: 'simfleet' })
    await cli.runSimCommand(['release'], release)
    expect(release.run.mock.calls).toEqual([
      ['xcrun', ['simctl', 'list', 'devices', '--json']],
      ['xcrun', ['simctl', 'rename', simUdid, 'iPhone 17']], ['xcrun', ['simctl', 'shutdown', simUdid]],
      ['simfleet', ['release', simUdid], '/original-main'],
    ])
    expect(release.request.mock.calls.slice(2)).toEqual([
      ['DELETE', '', { operation: 'operation-id' }], ['DELETE', '/reservation', { operation: 'operation-id' }],
    ])
    const fallback = simDependencies()
    fallback.exists.mockResolvedValue(true)
    await cli.runSimCommand(['lease'], fallback)
    expect(fallback.run).toHaveBeenCalledWith('simslim', ['on', simUdid, '--keep', 'com.apple.liveactivitiesd,com.apple.assistantd'])
  })

  it('rolls back a fresh boot and claim when turning off dictation fails', async () => {
    const cli = await loadSimCli()
    for (const fleet of [false, true]) {
      const deps = simDependencies()
      deps.exists.mockResolvedValue(fleet)
      deps.onPath.mockResolvedValue(fleet)
      const run = deps.run.getMockImplementation()!
      deps.run.mockImplementation(async (file, args, cwd) => {
        if (args[1] === 'spawn') throw new Error('spawn failed')
        return run(file, args, cwd)
      })
      await expect(cli.runSimCommand(['lease'], deps)).rejects.toThrow('spawn failed')
      expect(deps.run.mock.calls.slice(-(fleet ? 3 : 2))).toEqual([
        ['xcrun', ['simctl', 'rename', simUdid, 'iPhone 17']], ['xcrun', ['simctl', 'shutdown', simUdid]],
        ...(fleet ? [['simfleet', ['release', simUdid], '/main']] : []),
      ])
      expect(deps.request).not.toHaveBeenCalledWith('PUT', '', expect.anything())
      expect(deps.request).toHaveBeenCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
    }
  })

  it('reuses and touches a lease without booting, relabels when tasks change and preserves the original name', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies(fakeLease)
    await cli.runSimCommand(['lease'], deps)
    expect(deps.run.mock.calls).toEqual([
      ['xcrun', ['simctl', 'list', 'devices', '--json']], disableDictationCall,
      ['simslim', ['list', '--booted']], ['xcrun', ['simctl', 'rename', simUdid, 'Session name · previous task']],
    ])
    expect(deps.request).toHaveBeenCalledWith('PATCH', '', { operation: 'operation-id', task: 'previous task' })
    await cli.runSimCommand(['label', 'ready: check empty state'], deps)
    expect(deps.run).toHaveBeenLastCalledWith('xcrun', ['simctl', 'rename', simUdid, 'Session name · ready: check empty state'])
    await cli.runSimCommand(['lease', '--task', 'new task'], deps)
    expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
    expect(deps.request).toHaveBeenCalledWith('PATCH', '', { operation: 'operation-id', task: 'new task' })
  })

  it('does not rename or register if boot/slim verification fails, and unlocks for retry', async () => {
    const cli = await loadSimCli()
    for (const failingCommand of ['on', 'list']) {
      const deps = simDependencies()
      deps.run.mockImplementation(async (file, args) => {
        if (file === 'xcrun') return JSON.stringify(fakeDevices)
        if (args[0] === failingCommand && failingCommand === 'on') throw new Error('boot failed')
        return fakeSlim.replace('170/170', '167/170')
      })
      await expect(cli.runSimCommand(['lease'], deps)).rejects.toThrow(failingCommand === 'on' ? 'boot failed' : 'fully slim')
      const renames = deps.run.mock.calls.filter(([, args]) => args.includes('rename'))
      // A failed boot never renames; a failed slim check only restores the original name and shuts down.
      expect(renames.some(([, args]) => String(args.at(-1)).includes(' · '))).toBe(false)
      expect(renames.length).toBe(failingCommand === 'on' ? 0 : 1)
      expect(deps.run.mock.calls.some(([, args]) => args.includes('shutdown'))).toBe(failingCommand === 'list')
      expect(deps.request.mock.calls.some(([method]) => method === 'PUT' || method === 'PATCH')).toBe(false)
      expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
    }
  })

  it('restores and shuts down the simulator when recording a new lease fails', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies()
    const request = deps.request.getMockImplementation()!
    deps.request.mockImplementation(async (method: string, suffix: string, body?: Record<string, unknown>) => {
      if (method === 'PUT') throw new Error('Commando returned 500')
      return request(method, suffix, body)
    })
    await expect(cli.runSimCommand(['lease', '--task', 'checkout'], deps)).rejects.toThrow('Commando returned 500')
    const simctl = deps.run.mock.calls.filter(([file]) => file === 'xcrun').map(([, args]) => args)
    const renames = simctl.filter((args) => args.includes('rename'))
    expect(renames).toHaveLength(2)
    expect(String(renames[1].at(-1))).not.toContain(' · ')
    expect(simctl.at(-1)).toContain('shutdown')
  })

  it('fails before any device mutation on a reservation conflict and reuses an existing lease over --device', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies()
    const request = deps.request.getMockImplementation()!
    deps.request.mockImplementation(async (method, suffix, body) => {
      if (suffix === '/reservation') throw new Error('Simulator is held by another pane')
      return request(method, suffix, body)
    })
    await expect(cli.runSimCommand(['lease'], deps)).rejects.toThrow('held by another pane')
    expect(deps.run).toHaveBeenCalledTimes(1)
    const existing = simDependencies(fakeLease)
    await cli.runSimCommand(['lease', '--device', secondSimUdid], existing)
    expect(existing.run).toHaveBeenLastCalledWith('xcrun', ['simctl', 'rename', simUdid, 'Session name · previous task'])
  })

  it('retains the registry lease if restore, shutdown or fleet release fails', async () => {
    const cli = await loadSimCli()
    for (const command of ['rename', 'shutdown', 'release']) {
      const deps = simDependencies({ ...fakeLease, via: 'simfleet' })
      deps.run.mockImplementation(async (_file, args) => {
        if (args[1] === 'list') return JSON.stringify({ devices: { ios: [{ ...fakeDevice, state: 'Booted' }] } })
        if (args.includes(command)) throw new Error(command + ' failed')
        return ''
      })
      await expect(cli.runSimCommand(['release'], deps)).rejects.toThrow(command + ' failed')
      expect(deps.request.mock.calls.some(([method, suffix]) => method === 'DELETE' && suffix === '')).toBe(false)
      expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
    }
  })

  it('releases an already Shutdown device and a missing device without getting stuck', async () => {
    const cli = await loadSimCli()
    for (const missing of [false, true]) {
      const deps = simDependencies(fakeLease, missing ? { devices: {} } : fakeDevices)
      await expect(cli.runSimCommand(['release'], deps)).resolves.toEqual({ ok: true })
      expect(deps.run.mock.calls).toEqual([
        ['xcrun', ['simctl', 'list', 'devices', '--json']],
        ...(missing ? [] : [['xcrun', ['simctl', 'rename', simUdid, 'iPhone 17']]]),
      ])
      expect(deps.request).toHaveBeenCalledWith('DELETE', '', { operation: 'operation-id' })
      expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
      deps.context.lease = null
      deps.run.mockClear()
      await expect(cli.runSimCommand(['release'], deps)).resolves.toEqual({ ok: true })
      expect(deps.run).not.toHaveBeenCalled()
    }
  })

  it('deletes a simfleet lease when release reports nothing claimed, including a deleted simulator', async () => {
    const cli = await loadSimCli()
    for (const missing of [false, true]) {
      for (const stderr of ['Nothing is claimed', 'Device is not currently claimed', 'No active claim for device']) {
        const deps = simDependencies({ ...fakeLease, via: 'simfleet' }, missing ? { devices: {} } : fakeDevices)
        deps.run.mockImplementation(async (file, args) => {
          if (args[1] === 'list') return JSON.stringify(missing ? { devices: {} } : fakeDevices)
          if (file === 'simfleet') throw Object.assign(new Error('Command failed'), { stderr })
          return ''
        })
        await expect(cli.runSimCommand(['release'], deps)).resolves.toEqual({ ok: true })
        expect(deps.run).toHaveBeenLastCalledWith('simfleet', ['release', simUdid], '/original-main')
        expect(deps.request).toHaveBeenCalledWith('DELETE', '', { operation: 'operation-id' })
        expect(deps.run.mock.invocationCallOrder.at(-1)).toBeLessThan(deps.request.mock.invocationCallOrder[2])
      }
    }
  })

  it('reboots an existing Shutdown lease via its recorded boot path before verifying and touching', async () => {
    const cli = await loadSimCli()
    for (const via of ['simslim', 'simfleet']) {
      const deps = simDependencies({ ...fakeLease, via }, fakeDevices)
      const label = 'Session name · recovered task'
      await expect(cli.runSimCommand(['lease', '--task', 'recovered task'], deps)).resolves.toEqual({
        udid: simUdid, label, originalName: 'iPhone 17',
      })
      expect(deps.run.mock.calls).toEqual([
        ['xcrun', ['simctl', 'list', 'devices', '--json']],
        ...(via === 'simfleet' ? [
          ['simfleet', ['sim', 'boot', simUdid], '/original-main'],
          ['simfleet', ['claim', simUdid, label], '/original-main'],
        ] : [['simslim', ['on', simUdid, '--keep', 'com.apple.liveactivitiesd,com.apple.assistantd']]]),
        disableDictationCall, ['simslim', ['list', '--booted']], ['xcrun', ['simctl', 'rename', simUdid, label]],
      ])
      expect(deps.exists).not.toHaveBeenCalled()
      expect(deps.onPath).not.toHaveBeenCalled()
      expect(deps.request.mock.calls.slice(2)).toEqual([
        ['PATCH', '', { operation: 'operation-id', task: 'recovered task' }],
        ['DELETE', '/reservation', { operation: 'operation-id' }],
      ])
      expect(deps.run.mock.invocationCallOrder.at(-1)).toBeLessThan(deps.request.mock.invocationCallOrder[2])
    }
    const unchangedTask = simDependencies(fakeLease, fakeDevices)
    await cli.runSimCommand(['lease'], unchangedTask)
    expect(unchangedTask.request).toHaveBeenCalledWith('PATCH', '', { operation: 'operation-id', task: 'previous task' })
  })

  it('tells label callers to lease again when the leased device is not Booted', async () => {
    const cli = await loadSimCli()
    for (const listing of [fakeDevices, { devices: {} }]) {
      const deps = simDependencies(fakeLease, listing)
      await expect(cli.runSimCommand(['label', 'ready: review'], deps)).rejects.toThrow('run commando-sim.mjs lease again')
      expect(deps.run.mock.calls).toEqual([['xcrun', ['simctl', 'list', 'devices', '--json']]])
      expect(deps.request.mock.calls.slice(2)).toEqual([['DELETE', '/reservation', { operation: 'operation-id' }]])
    }
  })

  it('keeps an existing lease when recovery boot or slim verification fails', async () => {
    const cli = await loadSimCli()
    for (const via of ['simslim', 'simfleet']) {
      for (const bootFails of [true, false]) {
        const deps = simDependencies({ ...fakeLease, via }, fakeDevices)
        deps.run.mockImplementation(async (file, args) => {
          if (file === 'xcrun' && args[1] === 'list') return JSON.stringify(fakeDevices)
          if (bootFails && (args[0] === 'on' || args[0] === 'sim')) throw new Error('boot failed')
          return fakeSlim.replace('170/170', '167/170')
        })
        await expect(cli.runSimCommand(['lease'], deps)).rejects.toThrow(bootFails ? 'boot failed' : 'fully slim')
        expect(deps.run.mock.calls.some(([, args]) => args.includes('rename'))).toBe(false)
        expect(deps.request.mock.calls.some(([method]) => method === 'PUT' || method === 'PATCH')).toBe(false)
        expect(deps.request.mock.calls.some(([method, suffix]) => method === 'DELETE' && suffix === '')).toBe(false)
        expect(deps.request).toHaveBeenLastCalledWith('DELETE', '/reservation', { operation: 'operation-id' })
      }
    }
  })

  it('directs lease callers to release a stale lease when its device no longer exists', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies(fakeLease, { devices: {} })
    await expect(cli.runSimCommand(['lease'], deps)).rejects.toThrow('run release, then lease again')
    expect(deps.run.mock.calls).toEqual([['xcrun', ['simctl', 'list', 'devices', '--json']]])
    expect(deps.request.mock.calls.slice(2)).toEqual([['DELETE', '/reservation', { operation: 'operation-id' }]])
  })

  it('lists without invoking tools, handles missing leases and rejects malformed arguments', async () => {
    const cli = await loadSimCli()
    const deps = simDependencies()
    expect(await cli.runSimCommand(['list'], deps)).toEqual({ leases: [], ended: [] })
    expect(deps.run).not.toHaveBeenCalled()
    expect(await cli.runSimCommand(['release'], deps)).toEqual({ ok: true })
    await expect(cli.runSimCommand(['label', 'task'], deps)).rejects.toThrow('no simulator lease')
    await expect(cli.runSimCommand(['lease', '--device', 'bad'], deps)).rejects.toThrow('simulator UUID')
    for (const args of [[], ['lease', '--device'], ['lease', '--wrong', 'value'], ['label'], ['list', 'extra']]) {
      await expect(cli.runSimCommand(args, deps)).rejects.toThrow('Usage:')
    }
  })

  it('runs the installed CLI with the hook token, port and pane headers using a fake transport', async () => {
    const home = await temporaryHome()
    const paths = await new AgentHookInstaller({ home }).install()
    const token = (await readFile(paths.tokenPath, 'utf8')).trim()
    const capturePath = join(home, 'request.json')
    const transportPath = join(home, 'fake-transport.mjs')
    await writeFile(transportPath, `import { writeFile } from 'node:fs/promises'
      globalThis.fetch = async (url, options) => {
        await writeFile(${JSON.stringify(capturePath)}, JSON.stringify({ url, headers: options.headers }))
        return { ok: true, json: async () => ({ leases: ${JSON.stringify([fakeLease])}, ended: [{ udid: ${JSON.stringify(secondSimUdid)}, reason: 'released' }] }) }
      }
    `)
    const result = await new Promise<{ code: number | null; output: string; error: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', transportPath, paths.simCliPath, 'list'], {
        env: { ...process.env, TMUX_PANE: '%42', COMMANDO_PORT: '4410', PATH: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = '', error = ''
      child.stdout.on('data', (chunk) => { output += chunk })
      child.stderr.on('data', (chunk) => { error += chunk })
      child.on('error', reject)
      child.on('exit', (code) => resolve({ code, output, error }))
    })
    expect(result.code).toBe(0)
    expect(result.error).toBe('')
    expect(JSON.parse(result.output)).toEqual({ leases: [fakeLease], ended: [{ udid: secondSimUdid, reason: 'released' }] })
    expect(JSON.parse(await readFile(capturePath, 'utf8'))).toEqual({
      url: 'http://127.0.0.1:4410/api/sim-leases', headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Commando-Pane': '%42',
      },
    })
  })
})

const thirdSimUdid = '33333333-3333-3333-3333-333333333333'
function poolDependencies() {
  type Member = { udid: string; name: string; created: boolean; addedAt: number; projects?: Array<{ root: string; name: string; lastUsedAt: number }> }
  const members: Member[] = []
  const devices = [simUdid, secondSimUdid].map((udid) => ({ ...fakeDevice, udid, deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' }))
  const events: string[] = []
  const failures = new Set<string>()
  const leased: string[] = []
  const context = { sessionName: 'Pool session', lease: null, heldUdids: [] as string[] }
  const request = vi.fn<SimCliDependencies['request']>(async (method, suffix, body) => {
    events.push(method + ' ' + suffix + (body?.udid ? ' ' + body.udid : ''))
    if (suffix === '/context') return context
    if (suffix === '/reservation') return { operation: 'operation-id' }
    if (suffix === '/pool') {
      if (method === 'GET') return { members: members.map((entry) => ({ ...entry })) }
      if (method === 'POST') {
        const member = { ...body, addedAt: 1 } as Member
        members.push(member)
        return { member }
      }
      const index = members.findIndex((entry) => entry.udid === body?.udid)
      if (index >= 0) members.splice(index, 1)
      return { ok: true }
    }
    if (method === 'GET') return { leases: leased.map((udid) => ({ udid })), ended: [] }
    if (method === 'PUT') return { lease: { ...body, label: 'Pool session' } }
    return { ok: true }
  })
  const run = vi.fn<SimCliDependencies['run']>(async (file, args) => {
    events.push(file + ' ' + args.join(' '))
    if (file === 'xcrun' && args[1] === 'list') {
      if (args[2] === 'devices') return JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-9': devices } })
      if (args[2] === 'runtimes') return JSON.stringify({ runtimes: [
        { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-9', isAvailable: true },
        { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1', isAvailable: false },
        { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-10', isAvailable: true },
        { identifier: 'com.apple.CoreSimulator.SimRuntime.tvOS-28-1', isAvailable: true },
      ] })
      if (args[2] === 'devicetypes') return JSON.stringify({ devicetypes: [{ name: 'iPhone 17 Pro' }, { name: 'iPhone 18 Pro' }, { name: 'iPad Pro' }] })
    }
    if (file === 'xcrun' && args[1] === 'create') {
      const udid = `${(devices.length + 1).toString().repeat(8)}-${(devices.length + 1).toString().repeat(4)}-${(devices.length + 1).toString().repeat(4)}-${(devices.length + 1).toString().repeat(4)}-${(devices.length + 1).toString().repeat(12)}`
      devices.push({ ...fakeDevice, udid, name: args[2], deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' })
      return udid + '\n'
    }
    if (file === 'xcrun' && args[1] === 'rename') devices.find((entry) => entry.udid === args[2])!.name = args[3]
    if (file === 'simslim' && args[0] === 'on') {
      if (failures.has(args[1])) throw new Error('slim failed')
      if (!args.includes('--preserve-boot-state')) devices.find((entry) => entry.udid === args[1])!.state = 'Booted'
    }
    if (file === 'simslim' && args[0] === 'list') return devices.filter((entry) => entry.state === 'Booted').map((entry) => `${entry.udid} booted · 170/170 slim`).join('\n')
    return ''
  })
  return { members, devices, events, failures, leased, context, request, run, exists: async () => false, onPath: async () => false }
}

describe('generated simulator pool CLI', () => {
  it('orders matching projects by root recency, then unused by number, then other projects by overall LRU and number', async () => {
    const cli = await loadSimCli()
    const project = (root: string, lastUsedAt: number) => ({ root, name: root.slice(1), lastUsedAt })
    const members = [
      { udid: simUdid, name: 'Commando Pool 1', projects: [project('/main', 10), project('/other', 1000)] },
      { udid: secondSimUdid, name: 'Commando Pool 9', projects: [project('/main', 20)] },
      { udid: thirdSimUdid, name: 'Commando Pool 3', projects: [] },
      { udid: '44444444-4444-4444-4444-444444444444', name: 'Commando Pool 2' },
      { udid: '55555555-5555-5555-5555-555555555555', name: 'Commando Pool 6', projects: [project('/other', 20)] },
      { udid: '66666666-6666-6666-6666-666666666666', name: 'Commando Pool 7', projects: [project('/other', 10)] },
      { udid: '77777777-7777-7777-7777-777777777777', name: 'Commando Pool 5', projects: [project('/other', 1), project('/another', 20)] },
    ]
    const listing = { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': members.map((member) => ({ ...fakeDevice, udid: member.udid })) } }
    for (const [root, expected] of [
      ['/main', [1, 0, 3, 2, 5, 6, 4]],
      [undefined, [3, 2, 5, 6, 4, 1, 0]],
      ['/unknown', [3, 2, 5, 6, 4, 1, 0]],
    ] as const) {
      const held: string[] = []
      for (const index of expected) {
        const device = cli.chooseDevice(listing, held, undefined, members, root)
        expect(device?.udid).toBe(members[index].udid)
        held.push(device!.udid)
      }
      expect(cli.chooseDevice(listing, held, undefined, members, root)).toBeNull()
    }
    expect(cli.chooseDevice(listing, [], simUdid, members, '/main')?.udid).toBe(simUdid)
  })

  it('uses the pane main-checkout root for lease affinity, skipping held or booted affinity devices', async () => {
    const cli = await loadSimCli()
    for (const unavailable of [false, 'held', 'Booted']) {
      const deps = poolDependencies()
      deps.members.push({ udid: simUdid, name: 'Commando Pool 1', created: true, addedAt: 1 },
        { udid: secondSimUdid, name: 'Commando Pool 2', created: true, addedAt: 1, projects: [{ root: '/main', name: 'main', lastUsedAt: 100 }] })
      Object.assign(deps.context, { repo: { root: '/main', worktreeRoot: '/worktree' } })
      if (unavailable === 'held') deps.context.heldUdids.push(secondSimUdid)
      if (unavailable === 'Booted') deps.devices[1].state = 'Booted'
      expect(await cli.runSimCommand(['lease'], deps)).toMatchObject({ udid: unavailable ? simUdid : secondSimUdid })
      expect(deps.run.mock.calls.some(([, args]) => args[1] === 'create')).toBe(false)
    }
  })

  it('pre-tags every added or created device with validated roots, names and the call timestamp', async () => {
    const cli = await loadSimCli()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1234)
    try {
      for (const args of [
        ['pool', 'add', simUdid, '--project', '/repos/gizmo', secondSimUdid, '--project', '/repos/commando/'],
        ['pool', 'create', '--count', '2', '--project', '/repos/gizmo', '--project', '/repos/commando/'],
      ]) {
        const deps = poolDependencies()
        await cli.runSimCommand(args, deps)
        expect(deps.members).toHaveLength(2)
        for (const member of deps.members) expect(member.projects).toEqual([
          { root: '/repos/gizmo', name: 'gizmo', lastUsedAt: 1234 },
          { root: '/repos/commando', name: 'commando', lastUsedAt: 1234 },
        ])
        const listing = await cli.runSimCommand(['pool', 'list'], deps) as { members: typeof deps.members }
        expect(listing.members.map((member) => member.projects)).toEqual(deps.members.map((member) => member.projects))
      }
    } finally { clock.mockRestore() }
  })

  it('rejects relative roots, controls and more than eight pre-tags before running tools or requests', async () => {
    const cli = await loadSimCli()
    for (const base of [['pool', 'add', simUdid], ['pool', 'create']]) {
      for (const flags of [['--project', 'relative'], ['--project', '/bad\nroot'], ['--project', '/bad\u0085root'],
        ['--project'], Array.from({ length: 9 }, (_, i) => ['--project', `/repo${i}`]).flat()]) {
        const deps = poolDependencies()
        await expect(cli.runSimCommand([...base, ...flags], deps)).rejects.toThrow(/absolute|8 --project/)
        expect(deps.run).not.toHaveBeenCalled(); expect(deps.request).not.toHaveBeenCalled()
      }
      const deps = poolDependencies()
      await cli.runSimCommand([...base, ...Array.from({ length: 8 }, (_, i) => ['--project', `/repo${i}`]).flat()], deps)
      expect(deps.members[0].projects).toHaveLength(8)
    }
  })

  it('grows an empty pool instead of taking personal sims, slims before recording and restores the pool name', async () => {
    const cli = await loadSimCli()
    const deps = poolDependencies()
    const result = await cli.runSimCommand(['lease'], deps)
    expect(result).toEqual({ udid: thirdSimUdid, label: 'Pool session', originalName: 'Commando Pool 1' })
    expect(deps.members).toEqual([{ udid: thirdSimUdid, name: 'Commando Pool 1', created: true, addedAt: 1, projects: [] }])
    const create = deps.events.indexOf('xcrun simctl create Commando Pool 1 iPhone 17 Pro com.apple.CoreSimulator.SimRuntime.iOS-26-10')
    const slim = deps.events.indexOf(`simslim on ${thirdSimUdid} --keep com.apple.liveactivitiesd,com.apple.assistantd --preserve-boot-state`)
    const record = deps.events.indexOf(`POST /pool ${thirdSimUdid}`)
    const reserve = deps.events.indexOf(`POST /reservation ${thirdSimUdid}`)
    expect(create).toBeGreaterThan(-1)
    expect(create).toBeLessThan(slim); expect(slim).toBeLessThan(record); expect(record).toBeLessThan(reserve)
    expect(deps.devices.slice(0, 2).map((entry) => [entry.name, entry.state])).toEqual([['iPhone 17', 'Shutdown'], ['iPhone 17', 'Shutdown']])
  })

  it('grows when members are booted, held or unavailable and never selects the personal free device', async () => {
    const cli = await loadSimCli()
    for (const state of ['Booted', 'held', 'unavailable']) {
      const deps = poolDependencies()
      deps.members.push({ udid: simUdid, name: 'Commando Pool 1', created: true, addedAt: 1 })
      if (state === 'Booted') deps.devices[0].state = 'Booted'
      if (state === 'held') deps.context.heldUdids.push(simUdid)
      if (state === 'unavailable') deps.devices[0].isAvailable = false
      expect(await cli.runSimCommand(['lease'], deps)).toMatchObject({ udid: thirdSimUdid, originalName: 'Commando Pool 2' })
    }
  })

  it('adds sequentially in slim, rename, record order; reuses numbering gaps and is idempotent', async () => {
    const cli = await loadSimCli()
    const deps = poolDependencies()
    deps.members.push({ udid: thirdSimUdid, name: 'Commando Pool 2', created: true, addedAt: 1 })
    deps.devices.push({ ...deps.devices[0], udid: thirdSimUdid, name: 'Commando Pool 2' })
    await cli.runSimCommand(['pool', 'add', simUdid, secondSimUdid], deps)
    const changes = deps.events.filter((event) => event.startsWith('simslim on') || event.startsWith('xcrun simctl rename') || event.startsWith('POST /pool'))
    expect(changes).toEqual([
      `simslim on ${simUdid} --keep com.apple.liveactivitiesd,com.apple.assistantd --preserve-boot-state`, `xcrun simctl rename ${simUdid} Commando Pool 1`, `POST /pool ${simUdid}`,
      `simslim on ${secondSimUdid} --keep com.apple.liveactivitiesd,com.apple.assistantd --preserve-boot-state`, `xcrun simctl rename ${secondSimUdid} Commando Pool 3`, `POST /pool ${secondSimUdid}`,
    ])
    expect(deps.members.map((entry) => entry.created)).toEqual([true, false, false])
    deps.events.length = 0
    await cli.runSimCommand(['pool', 'add', simUdid], deps)
    expect(deps.events.some((entry) => entry.startsWith('simslim'))).toBe(false)
  })

  it('reports slimming failures, continues the remaining additions and does not rename or record failures', async () => {
    const cli = await loadSimCli()
    const deps = poolDependencies()
    deps.failures.add(simUdid)
    await expect(cli.runSimCommand(['pool', 'add', simUdid, secondSimUdid], deps)).rejects.toThrow(`${simUdid}: slim failed`)
    expect(deps.members).toEqual([{ udid: secondSimUdid, name: 'Commando Pool 1', created: false, addedAt: 1, projects: [] }])
    expect(deps.events).not.toContain(`POST /pool ${simUdid}`)
    expect(deps.events.some((event) => event.startsWith(`xcrun simctl rename ${simUdid}`))).toBe(false)
    expect(deps.events.indexOf(`simslim on ${simUdid} --keep com.apple.liveactivitiesd,com.apple.assistantd --preserve-boot-state`)).toBeLessThan(deps.events.indexOf(`simslim on ${secondSimUdid} --keep com.apple.liveactivitiesd,com.apple.assistantd --preserve-boot-state`))
  })

  it('validates add eligibility and refuses leased removal without changing the device', async () => {
    const cli = await loadSimCli()
    for (const invalid of ['missing', 'iPad', 'Booted', 'leased']) {
      const deps = poolDependencies()
      if (invalid === 'missing') deps.devices.shift()
      if (invalid === 'iPad') deps.devices[0].deviceTypeIdentifier = 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro'
      if (invalid === 'Booted') deps.devices[0].state = 'Booted'
      if (invalid === 'leased') deps.leased.push(simUdid)
      await expect(cli.runSimCommand(['pool', 'add', simUdid], deps)).rejects.toThrow(simUdid)
      expect(deps.run.mock.calls.every(([, args]) => args.includes('list'))).toBe(true)
      expect(deps.members).toEqual([])
    }
    const deps = poolDependencies()
    deps.members.push({ udid: simUdid, name: 'Commando Pool 1', created: false, addedAt: 1 })
    deps.leased.push(simUdid)
    await expect(cli.runSimCommand(['pool', 'remove', simUdid], deps)).rejects.toThrow('leased')
    expect(deps.members).toHaveLength(1)
    deps.leased.length = 0
    await cli.runSimCommand(['pool', 'remove', simUdid], deps)
    expect(deps.members).toHaveLength(0)
    expect(deps.run.mock.calls.every(([, args]) => args.includes('list'))).toBe(true)
  })

  it('lists live names, states and leases and prunes devices that no longer exist', async () => {
    const cli = await loadSimCli()
    const deps = poolDependencies()
    deps.members.push({ udid: simUdid, name: 'Commando Pool 1', created: false, addedAt: 1 }, { udid: thirdSimUdid, name: 'Commando Pool 2', created: true, addedAt: 1 })
    deps.leased.push(simUdid)
    deps.devices[0].name = 'Review · task'; deps.devices[0].state = 'Booted'
    expect(await cli.runSimCommand(['pool', 'list'], deps)).toEqual({ members: [{ udid: simUdid, name: 'Review · task', poolName: 'Commando Pool 1', state: 'Booted', leased: true, created: false, addedAt: 1, projects: [] }] })
    expect(deps.members).toHaveLength(1)
  })

  it('creates sequentially with the requested count, supports explicit types and falls back to the newest Pro', async () => {
    const cli = await loadSimCli()
    const deps = poolDependencies()
    const originalRun = deps.run.getMockImplementation()!
    deps.run.mockImplementation(async (file, args, cwd) => args[2] === 'devicetypes'
      ? JSON.stringify({ devicetypes: [{ name: 'iPhone 9 Pro' }, { name: 'iPhone 18 Pro' }, { name: 'iPad Pro' }] })
      : originalRun(file, args, cwd))
    await cli.runSimCommand(['pool', 'create', '--count', '2'], deps)
    expect(deps.members.map((entry) => entry.name)).toEqual(['Commando Pool 1', 'Commando Pool 2'])
    expect(deps.run.mock.calls.filter(([, args]) => args[1] === 'create').map(([, args]) => args.slice(2))).toEqual([
      ['Commando Pool 1', 'iPhone 18 Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-26-10'],
      ['Commando Pool 2', 'iPhone 18 Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-26-10'],
    ])
    expect(deps.events.indexOf(`POST /pool ${thirdSimUdid}`)).toBeLessThan(deps.events.lastIndexOf('xcrun simctl create Commando Pool 2 iPhone 18 Pro com.apple.CoreSimulator.SimRuntime.iOS-26-10'))
    await cli.runSimCommand(['pool', 'create', '--device-type', 'iPhone 9 Pro'], deps)
    expect(deps.run).toHaveBeenCalledWith('xcrun', ['simctl', 'create', 'Commando Pool 3', 'iPhone 9 Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-26-10'])
    for (const count of ['0', '9', '1.5', '-1', 'no']) await expect(cli.runSimCommand(['pool', 'create', '--count', count], deps)).rejects.toThrow('Usage')
    await expect(cli.runSimCommand(['pool', 'create', '--device-type', 'iPad Pro'], deps)).rejects.toThrow('unavailable')
  })

  it('leaves an unsuccessfully slimmed creation outside the pool and reports its UUID', async () => {
    const cli = await loadSimCli()
    const deps = poolDependencies()
    deps.failures.add(thirdSimUdid)
    await expect(cli.runSimCommand(['pool', 'create'], deps)).rejects.toThrow(thirdSimUdid)
    expect(deps.members).toEqual([])
    expect(deps.events.some((event) => event.startsWith('POST /pool'))).toBe(false)
  })
})

type ChatCliModule = {
  parseChatArgs: (args: string[], read?: (...args: unknown[]) => Promise<string>) => Promise<{ method: string; path: string; body: Record<string, unknown> | undefined }>
  runChatCli: (args: string[], request: (...args: any[]) => Promise<any>, options?: { out?: (value: any) => void; err?: (value: string) => void; now?: () => number; read?: (...args: unknown[]) => Promise<string> }) => Promise<number>
  chatRequest: (env: Record<string, string | undefined>, fetch?: (...args: any[]) => Promise<any>, read?: (...args: unknown[]) => Promise<string>) => Promise<(...args: any[]) => Promise<any>>
}
async function loadChatCli(source = generatedChatCli('/test/token')): Promise<ChatCliModule> {
  return import(`data:text/javascript;base64,${Buffer.from(source.replace(/^#![^\n]*\n/, '')).toString('base64')}`)
}

describe('generated chat CLI', () => {
  it('prints JSON for immediate opens, lists and reports', async () => {
    const cli = await loadChatCli(), out = vi.fn(), err = vi.fn()
    for (const [args, method, path, result] of [
      [['open', '--title', 'Fix', '--prompt', 'Brief'], 'POST', '', { ok: true, paneId: '%10' }],
      [['list'], 'GET', '', [{ paneId: '%10', title: 'Fix' }]],
      [['report', 'Finished'], 'POST', '/report', { ok: true }],
    ] as const) {
      const request = vi.fn(async (_method: string, _path: string, _body?: unknown) => ({ status: 200, result }))
      expect(await cli.runChatCli([...args], request, { out, err })).toBe(0)
      expect(request.mock.calls[0].slice(0, 2)).toEqual([method, path])
      expect(out).toHaveBeenLastCalledWith(result)
    }
    expect(err).not.toHaveBeenCalled()
  })
  it('installs into a temporary home, repairs the script and injects compact open-chat instructions', async () => {
    const home = await temporaryHome()
    const installer = new AgentHookInstaller({ home })
    const paths = await installer.install()
    expect(paths.chatCliPath).toBe(join(home, '.commando', 'hooks', 'commando-chat.mjs'))
    const source = await readFile(paths.chatCliPath, 'utf8')
    expect(source).toBe(generatedChatCli(paths.tokenPath))
    expect((await stat(paths.chatCliPath)).mode & 0o777).toBe(0o700)
    expect(await readFile(paths.claudeBridgePath, 'utf8')).toContain('Never open chats the user did not ask for')
    expect(await readFile(paths.openCodePluginPath, 'utf8')).toContain('Use list to check chats you opened')
    const cli = await loadChatCli(source)
    expect(await cli.parseChatArgs(['list'])).toMatchObject({ method: 'GET', path: '' })
    await rm(paths.chatCliPath)
    await rm(paths.claudeBridgePath)
    expect((await installer.repair()).repaired).toBe(true)
    expect(await readFile(paths.chatCliPath, 'utf8')).toBe(source)
  })

  it('parses every open flag, prompt files, list and report without shell interpretation', async () => {
    const cli = await loadChatCli()
    const read = vi.fn(async () => 'Full brief\nwith $literal `data`')
    expect(await cli.parseChatArgs(['open', '--title', 'Fix', '--prompt-file', '/tmp/brief.md', '--location', 'pane', '--split', 'down', '--branch', 'fix/bug', '--no-worktree', '--agent', 'claude-chat', '--permission-mode', 'plan'], read)).toEqual({
      method: 'POST', path: '', body: { title: 'Fix', prompt: 'Full brief\nwith $literal `data`', location: 'pane', split: 'down', branch: 'fix/bug', worktree: false, agent: 'claude-chat', permissionMode: 'plan' },
    })
    expect(read).toHaveBeenCalledWith('/tmp/brief.md', 'utf8')
    expect(await cli.parseChatArgs(['open', '--title', 'Fix', '--prompt', '--literal\nbrief'])).toMatchObject({ body: { prompt: '--literal\nbrief' } })
    expect(await cli.parseChatArgs(['report', 'Finished'])).toEqual({ method: 'POST', path: '/report', body: { message: 'Finished' } })
    for (const args of [['open'], ['list', 'extra'], ['report'], ['open', '--title', 'Fix'], ['open', '--title', 'Fix', '--prompt', 'one', '--prompt-file', 'two'], ['open', '--title', 'Fix', '--prompt', 'one', '--unknown'], ['open', '--title', 'Fix', '--title', 'Other', '--prompt', 'one']]) {
      await expect(cli.parseChatArgs(args)).rejects.toThrow()
    }
  })

  it('uses token env overrides, pane headers and the default port; rejects invalid environment', async () => {
    const cli = await loadChatCli()
    const read = vi.fn(async () => ' private-token\n')
    const fetch = vi.fn(async (_url: string, _options: unknown) => ({ status: 200, json: async () => ({ ok: true }) }))
    const request = await cli.chatRequest({ TMUX_PANE: '%42', COMMANDO_AGENT_HOOK_TOKEN_PATH: '/tmp/custom-token' }, fetch, read)
    expect(read).toHaveBeenCalledWith('/tmp/custom-token', 'utf8')
    expect(await request('POST', '', { title: 'Fix' })).toEqual({ status: 200, result: { ok: true } })
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:4310/api/agent-chats', expect.objectContaining({ method: 'POST', headers: { Authorization: 'Bearer private-token', 'X-Commando-Pane': '%42', 'Content-Type': 'application/json' }, body: '{"title":"Fix"}' }))
    const other = await cli.chatRequest({ TMUX_PANE: '%1', COMMANDO_PORT: '4410' }, fetch, read)
    await other('GET', '')
    expect(read).toHaveBeenLastCalledWith('/test/token', 'utf8')
    expect(fetch.mock.calls.at(-1)?.[0]).toBe('http://127.0.0.1:4410/api/agent-chats')
    for (const env of [{ TMUX_PANE: 'bad' }, { TMUX_PANE: '%1', COMMANDO_PORT: '4310bad' }, { TMUX_PANE: '%1', COMMANDO_PORT: '65536' }]) await expect(cli.chatRequest(env, fetch, read)).rejects.toThrow()
  })

  it('prints one waiting line, polls wait=60 and prints the accepted full result', async () => {
    const cli = await loadChatCli(), out = vi.fn(), err = vi.fn()
    const request = vi.fn().mockResolvedValueOnce({ status: 202, result: { ok: true, decision: 'pending', requestId: 'cr-abcd' } })
      .mockResolvedValueOnce({ status: 202, result: { ok: true, decision: 'pending', requestId: 'cr-abcd' } })
      .mockResolvedValueOnce({ status: 200, result: { ok: true, decision: 'accepted', paneId: '%10' } })
    expect(await cli.runChatCli(['open', '--title', 'Fix', '--prompt', 'Brief'], request, { out, err })).toBe(0)
    expect(err).toHaveBeenCalledExactlyOnceWith('Waiting for the user to approve (limit reached)…')
    expect(request.mock.calls.slice(1)).toEqual([['GET', '/requests/cr-abcd?wait=60'], ['GET', '/requests/cr-abcd?wait=60']])
    expect(out).toHaveBeenCalledExactlyOnceWith({ ok: true, decision: 'accepted', paneId: '%10' })
  })

  it.each(['dismissed', 'expired', 'superseded'])('exits 3 and prints JSON on %s', async (decision) => {
    const cli = await loadChatCli(), out = vi.fn()
    const request = vi.fn().mockResolvedValueOnce({ status: 202, result: { ok: true, decision: 'pending', requestId: 'cr-abcd' } })
      .mockResolvedValueOnce({ status: 200, result: { ok: true, decision } })
    expect(await cli.runChatCli(['open', '--title', 'Fix', '--prompt', 'Brief'], request, { out, err: vi.fn() })).toBe(3)
    expect(out).toHaveBeenCalledExactlyOnceWith({ ok: true, decision })
  })

  it('bounds polling to ten minutes and preserves partial-error targets in JSON', async () => {
    const cli = await loadChatCli(), out = vi.fn(), err = vi.fn()
    let time = 0
    const pending = vi.fn(async () => { time += 60_000; return { status: 202, result: { ok: true, decision: 'pending', requestId: 'cr-abcd' } } })
    expect(await cli.runChatCli(['open', '--title', 'Fix', '--prompt', 'Brief'], pending, { out, err, now: () => time })).toBe(3)
    expect(pending).toHaveBeenCalledTimes(10)
    expect(out).toHaveBeenCalledWith({ ok: true, decision: 'expired', requestId: 'cr-abcd' })
    const result = { ok: false, error: 'Created; do not retry', created: { paneId: '%10' } }
    const failed = vi.fn(async () => ({ status: 502, result }))
    expect(await cli.runChatCli(['list'], failed, { out, err })).toBe(1)
    expect(out).toHaveBeenLastCalledWith(result)
    expect(err).toHaveBeenLastCalledWith('Created; do not retry')
  })
})


describe('generated session title CLI', () => {
  it('fails a zero-capture grouping error and reports counts on partial success', async () => {
    const home = await temporaryHome(), tokenPath = join(home, 'token')
    await writeFile(tokenPath, 'fake-token')
    vi.stubEnv('TMUX_PANE', '%42'); vi.stubEnv('COMMANDO_PORT', '4410')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const previous = process.exitCode
    try {
      for (const captured of [0, 1]) {
        vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, json: async () => url.endsWith('/folders') ? { captured, errors: ['One image failed'] } : { brief: {} } })))
        const source = generatedSessionBriefCli(tokenPath).replace('const args = process.argv.slice(2)', `const args = ["--screenshots", "/tmp/shots-${captured}", "--board-group", "evidence"]`)
        process.exitCode = 0
        await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
        expect(process.exitCode).toBe(captured ? 0 : 1)
      }
      expect(error).toHaveBeenCalledWith('Screenshots published; Board grouping failed: One image failed')
      expect(log).toHaveBeenCalledWith(JSON.stringify({ captured: 1, errors: ['One image failed'] }))
    } finally { process.exitCode = previous; error.mockRestore(); log.mockRestore() }
  })
  it.each([
    ['--screenshots', '/tmp/board-shots', '--board-group', 'evidence'],
    ['--board-group', 'review', '--screenshots', '/tmp/board-shots'],
  ])('publishes and groups screenshot evidence in flag order %j using fake transport', async (...args) => {
    const home = await temporaryHome(), tokenPath = join(home, 'token')
    await writeFile(tokenPath, 'fake-token')
    vi.stubEnv('TMUX_PANE', '%42'); vi.stubEnv('COMMANDO_PORT', '4410')
    const request = vi.fn(async () => ({ ok: true, json: async () => ({ brief: {} }) }))
    vi.stubGlobal('fetch', request)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const source = generatedSessionBriefCli(tokenPath).replace('const args = process.argv.slice(2)', `const args = ${JSON.stringify(args)}`)
      await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
      const group = args[args.indexOf('--board-group') + 1]
      expect(request).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:4410/api/session-brief', expect.objectContaining({
        body: JSON.stringify({ screenshots: { dir: '/tmp/board-shots', boardGroup: group } }),
      }))
      expect(request).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:4410/api/boards/by-pane/%2542/folders', expect.objectContaining({
        headers: expect.objectContaining({ 'X-Commando-Pane': '%42' }),
        body: JSON.stringify({ dir: '/tmp/board-shots', group }),
      }))
    } finally { log.mockRestore() }
  })
  it('rejects a standalone or invalid board group before transport', async () => {
    const home = await temporaryHome(), tokenPath = join(home, 'token')
    vi.stubEnv('TMUX_PANE', '%42'); vi.stubEnv('COMMANDO_PORT', '4410')
    const request = vi.fn(); vi.stubGlobal('fetch', request)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const previous = process.exitCode
    try {
      for (const args of [['--board-group', 'evidence'], ['--screenshots', '/tmp/board-shots', '--board-group', '../bad']]) {
        const source = generatedSessionBriefCli(tokenPath).replace('const args = process.argv.slice(2)', `const args = ${JSON.stringify(args)}`)
        await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
      }
      expect(request).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledWith('--board-group requires --screenshots')
      expect(error).toHaveBeenCalledWith('Invalid --board-group')
    } finally { process.exitCode = previous; error.mockRestore() }
  })
  it.each(['publish', 'group'])('reports a %s failure without claiming the evidence was grouped', async (stage) => {
    const home = await temporaryHome(), tokenPath = join(home, 'token')
    await writeFile(tokenPath, 'fake-token')
    vi.stubEnv('TMUX_PANE', '%42'); vi.stubEnv('COMMANDO_PORT', '4410')
    const request = vi.fn(async (url: string) => ({ ok: stage === 'group' && url.endsWith('/api/session-brief'), json: async () => ({ error: 'Unavailable' }) }))
    vi.stubGlobal('fetch', request)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const previous = process.exitCode
    try {
      const source = generatedSessionBriefCli(tokenPath).replace('const args = process.argv.slice(2)', 'const args = ["--screenshots", "/tmp/board-shots", "--board-group", "evidence"]')
      await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
      expect(request).toHaveBeenCalledTimes(stage === 'publish' ? 1 : 2)
      expect(error).toHaveBeenCalledWith(stage === 'publish' ? 'Unavailable' : 'Screenshots published; Board grouping failed: Unavailable')
    } finally { process.exitCode = previous; error.mockRestore() }
  })
  it('sends --title in the patch using a fake transport', async () => {
    const home = await temporaryHome()
    const tokenPath = join(home, 'token')
    await writeFile(tokenPath, 'fake-token')
    vi.stubEnv('TMUX_PANE', '%42')
    vi.stubEnv('COMMANDO_PORT', '4410')
    const request = vi.fn(async () => ({ ok: true, json: async () => ({ brief: {} }) }))
    vi.stubGlobal('fetch', request)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const source = generatedSessionBriefCli(tokenPath)
        .replace('const args = process.argv.slice(2)', 'const args = ["--title", "Stable conversation titles"]')
      expect(source).toContain('[--title text]')
      await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
      expect(request).toHaveBeenCalledWith('http://127.0.0.1:4410/api/session-brief', expect.objectContaining({
        body: JSON.stringify({ title: 'Stable conversation titles' }),
      }))
    } finally { log.mockRestore() }
  })
})

describe('aside hook isolation', () => {
  it('makes generated Claude, Codex and Muse bridges ignore a pane when COMMANDO_ASIDE is set', async () => {
    const home = await temporaryHome()
    await mkdir(join(home, '.config', 'muse'), { recursive: true })
    const paths = await new AgentHookInstaller({ home }).install()
    const payload = JSON.stringify({ type: 'agent-turn-complete', hook_event_name: 'SessionStart', session_id: 'aside-session' })
    for (const path of [paths.claudeBridgePath, paths.codexBridgePath, paths.museBridgePath]) {
      const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [path, payload], { env: { ...process.env, TMUX_PANE: '%42', COMMANDO_ASIDE: 'abcd1234', COMMANDO_PORT: '1' }, stdio: 'pipe' })
        let out = ''; let err = ''
        child.stdout.on('data', (data) => { out += String(data) })
        child.stderr.on('data', (data) => { err += String(data) })
        child.on('error', reject)
        child.on('close', (code) => resolve({ code, out, err }))
        child.stdin.end(payload)
      })
      expect(result).toEqual({ code: 0, out: '', err: '' })
    }
    const muse = await readFile(paths.museBridgePath, 'utf8')
    expect(muse.indexOf('COMMANDO_ASIDE=')).toBeLessThan(muse.indexOf('const pane = words.find'))
    expect(muse).toContain('if (inherited.aside) return')
  })
  it('refuses pane commands for an aside even if it inherited TMUX_PANE', async () => {
    const cli = await loadChatCli()
    const fetchRequest = vi.fn()
    await expect(cli.chatRequest({ TMUX_PANE: '%42', COMMANDO_ASIDE: 'abcd1234' }, fetchRequest, async () => 'token')).rejects.toThrow('Asides have no pane integration')
    expect(fetchRequest).not.toHaveBeenCalled()
  })
})

describe('Muse inherited aside marker', () => {
  it('stops at an ancestor aside marker before adopting an inherited pane', async () => {
    const home = await temporaryHome()
    await mkdir(join(home, '.config', 'muse'), { recursive: true })
    const paths = await new AgentHookInstaller({ home }).install()
    const bin = join(home, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'ps'), '#!/bin/sh\necho COMMANDO_ASIDE=abcd1234 TMUX_PANE=%42\n', { mode: 0o700 })
    const result = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [paths.museBridgePath], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMUX_PANE: '', COMMANDO_ASIDE: '', COMMANDO_PORT: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
      })
      let out = ''
      child.stdout.on('data', (data) => { out += String(data) })
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, out }))
      child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'aside-session' }))
    })
    expect(result).toEqual({ code: 0, out: '' })
  })
})

describe('portable work prompt capture', () => {
  it.each([true, false])('includes work URLs only when present in full Claude and Codex prompts (has links: %s)', async (hasLinks) => {
    const home = await temporaryHome(), paths = await new AgentHookInstaller({ home }).install()
    const mock = join(home, 'board-fetch.mjs'), recorded = join(home, 'board-request.json')
    await writeFile(mock, `import { writeFile } from 'node:fs/promises'; globalThis.fetch = async (_url, init) => { await writeFile(${JSON.stringify(recorded)}, init.body); return { ok: true, json: async () => ({}) } }`)
    const prompt = 'x'.repeat(500) + '\nhttps://example.com' + (hasLinks ? ' https://linear.app/team/issue/KEY-123/fix-profiles' : '')
    for (const provider of ['claude', 'codex'] as const) {
      const payload = provider === 'claude' ? { hook_event_name: 'UserPromptSubmit', session_id: 'session-one', prompt } : { type: 'agent-turn-complete', 'thread-id': 'session-one', 'input-messages': [prompt] }
      const args = ['--import', mock, provider === 'claude' ? paths.claudeBridgePath : paths.codexBridgePath, ...(provider === 'codex' ? [JSON.stringify(payload)] : [])]
      const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, args, { env: { ...process.env, TMUX_PANE: '%42', COMMANDO_PORT: '4429' }, stdio: ['pipe', 'ignore', 'pipe'] })
        let stderr = ''; child.stderr.on('data', (chunk) => { stderr += chunk }); child.on('error', reject); child.on('close', (code) => resolve({ code, stderr }))
        child.stdin.end(provider === 'claude' ? JSON.stringify(payload) : '')
      })
      expect(result, provider).toEqual({ code: 0, stderr: '' })
      const body = JSON.parse(await readFile(recorded, 'utf8'))
      const event = provider === 'codex' ? body.event : body
      if (hasLinks) expect(event.boardPromptLinks).toEqual(['https://linear.app/team/issue/KEY-123/fix-profiles'])
      else expect(event).not.toHaveProperty('boardPromptLinks')
    }
  })
})

it.each([true, false])('omits empty work URLs from standalone OpenCode prompt payloads (has links: %s)', async (hasLinks) => {
  const home = await temporaryHome(), paths = await new AgentHookInstaller({ home }).install()
  const events: OpenCodeEvent[] = []
  vi.stubEnv('TMUX_PANE', '%42')
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    events.push(JSON.parse(String(init.body)).event)
    return new Response(null, { status: 200 })
  }))
  const plugin = await loadOpenCodePlugin(paths.openCodePluginPath)
  await plugin['chat.message']({ sessionID: 'main' }, { parts: [{ type: 'text', text: 'https://example.com' + (hasLinks ? ' https://figma.com/design/key/Profile' : '') }] })
  expect(events).toHaveLength(1)
  if (hasLinks) expect(events[0].properties.boardPromptLinks).toEqual(['https://figma.com/design/key/Profile'])
  else expect(events[0].properties).not.toHaveProperty('boardPromptLinks')
})

describe('generated --brief-file hook', () => {
  it('reads JSON and sends it with the ask in the same call', async () => {
    const home = await temporaryHome(), tokenPath = join(home, 'token'), path = join(home, 'brief.json')
    const brief = { lede: 'Continue?', why: 'Save the result', options: [], checks: [], gaps: [], timeline: [], sources: [] }
    await writeFile(tokenPath, 'fake-token'); await writeFile(path, JSON.stringify(brief))
    vi.stubEnv('TMUX_PANE', '%42'); vi.stubEnv('COMMANDO_PORT', '4410')
    const request = vi.fn(async () => ({ ok: true, json: async () => ({ brief: {} }) })); vi.stubGlobal('fetch', request)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const args = ['--ask', 'Continue?', '--key', 'decision', '--brief-file', path]
      const source = generatedSessionBriefCli(tokenPath).replace('const args = process.argv.slice(2)', `const args = ${JSON.stringify(args)}`)
      await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
      expect(request).toHaveBeenCalledWith('http://127.0.0.1:4410/api/session-brief', expect.objectContaining({ body: JSON.stringify({ ask: { question: 'Continue?', options: [], key: 'decision', brief } }) }))
    } finally { log.mockRestore() }
  })
  it('fails invalid JSON and a missing ask before transport with a clear message', async () => {
    const home = await temporaryHome(), path = join(home, 'invalid.json'); await writeFile(path, '{invalid')
    vi.stubEnv('TMUX_PANE', '%42'); vi.stubEnv('COMMANDO_PORT', '4410')
    const request = vi.fn(); vi.stubGlobal('fetch', request)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {}), previous = process.exitCode
    try {
      for (const args of [['--ask', 'Continue?', '--key', 'decision', '--brief-file', path], ['--brief-file', path]]) {
        const source = generatedSessionBriefCli(join(home, 'token')).replace('const args = process.argv.slice(2)', `const args = ${JSON.stringify(args)}`)
        await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
      }
      expect(request).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Invalid --brief-file:'))
      expect(error).toHaveBeenCalledWith('--brief-file requires --ask in the same call first')
    } finally { process.exitCode = previous; error.mockRestore() }
  })
})
