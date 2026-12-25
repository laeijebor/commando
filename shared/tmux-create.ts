import type { ChatEffort, ChatImageRef, ChatModelOption, ChatProvider } from './agent-chat.js'
export const TMUX_CREATE_ROUTES = {
  session: '/api/tmux/sessions',
  window: '/api/tmux/windows',
  pane: '/api/tmux/panes',
  claudeProfiles: '/api/tmux/claude-profiles',
  models: '/api/tmux/models',
  launch: '/api/tmux/panes/launch',
  /** POST to start; `/:id/retry` (POST) and `/:id` (DELETE) for a failed or finished one. */
  sessionCreations: '/api/tmux/session-creations',
} as const

/** Pane option marking a pane that idles until something is launched into it. */
export const EMPTY_PANE_OPTION = '@commando_empty'

export type TmuxSplitDirection = 'horizontal' | 'vertical'
export type TmuxSplitPlacement = 'before' | 'after'

/**
 * Interactive CLIs supported by creation; provider names are not executable names.
 * `claude-chat` runs Claude through Commando's agent host and shows it as a chat.
 */
export type SessionAgentProvider = 'claude-chat' | 'codex-chat' | 'muse-chat' | 'cursor-chat' | 'deepseek-chat' | 'gpt-chat' | 'claude' | 'codex' | 'opencode' | 'cursor'
/** The providers that run through Commando's agent host as a chat. */
export type ChatLaunchProvider = 'claude-chat' | 'codex-chat' | 'muse-chat' | 'cursor-chat' | 'deepseek-chat' | 'gpt-chat'
export function isChatLaunchProvider(provider: unknown): provider is ChatLaunchProvider {
  return provider === 'claude-chat' || provider === 'codex-chat' || provider === 'muse-chat' || provider === 'cursor-chat' || provider === 'deepseek-chat' || provider === 'gpt-chat'
}
/** Chats that run Claude Code on a chosen Claude profile: its MCP servers, connectors, skills and hooks. */
export function chatUsesClaudeProfile(provider: unknown): provider is 'claude-chat' | 'gpt-chat' {
  return provider === 'claude-chat' || provider === 'gpt-chat'
}
/** The agent host's name for a chat provider: `commando-agent <name>`. */
export function chatHostProvider(provider: ChatLaunchProvider): ChatProvider {
  return provider === 'gpt-chat' ? 'gpt' : provider === 'deepseek-chat' ? 'deepseek' : provider === 'codex-chat' ? 'codex' : provider === 'muse-chat' ? 'muse' : provider === 'cursor-chat' ? 'cursor' : 'claude'
}
export function chatLaunchProvider(provider: ChatProvider): ChatLaunchProvider {
  return provider === 'gpt' ? 'gpt-chat' : provider === 'deepseek' ? 'deepseek-chat' : provider === 'codex' ? 'codex-chat' : provider === 'muse' ? 'muse-chat' : provider === 'cursor' ? 'cursor-chat' : 'claude-chat'
}
export type ChatPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions' | 'auto'
export type SessionAgentLaunch = {
  provider: SessionAgentProvider
  prompt?: string
  /** Cursor chat only: start from a pushed GitHub branch in Cursor's VM; ref may be omitted when resuming. */
  cursorCloud?: { repoUrl: string; ref?: string; environment?: string }
  /** claude-chat and claude: the Claude config dir (`~/.claudep`, `~/.claudew`) that picks the login. */
  configDir?: string
  /** codex-chat and codex: the CODEX_HOME that picks the login; absent starts on the daemon's own. */
  codexHome?: string
  /** Chat providers, claude and codex: the model to start on (a picker value such as `sonnet` or `gpt-6.1-sol`). */
  model?: string
  /** Chat providers only: start in fast mode (the host keeps it only on a model that offers it). */
  fast?: true
  /** Chat providers only: how hard the model works; absent leaves it to the agent's own default. */
  effort?: ChatEffort
  /** Chat providers only: images or videos (uploaded to /api/chat/images) sent with the opening prompt. */
  images?: ChatImageRef[]
  /** Chat providers only. */
  permissionMode?: ChatPermissionMode
  /** claude-chat and cursor-chat: one stashed plan's folder, which this chat alone may read. */
  readableDir?: string
  /** Chat providers, Cursor and OpenCode: the conversation to carry on. */
  resume?: string
  /**
   * muse-chat with bypassPermissions only: run without Muse's sandbox (`--yolo`). Named on its own
   * because clients from before full access sent a bare bypassPermissions to mean the sandboxed mode.
   */
  fullAccess?: true
}

/** A chat launch's permission fields; Muse's bypassPermissions is marked as full access. */
export function chatLaunchPermission(provider: ChatLaunchProvider, permissionMode: ChatPermissionMode): Pick<SessionAgentLaunch, 'permissionMode' | 'fullAccess'> {
  return { permissionMode, ...(provider === 'muse-chat' && permissionMode === 'bypassPermissions' ? { fullAccess: true as const } : {}) }
}

export const CHAT_PERMISSION_MODES: readonly { value: ChatPermissionMode; label: string }[] = [
  { value: 'default', label: 'Ask before edits' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'plan', label: 'Plan mode' },
  { value: 'bypassPermissions', label: 'Bypass permissions' },
]

export const CODEX_CHAT_PERMISSION_MODES: readonly { value: ChatPermissionMode; label: string }[] = [
  { value: 'default', label: 'Workspace access' },
  { value: 'auto', label: 'Auto-review' },
  { value: 'plan', label: 'Plan mode' },
  { value: 'bypassPermissions', label: 'Full access' },
]

export const CURSOR_CHAT_PERMISSION_MODES: readonly { value: ChatPermissionMode; label: string }[] = [
  { value: 'bypassPermissions', label: 'Full access' },
  { value: 'default', label: 'Sandboxed' },
  { value: 'auto', label: 'Auto-review' },
  { value: 'plan', label: 'Plan' },
]

export const CURSOR_CLOUD_PERMISSION_MODES = CURSOR_CHAT_PERMISSION_MODES.filter((mode) => mode.value === 'bypassPermissions' || mode.value === 'plan')

/** Muse has no plan mode; "Ask when needed" is its own default. */
export const MUSE_CHAT_PERMISSION_MODES: readonly { value: ChatPermissionMode; label: string }[] = [
  { value: 'default', label: 'Ask when needed' },
  { value: 'acceptEdits', label: 'Approve everything (sandboxed)' },
  { value: 'bypassPermissions', label: 'Full access (--yolo)' },
]

export function chatPermissionModes(provider: ChatLaunchProvider): readonly { value: ChatPermissionMode; label: string }[] {
  return provider === 'codex-chat' ? CODEX_CHAT_PERMISSION_MODES : provider === 'muse-chat' ? MUSE_CHAT_PERMISSION_MODES : provider === 'cursor-chat' ? CURSOR_CHAT_PERMISSION_MODES : CHAT_PERMISSION_MODES
}

/** A Claude config dir the daemon found in the home folder. */
export type ClaudeProfile = {
  name: string
  configDir: string
  /** Last session activity, ms. */
  lastUsedAt?: number
  /** The name chosen in Settings, shown in place of `name`. */
  label?: string
  /** Chosen in Settings as the profile for new chats. */
  isDefault?: boolean
  /** The `model` in the profile's settings.json: what a chat started without a model runs on. */
  defaultModel?: string
}

export function claudeProfileLabel(profile: ClaudeProfile): string {
  return profile.label ?? profile.name
}

/** The profile to offer when none is remembered: the one chosen in Settings, else the one used most recently. */
export function defaultClaudeProfile(profiles: readonly ClaudeProfile[]): ClaudeProfile | undefined {
  return profiles.find((profile) => profile.isDefault) ?? [...profiles].sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))[0]
}

/** The remembered profile while it still exists, else the default one. */
export function chatProfileConfigDir(remembered: string | undefined, profiles: readonly ClaudeProfile[]): string | undefined {
  return remembered && profiles.some((profile) => profile.configDir === remembered)
    ? remembered
    : defaultClaudeProfile(profiles)?.configDir
}

export const SESSION_AGENT_CHOICES = [
  { value: 'shell', label: 'Shell' },
  { value: 'claude-chat', label: 'Claude chat' },
  { value: 'codex-chat', label: 'Codex chat' },
  { value: 'muse-chat', label: 'Muse chat' },
  { value: 'cursor-chat', label: 'Cursor chat' },
  { value: 'deepseek-chat', label: 'DeepSeek chat' },
  { value: 'gpt-chat', label: 'GPT chat' },
  { value: 'claude', label: 'Claude (terminal)' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'cursor', label: 'Cursor' },
] as const

/** `none` starts the session with an empty pane that offers to launch something later. */
export type StartWith = SessionAgentProvider | 'shell' | 'none'

/** One row of the New session Agent menu: a provider, and for Claude and GPT the profile (login) it starts with. */
export type AgentOption = {
  provider: StartWith
  configDir?: string
  label: string
  /** The profile's name, shown beside the label. */
  tag?: string
  group: 'Chat' | 'Terminal' | 'Other'
}

const CHAT_AGENTS: readonly { provider: StartWith; label: string }[] = [
  { provider: 'codex-chat', label: 'Codex chat' },
  { provider: 'muse-chat', label: 'Muse chat' },
  { provider: 'cursor-chat', label: 'Cursor chat' },
  { provider: 'deepseek-chat', label: 'DeepSeek chat' },
]
const TERMINAL_AGENTS: readonly { provider: StartWith; label: string }[] = [
  { provider: 'codex', label: 'Codex' },
  { provider: 'opencode', label: 'OpenCode' },
  { provider: 'cursor', label: 'Cursor' },
]

/**
 * What the desktop and the phone both offer to start with. Claude rows list every profile,
 * the way `claudep` / `claudew` aliases pick a login.
 */
export function agentOptions(profiles: readonly ClaudeProfile[] | null): AgentOption[] {
  const claude = (provider: 'claude-chat' | 'gpt-chat' | 'claude', label: string, group: AgentOption['group']): AgentOption[] => profiles?.length
    ? profiles.map((profile) => ({ provider, configDir: profile.configDir, label, tag: claudeProfileLabel(profile), group }))
    : [{ provider, label, group }]
  return [
    ...claude('claude-chat', 'Claude chat', 'Chat'),
    ...CHAT_AGENTS.map((chat) => ({ ...chat, group: 'Chat' as const })),
    ...claude('gpt-chat', 'GPT chat', 'Chat'),
    ...claude('claude', 'Claude terminal', 'Terminal'),
    ...TERMINAL_AGENTS.map((terminal) => ({ ...terminal, group: 'Terminal' as const })),
    { provider: 'shell', label: 'Shell', group: 'Other' },
    { provider: 'none', label: 'Nothing', group: 'Other' },
  ]
}

export function usesClaudeProfile(provider: StartWith): provider is 'claude-chat' | 'gpt-chat' | 'claude' {
  return chatUsesClaudeProfile(provider) || provider === 'claude'
}

/** Whether the agent starts with an opening prompt (OpenCode is started without one). */
export function takesPrompt(provider: StartWith): boolean {
  return provider !== 'none' && provider !== 'shell' && provider !== 'opencode'
}

/** Only chats can be sent attached images. */
export function takesImages(provider: StartWith): boolean {
  return isChatLaunchProvider(provider)
}

export const SESSION_AGENT_EXECUTABLES: Record<SessionAgentProvider, string> = {
  'claude-chat': 'commando-agent', 'codex-chat': 'commando-agent', 'muse-chat': 'commando-agent', 'cursor-chat': 'commando-agent', 'deepseek-chat': 'commando-agent', 'gpt-chat': 'commando-agent', claude: 'claude', codex: 'codex', opencode: 'opencode', cursor: 'agent',
}

/** Keep prompt data out of the shell and CLI option/subcommand parsers. */
export function sessionAgentArgv(launch: SessionAgentLaunch): string[] {
  const executable = SESSION_AGENT_EXECUTABLES[launch.provider]
  if (isChatLaunchProvider(launch.provider)) {
    return [
      executable,
      chatHostProvider(launch.provider),
      ...(chatUsesClaudeProfile(launch.provider) && launch.configDir ? ['--config-dir', launch.configDir] : []),
      ...(launch.model ? ['--model', launch.model] : []),
      ...(launch.effort ? ['--effort', launch.effort] : []),
      ...(launch.fast ? ['--fast'] : []),
      '--permission-mode', launch.permissionMode ?? (launch.provider === 'cursor-chat' ? 'bypassPermissions' : 'default'),
      ...((chatUsesClaudeProfile(launch.provider) || launch.provider === 'cursor-chat') && launch.readableDir ? ['--readable-dir', launch.readableDir] : []),
      // Muse full access must be named: a bare bypassPermissions from before it existed stays sandboxed.
      ...(launch.provider === 'muse-chat' && launch.permissionMode === 'bypassPermissions' && launch.fullAccess === true ? ['--yolo'] : []),
      ...(launch.resume ? ['--resume', launch.resume] : []),
      ...(launch.images ?? []).flatMap((image) => ['--image', chatImageArg(image)]),
      ...(launch.provider === 'cursor-chat' && launch.cursorCloud ? ['--runtime', 'cloud', '--cloud-repo', launch.cursorCloud.repoUrl, ...(launch.cursorCloud.ref ? ['--cloud-ref', launch.cursorCloud.ref] : []), ...(launch.cursorCloud.environment ? ['--cloud-env', launch.cursorCloud.environment] : [])] : []),
      // Last: the host reads everything after --prompt as prompt text.
      ...(launch.prompt?.trim() ? ['--prompt', launch.prompt] : []),
    ]
  }
  if (launch.provider === 'cursor' && launch.resume) return [executable, `--resume=${launch.resume}`]
  if (launch.provider === 'opencode' && launch.resume) return [executable, '-s', launch.resume]
  const model = launch.model && (launch.provider === 'claude' || launch.provider === 'codex') ? ['--model', launch.model] : []
  if (!launch.prompt?.trim()) return [executable, ...model]
  if (launch.provider === 'opencode') return [executable, `--prompt=${launch.prompt}`]
  // Claude's Commander parser dispatches exact command names even after `--`.
  // An inert leading space keeps arbitrary prompts in the interactive action.
  if (launch.provider === 'claude') return [executable, ...model, '--', ` ${launch.prompt}`]
  return launch.provider === 'cursor'
    ? [executable, 'agent', '--', launch.prompt]
    : [executable, ...model, '--', launch.prompt]
}

/** `--image ID` or `--image ID:NAME`: ids never contain a colon, so the first one splits them. */
export function chatImageArg(image: ChatImageRef): string {
  return image.name ? `${image.id}:${image.name}` : image.id
}

export function parseChatImageArg(value: string): ChatImageRef {
  const split = value.indexOf(':')
  return split < 0 ? { id: value } : { id: value.slice(0, split), name: value.slice(split + 1) }
}

/** Ask the daemon to branch and add a git worktree before starting the session in it. */
export type CreateTmuxSessionWorktree = {
  /** Branch to create (or reuse when it exists and is not checked out elsewhere). */
  branch: string
  /** Check out the branch pushed to the remote instead of branching from the default branch. */
  fromRemote?: true
  /** Fetch from the remote matching this Cursor cloud GitHub repository. */
  repoUrl?: string
  /** Absolute worktree path; defaults to `defaultWorktreePath(mainRoot, branch, worktreesParent)` when omitted. */
  path?: string
  /** Multiline shell command to run in the new worktree before opening its interactive shell. */
  prepareCommand?: string
}

export type CreateTmuxSessionRequest = {
  /** With `autoName`, only a hint (possibly empty). */
  name: string
  /**
   * Let the daemon pick the name: `name` (or else the opening prompt's first words) made unique
   * among sessions. A worktree with no branch is then named after it, on a new branch only.
   */
  autoName?: boolean
  windowName?: string
  cwd?: string
  worktree?: CreateTmuxSessionWorktree
  /** Started interactively inside the new pane, after successful preparation. */
  agent?: SessionAgentLaunch
  /** Start with nothing running: the pane idles until a shell or agent is launched into it. */
  empty?: boolean
}

/** Replaces an empty pane's idle process with a shell, or with `agent` when given. */
export type LaunchTmuxPaneRequest = {
  paneId: string
  agent?: SessionAgentLaunch
}

export type CreateTmuxWindowRequest = {
  sessionId: string
  name?: string
  cwd?: string
  agent?: SessionAgentLaunch
}

export type CreateTmuxPaneRequest = {
  targetId: string
  direction: TmuxSplitDirection
  placement?: TmuxSplitPlacement
  cwd?: string
  worktree?: CreateTmuxSessionWorktree
  /** Started interactively inside the new pane. */
  agent?: SessionAgentLaunch
  /** Start with nothing running, as an empty session does. */
  empty?: boolean
}

export type TmuxCreatedTarget = {
  kind: 'session' | 'window' | 'pane'
  sessionId: string
  sessionName: string
  windowId: string
  windowIndex: number
  windowName: string
  paneId: string
  paneIndex: number
  panePath: string
}

export type TmuxCreatedWorktree = {
  path: string
  branch: string
  /** Ref the branch was created from, e.g. `origin/main`; empty when an existing branch was reused. */
  base: string
  reusedBranch: boolean
  /** Fetch fallback, or local commits kept instead of updating from the remote. */
  warning?: string
}

export type TmuxCreateResponse = {
  /** Creation acknowledges the owned target, not CLI authentication or task completion. */
  created: TmuxCreatedTarget
  worktree?: TmuxCreatedWorktree
  agentLaunch?: SessionAgentLaunchAcknowledgment
}

/** How far a session being created in the background has got. */
export type SessionCreationStage = 'preparing' | 'fetching' | 'checking-out' | 'launching' | 'done' | 'failed'

/** The slow steps of creating a session, reported as they start. */
export type SessionCreationProgress = (stage: 'fetching' | 'checking-out' | 'launching', percent?: number) => void

/**
 * A session the daemon is creating in the background: the New session modal closes as soon as the
 * slow part (fetching, checking a worktree out) starts, and clients show this in its place.
 */
export type SessionCreation = {
  id: string
  /** The name asked for; empty when the daemon picks one. */
  name: string
  cwd: string
  /** The worktree branch asked for, when there is one. */
  branch?: string
  /** The sidebar group the session was started from, so a finished one lands there. */
  groupId?: string
  stage: SessionCreationStage
  /** Files checked out so far, 0-100, while `stage` is `checking-out`. */
  percent?: number
  startedAt: number
  error?: string
  result?: TmuxCreateResponse
}

export type StartSessionCreationRequest = CreateTmuxSessionRequest & { groupId?: string }

const SESSION_CREATION_STAGES: readonly SessionCreationStage[] = ['preparing', 'fetching', 'checking-out', 'launching', 'done', 'failed']

export function parseSessionCreation(value: unknown): SessionCreation {
  const body = (value && typeof value === 'object' ? value : {}) as Partial<SessionCreation>
  if (typeof body.id !== 'string' || typeof body.name !== 'string' || typeof body.cwd !== 'string'
    || !SESSION_CREATION_STAGES.includes(body.stage as SessionCreationStage) || typeof body.startedAt !== 'number') {
    throw new Error('session creation did not match the protocol')
  }
  return {
    id: body.id,
    name: body.name,
    cwd: body.cwd,
    stage: body.stage as SessionCreationStage,
    startedAt: body.startedAt,
    ...(typeof body.branch === 'string' ? { branch: body.branch } : {}),
    ...(typeof body.groupId === 'string' ? { groupId: body.groupId } : {}),
    ...(typeof body.percent === 'number' ? { percent: body.percent } : {}),
    ...(typeof body.error === 'string' ? { error: body.error } : {}),
    ...(body.result ? { result: parseTmuxCreateResponse(body.result) } : {}),
  }
}

/** What a placeholder row says about a creation that has not finished. */
export function sessionCreationStatus(creation: Pick<SessionCreation, 'stage' | 'percent'>): string {
  switch (creation.stage) {
    case 'preparing': return 'Preparing…'
    case 'fetching': return 'Fetching the latest base branch…'
    case 'checking-out': return creation.percent === undefined ? 'Checking out files…' : `Checking out files… ${creation.percent}%`
    case 'launching': return 'Starting…'
    case 'done': return 'Ready'
    case 'failed': return 'Could not start'
  }
}

/** The owned pane has been created with the PTY launch command installed.
 * Preparation can still be running; this does not acknowledge CLI auth or a task result.
 */
export type SessionAgentLaunchAcknowledgment = {
  version: 1
  provider: SessionAgentProvider
  paneId: string
  mode: 'interactive-pty'
  state: 'initiated'
}

export class TmuxAgentLaunchCompatibilityError extends Error {
  constructor(readonly response: TmuxCreateResponse, provider: SessionAgentProvider) {
    const label = SESSION_AGENT_CHOICES.find((choice) => choice.value === provider)?.label ?? provider
    super(`Session ${response.created.sessionName} (${response.created.paneId}) was created, but the daemon did not confirm the requested ${label} interactive launch. Update Commando on the daemon host. Open the existing session to inspect it or start the agent manually; do not create it again.`)
    this.name = 'TmuxAgentLaunchCompatibilityError'
  }
}

export function isSessionAgentLaunchAcknowledgment(value: unknown): value is SessionAgentLaunchAcknowledgment {
  if (!value || typeof value !== 'object') return false
  const ack = value as Partial<SessionAgentLaunchAcknowledgment>
  return ack.version === 1 && ack.mode === 'interactive-pty' && ack.state === 'initiated'
    && typeof ack.provider === 'string' && Object.hasOwn(SESSION_AGENT_EXECUTABLES, ack.provider)
    && typeof ack.paneId === 'string'
}

/** Older daemons can create a shell while silently ignoring `agent`. Preserve that target on error. */
export function requireSessionAgentLaunch(input: CreateTmuxSessionRequest, response: TmuxCreateResponse): TmuxCreateResponse {
  if (input.agent && (!isSessionAgentLaunchAcknowledgment(response.agentLaunch)
    || response.agentLaunch.provider !== input.agent.provider
    || response.agentLaunch.paneId !== response.created.paneId)) {
    throw new TmuxAgentLaunchCompatibilityError(response, input.agent.provider)
  }
  return response
}

/** Shared runtime decoding keeps both clients' partial-error targets and acknowledgments intact. */
export function parseTmuxCreateResponse(value: unknown): TmuxCreateResponse {
  if (!value || typeof value !== 'object') throw new Error('tmux create response did not match the protocol')
  const body = value as Partial<TmuxCreateResponse>
  const target = body.created
  if (!target || typeof target !== 'object'
    || !['session', 'window', 'pane'].includes(target.kind)
    || typeof target.sessionId !== 'string' || typeof target.sessionName !== 'string'
    || typeof target.windowId !== 'string' || !Number.isSafeInteger(target.windowIndex)
    || typeof target.windowName !== 'string' || typeof target.paneId !== 'string'
    || !Number.isSafeInteger(target.paneIndex) || typeof target.panePath !== 'string') {
    throw new Error('tmux create response did not match the protocol')
  }
  const worktree = body.worktree
  return {
    created: target,
    ...(worktree && typeof worktree.path === 'string' && typeof worktree.branch === 'string' && typeof worktree.base === 'string' ? { worktree } : {}),
    ...(isSessionAgentLaunchAcknowledgment(body.agentLaunch) ? { agentLaunch: body.agentLaunch } : {}),
  }
}

/** What the daemon knows about the repository containing a directory. */
export type GitRepoInfo = {
  isRepo: boolean
  /** Root of the main checkout; worktrees resolve to the checkout they belong to. */
  mainRoot?: string
  /** Root of the checkout containing the probed path (the worktree itself when inside one). */
  root?: string
  /** Folder name of the main checkout. */
  name?: string
  branch?: string
  isWorktree?: boolean
  /** GitHub remote and cached tracking state for the current branch (default branch when detached). */
  github?: { repoUrl: string; remote: string; ref: string; pushed: boolean; ahead: number; behind: number }
  /** Default branch on the remote, e.g. `main`; undefined without a remote. */
  defaultBranch?: string
  remote?: string
  /**
   * Folder the daemon creates new `<repo>-worktrees` folders under
   * (`COMMANDO_WORKTREE_ROOT`); absent when they go beside the main checkout.
   * Not a checkout path: `PaneRepo.worktreeRoot` is the linked worktree itself.
   */
  worktreesParent?: string
}

export const MAX_BRANCH_NAME_LENGTH = 64

/**
 * Turns a free-form session name into a git-safe branch name: lowercase, word
 * separators become dashes, anything outside [a-z0-9._-] is dropped, runs of
 * dashes collapse, and leading/trailing dashes and dots are trimmed.
 */
export function sanitizeBranchName(name: string): string {
  let value = name
    .toLowerCase()
    .replace(/[\s/&+_]+/gu, '-')
    .replace(/[^a-z0-9.-]/gu, '')
    .replace(/\.{2,}/gu, '.')
    .replace(/-{2,}/gu, '-')
    .replace(/(?:-\.|\.-)+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '')
  if (value.endsWith('.lock')) value = value.slice(0, -'.lock'.length)
  if (value.length > MAX_BRANCH_NAME_LENGTH) {
    value = value.slice(0, MAX_BRANCH_NAME_LENGTH).replace(/[-.]+$/u, '')
  }
  return value
}

/**
 * `<parent of main checkout>/<repo>-worktrees/<branch>`, or
 * `<worktreesParent>/<repo>-worktrees/<branch>` when the daemon has one configured.
 */
export function defaultWorktreePath(mainRoot: string, branch: string, worktreesParent?: string): string {
  const main = mainRoot.replace(/\/+$/u, '')
  if (!worktreesParent) return `${main}-worktrees/${branch}`
  const name = main.slice(main.lastIndexOf('/') + 1)
  return `${worktreesParent.replace(/\/+$/u, '')}/${name}-worktrees/${branch}`
}

/** A provider's model list as last seen: from its most recent chat, or Codex's own cache. */
export type ModelCatalogEntry = { models: ChatModelOption[]; updatedAt: number }
/** Keyed by `modelCatalogKey`. */
export type ModelCatalogs = Record<string, ModelCatalogEntry>

/** Claude lists differ per login, so each profile keeps its own; other providers have one login. */
export function modelCatalogKey(provider: ChatProvider, configDir?: string): string {
  return provider === 'claude' && configDir ? `claude:${configDir}` : provider
}

/** The provider whose model list applies to a start-with choice, or null when it has no model choice. */
export function modelProvider(provider: string): ChatProvider | null {
  switch (provider) {
    case 'claude-chat': case 'claude': return 'claude'
    case 'codex-chat': case 'codex': return 'codex'
    case 'muse-chat': return 'muse'
    case 'cursor-chat': return 'cursor'
    case 'deepseek-chat': return 'deepseek'
    case 'gpt-chat': return 'gpt'
    default: return null
  }
}

export const DEFAULT_MODEL: ChatModelOption = { value: 'default', displayName: 'Default' }

/**
 * The cached list for this agent and profile. A Claude profile that has never run a chat
 * borrows the newest Claude list, since logins rarely differ in what they offer.
 */
export function modelCatalogFor(catalogs: ModelCatalogs | null, provider: string, configDir: string | undefined): ModelCatalogEntry | null {
  const chatProvider = modelProvider(provider)
  if (!catalogs || !chatProvider) return null
  const exact = catalogs[modelCatalogKey(chatProvider, configDir)]
  if (exact || chatProvider !== 'claude') return exact ?? null
  return Object.entries(catalogs)
    .filter(([key]) => key === 'claude' || key.startsWith('claude:'))
    .map(([, entry]) => entry)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null
}

/** The picker's options: the cached list, always led by the provider's own default. */
export function modelChoices(entry: ModelCatalogEntry | null): ChatModelOption[] {
  const models = entry?.models ?? []
  return models.some((model) => model.value === 'default') ? models : [DEFAULT_MODEL, ...models]
}

const AUTO_NAME_WORDS = 6
const AUTO_NAME_LENGTH = 40

/** A tmux-safe kebab name from free text (a model's suggestion or a prompt), or '' when nothing is left. */
export function autoSessionName(text: string): string {
  // The first sentence of the first line says what it's about; the rest is detail.
  const sentence = text.trim().split(/\n|[.!?](?:\s|$)/u, 1)[0] ?? ''
  const words = sentence.split(/\s+/u).slice(0, AUTO_NAME_WORDS).join(' ')
  return sanitizeBranchName(words).replace(/\./gu, '-').slice(0, AUTO_NAME_LENGTH).replace(/-+$/u, '')
}

/** Session option naming the pane a hidden Terminal-tab shell belongs to. */
export const PANE_SHELL_OPTION = '@commando_shell'

export function paneShellSessionName(anchorPaneId: string): string {
  return `commando-shell-${anchorPaneId.replace(/^%/, '')}`
}
