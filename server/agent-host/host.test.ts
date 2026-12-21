import { describe, expect, it, vi } from 'vitest'
import type { ChatItem, DaemonToHostMessage } from '../../shared/agent-chat.js'
import { AgentHost, snapshotItems } from './host.js'
import { ChatAsides } from './asides.js'
import type { ChatProviderSession } from './provider.js'

describe('snapshotItems', () => {
  it('keeps the newest items that fit, in order', () => {
    const items = Array.from({ length: 10 }, (_, index): ChatItem => ({
      id: `i${index}`, turnId: 't', status: 'completed', createdAt: 1, updatedAt: 1, kind: 'notice', level: 'info', text: 'x'.repeat(100),
    }))
    const size = JSON.stringify(items[0]).length
    expect(snapshotItems(items, size * 3).map((item) => item.id)).toEqual(['i7', 'i8', 'i9'])
    expect(snapshotItems(items)).toHaveLength(10)
  })
})

describe('aside restart readiness', () => {
  it('scopes aside busy state to its main pane and notifies after lifecycle work', async () => {
    const activity = vi.fn()
    const host = new AgentHost('ws://unused', async () => 'token', 'pane', { info: vi.fn() }, { activity })
    const busy = vi.spyOn(ChatAsides.prototype, 'busy', 'get').mockReturnValue(true)
    const main = {
      paneId: '%4', on: vi.fn(), commands: [],
      snapshot: () => ({ session: { paneId: '%4' }, items: [] }),
    } as unknown as ChatProviderSession
    try {
      expect(host.asidesBusy('%4')).toBe(false)
      host.add(main, { paneId: '%4', cwd: '/work', env: {}, permissionMode: 'default' })
      expect(host.asidesBusy('%4')).toBe(true)
      expect(host.asidesBusy('%5')).toBe(false)
      busy.mockReturnValue(false)
      expect(host.asidesBusy('%4')).toBe(false)
      await vi.waitFor(() => expect(activity).toHaveBeenCalledWith('%4'))
      host.remove('%4')
      expect(host.asidesBusy('%4')).toBe(false)
    } finally { host.stop(); busy.mockRestore() }
  })
  it('notifies the parent when an aside session changes without opening a daemon connection', () => {
    const activity = vi.fn()
    const host = new AgentHost('ws://unused', async () => 'token', 'pane', { info: vi.fn() }, { activity })
    const on = vi.fn()
    const aside = {
      paneId: '%4~abcd1234', on, commands: [],
      snapshot: () => ({ session: { paneId: '%4~abcd1234' }, items: [] }),
    } as unknown as ChatProviderSession
    try {
      host.add(aside)
      const update = on.mock.calls.find(([event]) => event === 'session')![1]
      update({ paneId: aside.paneId, status: 'idle' })
      expect(activity).toHaveBeenCalledWith('%4')
    } finally { host.stop() }
  })
})

describe('DaemonLink', () => {
  it('backs off instead of hammering a daemon that refuses it', async () => {
    const { WebSocketServer } = await import('ws')
    const { DaemonLink } = await import('./host.js')
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const port = (server.address() as { port: number }).port
    let connections = 0
    server.on('connection', (socket) => {
      connections += 1
      socket.close(4003, 'host is not running in pane %1')
    })
    const closes: number[] = []
    const link = new DaemonLink(`ws://127.0.0.1:${port}`, async () => 'token', { open: () => {}, message: () => {}, close: (code) => closes.push(code) })
    link.start()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    link.stop()
    server.close()
    expect(closes).toEqual([4003])
    expect(connections).toBe(1)
  })
})

describe('AgentHost input relays', () => {
  it('clamps read-only aside configure and send permissions without a daemon connection', async () => {
    const host = new AgentHost('ws://unused', async () => 'token', 'pane', { info: vi.fn() })
    const session = {
      paneId: '%4~abcd1234', on: vi.fn(), commands: [], close: vi.fn(), send: vi.fn(), configure: vi.fn(),
      snapshot: () => ({ session: { paneId: '%4~abcd1234', aside: { mode: 'read-only' } }, items: [] }),
    }
    try {
      host.add(session as unknown as ChatProviderSession)
      const relay = host as unknown as { onMessage(message: DaemonToHostMessage): Promise<void> }
      await relay.onMessage({ type: 'configure', paneId: session.paneId, requestId: 'c', settings: { permissionMode: 'bypassPermissions', model: 'sonnet' } })
      await relay.onMessage({ type: 'send', paneId: session.paneId, requestId: 's', text: 'Try edits', permissionMode: 'bypassPermissions' })
      expect(session.configure).toHaveBeenCalledWith({ permissionMode: 'default', model: 'sonnet' })
      expect(session.send).toHaveBeenCalledWith('Try edits', undefined, { permissionMode: 'default' })
    } finally { host.stop() }
  })
  it('tells the daemon when the session refuses an answer, so the request stays answerable', async () => {
    const host = new AgentHost('ws://unused', async () => 'token', 'pane', { info: vi.fn() })
    const session = { paneId: '%4', on: vi.fn(), commands: [], close: vi.fn(), answer: vi.fn((key: string) => key === 'fits'), snapshot: () => ({ session: { paneId: '%4' }, items: [] }) }
    try {
      host.add(session as unknown as ChatProviderSession)
      const relay = host as unknown as { onMessage(message: DaemonToHostMessage): Promise<void>; link: { send: (message: unknown) => void } }
      const sent: unknown[] = []
      relay.link.send = (message) => { sent.push(message) }
      const answer = { kind: 'question' as const, answers: { 'Which?': 'typed' } }
      await relay.onMessage({ type: 'answer', paneId: '%4', chatRequestId: 'fits', answer, requestId: 'a1' })
      await relay.onMessage({ type: 'answer', paneId: '%4', chatRequestId: 'options-only', answer, requestId: 'a2' })
      expect(session.answer).toHaveBeenCalledTimes(2)
      expect(sent).toEqual([{ type: 'answer_refused', paneId: '%4', chatRequestId: 'options-only' }])
    } finally { host.stop() }
  })
  it("hands the daemon's plan reading to the session it names", async () => {
    const host = new AgentHost('ws://unused', async () => 'token', 'pane', { info: vi.fn() })
    const session = { paneId: '%4', on: vi.fn(), commands: [], close: vi.fn(), applyPlanUsage: vi.fn(), snapshot: () => ({ session: { paneId: '%4' }, items: [] }) }
    try {
      host.add(session as unknown as ChatProviderSession)
      const relay = host as unknown as { onMessage(message: DaemonToHostMessage): Promise<void> }
      const usage = { limits: [{ kind: 'session', title: 'Current session', percent: 5, severity: 'normal' as const }], updatedAt: 1 }
      await relay.onMessage({ type: 'plan_usage', paneId: '%4', usage })
      await relay.onMessage({ type: 'plan_usage', paneId: '%9', usage })
      expect(session.applyPlanUsage).toHaveBeenCalledTimes(1)
      expect(session.applyPlanUsage).toHaveBeenCalledWith(usage)
    } finally { host.stop() }
  })
  it('sends the command list after the snapshot and answers file searches', async () => {
    const { WebSocketServer } = await import('ws')
    const { AgentHost } = await import('./host.js')
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const port = (server.address() as { port: number }).port
    const received: { type: string; [key: string]: unknown }[] = []
    const sends: unknown[][] = []
    const calls: unknown[][] = []
    server.on('connection', (socket) => {
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as { type: string }
        received.push(message)
        if (message.type === 'session_snapshot') {
          socket.send(JSON.stringify({ type: 'file_search', paneId: '%4', query: 'comp', requestId: 'q1' }))
          socket.send(JSON.stringify({ type: 'send', paneId: '%4', text: 'hi', images: [{ id: `${'a'.repeat(64)}.png` }], requestId: 's1' }))
          socket.send(JSON.stringify({ type: 'send', paneId: '%4', text: 'later', delivery: 'queue', requestId: 's2' }))
          socket.send(JSON.stringify({ type: 'queue', paneId: '%4', action: 'steer', id: 'queued-1', requestId: 'q2' }))
          socket.send(JSON.stringify({ type: 'task', paneId: '%4', action: 'background', agentId: 'a1b2', toolUseId: 'toolu_1', requestId: 't1' }))
          socket.send(JSON.stringify({ type: 'interrupt', paneId: '%4', dropQueued: ['queued-2'], requestId: 'i1' }))
          socket.send(JSON.stringify({ type: 'subagent_transcript', paneId: '%4', agentId: 'a1b2', requestId: 'r1' }))
          socket.send(JSON.stringify({ type: 'mcp', paneId: '%4', request: { action: 'status' }, requestId: 'm1' }))
        }
      })
    })
    const fakeSession = {
      paneId: '%4',
      commands: [{ name: 'compact', description: 'Free context', kind: 'command' }],
      on: () => {},
      snapshot: () => ({ session: { paneId: '%4', provider: 'claude', cwd: '/w', status: 'idle', hostPid: 1, hostVersion: 3 }, items: [] }),
      searchFiles: async (query: string) => ({ entries: [{ path: `src/${query}.ts`, kind: 'file' }], truncated: false }),
      send: (...args: unknown[]) => { sends.push(args) },
      updateQueue: (...args: unknown[]) => { calls.push(['queue', ...args]) },
      controlTask: async (...args: unknown[]) => { calls.push(['task', ...args]) },
      interrupt: async (...args: unknown[]) => { calls.push(['interrupt', ...args]) },
      subagentTranscript: async (agentId: string) => ({ items: [], error: `no transcript for ${agentId}` }),
    }
    const host = new AgentHost(`ws://127.0.0.1:${port}`, async () => 'token', 'pane', { info: () => {} })
    host.add(fakeSession as never)
    host.start()
    await new Promise((resolve) => setTimeout(resolve, 300))
    host.stop()
    server.close()
    // A provider without MCP management answers at once, so the palette doesn't wait out a timeout.
    const mcp = received.findIndex((message) => message.type === 'mcp_result')
    expect(received.splice(mcp, 1)[0]).toMatchObject({ type: 'mcp_result', paneId: '%4', requestId: 'm1', servers: [], error: expect.stringMatching(/can't be managed/) })
    expect(received.map((message) => message.type)).toEqual(['hello', 'session_snapshot', 'commands', 'file_search_result', 'subagent_transcript_result'])
    expect(received[3]).toEqual({ type: 'file_search_result', paneId: '%4', requestId: 'q1', entries: [{ path: 'src/comp.ts', kind: 'file' }], truncated: false })
    expect(received[4]).toEqual({ type: 'subagent_transcript_result', paneId: '%4', requestId: 'r1', items: [], error: 'no transcript for a1b2' })
    expect(sends).toEqual([['hi', [{ id: `${'a'.repeat(64)}.png` }], {}], ['later', undefined, { delivery: 'queue' }]])
    expect(calls).toEqual([
      ['queue', { action: 'steer', id: 'queued-1' }],
      ['task', 'background', 'a1b2', 'toolu_1'],
      ['interrupt', ['queued-2']],
    ])
  })
})

describe('Cursor host arguments', () => {
  it('defaults to full access and keeps bypass available with explicit sandboxed mode', async () => {
    const { parseHostArgs, chatResumeCommand, restartEnv } = await import('./main.js')
    expect(parseHostArgs(['cursor'], {})).toEqual({ provider: 'cursor', permissionMode: 'bypassPermissions', bypassAllowed: true })
    const args = parseHostArgs(['cursor', '--permission-mode', 'default', '--model', 'auto', '--resume', 'agent-123'], { CLAUDE_CONFIG_DIR: '/profile' })
    expect(args).toEqual({ provider: 'cursor', permissionMode: 'default', bypassAllowed: true, model: 'auto', resume: 'agent-123' })
    if (typeof args === 'string') throw new Error(args)
    expect(chatResumeCommand('/c/commando-agent', args)).toBe('/c/commando-agent cursor --model auto --permission-mode default --allow-dangerously-skip-permissions')
    expect(restartEnv('cursor', { CURSOR_API_KEY: 'never-forward', CODEX_HOME: '/codex', COMMANDO_PORT: '4410' })).toEqual(['-e', 'COMMANDO_PORT=4410'])
  })
})
