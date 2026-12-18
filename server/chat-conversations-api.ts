import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isChatProvider, isCodexHomePath, parseAsideKey, type ChatSessionInfo } from '../shared/agent-chat.js'
import {
  CHAT_CONVERSATION_ROUTES,
  chatConversationKey,
  isChatConversationSessionId,
  isChatConversationProvider,
  type ChatConversation,
  type ChatConversationPlacement,
  type ChatConversationProvider,
} from '../shared/chat-conversations.js'
import type { AgentStatus, CommandoSnapshot } from '../shared/protocol.js'
import { repositoryContainers } from '../shared/session-repositories.js'
import { chatLaunchProvider, chatPermissionModes, chatUsesClaudeProfile, type SessionAgentLaunch } from '../shared/tmux-create.js'
import { inheritedChatPermissionMode } from './agent-chats-api.js'
import type { ChatConversationIndex } from './chat-conversations.js'
import { buildResumeCommand, isChatResumeCommand, isShellCommand, retargetChatResumeCommand } from './agent-resume-command.js'
import type { AgentResumeService } from './agent-resume.js'
import { listClaudeProfiles, type TmuxCreator } from './tmux-create.js'
import { claudeConfigDirOf, findClaudeConversationDir } from './agent-host/claude-profile-move.js'
import type { SessionBriefStore } from './session-briefs.js'
import type { SessionPreferenceStore } from './session-preferences.js'

const MAX_BODY_BYTES = 4 * 1024
/** How long a resumed conversation stays reserved after launch, until its new host registers. */
const REGISTER_GRACE_MS = 15_000

type Dependencies = {
  index: Pick<ChatConversationIndex, 'list' | 'find'>
  snapshot: () => CommandoSnapshot
  briefs: Pick<SessionBriefStore, 'conversationRecords'>
  sessionPreferences: Pick<SessionPreferenceStore, 'loadReadOnly'>
  /** The tmux server the snapshot's sessions belong to. */
  serverId?: () => string | null
  /** The chat a pane runs, if it is a chat pane. */
  chatSession: (paneId: string) => ChatSessionInfo | undefined
  /** All chats, including asides, to keep two hosts off one conversation. */
  chatSessions: () => ChatSessionInfo[]
  /** Saved and live aside session ids, hidden only from the picker. */
  asideSessionIds: () => ReadonlySet<string> | Promise<ReadonlySet<string>>
  /** Open hook conversations matching their pane's current process; excludes retained completions. */
  agentSessions: () => AgentStatus[]
  creator: Pick<TmuxCreator, 'createPane' | 'respawnChatPane' | 'createWindow' | 'createSession'>
  resumes: Pick<AgentResumeService, 'findConversation' | 'resumeInPane'>
  beforePaneCreated: (paneId: string) => Promise<void>
  refreshSnapshot: () => Promise<unknown>
  /** The Claude profile folder holding a conversation, `first` checked first; undefined when none does. */
  claudeConversationDir?: (sessionId: string, first: string) => Promise<string | undefined>
  /** Checks an existing branch out again as a worktree at `path`, from whichever candidate main checkout it came from; rejects if it can't. */
  restoreWorktree?: (worktree: { candidates: string[]; branch: string; path: string }) => Promise<void>
}

const WORKTREES_SUFFIX = '-worktrees'

const isDirectory = (path: string) => stat(path).then((info) => info.isDirectory(), () => false)

/**
 * Where a deleted Commando worktree lived, from its folder and branch: worktrees are
 * created at `<parent>/<repo>-worktrees/<branch>`, and `folder` may be inside one.
 */
export function deletedWorktreeLocation(folder: string, branch: string): { path: string; repo: string; siblingMainRoot: string } | undefined {
  for (let path = folder; path !== dirname(path); path = dirname(path)) {
    if (!path.endsWith(`/${branch}`)) continue
    const container = path.slice(0, -(branch.length + 1))
    const name = basename(container)
    if (name.length > WORKTREES_SUFFIX.length && name.endsWith(WORKTREES_SUFFIX)) {
      return { path, repo: name.slice(0, -WORKTREES_SUFFIX.length), siblingMainRoot: container.slice(0, -WORKTREES_SUFFIX.length) }
    }
  }
  return undefined
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(body)
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';', 1)[0]?.trim() !== 'application/json') throw new HttpError(400, 'Content-Type must be application/json')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > MAX_BODY_BYTES) throw new HttpError(413, 'Request body is too large')
    chunks.push(buffer)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // Reported below.
  }
  throw new HttpError(400, 'Request body must be a JSON object')
}

/**
 * The chat's ⌘P picker: lists past conversations, and resumes one as a chat or TUI,
 * in the asking chat's pane or in a new pane beside it. A resumed chat gets
 * the asking chat's permission mode, never more.
 */
export class ChatConversationsApi {
  /** Panes switching now. */
  private readonly busy = new Set<string>()
  /** Conversations being resumed, or just resumed and not yet reported by their host. */
  private readonly reserved = new Set<string>()

  constructor(private readonly dependencies: Dependencies) {}

  private async claudeConversationDir(sessionId: string, first: string): Promise<string | undefined> {
    if (this.dependencies.claudeConversationDir) return this.dependencies.claudeConversationDir(sessionId, first)
    // On disk, not the index: its cache can still name the folder a switch moved the transcript out of.
    return findClaudeConversationDir(sessionId, first, (await listClaudeProfiles()).map((profile) => profile.configDir))
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== CHAT_CONVERSATION_ROUTES.list && url.pathname !== CHAT_CONVERSATION_ROUTES.resume) return false
    try {
      if (url.pathname === CHAT_CONVERSATION_ROUTES.list) {
        if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed')
        json(response, 200, { conversations: await this.list() })
        return true
      }
      if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed')
      json(response, 200, await this.resume(await body(request)))
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (status === 405) response.setHeader('Allow', url.pathname === CHAT_CONVERSATION_ROUTES.list ? 'GET' : 'POST')
      json(response, status, { error: status === 500 ? 'Could not resume the conversation' : (error as Error).message })
      if (status === 500) console.warn('[commando] Chat conversation resume failed', error)
    }
    return true
  }

  private openConversationPanes(snapshot: CommandoSnapshot): Map<string, string> {
    const open = new Map<string, string>()
    for (const session of this.dependencies.chatSessions()) {
      if (!session.sessionId) continue
      const key = chatConversationKey(session.provider, session.sessionId)
      if (!open.has(key)) open.set(key, parseAsideKey(session.paneId)?.paneId ?? session.paneId)
    }
    for (const status of this.dependencies.agentSessions()) {
      if (status.source !== 'hook' || status.provider === 'unknown' || !status.agentSessionId || !snapshot.panes.some((pane) => pane.id === status.paneId && !pane.dead)) continue
      const key = chatConversationKey(status.provider, status.agentSessionId)
      if (!open.has(key)) open.set(key, status.paneId)
    }
    return open
  }

  private async list(): Promise<ChatConversation[]> {
    const snapshot = this.dependencies.snapshot()
    const [conversations, preferences, asideIds] = await Promise.all([
      this.dependencies.index.list(),
      this.dependencies.sessionPreferences.loadReadOnly(snapshot.sessions, this.dependencies.serverId?.()),
      this.dependencies.asideSessionIds(),
    ])
    const records = new Map(this.dependencies.briefs.conversationRecords()
      .flatMap((record) => isChatConversationProvider(record.provider) ? [[chatConversationKey(record.provider, record.id), record] as const] : []))
    const sessions = new Map(snapshot.sessions.map((session) => [session.id, session]))
    const groups = preferences.groupingMode === 'manual'
      ? preferences.groups : repositoryContainers(preferences, snapshot.sessions, snapshot.panes)
    const open = this.openConversationPanes(snapshot)
    return conversations.filter((conversation) => !asideIds.has(conversation.sessionId)).map((conversation) => {
      const openPaneId = open.get(chatConversationKey(conversation.provider, conversation.sessionId))
      const brief = records.get(chatConversationKey(conversation.provider, conversation.sessionId))
      const session = brief ? sessions.get(brief.sessionId) : undefined
      const group = session && session.name === brief?.sessionName
        ? groups.find((group) => group.sessionIds.includes(session.id))?.name : undefined
      const profile = conversation.provider === 'claude' && conversation.configDir && resolve(conversation.configDir) !== join(homedir(), '.claude')
        ? basename(conversation.configDir).replace(/^\./, '') : undefined
      return {
        ...conversation,
        ...(openPaneId ? { openPaneId } : {}),
        ...(profile ? { profile } : {}),
        ...(brief ? {
          session: { id: brief.sessionId, name: brief.sessionName, ...(group ? { group } : {}) },
          ...(brief.title ? { agentTitle: brief.title } : {}),
          ...(brief.headline ? { headline: brief.headline } : {}),
          refs: brief.references.filter((reference) => reference.kind === 'url' || reference.kind === 'issue' || reference.kind === 'deployment')
            .map((reference) => ({ label: reference.label ?? reference.value, url: reference.url ?? reference.value })),
          paneOpen: brief.paneOpen,
          ...(brief.paneOpen ? {} : { closedAt: brief.closedAt ?? brief.updatedAt }),
        } : {}),
      }
    })
  }

  /** Aside ownership has already been released by the host. Never infer cwd from a picker/index. */
  async promoteAside(main: ChatSessionInfo, sessionId: string): Promise<{ paneId: string }> {
    const key = chatConversationKey(main.provider, sessionId)
    if (this.reserved.has(key)) throw new HttpError(409, 'That conversation is already being opened')
    const open = this.openConversationPanes(this.dependencies.snapshot()).get(key)
    if (open) return { paneId: open }
    this.reserved.add(key)
    let launched = false
    try {
      const provider = chatLaunchProvider(main.provider)
      const permissionMode = inheritedChatPermissionMode(main, provider)
      // A promoted aside stays in its profile when Main moves to another, so resume it from wherever its transcript is.
      const mainDir = main.provider === 'claude' ? claudeConfigDirOf(main.configDir) : undefined
      const found = mainDir ? await this.claudeConversationDir(sessionId, mainDir).catch(() => undefined) : undefined
      const elsewhere = found && found !== mainDir ? found : undefined
      const configDir = elsewhere ?? main.configDir
      // A Codex thread's rollout lives under its chat's CODEX_HOME, so it resumes there.
      const codexHome = provider === 'codex-chat' && isCodexHomePath(main.codexHome) ? main.codexHome : undefined
      const agent: SessionAgentLaunch = {
        provider, permissionMode, resume: sessionId,
        ...(configDir ? { configDir } : {}),
        ...(codexHome ? { codexHome } : {}),
        ...(main.selectedModel ? { model: main.selectedModel } : {}),
        ...(main.fast ? { fast: true } : {}),
        ...(provider === 'muse-chat' && permissionMode === 'bypassPermissions' ? { fullAccess: true } : {}),
      }
      const command = main.resumeCommand ? retargetChatResumeCommand(main.resumeCommand, main.provider, sessionId, {
        permissionMode, model: main.selectedModel, effort: main.effort, fast: main.fast,
        bypassAllowed: main.bypassAllowed, prePlanPermissionMode: main.prePlanPermissionMode,
        ...(elsewhere ? { configDir: elsewhere } : {}),
        ...(codexHome ? { codexHome } : {}),
      }) ?? undefined : undefined
      return await this.launch(main.paneId, main.cwd, command ? undefined : agent, command, 'split', undefined, () => { launched = true })
    } finally {
      if (launched) setTimeout(() => this.reserved.delete(key), REGISTER_GRACE_MS).unref()
      else this.reserved.delete(key)
    }
  }

  private async resume(input: Record<string, unknown>): Promise<{ paneId: string }> {
    const { provider, sessionId, placement } = input
    if (input.paneId !== undefined && (typeof input.paneId !== 'string' || !/^%\d+$/.test(input.paneId))) throw new HttpError(400, 'paneId must be a tmux pane id')
    if (input.paneId === undefined && placement !== 'session') throw new HttpError(400, 'paneId is required outside session placement')
    if (!isChatConversationProvider(provider)) throw new HttpError(400, 'Unsupported conversation provider')
    if (!isChatConversationSessionId(sessionId)) throw new HttpError(400, 'Invalid conversation id')
    if (provider === 'cursor' && sessionId.startsWith('bc-')) throw new HttpError(409, 'Open Cursor cloud agents from the Cloud area')
    if (placement !== 'replace' && placement !== 'split' && placement !== 'session') throw new HttpError(400, 'placement must be replace, split or session')
    const snapshot = this.dependencies.snapshot()
    const paneId = input.paneId as string | undefined
    const pane = paneId ? snapshot.panes.find((entry) => entry.id === paneId) : undefined
    if (paneId && !pane) throw new HttpError(404, 'That pane no longer exists')
    const chat = paneId ? this.dependencies.chatSession(paneId) : undefined
    const openPaneId = this.openConversationPanes(snapshot).get(chatConversationKey(provider, sessionId))
    if (openPaneId) throw new HttpError(409, openPaneId === paneId ? 'This chat is already on that conversation' : `That conversation is already open in pane ${openPaneId}`)
    // Claimed before anything awaits, so two panes can't both resume one conversation.
    const key = chatConversationKey(provider, sessionId)
    if (this.reserved.has(key)) throw new HttpError(409, 'That conversation is already being opened')
    if (paneId && this.busy.has(paneId)) throw new HttpError(409, 'This pane is already switching')
    this.reserved.add(key)
    if (paneId) this.busy.add(paneId)
    let launched = false
    try {
      // Only a conversation the daemon listed: its folder and profile come from the transcript, not the request.
      const conversation = await this.dependencies.index.find(provider as ChatConversationProvider, sessionId)
      if (!conversation) throw new HttpError(404, 'That conversation was not found')
      if (!(await isDirectory(conversation.cwd))) await this.restoreFolder(conversation)
      const record = this.dependencies.resumes.findConversation(provider, sessionId)
      // Cursor SDK chats (`agent-…`) have their own store: they resume as a Cursor chat, never in the CLI.
      const cursorChat = provider === 'cursor' && sessionId.startsWith('agent-')
      const isTui = provider !== 'deepseek' && provider !== 'gpt' && !cursorChat && (provider === 'cursor' || provider === 'opencode'
        || (record ? !isChatResumeCommand(record.command) : !chat))
      let agent: SessionAgentLaunch | undefined
      let command: string | undefined
      if (isTui && record) command = record.command
      else if (isTui && (provider === 'cursor' || provider === 'opencode')) agent = { provider, resume: sessionId }
      else if (isTui && isChatProvider(provider)) {
        const env = conversation.configDir ? { [provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: conversation.configDir } : {}
        command = buildResumeCommand(provider, sessionId, { args: [provider], env }) ?? undefined
        if (!command) throw new HttpError(409, 'Could not build a resume command')
      } else {
        const agentProvider = chatLaunchProvider(provider)
        // Without a calling chat, a resumed chat starts as a new one would.
        const permissionMode = chat ? inheritedChatPermissionMode(chat, agentProvider) : agentProvider === 'cursor-chat' ? 'bypassPermissions' : 'default'
        if (!chatPermissionModes(agentProvider).some((mode) => mode.value === permissionMode)) {
          throw new HttpError(403, `${agentProvider} has no permission mode as restricted as this chat`)
        }
        agent = {
          provider: agentProvider,
          permissionMode,
          resume: sessionId,
          ...(conversation.configDir && chatUsesClaudeProfile(agentProvider) ? { configDir: conversation.configDir } : {}),
        }
      }
      // Session ownership is daemon metadata, never supplied by the requester.
      const brief = this.dependencies.briefs.conversationRecords().find((entry) => isChatConversationProvider(entry.provider) && chatConversationKey(entry.provider, entry.id) === key)
      const session = brief ? { id: brief.sessionId, name: brief.sessionName } : conversation.session
      // A terminal pane back at its shell takes the conversation in place, typed like a restored
      // pane's resume (from the conversation's folder), so the pane keeps its worklog, board and pull requests.
      // A TUI launched from its arguments (Cursor, OpenCode without a record) is typed the same way.
      // A chat conversation still opens beside the pane: taking it over would end the shell.
      const serverId = this.dependencies.serverId?.()
      // `env` runs the binary itself, so a shell alias or function named like it cannot take over.
      const typed = command ?? (isTui && (provider === 'cursor' || provider === 'opencode')
        ? buildResumeCommand(provider, sessionId, { args: [provider === 'cursor' ? 'agent' : 'opencode'], env: {} }) ?? undefined : undefined)
      if (placement === 'replace' && pane && !chat && !pane.empty && isShellCommand(pane.command) && typed && serverId) {
        try {
          this.dependencies.resumes.resumeInPane(pane.targetId, { provider, sessionId, path: conversation.cwd, command: typed }, serverId)
        } catch (error) {
          throw new HttpError(409, error instanceof Error ? error.message : String(error))
        }
        launched = true
        return { paneId: pane.id }
      }
      const effectivePlacement = placement === 'replace' && !chat && !pane?.empty ? 'split' : placement
      const fallback = paneId ?? snapshot.panes.find((entry) => entry.active)?.id ?? snapshot.panes[0]?.id
      return await this.launch(fallback, conversation.cwd, agent, command, effectivePlacement, session, () => { launched = true })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, error instanceof Error ? error.message : String(error))
    } finally {
      if (paneId) this.busy.delete(paneId)
      // A launched chat's host reports the conversation shortly; until then it stays claimed.
      if (launched) setTimeout(() => this.reserved.delete(key), REGISTER_GRACE_MS).unref()
      else this.reserved.delete(key)
    }
  }

  /** A deleted worktree comes back from its branch, where it was, so its chat can reopen there. */
  private async restoreFolder(conversation: ChatConversation): Promise<void> {
    const missing = `Its folder no longer exists: ${conversation.cwd}`
    const location = conversation.branch ? deletedWorktreeLocation(conversation.cwd, conversation.branch) : undefined
    if (!location || !conversation.branch || !this.dependencies.restoreWorktree) throw new HttpError(409, missing)
    // The main checkout sits beside its worktrees unless a worktree root moved them; then another listed chat in that repo names it.
    const listed = await this.dependencies.index.list().catch(() => [] as ChatConversation[])
    const named = [...new Set([location.siblingMainRoot, ...listed.flatMap((entry) => entry.repoRoot ? [entry.repoRoot] : [])])]
      .filter((root) => basename(root) === location.repo)
    const candidates: string[] = []
    for (const root of named) if (await isDirectory(root)) candidates.push(root)
    if (!candidates.length) throw new HttpError(409, missing)
    try {
      await this.dependencies.restoreWorktree({ candidates, branch: conversation.branch, path: location.path })
    } catch (error) {
      throw new HttpError(409, `${missing}. Could not check out ${conversation.branch} there again: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!(await isDirectory(conversation.cwd))) throw new HttpError(409, missing)
  }

  /** `started` reserves the conversation even if refreshing the snapshot fails. */
  private async launch(paneId: string | undefined, cwd: string, agent: SessionAgentLaunch | undefined, command: string | undefined,
    placement: ChatConversationPlacement, session: ChatConversation['session'], started: () => void): Promise<{ paneId: string }> {
    const creator = this.dependencies.creator
    if (placement === 'replace' && paneId) {
      if (command !== undefined) await creator.respawnChatPane(paneId, cwd, undefined, command)
      else await creator.respawnChatPane(paneId, cwd, agent)
      started()
      await this.dependencies.refreshSnapshot()
      return { paneId }
    }
    const launch = agent ? { agent } : {}
    const sessions = placement === 'session' && session ? this.dependencies.snapshot().sessions : []
    // tmux can reuse ids after a restart; a recorded name must match exactly.
    const liveSession = session ? sessions.find((entry) => session.name
      ? entry.name === session.name : entry.id === session.id) : undefined
    let created: { paneId: string }
    if (liveSession) {
      const input = { sessionId: liveSession.id, cwd, ...launch }
      created = command === undefined ? await creator.createWindow(input) : await creator.createWindow(input, command)
    } else if (placement === 'session' && session?.name) {
      const input = { name: session.name, cwd, ...launch }
      created = (command === undefined ? await creator.createSession(input) : await creator.createSession(input, command)).created
    } else {
      if (!paneId) throw new HttpError(409, 'No pane is available to split beside')
      await this.dependencies.beforePaneCreated(paneId)
      const input = { targetId: paneId, direction: 'horizontal' as const, placement: 'after' as const, cwd, ...launch }
      created = command === undefined ? await creator.createPane(input) : await creator.createPane(input, undefined, command)
    }
    started()
    await this.dependencies.refreshSnapshot()
    if (!created.paneId) throw new HttpError(502, 'tmux did not report the new pane')
    return { paneId: created.paneId }
  }
}
