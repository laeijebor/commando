import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentResume, AgentStatus } from '../shared/protocol.js'
import { AgentResumeService, agentExitOutput, isShellQuestion, UNSENT_INPUT_NOTE, type AgentResumeDeps, type ResumePane } from './agent-resume.js'

const TARGET = '11111111-1111-4111-8111-111111111111'
const OTHER_TARGET = '22222222-2222-4222-8222-222222222222'
const SESSION = 'ba080dbd-899d-41d3-a94d-44032d806009'
const NEW_SESSION = '9dacc77c-d2bc-4ad1-ad39-1439bf5453c1'
const OLD_SERVER = '100:1000'
const NEW_SERVER = '200:2000'
const CLAUDE = '/Users/me/.local/bin/claude --dangerously-skip-permissions'

function pane(overrides: Partial<ResumePane> = {}): ResumePane {
  return {
    id: '%1', targetId: TARGET, sessionId: '$1', command: '2.1.295', path: '/repo', processId: 500, active: false,
    ...overrides,
  }
}

function hookStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    paneId: '%1', provider: 'claude', agentSessionId: SESSION, status: 'working', summary: '', source: 'hook',
    confidence: 'high', reason: '', updatedAt: 0, ...overrides,
  }
}

describe('AgentResumeService', () => {
  let directory: string
  let now: number
  let timers: Array<{ at: number; callback: () => void }>
  let panes: Map<string, ResumePane>
  let sent: Array<{ paneId: string; command: string; clearLine?: boolean }>
  let resumes: Map<string, AgentResume>
  let deps: AgentResumeDeps
  let services: AgentResumeService[]

  const service = (overrides: Partial<AgentResumeDeps> = {}) => {
    const created = new AgentResumeService({ ...deps, ...overrides })
    services.push(created)
    return created
  }

  async function advance(ms: number): Promise<void> {
    const until = now + ms
    for (;;) {
      timers.sort((left, right) => left.at - right.at)
      const next = timers[0]
      if (!next || next.at > until) break
      timers.shift()
      now = next.at
      next.callback()
      // Let the runner's async steps settle before the next timer.
      await settle()
    }
    now = until
    await settle()
  }

  async function settle(): Promise<void> {
    for (let index = 0; index < 10; index += 1) await Promise.resolve()
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'commando-agent-resume-'))
    now = 1_000_000
    timers = []
    panes = new Map()
    sent = []
    resumes = new Map()
    services = []
    deps = {
      statePath: join(directory, 'agent-resume.json'),
      readProcessTable: vi.fn(async () => `  700   500 ${CLAUDE}\n  701   501 ${CLAUDE}\n`),
      readProcessEnvironment: vi.fn(async () => `${CLAUDE} SECRET=x CLAUDE_CONFIG_DIR=/Users/me/.claudep\n`),
      currentPane: (targetId) => panes.get(targetId),
      sendCommand: async (target, command, options) => { sent.push({ paneId: target.id, command, ...(options?.clearLine ? { clearLine: true } : {}) }) },
      pathExists: async () => true,
      onChange: (change) => {
        if (change.type === 'upsert') resumes.set(change.resume.targetId, change.resume)
        else resumes.delete(change.targetId)
      },
      now: () => now,
      setTimer: (callback, ms) => { timers.push({ at: now + ms, callback }) },
      onError: (error) => { throw error },
    }
  })

  afterEach(async () => {
    await Promise.all(services.map((created) => created.flush()))
    await rm(directory, { recursive: true, force: true })
  })

  async function recordOn(server: string, resume = service(), target = pane()): Promise<AgentResumeService> {
    panes.set(target.targetId, target)
    await resume.observeHookStatus(hookStatus({ paneId: target.id }), target, server)
    return resume
  }

  it('records the resume command from the running agent, without other environment', async () => {
    const resume = await recordOn(OLD_SERVER)
    expect(resume.get(TARGET)).toMatchObject({
      provider: 'claude',
      sessionId: SESSION,
      path: '/repo',
      serverId: OLD_SERVER,
      command: `env CLAUDE_CONFIG_DIR=/Users/me/.claudep /Users/me/.local/bin/claude --dangerously-skip-permissions --resume ${SESSION}`,
    })
    await resume.flush()
    const saved = await readFile(deps.statePath!, 'utf8')
    expect(saved).not.toContain('SECRET')
  })

  it('records a chat pane as a chat resume, never its claude child as a TUI', async () => {
    const host = 'node --import /c/node_modules/tsx/dist/loader.mjs /c/server/agent-host/main.ts claude --config-dir /Users/me/.claudew --permission-mode acceptEdits --prompt fix it please'
    const resume = service({
      chatLauncher: '/c/scripts/commando-agent',
      readProcessTable: vi.fn(async () => [
        `  500     1 bash /c/scripts/commando-agent claude --config-dir /Users/me/.claudew`,
        `  600   500 ${host}`,
        `  700   600 /Users/me/.local/bin/claude --output-format stream-json --verbose --permission-mode acceptEdits`,
      ].join('\n')),
      readProcessEnvironment: vi.fn(async () => `${host} SECRET=x\n`),
    })
    await recordOn(OLD_SERVER, resume)
    expect(resume.get(TARGET)?.command).toBe(`/c/scripts/commando-agent claude --config-dir /Users/me/.claudew --permission-mode acceptEdits --resume ${SESSION}`)
  })

  it('records a DeepSeek host for automatic resume without copying API keys or a Claude profile', async () => {
    const host = 'node /c/server/agent-host/main.ts deepseek --permission-mode acceptEdits'
    const resume = service({
      chatLauncher: '/c/scripts/commando-agent',
      chatSettings: () => ({ model: 'deepseek-flash[1m]', permissionMode: 'acceptEdits' }),
      readProcessTable: vi.fn(async () => `  500 1 ${host}\n  700 500 /bin/claude --output-format stream-json\n`),
      readProcessEnvironment: vi.fn(async () => `${host} DEEPSEEK_API_KEY=secret CLAUDE_CONFIG_DIR=/wrong/.claude`),
    })
    await resume.observeHookStatus(hookStatus({ provider: 'deepseek' }), pane(), OLD_SERVER)
    expect(resume.get(TARGET)).toMatchObject({ provider: 'deepseek', command: `/c/scripts/commando-agent deepseek --model 'deepseek-flash[1m]' --permission-mode acceptEdits --resume ${SESSION}` })
    await resume.flush()
    expect(await readFile(deps.statePath!, 'utf8')).not.toContain('secret')
  })

  it('restores a Cursor chat host instead of its CLI child and refreshes picker settings without API keys', async () => {
    const id = 'agent-11111111-2222-3333-4444-555555555555'
    const host = 'node /c/server/agent-host/main.ts cursor --permission-mode bypassPermissions'
    let permissionMode = 'bypassPermissions'
    const resume = service({
      chatLauncher: '/c/scripts/commando-agent',
      chatSettings: () => ({ permissionMode, bypassAllowed: true }),
      readProcessTable: vi.fn(async () => `  500 1 ${host}\n  700 500 /bin/agent\n`),
      readProcessEnvironment: vi.fn(async () => `${host} CURSOR_API_KEY=secret`),
    })
    await resume.observeHookStatus(hookStatus({ provider: 'cursor', agentSessionId: id }), pane(), OLD_SERVER)
    expect(resume.get(TARGET)).toMatchObject({ provider: 'cursor', command: `/c/scripts/commando-agent cursor --permission-mode bypassPermissions --resume ${id}` })
    permissionMode = 'auto'
    await resume.observeHookStatus(hookStatus({ provider: 'cursor', agentSessionId: id }), pane(), OLD_SERVER)
    expect(resume.get(TARGET)?.command).toBe(`/c/scripts/commando-agent cursor --permission-mode auto --resume ${id}`)
  })

  it('restores a Codex chat host instead of its app-server child, keeping permission flags and picker changes', async () => {
    const host = 'node /c/server/agent-host/main.ts codex --permission-mode bypassPermissions'
    let permissionMode = 'bypassPermissions'
    const resume = service({
      chatLauncher: '/c/scripts/commando-agent',
      chatSettings: () => ({ permissionMode, bypassAllowed: true }),
      readProcessTable: vi.fn(async () => `  500 1 ${host}\n  700 500 /bin/codex app-server\n`),
      readProcessEnvironment: vi.fn(async () => ''),
    })
    await resume.observeHookStatus(hookStatus({ provider: 'codex' }), pane(), OLD_SERVER)
    expect(resume.get(TARGET)).toMatchObject({
      provider: 'codex',
      command: `/c/scripts/commando-agent codex --permission-mode bypassPermissions --resume ${SESSION}`,
    })
    permissionMode = 'plan'
    await resume.observeHookStatus(hookStatus({ provider: 'codex' }), pane(), OLD_SERVER)
    expect(resume.get(TARGET)?.command).toBe(`/c/scripts/commando-agent codex --permission-mode plan --allow-dangerously-skip-permissions --resume ${SESSION}`)
  })

  it('rebuilds a chat record when the chat\'s pickers change, so a resume keeps them', async () => {
    const host = 'node --import /c/node_modules/tsx/dist/loader.mjs /c/server/agent-host/main.ts claude --config-dir /Users/me/.claudew --model haiku --permission-mode default'
    let settings: { model?: string; effort?: string; permissionMode: string } | undefined
    const table = vi.fn(async () => `  500     1 ${host}`)
    const resume = service({
      chatLauncher: '/c/scripts/commando-agent',
      chatSettings: () => settings,
      readProcessTable: table,
      readProcessEnvironment: vi.fn(async () => `${host}\n`),
    })
    await recordOn(OLD_SERVER, resume, pane({ processId: 500 }))
    expect(resume.get(TARGET)?.command).toBe(`/c/scripts/commando-agent claude --config-dir /Users/me/.claudew --model haiku --permission-mode default --resume ${SESSION}`)
    settings = { model: 'sonnet', effort: 'high', permissionMode: 'plan' }
    await resume.observeHookStatus(hookStatus(), pane({ processId: 500 }), OLD_SERVER)
    expect(resume.get(TARGET)?.command).toBe(`/c/scripts/commando-agent claude --config-dir /Users/me/.claudew --model sonnet --effort high --permission-mode plan --resume ${SESSION}`)
    // Unchanged settings do not read the process table again, and unknown ones keep the record.
    await resume.observeHookStatus(hookStatus(), pane({ processId: 500 }), OLD_SERVER)
    settings = undefined
    await resume.observeHookStatus(hookStatus(), pane({ processId: 500 }), OLD_SERVER)
    expect(table).toHaveBeenCalledTimes(2)
    expect(resume.get(TARGET)?.command).toContain('--model sonnet --effort high --permission-mode plan')
  })

  it("resumes Claude Code running a chat's conversation as Claude Code, with the way back to the chat", async () => {
    const host = 'node --import /c/node_modules/tsx/dist/loader.mjs /c/server/agent-host/main.ts claude --config-dir /Users/me/.claudep --permission-mode default'
    let settings: { permissionMode: string } | undefined = { permissionMode: 'default' }
    let chatReturn: string | undefined
    let table = `  500     1 ${host}`
    const resume = service({
      chatLauncher: '/c/scripts/commando-agent',
      chatSettings: () => settings,
      chatReturnCommand: () => chatReturn,
      readProcessTable: vi.fn(async () => table),
      readProcessEnvironment: vi.fn(async (pid: number) => pid === 500 ? `${host}\n` : `${CLAUDE} --resume ${SESSION} CLAUDE_CONFIG_DIR=/Users/me/.claudep\n`),
    })
    await recordOn(OLD_SERVER, resume, pane({ processId: 500 }))
    expect(resume.get(TARGET)?.command).toContain('/c/scripts/commando-agent claude')
    // The chat switched: the same conversation now runs in Claude Code, under the switch's shell.
    settings = undefined
    chatReturn = `/c/scripts/commando-agent claude --config-dir /Users/me/.claudep --permission-mode default --resume ${SESSION} --from-claude-code`
    // Claude Code on another conversation is not this chat's.
    table = `  500     1 /bin/zsh\n  700   500 ${CLAUDE} --resume 99999999-0000`
    await resume.observeHookStatus(hookStatus(), pane({ processId: 500 }), OLD_SERVER)
    expect(resume.get(TARGET)?.command).toContain('/c/scripts/commando-agent claude')
    now += 31_000
    table = [`  500     1 /bin/bash -c set -m; ${CLAUDE} --resume ${SESSION}; exec /c/scripts/commando-agent claude`, `  700   500 ${CLAUDE} --resume ${SESSION}`].join('\n')
    await resume.observeHookStatus(hookStatus(), pane({ processId: 500 }), OLD_SERVER)
    expect(resume.get(TARGET)?.command).toBe(`env CLAUDE_CONFIG_DIR=/Users/me/.claudep ${CLAUDE} --resume ${SESSION}; ${chatReturn}`)
  })

  it.each([
    { home: '/Users/me/.codex-work', prefix: 'env CODEX_HOME=/Users/me/.codex-work ' },
    { home: "/Users/me/codex'work", prefix: `env 'CODEX_HOME=/Users/me/codex'"'"'work' ` },
    { home: undefined, prefix: '' },
  ])('restores a Codex TUI chat handoff with CODEX_HOME=$home on both halves', async ({ home, prefix }) => {
    const codex = `/bin/codex resume ${SESSION}`
    const chatReturn = `env COMMANDO_PORT=4410 /c/scripts/commando-agent codex --permission-mode default --resume ${SESSION} --from-claude-code`
    const resume = service({
      chatReturnCommand: () => chatReturn,
      readProcessTable: vi.fn(async () => `  700 500 ${codex}\n`),
      readProcessEnvironment: vi.fn(async () => `${codex}${home ? ` CODEX_HOME=${home}` : ''}\n`),
    })

    await resume.observeHookStatus(hookStatus({ provider: 'codex' }), pane(), OLD_SERVER)

    expect(resume.get(TARGET)?.command).toBe(`${prefix}${codex}; ${prefix}${chatReturn}`)
  })

  it('reads the process table once per conversation, not per hook event', async () => {
    const resume = await recordOn(OLD_SERVER)
    await resume.observeHookStatus(hookStatus(), pane(), OLD_SERVER)
    expect(deps.readProcessTable).toHaveBeenCalledTimes(1)
  })

  it('ignores inferred statuses and unresumable sessions', async () => {
    const resume = service()
    await resume.observeHookStatus(hookStatus({ source: 'heuristic' }), pane(), OLD_SERVER)
    await resume.observeHookStatus(hookStatus({ provider: 'codex', agentSessionId: 'codex:%1' }), pane(), OLD_SERVER)
    expect(resume.get(TARGET)).toBeUndefined()
  })

  it('forgets an agent the user exited while tmux kept running', async () => {
    const resume = await recordOn(OLD_SERVER)
    resume.reconcile([pane({ command: 'zsh' })], OLD_SERVER)
    expect(resume.get(TARGET)).toBeUndefined()
    await advance(60_000)
    expect(sent).toEqual([])
  })

  describe('agents that go down together while tmux keeps running', () => {
    const THIRD_TARGET = '33333333-3333-4333-8333-333333333333'
    const targets = [
      pane(),
      pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }),
      pane({ id: '%3', targetId: THIRD_TARGET, processId: 502 }),
    ]
    const shell = (target: ResumePane) => ({ ...target, command: 'zsh' })

    async function recordAll(): Promise<AgentResumeService> {
      const resume = service({
        readProcessTable: vi.fn(async () => targets.map((target) => `  ${target.processId! + 200}   ${target.processId} ${CLAUDE}`).join('\n')),
      })
      for (const target of targets) await recordOn(OLD_SERVER, resume, target)
      return resume
    }

    function exit(resume: AgentResumeService, ...exited: ResumePane[]): void {
      for (const target of exited) panes.set(target.targetId, shell(target))
      resume.reconcile([...panes.values()], OLD_SERVER)
    }

    it('resumes them, as a restart would', async () => {
      const resume = await recordAll()
      exit(resume, ...targets)
      expect(resumes.get(TARGET)?.state).toBe('queued')
      await advance(30_000)
      expect(sent.map((entry) => entry.paneId).sort()).toEqual(['%1', '%2', '%3'])
    })

    it('brings back the conversation before one that never ran a turn, never the empty one', async () => {
      const resume = await recordAll()
      const command = resume.get(TARGET)!.command
      await resume.observeHookStatus(hookStatus({ agentSessionId: NEW_SESSION, status: 'unknown' }), targets[0], OLD_SERVER)
      expect(resume.get(TARGET)?.unused).toBe(true)
      exit(resume, ...targets)
      expect(resume.get(TARGET)).toMatchObject({ sessionId: SESSION, command })
      await advance(30_000)
      expect(sent.find((entry) => entry.paneId === '%1')?.command).toBe(command)
    })

    it('brings back the earlier exits when a crash spreads over several discoveries', async () => {
      const resume = await recordAll()
      exit(resume, targets[0])
      expect(resume.get(TARGET)).toBeUndefined()
      await advance(2_000)
      exit(resume, targets[1])
      await advance(2_000)
      exit(resume, targets[2])
      await advance(30_000)
      expect(sent.map((entry) => entry.paneId).sort()).toEqual(['%1', '%2', '%3'])
    })

    it('treats exits further apart than the crash window as deliberate', async () => {
      const resume = await recordAll()
      exit(resume, targets[0])
      await advance(11_000)
      exit(resume, targets[1])
      await advance(11_000)
      exit(resume, targets[2])
      await advance(30_000)
      expect(sent).toEqual([])
      expect(targets.map((target) => resume.get(target.targetId))).toEqual([undefined, undefined, undefined])
    })

    it('leaves two agents exiting together to the user', async () => {
      const resume = await recordAll()
      exit(resume, targets[0], targets[1])
      await advance(30_000)
      expect(sent).toEqual([])
    })

    it('resumes them when the daemon went down with them and finds them on its first discovery', async () => {
      await (await recordAll()).flush()
      const restarted = service()
      await restarted.load()
      exit(restarted, ...targets)
      await advance(30_000)
      expect(sent).toHaveLength(3)
    })

    /** Crashes all three and lets their resumes start and report in, so each resume is confirmed. */
    async function crashAndResume(resume: AgentResumeService): Promise<void> {
      exit(resume, ...targets)
      await advance(15_000)
      expect(sent).toHaveLength(3)
      for (const target of targets) {
        panes.set(target.targetId, target)
        await resume.observeHookStatus(hookStatus({ paneId: target.id }), target, OLD_SERVER)
      }
      await advance(30_000)
      expect(resumes.get(TARGET)?.state).toBe('resumed')
    }

    it('does not resume them again when they go down soon after their resume', async () => {
      const resume = await recordAll()
      await crashAndResume(resume)
      await advance(60_000)
      exit(resume, ...targets)
      await advance(30_000)
      expect(sent).toHaveLength(3)
      expect(targets.map((target) => resume.get(target.targetId))).toEqual([undefined, undefined, undefined])
    })

    it('resumes them again after a later crash, once the grace has passed', async () => {
      const resume = await recordAll()
      await crashAndResume(resume)
      await advance(10 * 60_000)
      exit(resume, ...targets)
      await advance(30_000)
      expect(sent).toHaveLength(6)
    })

    it('keeps the grace after a resume across a daemon restart', async () => {
      const resume = await recordAll()
      await crashAndResume(resume)
      await resume.flush()
      const restarted = service()
      await restarted.load()
      exit(restarted, ...targets)
      await advance(30_000)
      expect(sent).toHaveLength(3)
    })

    it('does not type over input the user started after the exit', async () => {
      const typed = new Map<string, number>()
      const resume = await recordAll()
      const watching = service({ lastInputAt: (paneId) => typed.get(paneId), readProcessTable: deps.readProcessTable })
      await resume.flush()
      await watching.load()
      exit(watching, targets[0])
      await advance(1_000)
      typed.set('%1', now)
      await advance(1_000)
      exit(watching, targets[1], targets[2])
      await advance(30_000)
      expect(sent.map((entry) => entry.paneId).sort()).toEqual(['%2', '%3'])
      expect(resumes.get(TARGET)?.state).toBe('failed')
    })

    it('leaves a pane that runs something new by the time its turn comes', async () => {
      const resume = await recordAll()
      exit(resume, ...targets)
      panes.set(THIRD_TARGET, { ...targets[2], command: 'vim' })
      await advance(30_000)
      expect(sent.map((entry) => entry.paneId).sort()).toEqual(['%1', '%2'])
    })
  })

  it('resumes a pane restored on a new tmux server once its shell is ready', async () => {
    const resume = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ id: '%9', command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    expect(resumes.get(TARGET)?.state).toBe('queued')
    await advance(3_000)
    expect(sent).toEqual([])
    await advance(2_000)
    expect(sent).toEqual([{ paneId: '%9', command: resume.get(TARGET)!.command }])
    expect(resumes.get(TARGET)?.state).toBe('resuming')

    // The resumed agent's own hook confirms it and moves the record to the new server.
    panes.set(TARGET, pane({ id: '%9' }))
    await resume.observeHookStatus(hookStatus({ paneId: '%9' }), panes.get(TARGET), NEW_SERVER)
    expect(resumes.get(TARGET)?.state).toBe('resumed')
    expect(resume.get(TARGET)?.serverId).toBe(NEW_SERVER)
  })

  it('records from discovery, so a resumed agent moves to the new server without a status change', async () => {
    const resume = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ id: '%9', command: 'zsh' }))
    const status = hookStatus({ paneId: '%9' })
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER, () => status)
    await advance(5_000)
    expect(sent).toHaveLength(1)

    // The registry still holds the same status; only the pane's process changed.
    panes.set(TARGET, pane({ id: '%9' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER, () => status)
    await advance(0)
    expect(resume.get(TARGET)?.serverId).toBe(NEW_SERVER)
    expect(resumes.get(TARGET)?.state).toBe('resumed')

    // Exiting it now is deliberate, so the next restart leaves the pane alone.
    resume.reconcile([pane({ id: '%9', command: 'zsh' })], NEW_SERVER, () => status)
    expect(resume.get(TARGET)).toBeUndefined()
  })

  it('backs off reading the process table when the agent is not a child of the pane shell', async () => {
    const readTable = vi.fn(async () => '')
    const resume = service({ readProcessTable: readTable })
    panes.set(TARGET, pane())
    resume.reconcile([pane()], OLD_SERVER, () => hookStatus())
    await advance(0)
    resume.reconcile([pane()], OLD_SERVER, () => hookStatus())
    await advance(0)
    expect(readTable).toHaveBeenCalledTimes(1)
    expect(resume.get(TARGET)).toBeUndefined()
    await advance(30_000)
    resume.reconcile([pane()], OLD_SERVER, () => hookStatus())
    await advance(0)
    expect(readTable).toHaveBeenCalledTimes(2)
  })

  it('tries each restore once, even across repeated discoveries', async () => {
    const resume = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(60_000)
    expect(sent).toHaveLength(1)
  })

  it('staggers resumes and starts with the active pane', async () => {
    const resume = await recordOn(OLD_SERVER)
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh', active: true }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%2'])
    await advance(2_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%2'])
    await advance(500)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%2', '%1'])
  })

  it('leaves a pane alone when someone already started something in it', async () => {
    const resume = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    panes.set(TARGET, pane({ command: 'vim' }))
    await advance(10_000)
    expect(sent).toEqual([])
    expect(resumes.has(TARGET)).toBe(false)
  })

  it('reports a folder that no longer exists', async () => {
    const resume = await recordOn(OLD_SERVER, service({ pathExists: async () => false }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    expect(resumes.get(TARGET)).toMatchObject({ state: 'failed', error: 'The folder no longer exists: /repo' })
  })

  it('fails when the agent does not start, and retries on request', async () => {
    const resume = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    await advance(20_000)
    expect(resumes.get(TARGET)?.state).toBe('failed')

    expect(resume.retry()).toBe(1)
    await advance(3_000)
    expect(sent).toHaveLength(2)
    expect(resumes.get(TARGET)?.state).toBe('resuming')
  })

  it('requeues after a daemon restart that came before the send', async () => {
    const first = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ command: 'zsh' }))
    first.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await first.flush()

    const second = service()
    await second.load()
    expect(second.get(TARGET)?.attemptedServerId).toBeUndefined()
    second.reconcile([panes.get(TARGET)!], NEW_SERVER)
    expect(resumes.get(TARGET)?.state).toBe('queued')
  })

  it('forgets a record whose agent came back on this server and then went away', async () => {
    const first = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ command: 'zsh' }))
    first.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    expect(first.get(TARGET)?.attemptedServerId).toBe(NEW_SERVER)
    await first.flush()

    // The daemon restarted after sending, before learning the outcome.
    resumes.clear()
    const second = service()
    await second.load()
    second.reconcile([panes.get(TARGET)!], NEW_SERVER)
    expect(second.get(TARGET)).toBeUndefined()
  })

  it('never retypes a failed resume on a later restart unless retried', async () => {
    const resume = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(25_000)
    expect(resumes.get(TARGET)?.state).toBe('failed')
    expect(resume.get(TARGET)).toBeUndefined()

    resume.reconcile([panes.get(TARGET)!], '300:3000')
    await advance(30_000)
    expect(sent).toHaveLength(1)
  })

  it('runs the pane at the front of the queue when an active pane jumps ahead', async () => {
    const resume = await recordOn(OLD_SERVER)
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(1_000)
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh', active: true }))
    resume.reconcile([panes.get(OTHER_TARGET)!], NEW_SERVER)
    await advance(30_000)
    expect(sent.map((entry) => entry.paneId).sort()).toEqual(['%1', '%2'])
  })

  it('does not type over input the user started in a waiting pane', async () => {
    const lines = new Map([['%1', '➜  repo '], ['%2', '➜  repo ']])
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)! }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    // The second pane waits out the stagger while the user starts typing in it.
    lines.set('%2', '➜  repo git checkout ma')
    await advance(2_500)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)).toMatchObject({ state: 'queued', note: UNSENT_INPUT_NOTE })
    // Unsent input is waited out, then given up on with Retry.
    await advance(2 * 60 * 1_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)).toMatchObject({ state: 'failed', error: 'The pane has unsent input, so nothing was typed. Clear it, then retry.' })
    expect(resumes.get(OTHER_TARGET)?.note).toBeUndefined()
  })

  it('resumes once the user clears the line they were typing', async () => {
    const lines = new Map([['%1', '➜  repo '], ['%2', '➜  repo ']])
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)! }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    lines.set('%2', '➜  repo git checkout ma')
    await advance(10_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    lines.set('%2', '➜  repo ')
    await advance(1_000)
    // Input was seen, so the line is cleared anyway before typing.
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('resuming')
    expect(resumes.get(OTHER_TARGET)?.note).toBeUndefined()
  })

  it('keeps waiting while the cursor sits before text the user typed', async () => {
    const rows = new Map<string, { line: string; rest: string }>([['%1', { line: '➜  repo ', rest: '' }], ['%2', { line: '➜  repo ', rest: '' }]])
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => rows.get(target.id)!, terminalAttached: async () => true }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    rows.set('%2', { line: '➜  repo git stat', rest: '' })
    await advance(5_000)
    // Ctrl-A: up to the cursor the line looks bare, but the text is still after it.
    rows.set('%2', { line: '➜  repo ', rest: 'git stat' })
    await advance(10_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    rows.set('%2', { line: '➜  repo ', rest: '' })
    await advance(1_000)
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
  })

  it.each([
    { from: 'through Commando', viaCommando: true },
    { from: 'in a terminal outside Commando', viaCommando: false },
  ])('keeps input typed $from when a later read of the prompt fails', async ({ viaCommando }) => {
    const lines = new Map<string, string | undefined>([['%1', '➜  repo'], ['%2', '➜  repo']])
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({
      readPromptLine: async (target) => {
        const line = lines.get(target.id)
        if (line === undefined) throw new Error('capture timed out')
        return line
      },
      lastInputAt: (paneId) => paneId === '%2' ? typedAt : undefined,
      terminalAttached: async () => !viaCommando,
    }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    if (viaCommando) typedAt = now
    lines.set('%2', '➜  repo git checkout ma')
    await advance(3_000)
    // A row that cannot be read says nothing about whether the typed line is still there.
    lines.set('%2', undefined)
    await advance(3_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    lines.set('%2', '➜  repo')
    await advance(1_000)
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
  })

  it('keeps waiting on seen input after the outside terminal that typed it detaches', async () => {
    const lines = new Map([['%1', '➜  repo'], ['%2', '➜  repo']])
    let attached = true
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, terminalAttached: async () => attached }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    lines.set('%2', '➜  repo git checkout ma')
    await advance(3_000)
    attached = false
    await advance(3_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    lines.set('%2', '➜  repo')
    await advance(1_000)
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
  })

  it('looks again instead of typing when the prompt cannot be read on its turn', async () => {
    let readable = true
    const resume = await recordOn(OLD_SERVER, service({
      readPromptLine: async (target) => {
        if (target.id === '%2' && !readable) throw new Error('capture timed out')
        return '➜  repo'
      },
      terminalAttached: async () => true,
    }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    readable = false
    await advance(5_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    // Nobody is known to have typed, so the pane is not told to send or clear a line.
    expect(resumes.get(OTHER_TARGET)).toMatchObject({ state: 'queued' })
    expect(resumes.get(OTHER_TARGET)?.note).toBeUndefined()
    readable = true
    await advance(1_000)
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: undefined }])
  })

  it('keeps the resume when a command typed before a failed first read starts running', async () => {
    let readable = true
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({
      readPromptLine: async (target) => {
        if (target.id === '%2' && !readable) throw new Error('capture timed out')
        return '➜  repo'
      },
      lastInputAt: (paneId) => paneId === '%2' ? typedAt : undefined,
      terminalAttached: async () => false,
    }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    typedAt = now
    readable = false
    await advance(3_000)
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'make' }))
    await advance(3_000)
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    readable = true
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    await advance(1_000)
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
  })

  it('gives up without typing when the prompt stays unreadable', async () => {
    let readable = true
    const resume = await recordOn(OLD_SERVER, service({
      readPromptLine: async (target) => {
        if (target.id === '%2' && !readable) throw new Error('capture timed out')
        return '➜  repo'
      },
    }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    readable = false
    await advance(2 * 60 * 1_000 + 5_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)).toMatchObject({ state: 'failed', error: 'The pane could not be read, so nothing was typed. Retry in a moment.' })
  })

  it('fails at once, saying why, when a command the user sent changed the prompt', async () => {
    const lines = new Map([['%1', '➜  repo git:(feature)'], ['%2', '➜  repo git:(feature)']])
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, lastInputAt: (paneId) => paneId === '%2' ? typedAt : undefined, terminalAttached: async () => false }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    typedAt = now
    lines.set('%2', '➜  repo git:(feature) git checkout main')
    await advance(3_000)
    typedAt = now
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'git' }))
    await advance(2_000)
    // The checkout changed the prompt: there is no bare prompt left to wait for.
    lines.set('%2', '➜  repo git:(main)')
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    await advance(3_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)).toMatchObject({ state: 'failed', error: 'A command run in the pane changed its prompt, so nothing was typed. Retry when it is back at a bare prompt.' })
  })

  it('fails safely when the user typed ahead while their command ran', async () => {
    const lines = new Map([['%1', '➜  repo git:(feature)'], ['%2', '➜  repo git:(feature)']])
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, lastInputAt: (paneId) => paneId === '%2' ? typedAt : undefined, terminalAttached: async () => false }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    typedAt = now
    lines.set('%2', '➜  repo git:(feature) git checkout main')
    await advance(3_000)
    typedAt = now
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'git' }))
    await advance(2_000)
    // Typed while the checkout ran: zsh draws it on the new prompt, where it must not count as the prompt.
    typedAt = now
    lines.set('%2', '➜  repo git:(main) git pull')
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    await advance(3_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('failed')
  })

  it('keeps waiting when the user types the next command after the first one ran', async () => {
    const lines = new Map([['%1', '➜  repo'], ['%2', '➜  repo']])
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, lastInputAt: (paneId) => paneId === '%2' ? typedAt : undefined, terminalAttached: async () => false }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    typedAt = now
    lines.set('%2', '➜  repo npm test')
    await advance(4_000)
    typedAt = now
    lines.set('%2', '➜  repo')
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'npm' }))
    await advance(2_000)
    // Back at the same prompt, and already typing the next command.
    typedAt = now
    lines.set('%2', '➜  repo git st')
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    await advance(5_000)
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    lines.set('%2', '➜  repo')
    await advance(1_000)
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
  })

  it('does not fail on a prompt still drawing after the command the user sent', async () => {
    const lines = new Map([['%1', '➜  repo git:(main)'], ['%2', '➜  repo git:(main)']])
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, lastInputAt: (paneId) => paneId === '%2' ? typedAt : undefined, terminalAttached: async () => false }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    typedAt = now
    lines.set('%2', '➜  repo git:(main) make')
    await advance(4_000)
    typedAt = now
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'make' }))
    await advance(2_000)
    // The shell is back but its git segment has not been drawn yet.
    lines.set('%2', '➜  repo')
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    await advance(1_000)
    lines.set('%2', '➜  repo git:(main)')
    await advance(1_000)
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
  })

  it('keeps waiting through commands the user sends while it waits', async () => {
    const lines = new Map([['%1', '➜  repo'], ['%2', '➜  repo']])
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, lastInputAt: (paneId) => paneId === '%2' ? typedAt : undefined, terminalAttached: async () => false }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    typedAt = now
    lines.set('%2', '➜  repo make')
    await advance(4_000)
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    const zsh = pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' })
    const running = pane({ id: '%2', targetId: OTHER_TARGET, command: 'make' })
    typedAt = now
    lines.set('%2', '➜  repo')
    panes.set(OTHER_TARGET, running)
    await advance(2_000)
    // Back at the shell for a moment, then the next command starts before the next look.
    panes.set(OTHER_TARGET, zsh)
    await advance(200)
    panes.set(OTHER_TARGET, running)
    await advance(5_000)
    expect(resume.get(OTHER_TARGET)).toBeDefined()
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    panes.set(OTHER_TARGET, zsh)
    await advance(2_000)
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
  })

  it('resumes after the command the user typed through Commando has run', async () => {
    const lines = new Map([['%1', '➜  repo '], ['%2', '➜  repo ']])
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, lastInputAt: (paneId) => paneId === '%2' ? typedAt : undefined, terminalAttached: async () => false }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    // The second pane waits out the stagger while the user types a command in it through Commando.
    typedAt = now
    lines.set('%2', '➜  repo git stat')
    await advance(5_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    // Sent: the command runs for a while, then the shell draws the same prompt again.
    typedAt = now
    lines.set('%2', '➜  repo ')
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'git' }))
    await advance(5_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resume.get(OTHER_TARGET)).toBeDefined()
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    await advance(1_000)
    // Text may sit after the cursor, where the read line cannot see it: the line is cleared first.
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
  })

  it('types into a pane whose prompt redrew after settling when no outside terminal is attached', async () => {
    // Restoring a whole server, the git segment can land after the prompt already looked steady.
    const lines = new Map([['%1', '➜  repo'], ['%2', '➜  repo']])
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, terminalAttached: async () => false }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    lines.set('%2', '➜  repo git:(main) ✗')
    await advance(2_500)
    // A terminal that typed and detached before this turn would have left its text: clear it first.
    expect(sent.map(({ paneId, clearLine }) => ({ paneId, clearLine }))).toEqual([{ paneId: '%1', clearLine: undefined }, { paneId: '%2', clearLine: true }])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('resuming')
  })

  it('still refuses a changed line when a terminal outside Commando is attached', async () => {
    const lines = new Map([['%1', '➜  repo '], ['%2', '➜  repo ']])
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)!, terminalAttached: async () => true }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(4_500)
    lines.set('%2', '➜  repo git checkout ma')
    await advance(2_500)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('queued')
    await advance(2 * 60 * 1_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%1'])
    expect(resumes.get(OTHER_TARGET)?.state).toBe('failed')
  })

  it('waits for a slow shell to draw its prompt instead of treating the prompt as input', async () => {
    let line = ''
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async () => line }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(7_000)
    expect(sent).toHaveLength(0)
    line = '➜  repo git:(main) '
    await advance(1_000)
    expect(sent).toHaveLength(1)
    expect(resumes.get(TARGET)).toMatchObject({ state: 'resuming' })
  })

  it('waits out a prompt that draws its git segment after the rest', async () => {
    // oh-my-zsh draws the git part of the prompt asynchronously, a moment after the prompt itself.
    let line = '➜  repo'
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async () => line }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(4_200)
    // A single read is not yet a prompt; typing now would follow a half-drawn line.
    expect(sent).toHaveLength(0)
    line = '➜  repo git:(main) ✗'
    await advance(3_000)
    expect(sent).toHaveLength(1)
    expect(resumes.get(TARGET)).toMatchObject({ state: 'resuming' })
  })

  it('resumes a pane whose shell never draws a steady prompt', async () => {
    let tick = 0
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async () => `${tick++} ` }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(30_000)
    expect(sent).toHaveLength(0)
    await advance(5_000)
    expect(sent).toHaveLength(1)
    expect(resumes.get(TARGET)).toMatchObject({ state: 'resuming' })
  })

  it('drops a pane that closes while its shell is starting without waiting out the settle limit', async () => {
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async () => '' }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    panes.delete(TARGET)
    await advance(1_000)
    expect(resumes.has(TARGET)).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('does not hold ready panes behind one whose shell is still starting', async () => {
    const lines = new Map([['%1', ''], ['%2', '➜  repo ']])
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async (target) => lines.get(target.id)! }))
    await recordOn(OLD_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
    panes.set(TARGET, pane({ command: 'zsh', active: true }))
    panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
    resume.reconcile([...panes.values()], NEW_SERVER)
    await advance(5_000)
    expect(sent.map((entry) => entry.paneId)).toEqual(['%2'])
  })

  it('does not type into a pane the user typed in during the shell-ready wait', async () => {
    let typedAt: number | undefined
    const resume = await recordOn(OLD_SERVER, service({ lastInputAt: () => typedAt }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(1_000)
    typedAt = now
    await advance(4_000)
    expect(sent).toEqual([])
    expect(resumes.get(TARGET)?.state).toBe('failed')
  })

  it('offers a retry when typing into the pane fails', async () => {
    const resume = await recordOn(OLD_SERVER, service({ sendCommand: async () => { throw new Error('pane not found') } }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    expect(resumes.get(TARGET)).toMatchObject({ state: 'failed', error: 'Could not type into the pane: pane not found' })
    expect(resume.retry(undefined, NEW_SERVER)).toBe(1)
  })

  it('keeps a failed resume and its Retry across a daemon restart', async () => {
    const first = await recordOn(OLD_SERVER, service({ pathExists: async () => false }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    first.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    expect(resumes.get(TARGET)).toMatchObject({ state: 'failed', error: 'The folder no longer exists: /repo' })
    await first.flush()

    // The daemon restarts on the same tmux server; the UI starts from nothing.
    resumes.clear()
    const second = service()
    await second.load()
    second.reconcile([panes.get(TARGET)!], NEW_SERVER)
    expect(resumes.get(TARGET)).toMatchObject({ state: 'failed', paneId: '%1', error: 'The folder no longer exists: /repo' })
    // Never retyped on its own, even on a later restart.
    second.reconcile([panes.get(TARGET)!], '400:4000')
    await advance(30_000)
    expect(sent).toHaveLength(0)

    expect(second.retry(undefined, NEW_SERVER)).toBe(1)
    await advance(3_000)
    expect(sent).toHaveLength(1)
    expect(resumes.get(TARGET)?.state).toBe('resuming')
  })

  it('does not offer a saved Retry for a pane that already runs something again', async () => {
    const first = await recordOn(OLD_SERVER, service({ pathExists: async () => false }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    first.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    await first.flush()

    // The user started the agent by hand before the daemon restarted.
    resumes.clear()
    panes.set(TARGET, pane())
    const second = service()
    await second.load()
    second.reconcile([panes.get(TARGET)!], NEW_SERVER)
    expect(resumes.has(TARGET)).toBe(false)
  })

  it('Resume all skips a pane that runs something again and keeps its live agent', async () => {
    const first = await recordOn(OLD_SERVER, service({ pathExists: async () => false }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    first.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    await first.flush()

    resumes.clear()
    panes.set(TARGET, pane())
    const second = service()
    await second.load()
    second.reconcile([panes.get(TARGET)!], NEW_SERVER)
    expect(second.retry(undefined, NEW_SERVER)).toBe(0)
    await advance(30_000)
    expect(sent).toHaveLength(0)
  })

  it('keeps a record captured from a live agent while an older resume was queued', async () => {
    const resume = await recordOn(OLD_SERVER)
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(1_000)
    // The user starts a different conversation by hand before the queued resume runs.
    panes.set(TARGET, pane())
    const other = '33333333-3333-4333-8333-333333333333'
    await resume.observeHookStatus(hookStatus({ paneId: '%1', agentSessionId: other }), panes.get(TARGET)!, NEW_SERVER)
    await advance(30_000)
    expect(sent).toHaveLength(0)
    expect(resume.get(TARGET)?.sessionId).toBe(other)
  })

  it('clears a failed resume once the agent runs in the pane again', async () => {
    const first = await recordOn(OLD_SERVER, service({ pathExists: async () => false }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    first.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    expect(resumes.get(TARGET)?.state).toBe('failed')

    // The user starts the agent by hand.
    panes.set(TARGET, pane())
    await first.observeHookStatus(hookStatus({ paneId: '%1', agentSessionId: '33333333-3333-4333-8333-333333333333' }), panes.get(TARGET)!, NEW_SERVER)
    expect(resumes.has(TARGET)).toBe(false)
    expect(first.retry()).toBe(0)
    await first.flush()

    resumes.clear()
    const second = service()
    await second.load()
    second.reconcile([panes.get(TARGET)!], NEW_SERVER)
    expect(resumes.has(TARGET)).toBe(false)
  })

  it('archives a failed resume and restores it with its Retry, never retyped', async () => {
    const resume = await recordOn(OLD_SERVER, service({ pathExists: async () => false }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    const agents = resume.archivedAgents([TARGET])
    expect(agents[TARGET]).toMatchObject({ provider: 'claude', sessionId: SESSION, failed: 'The folder no longer exists: /repo' })
    resume.forgetTargets([TARGET])
    expect(resumes.has(TARGET)).toBe(false)
    expect(resume.retry()).toBe(0)

    resume.restoreArchived(agents)
    resume.reconcile([panes.get(TARGET)!], '400:4000')
    expect(resumes.get(TARGET)).toMatchObject({ state: 'failed', error: 'The folder no longer exists: /repo' })
    await advance(30_000)
    expect(sent).toHaveLength(0)
    expect(resume.retry(TARGET, '400:4000')).toBe(1)
  })

  it('clears a failed resume whose pane has gone when retried', async () => {
    const resume = await recordOn(OLD_SERVER, service({ pathExists: async () => false }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(5_000)
    expect(resumes.get(TARGET)?.state).toBe('failed')
    panes.delete(TARGET)
    resume.retry(undefined, NEW_SERVER)
    expect(resumes.has(TARGET)).toBe(false)
    expect(resume.retry()).toBe(0)
  })

  it('backs off when reading the process table fails', async () => {
    const readTable = vi.fn(async () => { throw new Error('ps timed out') })
    const resume = service({ readProcessTable: readTable, onError: () => {} })
    resume.reconcile([pane()], OLD_SERVER, () => hookStatus())
    await advance(0)
    resume.reconcile([pane()], OLD_SERVER, () => hookStatus())
    await advance(0)
    expect(readTable).toHaveBeenCalledTimes(1)
  })

  it('hands records to an archive and queues them again after its restore', async () => {
    const resume = await recordOn(OLD_SERVER)
    const agents = resume.archivedAgents([TARGET, OTHER_TARGET])
    expect(Object.keys(agents)).toEqual([TARGET])
    resume.forgetTargets([TARGET])
    expect(resume.get(TARGET)).toBeUndefined()

    resume.restoreArchived(agents)
    panes.set(TARGET, pane({ id: '%5', command: 'zsh' }))
    // An archive restore happens on the same tmux server.
    resume.reconcile([panes.get(TARGET)!], OLD_SERVER)
    await advance(5_000)
    expect(sent).toEqual([{ paneId: '%5', command: agents[TARGET]!.command }])
  })

  describe('a conversation whose agent exited while tmux kept running', () => {
    async function exitOn(resume: AgentResumeService, server = OLD_SERVER): Promise<void> {
      panes.set(TARGET, pane({ command: 'zsh' }))
      resume.reconcile([panes.get(TARGET)!], server)
      await resume.flush()
    }

    it('resumes it from its folder after the shell moved elsewhere', async () => {
      const resume = await recordOn(OLD_SERVER)
      const command = resume.get(TARGET)!.command
      await exitOn(resume)
      panes.set(TARGET, pane({ command: 'zsh', path: '/tmp' }))
      expect(resume.retry(TARGET, OLD_SERVER)).toBe(1)
      await advance(3_000)
      expect(sent).toEqual([{ paneId: '%1', command: `cd /repo && ${command}`, clearLine: true }])
    })

    it('offers Resume instead of forgetting it, and types it only when asked', async () => {
      const resume = await recordOn(OLD_SERVER)
      const command = resume.get(TARGET)!.command
      await exitOn(resume)
      expect(resumes.get(TARGET)).toMatchObject({ state: 'ended', sessionId: SESSION, command, paneId: '%1' })
      await advance(60_000)
      expect(sent).toEqual([])

      // Resume all is for failures only: agents exited on purpose stay down.
      expect(resume.retry(undefined, OLD_SERVER)).toBe(0)
      expect(resume.retry(TARGET, OLD_SERVER)).toBe(1)
      await advance(3_000)
      // The pane has been a live shell since: whatever is half-typed there is cleared, not run.
      expect(sent).toEqual([{ paneId: '%1', command, clearLine: true }])
      expect(resumes.get(TARGET)?.state).toBe('resuming')
    })

    it('offers the conversation before one that was started and quit without a turn', async () => {
      const resume = await recordOn(OLD_SERVER)
      const command = resume.get(TARGET)!.command
      await exitOn(resume)
      // `claude` typed in the shell starts a new conversation that never runs a turn.
      panes.set(TARGET, pane())
      await resume.observeHookStatus(hookStatus({ agentSessionId: NEW_SESSION, status: 'unknown' }), panes.get(TARGET), OLD_SERVER)
      expect(resume.get(TARGET)).toMatchObject({ sessionId: NEW_SESSION, unused: true, previous: { sessionId: SESSION, command } })
      expect(resumes.has(TARGET)).toBe(false)
      await exitOn(resume)
      expect(resumes.get(TARGET)).toMatchObject({ state: 'ended', sessionId: SESSION, command })
    })

    it('offers the new conversation once it ran a turn', async () => {
      const resume = await recordOn(OLD_SERVER)
      panes.set(TARGET, pane())
      await resume.observeHookStatus(hookStatus({ agentSessionId: NEW_SESSION, status: 'unknown' }), panes.get(TARGET), OLD_SERVER)
      await resume.observeHookStatus(hookStatus({ agentSessionId: NEW_SESSION, status: 'done' }), panes.get(TARGET), OLD_SERVER)
      expect(resume.get(TARGET)?.unused).toBeUndefined()
      await exitOn(resume)
      expect(resumes.get(TARGET)).toMatchObject({ state: 'ended', sessionId: NEW_SESSION })
    })

    it('counts a conversation launched to resume it as used', async () => {
      const resume = await recordOn(OLD_SERVER, service({
        readProcessTable: vi.fn(async () => `  700   500 ${CLAUDE} --resume ${NEW_SESSION}\n`),
      }), pane())
      await resume.observeHookStatus(hookStatus({ agentSessionId: NEW_SESSION, status: 'unknown' }), panes.get(TARGET), OLD_SERVER)
      expect(resume.get(TARGET)).toMatchObject({ sessionId: NEW_SESSION })
      expect(resume.get(TARGET)?.unused).toBeUndefined()
    })

    it('offers nothing for a pane whose only conversation never ran a turn', async () => {
      const resume = service()
      panes.set(TARGET, pane())
      await resume.observeHookStatus(hookStatus({ status: 'unknown' }), panes.get(TARGET), OLD_SERVER)
      await exitOn(resume)
      expect(resumes.has(TARGET)).toBe(false)
    })

    it('keeps the Resume across a daemon restart, and drops it once an agent runs in the pane', async () => {
      const first = await recordOn(OLD_SERVER)
      await exitOn(first)
      resumes.clear()
      const second = service()
      await second.load()
      second.reconcile([panes.get(TARGET)!], OLD_SERVER)
      expect(resumes.get(TARGET)).toMatchObject({ state: 'ended', sessionId: SESSION })

      panes.set(TARGET, pane())
      await second.observeHookStatus(hookStatus({ agentSessionId: NEW_SESSION }), panes.get(TARGET), OLD_SERVER)
      expect(resumes.has(TARGET)).toBe(false)
      expect(second.retry(TARGET, OLD_SERVER)).toBe(0)
    })

    it('keeps a conversation brought back and quit again without a turn', async () => {
      const resume = await recordOn(OLD_SERVER)
      await exitOn(resume)
      // `claude -c` resumes the same conversation without naming it on the command line.
      panes.set(TARGET, pane())
      await resume.observeHookStatus(hookStatus({ status: 'unknown' }), panes.get(TARGET), OLD_SERVER)
      expect(resume.get(TARGET)?.unused).toBeUndefined()
      await exitOn(resume)
      expect(resumes.get(TARGET)).toMatchObject({ state: 'ended', sessionId: SESSION })
    })

    it('never retries a failed resume whose conversation now runs in another pane', async () => {
      const resume = await recordOn(OLD_SERVER, service({ pathExists: async () => false }))
      panes.set(TARGET, pane({ command: 'zsh' }))
      resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
      await advance(5_000)
      expect(resumes.get(TARGET)?.state).toBe('failed')
      await recordOn(NEW_SERVER, resume, pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 }))
      expect(resumes.has(TARGET)).toBe(false)
      expect(resume.retry(undefined, NEW_SERVER)).toBe(0)
    })

    it('resumes it when the other pane that ran the conversation is gone', async () => {
      const resume = await recordOn(OLD_SERVER)
      await exitOn(resume)
      const other = pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 })
      await recordOn(OLD_SERVER, resume, other)
      // Ended in this pane again later, while the other pane was killed without an archive.
      panes.set(TARGET, pane())
      await resume.observeHookStatus(hookStatus(), panes.get(TARGET), OLD_SERVER)
      panes.delete(OTHER_TARGET)
      await exitOn(resume)
      expect(resume.retry(TARGET, OLD_SERVER)).toBe(1)
    })

    it('never resumes it while the conversation runs in another pane', async () => {
      const resume = await recordOn(OLD_SERVER)
      await exitOn(resume)
      const other = pane({ id: '%2', targetId: OTHER_TARGET, processId: 501 })
      await recordOn(OLD_SERVER, resume, other)
      expect(resumes.has(TARGET)).toBe(false)
      expect(resume.retry(TARGET, OLD_SERVER)).toBe(0)
    })

    it('archives it and restores it with its Resume, never typed', async () => {
      const resume = await recordOn(OLD_SERVER)
      await exitOn(resume)
      const agents = resume.archivedAgents([TARGET])
      expect(agents[TARGET]).toMatchObject({ sessionId: SESSION, ended: true })
      resume.forgetTargets([TARGET])
      expect(resumes.has(TARGET)).toBe(false)

      resume.restoreArchived(agents)
      resume.reconcile([panes.get(TARGET)!], OLD_SERVER)
      expect(resumes.get(TARGET)?.state).toBe('ended')
      await advance(30_000)
      expect(sent).toEqual([])
    })
  })

  it('does not type into a shell that is asking a question', async () => {
    const question = '[autoenv] Authorize this file? (y/n/d) '
    const resume = await recordOn(OLD_SERVER, service({ readPromptLine: async () => question }))
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(10_000)
    expect(sent).toEqual([])
    expect(resumes.get(TARGET)).toMatchObject({ state: 'failed', error: expect.stringContaining('“[autoenv] Authorize this file? (y/n/d)” Answer it in the pane, then retry.') })
  })

  it('says what the agent printed when it exited straight away', async () => {
    let command = ''
    const resume = await recordOn(OLD_SERVER, service({
      readPaneTail: async () => `old output\n➜ repo ${command}\nNo conversation found with session ID: ${SESSION}\n➜ repo\n`,
    }))
    command = resume.get(TARGET)!.command
    panes.set(TARGET, pane({ command: 'zsh' }))
    resume.reconcile([panes.get(TARGET)!], NEW_SERVER)
    await advance(25_000)
    expect(resumes.get(TARGET)).toMatchObject({ state: 'failed', error: `The agent exited straight away: “No conversation found with session ID: ${SESSION}”` })
  })

  describe('resuming a conversation in a pane at its shell', () => {
    const conversation = { provider: 'claude' as const, sessionId: SESSION, path: '/repo', command: `claude --resume ${SESSION}` }

    it('types it from the conversation folder when the shell has moved', async () => {
      const resume = service()
      panes.set(TARGET, pane({ command: 'zsh', path: '/somewhere else' }))
      resume.resumeInPane(TARGET, conversation, OLD_SERVER)
      await advance(3_000)
      expect(sent).toEqual([{ paneId: '%1', command: `cd /repo && claude --resume ${SESSION}`, clearLine: true }])
    })

    it('refuses a conversation already queued in another pane', () => {
      const resume = service()
      panes.set(TARGET, pane({ command: 'zsh' }))
      panes.set(OTHER_TARGET, pane({ id: '%2', targetId: OTHER_TARGET, command: 'zsh' }))
      resume.resumeInPane(OTHER_TARGET, conversation, OLD_SERVER)
      expect(() => resume.resumeInPane(TARGET, conversation, OLD_SERVER)).toThrow('already open or being resumed in another pane')
    })

    it('types it like a restored pane and keeps the pane', async () => {
      const resume = service()
      panes.set(TARGET, pane({ command: 'zsh' }))
      resume.resumeInPane(TARGET, conversation, OLD_SERVER)
      expect(resumes.get(TARGET)).toMatchObject({ state: 'queued', sessionId: SESSION })
      await advance(3_000)
      expect(sent).toEqual([{ paneId: '%1', command: conversation.command, clearLine: true }])
    })

    it('refuses a pane that runs something, or is already resuming', () => {
      const resume = service()
      panes.set(TARGET, pane())
      expect(() => resume.resumeInPane(TARGET, conversation, OLD_SERVER)).toThrow('The pane is running something')
      panes.set(TARGET, pane({ command: 'zsh' }))
      resume.resumeInPane(TARGET, conversation, OLD_SERVER)
      expect(() => resume.resumeInPane(TARGET, conversation, OLD_SERVER)).toThrow('already resuming')
    })
  })
})

describe('isShellQuestion', () => {
  it.each([
    '[autoenv] Authorize this file? (y/n/d) ',
    '[oh-my-zsh] Would you like to update? [Y/n]',
    'Continue (y/n)',
    'Overwrite existing file [yes/no]:',
    'Are you sure?',
  ])('recognises %j', (line) => expect(isShellQuestion(line)).toBe(true))

  it.each([
    '➜  repo git:(main) ✗ ',
    'leo@mac ~/repo % ',
    '$ ',
    '~/repo (main) ❯ ',
  ])('leaves the prompt %j alone', (line) => expect(isShellQuestion(line)).toBe(false))
})

describe('agentExitOutput', () => {
  const command = `claude --resume ${SESSION}`

  it('keeps only what came after the typed command, without the next prompt', () => {
    expect(agentExitOutput(`secret scrollback\n$ ${command}\nError: one\nError: two\n$ `, command)).toBe('Error: one Error: two')
  })

  it('keeps a Retry\'s error that repeats the one above the typed command', () => {
    const error = `No conversation found with session ID: ${SESSION}`
    expect(agentExitOutput(`$ ${command}\n${error}\n$ ${command}\n${error}\n$ `, command)).toBe(error)
  })

  it('reads nothing when the command is not in view', () => {
    expect(agentExitOutput('secret scrollback\n$ ', command)).toBeUndefined()
  })

  it('caps a long output at its end', () => {
    const output = agentExitOutput(`$ ${command}\n${'x'.repeat(500)}\n$ `, command)!
    expect(output.startsWith('…')).toBe(true)
    expect(output.length).toBe(301)
  })
})
