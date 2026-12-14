import { EventEmitter } from 'node:events'
import type { WebSocket } from 'ws'
import { describe, expect, it } from 'vitest'
import { AGENT_HOST_PROTOCOL_VERSION, CHAT_PLAN_USAGE_HOST_VERSION, type ChatItem, type ChatPlanUsage, type ChatSessionInfo } from '../shared/agent-chat.js'
import type { ServerMessage } from '../shared/protocol.js'
import { AgentHostHub, BLOCK_ASK_OPEN_DELAY_MS, hostRunsInPane } from './agent-host-hub.js'

class FakeSocket extends EventEmitter {
  readonly OPEN = 1
  readyState = 1
  sent: unknown[] = []
  closeCode: number | undefined
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close(code?: number) {
    if (this.readyState !== 1) return
    this.closeCode = code
    this.readyState = 3
    this.emit('close')
  }
  host(message: unknown) { this.emit('message', Buffer.from(JSON.stringify(message)), false) }
}

/** Host messages are applied through a promise queue. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const session = (paneId: string, overrides: Partial<ChatSessionInfo> = {}): ChatSessionInfo => ({
  paneId, provider: 'claude', cwd: '/work', status: 'idle', hostPid: 10, hostVersion: 1, ...overrides,
})

const item = (id: string, text: string, overrides: Partial<ChatItem> = {}): ChatItem => ({
  id, turnId: 't1', status: 'completed', createdAt: 1, updatedAt: 1, kind: 'assistant_message', text, ...overrides,
} as ChatItem)

function setup(options: { panes?: Set<string>; verifyHost?: (paneId: string, hostPid: number) => Promise<boolean>; now?: () => number; currentHostBuild?: () => Promise<string | undefined>; handoffs?: ConstructorParameters<typeof AgentHostHub>[0]['handoffs']; replyImages?: ConstructorParameters<typeof AgentHostHub>[0]['replyImages']; planUsage?: ConstructorParameters<typeof AgentHostHub>[0]['planUsage'] } = {}) {
  const panes = options.panes ?? new Set(['%1', '%2'])
  const broadcasts: ServerMessage[] = []
  const hub = new AgentHostHub({
    paneExists: (paneId) => panes.has(paneId),
    targetIdFor: (paneId) => `target-${paneId.slice(1)}`,
    broadcast: (message) => broadcasts.push(message),
    ...(options.verifyHost ? { verifyHost: options.verifyHost } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.currentHostBuild ? { currentHostBuild: options.currentHostBuild } : {}),
    ...(options.handoffs ? { handoffs: options.handoffs } : {}),
    ...(options.replyImages ? { replyImages: options.replyImages } : {}),
    ...(options.planUsage ? { planUsage: options.planUsage } : {}),
  })
  const connect = () => {
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'hello', hostId: 'h', version: 1, mode: 'pane', pid: 10 })
    return socket
  }
  return { hub, broadcasts, connect, panes }
}

describe('AgentHostHub', () => {
  it('keeps a pane chat from snapshot plus streamed items and relays them to clients', async () => {
    const { hub, broadcasts, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', 'Hel')] })
    socket.host({ type: 'items', paneId: '%1', items: [item('a', 'Hello'), item('b', 'more')] })
    await settle()
    expect(socket.sent).toEqual([{ type: 'welcome', version: AGENT_HOST_PROTOCOL_VERSION }])
    expect(hub.states()).toEqual([expect.objectContaining({ paneId: '%1', targetId: 'target-1', hostConnected: true })])
    expect(hub.items('%1').map((entry) => entry.kind === 'assistant_message' && entry.text)).toEqual(['Hello', 'more'])
    expect(broadcasts.map((message) => message.type)).toEqual(['chat_state', 'chat_items'])
    expect(hub.owns('%1')).toBe(true)
  })

  it('attaches the local images replies show, in snapshots and streamed items, against the chat folder', async () => {
    const calls: string[] = []
    const replyImages = async (items: readonly ChatItem[], cwd: string) => items.map((entry) => {
      calls.push(`${entry.id}@${cwd}`)
      return entry.kind === 'assistant_message' ? { ...entry, images: [{ src: 'a.png', id: `${'a'.repeat(64)}.png` }] } : entry
    })
    const { hub, broadcasts, connect } = setup({ replyImages })
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', '![a](a.png)'), item('p', 'plain')] })
    socket.host({ type: 'items', paneId: '%1', items: [item('b', '![a](a.png) again')] })
    socket.host({ type: 'items', paneId: '%1', items: [item('c', 'no image')] })
    await settle()
    // Only batches with a Markdown image go through the store.
    expect(calls).toEqual(['a@/work', 'p@/work', 'b@/work'])
    expect(hub.items('%1').filter((entry) => entry.kind === 'assistant_message' && entry.images).map((entry) => entry.id)).toEqual(['a', 'p', 'b'])
    expect(broadcasts.at(-2)).toMatchObject({ type: 'chat_items', items: [{ id: 'b', images: [{ src: 'a.png' }] }] })
  })

  it('renders pr-diagram fences in snapshots and streamed items, and keeps the reply when rendering fails', async () => {
    const calls: string[] = []
    const logs: string[] = []
    let fail = false
    const hub = new AgentHostHub({
      paneExists: () => true, targetIdFor: () => undefined, broadcast: () => undefined, log: (message) => logs.push(message),
      replyDiagrams: async (items) => {
        if (fail) throw new Error('renderer exploded')
        return items.map((entry) => {
          calls.push(entry.id)
          return entry.kind === 'assistant_message' ? { ...entry, diagrams: [{ hash: 'a'.repeat(64), id: `${'b'.repeat(64)}.svg` }] } : entry
        })
      },
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', '```pr-diagram\n{}\n```')] })
    socket.host({ type: 'items', paneId: '%1', items: [item('p', 'plain')] })
    await settle()
    fail = true
    socket.host({ type: 'items', paneId: '%1', items: [item('b', '```pr-diagram\n{}\n```')] })
    await settle()
    // Only batches that mention pr-diagram are rendered.
    expect(calls).toEqual(['a'])
    expect(hub.items('%1').map((entry) => entry.kind === 'assistant_message' && Boolean(entry.diagrams))).toEqual([true, false, false])
    expect(logs).toEqual([expect.stringContaining('renderer exploded')])
  })

  it("doesn't hold a snapshot for a render, and broadcasts the reply once its diagram is ready", async () => {
    const diagram = { hash: 'a'.repeat(64), id: `${'b'.repeat(64)}.svg` }
    let ready = false
    const finished: (() => void)[] = []
    const calls: string[] = []
    const replyDiagrams = async (items: readonly ChatItem[], cwd: string, wait?: { onRendered?: (ids: string[]) => void }) => items.map((entry) => {
      const onRendered = wait?.onRendered
      if (entry.kind !== 'assistant_message') return entry
      calls.push(`${entry.id}@${cwd}`)
      if (ready) return { ...entry, diagrams: [diagram] }
      if (onRendered && entry.text.includes('pr-diagram')) finished.push(() => onRendered([entry.id]))
      return entry
    })
    const broadcasts: ServerMessage[] = []
    const hub = new AgentHostHub({ paneExists: () => true, targetIdFor: () => undefined, broadcast: (message) => broadcasts.push(message), replyDiagrams })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', '```pr-diagram\n{}\n```'), item('p', 'plain')] })
    await settle()
    expect(broadcasts.map((message) => message.type)).toEqual(['chat_state'])
    expect(hub.items('%1').every((entry) => !(entry.kind === 'assistant_message' && entry.diagrams))).toBe(true)

    // Two renders finish together: the pane's reply is attached again once, and only it is sent.
    ready = true
    finished.forEach((done) => done())
    finished.forEach((done) => done())
    await settle()
    await settle()
    expect(calls).toEqual(['a@/work', 'p@/work', 'a@/work'])
    expect(broadcasts.at(-1)).toEqual({ type: 'chat_items', paneId: '%1', items: [{ ...item('a', '```pr-diagram\n{}\n```'), diagrams: [diagram] }] })
    expect(hub.items('%1')[0]).toMatchObject({ diagrams: [diagram] })
  })

  it('applies a finished render and a newer copy of the reply in the order they came', async () => {
    let onDone: ((ids: string[]) => void) | undefined
    let hold: Promise<void> | undefined
    let release!: () => void
    const replyDiagrams = async (items: readonly ChatItem[], _cwd: string, wait?: { onRendered?: (ids: string[]) => void }) => {
      onDone ??= wait?.onRendered
      const gate = hold
      hold = undefined
      if (gate) await gate
      return items.map((entry) => gate && entry.kind === 'assistant_message' ? { ...entry, diagrams: [{ hash: 'a'.repeat(64), id: `${'b'.repeat(64)}.svg` }] } : entry)
    }
    const broadcasts: ServerMessage[] = []
    const hub = new AgentHostHub({ paneExists: () => true, targetIdFor: () => undefined, broadcast: (message) => broadcasts.push(message), replyDiagrams })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', 'old ```pr-diagram\n{}\n```')] })
    await settle()
    // The render finishes and the refresh starts; a newer copy of the reply arrives and waits its turn.
    hold = new Promise<void>((resolve) => { release = resolve })
    onDone?.(['a'])
    await settle()
    socket.host({ type: 'items', paneId: '%1', items: [item('a', 'new ```pr-diagram\n{}\n```')] })
    await settle()
    const sent = broadcasts.length
    release()
    await settle()
    await settle()
    const updates = broadcasts.slice(sent).flatMap((message) => message.type === 'chat_items' ? message.items : [])
    expect(updates.map((entry) => entry.kind === 'assistant_message' && entry.text.split(' ')[0])).toEqual(['old', 'new'])
    expect(hub.items('%1')[0]).toEqual(item('a', 'new ```pr-diagram\n{}\n```'))
  })

  it('applies a render that finishes during a slow snapshot once the snapshot is stored', async () => {
    const diagram = { hash: 'a'.repeat(64), id: `${'b'.repeat(64)}.svg` }
    let rendered = false
    let releaseImages!: () => void
    const imagesHeld = new Promise<void>((resolve) => { releaseImages = resolve })
    const broadcasts: ServerMessage[] = []
    const hub = new AgentHostHub({
      paneExists: () => true, targetIdFor: () => undefined, broadcast: (message) => broadcasts.push(message),
      replyDiagrams: async (items, _cwd, wait) => items.map((entry) => {
        if (entry.kind !== 'assistant_message') return entry
        if (rendered) return { ...entry, diagrams: [diagram] }
        // The render finishes straight away, while the snapshot still waits on its images.
        queueMicrotask(() => { rendered = true; wait?.onRendered?.([entry.id]) })
        return entry
      }),
      replyImages: async (items) => { await imagesHeld; return [...items] },
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', '![x](x.png) ```pr-diagram\n{}\n```')] })
    await settle()
    expect(hub.items('%1')).toEqual([])
    releaseImages()
    await settle()
    await settle()
    expect(hub.items('%1')[0]).toMatchObject({ diagrams: [diagram] })
    expect(broadcasts.at(-1)).toMatchObject({ type: 'chat_items', items: [{ id: 'a', diagrams: [diagram] }] })
  })

  it('applies a render that finishes during a slow live update to the newest copy of the reply', async () => {
    const diagram = { hash: 'a'.repeat(64), id: `${'b'.repeat(64)}.svg` }
    let rendered = false
    let hold: Promise<void> | undefined
    let releaseImages!: () => void
    const broadcasts: ServerMessage[] = []
    const hub = new AgentHostHub({
      paneExists: () => true, targetIdFor: () => undefined, broadcast: (message) => broadcasts.push(message),
      replyDiagrams: async (items, _cwd, wait) => items.map((entry) => {
        if (entry.kind !== 'assistant_message') return entry
        if (rendered) return { ...entry, diagrams: [diagram] }
        if (entry.text.includes('done')) queueMicrotask(() => { rendered = true; wait?.onRendered?.([entry.id]) })
        return entry
      }),
      replyImages: async (items) => { if (hold) await hold; return [...items] },
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', 'streaming ![x](x.png)', { status: 'running' })] })
    await settle()
    hold = new Promise<void>((resolve) => { releaseImages = resolve })
    socket.host({ type: 'items', paneId: '%1', items: [item('a', 'done ![x](x.png) ```pr-diagram\n{}\n```')] })
    await settle()
    releaseImages()
    await settle()
    await settle()
    const [stored] = hub.items('%1')
    expect(stored).toMatchObject({ text: 'done ![x](x.png) ```pr-diagram\n{}\n```', status: 'completed', diagrams: [diagram] })
    // No update re-sent the streaming copy.
    expect(broadcasts.filter((message) => message.type === 'chat_items').flatMap((message) => message.type === 'chat_items' ? message.items : [])
      .every((entry) => entry.kind === 'assistant_message' && entry.text.startsWith('done'))).toBe(true)
  })

  it('lets a subagent transcript wait briefly for its diagrams', async () => {
    const waits: unknown[] = []
    const hub = new AgentHostHub({
      paneExists: () => true, targetIdFor: () => undefined, broadcast: () => undefined,
      replyDiagrams: async (items, _cwd, wait) => { waits.push(wait); return [...items] },
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: AGENT_HOST_PROTOCOL_VERSION }), items: [] })
    await settle()
    const read = hub.subagentTranscript('%1', 'a711')
    const request = socket.sent.at(-1) as { requestId: string }
    socket.host({ type: 'subagent_transcript_result', paneId: '%1', requestId: request.requestId, items: [item('s', '```pr-diagram\n{}\n```')] })
    await read
    expect(waits).toEqual([{ waitMs: 3000 }])
  })

  it('shows replies without their images when storing them fails', async () => {
    const logs: string[] = []
    const hub = new AgentHostHub({
      paneExists: () => true, targetIdFor: () => undefined, broadcast: () => undefined, log: (message) => logs.push(message),
      replyImages: async () => { throw new Error('disk full') },
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', '![a](a.png)')] })
    await settle()
    expect(hub.items('%1')).toEqual([item('a', '![a](a.png)')])
    expect(logs).toEqual([expect.stringContaining('disk full')])
  })

  it('replaces the timeline when the host starts the conversation over', async () => {
    const { hub, broadcasts, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', 'old'), item('b', 'older')] })
    socket.host({ type: 'items', paneId: '%1', items: [item('n', 'cleared')], replace: true })
    await settle()
    expect(hub.items('%1').map((entry) => entry.id)).toEqual(['n'])
    expect(broadcasts.at(-1)).toEqual({ type: 'chat_items', paneId: '%1', items: [item('n', 'cleared')], replace: true })
  })

  it('holds a session for a pane tmux has not reported yet, then shows it once the pane appears', async () => {
    let now = 0
    const panes = new Set<string>()
    const { hub, broadcasts, connect } = setup({ panes, now: () => now })
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%7'), items: [item('a', 'kept')] })
    socket.host({ type: 'items', paneId: '%7', items: [item('b', 'while hidden')] })
    await settle()
    expect(hub.states()).toEqual([])
    expect(broadcasts).toEqual([])
    // Hooks from the pane must already skip held prompts in this window.
    expect(hub.owns('%7')).toBe(true)
    await hub.reconcile()
    expect(hub.states()).toEqual([])
    panes.add('%7')
    await hub.reconcile()
    expect(hub.states()).toEqual([expect.objectContaining({ paneId: '%7', targetId: 'target-7' })])
    expect(hub.items('%7')).toHaveLength(2)
    expect(broadcasts.map((message) => message.type)).toEqual(['chat_state'])

    const late = connect()
    late.host({ type: 'session_snapshot', session: session('%8'), items: [] })
    await settle()
    now = 61_000
    await hub.reconcile()
    expect(late.readyState).toBe(3)
  })

  it('refuses a host that does not run inside the pane it claims', async () => {
    const { hub, connect } = setup({ verifyHost: async (paneId, hostPid) => paneId === '%1' && hostPid === 10 })
    const impostor = connect()
    impostor.host({ type: 'session_snapshot', session: session('%2', { hostPid: 99 }), items: [] })
    await settle()
    expect(impostor.readyState).toBe(3)
    expect(impostor.closeCode).toBe(4003)
    expect(hub.states()).toEqual([])
    const real = connect()
    real.host({ type: 'session_snapshot', session: session('%1'), items: [] })
    await settle()
    expect(hub.owns('%1')).toBe(true)
  })

  it('ignores malformed items, panes the socket does not own, and a replaced socket', async () => {
    const { hub, connect } = setup()
    const first = connect()
    const second = connect()
    first.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', 'x'), { id: 'bad' }] })
    second.host({ type: 'items', paneId: '%1', items: [item('z', 'hijack')] })
    await settle()
    expect(hub.states().map((chat) => chat.paneId)).toEqual(['%1'])
    expect(hub.items('%1').map((entry) => entry.id)).toEqual(['a'])

    // A new host for the pane takes over; late messages from the old one are dropped.
    const replacement = connect()
    replacement.host({ type: 'session_snapshot', session: session('%1', { hostPid: 11 }), items: [] })
    await settle()
    first.emit('message', Buffer.from(JSON.stringify({ type: 'items', paneId: '%1', items: [item('late', 'stale')] })), false)
    await settle()
    expect(hub.items('%1')).toEqual([])
  })

  it('marks the host disconnected but keeps the chat, takes a fresh snapshot on reconnect, and expires it otherwise', async () => {
    let now = 0
    const { hub, broadcasts, connect } = setup({ now: () => now })
    const first = connect()
    first.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', 'one')] })
    await settle()
    first.close()
    expect(hub.owns('%1')).toBe(false)
    expect(hub.states()[0]).toMatchObject({ hostConnected: false })
    expect(broadcasts.at(-1)).toMatchObject({ type: 'chat_session', paneId: '%1', hostConnected: false })

    const second = connect()
    second.host({ type: 'session_snapshot', session: session('%1', { status: 'running' }), items: [item('a', 'one'), item('b', 'two')] })
    await settle()
    expect(hub.owns('%1')).toBe(true)
    expect(hub.items('%1')).toHaveLength(2)

    second.close()
    now = 30_000
    await hub.reconcile()
    expect(hub.states()).toHaveLength(1)
    now = 61_000
    await hub.reconcile()
    expect(hub.states()).toEqual([])
    expect(broadcasts.at(-1)).toEqual({ type: 'chat_removed', paneId: '%1' })
  })

  it('routes sends, interrupts and answers to the owning host, and only answers open requests', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    socket.host({
      type: 'session_snapshot',
      session: session('%1'),
      items: [
        { id: 'request-r1', turnId: 't', status: 'running', createdAt: 1, updatedAt: 1, kind: 'request', requestId: 'r1', requestKind: 'approval', toolName: 'Bash', title: 'Allow Bash?' },
        { id: 'request-r2', turnId: 't', status: 'completed', createdAt: 1, updatedAt: 1, kind: 'request', requestId: 'r2', requestKind: 'approval', toolName: 'Bash', title: 'Allow Bash?', answer: { kind: 'approval', decision: 'deny' } },
      ],
    })
    await settle()
    socket.sent = []
    expect(hub.send('%1', 'hi', 'q1')).toBe(true)
    expect(hub.interrupt('%1', 'q2')).toBe(true)
    expect(hub.answer('%1', 'r1', { kind: 'approval', decision: 'allow' }, 'q3')).toBe(true)
    expect(hub.answer('%1', 'r2', { kind: 'approval', decision: 'allow' }, 'q4')).toBe(false)
    expect(hub.answer('%1', 'missing', { kind: 'approval', decision: 'allow' }, 'q5')).toBe(false)
    expect(hub.send('%2', 'nobody home', 'q6')).toBe(false)
    expect(socket.sent.map((message) => (message as { type: string }).type)).toEqual(['send', 'interrupt', 'answer'])
  })

  it('routes picker changes to the host and reports the settings a resume should carry', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 2, permissionMode: 'default', selectedModel: 'haiku' }), items: [] })
    await settle()
    socket.sent = []
    expect(hub.configure('%1', { model: 'sonnet', effort: 'high' }, 'q1')).toBe(true)
    expect(hub.configure('%2', { effort: 'low' }, 'q2')).toBe(false)
    expect(socket.sent).toEqual([{ type: 'configure', paneId: '%1', settings: { model: 'sonnet', effort: 'high' }, requestId: 'q1' }])
    socket.host({ type: 'session_update', session: session('%1', { hostVersion: 2, permissionMode: 'plan', prePlanPermissionMode: 'acceptEdits', selectedModel: 'sonnet', effort: 'high', fast: true, bypassAllowed: true }) })
    await settle()
    expect(hub.resumeSettings('%1')).toEqual({ model: 'sonnet', effort: 'high', fast: true, permissionMode: 'plan', prePlanPermissionMode: 'acceptEdits', bypassAllowed: true })
    expect(hub.resumeSettings('%2')).toBeUndefined()
  })

  it('carries the exact cloud environment from session metadata into resume settings', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 2, provider: 'cursor', permissionMode: 'bypassPermissions', cloud: { provider: 'cursor', repoUrl: 'https://github.com/acme/app', environment: 'App  Dev' } }), items: [] })
    await settle()
    expect(hub.resumeSettings('%1')).toMatchObject({ cursorEnvironment: 'App  Dev', permissionMode: 'bypassPermissions' })
  })

  it('trusts no settings from a host older than the pickers, and logs messages it drops', async () => {
    const logs: string[] = []
    const hub = new AgentHostHub({ paneExists: () => true, targetIdFor: () => undefined, broadcast: () => {}, log: (line) => logs.push(line) })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    // A host from before this protocol: it was launched with --model, which its settings omit.
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 1, permissionMode: 'default', model: 'claude-opus-5-5' }), items: [] })
    socket.host({ type: 'session_update', session: { paneId: '%1' } })
    await settle()
    expect(hub.resumeSettings('%1')).toBeUndefined()
    expect(logs).toEqual(['[agent-host] dropped an invalid session_update message from a host'])
  })

  it('drops chats whose pane disappeared and closes their host link', async () => {
    const { hub, broadcasts, connect, panes } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%2'), items: [] })
    await settle()
    panes.delete('%2')
    await hub.reconcile()
    expect(hub.states()).toEqual([])
    expect(socket.readyState).toBe(3)
    expect(broadcasts.at(-1)).toEqual({ type: 'chat_removed', paneId: '%2' })
  })

  it('removes the chat when its host closes the session', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [] })
    socket.host({ type: 'session_closed', paneId: '%1' })
    await settle()
    expect(hub.states()).toEqual([])
  })
})

describe('host updates', () => {
  it('flags a host whose build differs from the checkout, and routes a restart to it', async () => {
    let current = 'build-a'
    const { hub, broadcasts, connect } = setup({ currentHostBuild: async () => current })
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostBuild: 'build-a' }), items: [] })
    await settle()
    expect(hub.states()[0]?.updateAvailable).toBeUndefined()
    current = 'build-b'
    await hub.reconcile()
    expect(hub.states()[0]?.updateAvailable).toBe(true)
    expect(broadcasts.at(-1)).toMatchObject({ type: 'chat_state', chat: { updateAvailable: true } })
    socket.sent = []
    expect(hub.restart('%1', 'r1')).toBe(true)
    expect(socket.sent).toEqual([{ type: 'restart', paneId: '%1', requestId: 'r1' }])
  })
})

describe('host registration races', () => {
  it('does not register a host whose socket closed while its snapshot was being checked', async () => {
    let release!: (build: string) => void
    const { hub, connect } = setup({ currentHostBuild: () => new Promise((resolve) => { release = resolve }) })
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostBuild: 'a' }), items: [] })
    await settle()
    socket.close()
    release('a')
    await settle()
    expect(hub.owns('%1')).toBe(false)
    expect(hub.states()).toEqual([])
  })
})

describe('hostRunsInPane', () => {
  const rows = [{ pid: 100, ppid: 1 }, { pid: 200, ppid: 100 }, { pid: 300, ppid: 200 }, { pid: 400, ppid: 1 }]
  it('accepts the pane process or its descendants and nothing else', () => {
    expect(hostRunsInPane(rows, 300, 100)).toBe(true)
    expect(hostRunsInPane(rows, 100, 100)).toBe(true)
    expect(hostRunsInPane(rows, 400, 100)).toBe(false)
    expect(hostRunsInPane(rows, 999, 100)).toBe(false)
  })
})

describe('AgentHostHub richer input', () => {
  const imageId = `${'a'.repeat(64)}.png`

  it('keeps the command list on the chat and relays changes', async () => {
    const { hub, broadcasts, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 3 }), items: [] })
    socket.host({ type: 'commands', paneId: '%1', commands: [{ name: 'compact', description: 'Free context', kind: 'command' }] })
    await settle()
    expect(hub.states()[0]?.commands).toEqual([{ name: 'compact', description: 'Free context', kind: 'command' }])
    expect(broadcasts.at(-1)).toEqual({ type: 'chat_commands', paneId: '%1', commands: [{ name: 'compact', description: 'Free context', kind: 'command' }] })
    // A reconnecting host keeps the menu until it resends the list.
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 3 }), items: [] })
    await settle()
    expect(hub.states()[0]?.commands).toHaveLength(1)
  })

  it('asks the host for files and resolves with its answer only', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    const other = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 3 }), items: [] })
    await settle()
    const pending = hub.searchFiles('%1', 'comp')
    const request = socket.sent.at(-1) as { type: string; requestId: string; query: string }
    expect(request).toMatchObject({ type: 'file_search', paneId: '%1', query: 'comp' })
    // Another host can't answer this pane's search.
    other.host({ type: 'file_search_result', paneId: '%1', requestId: request.requestId, entries: [{ path: 'evil', kind: 'file' }], truncated: false })
    socket.host({ type: 'file_search_result', paneId: '%1', requestId: request.requestId, entries: [{ path: 'src/Composer.tsx', kind: 'file' }], truncated: true })
    expect(await pending).toEqual({ entries: [{ path: 'src/Composer.tsx', kind: 'file' }], truncated: true })
  })

  it('answers a search with an error when the host is old, gone or disconnects', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 2 }), items: [] })
    await settle()
    expect((await hub.searchFiles('%1', 'x')).error).toMatch(/Restart this chat/)
    expect((await hub.searchFiles('%2', 'x')).error).toMatch(/No agent host/)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 3 }), items: [] })
    await settle()
    const pending = hub.searchFiles('%1', 'x')
    socket.close()
    expect((await pending).error).toMatch(/disconnected/)
  })

  it("sends each login's plan reading to its Claude chats on hosts that take it, and keeps a newer held one", async () => {
    const shared: ChatPlanUsage = { limits: [{ kind: 'session', title: 'Current session', percent: 20, severity: 'normal' }], updatedAt: 5 }
    const joined: [string | undefined, ChatPlanUsage | undefined][] = []
    const { hub, connect } = setup({ panes: new Set(['%1', '%2', '%3', '%4']), planUsage: { joined: (configDir, held) => { joined.push([configDir, held]); return held ?? shared } } })
    const personal = connect()
    personal.host({ type: 'session_snapshot', session: session('%1', { hostVersion: CHAT_PLAN_USAGE_HOST_VERSION, configDir: '/p' }), items: [] })
    const held: ChatPlanUsage = { ...shared, updatedAt: 9 }
    const restarted = connect()
    restarted.host({ type: 'session_snapshot', session: session('%2', { hostVersion: CHAT_PLAN_USAGE_HOST_VERSION, configDir: '/p', planUsage: held }), items: [] })
    const old = connect()
    old.host({ type: 'session_snapshot', session: session('%3', { hostVersion: CHAT_PLAN_USAGE_HOST_VERSION - 1, configDir: '/p' }), items: [] })
    const codex = connect()
    codex.host({ type: 'session_snapshot', session: session('%4', { provider: 'codex', hostVersion: CHAT_PLAN_USAGE_HOST_VERSION }), items: [] })
    await settle()
    expect(joined).toEqual([['/p', undefined], ['/p', held]])
    expect(personal.sent.at(-1)).toEqual({ type: 'plan_usage', paneId: '%1', usage: shared })
    // Its own reading is the newest: nothing to send back.
    expect(restarted.sent.some((message) => (message as { type: string }).type === 'plan_usage')).toBe(false)
    expect([...hub.claudeLogins()]).toEqual(['/p'])
    hub.deliverPlanUsage('/p', held)
    hub.deliverPlanUsage('/w', shared)
    expect(personal.sent.at(-1)).toEqual({ type: 'plan_usage', paneId: '%1', usage: held })
    expect(restarted.sent.at(-1)).toEqual({ type: 'plan_usage', paneId: '%2', usage: held })
    for (const socket of [old, codex]) expect(socket.sent.some((message) => (message as { type: string }).type === 'plan_usage')).toBe(false)
    personal.close()
    restarted.close()
    expect(hub.claudeLogins().size).toBe(0)
  })

  it('shares the newest Codex reading between the chats on one CODEX_HOME', async () => {
    const reading = (updatedAt: number, percent = 20): ChatPlanUsage => ({ limits: [{ kind: 'session', title: 'Current session', percent, severity: 'normal' }], updatedAt })
    const { connect } = setup({ panes: new Set(['%1', '%2', '%3', '%4']) })
    const plan = (socket: FakeSocket) => socket.sent.filter((message) => (message as { type: string }).type === 'plan_usage')
    const first = connect()
    first.host({ type: 'session_snapshot', session: session('%1', { provider: 'codex', codexHome: '/h/.codex', planUsage: reading(5) }), items: [] })
    const work = connect()
    work.host({ type: 'session_snapshot', session: session('%3', { provider: 'codex', codexHome: '/h/.codex-work', planUsage: reading(2) }), items: [] })
    const unnamed = connect()
    unnamed.host({ type: 'session_snapshot', session: session('%4', { provider: 'codex' }), items: [] })
    await settle()
    // A chat joining without a reading gets its home's newest.
    const second = connect()
    second.host({ type: 'session_snapshot', session: session('%2', { provider: 'codex', codexHome: '/h/.codex' }), items: [] })
    await settle()
    expect(plan(second)).toEqual([{ type: 'plan_usage', paneId: '%2', usage: reading(5) }])
    // A newer reading one chat makes goes to the others on its home, not back to it.
    second.host({ type: 'session_update', session: session('%2', { provider: 'codex', codexHome: '/h/.codex', planUsage: reading(9, 60) }) })
    await settle()
    expect(plan(first)).toEqual([{ type: 'plan_usage', paneId: '%1', usage: reading(9, 60) }])
    expect(plan(second)).toHaveLength(1)
    // An older one is not passed on; other homes and chats without one hear nothing.
    first.host({ type: 'session_update', session: session('%1', { provider: 'codex', codexHome: '/h/.codex', planUsage: reading(7) }) })
    await settle()
    expect(plan(second)).toHaveLength(1)
    for (const socket of [work, unnamed]) expect(plan(socket)).toEqual([])
  })

  it('forwards image refs only to hosts that take them', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 2 }), items: [] })
    await settle()
    expect(hub.takesInput('%1')).toBe(false)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 3 }), items: [] })
    await settle()
    expect(hub.takesInput('%1')).toBe(true)
    expect(hub.send('%1', 'look', 'r1', [{ id: imageId, name: 'a.png' }])).toBe(true)
    expect(socket.sent.at(-1)).toEqual({ type: 'send', paneId: '%1', text: 'look', images: [{ id: imageId, name: 'a.png' }], requestId: 'r1' })
    hub.send('%1', 'plain', 'r2')
    expect(socket.sent.at(-1)).toEqual({ type: 'send', paneId: '%1', text: 'plain', requestId: 'r2' })
  })

  it('routes queue changes, subagent controls, steers and dropped queue ids only to hosts that take them', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 3 }), items: [] })
    await settle()
    expect(hub.takesTurnFlow('%1')).toBe(false)
    expect(hub.updateQueue('%1', { action: 'remove', id: 'q1' }, 'r0')).toBe(false)
    expect(hub.controlTask('%1', 'stop', 'a711', 'toolu_1', 'r0')).toBe(false)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 7 }), items: [] })
    await settle()
    expect(hub.takesSteerAll('%1')).toBe(false)
    expect(hub.updateQueue('%1', { action: 'steer_all' }, 'r0')).toBe(false)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: AGENT_HOST_PROTOCOL_VERSION }), items: [] })
    await settle()
    expect(hub.updateQueue('%1', { action: 'edit', id: 'q1', text: 'new' }, 'r1')).toBe(true)
    expect(socket.sent.at(-1)).toEqual({ type: 'queue', paneId: '%1', requestId: 'r1', action: 'edit', id: 'q1', text: 'new' })
    expect(hub.updateQueue('%1', { action: 'steer_all' }, 'r1b')).toBe(true)
    expect(socket.sent.at(-1)).toEqual({ type: 'queue', paneId: '%1', requestId: 'r1b', action: 'steer_all' })
    expect(hub.controlTask('%1', 'background', 'a711', 'toolu_1', 'r2')).toBe(true)
    expect(socket.sent.at(-1)).toEqual({ type: 'task', paneId: '%1', action: 'background', agentId: 'a711', toolUseId: 'toolu_1', requestId: 'r2' })
    hub.send('%1', 'now', 'r3', [], { delivery: 'steer' })
    expect(socket.sent.at(-1)).toEqual({ type: 'send', paneId: '%1', text: 'now', delivery: 'steer', requestId: 'r3' })
    hub.interrupt('%1', 'r4', ['q1'])
    expect(socket.sent.at(-1)).toEqual({ type: 'interrupt', paneId: '%1', requestId: 'r4', dropQueued: ['q1'] })
  })

  it('asks the host for a subagent transcript and answers only with its own reply', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    const other = connect()
    expect((await hub.subagentTranscript('%1', 'a711')).error).toMatch(/No agent host/)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 3 }), items: [] })
    await settle()
    expect((await hub.subagentTranscript('%1', 'a711')).error).toMatch(/Restart this chat/)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: AGENT_HOST_PROTOCOL_VERSION }), items: [] })
    await settle()
    const pending = hub.subagentTranscript('%1', 'a711')
    const request = socket.sent.at(-1) as { type: string; requestId: string }
    expect(request).toMatchObject({ type: 'subagent_transcript', paneId: '%1', agentId: 'a711' })
    other.host({ type: 'subagent_transcript_result', paneId: '%1', requestId: request.requestId, items: [item('evil', 'x')] })
    socket.host({ type: 'subagent_transcript_result', paneId: '%1', requestId: request.requestId, items: [item('m1', 'It is Sunday.')] })
    expect((await pending).items.map((entry) => entry.id)).toEqual(['m1'])
    const dropped = hub.subagentTranscript('%1', 'a711')
    socket.close()
    expect((await dropped).error).toMatch(/disconnected/)
  })

  it('relays MCP requests to hosts that manage them and answers only with their own reply', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    const other = connect()
    expect((await hub.mcp('%1', { action: 'status' })).error).toMatch(/No agent host/)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 5 }), items: [] })
    await settle()
    expect((await hub.mcp('%1', { action: 'status' })).error).toMatch(/Restart this chat/)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: AGENT_HOST_PROTOCOL_VERSION }), items: [] })
    await settle()
    const pending = hub.mcp('%1', { action: 'disable', server: 'github' })
    const request = socket.sent.at(-1) as { type: string; requestId: string }
    expect(request).toMatchObject({ type: 'mcp', paneId: '%1', request: { action: 'disable', server: 'github' } })
    other.host({ type: 'mcp_result', paneId: '%1', requestId: request.requestId, servers: [] })
    socket.host({ type: 'mcp_result', paneId: '%1', requestId: request.requestId, servers: [{ name: 'github', status: 'disabled', tools: [] }], authUrl: 'javascript:alert(1)' })
    expect(await pending).toEqual({ servers: [{ name: 'github', status: 'disabled', tools: [] }] })
    const dropped = hub.mcp('%1', { action: 'status' })
    socket.close()
    expect((await dropped).error).toMatch(/disconnected/)
  })
})

describe('AgentHostHub switch to Claude Code', () => {
  const image = { id: `${'a'.repeat(64)}.png`, name: 'shot.png' }

  function switchable(save: (entry: unknown) => Promise<void> = async () => undefined) {
    const saved: unknown[] = []
    const taken: string[] = []
    const discarded: string[] = []
    let carried: { id: string; text: string; images: typeof image[] } | undefined
    const handoffs = {
      save: async (entry: unknown) => { saved.push(entry); await save(entry) },
      returned: () => carried,
      take: (_sessionId: string, carryId: string, images?: number) => {
        taken.push(carryId)
        return images === 0 ? { id: 'carry-2', text: '', images: [image] } : undefined
      },
      discard: (sessionId: string) => { discarded.push(sessionId); return true },
    }
    const run = setup({ handoffs })
    return { ...run, saved, taken, discarded, setCarried: (value: typeof carried) => { carried = value } }
  }

  it("relays a switch, keeps the client's draft, and saves it with the host's queue before the host goes", async () => {
    const { hub, connect, saved } = switchable()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 5, sessionId: 'abcd1234-0000' }), items: [] })
    await settle()
    expect(hub.switchToClaudeCode('%1', 'after_turn', { text: 'draft', images: [image] }, 'r1')).toBeNull()
    expect(socket.sent.at(-1)).toEqual({ type: 'switch', paneId: '%1', action: 'after_turn', requestId: 'r1' })
    socket.host({ type: 'handoff', paneId: '%1', sessionId: 'abcd1234-0000', cwd: '/work', queue: [{ id: 'q1', text: 'queued' }], returnFlags: ['--permission-mode', 'default'] })
    await settle()
    expect(saved).toEqual([{ sessionId: 'abcd1234-0000', cwd: '/work', returnFlags: ['--permission-mode', 'default'], draft: { text: 'draft', images: [image] }, queue: [{ id: 'q1', text: 'queued' }] }])
    expect(socket.sent.at(-1)).toEqual({ type: 'handoff_saved', paneId: '%1', ok: true })
  })

  it('persists the Codex handoff provider and pane before any TUI hooks exist', async () => {
    const { hub, connect, saved } = switchable()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { provider: 'codex', hostVersion: 5, sessionId: 'codex-thread' }), items: [] })
    await settle()
    expect(hub.switchToClaudeCode('%1', 'after_turn', { text: 'draft', images: [] }, 'r1')).toBeNull()
    socket.host({ type: 'handoff', paneId: '%1', provider: 'codex', sessionId: 'codex-thread', cwd: '/work', queue: [], returnFlags: ['--permission-mode', 'plan'] })
    await settle()
    expect(saved).toEqual([{
      paneId: '%1', provider: 'codex', sessionId: 'codex-thread', cwd: '/work', queue: [],
      returnFlags: ['--permission-mode', 'plan'], draft: { text: 'draft', images: [] },
    }])
    expect(socket.sent.at(-1)).toEqual({ type: 'handoff_saved', paneId: '%1', ok: true })
  })

  it('refuses a switch for a host that predates it, and a handoff for another conversation', async () => {
    const { hub, connect, saved } = switchable()
    const old = connect()
    old.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 4, sessionId: 'abcd1234-0000' }), items: [] })
    await settle()
    expect(hub.switchToClaudeCode('%1', 'now', undefined, 'r1')).toMatch(/restart it to switch/)
    expect(hub.switchToClaudeCode('%2', 'now', undefined, 'r2')).toMatch(/No agent host/)
    const current = connect()
    current.host({ type: 'session_snapshot', session: session('%2', { hostVersion: 5, sessionId: 'abcd1234-0000' }), items: [] })
    current.host({ type: 'handoff', paneId: '%2', sessionId: 'ffff1234-0000', cwd: '/work', queue: [], returnFlags: [] })
    await settle()
    expect(saved).toEqual([])
    expect(current.sent.at(-1)).toMatchObject({ type: 'handoff_saved', ok: false })
  })

  it('tells the host when the draft and queue could not be kept', async () => {
    const { connect } = switchable(async () => { throw new Error('disk full') })
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 5, sessionId: 'abcd1234-0000' }), items: [] })
    socket.host({ type: 'handoff', paneId: '%1', sessionId: 'abcd1234-0000', cwd: '/work', queue: [], returnFlags: [] })
    await settle()
    expect(socket.sent.at(-1)).toEqual({ type: 'handoff_saved', paneId: '%1', ok: false, error: "Commando couldn't save the chat's draft and queue: disk full" })
  })

  it('offers a returned chat what it carried until a composer takes it', async () => {
    const { hub, connect, broadcasts, taken, setCarried } = switchable()
    setCarried({ id: 'carry-1', text: 'queued\n\ndraft', images: [image] })
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 5, sessionId: 'abcd1234-0000' }), items: [] })
    await settle()
    expect(hub.states()[0]?.carried).toEqual({ id: 'carry-1', text: 'queued\n\ndraft', images: [image] })
    expect(hub.takeCarried('%1', 'other')).toBe(false)
    expect(hub.takeCarried('%1', 'carry-1')).toBe(true)
    expect(taken).toEqual(['carry-1'])
    expect(hub.states()[0]?.carried).toBeUndefined()
    expect(broadcasts.at(-1)).toMatchObject({ type: 'chat_state', chat: { paneId: '%1' } })
  })

  it('offers images that did not fit again under a new id', async () => {
    const { hub, connect, broadcasts, setCarried } = switchable()
    setCarried({ id: 'carry-1', text: 'draft', images: [image] })
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 5, sessionId: 'abcd1234-0000' }), items: [] })
    await settle()
    expect(hub.takeCarried('%1', 'carry-1', 0)).toBe(true)
    expect(hub.states()[0]?.carried).toEqual({ id: 'carry-2', text: '', images: [image] })
    expect(broadcasts.at(-1)).toMatchObject({ type: 'chat_state', chat: { carried: { id: 'carry-2' } } })
  })

  it('ends the chat as soon as a host that handed over goes, and forgets a switch the host gave up on', async () => {
    const { hub, connect, broadcasts, discarded } = switchable()
    const socket = connect()
    const switching = session('%1', { hostVersion: 5, sessionId: 'abcd1234-0000', claudeCodeSwitch: 'switching' })
    socket.host({ type: 'session_snapshot', session: switching, items: [] })
    socket.host({ type: 'handoff', paneId: '%1', sessionId: 'abcd1234-0000', cwd: '/work', queue: [], returnFlags: [] })
    await settle()
    socket.close()
    expect(hub.states()).toEqual([])
    expect(broadcasts.at(-1)).toEqual({ type: 'chat_removed', paneId: '%1' })

    const other = connect()
    other.host({ type: 'session_snapshot', session: switching, items: [] })
    other.host({ type: 'handoff', paneId: '%1', sessionId: 'abcd1234-0000', cwd: '/work', queue: [], returnFlags: [] })
    other.host({ type: 'session_update', session: { ...switching, claudeCodeSwitch: undefined } })
    await settle()
    expect(discarded).toEqual(['abcd1234-0000'])
    other.close()
    expect(hub.states()[0]).toMatchObject({ hostConnected: false })
  })

  it('carries an untaken draft across again, and keeps the draft when Cancel comes too late', async () => {
    const { hub, connect, saved, setCarried } = switchable()
    setCarried({ id: 'carry-1', text: 'from last time', images: [image] })
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 5, sessionId: 'abcd1234-0000', claudeCodeSwitch: 'switching' }), items: [] })
    await settle()
    hub.switchToClaudeCode('%1', 'after_turn', { text: 'typed now', images: [] }, 'r1')
    hub.switchToClaudeCode('%1', 'cancel', undefined, 'r2')
    socket.host({ type: 'handoff', paneId: '%1', sessionId: 'abcd1234-0000', cwd: '/work', queue: [], returnFlags: [] })
    await settle()
    expect(saved).toEqual([expect.objectContaining({ draft: { text: 'from last time\n\ntyped now', images: [image] } })])
  })

  it('preserves prior timeline items and inserts a divider across cross-provider handoff', async () => {
    const { hub, connect, broadcasts } = setup()
    const claudeSocket = connect()
    claudeSocket.host({
      type: 'session_snapshot',
      session: session('%1', { provider: 'claude', hostPid: 10 }),
      items: [item('u1', 'First reply')],
    })
    await settle()

    const divider = hub.prepareProviderHandoff('%1', 'claude', 'cursor')
    expect(divider).toMatchObject({ kind: 'notice', level: 'info', text: 'Handed off from Claude to Cursor' })
    hub.announceProviderHandoff('%1')
    expect(hub.items('%1').at(-1)).toEqual(divider)
    expect(broadcasts.at(-1)).toMatchObject({ type: 'chat_items', paneId: '%1', items: [divider] })

    claudeSocket.close()
    const cursorSocket = connect()
    cursorSocket.host({
      type: 'session_snapshot',
      session: session('%1', { provider: 'cursor', hostPid: 20 }),
      items: [item('u1', 'Cursor reply')],
    })
    await settle()

    const timeline = hub.items('%1')
    expect(timeline.map((entry) => entry.kind === 'notice' ? entry.text : entry.kind === 'assistant_message' ? entry.text : entry.kind)).toEqual([
      'First reply',
      'Handed off from Claude to Cursor',
      'Cursor reply',
    ])
    // Carried items are namespaced so the new host's colliding id (`u1`) does not overwrite prior turns.
    expect(timeline[0]?.id).not.toBe('u1')
    expect(timeline[2]?.id).toBe('u1')
  })

  it('keeps the carried timeline when the incoming host reconnects, until its conversation changes', async () => {
    const { hub, connect } = setup()
    const claudeSocket = connect()
    claudeSocket.host({ type: 'session_snapshot', session: session('%1', { provider: 'claude', hostPid: 10 }), items: [item('u1', 'First reply')] })
    await settle()
    hub.prepareProviderHandoff('%1', 'claude', 'cursor')
    claudeSocket.close()
    const cursorSocket = connect()
    cursorSocket.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 20 }), items: [item('c1', 'Cursor reply')] })
    await settle()
    const texts = () => hub.items('%1').map((entry) => entry.kind === 'notice' || entry.kind === 'assistant_message' ? entry.text : entry.kind)

    // The Cursor host reconnects (same conversation, now with its session id): the carried prefix stays.
    cursorSocket.close()
    const reconnected = connect()
    reconnected.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 20, sessionId: 'cursor-1' }), items: [item('c1', 'Cursor reply'), item('c2', 'Later')] })
    await settle()
    expect(texts()).toEqual(['First reply', 'Handed off from Claude to Cursor', 'Cursor reply', 'Later'])

    // A restarted host on the same conversation keeps it too.
    reconnected.close()
    const restarted = connect()
    restarted.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 21, sessionId: 'cursor-1' }), items: [item('c1', 'Cursor reply')] })
    await settle()
    expect(texts()).toEqual(['First reply', 'Handed off from Claude to Cursor', 'Cursor reply'])

    // Another conversation in the pane starts clean.
    restarted.close()
    const other = connect()
    other.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 22, sessionId: 'cursor-2' }), items: [item('d1', 'New chat')] })
    await settle()
    expect(texts()).toEqual(['New chat'])
  })

  // A Claude → Cursor handoff whose Cursor conversation has learned its id (`cursor-1`).
  async function handedOffWithId() {
    const run = setup()
    const claudeSocket = run.connect()
    claudeSocket.host({ type: 'session_snapshot', session: session('%1', { provider: 'claude', hostPid: 10 }), items: [item('u1', 'First reply')] })
    await settle()
    run.hub.prepareProviderHandoff('%1', 'claude', 'cursor')
    claudeSocket.close()
    const cursorSocket = run.connect()
    cursorSocket.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 20 }), items: [] })
    cursorSocket.host({ type: 'session_update', session: session('%1', { provider: 'cursor', hostPid: 20, sessionId: 'cursor-1' }) })
    cursorSocket.host({ type: 'items', paneId: '%1', items: [item('c1', 'Cursor reply')] })
    await settle()
    expect(run.hub.items('%1')).toHaveLength(3)
    return { ...run, cursorSocket }
  }

  it('keeps the carried timeline out of a fresh host starting a new conversation', async () => {
    const { hub, connect, cursorSocket } = await handedOffWithId()
    cursorSocket.close()
    // A new conversation has no id until its first turn.
    const fresh = connect()
    fresh.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 21 }), items: [] })
    await settle()
    expect(hub.items('%1')).toEqual([])
  })

  it('takes the carried items out of a live chat whose conversation id changes', async () => {
    const { hub, broadcasts, cursorSocket } = await handedOffWithId()
    cursorSocket.host({ type: 'session_update', session: session('%1', { provider: 'cursor', hostPid: 20, sessionId: 'cursor-2' }) })
    await settle()
    expect(hub.items('%1').map((entry) => entry.id)).toEqual(['c1'])
    expect(broadcasts.filter((message) => message.type === 'chat_items').at(-1)).toMatchObject({ paneId: '%1', replace: true, items: [{ id: 'c1' }] })
  })

  it('forgets the carried timeline once the incoming conversation is cleared', async () => {
    const { hub, connect } = setup()
    const claudeSocket = connect()
    claudeSocket.host({ type: 'session_snapshot', session: session('%1', { provider: 'claude', hostPid: 10 }), items: [item('u1', 'First reply')] })
    await settle()
    hub.prepareProviderHandoff('%1', 'claude', 'cursor')
    claudeSocket.close()
    const cursorSocket = connect()
    cursorSocket.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 20, sessionId: 'cursor-1' }), items: [item('c1', 'Cursor reply')] })
    cursorSocket.host({ type: 'items', paneId: '%1', replace: true, items: [] })
    await settle()
    cursorSocket.close()
    const reconnected = connect()
    reconnected.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 20, sessionId: 'cursor-1' }), items: [item('c3', 'After clear')] })
    await settle()
    expect(hub.items('%1').map((entry) => entry.id)).toEqual(['c3'])
  })

  it('discards prepared provider handoff carry-over when cancelled', async () => {
    const { hub, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { provider: 'claude' }), items: [item('a1', 'Old')] })
    await settle()
    hub.prepareProviderHandoff('%1', 'claude', 'cursor')
    hub.cancelProviderHandoff('%1')

    const next = connect()
    next.host({ type: 'session_snapshot', session: session('%1', { provider: 'cursor', hostPid: 21 }), items: [item('b1', 'Fresh')] })
    await settle()
    expect(hub.items('%1').map((entry) => entry.id)).toEqual(['b1'])
  })

  it('reports providerFor and extracts created and impacted PRs from live completed chat items only', async () => {
    const created: Array<{ paneId: string; refs: unknown }> = []
    const impacted: Array<{ paneId: string; reports: unknown }> = []
    const hub = new AgentHostHub({
      paneExists: (paneId) => paneId === '%1',
      targetIdFor: () => 'target-1',
      broadcast: () => {},
      onPullRequestsCreated: (paneId, refs) => created.push({ paneId, refs }),
      onPullRequestsImpacted: (paneId, reports) => impacted.push({ paneId, reports }),
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'hello', hostId: 'h', version: 1, mode: 'pane', pid: 10 })
    // Snapshot history is seeded and never re-fires PR callbacks.
    socket.host({
      type: 'session_snapshot',
      session: session('%1', { provider: 'cursor', cwd: '/work/Save-All', hostVersion: 10 }),
      items: [{
        id: 'old-cmd', turnId: 't0', status: 'completed', createdAt: 1, updatedAt: 1,
        kind: 'command', toolUseId: 'old-cmd', command: 'gh pr create --fill',
        output: 'https://github.com/Save-All/Save-All/pull/100\n',
      }],
    })
    await settle()
    expect(hub.providerFor('%1')).toBe('cursor')
    expect(hub.providerFor('%9')).toBeUndefined()
    expect(created).toEqual([])

    // Running, then completed command item fires once.
    socket.host({
      type: 'items', paneId: '%1',
      items: [{
        id: 'live-cmd', turnId: 't1', status: 'running', createdAt: 2, updatedAt: 2,
        kind: 'command', toolUseId: 'live-cmd', command: 'gh pr create --title "Live lobby"',
      }],
    })
    socket.host({
      type: 'items', paneId: '%1',
      items: [{
        id: 'live-cmd', turnId: 't1', status: 'completed', createdAt: 2, updatedAt: 3,
        kind: 'command', toolUseId: 'live-cmd', command: 'gh pr create --title "Live lobby"',
        output: 'https://github.com/Save-All/Save-All/pull/32224\n',
      }],
    })
    // Re-emitting the same item id does not duplicate.
    socket.host({
      type: 'items', paneId: '%1',
      items: [{
        id: 'live-cmd', turnId: 't1', status: 'completed', createdAt: 2, updatedAt: 4,
        kind: 'command', toolUseId: 'live-cmd', command: 'gh pr create --title "Live lobby"',
        output: 'https://github.com/Save-All/Save-All/pull/32224\n',
      }],
    })
    // Completed Cursor MCP item and git push command record impacts.
    socket.host({
      type: 'items', paneId: '%1',
      items: [
        {
          id: 'push-cmd', turnId: 't2', status: 'completed', createdAt: 5, updatedAt: 5,
          kind: 'command', toolUseId: 'push-cmd', command: 'git push origin feat/live-instant-lobby',
          output: 'Everything up-to-date',
        },
        {
          id: 'mcp-pr', turnId: 't2', status: 'completed', createdAt: 6, updatedAt: 6,
          kind: 'tool', toolUseId: 'mcp-pr', toolName: 'mcp', title: 'github · create_pull_request',
          output: '{"html_url":"https://github.com/Save-All/Save-All/pull/32225"}',
        },
      ],
    })
    await settle()

    expect(created).toEqual([
      { paneId: '%1', refs: [{ repo: 'Save-All/Save-All', number: 32224 }] },
      { paneId: '%1', refs: [{ repo: 'Save-All/Save-All', number: 32225 }] },
    ])
    expect(impacted).toEqual([
      { paneId: '%1', reports: [{ relation: 'pushed', cwd: '/work/Save-All', remote: 'origin', branch: 'feat/live-instant-lobby' }] },
    ])
  })
})

describe('aside hub routing', () => {
  const aside = { parentPaneId: '%1', id: 'abcd1234', title: 'Why?', mode: 'read-only' as const, method: 'fork' as const, readOnlyEnforced: true, forkedFrom: { sessionId: 'main', at: 'turn' }, createdAt: 1 }
  it('verifies the parent pane, relays all composer paths, and keeps aside status and requests out of pane integrations', async () => {
    const checks: string[] = []
    const statuses: unknown[] = []
    const requests: unknown[] = []
    const broadcasts: ServerMessage[] = []
    const hub = new AgentHostHub({
      paneExists: (paneId) => paneId === '%1', targetIdFor: (paneId) => `target-${paneId}`,
      verifyHost: async (paneId) => { checks.push(paneId); return paneId === '%1' },
      broadcast: (message) => broadcasts.push(message),
      interactions: { status: (...args) => statuses.push(args), open: (...args) => requests.push(args), close: (...args) => requests.push(args) },
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 10, sessionId: 'main' }), items: [] })
    socket.host({ type: 'session_snapshot', session: session('%1~abcd1234', { hostVersion: 10, sessionId: 'child', aside }), items: [] })
    await settle()
    const statusCount = statuses.length
    socket.host({ type: 'items', paneId: '%1~abcd1234', items: [{ ...item('request', ''), kind: 'request', requestId: 'ask', requestKind: 'approval', toolName: 'Bash', title: 'Allow?' }] })
    socket.host({ type: 'session_update', session: session('%1~abcd1234', { hostVersion: 10, sessionId: 'child', status: 'waiting', aside }) })
    await settle()
    expect(checks).toEqual(['%1', '%1'])
    expect(statuses).toHaveLength(statusCount)
    expect(requests).toEqual([])
    expect(hub.states()[1]?.targetId).toBe('target-%1')
    expect(hub.send('%1~abcd1234', 'Hello', 's')).toBe(true)
    expect(hub.updateQueue('%1~abcd1234', { action: 'steer_all' }, 'q')).toBe(true)
    expect(hub.interrupt('%1~abcd1234', 'i')).toBe(true)
    expect(hub.configure('%1~abcd1234', { model: 'sonnet' }, 'c')).toBe(true)
    expect(hub.answer('%1~abcd1234', 'ask', { kind: 'approval', decision: 'deny' }, 'a')).toBe(true)
    const files = hub.searchFiles('%1~abcd1234', 'src')
    const transcript = hub.subagentTranscript('%1~abcd1234', 'abc123')
    const mcp = hub.mcp('%1~abcd1234', { action: 'status' })
    for (const request of socket.sent as { type: string; paneId: string; requestId: string }[]) {
      if (request.type === 'file_search') socket.host({ type: 'file_search_result', paneId: request.paneId, requestId: request.requestId, entries: [], truncated: false })
      if (request.type === 'subagent_transcript') socket.host({ type: 'subagent_transcript_result', paneId: request.paneId, requestId: request.requestId, items: [] })
      if (request.type === 'mcp') socket.host({ type: 'mcp_result', paneId: request.paneId, requestId: request.requestId, servers: [] })
    }
    expect(await files).toEqual({ entries: [], truncated: false })
    expect(await transcript).toEqual({ items: [] })
    expect(await mcp).toEqual({ servers: [] })
    await hub.reconcile()
    expect(hub.owns('%1~abcd1234')).toBe(true)
    expect(hub.isAsideSession('%1', 'child')).toBe(true)
    socket.host({ type: 'session_closed', paneId: '%1' })
    await settle()
    expect(hub.states()).toEqual([])
    expect(broadcasts.filter((message) => message.type === 'chat_removed')).toEqual([{ type: 'chat_removed', paneId: '%1~abcd1234' }, { type: 'chat_removed', paneId: '%1' }])
    expect(requests).toEqual([])
  })
  it('keeps a request with a secret question out of the island, phone and HUD', async () => {
    const opened: string[] = []
    const hub = new AgentHostHub({
      paneExists: () => true, targetIdFor: (paneId) => `target-${paneId}`, verifyHost: async () => true, broadcast: () => {},
      interactions: { status: () => {}, open: (_paneId, request) => opened.push(request.requestId), close: () => {} },
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 10, sessionId: 'main' }), items: [] })
    await settle()
    socket.host({ type: 'items', paneId: '%1', items: [
      { ...item('secret', ''), status: 'running', kind: 'request', requestId: 'secret', requestKind: 'question', toolName: 'request_user_input', title: 'Codex is asking', questions: [{ question: 'Token?', options: [], multiSelect: false, secret: true }] },
      { ...item('plain', ''), status: 'running', kind: 'request', requestId: 'plain', requestKind: 'approval', toolName: 'shell', title: 'Allow this command?' },
    ] })
    await settle()
    expect(opened).toEqual(['plain'])
    expect(hub.answer('%1', 'secret', { kind: 'question', answers: { 'Token?': 'x' } }, 'a')).toBe(true)
  })
  it('takes another answer, and reopens the request on the island, when the host refuses one', async () => {
    const opened: string[] = []
    const closed: string[] = []
    const hub = new AgentHostHub({
      paneExists: () => true, targetIdFor: (paneId) => `target-${paneId}`, verifyHost: async () => true, broadcast: () => {},
      interactions: { status: () => {}, open: (_paneId, request) => opened.push(request.requestId), close: (_paneId, requestId) => closed.push(requestId) },
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 10, sessionId: 'main' }), items: [] })
    await settle()
    socket.host({ type: 'items', paneId: '%1', items: [
      { ...item('q', ''), status: 'running', kind: 'request', requestId: 'q', requestKind: 'question', toolName: 'request_user_input', title: 'Codex is asking', questions: [{ question: 'Which?', options: [{ label: 'A' }], multiSelect: false, optionsOnly: true }] },
    ] })
    await settle()
    expect(hub.answer('%1', 'q', { kind: 'question', answers: { 'Which?': 'typed' } }, 'a1')).toBe(true)
    expect(hub.answered('%1', 'q')).toBe(true)
    expect(hub.answer('%1', 'q', { kind: 'question', answers: { 'Which?': 'A' } }, 'a2')).toBe(false)
    // Another host can't reopen it.
    const impostor = new FakeSocket()
    hub.connect(impostor as unknown as WebSocket)
    impostor.host({ type: 'answer_refused', paneId: '%1', chatRequestId: 'q' })
    await settle()
    expect(hub.answered('%1', 'q')).toBe(true)
    socket.host({ type: 'answer_refused', paneId: '%1', chatRequestId: 'q' })
    await settle()
    expect(hub.answered('%1', 'q')).toBe(false)
    expect(opened).toEqual(['q', 'q'])
    expect(closed).toEqual(['q'])
    expect(hub.answer('%1', 'q', { kind: 'question', answers: { 'Which?': 'A' } }, 'a3')).toBe(true)
  })
  it('matches lifecycle results by request, pane and socket, updates main state and rejects old hosts', async () => {
    const { hub, broadcasts, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 10 }), items: [] })
    await settle()
    const pending = hub.aside('%1', { action: 'open', text: 'Why?' })
    const request = socket.sent.at(-1) as { requestId: string }
    const impostor = connect()
    impostor.host({ type: 'aside_result', paneId: '%1', requestId: request.requestId, ok: false, error: 'wrong socket' })
    socket.host({ type: 'aside_result', paneId: '%2', requestId: request.requestId, ok: false, error: 'wrong pane' })
    socket.host({ type: 'asides', paneId: '%1', asides: [{ ...aside, parentPaneId: undefined, sessionId: 'child', status: 'closed', closedAt: 2 }] })
    socket.host({ type: 'aside_result', paneId: '%1', requestId: request.requestId, ok: true, asideId: aside.id })
    expect(await pending).toEqual({ ok: true, asideId: aside.id })
    expect(hub.states()[0]?.asides?.[0]).toMatchObject({ id: aside.id, status: 'closed' })
    expect(hub.isAsideSession('%1', 'child')).toBe(true)
    expect(broadcasts.at(-1)?.type).toBe('chat_asides')
    socket.host({ type: 'session_snapshot', session: session('%2', { hostVersion: 8 }), items: [] })
    await settle()
    expect(await hub.aside('%2', { action: 'open', text: 'Why?' })).toMatchObject({ ok: false, error: expect.stringContaining('Restart') })
    const disconnected = hub.aside('%1', { action: 'close', asideId: aside.id })
    socket.close()
    expect(await disconnected).toMatchObject({ ok: false, error: expect.stringContaining('disconnected') })
    impostor.close()
  })
  it('rejects aside snapshots from a different parent owner or host pid', async () => {
    const { hub, broadcasts, connect } = setup()
    const owner = connect(), impostor = connect()
    owner.host({ type: 'session_snapshot', session: session('%1', { hostVersion: 10 }), items: [] })
    await settle()
    const aside = { parentPaneId: '%1', id: 'abcd1234', title: 'Side', mode: 'read-only', method: 'fork', readOnlyEnforced: true, forkedFrom: { sessionId: 'main' }, createdAt: 1 }
    const child = session('%1~abcd1234', { hostVersion: 10, aside: aside as ChatSessionInfo['aside'] })
    impostor.host({ type: 'session_snapshot', session: child, items: [] })
    owner.host({ type: 'session_snapshot', session: { ...child, hostPid: 99 }, items: [] })
    await settle()
    expect(hub.states().map((state) => state.paneId)).toEqual(['%1'])
    expect(broadcasts.filter((message) => message.type === 'chat_state')).toHaveLength(1)
    owner.host({ type: 'session_snapshot', session: child, items: [] })
    await settle()
    expect(hub.owns(child.paneId)).toBe(true)
    owner.close(); impostor.close()
  })
  it('relays read failures, retains them across snapshots and clears them after recovery', async () => {
    const { hub, broadcasts, connect } = setup()
    const socket = connect()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [] })
    socket.host({ type: 'asides', paneId: '%1', asides: [], error: 'EACCES' })
    await settle()
    expect(hub.states()[0]?.asidesError).toBe('EACCES')
    expect(broadcasts.at(-1)).toEqual({ type: 'chat_asides', paneId: '%1', asides: [], error: 'EACCES' })
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [] })
    await settle()
    expect(hub.states()[0]?.asidesError).toBe('EACCES')
    socket.host({ type: 'asides', paneId: '%1', asides: [] })
    await settle()
    expect(hub.states()[0]?.asidesError).toBeUndefined()
    expect(broadcasts.at(-1)).toEqual({ type: 'chat_asides', paneId: '%1', asides: [] })
    socket.close()
  })
})

describe('AgentHostHub block asks', () => {
  const choice = '```commando-ui\n{"component":"choice","id":"storage","prompt":"Archive storage","options":["SQLite","JSONL"]}\n```'
  const opened = () => new Promise((resolve) => setTimeout(resolve, BLOCK_ASK_OPEN_DELAY_MS + 50))
  function blockSetup() {
    const reported: { paneId: string; keys: string[] }[] = []
    const hub = new AgentHostHub({
      paneExists: () => true, targetIdFor: () => undefined, broadcast: () => undefined,
      onBlockAsks: (paneId, asks) => reported.push({ paneId, keys: asks.map((ask) => ask.key) }),
    })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    return { hub, socket, reported }
  }

  it('reports the latest reply\'s open block asks and closes them when the answer is queued, without reopening as the queue empties', async () => {
    const { hub, socket, reported } = blockSetup()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', choice)] })
    await settle()
    // An opening is reported a moment later.
    expect(reported).toEqual([])
    await opened()
    expect(hub.blockAsks('%1').map((ask) => ask.key)).toEqual(['ui:storage'])
    expect(hub.blockAskPanes()).toEqual(['%1'])
    socket.host({ type: 'session_update', session: session('%1', { status: 'running', queue: [{ id: 'q', text: 'Archive storage: JSONL' }] }) })
    await settle()
    expect(hub.blockAsks('%1')).toEqual([])
    // The host empties its queue, then sends the queued text as a message.
    socket.host({ type: 'session_update', session: session('%1') })
    socket.host({ type: 'items', paneId: '%1', items: [item('u', 'Archive storage: JSONL', { kind: 'user_message' } as Partial<ChatItem>)] })
    await opened()
    expect(hub.blockAsks('%1')).toEqual([])
    expect(reported).toEqual([{ paneId: '%1', keys: ['ui:storage'] }, { paneId: '%1', keys: [] }])
  })

  it('closes a block ask a send names, never an aside\'s, and reports none once the chat is gone', async () => {
    const { hub, socket, reported } = blockSetup()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', choice)] })
    await opened()
    // Free text has no block form, so naming the key is what closes it.
    hub.answerBlockAsks('%1', ['push-1', 'ui:storage'], 'Re: Archive storage → whichever is simpler')
    expect(hub.blockAsks('%1')).toEqual([])
    socket.host({ type: 'items', paneId: '%1', items: [item('b', choice)] })
    await opened()
    // A newer reply asking again is open again.
    expect(hub.blockAsks('%1').map((ask) => ask.block?.itemId)).toEqual(['b'])
    socket.host({ type: 'session_closed', paneId: '%1' })
    await settle()
    expect(hub.blockAsks('%1')).toEqual([])
    expect(reported.map((entry) => entry.keys)).toEqual([['ui:storage'], [], ['ui:storage'], []])
  })

  it('closes a dismissed block ask without a send and returns it for its question', async () => {
    const { hub, socket } = blockSetup()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', choice)] })
    await opened()
    expect(hub.dismissBlockAsk('%1', 'ui:other')).toBeUndefined()
    expect(hub.dismissBlockAsk('%1', 'ui:storage')?.question).toBe('Archive storage')
    expect(hub.blockAsks('%1')).toEqual([])
    expect(socket.sent.filter((message) => (message as { type?: string }).type === 'send')).toEqual([])
  })

  it('keeps a dismissed block ask closed when a restarted daemon rebuilds the chat', async () => {
    // A new hub has no memory of the dismissal; only the brief's saved record does.
    const hub = new AgentHostHub({ paneExists: () => true, targetIdFor: () => undefined, broadcast: () => undefined, dismissedAsks: () => [{ key: 'ui:storage', dismissedAt: 10 }] })
    const socket = new FakeSocket()
    hub.connect(socket as unknown as WebSocket)
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', choice, { createdAt: 5 })] })
    await opened()
    expect(hub.blockAsks('%1')).toEqual([])
    // The same block in a later reply is a new question.
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', choice, { createdAt: 5 }), item('u', 'Next', { kind: 'user_message', createdAt: 15 }), item('b', choice, { createdAt: 20 })] })
    await opened()
    expect(hub.blockAsks('%1').map((ask) => ask.key)).toEqual(['ui:storage'])
  })

  it('leaves a block answered in its own format to the queue, so it reopens when the queued answer is removed or edited', async () => {
    const { hub, socket } = blockSetup()
    socket.host({ type: 'session_snapshot', session: session('%1', { status: 'running' }), items: [item('a', choice)] })
    await opened()
    const answer = 'Re: Push? → Yes\nArchive storage: JSONL'
    hub.answerBlockAsks('%1', ['push', 'ui:storage'], answer)
    // Still open until the host queues it.
    expect(hub.blockAsks('%1').map((ask) => ask.key)).toEqual(['ui:storage'])
    socket.host({ type: 'session_update', session: session('%1', { status: 'running', queue: [{ id: 'q', text: answer }] }) })
    await settle()
    expect(hub.blockAsks('%1')).toEqual([])
    socket.host({ type: 'session_update', session: session('%1', { status: 'running', queue: [] }) })
    await opened()
    expect(hub.blockAsks('%1').map((ask) => ask.key)).toEqual(['ui:storage'])
    socket.host({ type: 'session_update', session: session('%1', { status: 'running', queue: [{ id: 'q', text: answer }] }) })
    await settle()
    expect(hub.blockAsks('%1')).toEqual([])
    socket.host({ type: 'session_update', session: session('%1', { status: 'running', queue: [{ id: 'q', text: 'actually, hold on' }] }) })
    await opened()
    expect(hub.blockAsks('%1').map((ask) => ask.key)).toEqual(['ui:storage'])
  })

  it('drops block asks when the conversation is cleared', async () => {
    const { hub, socket, reported } = blockSetup()
    socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('a', choice)] })
    await opened()
    socket.host({ type: 'items', paneId: '%1', replace: true, items: [item('n', 'Conversation cleared', { kind: 'notice', level: 'info' } as Partial<ChatItem>)] })
    await settle()
    expect(hub.blockAsks('%1')).toEqual([])
    expect(reported.at(-1)).toEqual({ paneId: '%1', keys: [] })
  })
})


it('waits for a verified reconnect snapshot to finish restoring its reply resources', async () => {
  let release!: () => void
  const restoring = new Promise<void>((resolve) => { release = resolve })
  const { hub, connect } = setup({ replyImages: async (items) => { await restoring; return [...items] } })
  const socket = connect()
  let ready = false
  const pending = hub.waitForSnapshots(['%1']).then((missing) => { ready = true; return missing })
  socket.host({ type: 'session_snapshot', session: session('%1'), items: [item('reply', '![picture](pic.png)')] })
  await settle()
  expect(ready).toBe(false); expect(hub.snapshotReady('%1')).toBe(false)
  release()
  expect(await pending).toEqual([])
  expect(hub.snapshotReady('%1')).toBe(true)
  expect(hub.items('%1')).toHaveLength(1)
})

it('bounds the initial snapshot wait and reports hosts that have not reattached', async () => {
  const { hub } = setup()
  expect(await hub.waitForSnapshots(['%1'], 1)).toEqual(['%1'])
})
