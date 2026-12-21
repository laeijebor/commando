import type { AskBriefState } from './ask-briefs.js'
import type { SessionCreation } from './tmux-create.js'
import type { CommanderRelay, CommanderState, TurnBrief } from './commander.js'
import type { TurnRecord } from './turn-recap.js'
import type { DiffFilters } from './diff-filters.js'
import type { Schedule } from './schedules.js'
import type { AgentChatRequest } from './agent-chats.js'
import type { ExternalAgentRun, ChatAsideAction, ChatAsideRecord, ChatAsideResult, ChatAnswer, ChatCommand, ChatFileSearchResult, ChatHandoffInfo, ChatImageRef, ChatItem, ChatQueueAction, ChatSendOptions, ChatSessionInfo, ChatSettingsChange, ChatState, ChatSubagentTranscript, ChatSwitchAction, ChatTaskAction } from './agent-chat.js'
import type { ChatStashEntry } from './chat-stash.js'
import type { ChatMcpRequest, ChatMcpResult } from './chat-mcp.js'
import type { ChatCardEvent } from './chat-tile-events.js'
import type { ReportBackTaskSnapshot } from './report-back.js'

export type AgentProvider = 'claude' | 'codex' | 'opencode' | 'cursor' | 'muse' | 'deepseek' | 'gpt' | 'unknown'

export type AgentStatusKind =
  | 'working'
  | 'needs_input'
  | 'done'
  | 'failed'
  | 'stale'
  | 'unknown'

export type AgentActivityKind =
  | 'inspect'
  | 'edit'
  | 'command'
  | 'check'
  | 'delegate'
  | 'task'
  | 'other'

export type AgentActivity = {
  label: string
  kind: AgentActivityKind
  state: 'running' | 'completed' | 'failed'
  updatedAt: number
}

export type AgentProgress = {
  completed: number
  total: number
  active?: string
}

export type AgentTaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

export type AgentTaskPriority = 'high' | 'medium' | 'low'

export type AgentTask = {
  id: string
  content: string
  status: AgentTaskStatus
  priority: AgentTaskPriority
  createdAt?: number
  updatedAt?: number
}

export type AgentChanges = {
  fileCount: number
  additions: number
  deletions: number
}

export type AgentCheck = {
  label: string
  status: 'running' | 'passed' | 'failed'
  updatedAt: number
}

export type AgentRecap = {
  outcome: 'done' | 'follow_up' | 'blocked' | 'failed' | 'cancelled'
  summary: string
  completedAt: number
  /** The agent itself said all requested work is finished (a 🟢 ending or `--state complete`). */
  declared?: true
}

export type AgentQuestionOption = {
  label: string
  description?: string
}

export type AgentQuestion = {
  header: string
  question: string
  options: AgentQuestionOption[]
  multiple: boolean
  custom: boolean
}

export type AgentInteractionRequest = {
  id: string
  kind: 'permission' | 'question'
  prompt: string
  toolName?: string
  questions?: AgentQuestion[]
  createdAt: number
}

export type AgentInteractionAnswer = {
  action: 'allow_once' | 'allow_always' | 'deny' | 'answer' | 'reject'
  answers?: string[][]
}

export type AgentDetails = {
  intent?: string
  currentActivity?: AgentActivity
  recentActivities: AgentActivity[]
  progress?: AgentProgress
  tasks?: AgentTask[]
  changes?: AgentChanges
  checks: AgentCheck[]
  attention?: string
  recap?: AgentRecap
  requests?: AgentInteractionRequest[]
}

export type AgentStatus = {
  paneId: string
  provider: AgentProvider
  agentSessionId?: string
  agentSessionName?: string
  status: AgentStatusKind
  summary: string
  source: 'hook' | 'heuristic' | 'process'
  confidence: 'high' | 'medium' | 'low'
  reason: string
  updatedAt: number
  /** When the pane entered its current `done` run, so clients can tell a new turn ending from a repeat. */
  settledAt?: number
  details?: AgentDetails
}

/** `ended`: the pane's agent exited while tmux kept running; its conversation waits for Resume. */
export type AgentResumeState = 'queued' | 'resuming' | 'resumed' | 'failed' | 'ended'

/** Commando bringing a pane's agent conversation back: after tmux restored the pane, or on Resume. */
export type AgentResume = {
  targetId: string
  paneId: string
  provider: Exclude<AgentProvider, 'unknown'>
  command: string
  /** The conversation being resumed. */
  sessionId?: string
  state: AgentResumeState
  error?: string
  /** Why a queued resume is still waiting, such as input on the pane's prompt line. */
  note?: string
  updatedAt: number
}

export type SessionBriefUpdateKind = 'changed' | 'decision' | 'check' | 'blocker' | 'note' | 'screenshots'

export type PaneScreenshotFile = {
  name: string
  size: number
  modifiedAt: number
}

export type PaneScreenshotFolder = {
  id: string
  dir: string
  topic: string
  imageCount: number
  otherCount: number
  bytes: number
  updatedAt: number
  missing?: boolean
  truncated?: true
  preview: PaneScreenshotFile[]
}

export type SessionBriefUpdate = {
  id: string
  paneId: string
  kind: SessionBriefUpdateKind
  text: string
  detail?: string
  screenshotFolderId?: string
  author?: 'user'
  source: 'hook' | 'agent'
  createdAt: number
}

export type SessionReference = {
  kind: 'feature_flag' | 'url' | 'issue' | 'deployment' | 'build' | 'release' | 'session'
  value: string
  label?: string
  url?: string
}

/** A device lock this pane holds, has been offered, or is queued for (derived, never persisted). */
export type DeviceLockClaim = {
  resourceId: string
  name: string
  state: 'held' | 'offered' | 'queued'
  /** Place in line when queued (1-based). */
  position?: number
  as?: string
  task: string
}

export type SimulatorClaim = {
  originalName?: string
  udid: string
  label: string
  task: string
  sessionName: string
  branch?: string
  ports: Array<{ name: string; port: number }>
  idle: boolean
}

/**
 * A question the agent is waiting on the user to answer. It stays open until the user answers
 * it or the agent resolves it; the agent raises it again with the same key to update it.
 */
export type SessionAsk = {
  brief?: AskBriefState
  needsContext?: boolean
  key: string
  question: string
  /** What the question refers to, so it reads on its own away from the conversation. */
  context?: string
  /** The longer reasoning, shown on request. */
  why?: string
  options: string[]
  /** Index into `options` of the one the agent recommends. */
  recommend?: number
  link?: string
  askedAt: number
  /** Several options may be picked; the answer lists them in option order, joined with `, `. */
  multiple?: boolean
  /**
   * Set on a `ui:`-keyed ask the daemon derives from an unanswered commando-ui block in the
   * agent's latest reply; never stored, it closes once answered or the agent replies again.
   */
  block?: { itemId: string; component: 'choice' | 'approve' }
}

/**
 * An ask the user dismissed without answering. It stays on the brief so the agent can be told on
 * its next turn (`reportedAt` once it was), and so raising the same key with the same question
 * doesn't pin it again.
 */
export type DismissedAsk = {
  key: string
  question: string
  dismissedAt: number
  /** When the agent was told; absent until then. */
  reportedAt?: number
}

/** The agent conversation a worklog belongs to. */
export type AgentSessionRef = { provider: AgentProvider; id: string }

/** An agent conversation that ran earlier in the pane, kept read-only below its worklog. */
export type EarlierAgentSession = {
  agentSession: AgentSessionRef
  title?: string
  titleSource?: 'agent' | 'generated'
  headline: string
  headlineSource?: 'hook' | 'agent'
  recapMarkdown?: string
  recapSource?: 'hook' | 'agent'
  tasks?: AgentTask[]
  screenshots?: PaneScreenshotFolder[]
  references?: SessionReference[]
  asks?: SessionAsk[]
  updates: SessionBriefUpdate[]
  next?: string
  endedAt: number
}

export type SessionBrief = {
  paneId: string
  title?: string
  titleSource?: 'agent' | 'generated'
  /** Stable ownership; absent only in legacy briefs. Session names are display metadata. */
  targetId?: string
  sessionId: string
  sessionName: string
  state: AgentStatusKind
  headline: string
  headlineSource: 'hook' | 'agent'
  recapMarkdown?: string
  /** Absent in legacy handoffs, whose authorship must be preserved. */
  recapSource?: 'hook' | 'agent'
  tasks?: AgentTask[]
  screenshots?: PaneScreenshotFolder[]
  references?: SessionReference[]
  /** Open questions for the user, oldest first. */
  asks?: SessionAsk[]
  /** Asks of this conversation the user dismissed without answering, oldest first. */
  dismissedAsks?: DismissedAsk[]
  /** Derived from the current lease; never persisted as a reference. */
  simulator?: SimulatorClaim
  /** Derived from the device lock queue; never persisted. */
  devices?: DeviceLockClaim[]
  updates: SessionBriefUpdate[]
  next?: string
  /** The conversation the worklog currently shows; absent until a hook names one. */
  agentSession?: AgentSessionRef
  /** Conversations that ran before it in this pane, newest first. */
  earlierSessions?: EarlierAgentSession[]
  /** The agent process exited while tmux lived; the next agent's work starts a new conversation. */
  agentSessionEnded?: true
  /** When the pane closed and this brief was detached; absent while attached. */
  detachedAt?: number
  updatedAt: number
}

export type PaneMarkTone = 'amber' | 'green' | 'red' | 'purple' | 'muted'

export type PaneMark = {
  targetId: string
  label: string
  tone: PaneMarkTone
  markedAt: number
  activityCount: number
  lastActivityAt?: number
}

export type PaneTerminalState = {
  width: number
  height: number
  cursorX: number
  cursorY: number
  alternateSavedX: number
  alternateSavedY: number
  alternateOn: boolean
  cursorVisible: boolean
  cursorShape: 'default' | 'block' | 'underline' | 'bar'
  cursorBlinking: boolean
  scrollRegionUpper: number
  scrollRegionLower: number
  wrapFlag: boolean
  originFlag: boolean
  insertFlag: boolean
  keypadFlag: boolean
  keypadCursorFlag: boolean
  mouseAnyFlag: boolean
  mouseSgrFlag: boolean
  paneTabs: number[]
}

/** Repository that contains a pane's current directory, resolved by the daemon. */
export type PaneRepo = {
  /** Root of the main checkout; every worktree of a repo shares this root. */
  root: string
  /** Folder name of the main checkout. */
  name: string
  branch: string
  isWorktree: boolean
  /** Exact checkout directory for a linked worktree (root remains the main checkout). */
  worktreeRoot?: string
  defaultBranch?: string
}

export type SimWallLease = {
  sessionName: string
  task: string
  label: string
  repo?: PaneRepo
  paneId: string
  idle: boolean
}

export type SimWallEndedLease = Pick<SimWallLease, 'sessionName' | 'task' | 'label' | 'repo'> & {
  endedAt: number
  reason: 'pane-closed' | 'released'
}

export type SimOpenResult = {
  ok: true
  raised?: boolean
  reason?: string
}

export type SimWallDevice = {
  udid: string
  name: string
  runtime: string
  deviceModel: string
  slim: 'slim' | 'unslimmed' | 'unknown'
  lease: SimWallLease | null
  endedLease?: SimWallEndedLease | null
  pool?: boolean
  poolProjects?: string[]
}

export type SimPoolSummary = { size: number; free: number }

export type SimWallListing = {
  sims: SimWallDevice[]
  listedAt: number
  stale: boolean
  pool?: SimPoolSummary
}

export type TmuxPane = PaneTerminalState & {
  id: string
  targetId: string
  processId?: number
  index: number
  windowId: string
  sessionId: string
  title: string
  command: string
  path: string
  active: boolean
  dead: boolean
  /** Nothing has been launched yet: the pane idles and shows a launcher instead of a terminal. */
  empty?: boolean
  openedBy?: string
  chatTitle?: string
  /** Repository behind `path`, when the daemon could resolve one. */
  repo?: PaneRepo
}

export type TmuxWindow = {
  id: string
  index: number
  sessionId: string
  name: string
  active: boolean
  layout: string
  paneIds: string[]
}

export type TmuxSession = {
  id: string
  name: string
  attached: boolean
  activeWindowId: string | null
  windowIds: string[]
}

/** A hidden shell kept beside a pane; its side panel's Terminal tab shows it. */
export type PaneShell = {
  anchorPaneId: string
  pane: TmuxPane
}

export type OpenPort = {
  port: number
  processName: string
  sessionId: string
  paneId: string
}

export type CommandoSnapshot = {
  revision: number
  capturedAt: number
  sessions: TmuxSession[]
  windows: TmuxWindow[]
  panes: TmuxPane[]
  ports: OpenPort[]
  /** Terminal-tab shells. Their sessions, windows and panes are left out of the lists above. */
  shells?: PaneShell[]
}

/** One workbench per canonical checkout, backed by the daemon's shared editor. */
export type SessionIde = {
  id: string
  sessionIds: string[]
  workspacePath: string
  state: 'starting' | 'ready' | 'failed'
  error?: string
  generation: number
  url: string
}

export type UsageProvider = 'claude' | 'codex'

export type UsageWindow = {
  label: string
  usedPercent: number
  remainingPercent: number
  resetsAt?: number
}

export type ProviderUsage = {
  provider: UsageProvider
  state: 'available' | 'unavailable' | 'error'
  plan?: string
  windows: UsageWindow[]
  updatedAt: number
  message?: string
}

export type CompanionSession = {
  id: string
  tmuxSessionId: string
  tmuxSessionName: string
  agentSessionId?: string
  agentSessionName: string
  provider: AgentProvider
  status: AgentStatusKind
  summary: string
  lastOutput?: string
  intent?: string
  activity?: AgentActivity
  requests: AgentInteractionRequest[]
  windowName?: string
  paneId?: string
  paneIndex?: number
  updatedAt: number
}

export type CompanionSnapshot = {
  revision: number
  capturedAt: number
  sessions: CompanionSession[]
  usage: ProviderUsage[]
}

export type CompanionServerMessage =
  | { type: 'companion_snapshot'; snapshot: CompanionSnapshot }
  | { type: 'companion_error'; code: string; message: string; requestId?: string }

export type CompanionClientMessage =
  | {
      type: 'answer_agent_request'
      paneId: string
      requestId: string
      answer: AgentInteractionAnswer
      requestIdempotencyKey: string
    }
  | { type: 'focus_output'; paneId?: string }
  | { type: 'refresh_usage'; requestId: string }

export type SavedGroup = {
  id: string
  name: string
  sessionId: string
  windowId: string
  paneIds: string[]
}

export type SavedWorkspace = {
  sessionId: string
  groups: SavedGroup[]
  updatedAt: number
}

export type WebPanePlacement = 'right' | 'below' | 'auto'

/**
 * Rendering engine for a web pane. 'webkit' is the shipped pair (sandboxed
 * iframe everywhere, native WKWebView for external origins in the desktop
 * app). 'chromium' renders through the daemon-managed headless Chromium via
 * CDP screencast, giving agents (and the DevTools tile) full CDP on the page.
 */
export type WebPaneEngine = 'webkit' | 'chromium'

export type ClosedWebPaneKind = 'canvas' | 'slides' | 'guide' | 'redline' | 'page'

/** A closed side-panel tab that its pane can reopen. */
export type ClosedWebPane = {
  /** The tab's original web pane id; reopening restores it. */
  id: string
  kind: ClosedWebPaneKind
  title: string
  url: string
  closedAt: number
}

/**
 * A browser tile rendered among the tmux panes of a window. Web panes exist
 * only in the app-side layout tree — tmux never sees them, and they must be
 * stripped from any LayoutSpec before it is sent to the daemon.
 */
export type WebPane = {
  /** Built-in content bypasses browser engines and URL navigation. */
  content?: { kind: 'simulator'; udid: string } | { kind: 'canvas'; artifactId: string; manifest: string; readOnly?: true } | { kind: 'guide'; artifactId: string; file: string; readOnly?: true }
  /** URL snapshots use the same protection as built-in content. */
  readOnly?: true
  snapshotSavedAt?: number
  id: string
  url: string
  /** Daemon page title, available even when a Chromium tile is hidden. */
  title?: string
  sessionId: string
  windowId: string
  anchorPaneId: string
  /** The conversation this tab was opened for; retained when its pane changes. */
  agentSession?: AgentSessionRef
  placement: WebPanePlacement
  /** Older daemon snapshots may omit panel metadata. */
  dock?: 'panel' | 'split'
  order?: number
  unseen?: boolean
  /** Increments when an existing URL tab is opened again. */
  openRevision?: number
  /** Per-anchor selection included in the existing web-panes broadcast. */
  activeTab?: boolean
  /**
   * A newly inserted tile first shares the anchor's current branch footprint.
   * Once tmux has applied the anchor's measured half-size grid, the settled
   * client reconstructs that footprint from the live anchor size.
   */
  layoutState?: 'pending' | 'settled'
  /** Pre-split anchor size retained only while layoutState is pending. */
  anchorSize?: { cols: number; rows: number }
  engine: WebPaneEngine
  openedBy: 'agent' | 'user'
  openerLabel?: string
  /** 'pending' = external origin awaiting the owner's confirmation. */
  status: 'open' | 'pending'
  createdAt: number
}

export const MAX_WEB_PANES = 64
export const MAX_WEB_PANE_URL_LENGTH = 2_048
export const MAX_WEB_PANE_TITLE_LENGTH = 1_024
/** Cap on notes per POST /feedback body — client and server must agree on this. */
export const MAX_FEEDBACK_NOTES_PER_POST = 20

/** Structured answer a redline component queued from inside the page. */
export type WebPaneFeedbackResponse = {
  question: string
  answer: string
  note?: string
  data?: unknown
}

/**
 * What a redline page question asks. A sent answer only stands for the live
 * question while this still matches, so an agent re-asks by rewording it.
 */
export type RedlineQuestionShape = {
  question: string
  kind: 'choice' | 'approve' | 'rating' | 'text'
  options?: string[]
  multiple?: boolean
  max?: number
}

/** The latest answer the owner sent for one page question. */
export type WebPaneSentAnswer = {
  queueKey?: string
  selector?: string
  shape: RedlineQuestionShape
  response: WebPaneFeedbackResponse
  sentAt: number
}

/** Durable image metadata shared by pending notes and delivered feedback. */
export type WebPaneImageAttachment = {
  id: string
  name: string
  contentType: string
  size: number
}

/** An image attachment after the daemon has made it available to feedback. */
export type WebPaneFeedbackAttachment = WebPaneImageAttachment & {
  /** Daemon-relative URL used to fetch the attachment bytes. */
  path: string
}

export type WebPanePendingSendIntent = 'build'

export const REDLINE_BUILD_HANDOFF_INSTRUCTION =
  'This review is intended to be complete, and the user does not expect another review round before implementation. Process every note and attachment in this handoff, then begin building. Use the `/delegate:code` skill when available; otherwise follow the preferred implementation approach in the repository\'s AGENTS.md, project memory, or equivalent instructions. Continue review or ask questions only when material clarification or human judgment is still required before coding can effectively begin.'

export type WebPaneFeedbackHandoff = {
  kind: WebPanePendingSendIntent
  instruction: string
}

/** Frame-local CSS pixels and author-provided manifest context. */
export type CanvasNoteContext = {
  threadId?: string
  frameId: string
  point: { x: number; y: number }
  label?: string; labelId?: string; frameTitle?: string
  section?: string; ticket?: string; status?: string
  focus?: number; interactive?: boolean
}

export type CanvasThread = {
  id: string; webPaneId: string; frameId: string; point: { x: number; y: number }
  label?: string; labelId?: string; selector?: string
  canvas?: CanvasNoteContext
  source?: Pick<WebPaneFeedbackNote, 'selector' | 'tag' | 'text' | 'rect' | 'pageUrl'>
  messages: Array<{ author: 'user' | 'agent'; text: string; at: number; deliveryKey?: string }>
  status: 'open' | 'resolved'; createdAt: number
}

export type WebPaneFeedbackNote = {
  /** Server-assigned delivery id; present on drained notes, used for dedupe. */
  id?: number
  /** Internal stable key for retrying a pending-to-feedback transfer. */
  deliveryKey?: string
  /** Stable pending-item identity used to merge changed delivery intents. */
  reviewKey?: string
  /** Pending-item revision; the highest revision is authoritative for a reviewKey. */
  reviewRevision?: number
  selector: string
  tag: string
  text?: string
  rect: { x: number; y: number; width: number; height: number }
  comment: string
  canvas?: CanvasNoteContext
  pageUrl: string
  capturedAt: number
  /** Present when the note came from an in-page component, not an annotation. */
  response?: WebPaneFeedbackResponse
  attachments?: WebPaneFeedbackAttachment[]
  /** Owner-requested action to take after processing this feedback batch. */
  handoff?: WebPaneFeedbackHandoff
}

/** Cap on queued-but-unsent pending notes per tile. */
export const MAX_PENDING_NOTES = 50
export const MAX_PENDING_NOTE_ATTACHMENTS = 4

/**
 * A queued-but-unsent review note, held by the daemon until the owner sends
 * it into the feedback queue (or removes it). Persisted so pills survive
 * session switches, page reloads, and daemon restarts.
 */
export type WebPanePendingNote = {
  /** Server-assigned id, unique per pane. */
  id: number
  /** Internal stable key retained when this item moves into feedback. */
  deliveryKey?: string
  /** Item revision used for optimistic pending-note mutations. */
  revision?: number
  /** Page that produced this note. Missing only on historical journal entries. */
  pageUrl?: string
  selector: string
  tag: string
  text?: string
  rect: { x: number; y: number; width: number; height: number }
  comment: string
  canvas?: CanvasNoteContext
  /** Replace-key for unsent re-answers from the same in-page question. */
  queueKey?: string
  /** Present when the note came from an in-page component, not an annotation. */
  response?: WebPaneFeedbackResponse
  /** The answered question, recorded as a sent answer once this note is sent. */
  questionShape?: RedlineQuestionShape
  /** Daemon-owned attachments. Daemon-produced notes always include this. */
  attachments?: WebPaneImageAttachment[]
}

/** A tile's pending queue plus the metadata a viewer needs to reason about it. */
export type WebPanePendingSnapshot = {
  /** Monotonic daemon revision. Daemon-produced snapshots always include this. */
  revision?: number
  notes: WebPanePendingNote[]
  /**
   * Highest note id this pane has ever issued, live or since removed. A
   * client's mirrored note at or below this watermark is one the daemon has
   * already accounted for (sent, removed, or capped) — only ids above it are
   * genuinely unknown and safe to restore.
   */
  knownUpTo: number
  /** Page answers the cap discarded since the last send, surfaced in the tile. */
  dropped: number
  /** Answers already sent for the page this tile is showing, keyed by page. */
  sent?: { page: string; answers: WebPaneSentAnswer[] }
}

/** Ephemeral review-feedback state for a tile — broadcast, never persisted. */
export type WebPaneFeedbackInfo = {
  queued: number
  lastDrainCount?: number
  lastDrainAt?: number
}

/**
 * An agent's request to change a tile's URL, waiting for the owner to accept
 * or dismiss it. Ephemeral: broadcast, never persisted. At most one per tile —
 * a newer request supersedes the older one.
 */
export type WebPaneNavigateRequest = {
  id: string
  url: string
  /** Label of the requesting agent, e.g. "claude · gizmo". */
  requestedBy?: string
  requestedAt: number
}

export type CanvasSpotlightRequest = {
  id: string; label?: string; labelId?: string; frame?: string; message?: string
  requestedBy?: string; requestedAt: number
}

export type WebPaneNavigateDecision = 'pending' | 'accepted' | 'dismissed' | 'superseded' | 'closed'

export type PaneLayoutCapacity = {
  paneId: string
  cols: number
  rows: number
}

/**
 * A window layout as a tmux-compatible split tree. Leaf cols/rows are exact
 * cell capacities for apply_window_layout, and relative weights for
 * set_window_layout (the daemon rescales them to the current window size).
 */
export type LayoutSpec =
  | { kind: 'pane'; paneId: string; cols: number; rows: number }
  | { kind: 'split'; direction: 'row' | 'column'; children: LayoutSpec[] }

/** A commit on `main` that the running release does not have yet. */
export type ReleaseCommit = { hash: string; subject: string }

/**
 * Release mode only (`scripts/desktop-release.sh`): how the running build
 * compares with local `main`, and the state of an update started from the UI.
 */
export type ReleaseStatus = {
  /** The commit the daemon's web UI (`dist/`) was built from. */
  builtCommit: string
  /** Set when local `main` has commits the build lacks. */
  available: {
    mainCommit: string
    /** All commits since the build; `commits` holds only the newest few. */
    count: number
    commits: ReleaseCommit[]
    /** The update rebuilds the desktop app, so its window closes and reopens. */
    rebuildsApp: boolean
    /** The update changes npm dependencies, so it installs them first. */
    changesDependencies: boolean
  } | null
  /** An update started from the UI; a successful one restarts the daemon. */
  update:
    | { state: 'running'; startedAt: number; stage?: string }
    | { state: 'failed'; finishedAt: number; logTail: string; logPath: string }
    | null
}

export type ServerMessage =
  | { type: 'board:changed'; targetId: string; rev: number }
  | { type: 'snapshot'; snapshot: CommandoSnapshot }
  | { type: 'session_ides'; ides: SessionIde[] }
  | { type: 'capabilities'; capabilities: { revealInFinder: boolean } }
  /** Release mode only: sent on connect and whenever it changes. */
  | { type: 'release_status'; status: ReleaseStatus }
  | {
      type: 'pane_reset'
      paneId: string
      data: string
      encoding: 'base64'
      cols: number
      rows: number
      terminalState: PaneTerminalState
      revision: number
    }
  | {
      type: 'pane_data'
      paneId: string
      data: string
      encoding: 'base64'
      revision: number
    }
  | { type: 'agent_status'; status: AgentStatus }
  | { type: 'agent_status_snapshot'; statuses: AgentStatus[] }
  | { type: 'agent_status_removed'; paneId: string }
  | { type: 'agent_resume'; resume: AgentResume }
  | { type: 'agent_resume_snapshot'; resumes: AgentResume[] }
  | { type: 'agent_resume_removed'; targetId: string }
  /** Sessions being created in the background; replaces the previous list. */
  | { type: 'session_creations'; creations: SessionCreation[] }
  | { type: 'session_brief'; brief: SessionBrief }
  | { type: 'session_brief_snapshot'; briefs: SessionBrief[] }
  | { type: 'pane_mark'; mark: PaneMark }
  | { type: 'pane_mark_snapshot'; marks: PaneMark[] }
  | { type: 'pane_mark_removed'; targetId: string }
  /** When the user last viewed each pane, by daemon clock. A snapshot replaces; an update merges. */
  | { type: 'pane_seen'; seen: Record<string, number>; snapshot?: true }
  /** When each pane's agent last did real work (daemon clock); see server/pane-activity.ts. */
  | { type: 'pane_activity'; activity: Record<string, number>; snapshot?: true }
  | {
      type: 'workspace'
      sessionId: string
      workspace: SavedWorkspace | null
      requestId: string
      reason: 'load' | 'save'
    }
  | {
      type: 'web_panes'
      webPanes: WebPane[]
      /** Per-pane panel selection, including built-in keys. */
      activeTabs?: Record<string, string>
      dismissedPrTabs?: Record<string, Record<string, string>>
      /** Recently closed tabs, keyed by the owning pane's stable target id. */
      closedTabs?: Record<string, ClosedWebPane[]>
      feedback?: Record<string, WebPaneFeedbackInfo>
      navigateRequests?: Record<string, WebPaneNavigateRequest>
      agentChatRequests?: Record<string, AgentChatRequest>
      spotlightRequests?: Record<string, CanvasSpotlightRequest>
      /** Per-tile reload counter: a change asks viewers to reload what they render. */
      reloads?: Record<string, number>
    }
  | {
      type: 'agent_request_answered'
      paneId: string
      interactionId: string
      changed: boolean
      requestId: string
    }
  | { type: 'canvas_pending_changed'; webPaneId: string }
  | { type: 'canvas_threads_changed'; webPaneId: string }
  | { type: 'canvas_changed'; artifactId: string; changed: string[] }
  /** A guide's ticks, notes or delivery state changed. */
  | { type: 'guide_state_changed'; artifactId: string; file: string }
  | { type: 'provider_usage'; usage: ProviderUsage[] }
  | { type: 'chat_snapshot'; chats: ChatState[] }
  /** External runs for one pane, replacing its previous snapshot. */
  | { type: 'chat_external_runs'; paneId: string; runs: ExternalAgentRun[] }
  | { type: 'chat_tile_events'; paneId: string; events: ChatCardEvent[] }
  /** The composer stash, newest first: on connect and after every change. */
  | { type: 'chat_stash'; entries: ChatStashEntry[] }
  /** A chat pane's whole state: sent when its host connects or reconnects. */
  | { type: 'chat_state'; chat: ChatState }
  | { type: 'chat_session'; paneId: string; session: ChatSessionInfo; hostConnected: boolean }
  /** Upserts by item id; `replace` drops the earlier items first (after /clear). */
  | { type: 'chat_items'; paneId: string; items: ChatItem[]; replace?: true }
  | { type: 'chat_removed'; paneId: string }
  /** A chat's `/` menu list changed. */
  | { type: 'chat_commands'; paneId: string; commands: ChatCommand[] }
  /** Conversations running in Claude Code that started as a chat, so their panes offer the way back. */
  | { type: 'chat_handoffs'; sessionIds: string[]; handoffs?: ChatHandoffInfo[] }
  /** Answers one client's `chat_file_search`. */
  | ({ type: 'chat_file_search_result'; paneId: string; requestId: string } & ChatFileSearchResult)
  /** Answers one client's `chat_subagent_transcript`. */
  | ({ type: 'chat_subagent_transcript_result'; paneId: string; requestId: string } & ChatSubagentTranscript)
  /** Commander: one turn brief upserted (keyed by targetId). */
  | { type: 'turn_brief'; brief: TurnBrief }
  /** Commander: every current turn brief, sent on connect. */
  | { type: 'turn_brief_snapshot'; briefs: TurnBrief[] }
  /** Turn recap: one finished turn added to its pane's history, or its outcome revised. */
  | { type: 'turn_record'; record: TurnRecord }
  /** Turn recap: the turn histories of the live panes, sent on connect. */
  | { type: 'turn_record_snapshot'; records: TurnRecord[] }
  /** Commander: one relay created or changed status. */
  | { type: 'commander_relay'; relay: CommanderRelay }
  /** Commander: recent relays (newest first, bounded), sent on connect. */
  | { type: 'commander_relay_snapshot'; relays: CommanderRelay[] }
  /** Commander: which pane is the Commander; sent on connect and on change. */
  | { type: 'commander_state'; state: CommanderState }
  /** Diff view: hide-tests / hide-generated switches and per-repo generated patterns; sent on connect and on change. */
  | { type: 'diff_filters'; filters: DiffFilters }
  /** Schedules or their runs changed; clients refetch `/api/schedules`. `created` names a schedule an agent just made. */
  | { type: 'schedules_changed'; created?: Pick<Schedule, 'id' | 'name' | 'createdBy'> }
  /** Answers one client's `chat_mcp`. */
  | ({ type: 'chat_aside_result'; paneId: string; requestId: string } & ChatAsideResult)
  | { type: 'chat_asides'; paneId: string; asides: ChatAsideRecord[]; error?: string }
  | ({ type: 'chat_mcp_result'; paneId: string; requestId: string } & ChatMcpResult)
  /** Report-back MCP: a remote task's status, updates, pending question, or replies changed. */
  | { type: 'report_back_updated'; task: ReportBackTaskSnapshot }
  | { type: 'error'; code: string; message: string; requestId?: string }

export const MAX_PASTE_BYTES = 256 * 1024
export const MAX_INPUT_BYTES = 8 * 1024
export const TERMINAL_SCROLLBACK_LINES = 5_000
export const MIN_TERMINAL_COLS = 2
export const MAX_TERMINAL_COLS = 2_048
export const MIN_TERMINAL_ROWS = 1
export const MAX_TERMINAL_ROWS = 512

export type SpecialKey =
  | 'Enter'
  | 'Backspace'
  | 'Tab'
  | 'Escape'
  | 'Up'
  | 'Down'
  | 'Left'
  | 'Right'
  | 'Home'
  | 'End'
  | 'Insert'
  | 'Delete'
  | 'PageUp'
  | 'PageDown'
  | 'F1'
  | 'F2'
  | 'F3'
  | 'F4'
  | 'F5'
  | 'F6'
  | 'F7'
  | 'F8'
  | 'F9'
  | 'F10'
  | 'F11'
  | 'F12'
  | 'C-c'
  | 'C-d'
  | 'C-z'
  | 'C-l'

export type ClientMessage =
  | { type: 'subscribe'; paneIds: string[]; statusPaneIds?: string[] }
  /** The user is looking at these panes now. */
  | { type: 'mark_panes_seen'; paneIds: string[] }
  /** The tiles this client is showing now, for the Tiles list's last-viewed times. */
  | { type: 'tiles_on_screen'; tileIds: string[] }
  | { type: 'input'; paneId: string; data: string; requestId: string }
  | {
      type: 'input_bytes'
      paneId: string
      data: string
      encoding: 'base64'
      requestId: string
    }
  | { type: 'paste'; paneId: string; data: string; requestId: string }
  | { type: 'key'; paneId: string; key: SpecialKey; requestId: string }
  | { type: 'request_pane_reset'; paneId: string; requestId: string }
  | { type: 'resize_pane'; paneId: string; cols: number; rows: number; requestId: string }
  | { type: 'release_resize'; paneId: string; requestId: string }
  | {
      type: 'apply_window_layout'
      windowId: string
      spec: LayoutSpec
      requestId: string
    }
  | {
      type: 'set_window_layout'
      windowId: string
      spec: LayoutSpec
      requestId: string
    }
  | { type: 'release_all_resizes'; requestId: string }
  | { type: 'refresh'; requestId: string }
  | { type: 'load_workspace'; sessionId: string; requestId: string }
  | { type: 'save_workspace'; workspace: SavedWorkspace; requestId: string }
  | { type: 'watch_interactions'; enabled: boolean; requestId: string }
  | {
      type: 'answer_agent_request'
      paneId: string
      interactionId: string
      answer: AgentInteractionAnswer
      requestId: string
    }
  | { type: 'watch_usage'; enabled: boolean; requestId: string }
  /** Retries one failed agent resume, or every failed one when `targetId` is omitted. */
  | { type: 'retry_agent_resume'; targetId?: string; requestId: string }
  | { type: 'refresh_usage'; requestId: string }
  /** Images were uploaded to `/api/chat/images` first; the message names them by id. */
  | ({ type: 'chat_send'; paneId: string; text: string; images?: ChatImageRef[]; requestId: string } & ChatSendOptions)
  /** Edits, removes or steers a message the host holds in the chat's queue. */
  | ({ type: 'chat_queue'; paneId: string; requestId: string } & ChatQueueAction)
  | { type: 'chat_external_stop'; paneId: string; runId: string; requestId: string }
  | { type: 'chat_task'; paneId: string; action: ChatTaskAction; agentId: string; toolUseId: string; requestId: string }
  | { type: 'chat_subagent_transcript'; paneId: string; agentId: string; requestId: string }
  | { type: 'chat_aside'; paneId: string; requestId: string; action: ChatAsideAction }
  | { type: 'chat_mcp'; paneId: string; request: ChatMcpRequest; requestId: string }
  /** Files and folders for an `@` mention, searched in the chat's folder by its host. */
  | { type: 'chat_file_search'; paneId: string; query: string; requestId: string }
  /** `dropQueued`: queued messages the client took back into its draft. */
  | { type: 'chat_interrupt'; paneId: string; requestId: string; dropQueued?: string[] }
  | { type: 'chat_restart'; paneId: string; requestId: string }
  | { type: 'chat_answer'; paneId: string; chatRequestId: string; answer: ChatAnswer; requestId: string }
  /** Switches a chat's model, effort or permission mode while it runs. */
  | { type: 'chat_configure'; paneId: string; settings: ChatSettingsChange; requestId: string }
  /**
   * Hands a chat's conversation to Claude Code in its pane (or cancels a switch
   * that waits for the turn). `draft` is the unsent draft the chat gets back.
   */
  | { type: 'chat_switch'; paneId: string; action: ChatSwitchAction; draft?: { text: string; images: ChatImageRef[] }; requestId: string }
  /** Claude Code, running a conversation that started as a chat, exits so the chat comes back. */
  | { type: 'chat_return'; paneId: string; requestId: string }
  /** The composer took what the chat carried across Claude Code: its text and the first `images` images (all when omitted). */
  | { type: 'chat_carry_taken'; paneId: string; carryId: string; images?: number; requestId: string }
  /** The whole history of one chat, for a client whose copy is bounded; answered with its `chat_state`. */
  | { type: 'chat_history'; paneId: string; requestId: string }
  /** Closes an open ask without answering it; the agent hears about it on its next turn. */
  | { type: 'dismiss_ask'; paneId: string; key: string; requestId: string }

/** Saved Board copies and History rounds share read-only presentation. */
export const isReadOnlyWebPane = (pane: WebPane | undefined): boolean => !!pane && (pane.readOnly === true || (pane.content?.kind !== 'simulator' && pane.content?.readOnly === true))
