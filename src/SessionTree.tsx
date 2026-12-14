import { useHost } from './HostContext'
import type { CommanderState } from '../shared/commander'
import { isSessionGlyph, sessionIdentityForName } from '../shared/session-identity'
import { SessionAvatar } from './SessionAvatar'
import { CURSOR_CLOUD_LABEL } from './chatIdentity'
import { ChatLocationIcon } from './ChatLocationIcon'
import { Bot, Archive, ArrowDown, ArrowUp, ChevronDown, ChevronRight, Code2, FolderGit2, FolderPlus, FolderX, ListTree, MoreHorizontal, Pause, Pencil, Play, Plus, RotateCcw, Smartphone, SmartphoneCharging, Trash2, X } from 'lucide-react'
import { type DragEvent, type KeyboardEvent, type Ref, memo, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { AgentResume, AgentStatus, DeviceLockClaim, PaneMark, PaneRepo, SessionAsk, SessionIde, SimulatorClaim, TmuxPane, TmuxSession } from '../shared/protocol'
import { requireSessionAgentLaunch, type CreateTmuxSessionRequest, type SessionCreation, type TmuxCreatedTarget, type TmuxCreatedWorktree } from '../shared/tmux-create'
import { SessionCreationRow } from './SessionCreationRow'
import { auxiliarySessionIds } from '../shared/auxiliary-session'
import { createSessionManagementApi, type RepositorySessionGroup, type SessionArchiveResult, type SessionArchiveSummary, type SessionGroupingMode, type SessionPreferenceGroup, type SessionTreePreferences } from './sessionManagementApi'
import { moveRepositoryItem, repositoryContainers, repositoryItemId, ungroupRepositoryItem, type RepositorySessionItem } from '../shared/session-repositories'
import { sessionShortcutIndex } from './sessionShortcuts'
import { DEFAULT_GROUPING_MODE, EMPTY_SESSION_TREE_PREFERENCES, sessionTreeContainers, type SessionTreeContainer } from './sessionTreePreferences'
import { NATIVE_TERMINAL_SHORTCUT_EVENT } from './nativeTerminalBridge'
import { SessionCreateDialog } from './SessionCreateDialog'
import { TmuxCreateControls, type SessionCreateRequest, type TmuxCreateControlsProps } from './TmuxCreateControls'
import './session-tree.css'
import './chat-identity.css'
import { OpenedByMarker } from './OpenedByMarker'
import { AgentChatRequestBadge } from './AgentChatRequestBadge'
import type { AgentChatRequest } from '../shared/agent-chats'
import './session-ide.css'
import type { PrsApiClient } from './prsApi'
import { SessionPrCount } from './SessionPrCount'
import { compactAge, failedResumePane, isQuiet, isUnread, needsYou, paneAttention, paneAttentionLabels, sessionAttention, sessionIndicator, sessionIndicatorClass } from './sessionIndicator'
import { ARCHIVE_RESTORE_NOTE, PAUSE_RESUME_NOTE } from './sessionProcesses'
import type { TrackedProcess } from '../shared/tracked-processes'
import { createTrackedProcessesApi, useTrackedProcesses } from './trackedProcessesApi'
import { SessionCloseDialog, type SessionCloseRequest } from './SessionCloseDialog'

type SessionTreeCreation = Pick<TmuxCreateControlsProps, 'disabled' | 'onCreateSession' | 'onStartSession' | 'probeRepo' | 'loadClaudeProfiles' | 'loadModelCatalogs' | 'naming'> & {
  onCreated?: (created: TmuxCreatedTarget, worktree?: TmuxCreatedWorktree) => void
  onRetryCreation?: (id: string) => Promise<unknown>
  onDismissCreation?: (id: string) => Promise<unknown>
}

/**
 * The session menu's actions, for menus outside the tree. A `confirmation` of
 * null skips the dialog; a string replaces it. Deleting a worktree always
 * confirms, with any `confirmation` leading its dialog. `onError` reports
 * failures where the caller can see them instead of in the tree.
 */
export type SessionActions = {
  renameSession: (sessionId: string, onError?: (message: string) => void) => Promise<void>
  changeIdentity: (sessionId: string, reset?: boolean, onError?: (message: string) => void) => Promise<void>
  archiveSession: (sessionId: string, confirmation?: string | null, onError?: (message: string) => void) => Promise<void>
  pauseSession: (sessionId: string, confirmation?: string | null, onError?: (message: string) => void) => Promise<void>
  deleteSession: (sessionId: string, deleteWorktree?: boolean, confirmation?: string | null, onError?: (message: string) => void) => Promise<void>
}

type Props = {
  token: string
  actionsRef?: Ref<SessionActions | null>
  commanderState?: CommanderState
  commanderNeedsYou?: number
  commanderUnreadFinished?: boolean
  commanderOpening?: boolean
  onCreateCommander?: () => Promise<void>
  sessions: TmuxSession[]
  panes: TmuxPane[]
  displayedPaneIds: readonly string[]
  statuses: Record<string, AgentStatus>
  /** Commando bringing panes' agents back, by pane target id. */
  resumes?: Record<string, AgentResume>
  /** Questions each pane's agent is waiting on you to answer, by pane id. */
  asks?: Record<string, readonly SessionAsk[]>
  marks?: Record<string, PaneMark>
  /** When the user last viewed each pane, by daemon clock. */
  seen?: Record<string, number>
  /** When each pane's agent last did real work, by daemon clock. */
  activity?: Record<string, number>
  agentChatRequests?: Record<string, AgentChatRequest>
  /** Panes whose chat runs in Cursor Cloud. */
  cloudPaneIds?: ReadonlySet<string>
  /** Set while another Mac is being viewed, so each of its sessions is marked remote. */
  remoteHostName?: string
  /** Leased simulators keyed by pane id. */
  simulators?: Record<string, SimulatorClaim>
  /** Device locks each pane holds or waits for, keyed by pane id. */
  devices?: Record<string, DeviceLockClaim[]>
  onShowDevices?: () => void
  selectedSessionId: string | null
  onSelectSession: (id: string) => void
  onSelectPane: (id: string) => void
  onShowSimulator?: (udid: string, paneId: string) => void
  onSessionsChanged: () => void
  onPreferencesChanged: (preferences: SessionTreePreferences) => void
  creation?: SessionTreeCreation
  /** Sessions the daemon is creating in the background (see `SessionCreation`). */
  creations?: SessionCreation[]
  ides?: SessionIde[]
  ideSessionId?: string | null
  onOpenIde?: (sessionId: string) => void
  onResumeChat?: (sessionId: string) => void
  prsApi?: PrsApiClient
  connected?: boolean
  /** Sessions opened by a schedule's runs; listed together under "Scheduled runs". */
  scheduledSessionIds?: ReadonlySet<string>
}

const providerLabels: Record<AgentStatus['provider'], string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  muse: 'Muse',
  deepseek: 'DeepSeek',
  unknown: 'Unknown agent',
}

function paneLabel(pane: TmuxPane): string {
  if (pane.empty) return 'Nothing running yet'
  return pane.title || pane.command || `Pane ${pane.index}`
}

function statusLabel(status: AgentStatus, seenAt: number | undefined, pane: TmuxPane): string {
  return `${providerLabels[status.provider]}: ${paneAttentionLabels[paneAttention(status, seenAt)]} - ${paneLabel(pane)}`
}

function asksLabel(asks: readonly SessionAsk[], pane: TmuxPane): string {
  const waiting = asks.length === 1 ? `Waiting on you: ${asks[0]!.question}` : `${asks.length} questions waiting on you: ${asks.map((ask) => ask.question).join(' / ')}`
  return `${waiting} - ${paneLabel(pane)}`
}

function markLabel(mark: PaneMark, pane: TmuxPane): string {
  return `${mark.label}${mark.activityCount ? `, ${mark.activityCount} ${mark.activityCount === 1 ? 'activity' : 'activities'} since mark` : ''} - ${paneLabel(pane)}`
}

/** Ages in the tree are shown to the minute. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

const attentionPill: Partial<Record<string, string>> = { needs_input: 'Needs you', failed: 'Failed' }

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`
const processCount = (count: number) => `${count} process${count === 1 ? '' : 'es'}`

/**
 * Paused sessions shown in the tree. Each holds its place as a `name:` preference entry; one whose
 * name a live (or another paused) session already uses is keyed by its archive and listed at the end.
 */
function pausedTreeSessions(archives: readonly SessionArchiveSummary[], sessions: readonly TmuxSession[]) {
  const taken = new Set(sessions.map((session) => session.name))
  const byId = new Map<string, SessionArchiveSummary>()
  const knownRepos: Record<string, PaneRepo> = {}
  for (const archive of archives) {
    if (!archive.paused) continue
    const id = taken.has(archive.name) ? `paused:${archive.id}` : `name:${archive.name}`
    taken.add(archive.name)
    byId.set(id, archive)
    if (archive.repo) knownRepos[id] = { root: archive.repo.root, name: archive.repo.name, branch: archive.repo.branch ?? '', isWorktree: false, ...(archive.repo.defaultBranch ? { defaultBranch: archive.repo.defaultBranch } : {}) }
  }
  const treeSessions: TmuxSession[] = [...byId].map(([id, archive]) => ({ id, name: archive.name, attached: false, activeWindowId: null, windowIds: [] }))
  return { byId, treeSessions, knownRepos }
}

type DropPosition = 'before' | 'after'

/** The bottom half of a row drops below it; the top half drops above it. */
function dropPosition(event: DragEvent<HTMLElement>): DropPosition {
  const bounds = event.currentTarget.getBoundingClientRect()
  return event.clientY > bounds.top + bounds.height / 2 ? 'after' : 'before'
}

function suggestedDirectories(sessionIds: readonly string[], panes: readonly TmuxPane[]): string[] {
  const sessions = new Set(sessionIds)
  const counts = new Map<string, { count: number; order: number }>()
  for (const pane of panes) {
    if (!sessions.has(pane.sessionId) || !pane.path.startsWith('/')) continue
    const current = counts.get(pane.path)
    counts.set(pane.path, {
      count: (current?.count ?? 0) + 1,
      order: current?.order ?? counts.size,
    })
  }
  return [...counts]
    .sort((left, right) => right[1].count - left[1].count || left[1].order - right[1].order)
    .map(([directory]) => directory)
}

/** A paused row keyed by its archive (`paused:…`) has no place the daemon can store; ordering around it saves without it. */
function withoutUnsavedPausedIds(preferences: SessionTreePreferences): SessionTreePreferences {
  const saved = (ids: readonly string[]) => ids.filter((id) => !id.startsWith('paused:'))
  return {
    ...preferences,
    groups: preferences.groups.map((group) => ({ ...group, sessionIds: saved(group.sessionIds) })),
    ungroupedSessionIds: saved(preferences.ungroupedSessionIds),
    ...(preferences.repositorySessionIds ? { repositorySessionIds: saved(preferences.repositorySessionIds) } : {}),
    ...(preferences.repositoryGroups ? { repositoryGroups: preferences.repositoryGroups.map((group) => ({ ...group, sessionIds: saved(group.sessionIds) })) } : {}),
  }
}

/** Memoised: the app re-renders for every daemon update, and most leave the tree unchanged. */
export const SessionTree = memo(function SessionTree(props: Props) {
  const { daemonFetch } = useHost()
  const api = useRef(createSessionManagementApi(props.token, daemonFetch)).current
  const processesApi = useRef(createTrackedProcessesApi(props.token, daemonFetch)).current
  const [closeRequest, setCloseRequest] = useState<SessionCloseRequest | null>(null)
  const closeResolver = useRef<((stopKeys: string[] | null) => void) | null>(null)
  // A tree that goes away mid-confirmation cancels the close.
  useEffect(() => () => closeResolver.current?.(null), [])
  const [preferences, setPreferences] = useState<SessionTreePreferences>(EMPTY_SESSION_TREE_PREFERENCES)
  const preferencesRef = useRef(preferences)
  /** `archiveId` marks a paused session's menu. */
  const [menu, setMenu] = useState<{ sessionId: string; x: number; y: number; groupsExpanded?: boolean; archiveId?: string } | null>(null)
  const [resumingIds, setResumingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [draggedSessionId, setDraggedSessionId] = useState<string | null>(null)
  const [dropGroupId, setDropGroupId] = useState<string | null>(null)
  const [dropMarker, setDropMarker] = useState<{ id: string; position: DropPosition } | null>(null)
  const [collapsedContainerIds, setCollapsedContainerIds] = useState<Set<string>>(() => new Set(['auxiliary']))
  const [sessionCreateRequest, setSessionCreateRequest] = useState<SessionCreateRequest | null>(null)
  const [error, setError] = useState('')
  const [archives, setArchives] = useState<SessionArchiveSummary[]>([])
  const [archivesExpanded, setArchivesExpanded] = useState(false)
  const sessionCreateRequestId = useRef(0)
  /** Creations started here: once ready they are placed and opened here, as a quick creation is. */
  const [ownCreationsVersion, setOwnCreationsVersion] = useState(0)
  const ownCreations = useRef(new Map<string, { request: CreateTmuxSessionRequest; groupId: string; selectedAtStart: string | null; failed: boolean; seen: boolean }>())
  const sessionCreateTrigger = useRef<HTMLElement | null>(null)
  const preferenceSaveVersion = useRef(0)
  const marks = props.marks ?? {}
  const seen = props.seen ?? {}
  const activity = props.activity ?? {}
  const asks = props.asks ?? {}
  const askCounts = Object.fromEntries(Object.entries(asks).map(([paneId, open]) => [paneId, open.length]))
  // Each pane's status, mark and open asks, for the status column's tooltip.
  const indicatorLabel = (panes: readonly TmuxPane[]) => panes.flatMap((pane) => {
    const status = props.statuses[pane.id]
    const mark = marks[pane.targetId]
    return [...(status ? [statusLabel(status, seen[pane.id], pane)] : []), ...(asks[pane.id]?.length ? [asksLabel(asks[pane.id]!, pane)] : []), ...(mark ? [markLabel(mark, pane)] : [])]
  }).join('; ')
  const now = useMinuteClock()
  const attentionOf = (sessionId: string) => sessionAttention(props.panes.filter((pane) => pane.sessionId === sessionId), props.statuses, seen, activity, askCounts)
  const lineageSnapshot = { panes: props.panes, sessions: props.sessions }
  const displayedPaneOrder = new Map(props.displayedPaneIds.map((paneId, index) => [paneId, index]))
  const sessionMap = new Map(props.sessions.map((session) => [session.id, session]))
  const mode: SessionGroupingMode = preferences.groupingMode ?? DEFAULT_GROUPING_MODE
  const manual = mode === 'manual'
  const liveTargetIds = new Set(props.panes.map((pane) => pane.targetId))
  const jumpToTarget = (targetId: string) => {
    const panes = props.panes.filter((pane) => pane.targetId === targetId)
    if (panes.length === 1) props.onSelectPane(panes[0].id)
  }

  const sessionNamesKey = JSON.stringify(props.sessions.map((session) => session.name))
  useEffect(() => {
    let active = true
    api.loadPreferences().then((next) => {
      if (!active) return
      preferencesRef.current = next
      setPreferences(next)
      props.onPreferencesChanged(next)
    }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'Unable to load session order'))
    return () => { active = false }
  }, [api, props.onPreferencesChanged, sessionNamesKey])
  // Sessions changing may mean another client paused, archived or resumed one.
  useEffect(() => {
    let active = true
    api.listArchives().then((items) => { if (active) setArchives(items) })
      .catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : 'Unable to load archives') })
    return () => { active = false }
  }, [api, sessionNamesKey])
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('pointerdown', close)
    window.addEventListener('blur', close)
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('blur', close) }
  }, [menu])

  const save = (unsaved: SessionTreePreferences) => {
    const next = withoutUnsavedPausedIds(unsaved)
    const saveVersion = ++preferenceSaveVersion.current
    preferencesRef.current = next
    setPreferences(next)
    props.onPreferencesChanged(next)
    api.savePreferences(next).then((saved) => {
      if (saveVersion !== preferenceSaveVersion.current) return
      preferencesRef.current = saved
      setPreferences(saved)
      props.onPreferencesChanged(saved)
    }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'Unable to save session order'))
  }

  const commanderSessionId = props.commanderState?.sessionId && sessionMap.has(props.commanderState.sessionId)
    ? props.commanderState.sessionId : undefined
  const auxiliaryIds = auxiliarySessionIds(props.sessions, props.panes, commanderSessionId)
  const auxiliarySessions = props.sessions.filter((session) => auxiliaryIds.has(session.id))
  const paused = pausedTreeSessions(archives, props.sessions)
  const scheduledSessions = props.sessions.filter((session) => props.scheduledSessionIds?.has(session.id) && !auxiliaryIds.has(session.id) && session.id !== commanderSessionId)
  const scheduledIds = new Set(scheduledSessions.map((session) => session.id))
  const treeSessions = [...props.sessions.filter((session) => !auxiliaryIds.has(session.id) && !scheduledIds.has(session.id) && session.id !== commanderSessionId), ...paused.treeSessions]
  const containers: SessionTreeContainer[] = [
    ...sessionTreeContainers(preferences, treeSessions, { mode, panes: props.panes, knownRepos: paused.knownRepos })
      .map((container) => ({
        ...container,
        sessionIds: container.sessionIds.filter((id) => !auxiliaryIds.has(id) && !scheduledIds.has(id) && id !== commanderSessionId),
        // Preferences can still list a run's session; it is shown under "Scheduled runs" instead.
        ...(container.items && scheduledIds.size ? { items: container.items.flatMap((item): RepositorySessionItem[] => item.kind === 'session'
          ? scheduledIds.has(item.id) ? [] : [item]
          : [{ ...item, sessionIds: item.sessionIds.filter((id) => !scheduledIds.has(id)) }]) } : {}),
      })),
    ...(scheduledSessions.length ? [{ id: 'scheduled', kind: 'scheduled' as const, name: 'Scheduled runs', sessionIds: scheduledSessions.map((session) => session.id), group: null }] : []),
    ...(auxiliarySessions.length ? [{ id: 'auxiliary', kind: 'auxiliary' as const, name: 'Background sessions', sessionIds: auxiliarySessions.map((session) => session.id), group: null }] : []),
  ]
  const shortcutSessionIds = containers
    .filter((container) => container.kind !== 'auxiliary')
    .flatMap((container) => container.items ? container.items.flatMap((item) => item.kind === 'session' ? [item.id] : item.group.collapsed ? [] : item.sessionIds) : container.sessionIds)
    .filter((sessionId) => sessionMap.has(sessionId) && sessionId !== commanderSessionId)

  useEffect(() => {
    const selectShortcutSession = (event: globalThis.KeyboardEvent) => {
      const index = sessionShortcutIndex(event)
      const sessionId = index === null ? undefined : shortcutSessionIds[index]
      if (!sessionId) return
      event.preventDefault()
      props.onSelectSession(sessionId)
    }
    window.addEventListener('keydown', selectShortcutSession)
    const selectNativeShortcutSession = (event: Event) => {
      const key = (event as CustomEvent<{ key?: string }>).detail?.key
      const index = key && /^[1-9]$/.test(key) ? Number(key) - 1 : null
      const sessionId = index === null ? undefined : shortcutSessionIds[index]
      if (sessionId) props.onSelectSession(sessionId)
    }
    window.addEventListener(NATIVE_TERMINAL_SHORTCUT_EVENT, selectNativeShortcutSession)
    return () => {
      window.removeEventListener('keydown', selectShortcutSession)
      window.removeEventListener(NATIVE_TERMINAL_SHORTCUT_EVENT, selectNativeShortcutSession)
    }
  }, [props.onSelectSession, shortcutSessionIds])

  const endDrag = () => { setDraggedSessionId(null); setDropGroupId(null); setDropMarker(null) }
  const markDrop = (id: string, position: DropPosition) => setDropMarker((current) => current?.id === id && current.position === position ? current : { id, position })
  const clearDropMarker = (event: DragEvent<HTMLElement>, id: string) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropMarker((current) => current?.id === id ? null : current)
  }
  const dropMarkerClass = (id: string) => dropMarker?.id === id ? ` drop-${dropMarker.position}` : ''

  const setGroupingMode = (groupingMode: SessionGroupingMode) => {
    if (groupingMode === mode) return
    endDrag()
    save({ ...preferencesRef.current, groupingMode })
  }

  const moveToContainer = (sessionId: string, destinationId: string, beforeId?: string, repositoryGroupId?: string) => {
    const currentPreferences = preferencesRef.current
    if (beforeId === sessionId) return
    if (!manual) {
      const container = repositoryContainers(currentPreferences, treeSessions, props.panes, paused.knownRepos)
        .find((candidate) => candidate.id === destinationId)
      if (!container) return
      const next = moveRepositoryItem(currentPreferences, container, sessionId, beforeId, repositoryGroupId)
      if (next !== currentPreferences) save(repositoryGroupId ? withDisplayedName(next, sessionId) : next)
      return
    }
    const groups = currentPreferences.groups.map((group) => ({ ...group, sessionIds: group.sessionIds.filter((id) => id !== sessionId) }))
    // Start from the displayed order, which also lists live sessions not saved yet.
    let ungroupedSessionIds = sessionTreeContainers(currentPreferences, props.sessions).at(-1)!.sessionIds.filter((id) => id !== sessionId)
    if (destinationId === 'ungrouped') {
      const index = beforeId ? ungroupedSessionIds.indexOf(beforeId) : -1
      if (index >= 0) ungroupedSessionIds.splice(index, 0, sessionId)
      else ungroupedSessionIds.push(sessionId)
    } else {
      const group = groups.find((candidate) => candidate.id === destinationId)
      if (!group) return
      const index = beforeId ? group.sessionIds.indexOf(beforeId) : -1
      if (index >= 0) group.sessionIds.splice(index, 0, sessionId)
      else group.sessionIds.push(sessionId)
    }
    save({ ...currentPreferences, groups, ungroupedSessionIds })
  }

  const createGroup = () => {
    const name = window.prompt('New session group name')?.trim()
    if (!name) return
    const group: SessionPreferenceGroup = { id: crypto.randomUUID(), name, sessionIds: [] }
    save({ ...preferences, groups: [...preferences.groups, group] })
  }

  // The daemon accepts a group assignment only when this name matches the live tmux session.
  const withDisplayedName = (preferences: SessionTreePreferences, sessionId: string): SessionTreePreferences => {
    const name = sessionMap.get(sessionId)?.name
    return name ? { ...preferences, sessionNamesById: { ...preferences.sessionNamesById, [sessionId]: name } } : preferences
  }

  const createRepositoryGroup = (sessionId: string, container: SessionTreeContainer) => {
    const name = window.prompt('New session group name')?.trim()
    if (!name || !container.repo || !container.items) return
    const current = preferencesRef.current
    const group: RepositorySessionGroup = { id: crypto.randomUUID(), name, repoRoot: container.repo.root, sessionIds: [sessionId] }
    const position = container.items.find((item) => item.kind === 'session' ? item.id === sessionId : item.sessionIds.includes(sessionId))
    const containerIds = new Set([...container.items.map(repositoryItemId), ...container.sessionIds])
    save(withDisplayedName({
      ...current,
      repositoryGroups: [...(current.repositoryGroups ?? []).map((item) => ({ ...item, sessionIds: item.sessionIds.filter((id) => id !== sessionId) })), group],
      repositorySessionIds: [
        ...(current.repositorySessionIds ?? []).filter((id) => !containerIds.has(id)),
        ...container.items.flatMap((item) => [
          ...(item === position ? [`group:${group.id}`] : []),
          ...(item.kind === 'session' && item.id === sessionId ? [] : [repositoryItemId(item)]),
        ]),
      ],
    }, sessionId))
  }

  const removeFromRepositoryGroup = (sessionId: string, container: SessionTreeContainer) => {
    const index = container.items?.findIndex((item) => item.kind === 'group' && item.sessionIds.includes(sessionId)) ?? -1
    if (index < 0) return
    const following = container.items?.[index + 1]
    moveToContainer(sessionId, container.id, following ? repositoryItemId(following) : undefined)
  }

  const createSessionInContainer = (container: SessionTreeContainer, trigger: HTMLElement, repositoryGroup?: RepositorySessionGroup) => {
    sessionCreateRequestId.current += 1
    sessionCreateTrigger.current = trigger
    const directories = suggestedDirectories(container.sessionIds, props.panes)
    setSessionCreateRequest({
      id: sessionCreateRequestId.current,
      groupId: repositoryGroup ? `group:${repositoryGroup.id}` : container.id,
      groupName: repositoryGroup?.name ?? container.name,
      suggestedDirectories: container.repo
        ? [container.repo.root, ...directories.filter((directory) => directory !== container.repo?.root)]
        : directories,
      ...(container.repo ? { repo: container.repo } : {}),
    })
  }

  const closeSessionDialog = () => {
    setSessionCreateRequest(null)
    const trigger = sessionCreateTrigger.current
    sessionCreateTrigger.current = null
    trigger?.focus()
  }

  const moveGroup = (groupId: string, direction: -1 | 1) => {
    const index = preferences.groups.findIndex((group) => group.id === groupId)
    const destination = index + direction
    if (index < 0 || destination < 0 || destination >= preferences.groups.length) return
    const groups = [...preferences.groups]
    ;[groups[index], groups[destination]] = [groups[destination], groups[index]]
    save({ ...preferences, groups })
  }

  const renameSession = async (sessionId: string, onError: (message: string) => void = setError) => {
    const session = sessionMap.get(sessionId)
    const name = window.prompt('Rename tmux session', session?.name ?? '')?.trim()
    if (!name || name === session?.name) return
    try { await api.renameSession(sessionId, name); props.onSessionsChanged() }
    catch (cause) { onError(cause instanceof Error ? cause.message : 'Unable to rename session') }
  }

  const changeIdentity = async (sessionId: string, reset = false, onError: (message: string) => void = setError) => {
    const session = sessionMap.get(sessionId)
    if (!session) return
    const glyph = reset ? null : window.prompt('Choose one emoji for this session', sessionIdentityForName(preferencesRef.current.sessionIdentities ?? {}, session.name).glyph)
    if (!reset && glyph === null) return
    if (!reset && !isSessionGlyph(glyph)) { onError('Glyph must be a single emoji'); return }
    try {
      const next = await api.changeIdentity(sessionId, glyph)
      preferenceSaveVersion.current += 1
      preferencesRef.current = next
      setPreferences(next)
      props.onPreferencesChanged(next)
    } catch (cause) { onError(cause instanceof Error ? cause.message : 'Unable to update session identity') }
  }

  /**
   * Confirms closing a session. When it started processes, a dialog lists them with a ticked
   * Stop box each; otherwise the plain prompt, if there is one. Resolves with the keys of the
   * processes to stop, or null when the user cancels.
   */
  const confirmClose = async (sessionId: string, title: string, confirmLabel: string, prompt: string | null): Promise<string[] | null> => {
    let processes: TrackedProcess[]
    try { processes = (await processesApi.list(true)).filter((process) => process.sessionId === sessionId) }
    catch (cause) {
      const reason = cause instanceof Error ? cause.message : 'unknown error'
      return window.confirm(`${prompt ? `${prompt}\n\n` : ''}Processes started from this session could not be listed (${reason}), so any that run detached will keep running.`) ? [] : null
    }
    if (!processes.length) return prompt === null || window.confirm(prompt) ? [] : null
    closeResolver.current?.(null)
    return new Promise((resolve) => {
      closeResolver.current = resolve
      setCloseRequest({ title, message: prompt, confirmLabel, processes })
    })
  }
  const finishClose = (stopKeys: string[] | null) => {
    const resolve = closeResolver.current
    closeResolver.current = null
    setCloseRequest(null)
    resolve?.(stopKeys)
  }
  const reportProcesses = (label: string, processesNotStopped: string | undefined, onError: (message: string) => void) => {
    if (processesNotStopped) onError(`Closed “${label}” but some of its processes may still run: ${processesNotStopped}`)
  }

  const deleteSession = async (sessionId: string, deleteWorktree = false, confirmation?: string | null, onError: (message: string) => void = setError) => {
    const session = sessionMap.get(sessionId)
    const label = session?.name ?? sessionId
    let auxiliary: { id: string; name: string }[] = []
    if (deleteWorktree) {
      try { auxiliary = (await api.previewWorktreeDeletion(sessionId)).auxiliarySessions }
      catch (cause) { onError(cause instanceof Error ? cause.message : 'Unable to inspect sessions using this worktree'); return }
    }
    const prompt = deleteWorktree
      ? `${confirmation ? `${confirmation}\n\n` : ''}Delete tmux session “${label}” and its linked worktree?${auxiliary.length ? `\n\nThe following background sessions using this worktree will also be closed:\n${auxiliary.map(({ name }) => `• ${name}`).join('\n')}` : ''}\n\nUncommitted changes in the worktree will be permanently deleted. The git branch will be kept.`
      : confirmation === undefined ? `Delete tmux session “${label}” and all of its windows and panes?` : confirmation
    const stopKeys = await confirmClose(sessionId, `Delete session “${label}”`, 'Delete', prompt)
    if (!stopKeys) return
    try {
      const { processesNotStopped } = await api.deleteSession(sessionId, deleteWorktree, auxiliary.map(({ id }) => id), stopKeys)
      props.onSessionsChanged()
      reportProcesses(label, processesNotStopped, onError)
    } catch (cause) { onError(cause instanceof Error ? cause.message : 'Unable to delete session') }
  }

  /** Runs an archive or pause, then reports a worktree it had to keep. */
  const stash = async (label: string, run: () => Promise<SessionArchiveResult>, onError: (message: string) => void, failure: string) => {
    try {
      const { archive, worktreeKept, processesNotStopped } = await run()
      const problems = [
        worktreeKept ? `Archived “${label}” but kept its worktree: ${worktreeKept}` : '',
        processesNotStopped ? `Closed “${label}” but some of its processes may still run: ${processesNotStopped}` : '',
      ].filter(Boolean)
      if (problems.length) onError(problems.join(' '))
      if (!archive.paused) setArchivesExpanded(true)
      props.onSessionsChanged()
      setArchives(await api.listArchives())
    } catch (cause) { onError(cause instanceof Error ? cause.message : failure) }
  }

  const archiveSession = async (sessionId: string, confirmation?: string | null, onError: (message: string) => void = setError) => {
    const label = sessionMap.get(sessionId)?.name ?? sessionId
    const fallback = `Archive tmux session “${label}”? Its running processes will stop. ${ARCHIVE_RESTORE_NOTE}`
    // Removing a worktree deletes its ignored files, so that is always confirmed.
    const inWorktree = props.panes.some((pane) => pane.sessionId === sessionId && pane.repo?.isWorktree)
    const prompt = confirmation === undefined || (confirmation === null && inWorktree) ? fallback : confirmation
    const stopKeys = await confirmClose(sessionId, `Archive session “${label}”`, 'Archive', prompt)
    if (!stopKeys) return
    await stash(label, () => api.archiveSession(sessionId, stopKeys), onError, 'Unable to archive session')
  }

  const pauseSession = async (sessionId: string, confirmation?: string | null, onError: (message: string) => void = setError) => {
    const label = sessionMap.get(sessionId)?.name ?? sessionId
    const prompt = confirmation === undefined ? `Pause “${label}”? Its chats and processes will stop and its simulators are released. ${PAUSE_RESUME_NOTE}` : confirmation
    const stopKeys = await confirmClose(sessionId, `Pause session “${label}”`, 'Pause', prompt)
    if (!stopKeys) return
    await stash(label, () => api.pauseSession(sessionId, stopKeys), onError, 'Unable to pause session')
  }

  const archivePausedSession = async (archive: SessionArchiveSummary) => {
    if (!window.confirm(`Archive paused session “${archive.name}”? ${ARCHIVE_RESTORE_NOTE}`)) return
    await stash(archive.name, () => api.archivePausedSession(archive.id), setError, 'Unable to archive session')
  }

  useImperativeHandle(props.actionsRef, () => ({ renameSession, changeIdentity, archiveSession, pauseSession, deleteSession }))

  /** Restores an archived session, or resumes a paused one and opens it. */
  const restoreSession = async (archive: SessionArchiveSummary) => {
    if (resumingIds.has(archive.id)) return
    setResumingIds((current) => new Set([...current, archive.id]))
    try {
      const sessionId = await api.restoreSession(archive.id)
      setArchives(await api.listArchives())
      props.onSessionsChanged()
      if (archive.paused) props.onSelectSession(sessionId)
    } catch (cause) { setError(cause instanceof Error ? cause.message : `Unable to ${archive.paused ? 'resume' : 'restore'} session`) }
    finally { setResumingIds((current) => new Set([...current].filter((id) => id !== archive.id))) }
  }

  const finishCreated = (created: TmuxCreatedTarget, sessionGroupId: string | undefined, worktree: TmuxCreatedWorktree | undefined, open = true) => {
    if (created.kind === 'session' && sessionGroupId?.startsWith('group:')) {
      // The new session may not be present in the next tmux snapshot yet.
      const current = preferencesRef.current
      const groupId = sessionGroupId.slice(6)
      if (current.repositoryGroups?.some((group) => group.id === groupId)) save({
        ...current,
        repositoryGroups: current.repositoryGroups.map((group) => ({ ...group, sessionIds: [...group.sessionIds.filter((id) => id !== created.sessionId), ...(group.id === groupId ? [created.sessionId] : [])] })),
        // Lets the daemon name a session it hasn't seen in a tmux snapshot yet.
        sessionNamesById: { ...current.sessionNamesById, [created.sessionId]: created.sessionName },
      })
    } else if (created.kind === 'session' && manual && sessionGroupId && sessionGroupId !== 'ungrouped') {
      moveToContainer(created.sessionId, sessionGroupId)
    }
    if (!open) props.onSessionsChanged()
    else if (worktree) props.creation?.onCreated?.(created, worktree)
    else props.creation?.onCreated?.(created)
  }

  const startedCreation = (creation: SessionCreation, request: CreateTmuxSessionRequest, groupId: string) => {
    ownCreations.current.set(creation.id, { request, groupId, selectedAtStart: props.selectedSessionId, failed: false, seen: false })
    // The websocket can report it done before this response arrives, so the current list is checked too.
    setOwnCreationsVersion((version) => version + 1)
  }
  useEffect(() => {
    if (!props.creations) return
    for (const [id, own] of ownCreations.current) {
      const creation = props.creations.find((candidate) => candidate.id === id)
      if (!creation) {
        if (own.seen) {
          ownCreations.current.delete(id)
          // A failed one may have been dismissed elsewhere; a running one only vanishes with the daemon.
          if (!own.failed) setError(`The daemon restarted while creating ${own.request.name || 'a session'}; create it again`)
        }
        continue
      }
      own.seen = true
      own.failed = creation.stage === 'failed'
      if (creation.stage !== 'done' || !creation.result) continue
      ownCreations.current.delete(id)
      try { requireSessionAgentLaunch(own.request, creation.result) } catch (cause) { setError(cause instanceof Error ? cause.message : 'The agent did not start') }
      // Opened only if nothing else was picked meanwhile: a checkout can take minutes.
      finishCreated(creation.result.created, own.groupId, creation.result.worktree, props.selectedSessionId === own.selectedAtStart)
      void props.creation?.onDismissCreation?.(id).catch(() => undefined)
    }
  // finishCreated reads the latest preferences through refs; only a new list or a new own creation is worth a look.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.creations, ownCreationsVersion])
  const pendingCreations = (props.creations ?? []).filter((creation) => creation.stage !== 'done')
  // Shown at the top of the container it was started from, even when that is collapsed.
  const creationBelongsTo = (container: SessionTreeContainer, groupId: string | undefined) => Boolean(groupId) && (groupId === container.id
    || Boolean(container.items?.some((item) => item.kind === 'group' && `group:${item.group.id}` === groupId)))
  const renderCreations = (matches: (groupId: string | undefined) => boolean) => pendingCreations
    .filter((creation) => matches(creation.groupId))
    .map((creation) => <SessionCreationRow key={creation.id} creation={creation}
      onRetry={props.creation?.onRetryCreation ?? (async () => undefined)} onDismiss={props.creation?.onDismissCreation ?? (async () => undefined)} />)

  // Blocked or failed sessions, then turns that ended since you looked.
  const containerCounts = (sessionIds: readonly string[]) => {
    const attentions = sessionIds.filter((id) => sessionMap.has(id)).map((id) => attentionOf(id).attention)
    const blocked = attentions.filter(needsYou).length
    const unread = attentions.filter((attention) => attention === 'review').length
    if (!blocked && !unread) return null
    const label = [blocked ? `${blocked} need${blocked === 1 ? 's' : ''} you` : '', unread ? `${unread} finished since you looked` : ''].filter(Boolean).join(' · ')
    return <span className="session-group-counts" title={label} aria-label={label}>
      {blocked ? <span className="needs-you">{blocked}</span> : null}
      {unread ? <span className="unread">{unread}</span> : null}
    </span>
  }

  const openMenu = (sessionId: string, x: number, y: number) => setMenu({ sessionId, x, y })
  const menuKey = (event: KeyboardEvent, sessionId: string) => {
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      event.preventDefault()
      const bounds = event.currentTarget.getBoundingClientRect()
      openMenu(sessionId, bounds.left + 28, bounds.bottom)
    }
  }

  const archivedSessions = archives.filter((archive) => !archive.paused)
  // Processes a paused or archived session left running, by the target ids of its panes.
  const { processes: trackedProcesses, refresh: refreshProcesses } = useTrackedProcesses(processesApi, archives.length > 0 && props.connected !== false)
  const leftRunning = (archive: SessionArchiveSummary) => (trackedProcesses ?? []).filter((process) =>
    !process.paneOpen && process.targetId !== undefined && archive.targetIds?.includes(process.targetId))
  const stopLeftRunning = async (archive: SessionArchiveSummary, processes: TrackedProcess[]) => {
    if (!window.confirm(`Stop ${processCount(processes.length)} “${archive.name}” left running?\n\n${processes.map((process) => `• ${process.command}${process.ports.length ? ` (${process.ports.map((port) => `:${port}`).join(' ')})` : ''}`).join('\n')}`)) return
    try {
      const { failed } = await processesApi.stop(processes.map(({ key }) => key))
      if (failed.length) setError(`Could not stop process ${failed.join(', ')}`)
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to stop processes') }
    await refreshProcesses()
  }
  const leftRunningButton = (archive: SessionArchiveSummary) => {
    const processes = leftRunning(archive)
    return processes.length ? <button type="button" className="session-processes-left" disabled={props.connected === false}
      onClick={(event) => { event.stopPropagation(); void stopLeftRunning(archive, processes) }}
      aria-label={`Stop ${processCount(processes.length)} ${archive.name} left running`}
      title={`Left running:\n${processes.map((process) => process.command).join('\n')}\nClick to stop`}>{processes.length} running</button> : null
  }
  const menuArchive = menu?.archiveId ? archives.find((archive) => archive.id === menu.archiveId) : undefined
  const menuContainer = !menu?.archiveId && !manual && menu && !auxiliaryIds.has(menu.sessionId)
    ? containers.find((container) => container.kind === 'repository' && container.sessionIds.includes(menu.sessionId)) : undefined
  const menuGroup = menuContainer?.items?.find((item) => item.kind === 'group' && item.sessionIds.includes(menu?.sessionId ?? ''))

  return (
    <div className="managed-session-tree">
      <div className="session-tree-tools">
        <span title={auxiliarySessions.length ? `${auxiliarySessions.length} background sessions are listed separately` : undefined}>{props.sessions.length - auxiliarySessions.length} sessions{auxiliarySessions.length ? ` · ${auxiliarySessions.length} bg` : ''}</span>
        <span className="session-tree-tools-actions">
          {!commanderSessionId ? <button type="button" disabled={props.commanderOpening || !props.onCreateCommander || props.connected === false}
            onClick={() => { void props.onCreateCommander?.().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'Unable to open Commander')) }}>
            <Bot />{props.commanderOpening ? 'Opening…' : 'Commander'}
          </button> : null}
          {manual ? <button type="button" onClick={createGroup}><FolderPlus /> Group</button> : null}
          <span className="session-grouping-switch" role="group" aria-label="Group sessions by">
            <button type="button" aria-pressed={!manual} aria-label="Group sessions by repository" title="Group sessions by repository" onClick={() => setGroupingMode('repository')}><FolderGit2 />Repo</button>
            <button type="button" aria-pressed={manual} aria-label="Group sessions manually" title="Group sessions manually" onClick={() => setGroupingMode('manual')}><ListTree />Manual</button>
          </span>
        </span>
      </div>
      {error ? <button type="button" className="session-tree-error" onClick={() => setError('')}>{error}</button> : null}
      {commanderSessionId ? <button type="button"
        className={`session-commander-row${props.selectedSessionId === commanderSessionId ? ' selected' : ''}`}
        aria-label="Commander" aria-current={props.selectedSessionId === commanderSessionId ? 'page' : undefined}
        onClick={() => props.onSelectSession(commanderSessionId)}>
        <Bot aria-hidden="true" /><span className="session-commander-label">Commander</span>
        {props.commanderNeedsYou ? <span className="session-commander-count" aria-label={`${props.commanderNeedsYou} agents need you`}>{props.commanderNeedsYou}</span> : null}
        {props.commanderUnreadFinished ? <span className="session-commander-unread" aria-label="Unread finished turns" /> : null}
      </button> : null}
      {renderCreations((groupId) => !containers.some((container) => creationBelongsTo(container, groupId)))}
      {containers.map((container) => {
        const groupIndex = container.group ? preferences.groups.findIndex((group) => group.id === container.id) : -1
        const collapsed = collapsedContainerIds.has(container.id)
        const groupBodyId = `session-group-${container.id.replace(/[^A-Za-z0-9_-]/gu, '_')}`
        const sessionCount = container.sessionIds.filter((id) => sessionMap.has(id) || paused.byId.has(id)).length
        // Commando's own groups (auxiliary panes, scheduled runs) are not rearranged or added to.
        const systemContainer = container.kind === 'auxiliary' || container.kind === 'scheduled'
        const droppable = !systemContainer && Boolean(draggedSessionId && (manual || container.sessionIds.includes(draggedSessionId) || container.items?.some((item) => repositoryItemId(item) === draggedSessionId)))
        const dropHandlers = (sessionId: string, nextId: string | undefined, repositoryGroupId?: string) => ({
          onDragOver: droppable ? (event: DragEvent<HTMLElement>) => {
            event.stopPropagation()
            if (repositoryGroupId && draggedSessionId?.startsWith('group:')) return
            event.preventDefault()
            markDrop(sessionId, dropPosition(event))
          } : undefined,
          onDragLeave: (event: DragEvent<HTMLElement>) => clearDropMarker(event, sessionId),
          onDrop: droppable ? (event: DragEvent<HTMLElement>) => {
            event.preventDefault()
            event.stopPropagation()
            if (draggedSessionId && !(repositoryGroupId && draggedSessionId.startsWith('group:'))) {
              moveToContainer(draggedSessionId, container.id, dropPosition(event) === 'after' ? nextId : sessionId, repositoryGroupId)
            }
            endDrag()
          } : undefined,
        })
        const renderPausedSession = (sessionId: string, archive: SessionArchiveSummary, nextId: string | undefined, repositoryGroupId?: string) => {
          const identity = sessionIdentityForName(preferences.sessionIdentities ?? {}, archive.name)
          const resuming = resumingIds.has(archive.id)
          // Only a `name:` place can be saved in the preferences; a duplicate name stays where it is listed.
          const draggable = sessionId.startsWith('name:')
          return <article
            className={`managed-session paused${draggedSessionId === sessionId ? ' dragging' : ''}${dropMarkerClass(sessionId)}`}
            draggable={draggable}
            onDragStart={draggable ? (event) => {
              event.dataTransfer?.setData('text/plain', sessionId)
              if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
              setDraggedSessionId(sessionId)
            } : undefined}
            onDragEnd={endDrag}
            {...dropHandlers(sessionId, nextId, repositoryGroupId)}
            key={sessionId}
          >
            <div className="managed-session-row">
              <span className="session-indicator" aria-hidden="true" />
              <button type="button" className="managed-session-main" disabled={resuming || props.connected === false}
                onClick={() => void restoreSession(archive)}
                onContextMenu={(event) => { event.preventDefault(); setMenu({ sessionId, archiveId: archive.id, x: event.clientX, y: event.clientY }) }}
                aria-label={`Resume paused session ${archive.name}`}
                title={[`${archive.name} — paused ${new Date(archive.createdAt).toLocaleString()}`, archive.repo?.branch, `${plural(archive.windowCount, 'window')} / ${plural(archive.paneCount, 'pane')}`, 'Click to resume'].filter(Boolean).join(' · ')}>
                <SessionAvatar identity={identity} /><span className="session-identity-name">{archive.name}</span>
              </button>
              <span className="session-row-meta">{leftRunningButton(archive)}<span className="session-paused-badge">{resuming ? 'Resuming…' : <><Pause aria-hidden="true" />Paused</>}</span></span>
              <span className="session-row-actions"><button type="button" onClick={(event) => { const bounds = event.currentTarget.getBoundingClientRect(); setMenu({ sessionId, archiveId: archive.id, x: bounds.left, y: bounds.bottom }) }} aria-label={`Actions for ${archive.name}`}><MoreHorizontal /></button></span>
            </div>
          </article>
        }
        // nextId is the item after this row in its list, so a drop below the row inserts before it.
        const renderSession = (sessionId: string, nextId: string | undefined, repositoryGroupId?: string) => {
          const session = sessionMap.get(sessionId)
          const pausedArchive = session ? undefined : paused.byId.get(sessionId)
          if (pausedArchive) return renderPausedSession(sessionId, pausedArchive, nextId, repositoryGroupId)
          if (!session) return null
          const selected = session.id === props.selectedSessionId
          const ide = props.ides?.find((item) => item.sessionIds.includes(session.id))
          const identity = sessionIdentityForName(preferences.sessionIdentities ?? {}, session.name)
          const branch = container.sessionBranches?.[session.id]
          const sessionPanes = props.panes
            .filter((pane) => pane.sessionId === session.id)
            .sort((left, right) => (displayedPaneOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (displayedPaneOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER))
          const indicator = sessionIndicator(sessionPanes, props.statuses, marks, seen, askCounts)
          const sessionIndicatorLabel = indicatorLabel(sessionPanes)
          const location = sessionPanes.some((pane) => props.cloudPaneIds?.has(pane.id))
            ? { kind: 'cloud' as const, label: CURSOR_CLOUD_LABEL }
            : props.remoteHostName ? { kind: 'host' as const, label: props.remoteHostName } : undefined
          const simulatorPane = sessionPanes.find((pane) => props.simulators?.[pane.id])
          const simulator = simulatorPane && props.simulators?.[simulatorPane.id]
          const devices = sessionPanes.flatMap((pane) => props.devices?.[pane.id] ?? [])
          const holding = devices.filter((device) => device.state === 'held')
          const attention = sessionAttention(sessionPanes, props.statuses, seen, activity, askCounts)
          const resumeFailedPaneId = failedResumePane(sessionPanes, props.resumes)
          const attentionClass = `${needsYou(attention.attention) ? ` needs-you attention-${attention.attention}` : ''}${isUnread(attention.attention) || attention.asks ? ' unread' : ''}${!selected && isQuiet(attention, now) ? ' quiet' : ''}`
          return <article
            className={`managed-session${selected ? ' selected' : ''}${attentionClass}${draggedSessionId === session.id ? ' dragging' : ''}${dropMarkerClass(session.id)}`}
            draggable={!systemContainer}
            onDragStart={(event) => {
              event.dataTransfer?.setData('text/plain', session.id)
              if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
              setDraggedSessionId(session.id)
            }}
            onDragEnd={endDrag}
            {...dropHandlers(session.id, nextId, repositoryGroupId)}
            key={session.id}
          >
            <div className="managed-session-row">
              {indicator ? <button
                type="button"
                className={sessionIndicatorClass(indicator)}
                onClick={() => props.onSelectPane(indicator.paneId)}
                aria-label={sessionIndicatorLabel}
                title={sessionIndicatorLabel}
              /> : <span className="session-indicator" aria-hidden="true" />}
              <button type="button" className="managed-session-main" onClick={() => props.onSelectSession(session.id)} onContextMenu={(event) => { event.preventDefault(); openMenu(session.id, event.clientX, event.clientY) }} onKeyDown={(event) => menuKey(event, session.id)} aria-current={selected || undefined} title={[`${session.name} — ${identity.codename}`, branch, `${plural(session.windowIds.length, 'window')} / ${plural(sessionPanes.length, 'pane')}`, attention.reason].filter(Boolean).join(' · ')}><SessionAvatar identity={identity} /><span className="session-row-text"><span className="session-identity-name">{session.name}</span>{attention.reason ? <span className="session-row-reason">{attention.reason}</span> : null}</span></button>
              <span className="session-row-meta">
                {props.prsApi ? <SessionPrCount paneIds={sessionPanes.map((pane) => pane.id)} api={props.prsApi} previewApi={props.prsApi} enabled={props.connected ?? true} sessionName={session.name} liveTargetIds={liveTargetIds} onJumpToTarget={jumpToTarget} /> : null}
                {ide ? <button type="button" className={`session-ide-glyph state-${ide.state}`} aria-pressed={props.ideSessionId === session.id} aria-label={`Open attached IDE for ${session.name}`} title={`${ide.state === 'ready' ? 'IDE attached' : ide.state === 'starting' ? 'IDE starting' : 'IDE failed'} · ${ide.workspacePath}`} onClick={() => props.onOpenIde?.(session.id)}><Code2 /></button> : null}
                {Object.values(props.agentChatRequests ?? {}).filter((request) => sessionPanes.some((pane) => pane.id === request.callerPaneId && pane.targetId === request.callerTargetId)).map((request) => <AgentChatRequestBadge key={request.id} request={request} onSelect={props.onSelectPane} />)}
                {sessionPanes[0] ? <OpenedByMarker pane={sessionPanes[0]} snapshot={lineageSnapshot} statuses={props.statuses} onSelect={props.onSelectPane} /> : null}
                {devices.length ? <button type="button" className={`session-device-glyph${holding.length ? ' held' : ' waiting'}`}
                  aria-label={`Device locks for ${session.name}`}
                  title={devices.map((device) => device.state === 'held' ? `Holding ${device.name}` : device.state === 'offered' ? `${device.name} offered` : `Waiting for ${device.name} (#${device.position})`).join(' · ')}
                  onClick={() => props.onShowDevices?.()}><SmartphoneCharging /></button> : null}
                {simulator && simulatorPane ? <button type="button" className={`session-sim-glyph${simulator.idle ? ' idle' : ''}`} aria-label={`Show leased simulator for ${session.name}`} title={`Simulator · ${simulator.label}${simulator.task ? ` · ${simulator.task}` : ''}`} onClick={() => props.onShowSimulator?.(simulator.udid, simulatorPane.id)}><Smartphone /></button> : null}
                {location ? <span className={`session-location is-${location.kind}`} role="img" aria-label={`${session.name} runs on ${location.label}`} title={`Runs on ${location.label}`}><ChatLocationIcon kind={location.kind} /></span> : null}
                {resumeFailedPaneId ? <button type="button" className="session-attention-pill attention-failed session-resume-failed" onClick={() => props.onSelectPane(resumeFailedPaneId)} title={`Commando couldn't resume the agent in ${session.name}. Show the pane to retry.`}>Resume failed</button> : null}
                {attention.attention && attentionPill[attention.attention] ? <span className={`session-attention-pill attention-${attention.attention}`}>{attentionPill[attention.attention]}</span> : null}
                {attention.lastActivityAt !== undefined ? <span className="session-row-age" title={`Last agent activity ${new Date(attention.lastActivityAt).toLocaleString()}`}>{compactAge(attention.lastActivityAt, now)}</span> : null}
              </span>
              <span className="session-row-actions"><button type="button" onClick={(event) => { const bounds = event.currentTarget.getBoundingClientRect(); openMenu(session.id, bounds.left, bounds.bottom) }} aria-label={`Actions for ${session.name}`}><MoreHorizontal /></button></span>
            </div>
          </article>
        }
        return (
        <section
          className={`session-pref-group kind-${container.kind}`}
          key={container.id}
          onDragOver={droppable ? (event) => { if (draggedSessionId) event.preventDefault() } : undefined}
          onDrop={droppable ? (event) => { event.preventDefault(); if (draggedSessionId) moveToContainer(draggedSessionId, container.id); endDrag() } : undefined}
        >
          <header>
            <button
              type="button"
              className="session-pref-toggle"
              onClick={() => setCollapsedContainerIds((current) => {
                const next = new Set(current)
                if (collapsed) next.delete(container.id)
                else next.add(container.id)
                return next
              })}
              aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${container.name}`}
              aria-expanded={!collapsed}
              aria-controls={groupBodyId}
              title={container.repo?.root}
            >
              {collapsed ? <ChevronRight /> : <ChevronDown />}
              <strong>{container.name}</strong>
              <small>{sessionCount}</small>
              {containerCounts(container.sessionIds)}
            </button>
            {props.creation && container.kind !== 'no-repo' && !systemContainer ? <button type="button" onClick={(event) => createSessionInContainer(container, event.currentTarget)} aria-label={`Create a new session in ${container.name}`} title={`Create a new session in ${container.name}`}><Plus /></button> : null}
            {container.group ? <><button type="button" onClick={() => moveGroup(container.id, -1)} disabled={groupIndex === 0} aria-label={`Move ${container.name} up`}><ArrowUp /></button><button type="button" onClick={() => moveGroup(container.id, 1)} disabled={groupIndex === preferences.groups.length - 1} aria-label={`Move ${container.name} down`}><ArrowDown /></button><button type="button" onClick={() => { const name = window.prompt('Rename group', container.name)?.trim(); if (name) save({ ...preferences, groups: preferences.groups.map((group) => group.id === container.id ? { ...group, name } : group) }) }} aria-label={`Rename ${container.name}`}><Pencil /></button><button type="button" onClick={() => save({ ...preferences, groups: preferences.groups.filter((group) => group.id !== container.id), ungroupedSessionIds: [...preferences.ungroupedSessionIds, ...container.sessionIds] })} aria-label={`Delete ${container.name}`}><Trash2 /></button></> : null}
          </header>
          {renderCreations((groupId) => creationBelongsTo(container, groupId))}
          <div id={groupBodyId} hidden={collapsed}>
            {container.items ? container.items.map((item, itemIndex) => {
              const nextItemId = container.items![itemIndex + 1] ? repositoryItemId(container.items![itemIndex + 1]) : undefined
              if (item.kind === 'session') return renderSession(item.id, nextItemId)
              const group = item.group
              const bodyId = `repository-group-${group.id}`
              const groupPanes = item.sessionIds.flatMap((id) => props.panes.filter((pane) => pane.sessionId === id))
              const indicator = group.collapsed ? sessionIndicator(groupPanes, props.statuses, marks, seen, askCounts) : null
              const groupIndicatorLabel = indicatorLabel(groupPanes)
              const updateGroup = (change: Partial<RepositorySessionGroup>) => {
                const current = preferencesRef.current
                save({ ...current, repositoryGroups: current.repositoryGroups?.map((candidate) => candidate.id === group.id ? { ...candidate, ...change } : candidate) })
              }
              // A group dropped below this one lands after its members, so the line goes under the whole group.
              const groupDropAfter = dropMarker?.id === `group:${group.id}` && dropMarker.position === 'after'
              return <div className={`repository-session-group${groupDropAfter ? ' drop-after' : ''}`} key={`group:${group.id}`}>
                <header
                  className={`${dropGroupId === group.id ? 'drop-target' : ''}${draggedSessionId === `group:${group.id}` ? ' dragging' : ''}${dropMarker?.id === `group:${group.id}` && !groupDropAfter ? ' drop-before' : ''}`}
                  draggable
                  onDragStart={(event) => { event.stopPropagation(); event.dataTransfer?.setData('text/plain', `group:${group.id}`); if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'; setDraggedSessionId(`group:${group.id}`) }}
                  onDragEnd={endDrag}
                  onDragOver={droppable ? (event) => {
                    event.preventDefault(); event.stopPropagation()
                    // A group dropped on a header reorders around it; a session joins the group.
                    if (draggedSessionId?.startsWith('group:')) markDrop(`group:${group.id}`, dropPosition(event))
                    else setDropGroupId(group.id)
                  } : undefined}
                  onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropGroupId(null); clearDropMarker(event, `group:${group.id}`) }}
                  onDrop={droppable ? (event) => {
                    event.preventDefault(); event.stopPropagation()
                    if (draggedSessionId?.startsWith('group:')) moveToContainer(draggedSessionId, container.id, dropPosition(event) === 'after' ? nextItemId : `group:${group.id}`)
                    else if (draggedSessionId) moveToContainer(draggedSessionId, container.id, undefined, group.id)
                    endDrag()
                  } : undefined}
                >
                  {indicator ? <button type="button" className={sessionIndicatorClass(indicator)} onClick={() => props.onSelectPane(indicator.paneId)} aria-label={groupIndicatorLabel} title={groupIndicatorLabel} /> : <span className="session-indicator" aria-hidden="true" />}
                  <button type="button" className="repository-group-toggle" aria-label={`${group.collapsed ? 'Expand' : 'Collapse'} ${group.name}`} aria-expanded={!group.collapsed} aria-controls={bodyId} onClick={() => updateGroup({ collapsed: !group.collapsed })}>{group.collapsed ? <ChevronRight /> : <ChevronDown />}<strong>{group.name}</strong><small>{item.sessionIds.length}</small></button>
                  {props.creation ? <button type="button" aria-label={`New session in ${group.name}`} title={`Create a new session in ${group.name}`} onClick={(event) => createSessionInContainer(container, event.currentTarget, group)}><Plus /></button> : null}
                  <button type="button" aria-label={`Rename ${group.name}`} onClick={() => { const name = window.prompt('Rename group', group.name)?.trim(); if (name) updateGroup({ name }) }}><Pencil /></button>
                  <button type="button" aria-label={`Ungroup ${group.name}`} onClick={() => {
                    const current = preferencesRef.current
                    const repository = repositoryContainers(current, props.sessions.filter((session) => !auxiliaryIds.has(session.id) && session.id !== commanderSessionId), props.panes).find((candidate) => candidate.id === container.id)
                    if (repository) save(ungroupRepositoryItem(current, repository, group.id))
                  }}><X /></button>
                </header>
                <div id={bodyId} className="repository-group-members" hidden={group.collapsed}
                  onDragOver={droppable ? (event) => { event.stopPropagation(); if (!draggedSessionId?.startsWith('group:')) { event.preventDefault(); setDropGroupId(group.id) } } : undefined}
                  onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropGroupId(null) }}
                  onDrop={droppable ? (event) => { event.preventDefault(); event.stopPropagation(); if (draggedSessionId && !draggedSessionId.startsWith('group:')) moveToContainer(draggedSessionId, container.id, undefined, group.id); endDrag() } : undefined}
                >
                  {item.sessionIds.map((id, index) => renderSession(id, item.sessionIds[index + 1], group.id))}
                  {!item.sessionIds.length ? <p className="session-pref-empty">Drop a session here.</p> : null}
                </div>
              </div>
            }) : container.sessionIds.map((id, index) => renderSession(id, container.sessionIds[index + 1]))}
            {manual && !container.sessionIds.some((id) => sessionMap.has(id) || paused.byId.has(id)) ? <p className="session-pref-empty">Drop a session here.</p> : null}
          </div>
        </section>
        )
      })}
      {archivedSessions.length ? <section className="session-pref-group session-archives">
        <header><button type="button" className="session-pref-toggle" aria-expanded={archivesExpanded} onClick={() => setArchivesExpanded((open) => !open)}>
          {archivesExpanded ? <ChevronDown /> : <ChevronRight />}<Archive /><strong>Archived</strong><small>{archivedSessions.length}</small>
        </button></header>
        {archivesExpanded ? <div>{archivedSessions.map((archive) => <div className="session-archive-row" key={archive.id}>
          <span title={[new Date(archive.createdAt).toLocaleString(), archive.worktree ? `worktree removed: ${archive.worktree.path}` : undefined].filter(Boolean).join(' · ')}>
            <strong>{archive.name}</strong><small>{archive.worktree ? `${archive.worktree.branch} · ` : ''}{archive.windowCount} windows / {archive.paneCount} panes</small>
            {leftRunningButton(archive)}
          </span>
          <button type="button" disabled={resumingIds.has(archive.id)} onClick={() => void restoreSession(archive)} aria-label={`Restore ${archive.name}`}
            title={archive.worktree ? `Check out ${archive.worktree.branch} again at ${archive.worktree.path} and reopen the session` : 'Reopen the session and its chats'}><RotateCcw /> {resumingIds.has(archive.id) ? 'Restoring…' : 'Restore'}</button>
        </div>)}</div> : null}
      </section> : null}
      {props.creation ? <TmuxCreateControls
        token={props.token}
        disabled={props.creation.disabled}
        onCreateSession={props.creation.onCreateSession}
        probeRepo={props.creation.probeRepo}
        loadClaudeProfiles={props.creation.loadClaudeProfiles}
        loadModelCatalogs={props.creation.loadModelCatalogs}
        naming={props.creation.naming}
        onCreated={(created, sessionGroupId, worktree) => finishCreated(created, sessionGroupId, worktree)}
        {...(props.creation.onStartSession ? { onStartSession: props.creation.onStartSession, onStarted: startedCreation } : {})}
      /> : null}
      {props.creation && sessionCreateRequest ? <SessionCreateDialog
        request={sessionCreateRequest}
        token={props.token}
        disabled={props.creation.disabled}
        onCreateSession={props.creation.onCreateSession}
        probeRepo={props.creation.probeRepo}
        loadClaudeProfiles={props.creation.loadClaudeProfiles}
        loadModelCatalogs={props.creation.loadModelCatalogs}
        naming={props.creation.naming}
        onCreated={(created, sessionGroupId, worktree) => { finishCreated(created, sessionGroupId, worktree); closeSessionDialog() }}
        {...(props.creation.onStartSession ? { onStartSession: props.creation.onStartSession, onStarted: (creation: SessionCreation, request: CreateTmuxSessionRequest, groupId: string) => { startedCreation(creation, request, groupId); closeSessionDialog() } } : {})}
        onClose={closeSessionDialog}
      /> : null}
      {menu && menuArchive ? <div className="session-context-menu" data-native-terminal-occluder="" style={{ left: menu.x, top: menu.y }} role="menu" onPointerDown={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key === 'Escape') setMenu(null) }}>
        <button type="button" role="menuitem" disabled={props.connected === false} onClick={() => { void restoreSession(menuArchive); setMenu(null) }}><Play /> Resume session</button>
        <button type="button" role="menuitem" onClick={() => { void archivePausedSession(menuArchive); setMenu(null) }}><Archive /> Archive session</button>
      </div> : menu && !menu.archiveId ? <div className="session-context-menu" data-native-terminal-occluder="" style={{ left: menu.x, top: menu.y }} role="menu" onPointerDown={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key === 'Escape') setMenu(null) }}>
        {props.onOpenIde ? <button type="button" role="menuitem" onClick={() => { props.onOpenIde?.(menu.sessionId); setMenu(null) }}><Code2 /> Open IDE</button> : null}<button type="button" role="menuitem" onClick={() => { void changeIdentity(menu.sessionId); setMenu(null) }}><Pencil /> Change glyph…</button><button type="button" role="menuitem" onClick={() => { void changeIdentity(menu.sessionId, true); setMenu(null) }}><RotateCcw /> Reset identity</button><button type="button" role="menuitem" onClick={() => { void renameSession(menu.sessionId); setMenu(null) }}><Pencil /> Rename</button>
        {menuContainer ? <>
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={Boolean(menu.groupsExpanded)} aria-controls="repository-move-menu" onClick={() => setMenu({ ...menu, groupsExpanded: !menu.groupsExpanded })}><FolderPlus /> Move to group{menu.groupsExpanded ? <ChevronDown /> : <ChevronRight />}</button>
          {menu.groupsExpanded ? <div className="session-context-submenu" id="repository-move-menu" role="menu" aria-label="Move to group">
            {menuContainer.items?.flatMap((item) => item.kind === 'group' ? [<button type="button" role="menuitem" key={item.group.id} aria-label={`${item.group.name}, ${plural(item.sessionIds.length, 'session')}`} onClick={() => { moveToContainer(menu.sessionId, menuContainer.id, undefined, item.group.id); setMenu(null) }}>{item.group.name}<small>{item.sessionIds.length}</small></button>] : [])}
            <hr role="separator" />
            <button type="button" role="menuitem" onClick={() => { createRepositoryGroup(menu.sessionId, menuContainer); setMenu(null) }}><Plus /> New group…</button>
          </div> : null}
          {menuGroup ? <button type="button" role="menuitem" onClick={() => { removeFromRepositoryGroup(menu.sessionId, menuContainer); setMenu(null) }}><X /> Remove from group</button> : null}
        </> : null}
        {props.onResumeChat ? <button type="button" role="menuitem" disabled={!props.connected} onClick={() => { props.onResumeChat?.(menu.sessionId); setMenu(null) }}><RotateCcw /> Resume a chat…</button> : null}{!auxiliaryIds.has(menu.sessionId) ? <><button type="button" role="menuitem" onClick={() => { void pauseSession(menu.sessionId); setMenu(null) }}><Pause /> Pause session</button><button type="button" role="menuitem" onClick={() => { void archiveSession(menu.sessionId); setMenu(null) }}><Archive /> Archive session</button></> : null}<button type="button" className="danger" role="menuitem" onClick={() => { void deleteSession(menu.sessionId); setMenu(null) }}><Trash2 /> Delete session</button>{!auxiliaryIds.has(menu.sessionId) && props.panes.some((pane) => pane.sessionId === menu.sessionId && pane.repo?.isWorktree) ? <button type="button" className="danger" role="menuitem" onClick={() => { void deleteSession(menu.sessionId, true); setMenu(null) }}><FolderX /> Delete session and worktree</button> : null}
      </div> : null}
      {closeRequest ? <SessionCloseDialog request={closeRequest} onCancel={() => finishClose(null)} onConfirm={finishClose} /> : null}
    </div>
  )
})
