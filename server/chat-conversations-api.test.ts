import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSessionInfo, ChatState } from '../shared/agent-chat.js'
import type { ChatConversation } from '../shared/chat-conversations.js'
import type { AgentStatus, CommandoSnapshot, TmuxPane } from '../shared/protocol.js'
import type { AgentResumeRecord, AgentResumeService } from './agent-resume.js'
import { buildChatResumeCommand, buildChatReturnCommand, isChatResumeCommand } from './agent-resume-command.js'
import type { ConversationBriefRecord } from './session-briefs.js'
import { AgentStatusRegistry } from './agent-status-registry.js'
import { inferAgentProcessStatus } from './agent-status.js'
import { ChatConversationsApi, deletedWorktreeLocation } from './chat-conversations-api.js'
import { AsideStore } from './agent-host/asides.js'
import { asideSessionIds, PersistedAsideSessions } from './chat-main-key.js'
import { SessionPreferenceStore, type SessionGroupingMode } from './session-preferences.js'
import { TmuxCreator, agentLaunchPaneCommand } from './tmux-create.js'

const ID = '11111111-2222-3333-4444-555555555555'
let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'commando-resume-'))
  vi.stubEnv('COMMANDO_ASIDES_DIR', join(folder, 'asides'))
})
afterEach(async () => { vi.unstubAllEnvs(); await rm(folder, { recursive: true, force: true }) })

function request(method: string, path: string, value?: unknown): IncomingMessage {
  const stream = new PassThrough() as unknown as IncomingMessage & PassThrough
  Object.assign(stream, { method, url: path, headers: { 'content-type': 'application/json' } })
  stream.end(value === undefined ? undefined : JSON.stringify(value))
  return stream
}

function response() {
  const result = { status: 0, body: undefined as unknown, headers: {} as Record<string, unknown> }
  const fake = {
    setHeader: (name: string, value: unknown) => { result.headers[name] = value },
    writeHead: (status: number) => { result.status = status },
    end: (body: string) => { result.body = JSON.parse(body) },
  } as unknown as ServerResponse
  return { fake, result }
}

const chat = (overrides: Partial<ChatSessionInfo> = {}): ChatSessionInfo => ({ paneId: '%1', provider: 'claude', cwd: '/x', status: 'idle', hostPid: 1, hostVersion: 5, permissionMode: 'acceptEdits', sessionId: 'aaaaaaaa-0000', ...overrides })

function openAgentSessions(registry: AgentStatusRegistry, panes: Pick<TmuxPane, 'id' | 'command'>[]): AgentStatus[] {
  return panes.flatMap((pane) => registry.openConversationStatus(pane.id, pane.command, inferAgentProcessStatus({
    paneId: pane.id, command: pane.command, title: '✳ Claude', dead: false, capturedAt: 1,
  }).provider) ?? [])
}

function setup(options: { records?: ConversationBriefRecord[]; sessions?: { id: string; name: string; windowIds?: string[] }[]; panes?: (Pick<TmuxPane, 'id'> & Partial<Pick<TmuxPane, 'sessionId' | 'windowId' | 'index' | 'repo' | 'command' | 'targetId' | 'path'>>)[]; groups?: { id: string; name: string; sessionIds: string[] }[]; groupingMode?: SessionGroupingMode; sessionPreferences?: Pick<SessionPreferenceStore, 'loadReadOnly'>; conversation?: Partial<ChatConversation>; chats?: ChatSessionInfo[]; chatStates?: Pick<ChatState, 'paneId' | 'session' | 'asides'>[]; empty?: boolean; resumeRecord?: Partial<AgentResumeRecord>; agentSessions?: AgentStatus[] | (() => AgentStatus[]); serverId?: string; creator?: Pick<TmuxCreator, 'createPane' | 'respawnChatPane' | 'createWindow' | 'createSession'>; listed?: Partial<ChatConversation>[]; restoreWorktree?: (worktree: { candidates: string[]; branch: string; path: string }) => Promise<void>; claudeConversationDir?: (sessionId: string, first: string) => Promise<string | undefined>; resumeInPane?: AgentResumeService['resumeInPane'] } = {}) {
  const resumeInPane = vi.fn(options.resumeInPane ?? (() => {}))
  const conversation: ChatConversation = { provider: 'codex', sessionId: ID, cwd: folder, title: 'Old', updatedAt: 1, ...options.conversation }
  const chats = options.chats ?? options.chatStates?.map((state) => state.session) ?? [chat()]
  const creator = {
    respawnChatPane: vi.fn(async () => {}),
    createWindow: vi.fn(async () => ({ paneId: '%10' }) as never),
    createSession: vi.fn(async () => ({ created: { paneId: '%11' } }) as never),
    createPane: vi.fn(async () => ({ paneId: '%9' }) as never),
  }
  const persistedAsides = new PersistedAsideSessions()
  const api = new ChatConversationsApi({
    index: { list: vi.fn(async () => [conversation, ...(options.listed ?? []).map((entry, index) => ({ ...conversation, sessionId: `listed-${index}`, ...entry }))]), find: vi.fn(async (provider, sessionId) => provider === conversation.provider && sessionId === conversation.sessionId ? conversation : undefined) },
    resumes: { findConversation: (provider, sessionId) => options.resumeRecord ? { targetId: 'target', provider, sessionId, path: folder, command: 'env codex resume ' + ID, serverId: 'test', updatedAt: 1, ...options.resumeRecord } : undefined, resumeInPane },
    briefs: { conversationRecords: () => options.records ?? [] },
    sessionPreferences: options.sessionPreferences ?? { loadReadOnly: async () => ({ version: 1, groups: options.groups ?? [], ungroupedSessionIds: [], groupingMode: options.groupingMode }) },
    serverId: () => options.serverId ?? null,
    snapshot: () => ({ sessions: options.sessions?.map((session) => ({ windowIds: ['@1'], ...session })) ?? [], panes: options.panes ?? [{ id: '%1', empty: options.empty }, { id: '%2' }] }) as unknown as CommandoSnapshot,
    chatSession: (paneId) => chats.find((session) => session.paneId === paneId),
    chatSessions: () => chats,
    asideSessionIds: async () => asideSessionIds(options.chatStates ?? chats.map((session) => ({ paneId: session.paneId, session })), await persistedAsides.sessionIds()),
    agentSessions: () => typeof options.agentSessions === 'function' ? options.agentSessions() : options.agentSessions ?? [],
    creator: options.creator ?? creator,
    beforePaneCreated: vi.fn(async () => {}),
    refreshSnapshot: vi.fn(async () => {}),
    ...(options.restoreWorktree ? { restoreWorktree: options.restoreWorktree } : {}),
    claudeConversationDir: options.claudeConversationDir ?? (async () => undefined),
  })
  const resume = async (input: Record<string, unknown>) => {
    const { fake, result } = response()
    await api.handle(request('POST', '/api/chat-conversations/resume', { paneId: '%1', provider: 'codex', sessionId: ID, placement: 'replace', ...input }), fake, new URL('http://x/api/chat-conversations/resume'))
    return result
  }
  const list = async () => {
    const { fake, result } = response()
    await api.handle(request('GET', '/api/chat-conversations'), fake, new URL('http://x/api/chat-conversations'))
    return result
  }
  return { api, creator, resume, conversation, list, resumeInPane }
}

describe('ChatConversationsApi', () => {
  it('directs cloud conversations to Cloud without launching the Cursor CLI', async () => {
    const f = setup({ conversation: { provider: 'cursor', sessionId: 'bc-12345678-abcd' } })
    expect(await f.resume({ provider: 'cursor', sessionId: 'bc-12345678-abcd' })).toMatchObject({ status: 409, body: { error: 'Open Cursor cloud agents from the Cloud area' } })
    expect(f.creator.respawnChatPane).not.toHaveBeenCalled()
    expect(f.creator.createPane).not.toHaveBeenCalled()
    expect(f.creator.createSession).not.toHaveBeenCalled()
  })
  it('promotes in the same cwd with Main settings through the shared split launcher', async () => {
    const { api, creator } = setup()
    const main = chat({ cwd: '/same-checkout', resumeCommand: 'env COMMANDO_PORT=4999 /repo/bin/commando-agent claude --config-dir /profile --permission-mode default --resume aaaaaaaa-0000', permissionMode: 'acceptEdits', selectedModel: 'opus', effort: 'high', fast: true, bypassAllowed: true })
    expect(await api.promoteAside(main, ID)).toEqual({ paneId: '%9' })
    expect(creator.createPane).toHaveBeenCalledWith({ targetId: '%1', direction: 'horizontal', placement: 'after', cwd: '/same-checkout' }, undefined, expect.stringContaining(`--resume ${ID}`))
    const command = (vi.mocked(creator.createPane).mock.calls as unknown[][])[0]?.[2]
    expect(command).toContain('--config-dir /profile')
    expect(command).toContain('--permission-mode acceptEdits')
    expect(command).toContain('--model opus --effort high --fast')
    expect(command).toContain('COMMANDO_PORT=4999')
    expect(command).not.toContain('read-only')
    await expect(api.promoteAside(main, ID)).rejects.toThrow('already being opened')
  })
  it('reopens a promoted aside on the profile holding it after Main moved to another', async () => {
    const { api, creator } = setup({ claudeConversationDir: async () => '/home/me/.claudew' })
    const main = chat({ configDir: '/home/me/.claudep', resumeCommand: '/repo/bin/commando-agent claude --config-dir /home/me/.claudep --effort high --permission-mode default --resume aaaaaaaa-0000', effort: 'high' })
    expect(await api.promoteAside(main, ID)).toEqual({ paneId: '%9' })
    const command = String((vi.mocked(creator.createPane).mock.calls as unknown[][])[0]?.[2])
    expect(command).toContain('--config-dir /home/me/.claudew')
    expect(command).not.toContain('.claudep')
    expect(command).toContain('--effort high')

    const other = setup({ claudeConversationDir: async () => '/home/me/.claudep' })
    await other.api.promoteAside(chat({ configDir: '/home/me/.claudew' }), ID)
    expect(other.creator.createPane).toHaveBeenLastCalledWith(expect.objectContaining({ agent: expect.objectContaining({ resume: ID, configDir: '/home/me/.claudep' }) }))
  })
  it("keeps Main's resume command for an aside still in Main's default profile", async () => {
    const { api, creator } = setup({ claudeConversationDir: async (_id, first) => first })
    await api.promoteAside(chat({ resumeCommand: '/repo/bin/commando-agent claude --effort high --permission-mode default --resume aaaaaaaa-0000', effort: 'high' }), ID)
    const command = String((vi.mocked(creator.createPane).mock.calls as unknown[][])[0]?.[2])
    expect(command).toContain(`--resume ${ID}`)
    expect(command).not.toContain('--config-dir')
  })
  it("promotes a Codex chat's aside on the chat's CODEX_HOME, where its rollout is", async () => {
    const { api, creator } = setup()
    const codex = chat({ provider: 'codex', permissionMode: 'default', codexHome: '/home/me/.codex-work' })
    await api.promoteAside(codex, ID)
    expect(creator.createPane).toHaveBeenLastCalledWith(expect.objectContaining({ agent: expect.objectContaining({ provider: 'codex-chat', resume: ID, codexHome: '/home/me/.codex-work' }) }))

    const other = setup()
    await other.api.promoteAside({ ...codex, resumeCommand: '/repo/bin/commando-agent codex --permission-mode default' }, ID)
    const command = String((vi.mocked(other.creator.createPane).mock.calls as unknown[][])[0]?.[2])
    expect(command).toBe(`env CODEX_HOME=/home/me/.codex-work /repo/bin/commando-agent codex --permission-mode default --resume ${ID}`)
    expect(isChatResumeCommand(command)).toBe(true)
    // A home already in the command is replaced, and the rest of its environment kept.
    const third = setup()
    await third.api.promoteAside({ ...codex, resumeCommand: 'env COMMANDO_PORT=4999 CODEX_HOME=/home/me/.codex /repo/bin/commando-agent codex' }, ID)
    expect(String((vi.mocked(third.creator.createPane).mock.calls as unknown[][])[0]?.[2]))
      .toBe(`env CODEX_HOME=/home/me/.codex-work COMMANDO_PORT=4999 /repo/bin/commando-agent codex --permission-mode default --resume ${ID}`)
    // A Claude main's aside never takes a CODEX_HOME.
    const claude = setup()
    await claude.api.promoteAside(chat({ codexHome: '/home/me/.codex-work' }), ID)
    expect(claude.creator.createPane).toHaveBeenLastCalledWith(expect.objectContaining({ agent: expect.not.objectContaining({ codexHome: expect.anything() }) }))
  })
  it('releases a failed promotion reservation so Open as chat can retry', async () => {
    const { api, creator } = setup()
    creator.createPane.mockRejectedValueOnce(new Error('Split failed'))
    await expect(api.promoteAside(chat(), ID)).rejects.toThrow('Split failed')
    expect(await api.promoteAside(chat(), ID)).toEqual({ paneId: '%9' })
    expect(creator.createPane).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: '/x', agent: { provider: 'claude-chat', permissionMode: 'acceptEdits', resume: ID } }))
  })
  it('shows promoted conversations but hides discarded quick answers in the picker after restart', async () => {
    const asides = new AsideStore()
    await asides.save('main-session', [{ id: 'abcd1234', title: 'Quick', mode: 'read-only', method: 'fork', readOnlyEnforced: true, forkedFrom: { sessionId: 'main-session' }, ephemeral: true, status: 'discarded', sessionId: ID, createdAt: 1 }])
    const { list } = setup()
    expect((await list()).body).toEqual({ conversations: [] })
    await asides.save('main-session', [{ id: 'abcd1234', title: 'Big', mode: 'read-only', method: 'fork', readOnlyEnforced: true, forkedFrom: { sessionId: 'main-session' }, status: 'promoted', sessionId: ID, createdAt: 1 }])
    expect((await list()).body).toMatchObject({ conversations: [expect.objectContaining({ sessionId: ID })] })
  })
  it.each(['no live host', 'cleared Main'])('hides persisted open and closed asides with %s', async (scenario) => {
    await new AsideStore().save(ID, [
      { id: 'abcd1234', title: 'Open', mode: 'read-only', method: 'fork', readOnlyEnforced: true,
        sessionId: 'saved-open', status: 'open', forkedFrom: { sessionId: ID }, createdAt: 1 },
      { id: 'abcd5678', title: 'Closed', mode: 'read-only', method: 'fork', readOnlyEnforced: true,
        sessionId: 'saved-closed', status: 'closed', forkedFrom: { sessionId: ID }, createdAt: 1, closedAt: 2 },
    ])
    const { list, resume, conversation } = setup({
      chats: scenario === 'no live host' ? [] : [chat({ sessionId: undefined })],
      listed: [{ sessionId: 'saved-open' }, { sessionId: 'saved-closed' }],
    })
    expect(await list()).toMatchObject({ status: 200, body: { conversations: [conversation] } })
    expect(await resume({})).toMatchObject({ status: 200 })
  })

  it.each(['claude', 'codex', 'cursor', 'muse', 'deepseek'] as const)('hides a live %s aside without a saved record and refuses to resume it in any placement', async (provider) => {
    const { list, resume, creator } = setup({
      conversation: { provider },
      chats: [chat(), chat({ paneId: '%2~abcd1234', provider, sessionId: ID })],
    })
    expect(await list()).toMatchObject({ status: 200, body: { conversations: [] } })
    for (const input of [{ placement: 'replace' }, { placement: 'split' }, { placement: 'session' }, { placement: 'session', paneId: undefined }]) {
      expect(await resume({ provider, ...input })).toMatchObject({
        status: 409, body: { error: 'That conversation is already open in pane %2' },
      })
    }
    expect(creator.respawnChatPane).not.toHaveBeenCalled()
    expect(creator.createPane).not.toHaveBeenCalled()
    expect(creator.createWindow).not.toHaveBeenCalled()
    expect(creator.createSession).not.toHaveBeenCalled()
  })

  it('hides open and closed aside records while keeping ordinary conversations listed and resumable', async () => {
    const { list, resume, conversation } = setup({
      chatStates: [
        { paneId: '%1', session: chat(), asides: [{
          id: 'abcd1234', title: 'Open aside', mode: 'read-only', method: 'fork', readOnlyEnforced: true,
          sessionId: 'open-aside', status: 'open', forkedFrom: { sessionId: ID }, createdAt: 1,
        }] },
        { paneId: '%2', session: chat({ paneId: '%2', provider: 'codex', sessionId: 'normal-open' }), asides: [{
          id: 'abcd5678', title: 'Closed aside', mode: 'read-only', method: 'fork', readOnlyEnforced: true,
          sessionId: 'closed-aside', status: 'closed', forkedFrom: { sessionId: ID }, createdAt: 1, closedAt: 2,
        }] },
      ],
      listed: [{ sessionId: 'open-aside' }, { sessionId: 'closed-aside' }, { sessionId: 'normal-open' }],
    })
    expect(await list()).toMatchObject({ status: 200, body: { conversations: [
      conversation, { ...conversation, sessionId: 'normal-open', openPaneId: '%2' },
    ] } })
    expect(await resume({ sessionId: 'normal-open' })).toMatchObject({ status: 409 })
    expect(await resume({})).toMatchObject({ status: 200 })
  })

  it.each([
    ['live TUI after a completed turn', '2.1.295', false, 409],
    ['pane back at zsh before registry reconciliation', 'zsh', false, 200],
    ['pane running vim before registry reconciliation', 'vim', false, 200],
    ['exited TUI with a retained recap', 'zsh', true, 200],
    ['exited TUI now running vim', 'vim', true, 200],
    ['retained recap even if the command matches again', '2.1.295', true, 200],
  ] as const)('%s uses the same open hook conversations for listing and resume', async (_scenario, command, exited, expectedStatus) => {
    const registry = new AgentStatusRegistry()
    registry.applyClaudeHook('%2', { hook_event_name: 'UserPromptSubmit', session_id: ID, intent: 'Ship it' }, 1, '2.1.295')
    registry.applyClaudeHook('%2', { hook_event_name: 'Stop', session_id: ID, finalMessage: 'Shipped the fix.' }, 2, '2.1.295')
    if (exited) registry.removeIfProcessChanged('%2', 'zsh')
    // The recap remains in values() even after the TUI exits.
    expect(registry.values()).toMatchObject([{ paneId: '%2', source: 'hook', agentSessionId: ID, status: 'done' }])
    const panes = [{ id: '%1', command: 'node' }, { id: '%2', command }]
    const { creator, resume, list, conversation } = setup({
      conversation: { provider: 'claude' },
      panes,
      agentSessions: () => openAgentSessions(registry, panes),
    })
    expect((await list()).body).toEqual({ conversations: [{ ...conversation, ...(expectedStatus === 409 ? { openPaneId: '%2' } : {}) }] })
    expect(await resume({ provider: 'claude' })).toMatchObject({
      status: expectedStatus,
      body: expectedStatus === 409 ? { error: 'That conversation is already open in pane %2' } : { paneId: '%1' },
    })
    expect(creator.respawnChatPane).toHaveBeenCalledTimes(expectedStatus === 200 ? 1 : 0)
  })

  it.each([
    ['2.1.295', true],
    ['node', true],
    ['zsh', false],
    ['vim', false],
    ['codex', false],
  ] as const)('SessionStart-only with foreground %s is open: %s', async (command, isOpen) => {
    const registry = new AgentStatusRegistry()
    registry.applyClaudeHook('%2', { hook_event_name: 'SessionStart', session_id: ID }, 1, '2.1.295')
    const panes = [{ id: '%1', command: 'node' }, { id: '%2', command }]
    const { list, resume, conversation } = setup({
      conversation: { provider: 'claude' }, panes,
      agentSessions: () => openAgentSessions(registry, panes),
    })
    expect((await list()).body).toEqual({ conversations: [{ ...conversation, ...(isOpen ? { openPaneId: '%2' } : {}) }] })
    expect((await resume({ provider: 'claude' })).status).toBe(isOpen ? 409 : 200)
  })

  it('blocks a duplicate resume after the reservation expires when Claude has only reported SessionStart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const registry = new AgentStatusRegistry()
      const panes = [{ id: '%1', command: 'node' }, { id: '%2', command: '2.1.295' }]
      const { creator, resume } = setup({
        conversation: { provider: 'claude' },
        chats: [chat(), chat({ paneId: '%2' })],
        panes,
        agentSessions: () => openAgentSessions(registry, panes),
      })
      expect(await resume({ paneId: '%2', provider: 'claude' })).toMatchObject({ status: 200 })
      registry.applyClaudeHook('%2', { hook_event_name: 'SessionStart', session_id: ID }, 1, '2.1.295')
      vi.advanceTimersByTime(15_000)

      expect(await resume({ provider: 'claude' })).toMatchObject({
        status: 409, body: { error: 'That conversation is already open in pane %2' },
      })
      expect(creator.respawnChatPane).toHaveBeenCalledTimes(1)
      expect(creator.createPane).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['cursor', ID, ['agent', `--resume=${ID}`]],
    ['opencode', 'ses_ed3f6d576ffeGGkSAFgSk4Snvz', ['opencode', '-s', 'ses_ed3f6d576ffeGGkSAFgSk4Snvz']],
  ] as const)('resumes %s with the TUI argv and indexed cwd, in either placement', async (provider, sessionId, argv) => {
    for (const placement of ['split', 'replace'] as const) {
      const run = vi.fn(async (_args: readonly string[]) => ['$1', 'test', '@1', '0', 'test', '%9', '1', folder, folder].join('\u001f'))
      const resolve = vi.fn(async (name: string) => `/host/bin/${name}`)
      const creator = new TmuxCreator(run, ['-L', 'conversation-test'], undefined, resolve, {})
      const { resume } = setup({ creator, conversation: { provider, sessionId } })
      expect(await resume({ provider, sessionId, placement, cwd: '/untrusted/request' })).toMatchObject({ status: 200, body: { paneId: placement === 'split' ? '%9' : '%1' } })
      const args = run.mock.calls[0]![0]
      expect(args).toContain(placement === 'split' ? 'split-window' : 'respawn-pane')
      expect(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2)).toEqual(['-c', folder])
      expect(args.at(-1)).toBe(agentLaunchPaneCommand([`/host/bin/${argv[0]}`, ...argv.slice(1)], undefined, {}))
      expect(resolve).toHaveBeenCalledWith(argv[0], {})
    }
  })

  it('lists conversations', async () => {
    const { api, conversation } = setup()
    const { fake, result } = response()
    expect(await api.handle(request('GET', '/api/chat-conversations'), fake, new URL('http://x/api/chat-conversations'))).toBe(true)
    expect(result).toMatchObject({ status: 200, body: { conversations: [conversation] } })
  })

  it('enriches only indexed conversations with their live session, group, headline, links and Claude profile', async () => {
    const record: ConversationBriefRecord = { provider: 'claude', id: ID, sessionId: '$1', sessionName: 'vivi', paneOpen: false,
      title: 'Stable picker title', headline: 'Session picker ready', updatedAt: 10, references: [
        { kind: 'url', value: 'https://example.com/preview' },
        { kind: 'issue', value: 'https://example.com/540', label: 'PR #540' },
        { kind: 'deployment', value: 'https://example.com/deploy', label: 'Preview', url: 'https://example.com/custom' },
        { kind: 'feature_flag', value: 'hidden' }, { kind: 'session', value: 'codex resume abcdefgh' },
        { kind: 'build', value: 'build-1' }, { kind: 'release', value: 'v1' },
      ] }
    const { api, conversation } = setup({ conversation: { provider: 'claude', configDir: '/home/me/.claudep' },
      records: [record, { ...record, provider: 'codex', id: 'delegate-not-indexed' }],
      sessions: [{ id: '$1', name: 'vivi' }], groupingMode: 'manual', groups: [{ id: 'g1', name: 'Subscriptions', sessionIds: ['$1'] }] })
    const { fake, result } = response()
    await api.handle(request('GET', '/api/chat-conversations'), fake, new URL('http://x/api/chat-conversations'))
    expect(result).toMatchObject({ status: 200, body: { conversations: [{ ...conversation,
      session: { id: '$1', name: 'vivi', group: 'Subscriptions' }, agentTitle: 'Stable picker title', headline: 'Session picker ready', paneOpen: false, closedAt: 10, profile: 'claudep', refs: [
        { label: 'https://example.com/preview', url: 'https://example.com/preview' },
        { label: 'PR #540', url: 'https://example.com/540' }, { label: 'Preview', url: 'https://example.com/custom' },
      ],
    }] } })
  })

  it.each([undefined, 'repository'] as const)('uses the sidebar repository container label instead of stale manual membership (mode: %s)', async (groupingMode) => {
    const repo = { root: '/repos/commando', name: 'commando', branch: 'feature', isWorktree: true }
    const otherRepo = { root: '/repos/other', name: 'other', branch: 'main', isWorktree: false }
    const { api, conversation } = setup({
      records: [{ provider: 'codex', id: ID, sessionId: '$1', sessionName: 'work', paneOpen: false, references: [], updatedAt: 10 }],
      sessions: [{ id: '$1', name: 'work', windowIds: ['@2', '@1'] }], groupingMode,
      groups: [{ id: 'g1', name: 'Old manual group', sessionIds: ['$1'] }],
      panes: [
        { id: '%1', sessionId: '$1', windowId: '@1', index: 0, repo: otherRepo },
        { id: '%3', sessionId: '$1', windowId: '@2', index: 1, repo: otherRepo },
        { id: '%2', sessionId: '$1', windowId: '@2', index: 0, repo },
      ],
    })
    const { fake, result } = response()
    await api.handle(request('GET', '/api/chat-conversations'), fake, new URL('http://x/api/chat-conversations'))
    expect(result).toMatchObject({ status: 200, body: { conversations: [{ ...conversation, session: { id: '$1', name: 'work', group: 'commando' } }] } })
  })

  it.each([true, false])('uses the sidebar fallback container when the first pane has no repository (other repo panes: %s)', async (hasRepo) => {
    const repo = { root: '/repos/commando', name: 'commando', branch: 'main', isWorktree: false }
    const otherRepo = { root: '/repos/other', name: 'other', branch: 'main', isWorktree: false }
    const { api } = setup({
      records: [{ provider: 'codex', id: ID, sessionId: '$1', sessionName: 'work', paneOpen: false, references: [], updatedAt: 10 }],
      sessions: [{ id: '$1', name: 'work' }],
      groups: [{ id: 'g1', name: 'Old manual group', sessionIds: ['$1'] }],
      panes: [
        { id: '%1', sessionId: '$1', windowId: '@1', index: 0 },
        ...hasRepo ? [
          { id: '%2', sessionId: '$1', windowId: '@1', index: 1, repo: otherRepo },
          { id: '%3', sessionId: '$1', windowId: '@1', index: 2, repo },
          { id: '%4', sessionId: '$1', windowId: '@1', index: 3, repo },
        ] : [],
      ],
    })
    const { fake, result } = response()
    await api.handle(request('GET', '/api/chat-conversations'), fake, new URL('http://x/api/chat-conversations'))
    expect(result).toMatchObject({ status: 200, body: { conversations: [{ session: { id: '$1', name: 'work', group: hasRepo ? 'commando' : 'No repository' } }] } })
  })

  it.each([undefined, 'manual', 'repository'] as const)('resolves labels after tmux renumbers session ids without writing preferences (mode: %s)', async (groupingMode) => {
    const path = join(folder, 'session-tree.json')
    await new SessionPreferenceStore(path).replace({
      version: 1, groupingMode,
      groups: [{ id: 'g1', name: 'Subscriptions', sessionIds: ['$1'] }], ungroupedSessionIds: [],
    }, [{ id: '$1', name: 'vivi' }], '1:1')
    const preferences = new SessionPreferenceStore(path)
    const stored = await readFile(path, 'utf8')
    const before = await stat(path)
    const replace = vi.spyOn(preferences, 'replace')
    const load = vi.spyOn(preferences, 'loadReadOnly')
    const { api } = setup({
      records: [{ provider: 'codex', id: ID, sessionId: '$8', sessionName: 'vivi', paneOpen: false, references: [], updatedAt: 10 }],
      sessions: [{ id: '$8', name: 'vivi' }, { id: '$1', name: 'scratch' }], sessionPreferences: preferences, serverId: '2:2',
      panes: [{ id: '%1', sessionId: '$8', windowId: '@1', index: 0,
        repo: { root: '/repos/commando', name: 'commando', branch: 'main', isWorktree: false } }],
    })
    const { fake, result } = response()
    await api.handle(request('GET', '/api/chat-conversations'), fake, new URL('http://x/api/chat-conversations'))
    expect(result).toMatchObject({ status: 200, body: { conversations: [{ session: { id: '$8', name: 'vivi', group: groupingMode === 'manual' ? 'Subscriptions' : 'commando' } }] } })
    expect(load).toHaveBeenCalledWith([
      { id: '$8', name: 'vivi', windowIds: ['@1'] }, { id: '$1', name: 'scratch', windowIds: ['@1'] },
    ], '2:2')
    expect(replace).not.toHaveBeenCalled()
    expect(await readFile(path, 'utf8')).toBe(stored)
    expect(await stat(path)).toMatchObject({ mtimeMs: before.mtimeMs, ino: before.ino })
  })

  it.each(['manual', 'repository'] as const)('preserves the brief name and omits a group when a live session reused its id in %s mode', async (groupingMode) => {
    const { api, conversation } = setup({
      records: [{ provider: 'codex', id: ID, sessionId: '$1', sessionName: 'old-work', paneOpen: false, references: [], updatedAt: 10 }],
      sessions: [{ id: '$1', name: 'Chat' }], groupingMode, groups: [{ id: 'g1', name: 'Subscriptions', sessionIds: ['$1'] }],
    })
    const { fake, result } = response()
    await api.handle(request('GET', '/api/chat-conversations'), fake, new URL('http://x/api/chat-conversations'))
    expect(result.body).toEqual({ conversations: [{ ...conversation, session: { id: '$1', name: 'old-work' }, paneOpen: false, closedAt: 10, refs: [] }] })
  })

  it.each([undefined, join(homedir(), '.claude')])('omits the default Claude profile (%s) and stale session groups', async (configDir) => {
    const { api, conversation } = setup({ conversation: { provider: 'claude', ...(configDir ? { configDir } : {}) },
      records: [{ provider: 'claude', id: ID, sessionId: '$9', sessionName: 'closed session', paneOpen: false, references: [], updatedAt: 10 }],
      groups: [{ id: 'g1', name: 'Old group', sessionIds: ['$9'] }] })
    const { fake, result } = response()
    await api.handle(request('GET', '/api/chat-conversations'), fake, new URL('http://x/api/chat-conversations'))
    expect(result.body).toEqual({ conversations: [{ ...conversation, session: { id: '$9', name: 'closed session' }, paneOpen: false, closedAt: 10, refs: [] }] })
  })

  it('lists hosted chats as open even when their pane command is not an agent', async () => {
    const { list, conversation } = setup({
      chats: [chat(), chat({ paneId: '%2', provider: 'codex', sessionId: ID })],
      panes: [{ id: '%1', command: 'node' }, { id: '%2', command: 'zsh' }],
    })
    expect((await list()).body).toEqual({ conversations: [{ ...conversation, openPaneId: '%2' }] })
  })

  it('switches the chat pane to the conversation in its own folder, never above the chat\'s permissions', async () => {
    const { creator, resume } = setup()
    expect(await resume({})).toMatchObject({ status: 200, body: { paneId: '%1' } })
    // Claude's acceptEdits ranks with Codex's default (workspace access).
    expect(creator.respawnChatPane).toHaveBeenCalledWith('%1', folder, { provider: 'codex-chat', permissionMode: 'default', resume: ID })
  })

  it('switches a chat pane to a Muse conversation as a Muse chat', async () => {
    const { creator, resume } = setup({ conversation: { provider: 'muse' } })
    expect(await resume({ provider: 'muse' })).toMatchObject({ status: 200, body: { paneId: '%1' } })
    expect(creator.respawnChatPane).toHaveBeenCalledWith('%1', folder, { provider: 'muse-chat', permissionMode: expect.any(String), resume: ID })
  })

  it('resumes a saved Muse chat through the chat host, never above the calling chat', async () => {
    const resumeRecord = { provider: 'muse' as const, command: `env COMMANDO_PORT=4410 /c/scripts/commando-agent muse --permission-mode bypassPermissions --resume ${ID}` }
    const workspace = setup({ conversation: { provider: 'muse' }, chats: [chat({ provider: 'codex', permissionMode: 'default' })], resumeRecord })
    expect(await workspace.resume({ provider: 'muse' })).toMatchObject({ status: 200 })
    expect(workspace.creator.respawnChatPane).toHaveBeenCalledWith('%1', folder, { provider: 'muse-chat', permissionMode: 'default', resume: ID })
    // Muse has no plan mode, so a plan chat can't hand it the saved full access either.
    const plan = setup({ conversation: { provider: 'muse' }, chats: [chat({ provider: 'codex', permissionMode: 'plan' })], resumeRecord })
    expect(await plan.resume({ provider: 'muse' })).toMatchObject({ status: 403 })
    expect(plan.creator.respawnChatPane).not.toHaveBeenCalled()
  })

  it('resumes a Muse conversation from a terminal in the Muse TUI', async () => {
    const { creator, resume } = setup({ conversation: { provider: 'muse' }, chats: [] })
    expect(await resume({ provider: 'muse', placement: 'split' })).toMatchObject({ status: 200 })
    expect(creator.createPane).toHaveBeenCalledWith(expect.objectContaining({ targetId: '%1', cwd: folder }), undefined, `env muse resume ${ID}`)
  })

  it('opens a Claude conversation beside the pane with its own profile, in plan mode from a plan chat', async () => {
    const { creator, resume } = setup({ conversation: { provider: 'claude', configDir: '/home/me/.claudew' }, chats: [chat({ provider: 'codex', permissionMode: 'plan' })] })
    expect(await resume({ provider: 'claude', placement: 'split' })).toMatchObject({ status: 200, body: { paneId: '%9' } })
    expect(creator.createPane).toHaveBeenCalledWith({ targetId: '%1', direction: 'horizontal', placement: 'after', cwd: folder, agent: { provider: 'claude-chat', permissionMode: 'plan', resume: ID, configDir: '/home/me/.claudew' } })
  })

  it('lets only one pane resume a conversation, until its new host has had time to report it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const { creator, resume } = setup({ chats: [chat(), chat({ paneId: '%2', sessionId: 'bbbbbbbb-0000' })] })
      const [first, second] = await Promise.all([resume({}), resume({ paneId: '%2' })])
      expect([first.status, second.status].sort()).toEqual([200, 409])
      expect(await resume({ paneId: '%2' })).toMatchObject({ status: 409, body: { error: 'That conversation is already being opened' } })
      vi.advanceTimersByTime(15_000)
      expect(await resume({ paneId: '%2' })).toMatchObject({ status: 200 })
      expect(creator.respawnChatPane).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses unknown conversations, open conversations and missing folders', async () => {
    expect(await setup().resume({ sessionId: '22222222-0000' })).toMatchObject({ status: 404 })
    const open = setup({ chats: [chat(), chat({ paneId: '%2', provider: 'codex', sessionId: ID })] })
    expect(await open.resume({})).toMatchObject({ status: 409, body: { error: 'That conversation is already open in pane %2' } })
    const gone = setup({ conversation: { cwd: join(folder, 'deleted') } })
    expect(await gone.resume({})).toMatchObject({ status: 409, body: { error: expect.stringContaining('no longer exists') } })
    expect(await setup().resume({ placement: 'elsewhere' })).toMatchObject({ status: 400 })
    expect(open.creator.respawnChatPane).not.toHaveBeenCalled()
  })

  describe('a closed chat whose worktree was deleted', () => {
    const recreate = () => vi.fn(async (worktree: { candidates: string[]; path: string }) => { await mkdir(join(worktree.path, 'web'), { recursive: true }) })

    it('checks its branch out again where it was, then reopens in its folder', async () => {
      await mkdir(join(folder, 'app'))
      const cwd = join(folder, 'app-worktrees', 'feature', 'plan', 'web')
      const restoreWorktree = recreate()
      const { creator, resume } = setup({ conversation: { cwd, branch: 'feature/plan' }, restoreWorktree })
      expect(await resume({})).toMatchObject({ status: 200, body: { paneId: '%1' } })
      expect(restoreWorktree).toHaveBeenCalledWith({ candidates: [join(folder, 'app')], branch: 'feature/plan', path: join(folder, 'app-worktrees', 'feature', 'plan') })
      expect(creator.respawnChatPane).toHaveBeenCalledWith('%1', cwd, expect.anything())
    })

    it('offers main checkouts kept apart from their worktrees, named by other chats in a repo of that name', async () => {
      for (const root of ['code/app', 'oss/app', 'code/other']) await mkdir(join(folder, root), { recursive: true })
      const restoreWorktree = recreate()
      const listed = ['code/other', 'code/app', 'oss/app', 'gone/app'].map((root) => ({ repoRoot: join(folder, root) }))
      const { resume } = setup({ conversation: { cwd: join(folder, 'trees', 'app-worktrees', 'plan'), branch: 'plan' }, listed, restoreWorktree })
      expect((await resume({})).status).toBe(200)
      expect(restoreWorktree).toHaveBeenCalledWith({ candidates: [join(folder, 'code', 'app'), join(folder, 'oss', 'app')], branch: 'plan', path: join(folder, 'trees', 'app-worktrees', 'plan') })
    })

    it('says why when the branch cannot be checked out again', async () => {
      await mkdir(join(folder, 'app'))
      const cwd = join(folder, 'app-worktrees', 'plan')
      const { creator, resume } = setup({ conversation: { cwd, branch: 'plan' }, restoreWorktree: vi.fn(async () => { throw new Error('Branch plan no longer exists') }) })
      expect(await resume({})).toMatchObject({ status: 409, body: { error: `Its folder no longer exists: ${cwd}. Could not check out plan there again: Branch plan no longer exists` } })
      expect(creator.respawnChatPane).not.toHaveBeenCalled()
    })

    it('leaves folders that were not Commando worktrees, or have no branch, as missing', async () => {
      await mkdir(join(folder, 'app'))
      for (const conversation of [{ cwd: join(folder, 'app-worktrees', 'plan') }, { cwd: join(folder, 'scratch', 'plan'), branch: 'plan' }, { cwd: join(folder, 'nowhere-worktrees', 'plan'), branch: 'plan' }]) {
        const restoreWorktree = recreate()
        expect(await setup({ conversation, restoreWorktree }).resume({})).toMatchObject({ status: 409, body: { error: `Its folder no longer exists: ${conversation.cwd}` } })
        expect(restoreWorktree).not.toHaveBeenCalled()
      }
    })
  })

  it.each([
    ['/r/app-worktrees/plan', 'plan', { path: '/r/app-worktrees/plan', repo: 'app', siblingMainRoot: '/r/app' }],
    ['/r/app-worktrees/feature/x/web/src', 'feature/x', { path: '/r/app-worktrees/feature/x', repo: 'app', siblingMainRoot: '/r/app' }],
    ['/r/app-worktrees/feature/x', 'x', undefined],
    ['/r/-worktrees/plan', 'plan', undefined],
    ['/r/app/plan', 'plan', undefined],
  ] as const)('locates the deleted worktree of %s on %s', (folderPath, branch, expected) => {
    expect(deletedWorktreeLocation(folderPath, branch)).toEqual(expected)
  })

  it.each(['claude', 'codex', 'muse', 'cursor', 'opencode'] as const)('refuses a hook-reported %s conversation in another live pane after the reservation expires', async (provider) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const sessionId = provider === 'opencode' ? 'ses_session123' : ID
      const agentSessions: AgentStatus[] = []
      const { creator, resume } = setup({ conversation: { provider, sessionId }, chats: [chat(), chat({ paneId: '%2' })], agentSessions })
      expect(await resume({ paneId: '%2', provider, sessionId })).toMatchObject({ status: 200 })
      agentSessions.push({ paneId: '%2', provider, agentSessionId: sessionId, source: 'hook', status: 'done', summary: '', confidence: 'high', reason: 'Hook report', updatedAt: Date.now() })
      vi.advanceTimersByTime(15_000)
      expect(await resume({ provider, sessionId })).toMatchObject({ status: 409, body: { error: 'That conversation is already open in pane %2' } })
      expect(creator.respawnChatPane).toHaveBeenCalledTimes(1)
      expect(creator.createPane).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['claude', 'codex', 'muse', 'cursor', 'opencode'] as const)('refuses a hook-reported %s conversation for every placement, including without a requester', async (provider) => {
    const sessionId = provider === 'opencode' ? 'ses_session123' : ID
    for (const input of [{ placement: 'replace' }, { placement: 'split' }, { placement: 'session' }, { placement: 'session', paneId: undefined }]) {
      const status: AgentStatus = { paneId: '%2', provider, agentSessionId: sessionId, source: 'hook', status: 'done', summary: '', confidence: 'high', reason: 'Hook report', updatedAt: Date.now() }
      const { creator, resume } = setup({ conversation: { provider, sessionId, session: { id: '$7', name: 'original' } }, agentSessions: [status] })
      expect(await resume({ provider, sessionId, ...input })).toMatchObject({ status: 409, body: { error: 'That conversation is already open in pane %2' } })
      expect(creator.respawnChatPane).not.toHaveBeenCalled()
      expect(creator.createPane).not.toHaveBeenCalled()
      expect(creator.createWindow).not.toHaveBeenCalled()
      expect(creator.createSession).not.toHaveBeenCalled()
    }
  })

  it('does not treat a hook status in a dead remain-on-exit pane as open', async () => {
    const status: AgentStatus = { paneId: '%2', provider: 'codex', agentSessionId: ID, source: 'hook', status: 'done', summary: '', confidence: 'high', reason: 'Hook report', updatedAt: Date.now() }
    const { resume } = setup({ agentSessions: [status], panes: [{ id: '%1', command: 'zsh' }, { id: '%2', command: 'codex', dead: true } as never] })
    expect(await resume({})).toMatchObject({ status: 200 })
  })

  it.each([
    { source: 'process' },
    { source: 'heuristic' },
    { paneId: '%99' },
    { provider: 'cursor' },
    { agentSessionId: 'bbbbbbbb-0000' },
  ] as const)('does not block resume for an unverified, closed or different agent session: %j', async (overrides) => {
    const status: AgentStatus = { paneId: '%2', provider: 'codex', agentSessionId: ID, source: 'hook', status: 'done', summary: '', confidence: 'high', reason: 'Hook report', updatedAt: Date.now(), ...overrides }
    const { resume, list, conversation } = setup({ agentSessions: [status] })
    expect((await list()).body).toEqual({ conversations: [conversation] })
    expect(await resume({})).toMatchObject({ status: 200 })
  })
})

describe('resume placement and launch selection', () => {
  it.each([
    ['chat', false, true, 'replace', 'respawnChatPane'],
    ['chat split', false, true, 'split', 'createPane'],
    ['empty', true, false, 'replace', 'respawnChatPane'],
    ['empty split', true, false, 'split', 'createPane'],
    ['terminal', false, false, 'replace', 'createPane'],
    ['terminal split', false, false, 'split', 'createPane'],
  ] as const)('%s follows safe placement', async (_name, empty, isChat, placement, method) => {
    const { resume, creator } = setup({ empty, chats: isChat ? [chat()] : [] })
    expect(await resume({ placement })).toMatchObject({ status: 200 })
    expect(creator[method]).toHaveBeenCalledOnce()
    if (method === 'createPane') expect(creator.respawnChatPane).not.toHaveBeenCalled()
  })

  it.each([true, false])('opens in its original session (exists: %s), without a requester', async (exists) => {
    const { resume, creator } = setup({
      records: [{ provider: 'codex', id: ID, sessionId: '$7', sessionName: 'original', paneOpen: false, references: [], updatedAt: 1 }],
      sessions: exists ? [{ id: '$7', name: 'original' }] : [],
    })
    expect(await resume({ paneId: undefined, placement: 'session', session: { id: '$9', name: 'untrusted' } })).toMatchObject({ status: 200, body: { paneId: exists ? '%10' : '%11' } })
    if (exists) expect(creator.createWindow).toHaveBeenCalledWith({ sessionId: '$7', cwd: folder }, `env codex resume ${ID}`)
    else expect(creator.createSession).toHaveBeenCalledWith({ name: 'original', cwd: folder }, `env codex resume ${ID}`)
    expect(creator.createPane).not.toHaveBeenCalled()
    expect(creator.respawnChatPane).not.toHaveBeenCalled()
  })

  it.each([false, true])('opens a window in the session with the recorded name after tmux renumbers it (old id reused: %s)', async (reused) => {
    for (const paneId of ['%1', undefined]) {
      const { resume, creator } = setup({
        records: [{ provider: 'codex', id: ID, sessionId: '$7', sessionName: 'original', paneOpen: false, references: [], updatedAt: 1 }],
        sessions: [{ id: '$8', name: 'original-copy' }, { id: '$9', name: 'original' }, ...reused ? [{ id: '$7', name: 'unrelated' }] : []],
        chats: [],
      })
      expect(await resume({ paneId, placement: 'session' })).toMatchObject({ status: 200, body: { paneId: '%10' } })
      expect(creator.createWindow).toHaveBeenCalledWith({ sessionId: '$9', cwd: folder }, `env codex resume ${ID}`)
      expect(creator.createSession).not.toHaveBeenCalled()
      expect(creator.createPane).not.toHaveBeenCalled()
      expect(creator.respawnChatPane).not.toHaveBeenCalled()
    }
  })

  it.each(['brief', 'index'] as const)('creates the recorded session when its id was reused by an unrelated session (source: %s)', async (source) => {
    const { resume, creator } = setup({
      ...(source === 'brief'
        ? { records: [{ provider: 'codex' as const, id: ID, sessionId: '$3', sessionName: 'api', paneOpen: false, references: [], updatedAt: 1 }] }
        : { conversation: { session: { id: '$3', name: 'api' } } }),
      sessions: [{ id: '$3', name: 'web' }],
    })
    expect(await resume({ paneId: undefined, placement: 'session' })).toMatchObject({ status: 200, body: { paneId: '%11' } })
    expect(creator.createSession).toHaveBeenCalledWith({ name: 'api', cwd: folder }, `env codex resume ${ID}`)
    expect(creator.createWindow).not.toHaveBeenCalled()
    expect(creator.createPane).not.toHaveBeenCalled()
    expect(creator.respawnChatPane).not.toHaveBeenCalled()
  })

  it('uses the recorded id when no session name was recorded', async () => {
    const { resume, creator } = setup({
      conversation: { session: { id: '$3', name: '' } },
      sessions: [{ id: '$3', name: 'web' }],
    })
    expect(await resume({ paneId: undefined, placement: 'session' })).toMatchObject({ status: 200, body: { paneId: '%10' } })
    expect(creator.createWindow).toHaveBeenCalledWith({ sessionId: '$3', cwd: folder }, `env codex resume ${ID}`)
    expect(creator.createSession).not.toHaveBeenCalled()
  })

  it('creates a session when no exact live name matches', async () => {
    const { resume, creator } = setup({
      conversation: { session: { id: '$7', name: 'original' } },
      sessions: [{ id: '$8', name: 'original-copy' }, { id: '$9', name: 'Original' }],
    })
    expect(await resume({ paneId: undefined, placement: 'session' })).toMatchObject({ status: 200, body: { paneId: '%11' } })
    expect(creator.createSession).toHaveBeenCalledWith({ name: 'original', cwd: folder }, `env codex resume ${ID}`)
    expect(creator.createWindow).not.toHaveBeenCalled()
  })

  it('falls back to a split when the conversation has no session, including without a requester', async () => {
    for (const paneId of ['%1', undefined]) {
      const { resume, creator } = setup()
      expect(await resume({ paneId, placement: 'session' })).toMatchObject({ status: 200, body: { paneId: '%9' } })
      expect(creator.createPane).toHaveBeenCalledWith(expect.objectContaining({ targetId: '%1', cwd: folder }), ...(paneId ? [] : [undefined, `env codex resume ${ID}`]))
    }
  })

  it('reuses the recorded TUI command verbatim from a chat or terminal, ignoring request commands', async () => {
    const command = `env CLAUDE_CONFIG_DIR='/home/me/.claudep' claude --dangerously-skip-permissions --resume ${ID}`
    for (const chats of [[chat()], []]) {
      const { resume, creator } = setup({ chats, resumeRecord: { command }, conversation: { provider: 'claude' } })
      expect(await resume({ provider: 'claude', placement: 'split', command: 'echo untrusted' })).toMatchObject({ status: 200 })
      expect(creator.createPane).toHaveBeenCalledWith({ targetId: '%1', direction: 'horizontal', placement: 'after', cwd: folder }, undefined, command)
    }
  })

  it.each([
    `/checkout/scripts/commando-agent claude --resume ${ID}`,
    `env COMMANDO_PORT=4410 '/checkout with spaces/scripts/commando-agent' codex --resume ${ID}`,
    '$COMMANDO_CHAT_RESUME',
    '${COMMANDO_CHAT_RESUME}',
  ])('recognises saved chat command %s, and uses indexed profile and inherited permissions', async (command) => {
    const { resume, creator } = setup({ conversation: { provider: 'claude', configDir: join(homedir(), '.claudep') }, resumeRecord: { command }, chats: [chat({ permissionMode: 'plan' })] })
    expect(await resume({ provider: 'claude', command: 'echo untrusted' })).toMatchObject({ status: 200 })
    expect(creator.respawnChatPane).toHaveBeenCalledWith('%1', folder, { provider: 'claude-chat', resume: ID, configDir: join(homedir(), '.claudep'), permissionMode: 'plan' })
  })

  it.each(['claude', 'codex', 'muse'] as const)('resumes builder-generated %s chats with server-owned settings in a renumbered session', async (provider) => {
    const launcher = "/checkout with spaces/O'Brien/scripts/commando-agent"
    const flags = ['--permission-mode', 'bypassPermissions']
    const daemonEnv = { COMMANDO_PORT: '4410' }
    const commands = [
      buildChatResumeCommand(ID, launcher, { args: ['node', '/c/server/agent-host/main.ts', provider, ...flags], env: {} }, daemonEnv),
      buildChatReturnCommand(ID, launcher, flags, daemonEnv, provider),
    ]
    for (const command of commands) {
      expect(command).not.toBeNull()
      const { resume, creator } = setup({
        conversation: { provider, session: { id: '$7', name: 'original' } },
        sessions: [{ id: '$9', name: 'original' }],
        resumeRecord: { command: command! }, chats: [],
      })
      expect(await resume({ provider, paneId: undefined, placement: 'session' })).toMatchObject({ status: 200, body: { paneId: '%10' } })
      expect(creator.createWindow).toHaveBeenCalledWith({ sessionId: '$9', cwd: folder, agent: { provider: `${provider}-chat`, resume: ID, permissionMode: 'default' } })
      expect(creator.createSession).not.toHaveBeenCalled()
    }
  })

  it.each(['replace', 'split', 'session'] as const)('resumes Muse as a chat with capped permissions for %s', async (placement) => {
    const { resume, creator } = setup({ conversation: { provider: 'muse' }, chats: [chat({ permissionMode: 'acceptEdits' })] })
    expect(await resume({ provider: 'muse', placement })).toMatchObject({ status: 200 })
    const agent = { provider: 'muse-chat', resume: ID, permissionMode: 'default' }
    if (placement === 'replace') expect(creator.respawnChatPane).toHaveBeenCalledWith('%1', folder, agent)
    else expect(creator.createPane).toHaveBeenCalledWith(expect.objectContaining({ agent }))
  })

  it.each(['plan', 'default'] as const)('refuses to raise a Claude %s chat to Muse sandbox access', async (permissionMode) => {
    const { resume, creator } = setup({ conversation: { provider: 'muse' }, chats: [chat({ permissionMode })] })
    expect(await resume({ provider: 'muse' })).toMatchObject({ status: 403 })
    expect(creator.respawnChatPane).not.toHaveBeenCalled()
    expect(creator.createPane).not.toHaveBeenCalled()
  })

  it('resumes a Muse TUI from a terminal without a saved command', async () => {
    const { resume, creator } = setup({ conversation: { provider: 'muse' }, chats: [], empty: true })
    expect(await resume({ provider: 'muse' })).toMatchObject({ status: 200 })
    expect(creator.respawnChatPane).toHaveBeenCalledWith('%1', folder, undefined, `env muse resume ${ID}`)
  })

  describe('a terminal pane back at its shell', () => {
    const shellPane = { id: '%1', targetId: 'target-1', command: 'zsh', path: '/elsewhere' }
    const command = `env CLAUDE_CONFIG_DIR=/Users/me/.claudew claude --resume ${ID}`

    it('takes a TUI conversation in place, in its own folder, so the pane keeps its board', async () => {
      const { resume, creator, resumeInPane } = setup({ chats: [], panes: [shellPane], serverId: '1:2', conversation: { provider: 'claude' }, resumeRecord: { command } })
      expect(await resume({ provider: 'claude' })).toMatchObject({ status: 200, body: { paneId: '%1' } })
      expect(resumeInPane).toHaveBeenCalledWith('target-1', { provider: 'claude', sessionId: ID, path: folder, command }, '1:2')
      expect(creator.respawnChatPane).not.toHaveBeenCalled()
      expect(creator.createPane).not.toHaveBeenCalled()
    })

    it.each([
      ['cursor', `env agent --resume=${ID}`],
      ['opencode', `env opencode -s ${ID}`],
    ] as const)('takes a %s conversation without a saved command in place too', async (provider, typed) => {
      const { resume, creator, resumeInPane } = setup({ chats: [], panes: [shellPane], serverId: '1:2', conversation: { provider } })
      expect(await resume({ provider })).toMatchObject({ status: 200, body: { paneId: '%1' } })
      expect(resumeInPane).toHaveBeenCalledWith('target-1', { provider, sessionId: ID, path: folder, command: typed }, '1:2')
      expect(creator.createPane).not.toHaveBeenCalled()
    })

    it('reports why the pane cannot take it', async () => {
      const { resume } = setup({ chats: [], panes: [shellPane], serverId: '1:2', conversation: { provider: 'claude' }, resumeRecord: { command },
        resumeInPane: () => { throw new Error('This pane is already resuming a conversation') } })
      expect(await resume({ provider: 'claude' })).toMatchObject({ status: 409, body: { error: 'This pane is already resuming a conversation' } })
    })

    it('still opens beside a pane that runs something', async () => {
      const { resume, creator, resumeInPane } = setup({ chats: [], panes: [{ ...shellPane, command: 'vim' }], serverId: '1:2', conversation: { provider: 'claude' }, resumeRecord: { command } })
      expect(await resume({ provider: 'claude' })).toMatchObject({ status: 200 })
      expect(resumeInPane).not.toHaveBeenCalled()
      expect(creator.createPane).toHaveBeenCalled()
    })
  })

  it('resumes a saved chat from outside a chat with default permissions', async () => {
    const { resume, creator } = setup({ chats: [], resumeRecord: { command: `commando-agent codex --resume ${ID}` } })
    expect(await resume({})).toMatchObject({ status: 200 })
    expect(creator.createPane).toHaveBeenCalledWith(expect.objectContaining({ agent: { provider: 'codex-chat', resume: ID, permissionMode: 'default' } }))
  })

  it.each(['claude', 'codex'] as const)('builds a profiled %s TUI without a record from a terminal or empty pane', async (provider) => {
    for (const empty of [false, true]) {
      const { resume, creator } = setup({ chats: [], empty, conversation: { provider, configDir: '/home/me/profile with spaces' } })
      expect(await resume({ provider })).toMatchObject({ status: 200 })
      const command = provider === 'claude'
        ? `env 'CLAUDE_CONFIG_DIR=/home/me/profile with spaces' claude --resume ${ID}`
        : `env 'CODEX_HOME=/home/me/profile with spaces' codex resume ${ID}`
      if (empty) expect(creator.respawnChatPane).toHaveBeenCalledWith('%1', folder, undefined, command)
      else expect(creator.createPane).toHaveBeenCalledWith(expect.objectContaining({ cwd: folder }), undefined, command)
    }
  })

  it('requires a valid requester outside session placement and still reserves session launches', async () => {
    const { resume, creator } = setup({ conversation: { session: { id: '$7', name: 'original' } }, sessions: [{ id: '$7', name: 'original' }] })
    expect(await resume({ paneId: undefined })).toMatchObject({ status: 400 })
    expect(await resume({ paneId: 'bad', placement: 'session' })).toMatchObject({ status: 400 })
    const results = await Promise.all([resume({ paneId: undefined, placement: 'session' }), resume({ paneId: undefined, placement: 'session' })])
    expect(results.map((result) => result.status).sort()).toEqual([200, 409])
    expect(creator.createWindow).toHaveBeenCalledOnce()
  })
})


it.each(['replace', 'split'] as const)('reopens a Cursor agent via %s with inherited sandbox access and no Claude profile', async (placement) => {
  const sessionId = 'agent-11111111-2222-3333-4444-555555555555'
  const { creator, resume } = setup({ conversation: { provider: 'cursor', sessionId, configDir: '/ignored' } })
  expect(await resume({ provider: 'cursor', sessionId, placement })).toMatchObject({ status: 200 })
  const agent = { provider: 'cursor-chat', permissionMode: 'default', resume: sessionId }
  if (placement === 'replace') expect(creator.respawnChatPane).toHaveBeenCalledWith('%1', folder, agent)
  else expect(creator.createPane).toHaveBeenCalledWith(expect.objectContaining({ agent }))
})

it('rejects a Cursor conversation already open in another pane', async () => {
  const sessionId = 'agent-11111111-2222-3333-4444-555555555555'
  const { resume } = setup({ conversation: { provider: 'cursor', sessionId }, chats: [chat(), chat({ paneId: '%2', provider: 'cursor', sessionId })] })
  expect(await resume({ provider: 'cursor', sessionId })).toMatchObject({ status: 409, body: { error: 'That conversation is already open in pane %2' } })
})


it('reopens DeepSeek as a chat with inherited permissions, never as a Claude or Codex TUI', async () => {
  const { creator, resume } = setup({ conversation: { provider: 'deepseek', configDir: '/home/.commando/deepseek' }, chats: [] })
  expect(await resume({ provider: 'deepseek', placement: 'split' })).toMatchObject({ status: 200 })
  expect(creator.createPane).toHaveBeenCalledWith(expect.objectContaining({ agent: { provider: 'deepseek-chat', permissionMode: 'default', resume: ID } }))
})

it('reopens a GPT chat on the Claude profile its transcript is in', async () => {
  const { creator, resume } = setup({ conversation: { provider: 'gpt', configDir: '/home/.claudew' }, chats: [] })
  expect(await resume({ provider: 'gpt', placement: 'split' })).toMatchObject({ status: 200 })
  expect(creator.createPane).toHaveBeenCalledWith(expect.objectContaining({ agent: { provider: 'gpt-chat', permissionMode: 'default', resume: ID, configDir: '/home/.claudew' } }))
})

it('never opens a GPT chat twice, even listed as a Claude one', async () => {
  const { resume } = setup({ conversation: { provider: 'claude' }, chats: [chat(), chat({ paneId: '%2', provider: 'gpt', sessionId: ID })] })
  expect(await resume({ provider: 'claude' })).toMatchObject({ status: 409, body: { error: 'That conversation is already open in pane %2' } })
})
