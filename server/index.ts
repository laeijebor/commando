import { AskBriefer } from './ask-briefer.js'
import { ensureCommandoNode, hookNodeCommand } from './commando-node.js'
import { handleAskBriefPage, handleAskBriefsApi } from './ask-briefs-api.js'
import { createPageResponseHandler, invalidateRestoredWebPane, isReadOnlyArtifactPane, isReadOnlyArtifactUrl } from './web-pane-access.js'
import { isReadOnlyWebPane } from '../shared/protocol.js'
import { AgentChatsApi, callerPermissionRank } from './agent-chats-api.js'
import { HostRegistry } from './hosts.js'
import { HostsApi } from './hosts-api.js'
import { HostsHealthMonitor } from './hosts-health.js'
import { HostsProxy } from './hosts-proxy.js'
import type { ReportBackTaskSnapshot } from '../shared/report-back.js'
import { ReportBackApi } from './report-back-api.js'
import { funnelStatus } from './report-back-funnel.js'
import { configuredReportBackPort, ReportBackMcpServer } from './report-back-mcp.js'
import { defaultReportBackStatePath, ReportBackStore } from './report-back-store.js'
import { ConversationTitles } from './conversation-titles.js'
import { AgentChatRequests } from './agent-chat-requests.js'
import { RepoPrepareCommands, defaultRepoPrepareCommandsPath, handleRepoPrepareCommands } from './repo-prepare-commands.js'
import { AgentLoginProber, AgentProfilePreferences, handleAgentProfilesApi } from './agent-profiles.js'
import { ClaudeProfileCache } from './claude-profile-cache.js'
import { ModelCatalog } from './model-catalog.js'
import { handleSessionNamingApi, loginFingerprint, SessionNamer } from './session-namer.js'
import { ExternalAgentWatcher } from './external-agents/watcher.js'
import { CanvasPush } from './canvas-push.js'
import { ChatTileEvents, defaultChatTileEventsPath } from './chat-tile-events.js'
import { CanvasSnapshotsStore, defaultCanvasSnapshotsPath } from './canvas-snapshots.js'
import { CanvasSpotlightStore } from './canvas-spotlight.js'
import { CanvasThreadsStore, defaultCanvasThreadsPath } from './canvas-threads.js'
import { CanvasWatch } from './canvas-watch.js'
import { FolderBackups } from './durable-decks.js'
import { Commander } from './commander.js'
import { DiffFiltersStore } from './diff-filters.js'
import { releaseUpdatesFromEnv } from './release-updates.js'
import { COMMANDO_ROOT } from './commando-root.js'
import { createCommanderStatusObserver } from './commander-observer.js'
import { CommanderApi } from './commander-api.js'
import { CommanderRelays } from './commander-relays.js'
import { CommanderStalls } from './commander-stalls.js'
import { TurnBriefs } from './turn-briefs.js'
import { gatherTurnDetails } from './turn-recap-details.js'
import { defaultGuideStatePath, GuideStateStore, Guides } from './guides.js'
import { cursorAssociationIsCurrent, cursorForegroundIsCurrent, cursorProducerIdentity, verifyCursorHookAssociation, type CursorHookAssociation } from './cursor-hook-ownership.js'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { codexTurnPolicy, findResumeRollout, type ResumeRolloutLookup } from './external-agents/codex-rollout.js'
import { tailJsonLines } from './commander-transcript.js'
import { homedir } from 'node:os'
import type { Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type {
  AgentSessionRef,
  AgentStatus,
  ClientMessage,
  CommandoSnapshot,
  DeviceLockClaim,
  PaneMark,
  SavedWorkspace,
  ServerMessage,
  SessionBrief,
  TmuxPane,
  WebPane,
} from '../shared/protocol.js'
import { isRedlineArtifactUrl, redlineArtifactId, tileEventMarker, tileFileName, tileSource } from '../shared/chat-tile-events.js'
import { layoutSpecPaneIds } from '../shared/window-layout.js'
import { BLOCK_ASK_KEY } from '../shared/session-asks.js'
import { inferAgentProcessStatus, inferAgentStatus } from './agent-status.js'
import {
  MAX_CLIENT_MESSAGE_BYTES,
  PaneResetGate,
  TokenBucketRateLimiter,
  parseClientMessage,
  type ParsedClientMessage,
} from './client-messages.js'
import { TmuxClient } from './tmux.js'
import { normalizeCaptureLineEndings } from './tmux-control.js'
import { buildPaneSeed } from './terminal-seed.js'
import { WorkspaceStore } from './workspaces.js'
import { buildWebPanesMessage, WebPaneError, WebPaneService } from './web-panes.js'
import { WebPanesApi } from './web-panes-api.js'
import { WebPaneFeedbackStore } from './web-pane-feedback.js'
import { WebPaneAgentRequests } from './web-pane-agent-requests.js'
import { FEEDBACK_JOURNAL_TTL_MS, FeedbackJournal } from './web-pane-feedback-journal.js'
import { WebPaneAttachmentStore } from './web-pane-attachments.js'
import { PendingNotesJournal, WebPanePendingStore } from './web-pane-pending.js'
import { SentAnswerStore } from './web-pane-sent-answers.js'
import { RedlineApi } from './redline-api.js'
import { defaultRedlineArtifactStatePath, RedlineArtifactRegistry } from './redline-artifacts.js'
import { ChromiumEngine } from './chromium-engine.js'
import { WebTileRelay, webTilePathId } from './web-tile-relay.js'
import { LinearService } from './linear.js'
import { handleLinearApi } from './linear-api.js'
import { PrService, githubDisabledReason } from './prs.js'
import { PrAutofixStore, PrAutofixWatcher } from './pr-autofix.js'
import { ScheduleStore } from './schedule-store.js'
import { ScheduleService, scheduleRunBranch, scheduleSessionName } from './schedules.js'
import { callerScheduleAgent, SchedulesApi } from './schedules-api.js'
import { handlePrsApi } from './prs-api.js'
import { PanePrRecords, defaultPanePrRecordsPath, type PanePrRef } from './pane-pr-records.js'
import type { PrImpactReport } from './pane-pr-impacts.js'
import { CloudTaskStore } from './cloud-task-store.js'
import { CloudTaskService } from './cloud-task-service.js'
import { CloudDiscoveryService } from './cloud-discovery.js'
import { handleCloudTasksApi } from './cloud-tasks-api.js'
import { CursorCloudEnvironmentsApi } from './cursor-cloud-environments.js'
import { CursorCloudAgentsApi } from './cursor-cloud-agents.js'
import { createCloudConnections } from './cloud-connections.js'
import { handleNotesApi } from './notes-api.js'
import { ChatPlanStore, handleChatPlans } from './chat-plans.js'
import { handleNoteVaultsApi } from './note-vaults-api.js'
import { NoteVaultManager } from './note-vaults.js'
import { SessionManagementApi } from './session-management-api.js'
import { AgentSessionArchiveApi } from './agent-session-archive-api.js'
import { auxiliarySessionIds } from '../shared/auxiliary-session.js'
import { TmuxSessionActions } from './tmux-session-actions.js'
import { SessionArchives } from './session-archives.js'
import { releaseClosedSimLease, runSimTool } from './sim-lease-release.js'
import { POOL_REAP_INTERVAL_MS, SimPoolReaper, leasedUdidsInSiblingFiles, simPoolReaperEnabled } from './sim-pool-reaper.js'
import { AgentResumeService, readPaneAgentLaunch, readProcessTable } from './agent-resume.js'
import { codexHomeOf, launchCodexHome } from './codex-home.js'
import { findChatHost, isShellCommand, parseProcessTable, type ChatResumeSettings } from './agent-resume-command.js'
import { ChatHandoffStore, type ChatHandoff } from './chat-handoffs.js'
import { chatReturnCommand as buildHandoffReturnCommand, returnToChat } from './chat-return.js'
import { SessionIdeService } from './session-ides.js'
import { idePathId, SessionIdeApi } from './session-ides-api.js'
import { PaneManagementApi } from './pane-management-api.js'
import { PortManagementApi } from './port-management-api.js'
import { ProcessTracker, type ProcessSelection } from './tracked-processes.js'
import { stopsByDefault } from '../shared/tracked-processes.js'
import { TrackedProcessesApi } from './tracked-processes-api.js'
import { COMMANDO_AGENT_LAUNCHER, runTmuxCreateCommand, tmuxSocketArgsFromEnv, TmuxCreator } from './tmux-create.js'
import { GitWorktreeService, stopRunningGit, worktreesParentFromEnv } from './git-worktree.js'
import { prepareDirectoriesWorktreeDeletion, prepareSessionWorktreeDeletion, type SessionWorktreeDeletionDependencies } from './session-worktree-deletion.js'
import { sessionRepo } from '../shared/session-repositories.js'
import { PaneRepoResolver } from './pane-repos.js'
import { GitDiffApi } from './git-api.js'
import { CodeNavService } from './code-nav.js'
import { TypeScriptNavProvider } from './code-nav-tsserver.js'
import { GitDiffInspector, defaultGitProcessExecutor } from './git-diff.js'
import { handleTmuxCreateApi } from './tmux-create-api.js'
import { SessionCreations } from './session-creations.js'
import { chatLaunchPermission, chatUsesClaudeProfile, defaultClaudeProfile, type SessionAgentLaunch } from '../shared/tmux-create.js'
import { ChatConversationIndex } from './chat-conversations.js'
import { ChatConversationsApi } from './chat-conversations-api.js'
import { ChatHandoffApi, MAX_PANE_PROMPT_BYTES } from './chat-handoff-api.js'
import { ChatMessageIndex } from './chat-message-index.js'
import { ChatMessagesApi } from './chat-messages-api.js'
import { SessionPreferenceStore } from './session-preferences.js'
import { TmuxResizeLeaseBusyError } from './tmux-resize-lease.js'
import {
  configuredAuthDatabasePath,
  configuredAuthSecret,
  configuredOwnerEmail,
  createAuthService,
  disabledAuthBootstrap,
} from './auth.js'
import { createNetworkAccess, isLocalClient, isLoopbackAddress } from './network-access.js'
import { openUrlInBrowser, revealInFinder } from './open-folder.js'
import { BusyProcessWatch, DeviceLockApi } from './device-lock-api.js'
import { DeviceLockRegistry, defaultDeviceLockStatePath, deviceLockClaimsByPane } from './device-locks.js'
import { DeviceDiscovery, DeviceWallApi, deviceLockAlerts } from './device-wall.js'
import { SwitchableLockStore } from './device-lock-store.js'
import { DeviceFarmController, defaultDeviceFarmSettingsPath } from './device-farm.js'
import { ControlApi } from './control/api.js'
import { ControlFiles } from './control/files.js'
import { ControlHelperApp } from './control/helper-app.js'
import { ControlHub } from './control/hub.js'
import { ControlSettingsStore, defaultControlSettingsPath } from './control/settings.js'
import { SimLeaseApi, SimLeaseRegistry, SimPoolRegistry, defaultSimPoolStatePath, defaultSimLeaseStatePath } from './sim-leases.js'
import { SimLiveService, simLiveUdid } from './sim-live.js'
import { SimLogsService, simLogsUdid } from './sim-logs.js'
import { defaultSimSnapshotDirectory, SimWallApi } from './sim-wall.js'
import { assembleClientSessionBriefs, withSimulatorClaim } from './session-brief-sims.js'
import { repairAgentStatusHooks } from './agent-hook-installer.js'
import { AgentHostHub, hostRunsInPane } from './agent-host-hub.js'
import { agentHostBuild } from './agent-host/build.js'
import { ChatImageStore, handleChatImage, handleChatImageUpload, handleChatVideoUpload } from './chat-images.js'
import { ChatReplyResources } from './chat-reply-resources.js'
import { ChatReplyImages } from './chat-reply-images.js'
import { ChatReplyDiagrams } from './chat-reply-diagrams.js'
import { ChatReplyEmbeds } from './chat-reply-embeds.js'
import { ChatStashStore, defaultChatStashPath, handleChatStashApi } from './chat-stash.js'
import { asideSessionIds, isMainChatKey, PersistedAsideSessions } from './chat-main-key.js'
import { AGENT_HOST_WS_PATH, hostTakesProfileSwitch, isChatProvider, isChatVideoId } from '../shared/agent-chat.js'
import { configuredAgentHookTokenPath, loadOrCreateAgentHookToken } from './agent-hook-token.js'
import { AgentStatusHookApi } from './agent-status-api.js'
import { SessionBriefApi } from './session-brief-api.js'
import { BoardChangeNotifications, BoardTileTitles } from './boards-publish.js'
import { BoardStore, defaultBoardsPath, defaultBoardSnapshotsPath } from './boards.js'
import { BoardThumbCache, BoardThumbWorker, BoardPreviewQueue, defaultBoardThumbsPath } from './board-thumbs.js'
import { sweepStaleBoardCaptureProfiles } from './board-capture-profiles.js'
import { BoardLinkPreviews, defaultBoardLinkPreviewsPath } from './board-link-previews.js'
import { BoardLinkHarvest } from './board-link-harvest.js'
import { BoardsApi } from './boards-api.js'
import { PaneTargetApi } from './pane-target-api.js'
import { SessionBriefStore } from './session-briefs.js'
import {
  defaultPaneScreenshotStatePath,
  handlePaneScreenshotApi,
  handlePaneScreenshotImage,
  PaneScreenshotRegistry,
} from './pane-screenshots.js'
import { PaneMarkStore } from './pane-marks.js'
import { PaneSeen } from './pane-seen.js'
import { PaneViews } from './pane-views.js'
import { TileViews } from './tile-views.js'
import { PaneActivity } from './pane-activity.js'
import { tmuxSocketStateSuffix } from './tmux-socket-scope.js'
import { AgentInteractionBroker } from './agent-interaction-broker.js'
import { brokerChatInteractions } from './chat-interactions.js'
import { AgentRequestApi } from './agent-request-api.js'
import { answerAgentRequest, IdempotencyKeyMemory } from './agent-request-answers.js'
import { CompanionHub } from './companion.js'
import { captureRenderedCompanionOutput } from './companion-output.js'
import { ProviderUsageService } from './provider-usage.js'
import { ClaudePlanUsage } from './claude-plan-usage.js'
import { handleUsageApi } from './usage-api.js'
import { ExpoPushSender } from './expo-push.js'
import { PushApi } from './push-api.js'
import { PairingApi } from './pairing-api.js'
import { authorizeBearerOrSession, PairingRequestAuth, requestSuppliesBearer } from './pairing-auth.js'
import { PairingRegistry, defaultPairingDevicesPath, pairingAddresses, requestMatchesBearer } from './pairing.js'
import { PushDeviceRegistry } from './push-devices.js'
import { PushNotifier } from './push-notifier.js'
import { snapshotsHaveSameState } from './snapshot-state.js'
import { detectSessionRenames } from './session-renames.js'
import { stripAnsi } from './terminal-text.js'
import { TmuxResurrectSaver } from './tmux-resurrect-saver.js'
import { WsBacklog } from './ws-backlog.js'
import { chatHistoryBudget, chatMessageForClient } from './chat-replay.js'
import {
  AgentStatusRegistry,
  type AgentStatusChange,
} from './agent-status-registry.js'

const DEFAULT_PORT = 4310
const DEVELOPMENT_WEB_PORT = 5173
const SNAPSHOT_INTERVAL_MS = 1_000
const TRACKED_PROCESS_SCAN_MS = 15_000
const ARTIFACT_RETAIN_INTERVAL_MS = 60 * 60 * 1_000
const MAX_LIVE_MESSAGE_BYTES = 64 * 1024
const MAX_INFERENCE_TAIL_CHARS = 32 * 1024
const STATIC_ROOT = resolve(fileURLToPath(new URL('../dist/', import.meta.url)))
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "connect-src 'self' ws: wss:",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  // Web pane tiles embed localhost dev servers and confirmed https sites.
  "frame-src 'self' http://localhost:* http://127.0.0.1:* https:",
  // Attachments preview from object URLs (blob:) until, and after, they upload.
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
].join('; ')

type ClientState = {
  id: string
  socket: WebSocket
  subscribedPaneIds: Set<string>
  statusPaneIds: Set<string>
  /** Tiles the client reports showing now. */
  tilesOnScreen: Set<string>
  paneStreams: Map<string, PaneStreamState>
  lastStatus: Map<string, string>
  inputLimiter: TokenBucketRateLimiter
  paneResetGate: PaneResetGate
  inputQueue: Promise<void>
  violations: number
  releaseInteractions: (() => void) | null
  answeredRequestIds: IdempotencyKeyMemory
  releaseUsage: (() => void) | undefined
  /** Judges a growing outgoing queue by whether it drains, not by its size alone. */
  backlog: WsBacklog
  /** Per-chat byte budget the client asked for (the phone); undefined for full chats. */
  chatHistoryBytes: number | undefined
  /** Chats this client fetched in full with `chat_history`, kept whole from then on. */
  fullChatPanes: Set<string>
  /** Connected from this Mac, so a page the daemon opens shows where the user is. */
  local: boolean
}

type PaneStreamState = {
  seeding: boolean
  requestedGeneration: number
  sourceCols: number
  sourceRows: number
  task: Promise<void> | null
}

type PaneTextTail = {
  decoder: StringDecoder
  content: string
  lastChangedAt: number
}

function inputRateCost(byteLength: number): number {
  return 1 + Math.ceil(byteLength / 256)
}

function configuredPort(): number {
  const value = process.env.COMMANDO_PORT
  if (value === undefined) return DEFAULT_PORT
  if (!/^\d+$/.test(value)) throw new Error('COMMANDO_PORT must be an integer')
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('COMMANDO_PORT must be between 1 and 65535')
  }
  return port
}

function authToken(): string {
  const configured = process.env.COMMANDO_TOKEN
  if (configured === undefined) return randomBytes(32).toString('base64url')
  if (
    configured.length === 0 ||
    configured.length > 1_024 ||
    /[\u0000-\u0020\u007f]/.test(configured)
  ) {
    throw new Error('COMMANDO_TOKEN must be a non-empty token without whitespace')
  }
  return configured
}

function tokenDigest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function matchesToken(candidate: string | null, digest: Buffer): boolean {
  if (candidate === null || candidate.length > 1_024) return false
  return timingSafeEqual(tokenDigest(candidate), digest)
}

function requestHasValidToken(
  request: IncomingMessage,
  url: URL,
  digest: Buffer,
): boolean {
  return requestMatchesBearer(request, url, (candidate) => matchesToken(candidate, digest))
}

function requestUrl(request: IncomingMessage): URL | null {
  if (!request.url || request.url.length > 8_192) return null
  try {
    return new URL(request.url, 'http://127.0.0.1')
  } catch {
    return null
  }
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(body)
}

function send(client: ClientState, message: ServerMessage): boolean {
  if (client.socket.readyState !== WebSocket.OPEN) return false
  // Judge the backlog already queued, not the message itself, and by whether
  // it drains: a phone still downloading the connect burst is keeping up.
  const stalled = client.backlog.check(client.socket.bufferedAmount)
  if (stalled) {
    client.socket.close(1013, stalled)
    return false
  }
  if (message.type === 'chat_removed') client.fullChatPanes.delete(message.paneId)
  client.backlog.write(client.socket, JSON.stringify(chatMessageForClient(message, client.chatHistoryBytes, client.fullChatPanes)))
  return true
}

function sendError(
  client: ClientState,
  code: string,
  message: string,
  requestId?: string,
): void {
  send(client, { type: 'error', code, message, requestId })
}

function violation(
  client: ClientState,
  code: string,
  message: string,
  requestId?: string,
): void {
  client.violations += 1
  sendError(client, code, message, requestId)
  if (client.violations >= 8) client.socket.close(1008, 'Too many invalid messages')
}

function rawDataBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  return Buffer.concat(data)
}

function statusFingerprint(status: AgentStatus): string {
  return [
    status.provider,
    status.status,
    status.summary,
    status.source,
    status.confidence,
    JSON.stringify(status.details ?? null),
  ].join('\u001f')
}

function paneRenderingFingerprint(pane: CommandoSnapshot['panes'][number]): string {
  return JSON.stringify([
    pane.width,
    pane.height,
    pane.alternateOn,
    pane.cursorVisible,
    pane.cursorShape,
    pane.cursorBlinking,
    pane.scrollRegionUpper,
    pane.scrollRegionLower,
    pane.wrapFlag,
    pane.originFlag,
    pane.insertFlag,
    pane.keypadFlag,
    pane.keypadCursorFlag,
    pane.mouseAnyFlag,
    pane.mouseSgrFlag,
    pane.paneTabs,
  ])
}

function workspaceTargetError(
  workspace: SavedWorkspace,
  snapshot: CommandoSnapshot,
): string | null {
  if (!snapshot.sessions.some((session) => session.id === workspace.sessionId)) {
    return 'Workspace session does not exist'
  }

  const windows = new Map(snapshot.windows.map((window) => [window.id, window]))
  const panes = new Map(snapshot.panes.map((pane) => [pane.id, pane]))
  for (const group of workspace.groups) {
    const window = windows.get(group.windowId)
    if (!window || window.sessionId !== workspace.sessionId) {
      return `Workspace group ${group.id} references an invalid window`
    }
    for (const paneId of group.paneIds) {
      const pane = panes.get(paneId)
      if (
        !pane ||
        pane.sessionId !== workspace.sessionId ||
        pane.windowId !== group.windowId
      ) {
        return `Workspace group ${group.id} references an invalid pane`
      }
    }
  }
  return null
}

function contentType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case '.css':
      return 'text/css; charset=utf-8'
    case '.html':
      return 'text/html; charset=utf-8'
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.svg':
      return 'image/svg+xml'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.ico':
      return 'image/x-icon'
    case '.woff':
      return 'font/woff'
    case '.woff2':
      return 'font/woff2'
    default:
      return 'application/octet-stream'
  }
}

async function regularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function serveProductionAsset(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' })
    response.end()
    return
  }

  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    response.writeHead(400)
    response.end('Bad Request')
    return
  }

  if (pathname.includes('\0')) {
    response.writeHead(400)
    response.end('Bad Request')
    return
  }

  const requestedPath = resolve(STATIC_ROOT, pathname.replace(/^\/+/, ''))
  if (requestedPath !== STATIC_ROOT && !requestedPath.startsWith(`${STATIC_ROOT}${sep}`)) {
    response.writeHead(403)
    response.end('Forbidden')
    return
  }

  const path = (await regularFile(requestedPath))
    ? requestedPath
    : resolve(STATIC_ROOT, 'index.html')
  if (!(await regularFile(path))) {
    response.writeHead(404)
    response.end('Not Found')
    return
  }

  const metadata = await stat(path)
  response.writeHead(200, {
    'Cache-Control': path.endsWith('index.html')
      ? 'no-cache'
      : 'public, max-age=31536000, immutable',
    'Content-Length': metadata.size,
    'Content-Type': contentType(path),
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  })
  if (request.method === 'HEAD') {
    response.end()
    return
  }
  createReadStream(path).on('error', () => response.destroy()).pipe(response)
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.writable) {
    socket.destroy()
    return
  }
  const body = `${reason}\n`
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  )
}

async function repairStaleAgentHooks(): Promise<void> {
  try {
    const { repaired, staleBridgePaths, warnings } = await repairAgentStatusHooks()
    for (const warning of warnings ?? []) console.warn(`[commando] hook repair skipped ${warning}`)
    if (!repaired) return
    console.log(`[commando] repaired agent hooks pointing at ${staleBridgePaths.join(', ')}`)
  } catch (error) {
    console.error('[commando] failed to repair agent hooks', error)
  }
}

async function main(): Promise<void> {
  // Leased simulators show in Commando's tabs; agents' Argent boots them without opening Simulator.app.
  process.env.ARGENT_SIMULATOR_NO_WINDOW ??= '1'
  const port = configuredPort()
  const captureCleanup = await sweepStaleBoardCaptureProfiles()
  for (const error of captureCleanup.errors) console.warn('[commando] Board browser cleanup:', error)
  const networkAccess = createNetworkAccess(port)
  void pairingAddresses(port, networkAccess.listeners) // Warm optional DNS discovery without blocking startup.
  const token = authToken()
  const digest = tokenDigest(token)
  const agentHookToken = await loadOrCreateAgentHookToken()
  await repairStaleAgentHooks()
  const companionTokenDigest = tokenDigest(agentHookToken)
  const ownerEmail = configuredOwnerEmail()
  const authBaseURL = process.env.BETTER_AUTH_URL ?? `http://127.0.0.1:${port}`
  const auth = ownerEmail
    ? await createAuthService({
        ownerEmail,
        databasePath: configuredAuthDatabasePath(),
        secret: await configuredAuthSecret(),
        baseURL: authBaseURL,
        trustedOrigins: [...new Set([...networkAccess.trustedOrigins, authBaseURL])],
      })
    : null
  const protectedPorts = process.env.NODE_ENV === 'production'
    ? [port]
    : [port, DEVELOPMENT_WEB_PORT]
  const tmux = new TmuxClient(protectedPorts)
  const resurrectSaver = new TmuxResurrectSaver({
    onError: (error) => {
      console.error('[commando] tmux Resurrect save failed', error)
    },
  })
  const workspaces = new WorkspaceStore()
  const sessionBriefs = new SessionBriefStore()
  const sessionPreferences = new SessionPreferenceStore()
  const paneScreenshots = new PaneScreenshotRegistry({ statePath: defaultPaneScreenshotStatePath(port) })
  await sessionBriefs.load().catch((error: unknown) => {
    console.error('[commando] failed to load persisted session briefs', error)
  })
  const paneMarks = new PaneMarkStore()
  await paneMarks.load().catch((error: unknown) => {
    console.error('[commando] failed to load persisted pane marks', error)
  })
  const webPanes = new WebPaneService(undefined, Date.now, undefined, undefined,
    (paneId) => resolveWebPaneAgentSession(paneId), (paneId) => isWebPaneAgentRunning(paneId))
  await webPanes.load().catch((error: unknown) => {
    console.error('[commando] failed to load persisted web panes', error)
  })
  const webPaneAttachments = new WebPaneAttachmentStore()
  const webPaneAgentRequests = new WebPaneAgentRequests()
  const canvasSpotlight = new CanvasSpotlightStore()
  let canvasPush: CanvasPush | undefined
  const chatTileEvents = new ChatTileEvents({
    path: defaultChatTileEventsPath(port),
    publish: (paneId, events) => broadcast({ type: 'chat_tile_events', paneId, events }),
  })
  let guides: Guides | undefined
  const feedbackJournal = new FeedbackJournal()
  const pendingJournal = new PendingNotesJournal()
  feedbackJournal.removeExpired(FEEDBACK_JOURNAL_TTL_MS)
  webPaneAttachments.cleanup(new Set([
    ...pendingJournal.referencedAttachmentIds(),
    ...feedbackJournal.referencedAttachmentIds(),
  ]))
  let webPaneFeedback: WebPaneFeedbackStore
  let webPanePending: WebPanePendingStore
  const releaseAttachment = (attachmentId: string): void => {
    if (
      webPanePending?.referencedAttachmentIds().has(attachmentId) ||
      webPaneFeedback?.referencedAttachmentIds().has(attachmentId)
    ) return
    webPaneAttachments.remove(attachmentId)
  }
  // onDrain fires only at request time, safely after publishWebPanes exists.
  webPaneFeedback = new WebPaneFeedbackStore(
    feedbackJournal,
    (id) => {
      publishWebPanes()
      chatTileEvents.drained(id)
    },
    Date.now,
    releaseAttachment,
    (id, keys) => canvasPush?.acknowledge(id, keys),
  )
  webPanePending = new WebPanePendingStore(
    pendingJournal,
    releaseAttachment,
    new SentAnswerStore(),
    (id, url) => !readOnlyPane(webPanes.get(id)) && !isReadOnlyArtifactUrl(url, (artifactId) => redlineArtifacts.isReadOnly(artifactId)),
  )
  const readOnlyPane = (pane: WebPane | undefined) => isReadOnlyArtifactPane(pane, (id) => redlineArtifacts.isReadOnly(id))
  const chromiumEngine = new ChromiumEngine({
    boardCapture: { daemonOrigins: [...networkAccess.trustedOrigins, authBaseURL], daemonPorts: [port] },
    classify: (url) => webPanes.classify(url),
    onExternalNavigation: (webPaneId, navigatedUrl) => {
      if (readOnlyPane(webPanes.get(webPaneId))) return
      const pane = webPanes.repend(webPaneId, navigatedUrl)
      if (pane?.status === 'pending') publishWebPanes()
    },
    onTargetDown: (webPaneId) => webTileRelay.dropTile(webPaneId),
    onPageTitle: (webPaneId, title) => {
      if (webPanes.setTitle(webPaneId, title)) publishWebPanes()
      chatTileEvents.retitle(webPaneId, title)
    },
    // Page answers land in the daemon's pending store first — a tile with no
    // connected viewer (hidden tab, other session focused) must not drop them.
    onPageResponse: createPageResponseHandler({
      pane: (id) => webPanes.get(id), readOnlyArtifact: (id) => redlineArtifacts.isReadOnly(id), pending: webPanePending,
      publish: (id, pending) => webTileRelay.broadcastPending(id, pending),
    }),
    onPageNavigated: (webPaneId, pageUrl) => {
      const pane = webPanes.get(webPaneId)
      if (!pane || readOnlyPane(pane) || isReadOnlyArtifactUrl(pageUrl, (id) => redlineArtifacts.isReadOnly(id))) return
      webTileRelay.broadcastPending(webPaneId, webPanePending.setPage(webPaneId, pageUrl))
    },
    onPageQuestions: (webPaneId, snapshot, pageUrl) => {
      if (webPanes.get(webPaneId) && !readOnlyPane(webPanes.get(webPaneId))) webTileRelay.broadcastQuestions(webPaneId, pageUrl, snapshot)
    },
  })
  const webTileRelay = new WebTileRelay({
    engine: chromiumEngine,
    service: webPanes,
    readOnlyArtifact: (id) => redlineArtifacts.isReadOnly(id),
    pendingNotes: (webPaneId) => webPanePending.snapshot(webPaneId),
  })
  const agentChatRequests = new AgentChatRequests(() => broadcast(webPanesMessage()))
  const webPanesMessage = (): ServerMessage => buildWebPanesMessage(webPanes, {
    feedback: webPaneFeedback.info(),
    navigateRequests: webPaneAgentRequests.navigateRequests(),
    agentChatRequests: agentChatRequests.pending(),
    spotlightRequests: canvasSpotlight.pending(),
    reloads: webPaneAgentRequests.reloads(),
  })
  // Declared before publishWebPanes, which keeps tabs' artifact registrations alive.
  const boardOptions = {
    origin: `http://127.0.0.1:${port}`,
    root: defaultBoardsPath(port), snapshotRoot: defaultBoardSnapshotsPath(port), webPanes,
    artifacts: undefined as RedlineArtifactRegistry | undefined,
    onChange: undefined as ((targetId: string, rev: number) => void) | undefined,
    onError: (error: unknown) => console.warn('[commando] Board capture/persistence failed', error),
    onRead: undefined as ((targetId: string) => void) | undefined,
  }
  const boards = new BoardStore(boardOptions)
  const boardThumbCache = new BoardThumbCache({ root: defaultBoardThumbsPath(port), origin: `http://127.0.0.1:${port}`, capture: (url, w, h) => chromiumEngine.screenshot(url, w, h), capturePage: (url, w, h, destination) => chromiumEngine.screenshotPage(url, w, h, destination) })
  const boardPreviewQueue = new BoardPreviewQueue(boardOptions.onError)
  const boardLinkPreviews = new BoardLinkPreviews({ store: boards, thumbs: boardThumbCache, statePath: defaultBoardLinkPreviewsPath(port) })
  const boardThumbWorker = new BoardThumbWorker(boards, boardThumbCache, boardPreviewQueue, boardLinkPreviews)
  const boardLinkHarvest = new BoardLinkHarvest(boards, port)
  boardOptions.onRead = (targetId) => boardThumbWorker.enqueue(targetId)

  const redlineArtifacts = new RedlineArtifactRegistry({ readOnlyRoot: defaultBoardSnapshotsPath(port), statePath: defaultRedlineArtifactStatePath(port), retainedIds: [...boards.artifactIds(), ...webPanes.retainedUrls().flatMap((url) => redlineArtifactId(url) ?? [])] })
  boardOptions.artifacts = redlineArtifacts
  /** The registrations inline reply embeds show; set once the embed resolver exists (below). */
  let embedArtifactIds = (): readonly string[] => []
  /** Keeps artifact registrations alive while a live, parked or closed tab, a board or a chat reply points at them. */
  const retainTabArtifacts = (): void => {
    boards.prune()
    redlineArtifacts.retain([...webPanes.retainedUrls().flatMap((url) => redlineArtifactId(url) ?? []), ...boards.artifactIds(), ...embedArtifactIds()])
  }
  /**
   * Single funnel for web-pane changes: closes engine targets and tile
   * streams that no longer correspond to an open chromium tile, then
   * broadcasts the new list.
   */
  let publishedClosedTabOwners = ''
  const tileViews = new TileViews(join(homedir(), '.commando', `tile-views${tmuxSocketStateSuffix()}.json`))
  /** Called when a client reports its tiles or goes, and when tiles change, so a closed tile goes off screen. */
  const refreshTileViews = (): void => {
    const live = new Set(webPanes.list().map((pane) => pane.id))
    tileViews.update(new Set([...clients].flatMap((client) => [...client.tilesOnScreen]).filter((id) => live.has(id))))
  }
  const publishWebPanes = (): void => {
    captureOpenBoardTabs()
    const streamable = new Set(
      webPanes
        .list()
        .filter((pane) => pane.engine === 'chromium' && pane.status === 'open' && !readOnlyPane(pane))
        .map((pane) => pane.id),
    )
    chromiumEngine.syncTiles(streamable)
    webTileRelay.dropStale(streamable)
    const liveIds = new Set(webPanes.list().map((pane) => pane.id))
    refreshTileViews()
    // Parked tiles come back with the same id, so they keep their times.
    tileViews.retain(new Set([...liveIds, ...webPanes.retainedIds()]))
    webPaneFeedback.retain(liveIds)
    webPanePending.retain(liveIds)
    canvasThreads.retain(new Set([...liveIds, ...webPanes.retainedIds()]))
    webPaneAgentRequests.retain(liveIds)
    canvasSpotlight.retain(liveIds)
    canvasPush?.retain(liveIds)
    guides?.retain(liveIds)
    canvasWatch.sync(webPanes.list())
    retainTabArtifacts()
    publishedClosedTabOwners = webPanes.closedTabOwners()
    broadcast(webPanesMessage())
  }
  const notes = new NoteVaultManager()
  const linear = new LinearService()
  const githubOffReason = githubDisabledReason(process.env, port, DEFAULT_PORT)
  if (githubOffReason) console.log(`[commando] ${githubOffReason}`)
  const boardPrRecords = new PanePrRecords(defaultPanePrRecordsPath(port))
  const seededBoardTargets = new Set<string>()
  // Observe existing reads without adding a GitHub poll or changing PR service behavior.
  const prs = new class extends PrService {
    override async listPanePullRequests(...args: Parameters<PrService['listPanePullRequests']>) {
      const list = await super.listPanePullRequests(...args)
      const pane = snapshot.panes.find((p) => p.targetId === list.targetId)
      try {
        for (const pr of [...list.pullRequests, ...list.impacted ?? []]) boards.capturePr(list.targetId, pr, pane && sessionBriefs.get(pane.id)?.agentSession)
      } catch (error) { boardOptions.onError(error) }
      return list
    }
  }({ githubDisabledReason: githubOffReason, panePrRecordsPath: defaultPanePrRecordsPath(port) })
  let cloudTaskStore: CloudTaskStore | undefined
  let cloudTasks: CloudTaskService | undefined
  try {
    cloudTaskStore = new CloudTaskStore(resolve(process.env.COMMANDO_CLOUD_TASKS_PATH ?? `${homedir()}/.commando/cloud-tasks.sqlite`))
    cloudTasks = new CloudTaskService({ store: cloudTaskStore, providers: createCloudConnections() })
  } catch {
    cloudTaskStore?.close()
    cloudTaskStore = undefined
    // Storage failure must not reset task history or take local tmux offline.
    console.error('[commando] Cloud task storage unavailable; cloud routes are disabled')
  }
  const gitWorktrees = new GitWorktreeService(undefined, { worktreesParent: worktreesParentFromEnv(process.env) })
  const paneRepos = new PaneRepoResolver((directory) => gitWorktrees.probe(directory))
  // The profile store is set up further down; this only runs when a pane starts.
  const tmuxCreator = new TmuxCreator(runTmuxCreateCommand, tmuxSocketArgsFromEnv(), gitWorktrees, undefined, undefined,
    async () => defaultClaudeProfile(await agentProfilePreferences.claudeProfiles({ includeHidden: false }))?.configDir)
  const clients = new Set<ClientState>()
  const paneTextTails = new Map<string, PaneTextTail>()
  const companionOutputTails = new Map<string, string>()
  // Pane ids belong to the tmux server, which outlives daemon restarts.
  const paneActivity = new PaneActivity(join(homedir(), '.commando', `pane-activity${tmuxSocketStateSuffix()}.json`))
  const agentStatuses = new AgentStatusRegistry({ lastActivity: (paneId) => paneActivity.settledAt(paneId) })
  const isWebPaneAgentRunning = (paneId: string): boolean => {
    const pane = paneForId(paneId)
    if (!pane || pane.dead) return false
    const hook = agentStatuses.liveHookStatus(paneId, pane.command)
    return processStatusForPane(pane).provider !== 'unknown' || (hook !== undefined && hook.provider !== 'unknown')
  }
  const resolveWebPaneAgentSession = (paneId: string): AgentSessionRef | undefined => {
    const pane = paneForId(paneId)
    if (!pane || pane.dead) return undefined
    const foreground = processStatusForPane(pane).provider
    const hook = agentStatuses.liveHookStatus(paneId, pane.command)
    // Ignore delegated child agents and process/title inference. Hooks can arrive
    // before the brief sync, so prefer fresh foreground evidence when available.
    if (hook?.agentSessionId && /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(hook.agentSessionId) &&
      hook.provider !== 'unknown' && (foreground === 'unknown' || hook.provider === foreground)) {
      return { provider: hook.provider, id: hook.agentSessionId }
    }
    const brief = sessionBriefs.get(paneId)
    if (brief?.agentSessionEnded || brief?.targetId !== pane.targetId || brief.sessionId !== pane.sessionId) return undefined
    return brief.agentSession
  }
  const paneSeen = new PaneSeen(join(homedir(), '.commando', `pane-seen${tmuxSocketStateSuffix()}.json`))
  const paneViews = new PaneViews(join(homedir(), '.commando', `pane-views${tmuxSocketStateSuffix()}.json`))
  const lastPaneInputAt = new Map<string, number>()
  // The hub is created further down; resumes read a chat's current settings from it.
  let chatResumeSettings = (_paneId: string): ChatResumeSettings | undefined => undefined
  const chatEnv = Object.fromEntries((['COMMANDO_PORT', 'COMMANDO_AGENT_HOOK_TOKEN_PATH', 'COMMANDO_CHAT_IMAGES_DIR', 'COMMANDO_CHAT_PLANS_DIR', 'ARGENT_SIMULATOR_NO_WINDOW'] as const)
    .flatMap((key) => process.env[key] && (key !== 'COMMANDO_PORT' || process.env[key] !== '4310') ? [[key, process.env[key]!]] : []))
  // Chats switched to Claude Code: what they held, and the way back.
  const chatHandoffs = new ChatHandoffStore(undefined, Date.now, (error) => console.error('[commando] chat handoff state failed', error))
  await chatHandoffs.load()
  const chatReturnCommand = (handoff: ChatHandoff): string | null => (
    buildHandoffReturnCommand(handoff, COMMANDO_AGENT_LAUNCHER, chatEnv)
  )
  const agentResume = new AgentResumeService({
    chatLauncher: COMMANDO_AGENT_LAUNCHER,
    chatSettings: (paneId) => chatResumeSettings(paneId),
    chatReturnCommand: (sessionId) => {
      const handoff = chatHandoffs.get(sessionId)
      return handoff && handoff.returnedAt === undefined ? chatReturnCommand(handoff) ?? undefined : undefined
    },
    chatEnv,
    currentPane: (targetId) => snapshot.panes.find((pane) => pane.targetId === targetId),
    sendCommand: async (pane, command, options) => {
      if (options?.clearLine) {
        // Ctrl-C discards the line at any bash, zsh (emacs or vi keymap) or fish prompt, where
        // Ctrl-U can leave text after the cursor or vi mode can splice the command into it. It
        // would interrupt a program, so the pane is read fresh, not from the last snapshot.
        if (!isShellCommand(await tmux.paneCurrentCommand(pane.id))) throw new Error('the pane is running something now')
        await tmux.sendBytes(pane.sessionId, pane.id, new Uint8Array([0x03]))
      }
      await tmux.sendText(pane.sessionId, pane.id, command)
      await tmux.sendKey(pane.sessionId, pane.id, 'Enter')
    },
    readPromptLine: (pane) => tmux.promptLine(pane.id),
    readPaneTail: (pane) => tmux.paneTail(pane.id),
    terminalAttached: (pane) => tmux.terminalAttached(pane.id),
    lastInputAt: (paneId) => lastPaneInputAt.get(paneId),
    pathExists: (path) => stat(path).then((value) => value.isDirectory(), () => false),
    onChange: (change) => {
      broadcast(change.type === 'upsert'
        ? { type: 'agent_resume', resume: change.resume }
        : { type: 'agent_resume_removed', targetId: change.targetId })
    },
    onError: (error) => {
      console.error('[commando] agent resume failed', error)
    },
  })
  await agentResume.load()
  let companion: CompanionHub | null = null
  let pushNotifier: PushNotifier | null = null
  let schedules: ScheduleService | null = null
  let companionClientCount = 0
  let companionPublishTimer: NodeJS.Timeout | undefined
  const companionOutputRefreshTimers = new Map<string, NodeJS.Timeout>()
  const companionOutputGenerations = new Map<string, number>()
  let syncingRequiredSessions = false
  let requiredSessionsResyncPending = false
  let snapshot: CommandoSnapshot = {
    revision: 0,
    capturedAt: Date.now(),
    sessions: [],
    windows: [],
    panes: [],
    ports: [],
  }
  // Keep this paired with snapshot: discovery can change tmux.serverId before failing.
  let snapshotServerId: string | null = null
  let snapshotRefresh: Promise<CommandoSnapshot> | null = null
  // Until tmux has been read once, an empty snapshot must not look like every pane closed.
  let snapshotReady = false
  // A lease's pane must be missing from two reads in a row, so one empty or failed tmux read releases nothing.
  let previousPaneIds = new Set<string>()
  // Kept one snapshot past a pane's exit, so tabs pruned with it still find their owner.
  const paneTargets = new Map<string, string>()
  // Releases wait for the listener, so a daemon that fails to bind its port never touches devices.
  let listening = false
  let snapshotRevision = 0
  let outputRevision = 0
  let lastTmuxError = ''
  let structuralRefreshTimer: NodeJS.Timeout | undefined

  const pairing = new PairingRegistry(defaultPairingDevicesPath(port))
  const pairingAuth = new PairingRequestAuth(pairing)
  await pairing.load()
  // Management remains owner-only. Devices inherit exactly the existing bearer scope.
  const requestIsOwnerAuthorized = (request: IncomingMessage, url: URL): Promise<boolean> => authorizeBearerOrSession(
    request, url,
    () => requestHasValidToken(request, url, digest),
    async () => (await auth?.hasSession(request)) === true,
  )
  const requestIsAuthorized = (request: IncomingMessage, url: URL): Promise<boolean> => authorizeBearerOrSession(
    request, url,
    () => requestHasValidToken(request, url, digest) || pairingAuth.authorize(request, url),
    async () => (await auth?.hasSession(request)) === true,
  )
  const hosts = new HostRegistry()
  const hostsHealth = new HostsHealthMonitor(hosts)
  const hostsApi = new HostsApi(hosts, hostsHealth, requestIsOwnerAuthorized)
  const hostsProxy = new HostsProxy(hosts, requestIsOwnerAuthorized)
  const pairingApi = new PairingApi(pairing, requestIsOwnerAuthorized, () => pairingAddresses(port, networkAccess.listeners), (request, url) => (
    requestHasValidToken(request, url, digest) || (typeof request.headers.origin === 'string' && networkAccess.trustedOrigins.includes(request.headers.origin))
  ))

  const controlHub = new ControlHub({
    app: new ControlHelperApp({ port, tokenFile: configuredAgentHookTokenPath() }),
    settings: new ControlSettingsStore(defaultControlSettingsPath(port)),
    authorize: requestIsAuthorized,
    authorizeHelper: (request, url) => !isLoopbackAddress(request.socket.remoteAddress) ? 'forbidden'
      : requestHasValidToken(request, url, companionTokenDigest) ? 'ok' : 'unauthorized',
    deviceName: (request) => {
      const id = pairingAuth.deviceId(request)
      return id ? pairing.list().find((device) => device.id === id)?.deviceName : undefined
    },
    reject: rejectUpgrade,
  })
  const controlApi = new ControlApi({
    hub: controlHub,
    files: new ControlFiles(),
    ownerAuthorized: requestIsOwnerAuthorized,
    // Browsers name the page behind every change they send; native apps, which hold their own credentials, name none.
    trustedMutation: (request, url) => requestSuppliesBearer(request, url) || request.headers.origin === undefined ||
      networkAccess.trustedOrigins.includes(request.headers.origin),
  })

  const broadcast = (message: ServerMessage): void => {
    for (const client of clients) send(client, message)
  }

  const boardChanges = new BoardChangeNotifications((targetId, rev) => broadcast({ type: 'board:changed', targetId, rev }))
  boardOptions.onChange = (targetId, rev) => {
    try { retainTabArtifacts() } catch (error) { boardOptions.onError(error) }
    boardChanges.enqueue(targetId, rev)
    boardThumbWorker.enqueue(targetId)
  }

  const reportBackPort = configuredReportBackPort(process.env, port, DEFAULT_PORT)
  const reportBackStatePath = port === DEFAULT_PORT
    ? defaultReportBackStatePath()
    : (process.env.COMMANDO_REPORT_BACK_STATE_PATH ?? join(homedir(), '.commando', `report-back-state-${port}.json`))
  const reportBackStore = new ReportBackStore({ statePath: reportBackStatePath })
  const broadcastReportBack = (task: ReportBackTaskSnapshot): void => {
    broadcast({ type: 'report_back_updated', task })
  }
  const reportBackMcp = reportBackPort !== null
    ? new ReportBackMcpServer({
        store: reportBackStore,
        port: reportBackPort,
        onTaskUpdated: broadcastReportBack,
      })
    : null
  const reportBackApi = new ReportBackApi({
    store: reportBackStore,
    ownerAuthorized: requestIsOwnerAuthorized,
    listenerStatus: () => reportBackMcp?.listenerStatus() ?? { enabled: false },
    funnelStatus: () => funnelStatus(),
    onTaskUpdated: broadcastReportBack,
  })

  const simLeaseStatePath = defaultSimLeaseStatePath(port)
  const simLeaseRegistry = new SimLeaseRegistry({ statePath: simLeaseStatePath, pool: new SimPoolRegistry({ statePath: defaultSimPoolStatePath() }) })
  const simPoolReaper = simPoolReaperEnabled(process.env, port, DEFAULT_PORT) ? new SimPoolReaper({
    poolUdids: () => simLeaseRegistry.pool.list().map((member) => member.udid),
    isHeld: (udid) => simLeaseRegistry.isHeld(udid),
    otherLeasedUdids: () => leasedUdidsInSiblingFiles(simLeaseStatePath),
    runner: runSimTool,
    log: (message) => console.log(`[sim-pool] ${message}`),
  }) : undefined

  const publishedBriefs = new Map(sessionBriefs.values().map((brief) => [brief.paneId, brief]))
  const briefTargetIds = new Map<string, string>()

  const publishPaneMark = (mark: PaneMark): void => {
    broadcast({ type: 'pane_mark', mark })
  }

  // Keep asynchronous repo joins in publication order, including initial snapshots.
  let briefPublication = Promise.resolve()
  const queueBriefPublication = (action: () => Promise<void>): Promise<void> => {
    briefPublication = briefPublication.then(action)
      .catch((error: unknown) => console.error('[commando] failed to publish session brief', error))
    return briefPublication
  }

  // Set once the device lock queue exists (it needs Commander relays, created later).
  let deviceClaims: (() => Map<string, { sessionName: string; claims: DeviceLockClaim[] }>) | undefined
  // Set once the agent host hub exists: the commando-ui questions its chats wait on.
  let chatBlockAsks: Pick<AgentHostHub, 'blockAsks' | 'blockAskPanes'> | undefined
  const clientBriefDependencies = () => ({
    panes: snapshot.panes,
    leases: () => simLeaseRegistry.list(leasePaneExists),
    resolveRepos: (paths: string[]) => paneRepos.resolve(paths),
    devices: () => deviceClaims?.() ?? new Map(),
    blockAsks: (paneId: string) => chatBlockAsks?.blockAsks(paneId) ?? [],
    blockAskPanes: () => (chatBlockAsks?.blockAskPanes() ?? []).flatMap((paneId) => {
      const pane = snapshot.panes.find((candidate) => candidate.id === paneId)
      const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      return session ? [{ paneId, sessionName: session.name }] : []
    }),
  })
  let askBriefer: AskBriefer | undefined
  let startAskBriefsWhenReady: (() => void) | undefined
  const decorateAskBriefs = (brief: SessionBrief): SessionBrief => askBriefer ? askBriefer.decorate(brief) : brief
  const clientSessionBrief = async (brief: SessionBrief): Promise<SessionBrief> => decorateAskBriefs((
    await assembleClientSessionBriefs([brief], clientBriefDependencies(), false)
  )[0])
  const clientSessionBriefs = async (): Promise<SessionBrief[]> => Promise.all((
    await assembleClientSessionBriefs(sessionBriefs.values(), clientBriefDependencies())
  ).map(decorateAskBriefs))

  const reconcileWebPaneAgentSession = (paneId: string): boolean => {
    const pane = snapshot.panes.find((candidate) => candidate.id === paneId)
    return pane ? webPanes.reconcileAgentSession({
      anchorPaneId: pane.id, sessionId: pane.sessionId, windowId: pane.windowId,
    }) : false
  }

  const publishSessionBrief = (brief: SessionBrief): Promise<void> => {
    try { boards.captureBrief(brief) } catch (error) { boardOptions.onError(error) }
    if (reconcileWebPaneAgentSession(brief.paneId)) publishWebPanes()
    const pane = snapshot.panes.find((candidate) => candidate.id === brief.paneId)
    const previousTargetId = briefTargetIds.get(brief.paneId)
    const previous = previousTargetId === undefined || previousTargetId === pane?.targetId
      ? publishedBriefs.get(brief.paneId) ?? null
      : null
    publishedBriefs.set(brief.paneId, brief)
    if (pane) {
      briefTargetIds.set(brief.paneId, pane.targetId)
      void paneMarks.observeBrief(pane.targetId, previous, brief)
        .then((mark) => { if (mark) publishPaneMark(mark) })
        .catch((error: unknown) => {
          console.error('[commando] failed to record pane mark activity', error)
        })
    }
    return queueBriefPublication(async () => {
      broadcast({ type: 'session_brief', brief: await clientSessionBrief(brief) })
    })
  }

  const invalidateCompanionOutputRefresh = (paneId: string): void => {
    const timer = companionOutputRefreshTimers.get(paneId)
    if (timer) clearTimeout(timer)
    companionOutputRefreshTimers.delete(paneId)
    companionOutputGenerations.set(paneId, (companionOutputGenerations.get(paneId) ?? 0) + 1)
  }

  const sendAgentStatusChange = (client: ClientState, change: AgentStatusChange): void => {
    if (!change) return
    if (change.type === 'remove') {
      client.lastStatus.delete(change.paneId)
      send(client, { type: 'agent_status_removed', paneId: change.paneId })
      return
    }
    const fingerprint = statusFingerprint(change.status)
    if (client.lastStatus.get(change.status.paneId) === fingerprint) return
    if (send(client, { type: 'agent_status', status: change.status })) {
      client.lastStatus.set(change.status.paneId, fingerprint)
    }
  }

  let observeCommanderStatus: ((change: AgentStatusChange, restored?: boolean) => void) | undefined
  // Set once Commander's transcript lookup exists; statuses can publish before then.
  let seedPaneActivity: ((status: AgentStatus) => void) | undefined
  let reconcileCommander: (() => void) | undefined

  const publishAgentStatusChange = (change: AgentStatusChange, restored = false): void => {
    observeCommanderStatus?.(change, restored)
    if (change?.type === 'remove') paneActivity.forget(change.paneId)
    if (change?.type === 'upsert') {
      const activity = paneActivity.record(change.status)
      if (activity) broadcast({ type: 'pane_activity', activity })
      seedPaneActivity?.(change.status)
      if (reconcileWebPaneAgentSession(change.status.paneId)) publishWebPanes()
      void canvasPush?.statusChanged(change.status.paneId)
      void guides?.statusChanged(change.status.paneId)
    }
    for (const client of clients) sendAgentStatusChange(client, change)
    if (change && companionClientCount > 0) {
      if (change.type === 'remove') {
        invalidateCompanionOutputRefresh(change.paneId)
        companionOutputTails.delete(change.paneId)
      } else if (
        change.status.source === 'hook' &&
        (change.status.status === 'done' || change.status.status === 'failed')
      ) {
        if (paneTextTails.has(change.status.paneId)) {
          scheduleCompanionOutputRefresh(change.status.paneId)
        } else {
          primeStatusTail(change.status.paneId)
        }
      }
      syncRequiredSessions()
      if (
        change.type === 'upsert' &&
        companionObservesLiveOutput(change.status.paneId)
      ) primeStatusTail(change.status.paneId)
    }
    if (change) companion?.publish()
    if (restored) pushNotifier?.observe(change)
    else pushNotifier?.handleStatusChange(change)
    if (change?.type === 'upsert') {
      schedules?.observeStatus(change.status.paneId, change.status.status, change.status.summary)
        .catch((error: unknown) => console.error('[commando] scheduled run status update failed', error))
    }
    if (change) {
      const pane = paneForId(change.type === 'remove' ? change.paneId : change.status.paneId)
      const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      if (pane && session) {
        const statuses = agentStatuses.values().filter((status) => (
          paneForId(status.paneId)?.sessionId === session.id
        ))
        void sessionBriefs
          .syncFromStatuses(session.id, session.name, statuses, Date.now(), (paneId) => {
            const statusPane = paneForId(paneId)
            return statusPane && processStatusForPane(statusPane).provider
          })
          .then((briefs) => {
            for (const brief of briefs) publishSessionBrief(brief)
          })
          .catch((error: unknown) => {
            console.error('[commando] failed to update session brief', error)
          })
      }
    }
  }

  const reportTmuxError = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error)
    if (message !== lastTmuxError) {
      console.error(`[commando] tmux: ${message}`)
      lastTmuxError = message
    }
  }

  const paneForId = (paneId: string) =>
    snapshot.panes.find((pane) => pane.id === paneId)

  const paneExists = (paneId: string): boolean => paneForId(paneId) !== undefined
  const shellPaneForId = (paneId: string) =>
    snapshot.shells?.find((shell) => shell.pane.id === paneId)?.pane
  /**
   * A pane a client can stream and type into: a listed one, or a Terminal-tab shell. Shells are
   * terminals only; agent status, hooks, tabs and everything else keep to `paneForId`.
   */
  const streamPaneForId = (paneId: string) => paneForId(paneId) ?? shellPaneForId(paneId)
  const streamPaneExists = (paneId: string): boolean => streamPaneForId(paneId) !== undefined
  const leasePaneExists = (paneId: string): boolean => !snapshotReady || paneExists(paneId) || previousPaneIds.has(paneId)

  // Chat panes: agent hosts inside tmux panes connect here (see agent-host/).
  // The checkout's host fingerprint, re-read at most every 10 s, flags hosts left behind by a merge.
  let hostBuildCache: { at: number; build: Promise<string | undefined> } | undefined
  let lastHostBuild: string | undefined
  const currentHostBuild = (): Promise<string | undefined> => {
    if (!hostBuildCache || Date.now() - hostBuildCache.at > 10_000) {
      // A read that fails mid-checkout keeps the last good fingerprint, so the banner does not flicker.
      hostBuildCache = { at: Date.now(), build: agentHostBuild().then((build) => (lastHostBuild = build), () => lastHostBuild) }
    }
    return hostBuildCache.build
  }
  const interactions = new AgentInteractionBroker()
  const chatImages = new ChatImageStore(undefined, (message) => console.warn(`[chat-images] ${message}`))
  const replyResources = new ChatReplyResources(undefined, (message) => console.warn(`[chat-resources] ${message}`))
  const replyImages = new ChatReplyImages(chatImages, undefined, (message) => console.warn(`[chat-images] ${message}`))
  // A new embed is retained as it registers; the shared retain set catches up shortly after, once per burst.
  let embedRetainTimer: ReturnType<typeof setTimeout> | undefined
  const replyEmbeds = new ChatReplyEmbeds({
    artifacts: redlineArtifacts,
    log: (message) => console.warn(`[chat-embeds] ${message}`),
    onRetainedChange: () => {
      if (embedRetainTimer) return
      embedRetainTimer = setTimeout(() => {
        embedRetainTimer = undefined
        try { retainTabArtifacts() } catch (error) { console.warn('[chat-embeds] Could not retain embed registrations', error) }
      }, 1000)
      embedRetainTimer.unref?.()
    },
  })
  embedArtifactIds = () => replyEmbeds.retainedIds()
  const replyDiagrams = new ChatReplyDiagrams(chatImages, { log: (message) => console.warn(`[chat-diagrams] ${message}`) })
  // A turn can launch a background run and finish between two external-run polls, so report it as it happens.
  let noteChatBusy: ((paneId: string) => void) | undefined
  const modelCatalog = new ModelCatalog()
  const sessionNamer = new SessionNamer({
    catalogs: () => modelCatalog.list(),
    imagePath: (image) => chatImages.path(image.id),
    fingerprint: (model) => loginFingerprint(model),
  })
  // One plan-limits reading per Claude login for all its chats (the endpoint is rate limited per account).
  const claudePlanUsage = new ClaudePlanUsage({
    logins: () => agentHosts.claudeLogins(),
    deliver: (configDir, usage) => agentHosts.deliverPlanUsage(configDir, usage),
    log: (message) => console.warn(`[commando] ${message}`),
  })
  claudePlanUsage.start()
  const recordCreatedPullRequests = (paneId: string, refs: PanePrRef[]): void => {
    const targetId = paneForId(paneId)?.targetId
    if (!targetId) return
    try { for (const ref of refs) boards.capturePr(targetId, ref, sessionBriefs.get(paneId)?.agentSession) }
    catch (error) { boardOptions.onError(error) }
    void prs.recordPanePullRequests(targetId, refs).catch((error: unknown) => console.error('[commando] failed to record created PRs', error))
  }
  const recordImpactedPullRequests = (paneId: string, reports: PrImpactReport[]): void => {
    const targetId = paneForId(paneId)?.targetId
    if (targetId) void prs.recordPaneImpacts(targetId, reports).then(() => prs.listPanePullRequests(targetId)).catch((error: unknown) => console.error('[commando] failed to record impacted PRs', error))
  }
  const agentHosts: AgentHostHub = new AgentHostHub({
    onSessionInfo: (session) => void modelCatalog.record(session),
    dismissedAsks: (paneId) => sessionBriefs.get(paneId)?.dismissedAsks ?? [],
    // Block asks are derived, never stored: only the client's copy of the brief changes.
    onBlockAsks: (paneId) => {
      const pane = paneForId(paneId)
      const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      const brief = sessionBriefs.get(paneId) ?? (pane && session ? withSimulatorClaim(null, pane, session.name) : null)
      if (brief) void queueBriefPublication(async () => broadcast({ type: 'session_brief', brief: await clientSessionBrief(brief) }))
    },
    onPullRequestsCreated: recordCreatedPullRequests,
    onPullRequestsImpacted: recordImpactedPullRequests,
    planUsage: claudePlanUsage,
    currentHostBuild,
    paneExists,
    targetIdFor: (paneId) => paneForId(paneId)?.targetId,
    broadcast: (message) => {
      if (message.type === 'chat_session' && (message.session.status === 'running' || message.session.status === 'waiting')) noteChatBusy?.(message.paneId)
      // An idle chat can take the redline answers that arrived while it worked.
      if (message.type === 'chat_session' && message.session.status === 'idle') void canvasPush?.statusChanged(message.paneId)
      broadcast(message)
    },
    verifyHost: async (paneId, hostPid) => {
      const rows = parseProcessTable(await readProcessTable())
      const known = paneForId(paneId)?.processId
      if (known !== undefined && hostRunsInPane(rows, hostPid, known)) return true
      // After respawn-pane the snapshot can still hold the old pane process; ask tmux.
      const current = Number((await runTmuxCreateCommand([...tmuxSocketArgsFromEnv(), 'display-message', '-p', '-t', paneId, '#{pane_pid}']).catch(() => '')).trim())
      return Number.isInteger(current) && current > 0 && current !== known && hostRunsInPane(rows, hostPid, current)
    },
    // A chat's requests and status show where a terminal agent's do: island, phone, push and the HUD.
    interactions: brokerChatInteractions({
      registry: agentStatuses,
      broker: interactions,
      publish: publishAgentStatusChange,
      answer: (paneId, chatRequestId, answer) => agentHosts.answerInteraction(paneId, chatRequestId, answer),
      log: (message) => console.warn(message),
    }),
    log: (message) => console.log(message),
    handoffs: chatHandoffs,
    replyResources: (items, cwd) => replyResources.attach(items, cwd),
    // HTML mock-ups and canvas boards use image syntax too, so they resolve with the images.
    replyImages: async (items, cwd) => replyEmbeds.attach(await replyImages.attach(items, cwd), cwd),
    replyDiagrams: (items, cwd, wait) => replyDiagrams.attach(items, cwd, wait),
    onHandoffsChange: () => publishChatHandoffs(),
  })
  chatBlockAsks = agentHosts
  const prAutofix = new PrAutofixWatcher(new PrAutofixStore(), {
    snapshot: (repo, number, targetId) => prs.autofixSnapshot(repo, number, targetId),
    linkedPrs: async (targetId) => (await prs.listPanePullRequests(targetId)).pullRequests,
    target: (targetId) => {
      const pane = snapshot.panes.find((pane) => pane.targetId === targetId)
      const chat = pane && agentHosts.states().find((chat) => chat.paneId === pane.id)
      if (!pane || !chat || chat.session.status === 'closed') return undefined
      return { paneId: pane.id, connected: chat.hostConnected, busy: chat.session.status !== 'idle' }
    },
    send: (paneId, prompt, round) => {
      // The prompt names its card so the chat shows the card instead of the raw text.
      const id = chatTileEvents.reserveId()
      const sent = agentHosts.send(paneId, `${prompt}\n${tileEventMarker([id])}`, randomUUID(), [], agentHosts.takesTurnFlow(paneId) ? { delivery: 'queue' } : {})
      const sessionId = agentHosts.states().find((chat) => chat.paneId === paneId)?.session.sessionId
      if (sent) chatTileEvents.autofix({ ...round, id, paneId, ...(sessionId ? { sessionId } : {}) })
      return sent
    },
    log: (error) => console.error('[commando] PR auto-fix failed', error),
  })
  const externalAgents = new ExternalAgentWatcher({
    panes: () => {
      const hosts = new Map(agentHosts.states().map((chat) => [chat.paneId, chat.session]))
      return snapshot.panes.map((pane) => ({ paneId: pane.id, panePid: pane.processId, hostPid: hosts.get(pane.id)?.hostPid, sessionId: hosts.get(pane.id)?.sessionId, status: hosts.get(pane.id)?.status, cwd: hosts.get(pane.id)?.cwd, configDir: hosts.get(pane.id)?.configDir }))
    },
    publish: (paneId, runs) => broadcast({ type: 'chat_external_runs', paneId, runs }),
  })
  noteChatBusy = (paneId) => externalAgents.noteBusy(paneId)
  chatResumeSettings = (paneId) => agentHosts.resumeSettings(paneId)
  const cloudDiscovery = new CloudDiscoveryService({
    listTrackedTasks: () => cloudTasks?.listTasks(true) ?? [],
    listOpenChats: () => agentHosts.states().map((state) => ({
      provider: state.session.provider,
      sessionId: state.session.sessionId,
    })),
  })
  let publishedHandoffs = ''
  const chatHandoffsMessage = (): ServerMessage => ({ type: 'chat_handoffs', sessionIds: chatHandoffs.inClaudeCode(), handoffs: chatHandoffs.active() })
  function publishChatHandoffs(): void {
    const message = chatHandoffsMessage()
    const key = JSON.stringify(message)
    if (key === publishedHandoffs) return
    publishedHandoffs = key
    broadcast(message)
  }
  /** Panes whose Claude Code is being asked to exit, so a second click doesn't ask again. */
  const chatReturns = new Set<string>()
  const panePidFromTmux = async (paneId: string): Promise<number | undefined> => {
    const pid = Number((await runTmuxCreateCommand([...tmuxSocketArgsFromEnv(), 'display-message', '-p', '-t', paneId, '#{pane_pid}']).catch(() => '')).trim())
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  }
  const chatSends = new Map<string, Promise<void>>()
  const deliverChatSend = async (client: ClientState, message: Extract<ClientMessage, { type: 'chat_send' }>): Promise<void> => {
    const images = message.images ?? []
    if (images.length) {
      if (!agentHosts.takesInput(message.paneId)) {
        sendError(client, 'chat_unavailable', 'This chat started before images were supported; restart it to send images', message.requestId)
        return
      }
      if (images.some((image) => isChatVideoId(image.id)) && !agentHosts.takesVideos(message.paneId)) {
        sendError(client, 'chat_unavailable', 'This chat started before videos were supported; restart it to send videos', message.requestId)
        return
      }
      const stored = await Promise.all(images.map((image) => chatImages.exists(image.id)))
      if (stored.includes(false)) {
        sendError(client, 'chat_image_missing', 'An attached image is no longer stored; attach it again', message.requestId)
        return
      }
    }
    const { type: _type, paneId: _paneId, text: _text, images: _images, requestId: _requestId, answersAsk, ...options } = message
    // An older host would send a queued, relayed or Implement message straight away (in plan mode), so it isn't offered one.
    if ((options.delivery || options.relayTo || options.permissionMode) && !agentHosts.takesTurnFlow(message.paneId)) {
      sendError(client, 'chat_unavailable', 'This chat started before queueing and steering; restart it to use them', message.requestId)
      return
    }
    if (!agentHosts.send(message.paneId, message.text, message.requestId, images, options)) {
      sendError(client, 'chat_unavailable', 'No agent host is connected for this pane', message.requestId)
      return
    }
    if (answersAsk && isMainChatKey(message.paneId)) {
      const keys = typeof answersAsk === 'string' ? [answersAsk] : answersAsk
      agentHosts.answerBlockAsks(message.paneId, keys, message.text)
      const brief = await sessionBriefs.answerAsks(message.paneId, keys)
      if (brief) void publishSessionBrief(brief)
    }
  }
  const chatPlans = new ChatPlanStore(notes)
  void chatPlans.prune().then(
    (removed) => { if (removed) console.log(`[commando] pruned ${removed} unused chat plan files`) },
    (error: unknown) => console.error('[commando] chat plan prune failed', error),
  )
  const chatStash = new ChatStashStore(defaultChatStashPath(port), chatImages)
  // Loading the stash marks its images in use before the prune looks at them.
  await chatStash.load().catch((error: unknown) => {
    console.error('[commando] failed to load the chat stash', error)
  })
  void chatImages.prune().then(
    (removed) => { if (removed) console.log(`[commando] pruned ${removed} unused chat images`) },
    (error: unknown) => console.error('[commando] chat image prune failed', error),
  )

  const processStatusForPane = (pane: CommandoSnapshot['panes'][number]): AgentStatus => (
    inferAgentProcessStatus({
      paneId: pane.id,
      command: pane.command,
      title: pane.title,
      dead: pane.dead,
      capturedAt: snapshot.capturedAt,
    })
  )

  const syncRequiredSessions = (): void => {
    if (syncingRequiredSessions) {
      requiredSessionsResyncPending = true
      return
    }
    syncingRequiredSessions = true
    try {
      do {
        requiredSessionsResyncPending = false
        const sessionIds = new Set<string>()
        const observedPaneIds = new Set<string>()
        for (const client of clients) {
          if (client.socket.readyState !== WebSocket.OPEN) continue
          for (const paneId of [...client.subscribedPaneIds, ...client.statusPaneIds]) {
            const pane = streamPaneForId(paneId)
            if (pane) {
              observedPaneIds.add(paneId)
              sessionIds.add(pane.sessionId)
            }
          }
        }
        for (const status of agentStatuses.values()) {
          const pane = paneForId(status.paneId)
          if (!pane) continue
          if (!companionObservesLiveOutput(pane.id)) continue
          observedPaneIds.add(pane.id)
          sessionIds.add(pane.sessionId)
        }
        for (const paneId of paneTextTails.keys()) {
          if (observedPaneIds.has(paneId)) continue
          paneTextTails.delete(paneId)
          if (agentStatuses.get(paneId)?.source !== 'hook') {
            const pane = paneForId(paneId)
            publishAgentStatusChange(
              pane
                ? agentStatuses.applyInferred(processStatusForPane(pane))
                : agentStatuses.remove(paneId),
            )
          }
        }
        tmux.setRequiredSessions(sessionIds)
      } while (requiredSessionsResyncPending)
    } finally {
      syncingRequiredSessions = false
    }
  }

  const scheduleCompanionPublish = (): void => {
    if (companionClientCount === 0 || companionPublishTimer) return
    companionPublishTimer = setTimeout(() => {
      companionPublishTimer = undefined
      companion?.publish()
    }, 250)
    companionPublishTimer.unref()
  }

  const observePaneData = (paneId: string, data: Buffer, changedAt: number): void => {
    let tail = paneTextTails.get(paneId)
    if (!tail) {
      tail = { decoder: new StringDecoder('utf8'), content: '', lastChangedAt: changedAt }
      paneTextTails.set(paneId, tail)
    }
    tail.content = `${tail.content}${tail.decoder.write(data)}`.slice(
      -MAX_INFERENCE_TAIL_CHARS,
    )
    tail.lastChangedAt = changedAt
  }

  const companionObservesLiveOutput = (paneId: string): boolean => {
    if (companionClientCount === 0) return false
    const pane = paneForId(paneId)
    const status = agentStatuses.get(paneId)
    return pane !== undefined &&
      status !== undefined &&
      status.status !== 'done' &&
      status.status !== 'failed' &&
      status.details?.recap?.outcome !== 'cancelled' &&
      (status.provider === 'cursor'
        ? !pane.dead && agentStatuses.hasCursorHookProcess(paneId)
        : processStatusForPane(pane).provider !== 'unknown')
  }

  const cursorOutputIsCurrent = async (paneId: string, expected?: CursorHookAssociation | null): Promise<boolean> => {
    if (agentStatuses.get(paneId)?.provider !== 'cursor') return true
    const association = agentStatuses.cursorAssociation(paneId)
    if (expected !== undefined && (!association || !expected || cursorProducerIdentity(association) !== cursorProducerIdentity(expected))) return false
    const valid = association !== null && await cursorAssociationIsCurrent(paneId, association)
    const current = agentStatuses.cursorAssociation(paneId)
    if (valid && (!current || cursorProducerIdentity(current) !== cursorProducerIdentity(association!))) return false
    if (!valid) {
      if (association) publishAgentStatusChange(agentStatuses.invalidateCursorAssociation(paneId, association))
      if (companionOutputTails.delete(paneId)) scheduleCompanionPublish()
    }
    return valid
  }

  const scheduleCompanionOutputRefresh = (paneId: string): void => {
    if (companionOutputRefreshTimers.has(paneId)) return
    invalidateCompanionOutputRefresh(paneId)
    const generation = companionOutputGenerations.get(paneId) ?? 0
    const timer = setTimeout(() => {
      companionOutputRefreshTimers.delete(paneId)
      void (async () => {
        const pane = paneForId(paneId)
        const status = agentStatuses.get(paneId)
        const hasObservedOutput = Boolean(paneTextTails.get(paneId)?.content)
        if (!pane || !status || !hasObservedOutput || companionClientCount === 0) return
        const completedByHook = status.source === 'hook' &&
          (status.status === 'done' || status.status === 'failed')
        if (!companionObservesLiveOutput(paneId) && !completedByHook) return
        // Control-mode output contains every cursor rewrite and animation frame. Capture tmux's
        // rendered grid so the companion receives terminal state rather than the raw repaint stream.
        const cursorAtCapture = agentStatuses.cursorAssociation(paneId)
        if (!await cursorOutputIsCurrent(paneId, cursorAtCapture)) return
        const rendered = await captureRenderedCompanionOutput(tmux, pane.sessionId, paneId)
        if (companionOutputGenerations.get(paneId) !== generation) return
        const currentPane = paneForId(paneId)
        const currentStatus = agentStatuses.get(paneId)
        if (!currentPane || !currentStatus || companionClientCount === 0) return
        const currentlyCompletedByHook = currentStatus.source === 'hook' &&
          (currentStatus.status === 'done' || currentStatus.status === 'failed')
        if (!companionObservesLiveOutput(paneId) && !currentlyCompletedByHook) return
        const currentProcess = inferAgentProcessStatus({
          paneId,
          command: rendered.command,
          title: currentPane.title,
          dead: currentPane.dead,
          capturedAt: Date.now(),
        })
        if (currentProcess.provider === 'unknown' &&
          (currentPane.dead || !agentStatuses.hasCursorHookProcess(paneId, rendered.command))) return
        if (!await cursorOutputIsCurrent(paneId, cursorAtCapture) || companionOutputGenerations.get(paneId) !== generation) return
        companionOutputTails.set(paneId, rendered.output)
        scheduleCompanionPublish()
      })().catch(reportTmuxError)
    }, 300)
    companionOutputRefreshTimers.set(paneId, timer)
    timer.unref()
  }

  const observePaneSeed = (
    paneId: string,
    capture: Buffer,
    buffered: Buffer,
    capturedAt: number,
  ): void => {
    const decoder = new StringDecoder('utf8')
    const previous = paneTextTails.get(paneId)
    paneTextTails.set(paneId, {
      decoder,
      content: `${decoder.write(capture)}${decoder.write(buffered)}`.slice(
        -MAX_INFERENCE_TAIL_CHARS,
      ),
      lastChangedAt:
        buffered.length > 0 ? (previous?.lastChangedAt ?? capturedAt) : capturedAt,
    })
  }

  const emitAgentStatus = (paneId: string, capturedAt = Date.now()): void => {
    const pane = paneForId(paneId)
    if (!pane) return
    const tail = paneTextTails.get(paneId)
    if (!tail) return
    const status = inferAgentStatus({
      paneId,
      command: pane.command,
      title: pane.title,
      content: stripAnsi(tail.content),
      dead: pane.dead,
      capturedAt,
      lastChangedAt: tail.lastChangedAt,
    })
    publishAgentStatusChange(agentStatuses.applyInferred(status))
  }

  const sendPaneData = (client: ClientState, paneId: string, data: Buffer): void => {
    for (let offset = 0; offset < data.length; offset += MAX_LIVE_MESSAGE_BYTES) {
      const chunk = data.subarray(offset, offset + MAX_LIVE_MESSAGE_BYTES)
      if (
        !send(client, {
          type: 'pane_data',
          paneId,
          data: chunk.toString('base64'),
          encoding: 'base64',
          revision: (outputRevision += 1),
        })
      ) {
        return
      }
    }
  }

  const handlePaneOutput = (sessionId: string, paneId: string, data: Buffer): void => {
    const pane = streamPaneForId(paneId)
    if (!pane || pane.sessionId !== sessionId) return
    const subscribers = [...clients].filter((client) =>
      client.subscribedPaneIds.has(paneId),
    )
    if (shellPaneForId(paneId)) {
      for (const client of subscribers) {
        if (client.paneStreams.get(paneId)?.seeding === false) sendPaneData(client, paneId, data)
      }
      return
    }
    const observed =
      subscribers.length > 0 ||
      [...clients].some((client) => client.statusPaneIds.has(paneId)) ||
      companionObservesLiveOutput(paneId)
    if (!observed) return

    const changedAt = Date.now()
    observePaneData(paneId, data, changedAt)
    emitAgentStatus(paneId, changedAt)
    if (companionObservesLiveOutput(paneId)) {
      scheduleCompanionOutputRefresh(paneId)
    }
    for (const client of subscribers) {
      const state = client.paneStreams.get(paneId)
      if (!state) continue
      if (!state.seeding) sendPaneData(client, paneId, data)
    }
  }

  const primingStatusTails = new Set<string>()

  const primeStatusTail = (paneId: string): void => {
    if (paneTextTails.has(paneId)) {
      emitAgentStatus(paneId)
      const status = agentStatuses.get(paneId)
      const completedByHook = status?.source === 'hook' &&
        (status.status === 'done' || status.status === 'failed')
      if (companionObservesLiveOutput(paneId) || completedByHook) {
        scheduleCompanionOutputRefresh(paneId)
      }
      return
    }
    if (primingStatusTails.has(paneId)) return
    const pane = paneForId(paneId)
    if (!pane) return
    const command = pane.command
    primingStatusTails.add(paneId)
    const cursorAtCapture = agentStatuses.cursorAssociation(paneId)
    tmux
      .capturePane(pane.sessionId, paneId)
      .then(async (capture) => {
        const currentPane = paneForId(paneId)
        const observedByBrowser = [...clients].some((client) => (
          client.subscribedPaneIds.has(paneId) || client.statusPaneIds.has(paneId)
        ))
        const status = agentStatuses.get(paneId)
        const completedByHook = status?.source === 'hook' &&
          (status.status === 'done' || status.status === 'failed')
        if (
          !currentPane ||
          currentPane.command !== command ||
          (!observedByBrowser && !companionObservesLiveOutput(paneId) && !completedByHook)
        ) return
        const cursorCurrent = await cursorOutputIsCurrent(paneId, cursorAtCapture)
        if (!observedByBrowser && !cursorCurrent) return
        const buffered = Buffer.from(paneTextTails.get(paneId)?.content ?? '')
        const normalizedCapture = normalizeCaptureLineEndings(capture)
        observePaneSeed(
          paneId,
          normalizedCapture,
          buffered,
          Date.now(),
        )
        if (cursorCurrent && (companionObservesLiveOutput(paneId) || completedByHook)) {
          companionOutputTails.set(paneId, normalizedCapture.toString('utf8'))
          scheduleCompanionOutputRefresh(paneId)
          scheduleCompanionPublish()
        }
        emitAgentStatus(paneId)
      })
      .catch(reportTmuxError)
      .finally(() => {
        primingStatusTails.delete(paneId)
      })
  }

  const requestPaneSeed = (client: ClientState, paneId: string): void => {
    let state = client.paneStreams.get(paneId)
    if (!state) {
      state = {
        seeding: true,
        requestedGeneration: 0,
        sourceCols: 0,
        sourceRows: 0,
        task: null,
      }
      client.paneStreams.set(paneId, state)
    }
    state.seeding = true
    state.requestedGeneration += 1
    if (state.task) return

    const stream = state
    stream.task = (async () => {
      for (;;) {
        if (
          client.socket.readyState !== WebSocket.OPEN ||
          !client.subscribedPaneIds.has(paneId) ||
          client.paneStreams.get(paneId) !== stream
        ) {
          return
        }

        const pane = streamPaneForId(paneId)
        if (!pane) return
        const generation = stream.requestedGeneration
        let delivered = false
        let retry = false
        try {
          await tmux.capturePaneSeed(pane.sessionId, paneId, ({
            capture,
            normalCapture,
            terminalState,
          }) => {
            if (
              client.socket.readyState !== WebSocket.OPEN ||
              !client.subscribedPaneIds.has(paneId) ||
              client.paneStreams.get(paneId) !== stream
            ) {
              return
            }
            if (generation !== stream.requestedGeneration) {
              retry = true
              return
            }

            const currentPane = streamPaneForId(paneId)
            if (!currentPane || currentPane.sessionId !== pane.sessionId) return
            const normalizedCapture = normalizeCaptureLineEndings(capture)
            const normalizedNormalCapture = normalCapture
              ? normalizeCaptureLineEndings(normalCapture)
              : undefined
            observePaneSeed(paneId, normalizedCapture, Buffer.alloc(0), Date.now())
            const seed = buildPaneSeed(
              normalizedCapture,
              terminalState,
              normalizedNormalCapture,
            )
            if (
              !send(client, {
                type: 'pane_reset',
                paneId,
                data: seed.toString('base64'),
                encoding: 'base64',
                cols: terminalState.width,
                rows: terminalState.height,
                terminalState,
                revision: (outputRevision += 1),
              })
            ) {
              return
            }

            stream.sourceCols = terminalState.width
            stream.sourceRows = terminalState.height
            stream.seeding = false
            emitAgentStatus(paneId)
            delivered = true
          })
        } catch (error) {
          if (client.subscribedPaneIds.has(paneId)) {
            sendError(
              client,
              'pane_seed_failed',
              error instanceof Error ? error.message : 'Pane seed failed',
            )
          }
          return
        }
        if (delivered) return
        if (retry) continue
        return
      }
    })().finally(() => {
      stream.task = null
    })
    void stream.task.catch((error: unknown) => reportTmuxError(error))
  }

  tmux.setControllerHandlers({
    onOutput: handlePaneOutput,
    onNotification: (sessionId, notification) => {
      const paneMode = /^%pane-mode-changed (%\d+)$/.exec(notification)
      if (paneMode) {
        for (const client of clients) {
          if (client.subscribedPaneIds.has(paneMode[1])) {
            requestPaneSeed(client, paneMode[1])
          }
        }
      }
      if (
        /^(?:%layout-change|%pane-mode-changed|%window-pane-changed|%window-add|%window-close|%session-window-changed|%sessions-changed)\b/.test(
          notification,
        )
      ) {
        if (structuralRefreshTimer) clearTimeout(structuralRefreshTimer)
        structuralRefreshTimer = setTimeout(() => {
          structuralRefreshTimer = undefined
          void refreshSnapshot().catch(reportTmuxError)
        }, 40)
        structuralRefreshTimer.unref()
      }
      void sessionId
    },
    onReady: (sessionId) => {
      for (const client of clients) {
        for (const paneId of client.subscribedPaneIds) {
          const pane = streamPaneForId(paneId)
          const stream = client.paneStreams.get(paneId)
          if (pane?.sessionId === sessionId && !stream?.task) {
            requestPaneSeed(client, paneId)
          }
        }
      }
    },
    onError: (sessionId, error) => {
      for (const client of clients) {
        for (const paneId of client.subscribedPaneIds) {
          if (streamPaneForId(paneId)?.sessionId === sessionId) {
            requestPaneSeed(client, paneId)
          }
        }
      }
      reportTmuxError(error)
    },
  })

  const refreshSnapshot = (): Promise<CommandoSnapshot> => {
    if (snapshotRefresh) return snapshotRefresh
    snapshotRefresh = tmux
      .discover(snapshotRevision + 1)
      .then(async (nextSnapshot) => {
        const nextServerId = tmux.serverId
        // Saved pane times only apply to the tmux server that numbered those panes.
        if (nextServerId) {
          if (paneSeen.bindServer(nextServerId)) broadcast({ type: 'pane_seen', seen: paneSeen.snapshot(), snapshot: true })
          paneViews.bindServer(nextServerId)
          if (paneActivity.bindServer(nextServerId)) broadcast({ type: 'pane_activity', activity: paneActivity.snapshot(), snapshot: true })
        }
        const repos = await paneRepos.resolve(nextSnapshot.panes.map((pane) => pane.path))
        for (const pane of nextSnapshot.panes) {
          const repo = repos.get(pane.path)
          if (repo) pane.repo = repo
        }
        const snapshotStateChanged = !snapshotsHaveSameState(snapshot, nextSnapshot)
        // Terminal-tab shells are streamed like listed panes, so their reseeds are judged here too.
        const previousStreamPanes = [...snapshot.panes, ...(snapshot.shells ?? []).map((shell) => shell.pane)]
        const previousRenderingState = new Map(
          previousStreamPanes.map((pane) => [pane.id, paneRenderingFingerprint(pane)]),
        )
        const previousCommands = new Map(
          previousStreamPanes.map((pane) => [pane.id, pane.command]),
        )
        const previousPanes = new Map(snapshot.panes.map((pane) => [pane.id, pane]))
        const sessionRenames = detectSessionRenames(
          { serverId: snapshotServerId, sessions: snapshot.sessions },
          { serverId: nextServerId, sessions: nextSnapshot.sessions },
        )
        // Record tmux-side renames before publishing the snapshot, so a grouping save
        // reconciled against the new names keeps repository-group membership.
        for (const { sessionId, previousName, name } of sessionRenames) {
          await sessionPreferences.recordSessionRename(sessionId, previousName, name, nextServerId).catch((error: unknown) => {
            console.warn('[commando] Session name update failed after tmux rename', error)
          })
        }
        snapshotRevision = nextSnapshot.revision
        if (snapshotReady) previousPaneIds = new Set(snapshot.panes.map((pane) => pane.id))
        snapshot = nextSnapshot
        snapshotServerId = nextServerId
        snapshotReady = true
        reconcileCommander?.()
        // Invalidate pending tab ownership before any brief/status publication
        // can stamp it with evidence from a replacement foreground agent.
        for (const pane of snapshot.panes) {
          const previous = previousPanes.get(pane.id)
          if (pane.dead || (previous && (
            previous.targetId !== pane.targetId || previous.processId !== pane.processId ||
            (previous.command !== pane.command && !isShellCommand(previous.command))
          ))) webPanes.clearAwaitingAgentSession(pane.id)
        }
        releaseClosedSimLeases()
        lastTmuxError = ''
        await sessionIdes.retain(new Set(snapshot.sessions.map((session) => session.id)))

        const removedPaneMarks = await paneMarks.retainTargets(
          snapshot.panes.map((pane) => pane.targetId),
        )
        for (const targetId of removedPaneMarks) {
          broadcast({ type: 'pane_mark_removed', targetId })
        }

        let briefsChanged = false
        for (const { sessionId, previousName, name } of sessionRenames) {
          briefsChanged = await sessionBriefs.renameSession(sessionId, previousName, name) || briefsChanged
        }
        briefsChanged = await sessionBriefs.reconcilePanes(
          snapshot.panes.map((pane) => ({
            paneId: pane.id, targetId: pane.targetId, sessionId: pane.sessionId,
            sessionName: snapshot.sessions.find((session) => session.id === pane.sessionId)?.name ?? pane.sessionId,
          })),
        ) || briefsChanged
        if (briefsChanged) {
          await queueBriefPublication(async () => {
            broadcast({ type: 'session_brief_snapshot', briefs: await clientSessionBriefs() })
          })
        }
        for (const pane of snapshot.panes) if (!seededBoardTargets.has(pane.targetId)) {
          seededBoardTargets.add(pane.targetId)
          const session = sessionBriefs.get(pane.id)?.agentSession
          void boardPrRecords.list(pane.targetId).then((refs) => {
            for (const ref of refs) boards.capturePr(pane.targetId, ref, session)
          }).catch(boardOptions.onError)
          const brief = sessionBriefs.get(pane.id)
          if (brief) { try { boards.captureBrief(brief) } catch (error) { boardOptions.onError(error) } }
        }
        await agentHosts.reconcile()
        if (tmux.serverId) agentResume.reconcile(snapshot.panes, tmux.serverId, (paneId) => {
          const pane = paneForId(paneId)
          if (!pane) return undefined
          // A switch hands the same conversation from the chat host to Claude Code, so the
          // registry still scopes its status to the host's process; the resume checks that
          // Claude Code in the pane really resumes that conversation.
          const live = agentStatuses.liveHookStatus(paneId, pane.command) ?? agentStatuses.chatHostStatus(paneId)
          if (live) return live
          const status = agentStatuses.get(paneId)
          const switched = status?.source === 'hook' && isChatProvider(status.provider) && status.agentSessionId !== undefined
            && chatHandoffs.inClaudeCode().includes(status.agentSessionId)
          return switched ? status : undefined
        })

        const paneIds = new Set(snapshot.panes.map((pane) => pane.id))
        for (const pane of snapshot.panes) {
          const previousCommand = previousCommands.get(pane.id)
          if (previousCommand !== undefined && !isShellCommand(previousCommand) && isShellCommand(pane.command)) {
            const ended = await sessionBriefs.markAgentExited(pane.id)
            if (ended) publishSessionBrief(ended)
          }
          if (
            previousCommands.get(pane.id) !== undefined &&
            previousCommands.get(pane.id) !== pane.command
          ) {
            paneTextTails.delete(pane.id)
            if (agentStatuses.get(pane.id)?.source !== 'hook') {
              publishAgentStatusChange(agentStatuses.remove(pane.id))
            }
          }
          publishAgentStatusChange(agentStatuses.removeIfProcessChanged(pane.id, pane.command))
          if (!paneTextTails.has(pane.id)) {
            publishAgentStatusChange(agentStatuses.applyInferred(processStatusForPane(pane)))
          }
        }
        for (const change of agentStatuses.retainPaneIds(paneIds)) {
          publishAgentStatusChange(change)
        }
        for (const paneId of paneTextTails.keys()) {
          if (!paneIds.has(paneId)) paneTextTails.delete(paneId)
        }
        for (const client of clients) {
          for (const paneId of [...client.statusPaneIds]) {
            if (!paneIds.has(paneId)) {
              client.statusPaneIds.delete(paneId)
              client.lastStatus.delete(paneId)
            }
          }
          for (const paneId of [...client.subscribedPaneIds]) {
            if (!streamPaneExists(paneId)) {
              client.subscribedPaneIds.delete(paneId)
              client.paneStreams.delete(paneId)
              client.paneResetGate.forget(paneId)
              client.lastStatus.delete(paneId)
              continue
            }
            const pane = streamPaneForId(paneId)
            if (
              pane &&
              previousRenderingState.get(paneId) !== undefined &&
              (
                previousRenderingState.get(paneId) !== paneRenderingFingerprint(pane) ||
                previousCommands.get(paneId) !== pane.command
              )
            ) {
              requestPaneSeed(client, paneId)
            }
          }
        }

        syncRequiredSessions()
        startAskBriefsWhenReady?.()
        if (snapshotStateChanged) {
          broadcast({ type: 'snapshot', snapshot })
          companion?.publish()
        }
        for (const pane of snapshot.panes) paneTargets.set(pane.id, pane.targetId)
        const webPanesPruned = webPanes.prune(snapshot.windows)
        if (snapshot.panes.length) {
          for (const paneId of paneTargets.keys()) if (!paneForId(paneId)) paneTargets.delete(paneId)
        }
        let webPaneConversationsChanged = false
        // Hooks can precede pane discovery, and loaded briefs need no new hook.
        for (const paneId of paneIds) {
          webPaneConversationsChanged = reconcileWebPaneAgentSession(paneId) || webPaneConversationsChanged
        }
        // Legacy tiles and pending first-render splits resolve from the first
        // healthy snapshot that shows their anchor geometry.
        const webPaneLayoutMetadataResolved = webPanes.resolveLayoutMetadata((paneId) => {
          const pane = paneForId(paneId)
          return pane ? { cols: pane.width, rows: pane.height } : undefined
        })
        if (webPanesPruned || webPaneConversationsChanged || webPaneLayoutMetadataResolved ||
          // A degraded (empty) snapshot would briefly hide every closed tab.
          (snapshot.panes.length > 0 && webPanes.closedTabOwners() !== publishedClosedTabOwners)) {
          publishWebPanes()
        }
        for (const paneId of paneIds) emitAgentStatus(paneId, snapshot.capturedAt)
        return snapshot
      })
      .finally(() => {
        snapshotRefresh = null
      })
    return snapshotRefresh
  }

  const refreshSnapshotFresh = async (): Promise<CommandoSnapshot> => {
    if (snapshotRefresh) await snapshotRefresh
    return refreshSnapshot()
  }

  const sessionCreations = new SessionCreations(
    async (input, onProgress) => {
      const result = await tmuxCreator.createSession(input, undefined, onProgress)
      // Clients finish a creation by opening the new session, so it must be in the snapshot first;
      // a refresh already under way may have looked at tmux before the session existed. The session
      // exists either way, so a failed refresh must not fail it: Retry would create it a second time.
      await refreshSnapshotFresh().catch((error: unknown) => console.warn('[commando] snapshot refresh after creating a session failed', error))
      return result
    },
    (creations) => broadcast({ type: 'session_creations', creations }),
  )

  const cursorCloudEnvironmentsApi = new CursorCloudEnvironmentsApi()
  const cursorCloudAgentsApi = new CursorCloudAgentsApi({
    chatSessions: () => agentHosts.states().map((state) => state.session),
    snapshot: () => snapshot,
    creations: sessionCreations,
  })

  const sessionIdes = new SessionIdeService({
    dataDirectory: process.env.COMMANDO_IDE_DATA_DIR ?? join(homedir(), '.commando', 'ides'),
    legacyDataDirectory: process.env.COMMANDO_IDE_DATA_DIR ?? join(homedir(), '.commando', 'ides', String(port)),
    onChange: () => {
      sessionIdeApi.retainOrigins()
      broadcast({ type: 'session_ides', ides: sessionIdes.list() })
    },
  })
  const sessionIdeApi = new SessionIdeApi({
    isDeviceRequest: (request) => pairingAuth.deviceId(request) !== undefined,
    service: sessionIdes,
    currentSessionIds: () => snapshot.sessions.map((session) => session.id),
    currentPanes: () => snapshot.panes,
    refresh: refreshSnapshotFresh,
    validRequest: networkAccess.validRequest,
  })

  const queueInput = (
    client: ClientState,
    paneId: string,
    requestId: string,
    action: () => Promise<void>,
  ): void => {
    lastPaneInputAt.set(paneId, Date.now())
    client.inputQueue = client.inputQueue
      .then(async () => {
        if (client.socket.readyState !== WebSocket.OPEN) return
        if (!streamPaneExists(paneId)) throw new Error('Pane no longer exists')
        await action()
      })
      .catch((error: unknown) => {
        sendError(
          client,
          'tmux_input_failed',
          error instanceof Error ? error.message : 'tmux input failed',
          requestId,
        )
      })
  }

  const processTracker = new ProcessTracker({
    livePanes: () => {
      const names = new Map(snapshot.sessions.map((session) => [session.id, session.name]))
      return snapshot.panes.flatMap((pane) => pane.processId ? [{
        paneId: pane.id, processId: pane.processId, sessionId: pane.sessionId,
        sessionName: names.get(pane.sessionId) ?? pane.sessionId, targetId: pane.targetId,
      }] : [])
    },
    tmuxServer: () => tmux.tmuxServer(),
    protectedPorts,
  })
  const trackedProcessesApi = new TrackedProcessesApi(processTracker)
  const tmuxSessionActions = new TmuxSessionActions()
  const saveResurrectAfter = (change: string) => {
    void resurrectSaver.save().catch((error: unknown) => {
      console.error(`[commando] tmux Resurrect save failed after ${change}`, error)
    })
  }
  const worktreeDeletion: SessionWorktreeDeletionDependencies = {
    currentPanes: async () => (await refreshSnapshotFresh()).panes,
    currentSessions: () => snapshot.sessions.map(({ id, name }) => ({ id, name })),
    worktreeForDirectory: (directory) => gitWorktrees.worktreeForDirectory(directory),
    removeWorktree: (worktree) => gitWorktrees.removeWorktree(worktree),
  }
  const sessionManagement = new SessionManagementApi({
    actions: tmuxSessionActions,
    preferences: sessionPreferences,
    archives: new SessionArchives({
      agents: agentResume,
      recreateWorktree: async (worktree) => {
        await gitWorktrees.createWorktree({ mainRoot: worktree.mainRoot, branch: worktree.branch, path: worktree.path, existingBranchOnly: true })
      },
    }),
    currentSessions: () => snapshot.sessions.map(({ id, name }) => ({ id, name })),
    currentServerId: () => snapshotServerId,
    currentWindowIds: () => snapshot.windows.map((window) => window.id),
    afterSessionRenamed: async (sessionId, previousName, name) => {
      if (await sessionBriefs.renameSession(sessionId, previousName, name)) {
        await queueBriefPublication(async () => {
          broadcast({ type: 'session_brief_snapshot', briefs: await clientSessionBriefs() })
        })
      }
    },
    prepareSessionWorktreeDeletion: (sessionId) => prepareSessionWorktreeDeletion(sessionId, worktreeDeletion),
    prepareDirectoriesWorktreeDeletion: (directories) => prepareDirectoriesWorktreeDeletion(directories, worktreeDeletion),
    commitWorkInProgress: (worktree, message) => gitWorktrees.commitWorkInProgress(worktree, message),
    sessionRepo: (sessionId) => {
      const session = snapshot.sessions.find((entry) => entry.id === sessionId)
      const repo = session && sessionRepo(session, snapshot.panes)
      return repo ? { root: repo.root, name: repo.name, ...(repo.branch ? { branch: repo.branch } : {}), ...(repo.defaultBranch ? { defaultBranch: repo.defaultBranch } : {}) } : undefined
    },
    trackedProcesses: processTracker,
    afterSessionDeleted: () => saveResurrectAfter('session deletion'),
    afterSessionRestored: () => saveResurrectAfter('session restore'),
    beforeWindowDeleted: async (windowId) => {
      await tmux.releaseWindowPaneResizes(windowId)
    },
    onSessionsChanged: async () => {
      await refreshSnapshot()
    },
  })
  const agentSessionArchiveApi = new AgentSessionArchiveApi({
    token: agentHookToken,
    paneSession: (paneId) => {
      const pane = paneForId(paneId)
      const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      return session ? { id: session.id, name: session.name } : null
    },
    sessions: () => snapshot.sessions,
    isAuxiliary: (sessionId) => auxiliarySessionIds(snapshot.sessions, snapshot.panes).has(sessionId),
    archive: (sessionId) => sessionManagement.archiveSession(sessionId),
  })
  const gitDiffInspector = new GitDiffInspector(githubOffReason
    ? (file, args, options) => file === 'gh' ? Promise.reject(new Error(githubOffReason)) : defaultGitProcessExecutor(file, args, options)
    : defaultGitProcessExecutor, process.env, Date.now, undefined, prs.githubGate)
  // Language-server providers (tsserver, ...) are appended here; without one, navigation uses git grep.
  // Precise answers for TypeScript/JavaScript: a tsserver per worktree, started on the first
  // lookup, stopped after 10 idle minutes, at most two alive (~0.8 GB each on this repo).
  const codeNav = new CodeNavService(gitDiffInspector, [new TypeScriptNavProvider()])
  const gitDiffApi = new GitDiffApi({
    inspector: gitDiffInspector,
    codeNav,
    panePath: (paneId) => paneForId(paneId)?.path,
    repoInfo: (directory) => gitWorktrees.probe(directory, { github: true }),
    panePullRequestEvidence: async (paneId) => {
      const status = agentStatuses.get(paneId)
      if (!status || status.provider === 'unknown') return undefined
      const evidence = [
        paneTextTails.get(paneId)?.content,
        status.details?.recap?.summary,
      ].filter((value): value is string => Boolean(value))
      return evidence.length > 0 ? evidence.join('\n') : undefined
    },
  })
  const paneManagement = new PaneManagementApi({
    currentPaneIds: () => snapshot.panes.map((pane) => pane.id),
    panePath: (paneId) => paneForId(paneId)?.path,
    paneTargetId: (paneId) => paneForId(paneId)?.targetId,
    screenshots: paneScreenshots,
    artifacts: redlineArtifacts,
    onDeckReplaced: (artifactId) => canvasWatch.replaced(artifactId),
    openResourceTile: (paneId, url, content, engine = 'webkit') => webPanesApi.open({ url: `http://127.0.0.1:${port}${url}`, anchor: paneId, ...(content ? { engine: 'webkit', content } : { engine }) }, 'owner').pane.id,
    setPaneMark: (targetId, input) => paneMarks.set(targetId, input),
    acknowledgePaneMark: (targetId) => paneMarks.acknowledge(targetId),
    clearPaneMark: (targetId) => paneMarks.remove(targetId),
    onPaneMarkChanged: (change) => {
      if (change.type === 'upsert') publishPaneMark(change.mark)
      else broadcast({ type: 'pane_mark_removed', targetId: change.targetId })
    },
    beforePaneDeleted: async (paneId) => {
      const windowId = paneForId(paneId)?.windowId
      if (windowId) await tmux.releaseWindowPaneResizes(windowId)
    },
    onPanesChanged: async () => {
      await refreshSnapshot()
    },
    paneViews: () => {
      // Seeing a finished turn counts as a view, so panes read before views were recorded have one.
      const viewedAt: Record<string, number> = { ...paneSeen.snapshot() }
      for (const [paneId, at] of Object.entries(paneViews.snapshot())) viewedAt[paneId] = Math.max(viewedAt[paneId] ?? 0, at)
      const viewing = new Set([...clients].flatMap((client) => [...client.subscribedPaneIds]))
      return { viewedAt, viewing: [...viewing].filter(paneExists), tiles: tileViews.snapshot() }
    },
  })
  const portManagement = new PortManagementApi({
    actions: tmux,
    currentSessionIds: () => snapshot.sessions.map((session) => session.id),
    currentPorts: () => snapshot.ports,
    onPortsChanged: async () => {
      await refreshSnapshot()
    },
  })
  // The Island shows the default profile's Claude usage, from the same per-login reading.
  const providerUsage = new ProviderUsageService({
    readClaude: async () => claudePlanUsage.providerUsage(
      defaultClaudeProfile(await agentProfilePreferences.claudeProfiles({ includeHidden: false }))?.configDir,
    ),
  })
  const pushDevices = new PushDeviceRegistry()
  await pushDevices.load().catch((error: unknown) => {
    console.error('[commando] failed to load persisted push devices', error)
  })
  const expoPush = new ExpoPushSender({
    onDeviceNotRegistered: async (expoPushToken) => {
      const removed = await pushDevices.removeByToken(expoPushToken)
      for (const deviceId of removed) {
        console.warn(`[commando] dropped push device ${deviceId}: Expo reports it is no longer registered`)
      }
    },
  })
  const notifier = new PushNotifier({
    registry: pushDevices,
    quietDone: (paneId) => schedules?.isQuietRunChat(paneId) ?? false,
    principalActive: (id) => pairing.isActive(id),
    sender: expoPush,
    paneContext: (paneId) => {
      const pane = paneForId(paneId)
      const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      return pane && session ? { sessionId: session.id, sessionName: session.name } : null
    },
  })
  pushNotifier = notifier
  pairing.onRevoke((id) => pushDevices.removeByPrincipal(id))
  const pushApi = new PushApi({
    devicePrincipal: (request) => pairingAuth.deviceId(request),
    principalActive: (id) => pairing.isActive(id),
    registry: pushDevices,
    sendTest: (device) => notifier.sendTest(device),
  })
  companion = new CompanionHub({
    interactions,
    registry: agentStatuses,
    usage: providerUsage,
    snapshot: () => snapshot,
    outputTail: (paneId) => companionOutputTails.get(paneId),
    onClientCountChange: (count) => {
      companionClientCount = count
      if (count === 0 && companionPublishTimer) {
        clearTimeout(companionPublishTimer)
        companionPublishTimer = undefined
      }
      if (count === 0) {
        for (const timer of companionOutputRefreshTimers.values()) clearTimeout(timer)
        companionOutputRefreshTimers.clear()
        for (const [paneId, generation] of companionOutputGenerations) {
          companionOutputGenerations.set(paneId, generation + 1)
        }
        companionOutputTails.clear()
      }
      syncRequiredSessions()
      if (count > 0) {
        for (const status of agentStatuses.values()) {
          if (companionObservesLiveOutput(status.paneId)) primeStatusTail(status.paneId)
        }
      }
    },
    onStatusChange: publishAgentStatusChange,
  })
  interactions.setPendingChangeListener(() => companion?.publish())
  const agentRequestApi = new AgentRequestApi({
    interactions,
    registry: agentStatuses,
    onStatusChange: publishAgentStatusChange,
    onAnswered: () => companion?.publish(),
    paneExists,
  })
  const agentStatusHooks = new AgentStatusHookApi({
    token: agentHookToken,
    registry: agentStatuses,
    paneExists,
    paneCommand: (paneId) => paneForId(paneId)?.command,
    onChange: publishAgentStatusChange,
    onPullRequestsCreated: recordCreatedPullRequests,
    onPullRequestsImpacted: recordImpactedPullRequests,
    interactions,
    chatAsideSession: (paneId, sessionId) => agentHosts.isAsideSession(paneId, sessionId),
    chatOwnsPane: (paneId) => agentHosts.owns(paneId),
    chatProvider: (paneId) => agentHosts.providerFor(paneId),
    verifyCursorAssociation: verifyCursorHookAssociation,
    cursorForeground: cursorForegroundIsCurrent,
  })
  const boardsApi = new BoardsApi({
    store: boards, thumbs: boardThumbCache, agentToken: agentHookToken, ownerAuthorized: requestIsOwnerAuthorized,
    paneForId, paneForTarget: (targetId) => snapshot.panes.find((p) => p.targetId === targetId && !p.dead),
    agentSession: (paneId) => sessionBriefs.get(paneId)?.agentSession,
    artifacts: redlineArtifacts, onRevive: publishWebPanes,
    revealInFinder: process.platform === 'darwin' ? revealInFinder : undefined,
  })
  const startupChatPanes = new Set<string>()
  let askBriefsStopped = false
  askBriefer = new AskBriefer({
    storePath: process.env.COMMANDO_ASK_BRIEFS_STORE_PATH ?? `${sessionBriefs.statePath}.ask-briefs.json`,
    getBrief: (paneId) => sessionBriefs.get(paneId),
    briefs: () => sessionBriefs.values(),
    items: (paneId) => agentHosts.items(paneId),
    cwd: (paneId) => paneForId(paneId)?.path,
    contextReady: (paneId) => {
      if (agentHosts.snapshotReady(paneId)) startupChatPanes.delete(paneId)
      return !startupChatPanes.has(paneId)
    },
    githubDisabledReason: () => githubOffReason,
    changed: (paneId) => {
      void queueBriefPublication(async () => {
        const brief = sessionBriefs.get(paneId)
        if (brief) broadcast({ type: 'session_brief', brief: await clientSessionBrief(brief) })
      })
    },
  })
  await askBriefer.load()
  sessionBriefs.onChange(() => {
    void askBriefer!.sync().catch((error: unknown) => console.error('[commando] failed to sync ask briefs', error))
  })
  await askBriefer.sync()
  let startingAskBriefs = false
  startAskBriefsWhenReady = () => {
    if (!listening || snapshotRevision === 0 || startingAskBriefs || askBriefsStopped) return
    startingAskBriefs = true
    void (async () => {
      const rows = parseProcessTable(await readProcessTable())
      startupChatPanes.clear()
      for (const pane of snapshot.panes) {
        if (pane.processId !== undefined && findChatHost(rows, pane.processId)) startupChatPanes.add(pane.id)
      }
      // Reconnects need the open listener. Only fully restored, verified snapshots count as ready.
      const pending = await agentHosts.waitForSnapshots([...startupChatPanes])
      startupChatPanes.clear()
      for (const paneId of pending) startupChatPanes.add(paneId)
      await agentHosts.reconcile()
      if (!askBriefsStopped) await askBriefer!.start()
    })().catch((error: unknown) => {
      startingAskBriefs = false
      console.error('[commando] failed to ready ask briefs', error)
    })
  }
  const sessionBriefApi = new SessionBriefApi({
    token: agentHookToken,
    store: sessionBriefs,
    screenshots: paneScreenshots,
    decorate: clientSessionBrief,
    attachBrief: (paneId, ask, brief) => askBriefer!.attach(paneId, ask, brief),
    paneTarget: (paneId) => {
      const pane = paneForId(paneId)
      const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      return pane && session ? { sessionId: session.id, sessionName: session.name } : null
    },
    onChange: publishSessionBrief,
    onComplete: (paneId) => publishAgentStatusChange(agentStatuses.declareComplete(paneId)),
  })
  const simLive = new SimLiveService({ log: (message) => console.log(`[sim-live] ${message}`) })
  const simLogs = new SimLogsService()
  const simWallApi = new SimWallApi({ registry: simLeaseRegistry, paneExists: leasePaneExists, cacheDirectory: defaultSimSnapshotDirectory(port), onHealed: (udid) => simLive.restartInput(udid) })
  const webPaneAgentLabel = (paneId: string): string | undefined => {
    const status = agentStatuses.get(paneId)
    if (!status || status.provider === 'unknown') return undefined
    return status.agentSessionName
      ? `${status.provider} · ${status.agentSessionName}`
      : status.provider
  }
  // Archiving or closing a session, or closing a pane, returns the pane's leased simulator.
  const releaseClosedSimLeases = (): void => {
    if (!listening) return
    try {
      for (const lease of simLeaseRegistry.takeClosed(leasePaneExists)) {
        void releaseClosedSimLease(lease).then(() => true, (error: unknown) => {
          console.warn(`[sim-leases] could not release ${lease.udid} after its pane closed`, error)
          return false
        }).then((released) => simLeaseRegistry.finishRelease(lease.udid, released))
          .catch((error: unknown) => console.error('[sim-leases] failed to record a simulator release', error))
      }
    } catch (error) { console.error('[sim-leases] failed to end leases of closed panes', error) }
  }
  const simLeaseApi = new SimLeaseApi({
    token: agentHookToken,
    registry: simLeaseRegistry,
    paneExists: leasePaneExists,
    onChange: (paneId) => {
      const pane = paneForId(paneId)
      const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      if (pane && session) return publishSessionBrief(withSimulatorClaim(sessionBriefs.get(paneId), pane, session.name))
    },
    onLeased: (paneId, lease) => {
      const pane = paneForId(paneId)
      if (!pane) return
      webPanes.showLeasedSimulator(lease.udid, { anchorPaneId: pane.id, sessionId: pane.sessionId, windowId: pane.windowId, openerLabel: webPaneAgentLabel(pane.id) })
      publishWebPanes()
    },
    paneContext: async (paneId) => {
      const pane = paneForId(paneId)
      const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      if (!pane || !session) return null
      const repo = (await paneRepos.resolve([pane.path])).get(pane.path)
      return { sessionId: session.id, sessionName: session.name, ...(repo ? { repo } : {}) }
    },
  })
  const paneTargetApi = new PaneTargetApi({
    token: agentHookToken,
    paneTarget: (paneId) => {
      const pane = paneForId(paneId)
      return pane ? { targetId: pane.targetId } : null
    },
    onMarkerIssued: (targetId) => prAutofix.noteMarkerRequest(targetId),
  })
  const canvasThreads = new CanvasThreadsStore(defaultCanvasThreadsPath(port), (webPaneId) => broadcast({ type: 'canvas_threads_changed', webPaneId }))
  const sendAgentTerminal = async (paneId: string, text: string): Promise<void> => {
    const pane = paneForId(paneId)
    const status = agentStatuses.get(paneId)
    if (!pane || pane.dead || agentHosts.owns(paneId) || !status || !(status.status === 'done' || (status.status === 'failed' && status.source === 'hook')) || status.provider === 'unknown' || processStatusForPane(pane).provider !== status.provider) throw new Error('Agent is unavailable')
    // Bracketed paste keeps the multi-line prompt as one input instead of typed newlines.
    await tmux.pasteText(paneId, text)
    await new Promise((resolve) => setTimeout(resolve, 150))
    await tmux.sendKey(pane.sessionId, paneId, 'Enter')
  }
  // One paste at a time per agent pane, whichever tab is pushing.
  const agentPushes = new Set<string>()
  const chatSessionFor = (paneId: string) => agentHosts.states().find((chat) => chat.paneId === paneId)?.session
  const boardTileTitles = new BoardTileTitles({ artifacts: redlineArtifacts, changed: () => captureOpenBoardTabs() })
  const tileTitle = (pane: WebPane): string | undefined => boardTileTitles.title(pane)
  let publishedBoardTabs = new Map<string, string>()
  const captureOpenBoardTabs = (): void => {
    const current = new Map<string, string>()
    for (const pane of webPanes.list()) {
      const targetId = paneForId(pane.anchorPaneId)?.targetId
      if (!targetId) continue
      current.set(pane.id, targetId)
      try { boards.captureWebPane(targetId, pane, sessionBriefs.get(pane.anchorPaneId)?.agentSession, tileTitle(pane)) }
      catch (error) { boardOptions.onError(error) }
    }
    for (const targetId of new Set([...publishedBoardTabs].filter(([id, target]) => current.get(id) !== target).map(([, target]) => target))) boards.changed(targetId)
    publishedBoardTabs = current
  }
  webPanes.closedTabHooks = {
    onClosed: (targetId, pane, title) => boards.snapshotOnClose(targetId, pane, title, sessionBriefs.get(pane.anchorPaneId)?.agentSession),
    targetIdFor: (paneId) => paneForId(paneId)?.targetId ?? paneTargets.get(paneId),
    titleFor: tileTitle,
    liveTargets: () => new Set(snapshot.panes.map((pane) => pane.targetId)),
    adopt: (closedId, liveId) => canvasThreads.reassign(closedId, liveId),
  }
  boards.backfillClosedTabs()
  canvasPush = new CanvasPush({
    sending: agentPushes,
    repoRoot: COMMANDO_ROOT,
    pane: (id) => webPanes.get(id),
    title: (pane) => tileTitle(pane) ?? (pane.content?.kind === 'canvas' ? 'Canvas' : tileFileName(pane.url)),
    owns: (paneId) => agentHosts.owns(paneId),
    sendChat: (paneId, text, requestId) => agentHosts.send(paneId, text, requestId),
    undelivered: (webPaneId, keys) => webPaneFeedback.undelivered(webPaneId, keys),
    chatIdle: (paneId) => chatSessionFor(paneId)?.status === 'idle',
    eventIds: (webPaneId, keys) => chatTileEvents.idsFor(webPaneId, keys),
    delivered: (ids) => chatTileEvents.delivered(ids),
    status: (paneId) => agentStatuses.get(paneId),
    sendTerminal: sendAgentTerminal,
  })
  guides = new Guides({
    store: new GuideStateStore(defaultGuideStatePath(port)),
    pane: (id) => webPanes.get(id),
    resolveFile: (artifactId, file) => redlineArtifacts.resolve(artifactId, file),
    changed: (artifactId, file) => broadcast({ type: 'guide_state_changed', artifactId, file }),
    owns: (paneId) => agentHosts.owns(paneId),
    sendChat: (paneId, text, requestId) => agentHosts.send(paneId, text, requestId),
    status: (paneId) => agentStatuses.get(paneId),
    sendTerminal: sendAgentTerminal,
    sending: agentPushes,
  })
  const repoPrepareCommands = new RepoPrepareCommands(defaultRepoPrepareCommandsPath(port))
  const claudeProfileCache = new ClaudeProfileCache()
  const agentProfilePreferences = new AgentProfilePreferences(undefined, undefined, () => claudeProfileCache.list(), () => claudeProfileCache.refresh())
  const agentLoginProber = new AgentLoginProber()
  /** Codex rollouts by conversation id, looked up under the CODEX_HOME the conversation ran on. */
  const codexRolloutLookups = new Map<string, Map<string, ResumeRolloutLookup>>()
  const codexRolloutPath = async (sessionId: string, codexHome = codexHomeOf(process.env)): Promise<string | undefined> => {
    if (!codexHome) return undefined
    let lookups = codexRolloutLookups.get(codexHome)
    if (!lookups) codexRolloutLookups.set(codexHome, lookups = new Map())
    return (await findResumeRollout(join(codexHome, 'sessions'), sessionId, Date.now(), lookups))?.path
  }
  /** The CODEX_HOME a pane's Codex chat or terminal Codex runs on, when it can be read. */
  const paneCodexHome = async (pane: TmuxPane): Promise<string | undefined> => {
    const chat = agentHosts.states().find((state) => state.paneId === pane.id)?.session
    if (chat) return chat.provider === 'codex' ? chat.codexHome : undefined
    if (agentStatuses.get(pane.id)?.provider !== 'codex' || pane.processId === undefined) return undefined
    return launchCodexHome(await readPaneAgentLaunch(pane.processId, 'codex').catch(() => undefined))
  }
  // What a calling pane's agent is and may do: shared by the chats and schedules agents open.
  const callerReaders = {
    status: (paneId: string) => agentStatuses.get(paneId),
    chatSession: (paneId: string) => agentHosts.states().find((state) => state.paneId === paneId)?.session,
    agentLaunch: readPaneAgentLaunch,
    codexPolicy: async (sessionId: string, codexHome: string | undefined) => {
      const file = await codexRolloutPath(sessionId, codexHome)
      return file ? codexTurnPolicy((await tailJsonLines(file)).lines) : undefined
    },
  }
  const agentChatsApi = new AgentChatsApi({
    agentToken: agentHookToken,
    ownerAuthorized: requestIsAuthorized,
    snapshot: () => snapshot,
    chatOwns: (paneId) => agentHosts.owns(paneId),
    sendChat: (paneId, text, requestId) => agentHosts.send(paneId, text, requestId, [], { delivery: 'queue' }),
    sendTerminal: sendAgentTerminal,
    agentLabel: (paneId) => {
      const status = agentStatuses.get(paneId)
      if (!status || status.provider === 'unknown') return undefined
      return status.agentSessionName ? `${status.provider} · ${status.agentSessionName}` : status.provider
    },
    creator: tmuxCreator,
    plans: chatPlans,
    prepareCommands: repoPrepareCommands,
    requests: agentChatRequests,
    ...callerReaders,
    beforePaneCreated: async (windowId) => { await tmux.releaseWindowPaneResizes(windowId) },
    // A coalesced in-flight refresh can predate the new pane or its lineage options.
    refreshSnapshot: refreshSnapshotFresh,
    // Stops what the sidebar's close dialog ticks by default, so no dev server outlives its worktree.
    // A failed process scan only leaves them running; the user asked for the chat to close.
    archiveSession: async (sessionId) => {
      let toStop: ProcessSelection | undefined
      try {
        const keys = (await processTracker.list()).filter((process) => process.sessionId === sessionId && stopsByDefault(process)).map((process) => process.key)
        if (keys.length) toStop = await processTracker.select(keys, (process) => process.sessionId === sessionId)
      } catch (error) { console.warn('[commando] Closing a chat could not list its session’s processes; they keep running', error) }
      return sessionManagement.archiveSession(sessionId, { toStop })
    },
  })
  const scheduleService = new ScheduleService({
    store: new ScheduleStore(),
    createChat: async ({ schedule, run, prompt, cwd }) => {
      const { provider, configDir, codexHome, model, permissionMode } = schedule.agent
      const agent: SessionAgentLaunch = { provider, ...chatLaunchPermission(provider, permissionMode), ...(configDir ? { configDir } : {}), ...(provider === 'codex-chat' && codexHome ? { codexHome } : {}), ...(model ? { model } : {}), prompt }
      if (Buffer.byteLength(prompt) > MAX_PANE_PROMPT_BYTES) {
        const file = await chatPlans.stash(prompt)
        agent.prompt = `Read the full opening brief at ${JSON.stringify(file.path)} and follow its instructions.`
        if (chatUsesClaudeProfile(provider) || provider === 'cursor-chat') agent.readableDir = file.dir
      }
      const sessionName = scheduleSessionName(schedule, run)
      let start = cwd
      let worktree: { branch: string; prepareCommand?: string } | undefined
      if (schedule.worktree) {
        const repo = await gitWorktrees.probe(cwd)
        if (!repo.isRepo || !repo.mainRoot) throw new Error(`${cwd} is not inside a git repository`)
        start = repo.mainRoot
        worktree = { branch: scheduleRunBranch(schedule, run), prepareCommand: await repoPrepareCommands.get(repo.mainRoot) }
      }
      await refreshSnapshotFresh()
      const names = new Set(snapshot.sessions.map((session) => session.name))
      let name = sessionName, suffix = 2
      while (names.has(name)) name = `${sessionName}-${suffix++}`
      const result = await tmuxCreator.createSession({ name, cwd: start, ...(worktree ? { worktree } : {}), agent })
      saveResurrectAfter(`starting scheduled run ${name}`)
      // The chat is running from here on, so finding its stable target gets a few tries.
      let pane: TmuxPane | undefined
      for (let attempt = 0; attempt < 3 && !pane?.targetId; attempt++) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 1_000))
        await refreshSnapshotFresh().catch((error: unknown) => console.error('[commando] refresh after a scheduled run started failed', error))
        pane = snapshot.panes.find((candidate) => candidate.id === result.created.paneId)
      }
      if (!pane?.targetId) throw new Error(`The chat opened as session ${name} but Commando could not track it`)
      return { targetId: pane.targetId, paneId: pane.id, sessionName: result.created.sessionName, cwd: result.created.panePath, ...(result.worktree ? { worktree: result.worktree.path } : {}) }
    },
    paneTarget: (paneId) => paneForId(paneId)?.targetId,
    ready: () => snapshotReady,
    chat: (targetId) => {
      const pane = snapshot.panes.find((candidate) => candidate.targetId === targetId)
      if (!pane) return undefined
      const status = agentStatuses.get(pane.id)
      return { paneId: pane.id, ...(status ? { status: status.status, summary: status.summary } : {}) }
    },
    push: (paneId, title, body, dedupeKey) => pushNotifier?.alert({ paneId, provider: agentStatuses.get(paneId)?.provider ?? 'unknown', title, body, dedupeKey }) ?? false,
    // Only a session that still holds just the run's chat is archived; anything the user added stays.
    archive: async (targetId) => {
      const pane = snapshot.panes.find((candidate) => candidate.targetId === targetId)
      if (!pane || snapshot.panes.filter((candidate) => candidate.sessionId === pane.sessionId).length !== 1) return false
      await sessionManagement.archiveSession(pane.sessionId)
      return true
    },
    restore: (targetId) => sessionManagement.restoreTarget(targetId),
    defaultAgent: async () => {
      const profiles = await agentProfilePreferences.claudeProfiles({ includeHidden: false })
      const profile = profiles.find((candidate) => candidate.isDefault) ?? profiles[0]
      return { provider: 'claude-chat', ...(profile ? { configDir: profile.configDir } : {}) }
    },
    changed: ({ created }) => broadcast({ type: 'schedules_changed', ...(created ? { created: { id: created.id, name: created.name, createdBy: created.createdBy } } : {}) }),
    log: (message, error) => console.error(`[commando] ${message}`, error ?? ''),
  })
  schedules = scheduleService
  const schedulesApi = new SchedulesApi({
    service: scheduleService,
    agentToken: agentHookToken,
    pane: (paneId) => paneForId(paneId),
    callerAgent: (pane) => callerScheduleAgent({
      chat: agentHosts.states().find((state) => state.paneId === pane.id)?.session,
      provider: agentStatuses.get(pane.id)?.provider,
      launch: (provider) => pane.processId === undefined ? Promise.resolve(undefined) : readPaneAgentLaunch(pane.processId, provider),
    }),
    callerLabel: (pane) => {
      const status = agentStatuses.get(pane.id)
      const session = snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
      return [status && status.provider !== 'unknown' ? status.provider : 'agent', session?.name].filter(Boolean).join(' · ')
    },
    callerRank: (pane) => callerPermissionRank(pane, callerReaders),
  })
  // Its own resolver: the panes' one forgets every folder a request doesn't name.
  const conversationRepos = new PaneRepoResolver((directory) => gitWorktrees.probe(directory), { ttlMs: 5 * 60_000 })
  const chatConversations = new ChatConversationIndex({
    resolveRepos: (paths) => conversationRepos.resolve(paths),
    claudeConfigDirs: async () => (await claudeProfileCache.list()).map((profile) => profile.configDir),
  })
  const commander = new Commander({
    statePath: `${sessionBriefs.statePath}.commander.json`, snapshot: () => snapshot,
    creator: tmuxCreator, refreshSnapshot: refreshSnapshotFresh,
    changed: (state) => broadcast({ type: 'commander_state', state }),
    closeSession: async (sessionId) => {
      await tmuxSessionActions.delete(sessionId)
      saveResurrectAfter('switching the Commander profile')
    },
  })
  await commander.load()
  const diffFilters = new DiffFiltersStore({ changed: (filters) => broadcast({ type: 'diff_filters', filters }) })
  await diffFilters.load()
  const releaseUpdates = await releaseUpdatesFromEnv(process.env, STATIC_ROOT, (status) => broadcast({ type: 'release_status', status }))
  await releaseUpdates?.start()
  // Assigned once relays exist; relay updates report offer deliveries to it.
  let deviceLockApi: DeviceLockApi | undefined
  const commanderRelays = new CommanderRelays({
    statePath: `${sessionBriefs.statePath}.commander-relays.json`, pane: paneForId,
    chatStatus: (id) => agentHosts.states().find((state) => state.paneId === id)?.session.status,
    status: (id) => agentStatuses.get(id), owns: (id) => agentHosts.owns(id),
    sendChat: (id, text, requestId, options) => agentHosts.send(id, text, requestId, [], options),
    sendTerminal: async (id, text) => {
      if (agentPushes.has(id)) throw new Error('Another delivery is in progress')
      agentPushes.add(id)
      try { await sendAgentTerminal(id, text) } finally { agentPushes.delete(id) }
    },
    changed: (relay) => {
      broadcast({ type: 'commander_relay', relay })
      if (relay.origin === 'devices' && relay.status !== 'queued') deviceLockApi?.messageSettled(relay.id, relay.status, relay.deliveredAt)
    },
  })
  await commanderRelays.load()
  const commanderError = (error: unknown): void => console.warn('[commando] Commander observer failed', error)
  const commanderConfigDir = async (pane: TmuxPane): Promise<string | undefined> => {
    const chat = agentHosts.states().find((s) => s.paneId === pane.id)?.session
    if (chat?.configDir) return chat.configDir
    const status = agentStatuses.get(pane.id)
    if (status?.provider !== 'claude') return undefined
    if (pane.processId !== undefined) {
      const launch = await readPaneAgentLaunch(pane.processId, 'claude').catch(() => undefined)
      if (launch?.env.CLAUDE_CONFIG_DIR) return launch.env.CLAUDE_CONFIG_DIR
    }
    return status.agentSessionId ? (await chatConversations.find('claude', status.agentSessionId))?.configDir : undefined
  }
  const turnBriefs = new TurnBriefs({
    statePath: `${sessionBriefs.statePath}.turn-briefs.json`, recordsPath: `${sessionBriefs.statePath}.turn-records.json`, port,
    commanderTarget: () => commander.state().targetId,
    configDir: async (id) => { const pane = paneForId(id); return pane ? commanderConfigDir(pane) : undefined },
    changed: (brief) => {
      broadcast({ type: 'turn_brief', brief })
      void commanderStalls.check().catch(commanderError)
    },
    chatItems: (turn) => agentHosts.items(turn.status.paneId),
    details: async (turn, { since, until, previousTurnId, items }) => {
      // Tiles are read before the PR lookup yields, so the next turn's can't slip in.
      const panes = webPanes.list()
      return gatherTurnDetails({
        status: turn.status, since, until, previousTurnId, items,
        brief: sessionBriefs.get(turn.status.paneId) ?? undefined,
        prs: await prs.paneRecords(turn.targetId).catch(() => []),
        webPanes: panes,
      })
    },
    recordChanged: (record) => broadcast({ type: 'turn_record', record }),
  })
  await turnBriefs.load()
  const commanderStalls: CommanderStalls = new CommanderStalls({
    agents: () => commanderApi.agents({ all: true }), watched: () => new Set(commanderApi.agents().map((agent) => agent.targetId)),
    status: (id) => agentStatuses.get(id),
    commander: () => commander.state(), relays: commanderRelays,
  })
  const commanderApi: CommanderApi = new CommanderApi({
    agentToken: agentHookToken, ownerAuthorized: requestIsAuthorized, snapshot: () => snapshot,
    claudeProfiles: () => agentProfilePreferences.claudeProfiles({ includeHidden: true }),
    status: (id) => agentStatuses.get(id), commander, relays: commanderRelays, stalls: commanderStalls,
    brief: (target) => turnBriefs.get(target), sessionBrief: (id) => sessionBriefs.get(id) ?? undefined,
    chatSession: (id) => agentHosts.states().find((s) => s.paneId === id)?.session,
    owns: (id) => agentHosts.owns(id), items: (id) => agentHosts.items(id), seen: () => paneSeen.snapshot(),
    configDir: commanderConfigDir,
    screen: async (pane) => (await captureRenderedCompanionOutput(tmux, pane.sessionId, pane.id)).output,
    codexRollout: async (sessionId, pane) => codexRolloutPath(sessionId, await paneCodexHome(pane)),
  })
  // Backfills panes with no recorded activity (first run, or work done before this
  // daemon tracked it) from when their transcript was last written.
  const activitySeedAttempts = new Set<string>()
  seedPaneActivity = (status) => {
    const pane = paneForId(status.paneId)
    if (!pane || !status.agentSessionId || paneActivity.has(pane.id) || activitySeedAttempts.has(pane.id)) return
    activitySeedAttempts.add(pane.id)
    void commanderApi.transcriptFile(pane)
      .then(async (file) => file ? paneActivity.seed(pane.id, (await stat(file)).mtimeMs) : null)
      .then((activity) => { if (activity) broadcast({ type: 'pane_activity', activity }) })
      .catch(() => undefined)
  }
  observeCommanderStatus = createCommanderStatusObserver({
    pane: paneForId, owns: (id) => agentHosts.owns(id), items: (id) => agentHosts.items(id),
    finalMessage: (id) => agentStatuses.finalMessage(id), sessionBrief: (id) => sessionBriefs.get(id) ?? undefined,
    chatSession: (id) => agentHosts.states().find((s) => s.paneId === id)?.session,
    briefs: {
      observe: (turn) => {
        turnBriefs.observe(turn)
        const prompt = [...agentHosts.items(turn.status.paneId)].reverse().find((item) => item.kind === 'user_message')
        try { boardLinkHarvest.observe(turn, prompt?.kind === 'user_message' ? prompt.text : undefined, sessionBriefs.get(turn.status.paneId)?.agentSession) }
        catch (error) { boardOptions.onError(error) }
      },
      remove: (paneId) => { turnBriefs.remove(paneId); boardLinkHarvest.remove(paneId) },
    }, stalls: commanderStalls, relays: commanderRelays, error: commanderError,
  })
  reconcileCommander = () => {
    commander.reconcile()
    void commanderRelays.flush().catch(commanderError)
    void commanderStalls.check().catch(commanderError)
  }
  turnBriefs.start()
  commanderRelays.start()
  commanderStalls.start()
  const builtinDeviceLocks = new DeviceLockRegistry({ statePath: defaultDeviceLockStatePath(port) })
  // Device locks run on Commando's built-in queue or on device farms (Settings > Device farm); the store can switch
  // between them while Commando runs.
  const deviceLockRegistry = new SwitchableLockStore(builtinDeviceLocks)
  const busyProcesses = new BusyProcessWatch()
  const deviceFarm = new DeviceFarmController({ path: defaultDeviceFarmSettingsPath(port), store: deviceLockRegistry, builtin: builtinDeviceLocks,
    commandoLocksPath: defaultDeviceLockStatePath(port), daemonPort: port })
  deviceFarm.start()
  // A finished turn means the agent is idle; `settledAt` marks when that run began.
  const deviceIdleSince = (paneId: string): number | undefined => {
    const status = agentStatuses.get(paneId)
    return status?.status === 'done' ? status.settledAt ?? status.updatedAt : undefined
  }
  deviceLockApi = new DeviceLockApi({
    token: agentHookToken,
    registry: deviceLockRegistry,
    paneExists: leasePaneExists,
    sessionName: async (paneId) => {
      const pane = paneForId(paneId)
      return (pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)?.name) ?? null
    },
    // On a farm, the farm itself watches for builds outside the lock and says what a device is waiting for.
    processes: {
      refresh: () => deviceLockRegistry.store === builtinDeviceLocks ? busyProcesses.refresh() : Promise.resolve(),
      busy: (resource, requesters) => deviceLockRegistry.store === builtinDeviceLocks ? busyProcesses.busy(resource, requesters) : deviceLockRegistry.waitingFor(resource, []),
    },
    // Delivered like a Commander relay: queued until the agent's turn ends.
    message: async (paneId, text) => (await commanderRelays.enqueue({ paneId, origin: 'devices', kind: 'relay', delivery: 'queue', text })).id,
    cancelMessage: async (id) => { await commanderRelays.cancel(id) },
    // A Codex agent (hosted chat or terminal) runs it with Commando's Node link, which its sandbox rules allow.
    cli: (paneId) => `${hookNodeCommand(agentHosts.providerFor(paneId) ?? agentStatuses.get(paneId)?.provider)} ${JSON.stringify(join(homedir(), '.commando', 'hooks', 'commando-device.mjs'))}`,
  })
  deviceLockApi.start()
  // Prompts to Codex agents name Commando's Node link once it exists; make it before the first one.
  void (async () => ensureCommandoNode(homedir(), await realpath(process.execPath)))().catch((error) => console.error('[commando] failed to make the Commando Node link', error))
  // Every brief publish reads the claims, so build them once per change rather than per brief.
  let cachedDeviceClaims: ReturnType<typeof deviceLockClaimsByPane> | undefined
  deviceClaims = () => (cachedDeviceClaims ??= deviceLockClaimsByPane(deviceLockRegistry))
  // Pushes to the companion app when a device queue needs the owner (idle or overrunning holder, long wait).
  const deviceAlertTimer = setInterval(() => {
    if (!pushNotifier) return
    for (const alert of deviceLockAlerts(deviceLockRegistry.snapshot(), Date.now(), deviceIdleSince).filter((candidate) => candidate.paneId.startsWith('%'))) {
      if (deviceLockRegistry.alertSent(alert.dedupeKey)) continue
      if (pushNotifier.alert({ ...alert, provider: agentStatuses.get(alert.paneId)?.provider ?? 'unknown' })) deviceLockRegistry.recordAlert(alert.dedupeKey, alert.ref)
    }
  }, 30_000)
  deviceAlertTimer.unref()
  // Each pane's worklog shows its locks: republish the panes whose locks changed (debounced; queues change in bursts).
  const claimsText = (claims: ReturnType<typeof deviceLockClaimsByPane>) => new Map([...claims].map(([paneId, entry]) => [paneId, JSON.stringify(entry.claims)]))
  let publishedClaims = claimsText(deviceClaims())
  let devicePublish: ReturnType<typeof setTimeout> | undefined
  deviceLockRegistry.onChange(() => {
    cachedDeviceClaims = undefined
    devicePublish ??= setTimeout(() => {
      devicePublish = undefined
      const current = claimsText(deviceClaims!())
      for (const paneId of new Set([...publishedClaims.keys(), ...current.keys()])) {
        if (publishedClaims.get(paneId) === current.get(paneId)) continue
        const pane = paneForId(paneId)
        const session = pane && snapshot.sessions.find((candidate) => candidate.id === pane.sessionId)
        if (pane && session) void publishSessionBrief(withSimulatorClaim(sessionBriefs.get(paneId), pane, session.name))
      }
      publishedClaims = current
    }, 200)
    devicePublish.unref()
  })
  const deviceWallApi = new DeviceWallApi({
    registry: deviceLockRegistry, locks: deviceLockApi, discovery: new DeviceDiscovery(), farms: () => deviceFarm.farmStatus(),
    idleSince: deviceIdleSince,
    message: (paneId, text) => commanderRelays.enqueue({ paneId, origin: 'devices', kind: 'relay', delivery: 'queue', text }),
  })
  const conversationTitles = new ConversationTitles({ briefs: sessionBriefs, index: chatConversations, onChange: publishSessionBrief })
  conversationTitles.start()
  const persistedAsides = new PersistedAsideSessions()
  const chatConversationsApi = new ChatConversationsApi({
    index: chatConversations,
    resumes: agentResume,
    briefs: sessionBriefs,
    sessionPreferences,
    snapshot: () => snapshot,
    serverId: () => snapshotServerId,
    chatSession: (paneId) => agentHosts.states().find((state) => state.paneId === paneId)?.session,
    chatSessions: () => agentHosts.states().map((state) => state.session),
    asideSessionIds: async () => asideSessionIds(agentHosts.states(), await persistedAsides.sessionIds()),
    agentSessions: () => snapshot.panes.flatMap((pane) => agentStatuses.openConversationStatus(pane.id, pane.command, processStatusForPane(pane).provider) ?? []),
    creator: tmuxCreator,
    beforePaneCreated: async (paneId) => {
      const windowId = paneForId(paneId)?.windowId
      if (windowId) await tmux.releaseWindowPaneResizes(windowId)
    },
    refreshSnapshot: refreshSnapshotFresh,
    restoreWorktree: ({ candidates, branch, path }) => gitWorktrees.restoreDeletedWorktree(candidates, path, branch),
  })
  const chatHandoffApi = new ChatHandoffApi({
    chatSession: (paneId) => agentHosts.states().find((state) => state.paneId === paneId)?.session,
    chatItems: (paneId) => agentHosts.items(paneId),
    creator: tmuxCreator,
    plans: chatPlans,
    prepareHandoff: (paneId, from, to) => agentHosts.prepareProviderHandoff(paneId, from, to),
    announceHandoff: (paneId) => agentHosts.announceProviderHandoff(paneId),
    cancelHandoff: (paneId) => agentHosts.cancelProviderHandoff(paneId),
    refreshSnapshot: refreshSnapshotFresh,
  })
  // The first scan reads every transcript's head; do it before anyone opens the picker.
  setTimeout(() => { void chatConversations.list().catch((error: unknown) => console.warn('[commando] Could not list chat conversations', error)) }, 5_000).unref()
  const chatMessageIndex = new ChatMessageIndex({
    dbPath: resolve(process.env.COMMANDO_CHAT_MESSAGES_INDEX_PATH ?? `${sessionBriefs.statePath}.messages-index.sqlite`),
    claudeConfigDirs: async () => (await claudeProfileCache.list()).map((profile) => profile.configDir),
  })
  const chatMessagesApi = new ChatMessagesApi({
    index: chatMessageIndex,
    snapshot: () => snapshot,
    briefs: sessionBriefs,
    chats: () => agentHosts.states().filter((state) => isMainChatKey(state.paneId)),
    agentSessions: () => snapshot.panes.flatMap((pane) => agentStatuses.openConversationStatus(pane.id, pane.command, processStatusForPane(pane).provider) ?? []),
  })
  setTimeout(() => { void chatMessageIndex.triggerSync() }, 6_000).unref()
  const webPanesApi = new WebPanesApi({
    restoreSnapshot: (id, destination) => boards.restoreSnapshot(id, destination),
    onRestored: (pane) => invalidateRestoredWebPane(chromiumEngine, webTileRelay, pane),
    readOnlyArtifact: (id) => redlineArtifacts.isReadOnly(id),
    service: webPanes,
    guides,
    feedback: webPaneFeedback,
    pending: webPanePending,
    canvasThreads,
    spotlight: canvasSpotlight,
    onFeedbackSent: (id, notes) => {
      const pane = webPanes.get(id)
      try { canvasSnapshots.captureSent(pane, notes) }
      catch (error) { console.warn('[commando] canvas snapshot failed', error) }
      const source = tileSource(pane)
      const session = pane ? chatSessionFor(pane.anchorPaneId) : undefined
      if (pane && source && session && agentHosts.owns(pane.anchorPaneId)) {
        // A waiting poll already has the notes; otherwise a redline Send waits for a busy agent to go idle.
        const keys = notes.flatMap((note) => note.deliveryKey ? [note.deliveryKey] : [])
        const status = keys.length && !webPaneFeedback.undelivered(id, keys).length ? 'collected'
          : source === 'redline' && session.status !== 'idle' ? 'waiting' : 'sent'
        chatTileEvents.sent(pane, source, notes, { title: tileTitle(pane), status, sessionId: session.sessionId })
      }
      void canvasPush?.deliver(id, notes)
    },
    onOpened: (pane) => {
      if (pane.openedBy !== 'agent' || !agentHosts.owns(pane.anchorPaneId)) return
      const source = pane.content?.kind === 'canvas' ? 'canvas' : !pane.content && isRedlineArtifactUrl(pane.url) ? 'redline' : undefined
      if (source) chatTileEvents.opened(pane, source, tileTitle(pane), chatSessionFor(pane.anchorPaneId)?.sessionId)
    },
    attachmentStore: webPaneAttachments,
    agentRequests: webPaneAgentRequests,
    onPendingChanged: (webPaneId, notes) => {
      webTileRelay.broadcastPending(webPaneId, notes)
      if (webPanes.get(webPaneId)?.content?.kind === 'canvas') broadcast({ type: 'canvas_pending_changed', webPaneId })
    },
    agentToken: agentHookToken,
    ownerAuthorized: (request, url) => requestIsAuthorized(request, url),
    paneForTarget: (targetId) => {
      const pane = snapshot.panes.find((candidate) => candidate.targetId === targetId && !candidate.dead)
      return pane ? { id: pane.id, sessionId: pane.sessionId, windowId: pane.windowId, width: pane.width, height: pane.height } : undefined
    },
    paneForId: (paneId) => {
      const pane = paneForId(paneId)
      return pane
        ? {
            id: pane.id,
            sessionId: pane.sessionId,
            windowId: pane.windowId,
            width: pane.width,
            height: pane.height,
          }
        : undefined
    },
    agentLabel: webPaneAgentLabel,
    onChange: () => publishWebPanes(),
    cdpInfo: (webPaneId) => {
      const pane = webPanes.get(webPaneId)
      if (!pane) return Promise.reject(new Error('Web pane does not exist'))
      if (readOnlyPane(pane)) return Promise.reject(new WebPaneError(409, 'Saved copies cannot expose CDP'))
      chromiumEngine.updatePendingSnapshot(webPaneId, webPanePending.snapshot(webPaneId))
      return chromiumEngine.cdpInfo(webPaneId, pane.url)
    },
    onConfirmed: (pane) => {
      if (pane.engine !== 'chromium' || readOnlyPane(pane)) return
      chromiumEngine.updatePendingSnapshot(pane.id, webPanePending.snapshot(pane.id))
      void chromiumEngine.navigate(pane.id, pane.url).catch((error: unknown) => {
        console.error('[commando] chromium tile navigation after confirm failed', error)
      })
    },
    onReopen: (pane) => {
      if (pane.engine !== 'chromium' || readOnlyPane(pane)) return
      chromiumEngine.updatePendingSnapshot(pane.id, webPanePending.snapshot(pane.id))
      void chromiumEngine.navigate(pane.id, pane.url).catch((error: unknown) => {
        console.error('[commando] chromium tile navigation after reopen failed', error)
      })
    },
    onReload: (pane) => {
      if (pane.engine !== 'chromium' || readOnlyPane(pane)) return
      void chromiumEngine.reload(pane.id, pane.url).catch((error: unknown) => {
        console.error('[commando] chromium tile reload failed', error)
      })
    },
    onClosed: (webPaneId) => {
      chromiumEngine.clearPendingSnapshot(webPaneId)
      chromiumEngine.closeTile(webPaneId)
      webTileRelay.dropTile(webPaneId)
      // The pending journal deliberately survives: reopening the same URL
      // adopts the unsent pills back (they expire with the TTL sweep).
    },
  })
  const canvasSnapshots = new CanvasSnapshotsStore(redlineArtifacts, defaultCanvasSnapshotsPath(port))
  canvasSnapshots.prune()
  const deckBackups = new FolderBackups(redlineArtifacts)
  void deckBackups.prune().catch((error: unknown) => console.warn('[commando] deck backup prune failed', error))
  const canvasWatch = new CanvasWatch(redlineArtifacts, (change) => {
    // `['*']` is the daemon's own reload signal (a registration, a replaced copy), not an edit.
    if (change.changed.some((path) => path !== '*')) deckBackups.changed(change.artifactId)
    broadcast({ type: 'canvas_changed', ...change })
    boardThumbWorker.changed(change.artifactId)
    captureOpenBoardTabs()
  })
  canvasWatch.sync(webPanes.list())
  canvasThreads.retain(new Set([...webPanes.list().map((pane) => pane.id), ...webPanes.retainedIds()]))
  const redlineApi = new RedlineApi({
    readOnlyArtifact: (id) => redlineArtifacts.isReadOnly(id) || webPanes.list().some((pane) => isReadOnlyWebPane(pane) && pane.content?.kind !== 'simulator' && pane.content?.artifactId === id),
    agentToken: agentHookToken,
    ownerAuthorized: (request, url) => requestIsAuthorized(request, url),
    artifacts: redlineArtifacts,
    backups: deckBackups,
    onRegistered: (artifactId) => {
      canvasWatch.replaced(artifactId)
      canvasWatch.sync(webPanes.list())
    },
    snapshots: canvasSnapshots,
    screenshot: (url, width, height) => chromiumEngine.screenshot(url, width, height),
    baseUrl: `http://127.0.0.1:${port}`,
  })

  const handleClientMessage = (client: ClientState, message: ParsedClientMessage): void => {
    switch (message.type) {
      case 'tiles_on_screen': {
        client.tilesOnScreen = new Set(message.tileIds)
        refreshTileViews()
        break
      }
      case 'mark_panes_seen': {
        const changed = paneSeen.mark(message.paneIds.filter(paneExists))
        if (Object.keys(changed).length > 0) broadcast({ type: 'pane_seen', seen: changed })
        break
      }
      case 'subscribe': {
        const statusPaneIds = message.statusPaneIds ?? []
        if (
          message.paneIds.some((paneId) => !streamPaneExists(paneId)) ||
          statusPaneIds.some((paneId) => !streamPaneExists(paneId))
        ) {
          violation(client, 'invalid_pane', 'Subscription references an unknown pane')
          return
        }
        const previous = client.subscribedPaneIds
        // A pane leaving the screen was last viewed now; one arriving is viewed from now.
        paneViews.record([...new Set([...previous, ...message.paneIds])].filter(paneExists))
        const previouslyObserved = new Set([...previous, ...client.statusPaneIds])
        client.subscribedPaneIds = new Set(message.paneIds)
        client.statusPaneIds = new Set(
          statusPaneIds.filter((paneId) => !client.subscribedPaneIds.has(paneId)),
        )
        for (const paneId of previous) {
          if (!client.subscribedPaneIds.has(paneId)) {
            client.paneStreams.delete(paneId)
            client.paneResetGate.forget(paneId)
          }
        }
        const newlySubscribed = message.paneIds.filter(
          (paneId) => !previous.has(paneId),
        )
        for (const paneId of newlySubscribed) {
          client.paneStreams.set(paneId, {
            seeding: true,
            requestedGeneration: 0,
            sourceCols: 0,
            sourceRows: 0,
            task: null,
          })
        }
        syncRequiredSessions()
        for (const paneId of newlySubscribed) requestPaneSeed(client, paneId)
        for (const paneId of client.statusPaneIds) {
          if (!previouslyObserved.has(paneId)) primeStatusTail(paneId)
        }
        return
      }
      case 'input': {
        const cost = inputRateCost(Buffer.byteLength(message.data, 'utf8'))
        if (!client.inputLimiter.take(cost)) {
          sendError(client, 'rate_limited', 'Input rate limit exceeded', message.requestId)
          return
        }
        const pane = streamPaneForId(message.paneId)
        if (!pane) {
          sendError(client, 'invalid_pane', 'Pane does not exist', message.requestId)
          return
        }
        queueInput(client, message.paneId, message.requestId, () =>
          tmux.sendText(pane.sessionId, message.paneId, message.data),
        )
        return
      }
      case 'input_bytes': {
        const cost = inputRateCost(message.bytes.length)
        if (!client.inputLimiter.take(cost)) {
          sendError(client, 'rate_limited', 'Input rate limit exceeded', message.requestId)
          return
        }
        const pane = streamPaneForId(message.paneId)
        if (!pane) {
          sendError(client, 'invalid_pane', 'Pane does not exist', message.requestId)
          return
        }
        queueInput(client, message.paneId, message.requestId, () =>
          tmux.sendBytes(pane.sessionId, message.paneId, message.bytes),
        )
        return
      }
      case 'paste': {
        const pane = streamPaneForId(message.paneId)
        if (!pane) {
          sendError(client, 'invalid_pane', 'Pane does not exist', message.requestId)
          return
        }
        queueInput(client, message.paneId, message.requestId, () =>
          tmux.pasteText(message.paneId, message.data),
        )
        return
      }
      case 'key':
        if (!client.inputLimiter.take(1)) {
          sendError(client, 'rate_limited', 'Input rate limit exceeded', message.requestId)
          return
        }
        const pane = streamPaneForId(message.paneId)
        if (!pane) {
          sendError(client, 'invalid_pane', 'Pane does not exist', message.requestId)
          return
        }
        queueInput(client, message.paneId, message.requestId, () =>
          tmux.sendKey(pane.sessionId, message.paneId, message.key),
        )
        return
      case 'request_pane_reset': {
        const pane = streamPaneForId(message.paneId)
        if (!pane || !client.subscribedPaneIds.has(message.paneId)) {
          sendError(
            client,
            'invalid_pane',
            'Pane reset references an unavailable pane',
            message.requestId,
          )
          return
        }
        const decision = client.paneResetGate.decide(
          message.paneId,
          Boolean(client.paneStreams.get(message.paneId)?.task),
        )
        if (decision === 'coalesce') return
        if (decision === 'rate_limited') {
          sendError(
            client,
            'rate_limited',
            'Pane reset rate limit exceeded',
            message.requestId,
          )
          return
        }
        requestPaneSeed(client, message.paneId)
        return
      }
      case 'resize_pane': {
        const pane = streamPaneForId(message.paneId)
        if (!pane || !client.subscribedPaneIds.has(message.paneId)) {
          sendError(client, 'invalid_pane', 'Resize references an unavailable pane', message.requestId)
          return
        }
        void tmux
          .resizePane(client.id, message.paneId, message.cols, message.rows)
          .then((changed) => changed ? refreshSnapshot() : undefined)
          .catch((error: unknown) => {
            sendError(
              client,
              error instanceof TmuxResizeLeaseBusyError
                ? 'resize_window_busy'
                : 'tmux_resize_failed',
              error instanceof Error ? error.message : 'tmux resize failed',
              message.requestId,
            )
          })
        return
      }
      case 'release_resize':
        void tmux
          .releasePaneResize(client.id, message.paneId)
          .then((changed) => changed ? refreshSnapshot() : undefined)
          .catch((error: unknown) => {
            sendError(
              client,
              'tmux_resize_release_failed',
              error instanceof Error ? error.message : 'tmux resize release failed',
              message.requestId,
            )
          })
        return
      case 'apply_window_layout':
      case 'set_window_layout': {
        const window = snapshot.windows.find((candidate) => candidate.id === message.windowId)
        const specPaneIds = layoutSpecPaneIds(message.spec)
        if (
          !window ||
          window.paneIds.length !== specPaneIds.length ||
          window.paneIds.some((paneId) => !specPaneIds.includes(paneId))
        ) {
          sendError(
            client,
            'invalid_window_layout',
            'Window layout must include every current pane in the window',
            message.requestId,
          )
          return
        }
        void (message.type === 'apply_window_layout'
          ? tmux.applyWindowLayout(client.id, message.windowId, message.spec)
          : tmux.setWindowLayout(message.windowId, message.spec))
          .then((changed) => changed ? refreshSnapshot() : undefined)
          .catch((error: unknown) => {
            sendError(
              client,
              error instanceof TmuxResizeLeaseBusyError
                ? 'resize_window_busy'
                : 'tmux_layout_failed',
              error instanceof Error ? error.message : 'tmux layout failed',
              message.requestId,
            )
          })
        return
      }
      case 'release_all_resizes':
        void tmux
          .releasePaneResize(client.id)
          .then((changed) => changed ? refreshSnapshot() : undefined)
          .catch((error: unknown) => {
            sendError(
              client,
              'tmux_resize_release_failed',
              error instanceof Error ? error.message : 'tmux resize release failed',
              message.requestId,
            )
          })
        return
      case 'refresh': {
        const previousSnapshot = snapshot
        void refreshSnapshot()
          .then((currentSnapshot) => {
            if (snapshotsHaveSameState(previousSnapshot, currentSnapshot)) {
              send(client, { type: 'snapshot', snapshot: currentSnapshot })
            }
            for (const paneId of client.subscribedPaneIds) {
              requestPaneSeed(client, paneId)
            }
          })
          .catch((error: unknown) => {
            reportTmuxError(error)
            sendError(
              client,
              'refresh_failed',
              error instanceof Error ? error.message : 'Snapshot refresh failed',
              message.requestId,
            )
          })
        return
      }
      case 'load_workspace':
        void workspaces
          .load(message.sessionId)
          .then((workspace) =>
            send(client, {
              type: 'workspace',
              sessionId: message.sessionId,
              workspace,
              requestId: message.requestId,
              reason: 'load',
            }),
          )
          .catch((error: unknown) =>
            sendError(
              client,
              'workspace_load_failed',
              error instanceof Error ? error.message : 'Workspace load failed',
            ),
          )
        return
      case 'watch_interactions': {
        if (message.enabled) {
          client.releaseInteractions ??= interactions.registerConsumer()
        } else {
          client.releaseInteractions?.()
          client.releaseInteractions = null
        }
        return
      }
      case 'retry_agent_resume': {
        agentResume.retry(message.targetId, tmux.serverId)
        return
      }
      case 'answer_agent_request': {
        if (!paneExists(message.paneId)) {
          sendError(client, 'invalid_pane', 'Pane does not exist', message.requestId)
          return
        }
        if (client.answeredRequestIds.has(message.requestId)) {
          send(client, {
            type: 'agent_request_answered',
            paneId: message.paneId,
            interactionId: message.interactionId,
            changed: false,
            requestId: message.requestId,
          })
          return
        }
        const outcome = answerAgentRequest(
          {
            interactions,
            registry: agentStatuses,
            onStatusChange: publishAgentStatusChange,
            onAnswered: () => companion?.publish(),
          },
          message.paneId,
          message.interactionId,
          message.answer,
        )
        if (!outcome.ok) {
          sendError(client, outcome.code, outcome.message, message.requestId)
          return
        }
        client.answeredRequestIds.remember(message.requestId)
        send(client, {
          type: 'agent_request_answered',
          paneId: message.paneId,
          interactionId: message.interactionId,
          changed: outcome.changed,
          requestId: message.requestId,
        })
        return
      }
      case 'watch_usage': {
        if (!message.enabled) {
          client.releaseUsage?.()
          client.releaseUsage = undefined
          return
        }
        if (!client.releaseUsage) {
          client.releaseUsage = providerUsage.acquire((usage) => {
            send(client, { type: 'provider_usage', usage })
          })
        }
        send(client, { type: 'provider_usage', usage: providerUsage.values() })
        return
      }
      case 'refresh_usage': {
        if (!client.releaseUsage) {
          sendError(
            client,
            'usage_not_watched',
            'Enable usage updates before refreshing',
            message.requestId,
          )
          return
        }
        void providerUsage.refresh().catch((error: unknown) => {
          sendError(
            client,
            'usage_refresh_failed',
            error instanceof Error ? error.message : 'Usage refresh failed',
            message.requestId,
          )
        })
        return
      }
      case 'chat_file_search': {
        void agentHosts.searchFiles(message.paneId, message.query).then((result) => {
          send(client, { type: 'chat_file_search_result', paneId: message.paneId, requestId: message.requestId, ...result })
        })
        return
      }
      case 'chat_aside': {
        void (async () => {
          if (message.action.action === 'open' && message.action.images?.length) {
            const stored = await Promise.all(message.action.images.map((image) => chatImages.exists(image.id)))
            if (stored.includes(false)) return send(client, { type: 'chat_aside_result', paneId: message.paneId, requestId: message.requestId, ok: false, error: 'An attached image is no longer stored; attach it again' })
          }
          const result = await agentHosts.aside(message.paneId, message.action)
          if (result.ok && message.action.action === 'promote') {
            const main = agentHosts.states().find((state) => state.paneId === message.paneId)
            const asideId = message.action.asideId
            const record = main?.asides?.find((entry) => entry.id === asideId && entry.status === 'promoted')
            if (!main || !record?.sessionId) throw new Error('The promoted conversation is no longer available')
            const created = await chatConversationsApi.promoteAside(main.session, record.sessionId)
            return send(client, { type: 'chat_aside_result', paneId: message.paneId, requestId: message.requestId, ...result, promotedPaneId: created.paneId })
          }
          send(client, { type: 'chat_aside_result', paneId: message.paneId, requestId: message.requestId, ...result })
        })().catch((error: unknown) => send(client, { type: 'chat_aside_result', paneId: message.paneId, requestId: message.requestId, ok: false, error: error instanceof Error ? error.message : String(error) }))
        return
      }
      case 'chat_mcp': {
        void agentHosts.mcp(message.paneId, message.request).then(async (result) => {
          // A browser blocks a page opened this long after the key press, so the daemon opens it on this Mac.
          const authOpened = result.authUrl && client.local
            ? await openUrlInBrowser(result.authUrl).then(() => true, () => false)
            : false
          send(client, { type: 'chat_mcp_result', paneId: message.paneId, requestId: message.requestId, ...result, ...(authOpened ? { authOpened } : {}) })
        })
        return
      }
      case 'chat_subagent_transcript': {
        void agentHosts.subagentTranscript(message.paneId, message.agentId).then((result) => {
          send(client, { type: 'chat_subagent_transcript_result', paneId: message.paneId, requestId: message.requestId, ...result })
        })
        return
      }
      case 'chat_send': {
        // Image sends check their files first; later sends to the pane wait so turns keep their order.
        const paneId = message.paneId
        const next = (chatSends.get(paneId) ?? Promise.resolve())
          .then(() => deliverChatSend(client, message))
          .catch((error: unknown) => sendError(client, 'chat_send_failed', error instanceof Error ? error.message : 'Send failed', message.requestId))
        chatSends.set(paneId, next)
        void next.finally(() => { if (chatSends.get(paneId) === next) chatSends.delete(paneId) })
        return
      }
      case 'chat_configure':
        if (message.settings.configDir !== undefined) {
          // A profile switch moves the conversation into another config folder, so only a listed profile will do.
          const { configDir } = message.settings
          void (async () => {
            const session = agentHosts.states().find((state) => state.paneId === message.paneId)?.session
            if (!session) return sendError(client, 'chat_unavailable', 'No agent host is connected for this pane', message.requestId)
            if (!hostTakesProfileSwitch(session)) return sendError(client, 'chat_unavailable', 'This chat cannot switch Claude profiles; restart it first', message.requestId)
            const profiles = await agentProfilePreferences.claudeProfiles({ includeHidden: true })
            if (!profiles.some((profile) => profile.configDir === configDir)) return sendError(client, 'chat_unavailable', 'Unknown Claude profile', message.requestId)
            if (!agentHosts.configure(message.paneId, message.settings, message.requestId)) sendError(client, 'chat_unavailable', 'No agent host is connected for this pane', message.requestId)
          })().catch((error: unknown) => sendError(client, 'chat_unavailable', error instanceof Error ? error.message : 'Profile switch failed', message.requestId))
          return
        }
      // falls through
      case 'chat_interrupt':
      case 'chat_restart':
      case 'chat_answer': {
        const delivered = message.type === 'chat_interrupt'
            ? agentHosts.interrupt(message.paneId, message.requestId, message.dropQueued)
            : message.type === 'chat_restart'
              ? agentHosts.restart(message.paneId, message.requestId)
              : message.type === 'chat_configure'
                ? agentHosts.configure(message.paneId, message.settings, message.requestId)
                : agentHosts.answer(message.paneId, message.chatRequestId, message.answer, message.requestId)
        if (!delivered) {
          sendError(client, 'chat_unavailable', message.type !== 'chat_answer'
            ? 'No agent host is connected for this pane'
            : agentHosts.answered(message.paneId, message.chatRequestId)
              ? 'Already answered on another device'
              : 'That request is no longer waiting for an answer', message.requestId)
        }
        return
      }
      case 'chat_switch': {
        const error = agentHosts.switchToClaudeCode(message.paneId, message.action, message.draft, message.requestId)
        if (error) sendError(client, 'chat_unavailable', error, message.requestId)
        return
      }
      case 'chat_carry_taken':
        agentHosts.takeCarried(message.paneId, message.carryId, message.images)
        return
      case 'chat_history': {
        const chat = agentHosts.states().find((state) => state.paneId === message.paneId)
        if (!chat) {
          sendError(client, 'chat_unavailable', 'No chat is running in this pane', message.requestId)
          return
        }
        // Unbounded for this client from now on: it asked for the whole conversation.
        client.fullChatPanes.add(message.paneId)
        send(client, { type: 'chat_state', chat })
        return
      }
      case 'dismiss_ask': {
        // Nothing reaches the agent now: the brief remembers the dismissal for its next turn.
        const { paneId, key } = message
        void (async () => {
          const block = BLOCK_ASK_KEY.test(key) ? agentHosts.dismissBlockAsk(paneId, key) : undefined
          const brief = await sessionBriefs.dismissAsk(paneId, key, block?.question)
          if (brief) await publishSessionBrief(brief)
          else if (!block) sendError(client, 'ask_unavailable', 'That question is no longer open', message.requestId)
        })().catch((error: unknown) => sendError(client, 'ask_unavailable', error instanceof Error ? error.message : 'Dismiss failed', message.requestId))
        return
      }
      case 'chat_return': {
        const pane = paneForId(message.paneId)
        if (!pane) {
          sendError(client, 'invalid_pane', 'Pane does not exist', message.requestId)
          return
        }
        if (chatReturns.has(message.paneId)) return
        chatReturns.add(message.paneId)
        void returnToChat({
          panePid: panePidFromTmux,
          paneCommand: async (paneId) => (await runTmuxCreateCommand([...tmuxSocketArgsFromEnv(), 'display-message', '-p', '-t', paneId, '#{pane_current_command}']).catch(() => '')).trim() || undefined,
          status: (paneId) => agentStatuses.get(paneId),
          handoff: (sessionId) => chatHandoffs.get(sessionId),
          handoffForPane: (paneId) => chatHandoffs.forPane(paneId),
          chatOwnsPane: (paneId) => agentHosts.owns(paneId),
          readProcessTable,
          signal: (pid, signal) => { process.kill(pid, signal) },
          returnCommand: chatReturnCommand,
          sendCommand: async (paneId, command) => {
            const current = paneForId(paneId)
            if (!current) throw new Error('the pane is gone')
            await tmux.sendText(current.sessionId, paneId, command)
            await tmux.sendKey(current.sessionId, paneId, 'Enter')
          },
        }, message.paneId).then(
          (error) => { if (error) sendError(client, 'chat_unavailable', error, message.requestId) },
          (error: unknown) => sendError(client, 'chat_unavailable', `Couldn't return to the chat: ${error instanceof Error ? error.message : String(error)}`, message.requestId),
        ).finally(() => chatReturns.delete(message.paneId))
        return
      }
      case 'chat_external_stop': {
        void externalAgents.stop(message.paneId, message.runId).then(
          (stopped) => { if (!stopped) sendError(client, 'chat_unavailable', 'This external run is no longer available in this pane', message.requestId) },
          () => sendError(client, 'chat_unavailable', 'Could not stop this external run', message.requestId),
        )
        return
      }
      case 'chat_queue':
      case 'chat_task': {
        if (!agentHosts.takesTurnFlow(message.paneId)) {
          sendError(client, 'chat_unavailable', agentHosts.owns(message.paneId)
            ? 'This chat started before queueing and subagent controls; restart it to use them'
            : 'No agent host is connected for this pane', message.requestId)
          return
        }
        if (message.type === 'chat_queue' && message.action === 'steer_all' && !agentHosts.takesSteerAll(message.paneId)) {
          sendError(client, 'chat_unavailable', 'This chat started before Steer all; restart it to use it', message.requestId)
          return
        }
        let delivered: boolean
        if (message.type === 'chat_queue') {
          const { type: _type, paneId, requestId, ...change } = message
          delivered = agentHosts.updateQueue(paneId, change, requestId)
        } else {
          delivered = agentHosts.controlTask(message.paneId, message.action, message.agentId, message.toolUseId, message.requestId)
        }
        if (!delivered) sendError(client, 'chat_unavailable', 'No agent host is connected for this pane', message.requestId)
        return
      }
      case 'save_workspace': {
        const canonicalWorkspace = {
          ...message.workspace,
          updatedAt: Date.now(),
        }
        const targetError = workspaceTargetError(canonicalWorkspace, snapshot)
        if (targetError) {
          sendError(client, 'invalid_workspace', targetError, message.requestId)
          return
        }
        void workspaces
          .save(canonicalWorkspace)
          .then(() =>
            send(client, {
              type: 'workspace',
              sessionId: canonicalWorkspace.sessionId,
              workspace: canonicalWorkspace,
              requestId: message.requestId,
              reason: 'save',
            }),
          )
          .catch((error: unknown) =>
            sendError(
              client,
              'workspace_save_failed',
              error instanceof Error ? error.message : 'Workspace save failed',
              message.requestId,
            ),
          )
      }
    }
  }

  const webSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
    perMessageDeflate: false,
  })
  const companionWebSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
  })

  companionWebSocketServer.on('connection', (socket) => companion?.connect(socket))
  const agentHostWebSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false,
  })
  agentHostWebSocketServer.on('connection', (socket) => agentHosts.connect(socket))

  webSocketServer.on('connection', (socket, request: IncomingMessage) => {
    const connectUrl = requestUrl(request)
    const client: ClientState = {
      id: randomUUID(),
      socket,
      subscribedPaneIds: new Set(),
      statusPaneIds: new Set(),
      tilesOnScreen: new Set(),
      paneStreams: new Map(),
      lastStatus: new Map(),
      inputLimiter: new TokenBucketRateLimiter(),
      paneResetGate: new PaneResetGate(),
      inputQueue: Promise.resolve(),
      violations: 0,
      releaseInteractions: null,
      answeredRequestIds: new IdempotencyKeyMemory(),
      releaseUsage: undefined,
      backlog: new WsBacklog(),
      chatHistoryBytes: connectUrl ? chatHistoryBudget(connectUrl) : undefined,
      fullChatPanes: new Set(),
      local: isLocalClient(request),
    }
    clients.add(client)
    send(client, { type: 'capabilities', capabilities: { revealInFinder: process.platform === 'darwin' } })
    send(client, { type: 'snapshot', snapshot })
    send(client, { type: 'session_ides', ides: sessionIdes.list() })
    send(client, webPanesMessage())
    void queueBriefPublication(async () => {
      send(client, { type: 'session_brief_snapshot', briefs: await clientSessionBriefs() })
      send(client, { type: 'turn_brief_snapshot', briefs: turnBriefs.values() })
      send(client, { type: 'turn_record_snapshot', records: turnBriefs.recordsFor(snapshot.panes.map((pane) => pane.targetId)) })
      send(client, { type: 'commander_relay_snapshot', relays: commanderRelays.values() })
      send(client, { type: 'commander_state', state: commander.state() })
    })
    send(client, { type: 'diff_filters', filters: diffFilters.get() })
    if (releaseUpdates) send(client, { type: 'release_status', status: releaseUpdates.status() })
    send(client, { type: 'pane_mark_snapshot', marks: paneMarks.values() })
    send(client, { type: 'pane_seen', seen: paneSeen.snapshot(), snapshot: true })
    send(client, { type: 'pane_activity', activity: paneActivity.snapshot(), snapshot: true })
    send(client, { type: 'agent_resume_snapshot', resumes: agentResume.snapshot() })
    send(client, { type: 'session_creations', creations: sessionCreations.list() })
    send(client, { type: 'chat_snapshot', chats: agentHosts.states() })
    for (const { paneId, runs } of externalAgents.snapshots()) send(client, { type: 'chat_external_runs', paneId, runs })
    for (const { paneId, events } of chatTileEvents.snapshots()) send(client, { type: 'chat_tile_events', paneId, events })
    send(client, chatHandoffsMessage())
    send(client, { type: 'chat_stash', entries: chatStash.list() })
    const replayStatuses = agentStatuses.values()
    if (send(client, { type: 'agent_status_snapshot', statuses: replayStatuses })) {
      for (const status of replayStatuses) {
        client.lastStatus.set(status.paneId, statusFingerprint(status))
      }
    }

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        violation(client, 'invalid_message', 'Binary messages are not supported')
        return
      }
      const buffer = rawDataBuffer(data)
      if (buffer.byteLength > MAX_CLIENT_MESSAGE_BYTES) {
        client.socket.close(1009, 'Message too large')
        return
      }

      let value: unknown
      try {
        value = JSON.parse(buffer.toString('utf8')) as unknown
      } catch {
        violation(client, 'invalid_json', 'Message is not valid JSON')
        return
      }

      const parsed = parseClientMessage(value)
      if (!parsed.ok) {
        violation(client, 'invalid_message', parsed.error, parsed.requestId)
        return
      }
      handleClientMessage(client, parsed.message)
    })
    const removeClient = (): void => {
      if (!clients.delete(client)) return
      paneViews.record([...client.subscribedPaneIds].filter(paneExists))
      refreshTileViews()
      client.releaseInteractions?.()
      client.releaseInteractions = null
      client.releaseUsage?.()
      client.releaseUsage = undefined
      syncRequiredSessions()
      void tmux
        .releasePaneResize(client.id)
        .then((changed) => changed ? refreshSnapshot() : undefined)
        .catch(reportTmuxError)
    }
    socket.on('close', removeClient)
    socket.on('error', removeClient)
  })

  const requestListener = (request: IncomingMessage, response: ServerResponse): void => {
    pairingAuth.trackResponse(request, response)
    void (async () => {
      if (!networkAccess.validRequest(request)) {
        writeJson(response, 403, { error: 'Invalid host or origin' })
        return
      }

      const url = requestUrl(request)
      if (!url) {
        writeJson(response, 400, { error: 'Invalid request URL' })
        return
      }

      if (await hostsProxy.handle(request, response, url)) return

      const ideId = idePathId(url.pathname)
      if (ideId) {
        if (requestSuppliesBearer(request, url) && !(await requestIsAuthorized(request, url))) {
          writeJson(response, 401, { error: 'Unauthorized' })
          return
        }
        if (!sessionIdes.authorized(ideId, request.headers.cookie)) {
          writeJson(response, 401, { error: 'Open the IDE from the session menu to authorize this browser' })
          return
        }
        sessionIdeApi.proxy(request, response, url, ideId)
        return
      }

      if (await pairingApi.handle(request, response, url)) return

      if (url.pathname === '/api/auth/bootstrap') {
        if (request.method !== 'GET') {
          response.writeHead(405, { Allow: 'GET' })
          response.end()
          return
        }
        writeJson(response, 200, auth?.bootstrap() ?? disabledAuthBootstrap())
        return
      }

      if (url.pathname.startsWith('/api/auth/')) {
        if (!auth) {
          writeJson(response, 404, { error: 'Email authentication is not configured' })
          return
        }
        await auth.handle(request, response)
        return
      }

      if (await agentStatusHooks.handle(request, response, url)) return
      if (await sessionBriefApi.handle(request, response, url)) return
      if (await boardsApi.handle(request, response, url)) return
      if (await simLeaseApi.handle(request, response, url)) return
      if (await deviceLockApi?.handle(request, response, url)) return
      if (paneTargetApi.handle(request, response, url)) return
      if (await webPanesApi.handle(request, response, url)) return
      if (await commanderApi.handle(request, response, url)) return
      if (await agentChatsApi.handle(request, response, url)) return
      if (await schedulesApi.handleAgent(request, response, url)) return
      if (await agentSessionArchiveApi.handle(request, response, url)) return
      if (await redlineApi.handle(request, response, url)) return
      if (await handleAskBriefPage(request, response, url, askBriefer!)) return
      if (await handlePaneScreenshotImage(request, response, url, paneScreenshots)) return
      if (await handleChatImage(request, response, url, chatImages)) return

      if (url.pathname === '/api/health' || url.pathname === '/api/snapshot') {
        if (request.method !== 'GET') {
          response.writeHead(405, { Allow: 'GET' })
          response.end()
          return
        }
        if (!(await requestIsAuthorized(request, url))) {
          response.setHeader('WWW-Authenticate', 'Bearer realm="commando"')
          writeJson(response, 401, { error: 'Unauthorized' })
          return
        }

        if (url.pathname === '/api/health') {
          writeJson(response, 200, {
            ok: true,
            uptimeSeconds: Math.floor(process.uptime()),
            snapshotRevision: snapshot.revision,
            capturedAt: snapshot.capturedAt,
            sessions: snapshot.sessions.length,
            clients: clients.size,
          })
          return
        }
        writeJson(response, 200, snapshot)
        return
      }

      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/sims/')) {
        if (!(await requestIsAuthorized(request, url))) {
          response.setHeader('WWW-Authenticate', 'Bearer realm="commando"')
          writeJson(response, 401, { error: 'Unauthorized',
            ...((url.pathname === '/api/hosts' || url.pathname.startsWith('/api/hosts/') || url.pathname === '/api/report-back' || url.pathname.startsWith('/api/report-back/')) ? { code: 'unauthorized' } : {}),
          })
          return
        }
        if (await hostsApi.handle(request, response, url)) return
        if (await reportBackApi.handle(request, response, url)) return
        if (await schedulesApi.handleOwner(request, response, url)) return
        if (await diffFilters.handle(request, response, url)) return
        if (await releaseUpdates?.handle(request, response, url)) return
        if (url.pathname === '/api/sims/live-status' && request.method === 'GET') { writeJson(response, 200, simLive.status()); return }
        if (await simWallApi.handle(request, response, url)) return
        if (await deviceWallApi.handle(request, response, url)) return
        if (await deviceFarm.handle(request, response, url)) return
        if (await controlApi.handle(request, response, url)) return
        if (/^\/api\/(?:cloud-tasks|cloud-providers|cloud-operations|cloud)(?:\/|$)/.test(url.pathname)) {
          if (!cloudTasks) {
            writeJson(response, 503, { code: 'cloud_storage_unavailable', error: 'Cloud task storage is unavailable. Saved history has not been reset.' })
            return
          }
          if (await handleCloudTasksApi(request, response, url, cloudTasks, cloudDiscovery)) return
        }
        if (await cursorCloudEnvironmentsApi.handle(request, response, url)) return
        if (await cursorCloudAgentsApi.handle(request, response, url)) return
        if (await handleNoteVaultsApi(request, response, url, notes)) return
        if (await handleNotesApi(request, response, url, notes)) return
        if (await handleLinearApi(request, response, url, linear)) return
        if (await handlePrsApi(request, response, url, prs, {
          autofix: prAutofix,
          panePath: (paneId) => paneForId(paneId)?.path,
          paneTargetId: (paneId) => paneForId(paneId)?.targetId,
        })) return
        if (await handlePaneScreenshotApi(request, response, url, paneScreenshots)) return
        if (await handleChatImageUpload(request, response, url, chatImages)) return
        if (await handleChatVideoUpload(request, response, url, chatImages)) return
        if (await handleChatStashApi(request, response, url, chatStash, () => broadcast({ type: 'chat_stash', entries: chatStash.list() }))) return
        if (await handleChatPlans(request, response, url, chatPlans)) return
        if (await chatHandoffApi.handle(request, response, url)) return
        if (await handleRepoPrepareCommands(request, response, url, repoPrepareCommands)) return
        if (await handleAgentProfilesApi(request, response, url, {
          preferences: agentProfilePreferences, prober: agentLoginProber, creator: tmuxCreator,
          sessionNames: () => snapshot.sessions.map((session) => session.name),
          refreshSnapshot: async () => { await refreshSnapshotFresh() },
        })) return
        if (await handleSessionNamingApi(request, response, url, sessionNamer)) return
        if (await handleAskBriefsApi(request, response, url, askBriefer!)) return
        if (await handleUsageApi(request, response, url, providerUsage)) return
        if (await sessionManagement.handle(request, response, url)) return
        if (await sessionIdeApi.handle(request, response, url)) return
        if (await paneManagement.handle(request, response, url)) return
        if (await agentRequestApi.handle(request, response, url)) return
        if (await pushApi.handle(request, response, url)) return
        if (await portManagement.handle(request, response, url)) return
        if (await trackedProcessesApi.handle(request, response, url)) return
        if (await gitDiffApi.handle(request, response, url)) return
        if (await chatConversationsApi.handle(request, response, url)) return
        if (await chatMessagesApi.handle(request, response, url)) return
        if (await handleTmuxCreateApi(
          request,
          response,
          url,
          tmuxCreator,
          async (targetId) => {
            const windowId = targetId.startsWith('@') ? targetId : paneForId(targetId)?.windowId
            if (windowId) await tmux.releaseWindowPaneResizes(windowId)
          },
          async () => {
            await refreshSnapshot()
          },
          () => agentProfilePreferences.claudeProfiles({ includeHidden: false }),
          () => modelCatalog.list(),
          sessionCreations,
        )) return
        writeJson(response, 404, { error: 'Not found' })
        return
      }

      if (url.pathname === '/ws') {
        writeJson(response, 404, { error: 'Not found' })
        return
      }

      if (process.env.NODE_ENV === 'production') {
        await serveProductionAsset(request, response, url)
        return
      }
      writeJson(response, 404, { error: 'Not found' })
    })().catch((error: unknown) => {
      console.error('[commando] HTTP request failed', error)
      if (!response.headersSent) writeJson(response, 500, { error: 'Internal error' })
      else response.destroy()
    })
  }

  const httpServers = networkAccess.listeners.map((listener) => {
    const server = createServer(requestListener)
    // A 500 MB chat video takes longer than Node's default 5 minutes on a slow tailnet link.
    server.requestTimeout = 30 * 60 * 1000
    server.on('upgrade', (request, socket, head) => {
      void (async () => {
        if (!networkAccess.validRequest(request)) {
          rejectUpgrade(socket, 403, 'Forbidden')
          return
        }
        const url = requestUrl(request)
        if (url?.pathname.startsWith('/h/')) {
          await hostsProxy.upgrade(request, socket, head, url)
          return
        }
        const ideId = url ? idePathId(url.pathname) : null
        if (url && ideId) {
          if (requestSuppliesBearer(request, url) && !(await requestIsAuthorized(request, url))) {
            rejectUpgrade(socket, 401, 'Unauthorized')
            return
          }
          if (!sessionIdes.authorized(ideId, request.headers.cookie)) {
            rejectUpgrade(socket, 401, 'Unauthorized')
            return
          }
          sessionIdeApi.upgrade(request, socket, head, url, ideId)
          return
        }
        if (url && await controlHub.upgrade(request, socket, head, url)) return
        const liveUdid = url ? simLiveUdid(url.pathname) : null
        const logsUdid = url ? simLogsUdid(url.pathname) : null
        const webTileId = url ? webTilePathId(url.pathname) : null
        if (!url || (url.pathname !== '/ws' && url.pathname !== '/companion/ws' && url.pathname !== AGENT_HOST_WS_PATH && !webTileId && !liveUdid && !logsUdid)) {
          rejectUpgrade(socket, 404, 'Not Found')
          return
        }
        if (webTileId) {
          if (!(await requestIsAuthorized(request, url))) {
            rejectUpgrade(socket, 401, 'Unauthorized')
            return
          }
          webTileRelay.handleUpgrade(request, socket, head, webTileId)
          return
        }
        if (url.pathname === AGENT_HOST_WS_PATH) {
          // Agent hosts run locally in tmux panes and authenticate with the hook token.
          if (!isLoopbackAddress(request.socket.remoteAddress)) {
            rejectUpgrade(socket, 403, 'Forbidden')
            return
          }
          if (!requestHasValidToken(request, url, companionTokenDigest)) {
            rejectUpgrade(socket, 401, 'Unauthorized')
            return
          }
          agentHostWebSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
            agentHostWebSocketServer.emit('connection', webSocket, request)
          })
          return
        }
        if (url.pathname === '/companion/ws') {
          if (!isLoopbackAddress(request.socket.remoteAddress)) {
            rejectUpgrade(socket, 403, 'Forbidden')
            return
          }
          if (!requestHasValidToken(request, url, companionTokenDigest)) {
            rejectUpgrade(socket, 401, 'Unauthorized')
            return
          }
          companionWebSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
            companionWebSocketServer.emit('connection', webSocket, request)
          })
          return
        }
        if (!(await requestIsAuthorized(request, url))) {
          rejectUpgrade(socket, 401, 'Unauthorized')
          return
        }
        if (liveUdid) {
          simLive.handleUpgrade(request, socket, head, liveUdid)
          return
        }
        if (logsUdid) {
          simLogs.handleUpgrade(request, socket, head, logsUdid, url.searchParams)
          return
        }
        webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
          webSocketServer.emit('connection', webSocket, request)
        })
      })().catch((error: unknown) => {
        console.error('[commando] WebSocket upgrade failed', error)
        rejectUpgrade(socket, 500, 'Internal Server Error')
      })
    })
    return { listener, server }
  })

  await refreshSnapshot().catch(reportTmuxError)

  await Promise.all(httpServers.map(({ listener, server }) => new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => rejectListen(error)
    server.once('error', onError)
    server.listen(port, listener, () => {
      server.off('error', onError)
      resolveListen()
    })
  })))
  listening = true
  startAskBriefsWhenReady()

  let reportBackUrl: string | null = null
  if (reportBackMcp) {
    try {
      const bound = await reportBackMcp.start()
      reportBackUrl = bound.url
    } catch (error) {
      console.warn(`[commando] report-back MCP failed to bind 127.0.0.1:${reportBackPort}`, error)
    }
  }

  hostsHealth.start()
  externalAgents.start()
  prAutofix.start()
  scheduleService.start()
  const snapshotTimer = setInterval(() => {
    canvasSnapshots.prune()
    void refreshSnapshot().catch(reportTmuxError)
  }, SNAPSHOT_INTERVAL_MS)
  resurrectSaver.start()
  // Scanning reads every process's environment, so it runs slowly and only while someone is watching.
  const trackedProcessTimer = setInterval(() => {
    if (clients.size) void processTracker.list(TRACKED_PROCESS_SCAN_MS).catch((error: unknown) => console.warn('[commando] Process tracking scan failed', error))
  }, TRACKED_PROCESS_SCAN_MS)
  // Tabs can sit untouched for longer than an artifact's TTL, so refresh outside web-pane changes too.
  retainTabArtifacts()
  const artifactRetainTimer = setInterval(() => {
    try { retainTabArtifacts() }
    catch (error) { console.warn('[commando] Could not refresh tab artifact registrations', error) }
  }, ARTIFACT_RETAIN_INTERVAL_MS)
  const simPoolReaperTimer = simPoolReaper && setInterval(() => {
    void simPoolReaper.sweep().catch((error: unknown) => console.warn('[sim-pool] unleased simulator check failed', error))
  }, POOL_REAP_INTERVAL_MS)

  const encodedToken = encodeURIComponent(token)
  console.log(`[commando] development: http://127.0.0.1:${DEVELOPMENT_WEB_PORT}/${auth ? '' : `#token=${encodedToken}`}`)
  for (const { listener } of httpServers) {
    const host = listener.includes(':') ? `[${listener}]` : listener
    console.log(`[commando] browser:     http://${host}:${port}/${auth ? '' : `#token=${encodedToken}`}`)
  }
  if (auth) {
    console.log(`[commando] owner auth:  ${ownerEmail}`)
    console.log(`[commando] token URL:   http://127.0.0.1:${port}/#token=${encodedToken}`)
  }
  if (reportBackUrl) {
    console.log(`[commando] report-back: ${reportBackUrl}`)
  }

  let shuttingDown = false
  const shutdown = (): void => {
    if (shuttingDown) return
    shuttingDown = true
    paneActivity.flush()
    paneSeen.flush()
    paneViews.flush()
    tileViews.flush()
    try { boards.flush() } catch (error) { boardOptions.onError(error) }
    stopRunningGit()
    hostsHealth.stop()
    hostsProxy.close()
    releaseUpdates?.stop()
    clearInterval(snapshotTimer)
    clearInterval(trackedProcessTimer)
    clearInterval(artifactRetainTimer)
    if (simPoolReaperTimer) clearInterval(simPoolReaperTimer)
    externalAgents.close()
    prAutofix.stop()
    resurrectSaver.stop()
    void cloudTasks?.stop().catch(() => {
      console.error('[commando] Cloud dispatcher stopped with uncertain delivery; saved tasks require reconciliation')
    })
    // Keep SQLite available to late CLI receipts while shutdown drains children.
    process.once('beforeExit', () => {
      cloudTaskStore?.close()
      chatMessageIndex.close()
    })
    if (structuralRefreshTimer) clearTimeout(structuralRefreshTimer)
    for (const client of clients) client.socket.terminate()
    // Agent hosts keep their turns running and reconnect to the next daemon.
    for (const socket of agentHostWebSocketServer.clients) socket.terminate()
    companion?.close()
    controlHub.close()
    boardChanges.stop()
    claudePlanUsage.stop()
    boardThumbWorker.stop()
    turnBriefs.stop()
    askBriefsStopped = true
    void askBriefer?.stop().catch((error: unknown) => console.error('[commando] failed to stop ask briefs', error))
    commanderRelays.stop()
    commanderStalls.stop()
    deviceLockApi?.stop()
    deviceFarm.stop()
    clearInterval(deviceAlertTimer)
    clearTimeout(devicePublish)
    conversationTitles.stop()
    scheduleService.stop()
    pushNotifier?.close()
    simLive.close()
    simLogs.close()
    canvasWatch.close()
    deckBackups.close()
    webTileRelay.close()
    chromiumEngine.dispose()
    void codeNav.dispose().catch((error: unknown) => console.error('[commando] Code navigation cleanup failed', error))
    void sessionIdes.close().catch((error: unknown) => console.error('[commando] IDE cleanup failed', error))
    sessionIdeApi.close()
    void tmux.releaseAllPaneResizes().finally(() => {
      tmux.close()
      webSocketServer.close()
      companionWebSocketServer.close()
      agentHostWebSocketServer.close()
      void Promise.all([
        ...httpServers.map(({ server }) => new Promise<void>((resolveClose) => {
          server.close(() => resolveClose())
        })),
        reportBackMcp ? reportBackMcp.close() : Promise.resolve(),
      ]).finally(() => auth?.close())
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

void main().catch((error: unknown) => {
  console.error('[commando] startup failed', error)
  process.exitCode = 1
})
