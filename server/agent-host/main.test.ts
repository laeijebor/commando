import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSessionInfo } from '../../shared/agent-chat.js'

const state = vi.hoisted(() => ({
  busy: false,
  info: { paneId: '%77', provider: 'cursor', cwd: '/workspace', status: 'idle', hostPid: 1, hostVersion: 1, sessionId: 'agent-123', permissionMode: 'default' } as ChatSessionInfo,
  listeners: new Map<string, ((info: ChatSessionInfo) => void)[]>(),
  execFile: vi.fn(),
  hostNotice: vi.fn(),
}))
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), execFile: state.execFile }))
vi.mock('node:readline', () => ({ createInterface: () => ({ on: vi.fn() }) }))
vi.mock('./build.js', () => ({ agentHostBuild: async () => 'test-build' }))
vi.mock('../chat-images.js', () => ({ ChatImageStore: class {} }))
vi.mock('./host.js', () => ({ AgentHost: class { add() {} start() {} } }))
vi.mock('./factory.js', () => ({ createChatProviderSession: async () => ({
  get busy() { return state.busy },
  on: (event: string, listener: (info: ChatSessionInfo) => void) => state.listeners.set(event, [...state.listeners.get(event) ?? [], listener]),
  snapshot: () => ({ session: state.info, items: [] }),
  setResumeCommand: vi.fn(),
  hostNotice: state.hostNotice,
  start: async () => {},
}) }))

const originalArgv = process.argv
let originalSignals: Map<'SIGTERM' | 'SIGHUP', ((signal: NodeJS.Signals) => void)[]>
beforeEach(() => {
  vi.resetModules()
  state.listeners.clear()
  state.execFile.mockReset()
  state.hostNotice.mockReset()
  state.busy = false
  state.info = { ...state.info, status: 'idle', permissionMode: 'default' }
  originalSignals = new Map((['SIGTERM', 'SIGHUP'] as const).map((signal) => [signal, process.listeners(signal)]))
  vi.stubEnv('TMUX_PANE', '%77')
  vi.stubEnv('COMMANDO_AGENT_LAUNCHER', '/c/commando-agent')
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  process.argv = ['node', fileURLToPath(new URL('./main.ts', import.meta.url)), 'cursor', '--resume', 'agent-123', '--permission-mode', 'default']
})
afterEach(() => {
  process.argv = originalArgv
  for (const [signal, original] of originalSignals) {
    for (const listener of process.listeners(signal)) if (!original.includes(listener)) process.removeListener(signal, listener)
  }
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})
const emit = (event: string) => state.listeners.get(event)?.forEach((listener) => listener(state.info))

describe('provider restart requests', () => {
  it('respawns an idle Cursor chat with its current permissions and resume id', async () => {
    await import('./main.js')
    await vi.waitFor(() => expect(state.listeners.has('restart')).toBe(true))
    state.info = { ...state.info, permissionMode: 'plan', prePlanPermissionMode: 'default' }
    emit('session')
    emit('restart')
    expect(state.execFile).toHaveBeenCalledTimes(1)
    const [command, args] = state.execFile.mock.calls[0]
    expect(command).toBe('tmux')
    expect(args).toEqual(expect.arrayContaining(['respawn-pane', '-k', '-t', '%77']))
    expect(args.at(-1)).toContain('commando-agent cursor')
    expect(args.at(-1)).toContain('--permission-mode plan')
    expect(args.at(-1)).toContain('--pre-plan-permission-mode default')
    expect(args.at(-1)).toContain('--resume agent-123')
  })
  it('waits for a busy Cursor chat to become idle before respawning', async () => {
    state.busy = true
    state.info = { ...state.info, status: 'running' }
    await import('./main.js')
    await vi.waitFor(() => expect(state.listeners.has('restart')).toBe(true))
    emit('restart')
    expect(state.execFile).not.toHaveBeenCalled()
    state.info = { ...state.info, status: 'idle' }
    emit('session')
    expect(state.execFile).not.toHaveBeenCalled()
    state.busy = false
    emit('session')
    expect(state.execFile).toHaveBeenCalledTimes(1)
  })
  it('respawns once while a respawn is under way, and shows a failed one in the chat', async () => {
    await import('./main.js')
    await vi.waitFor(() => expect(state.listeners.has('restart')).toBe(true))
    emit('restart')
    emit('session')
    expect(state.execFile).toHaveBeenCalledTimes(1)
    const callback = state.execFile.mock.calls[0].at(-1) as (error: Error | null) => void
    callback(new Error('no such pane'))
    expect(state.hostNotice).toHaveBeenCalledWith('error', expect.stringContaining('Restart failed: no such pane'))
    emit('restart')
    expect(state.execFile).toHaveBeenCalledTimes(2)
  })
  it('preserves Cursor cloud flags across restarts', async () => {
    process.argv = [
      'node', fileURLToPath(new URL('./main.ts', import.meta.url)), 'cursor',
      '--cloud', '--cloud-repo', 'acme/widget', '--cloud-ref', 'main', '--auto-create-pr',
      '--resume', 'bc-12345678', '--permission-mode', 'bypassPermissions',
    ]
    state.info = { ...state.info, sessionId: 'bc-12345678', permissionMode: 'bypassPermissions' }
    await import('./main.js')
    await vi.waitFor(() => expect(state.listeners.has('restart')).toBe(true))
    emit('restart')
    const [, args] = state.execFile.mock.calls[0]
    expect(args.at(-1)).toContain('--cloud --cloud-repo acme/widget --cloud-ref main --auto-create-pr')
    expect(args.at(-1)).toContain('--resume bc-12345678')
  })
})

describe('Cursor cloud CLI flags', () => {
  it('parses cloud flags and keeps them in sessionFlags, withSessionSettings, and chatResumeCommand', async () => {
    const { parseHostArgs, sessionFlags, withSessionSettings, chatResumeCommand } = await import('./main.js')
    const parsed = parseHostArgs([
      'cursor', '--cloud', '--cloud-repo', 'acme/widget', '--cloud-ref', 'release/v1', '--auto-create-pr', '--prompt', '--cloud-repo ignored',
    ], {})
    expect(typeof parsed).toBe('object')
    if (typeof parsed === 'string') return
    expect(parsed.cloud).toEqual({ repo: 'acme/widget', ref: 'release/v1', autoCreatePr: true })
    expect(parsed.prompt).toBe('--cloud-repo ignored')
    const updated = withSessionSettings(parsed, { ...state.info, selectedModel: 'sonnet-4.6', permissionMode: 'plan' })
    expect(updated.cloud).toEqual({ repo: 'acme/widget', ref: 'release/v1', autoCreatePr: true })
    expect(sessionFlags(updated)).toContain('--cloud')
    expect(chatResumeCommand('/c/commando-agent', updated))
      .toContain('--cloud --cloud-repo acme/widget --cloud-ref release/v1 --auto-create-pr')
  })

  it.each([
    ['claude', '--cloud'],
    ['codex', '--cloud'],
    ['muse', '--cloud-repo', 'acme/widget'],
    ['deepseek', '--cloud-ref', 'main'],
    ['claude', '--auto-create-pr'],
  ])('rejects cloud flags on non-cursor provider (%s %s)', async (...argv) => {
    const { parseHostArgs } = await import('./main.js')
    expect(typeof parseHostArgs(argv, {})).toBe('string')
    expect(parseHostArgs(argv, {})).toContain('only for cursor')
  })

  it.each([
    ['cursor', '--cloud-repo', 'file:///etc/passwd'],
    ['cursor', '--cloud-ref', 'bad..ref'],
  ])('rejects invalid cloud flag values (%j)', async (...argv) => {
    const { parseHostArgs } = await import('./main.js')
    expect(typeof parseHostArgs(argv, {})).toBe('string')
    expect(parseHostArgs(argv, {})).toContain('Invalid cloud')
  })
})
