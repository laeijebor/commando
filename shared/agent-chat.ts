import { isCursorEnvironmentName } from './cursor-cloud-agents.js'
/**
 * Chat panes: an agent host process runs inside a tmux pane, drives the agent
 * through its SDK, and streams typed turn items to the daemon, which relays
 * them to the web UI. Every host message names the pane it is about, so one
 * host can carry one session (per-pane mode) or many (shared mode).
 */

import { parseChatMcpRequest, parseChatMcpResult, type ChatMcpRequest, type ChatMcpResult } from './chat-mcp.js'
import type { ChatCardEvent } from './chat-tile-events.js'
import { isAnswerableAskKey, MAX_ASKS } from './session-asks.js'

export const AGENT_HOST_PROTOCOL_VERSION = 12
/**
 * Hosts from this version accept `configure` and report their picker state.
 * Older hosts keep running after a merge until restarted, so check before
 * offering pickers or trusting their (missing) settings.
 */
export const CHAT_SETTINGS_HOST_VERSION = 2

export function hostTakesSettings(session: { hostVersion: number }): boolean {
  return session.hostVersion >= CHAT_SETTINGS_HOST_VERSION
}
/** Hosts from this version list commands, search files and accept images. */
export const CHAT_INPUT_HOST_VERSION = 3

export function hostTakesInput(session: { hostVersion: number }): boolean {
  return session.hostVersion >= CHAT_INPUT_HOST_VERSION
}
/**
 * Hosts from this version hold a send queue, steer, capture plans and report
 * subagents; older ones would send a queued message straight to Claude.
 */
export const CHAT_FLOW_HOST_VERSION = 4

export function hostTakesTurnFlow(session: { hostVersion: number }): boolean {
  return session.hostVersion >= CHAT_FLOW_HOST_VERSION
}
/**
 * How an answer to one of the agent's own questions goes out while its turn runs. Codex keeps a
 * turn open while it waits for the answer, and a steer joins that turn without cutting it short.
 * Other agents' steers can end the turn early, so their answers queue like a typed message.
 */
export function answerDelivery(session: { hostVersion: number; provider?: ChatProvider; status: ChatSessionInfo['status'] }): Pick<ChatSendOptions, 'delivery'> {
  const busy = session.status === 'running' || session.status === 'waiting'
  if (!busy || !hostTakesTurnFlow(session)) return {}
  return { delivery: session.provider === 'codex' ? 'steer' : 'queue' }
}
/** Hosts from this version can hand their conversation to Claude Code in the same pane. */
export const CHAT_SWITCH_HOST_VERSION = 5

export function hostTakesSwitch(session: { hostVersion: number; provider?: ChatProvider; aside?: ChatAsideInfo }): boolean {
  return !session.aside && session.provider !== 'deepseek' && session.provider !== 'gpt' && session.hostVersion >= CHAT_SWITCH_HOST_VERSION
}
/** Hosts from this version list and manage their agent's MCP servers. */
export const CHAT_MCP_HOST_VERSION = 6

export function hostTakesMcp(session: { hostVersion: number }): boolean {
  return session.hostVersion >= CHAT_MCP_HOST_VERSION
}
/** Hosts from this version take attached videos (older ones refuse their ids). */
export const CHAT_VIDEO_HOST_VERSION = 7

export function hostTakesVideos(session: { hostVersion: number }): boolean {
  return session.hostVersion >= CHAT_VIDEO_HOST_VERSION
}

/** Hosts from this version can steer the whole queue in as one message (`steer_all`). */
export const CHAT_STEER_ALL_HOST_VERSION = 8

export function hostTakesSteerAll(session: { hostVersion: number }): boolean {
  return session.hostVersion >= CHAT_STEER_ALL_HOST_VERSION
}
export const CHAT_ASIDES_HOST_VERSION = 10

export function hostTakesAsides(session: { hostVersion: number }): boolean {
  return session.hostVersion >= CHAT_ASIDES_HOST_VERSION
}
/** Cursor cloud accepts only Full access and Plan, so a cloud chat has no read-only asides (quick answers, Make read-only). */
export function takesReadOnlyAsides(session: { cloud?: unknown }): boolean {
  return !session.cloud
}
/**
 * Hosts from this version take their plan limits from the daemon (`plan_usage`),
 * which reads them once per Claude login, instead of asking Claude themselves.
 */
export const CHAT_PLAN_USAGE_HOST_VERSION = 11

export function hostTakesPlanUsage(session: { hostVersion: number }): boolean {
  return session.hostVersion >= CHAT_PLAN_USAGE_HOST_VERSION
}
/** Hosts from this version move a Claude chat to another profile (`configure` with `configDir`). */
export const CHAT_PROFILE_SWITCH_HOST_VERSION = 12

/** Only a main Claude chat can change its profile: asides follow Main, and DeepSeek has its own login. */
export function hostTakesProfileSwitch(session: { hostVersion: number; provider?: ChatProvider; aside?: ChatAsideInfo }): boolean {
  return !session.aside && session.provider === 'claude' && session.hostVersion >= CHAT_PROFILE_SWITCH_HOST_VERSION
}

export type ChatAsideMode = 'read-only' | 'inherit'
export interface ChatForkPoint { sessionId: string; at?: string; itemId?: string }
export interface ChatAsideRecord {
  id: string
  title: string
  mode: ChatAsideMode
  method: 'fork' | 'brief'
  readOnlyEnforced: boolean
  sessionId?: string
  forkedFrom: ChatForkPoint
  status: 'open' | 'closed' | 'discarded' | 'promoted'
  ephemeral?: true
  createdAt: number
  closedAt?: number
  lastError?: string
}
export type ChatAsideInfo = { parentPaneId: string } & Pick<ChatAsideRecord, 'id' | 'title' | 'mode' | 'method' | 'readOnlyEnforced' | 'forkedFrom' | 'createdAt' | 'ephemeral'>
export type ChatAsideAction =
  | { action: 'open'; text: string; images?: ChatImageRef[]; mode?: ChatAsideMode; at?: string; ephemeral?: true }
  | { action: 'close' | 'reopen' | 'refork' | 'keep' | 'discard' | 'promote'; asideId: string }
  | { action: 'mode'; asideId: string; mode: ChatAsideMode }
export interface ChatAsideResult { ok: boolean; asideId?: string; promotedPaneId?: string; error?: string }

export function asideKey(paneId: string, asideId: string): string {
  return `${paneId}~${asideId}`
}

export const ASIDE_REPORT_PROMPT = 'Report to Main: write a short report of this aside for the main conversation — what was asked and what you found or concluded, as a one-line headline and up to 5 short bullets. Include file paths or next steps only if relevant. Reply with only the report: no preamble and no status or 🟢 line.'

export interface AsideReport { asideId: string; title: string; body: string }
export type AsideMessageSegment = ({ kind: 'report' } & AsideReport) | { kind: 'text'; text: string }
const ASIDE_REPORT_END = '<!-- /commando-aside -->'

/** Keep the envelope heading on one line even when a title contains newlines. */
export function asideReportText({ asideId, title, body }: AsideReport): string {
  const heading = title.replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n')
  return `**From aside “${heading}”**\n<!-- commando-aside:${encodeURIComponent(asideId)} -->\n\n${body}\n${ASIDE_REPORT_END}`
}

/** Parse complete, line-delimited envelopes without consuming the following message. */
export function parseAsideReports(text: string): AsideMessageSegment[] {
  const segments: AsideMessageSegment[] = []
  const envelope = /^\*\*From aside “([^\n]*)”\*\*\n<!-- commando-aside:([^\s]+) -->\n\n([\s\S]*?)\n<!-- \/commando-aside -->(?=\n|$)/gm
  let end = 0
  for (const match of text.matchAll(envelope)) {
    let asideId: string
    try { asideId = decodeURIComponent(match[2]!) } catch { continue }
    const preceding = text.slice(end, match.index).trim()
    if (preceding) segments.push({ kind: 'text', text: preceding })
    segments.push({ kind: 'report', asideId, title: match[1]!.replace(/\\(\\|n|r)/g, (_, char: string) => char === 'n' ? '\n' : char === 'r' ? '\r' : '\\'), body: match[3]! })
    end = match.index + match[0].length
  }
  const remaining = text.slice(end).trim()
  if (remaining) segments.push({ kind: 'text', text: remaining })
  return segments
}

/** Convenience for callers that expect exactly one report and no typed text. */
export function parseAsideReport(text: string): AsideReport | null {
  const segments = parseAsideReports(text)
  const segment = segments[0]
  if (segments.length !== 1 || segment?.kind !== 'report') return null
  const { kind: _kind, ...report } = segment
  return report
}

/** Human-readable task/queue text; summarise before any surface applies a length limit. */
export function chatMessageSummary(text: string): string {
  return parseAsideReports(stripAttachmentNotes(text)).map((segment) => segment.kind === 'report'
    ? `From aside “${segment.title.replace(/\s+/g, ' ').trim()}”: ${segment.body.trim().split(/\r?\n/)[0] ?? ''}`
    // Older reports and saved hook summaries have no closing marker. Their body
    // boundary is unknowable, but their heading and first line can still be displayed cleanly.
    : segment.text.replace(/\*\*From aside “([^\n]*)”\*\*\s+<!-- commando-aside:[^>]*?(?:-->|$)(?:\s*([\s\S]*))?/g,
      (_, title: string, body: string | undefined) => `From aside “${title}”${body ? `: ${body.split(/\r?\n/)[0]}` : ''}`)).join('\n\n')
}
export function parseAsideKey(key: string): { paneId: string; asideId: string } | null {
  const match = /^(%\d+)~([a-z0-9]{8})$/.exec(key)
  return match ? { paneId: match[1]!, asideId: match[2]! } : null
}
export function isChatKey(value: unknown): value is string {
  return isPaneId(value) || (typeof value === 'string' && parseAsideKey(value) !== null)
}

/** WebSocket close code the daemon uses when a host does not run in the pane it claims. */
export const HOST_REFUSED_CLOSE_CODE = 4003
export const AGENT_HOST_WS_PATH = '/agent-host/ws'

export type ChatProvider = 'claude' | 'codex' | 'muse' | 'cursor' | 'deepseek' | 'gpt'
export const CHAT_PROVIDERS: readonly ChatProvider[] = ['claude', 'codex', 'muse', 'cursor', 'deepseek', 'gpt']
/** The provider's own terminal UI, which a chat can hand its conversation to. */
export function providerTuiLabel(provider: ChatProvider | undefined): string {
  return provider === 'codex' ? 'Codex TUI' : provider === 'muse' ? 'Muse TUI' : provider === 'cursor' ? 'Cursor' : 'Claude Code'
}
export function providerName(provider: ChatProvider | undefined): string {
  return provider === 'gpt' ? 'GPT' : provider === 'deepseek' ? 'DeepSeek' : provider === 'codex' ? 'Codex' : provider === 'muse' ? 'Muse' : provider === 'cursor' ? 'Cursor' : 'Claude'
}
export function isChatProvider(value: unknown): value is ChatProvider {
  return typeof value === 'string' && (CHAT_PROVIDERS as readonly string[]).includes(value)
}
/** Optional broadcast metadata; old daemons send just ids. Missing provider means Claude. */
export type ChatHandoffInfo = { sessionId: string; paneId?: string; provider?: ChatProvider }
export type ChatItemStatus = 'running' | 'completed' | 'failed' | 'interrupted'
export type ChatSessionStatus = 'starting' | 'idle' | 'running' | 'waiting' | 'closed' | 'error'

export interface ChatTodo {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface ChatQuestionOption {
  label: string
  description?: string
}

export interface ChatQuestion {
  question: string
  header?: string
  options: ChatQuestionOption[]
  multiSelect: boolean
  /** Only a listed option answers it; no typed answer is offered. */
  optionsOnly?: boolean
  /** It may be left blank. */
  optional?: boolean
  /** A typed answer the chat masks and never keeps (a password or token); it has no options. */
  secret?: boolean
}

/** What the user decided about a request; kept on the item once answered. */
export type ChatRequestAnswer =
  | { kind: 'approval'; decision: 'allow' | 'allow_always' | 'deny'; message?: string }
  | { kind: 'question'; answers: Record<string, string> }
  | { kind: 'cancelled'; reason: string }

/** Image types Claude reads; anything else is refused before upload. */
export const CHAT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type ChatImageType = typeof CHAT_IMAGE_TYPES[number]
export const MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_CHAT_IMAGES = 10
/**
 * Longest edge the browser keeps when it resizes an image before upload.
 * Claude Code downsizes anything larger to 2000px itself, so matching it
 * avoids resizing twice.
 */
export const CHAT_IMAGE_MAX_DIMENSION = 2000
export const CHAT_IMAGE_EXTENSIONS: Record<ChatImageType, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
/**
 * Videos are attached as files only: no model takes them as input, so the
 * agent gets the saved copy's path and watches it with its own tools (ffmpeg
 * frames, say). They travel as image refs whose id has a video extension.
 */
export const CHAT_VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'] as const
export type ChatVideoType = typeof CHAT_VIDEO_TYPES[number]
export const CHAT_VIDEO_EXTENSIONS: Record<ChatVideoType, string> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' }
export const MAX_CHAT_VIDEO_BYTES = 500 * 1024 * 1024

export type ChatAttachmentKind = 'image' | 'video'

/**
 * Names the saved copy of an attachment in the text the agent gets, so its
 * tools can open the file (after t3code's AttachmentPrompt). The host appends
 * one per attachment after the typed text.
 */
export function attachmentNote(name: string, path: string, kind: ChatAttachmentKind = 'image'): string {
  return `[Attached ${kind} "${name.replace(/["\]\r\n]/g, '_').slice(0, 120)}" is saved at: ${path}]`
}

/** Matches attachmentNote's notes; the first group is the saved path. */
export const ATTACHMENT_NOTES = /\s*\[Attached (?:image|video) "[^"\n]*" is saved at: ([^\]\n]+)\]/g
const ATTACHMENT_NOTE_STARTS = ['[Attached image "', '[Attached video "']

/** The videos a message's notes name: its saved copies, whose file names are their ids. */
export function notedVideos(text: string): ChatImageRef[] {
  return [...text.matchAll(/\[Attached video "([^"\n]*)" is saved at: ([^\]\n]+)\]/g)].flatMap((match) => {
    const id = match[2]!.slice(match[2]!.lastIndexOf('/') + 1)
    return isChatVideoId(id) ? [match[1] ? { id, name: match[1] } : { id }] : []
  })
}

/** The text the person typed, without the notes the host added for the agent. */
export function stripAttachmentNotes(text: string): string {
  return text.replace(ATTACHMENT_NOTES, '').trim()
}

/** A shortened prompt (a hook's summary, a session's first prompt) without the notes, even one cut off at the end. */
export function stripAttachmentNotesFromSummary(text: string): string {
  const stripped = stripAttachmentNotes(text)
  // A length limit can cut a note anywhere: after its opening (the file name
  // may hold a "["), or inside its opening words.
  const marker = Math.max(...ATTACHMENT_NOTE_STARTS.map((start) => stripped.lastIndexOf(start)))
  const open = marker >= 0 && !stripped.slice(marker).includes(']') ? marker : stripped.lastIndexOf('[')
  const tail = stripped.slice(open)
  const cutNote = open >= 0 && (open === 0 || /\s/.test(stripped[open - 1]!)) && !tail.includes(']')
    && ATTACHMENT_NOTE_STARTS.some((start) => tail.startsWith(start) || start.startsWith(tail))
  return cutNote ? stripped.slice(0, open).trim() : stripped
}

/** Images are stored by content hash, so an id is also a safe file name. */
const CHAT_IMAGE_ID = /^[0-9a-f]{64}\.(png|jpg|gif|webp)$/

export function isChatImageId(value: unknown): value is string {
  return typeof value === 'string' && CHAT_IMAGE_ID.test(value)
}

const CHAT_VIDEO_ID = /^[0-9a-f]{64}\.(mp4|mov|webm)$/

export function isChatVideoId(value: unknown): value is string {
  return typeof value === 'string' && CHAT_VIDEO_ID.test(value)
}

/** An image or a video someone attached: what a message's refs may name. */
export function isChatAttachmentId(value: unknown): value is string {
  return isChatImageId(value) || isChatVideoId(value)
}

export function chatImageType(id: string): ChatImageType {
  const extension = id.slice(id.lastIndexOf('.') + 1)
  return (Object.entries(CHAT_IMAGE_EXTENSIONS).find(([, value]) => value === extension)?.[0] ?? 'image/png') as ChatImageType
}

/** Where the browser loads a stored chat image from. */
export function chatImageUrl(id: string): string {
  return `/chat-images/${id}`
}

/**
 * Images an agent shows in its reply also take SVG (PR Lens diagrams, for
 * one). They are never sent to Claude, so they stay apart from the ids above.
 */
const CHAT_REPLY_IMAGE_ID = /^[0-9a-f]{64}\.(png|jpg|gif|webp|svg)$/
/** A PNG the daemon draws from a stored SVG, for clients that can't show SVG. */
const CHAT_IMAGE_STILL_ID = /^[0-9a-f]{64}\.svg\.png$/

export function isChatReplyImageId(value: unknown): value is string {
  return typeof value === 'string' && CHAT_REPLY_IMAGE_ID.test(value)
}

export function isChatImageStillId(value: unknown): value is string {
  return typeof value === 'string' && CHAT_IMAGE_STILL_ID.test(value)
}

/** The PNG of an SVG reply image; other images are already PNG, JPEG, GIF or WebP. */
export function chatImageStillId(id: string): string {
  return id.endsWith('.svg') ? `${id}.png` : id
}

/** The Content-Type a stored image is served with. */
export function chatImageContentType(id: string): string {
  if (id.endsWith('.svg')) return 'image/svg+xml'
  if (CHAT_VIDEO_ID.test(id)) return (Object.entries(CHAT_VIDEO_EXTENSIONS).find(([, value]) => id.endsWith(`.${value}`))?.[0] ?? 'video/mp4')
  return id.endsWith('.svg.png') ? 'image/png' : chatImageType(id)
}

/** A slides deck a reply resource resolves to: `folder` holds deck.html, and `manifest` is the page to present. */
export type ChatReplyDeck = { folder: string; manifest: string; title: string; slides: number; first?: string }

/** Local files and folders explicitly referenced by an assistant reply. */
export type ChatReplyResource = { ref: string; path: string; missing: true } | {
  ref: string
  path: string
  kind: 'file' | 'folder'
  size?: number
  mtimeMs?: number
  entries?: number
  line?: number
  deck?: ChatReplyDeck
}

/** Why a reply image isn't shown: no file there, one the daemon can't read, not an image, or the store failed. */
export type ChatReplyImageError = 'missing' | 'unreadable' | 'unsupported' | 'too_large' | 'empty' | 'failed'

/**
 * An image an agent shows in a reply with Markdown, `![caption](/path.png)`.
 * `src` is the address exactly as the Markdown parser reads it, so the
 * renderer can match it; the daemon stores the file and gives it an id.
 */
export type ChatReplyImage = {
  src: string
  id: string
  /** The file the daemon stored, so the renderer can reveal or tile it. */
  path?: string
} | {
  src: string
  error: ChatReplyImageError
  /** The file the daemon looked for, when `src` is relative or `~/`. */
  path?: string
}

/** Why a ```pr-diagram fence has no picture: see `ChatReplyDiagram`. */
export type ChatReplyDiagramError = 'invalid' | 'too_large' | 'timeout' | 'failed' | 'renderer_missing'

/**
 * A ```pr-diagram fence the daemon rendered, attached under `prDiagramHash`
 * of its source (shared/pr-diagram.ts). `id` is the stored SVG; `message`
 * says what the renderer reported for an invalid document.
 */
export type ChatReplyDiagram = { hash: string; id: string } | {
  hash: string
  error: ChatReplyDiagramError
  message?: string
}

/** Why a reply's HTML mock-up or canvas shows as a chip instead of a frame. */
export type ChatReplyEmbedError = 'missing' | 'not-embeddable' | 'invalid'

/** A frame of a canvas embed: its artifact URL and size in world pixels, for the thumbnail strip. */
export type ChatReplyEmbedFrame = { id: string; title: string; url: string; w?: number; h?: number }

/**
 * An HTML mock-up or canvas board an agent shows in its reply with image
 * syntax, `![Accounts](.canvas/settings/Accounts.html)`. `src` is the address
 * as the Markdown parser reads it; `url` is where the daemon serves it from
 * its artifact registry, only when the file passes the tile safety rules
 * (server/artifact-folders.ts). Anything else carries `error` and shows as a chip.
 */
export type ChatReplyEmbed = {
  src: string
  kind: 'html' | 'canvas'
  /** The file or canvas folder on this machine, for tile and chip actions. */
  path?: string
  url?: string
  /** A canvas's manifest title. */
  title?: string
  frames?: ChatReplyEmbedFrame[]
  error?: ChatReplyEmbedError
}

function decodedAddress(value: string): string {
  try {
    return decodeURI(value)
  } catch {
    return value
  }
}

/**
 * The reply image a rendered `<img>` means. Renderers percent-encode the
 * address (`my shot.png` becomes `my%20shot.png`), so both sides are decoded.
 */
export function findChatReplyImage(images: readonly ChatReplyImage[] | undefined, src: string): ChatReplyImage | undefined {
  if (!images?.length) return undefined
  const wanted = decodedAddress(src)
  return images.find((image) => image.src === src || decodedAddress(image.src) === wanted)
}

/** The reply embed a rendered `<img>` means; addresses compare decoded, as for images. */
export function findChatReplyEmbed(embeds: readonly ChatReplyEmbed[] | undefined, src: string): ChatReplyEmbed | undefined {
  if (!embeds?.length) return undefined
  const wanted = decodedAddress(src)
  return embeds.find((embed) => embed.src === src || decodedAddress(embed.src) === wanted)
}

/** An image in a message or tool result, stored by the daemon or host. */
export interface ChatImageRef {
  id: string
  /** The file name it was pasted or dropped with. */
  name?: string
}

/** A `/` menu entry: one of Claude Code's commands or skills. */
export interface ChatCommand {
  name: string
  description: string
  argumentHint?: string
  aliases?: string[]
  /**
   * Skills are also listed to Claude, which can run them through its Skill
   * tool when they appear mid-message; commands only run at the start.
   */
  kind: 'skill' | 'command'
}

/** One `@` mention candidate, relative to the session's folder. */
export interface ChatFileEntry {
  path: string
  kind: 'file' | 'directory'
}

export interface ChatFileSearchResult {
  entries: ChatFileEntry[]
  /** More files matched (or the index was capped) than were returned. */
  truncated: boolean
  error?: string
}

/** A message the host holds until Claude's turn ends (Enter while Claude works). */
export interface ChatQueuedMessage {
  id: string
  text: string
  images?: ChatImageRef[]
  /** A message for a subagent, which the main agent forwards; it goes out on its own. */
  relayTo?: { agentId: string; label: string }
}

/**
 * How a send reaches Claude. `queue` waits for the running turn to end; `steer`
 * goes in at once with `priority: 'now'`, ending the running turn at its next
 * safe point. Without one, the message goes straight to Claude (older clients).
 */
export type ChatDelivery = 'queue' | 'steer'

/** A subagent run: its Agent tool call, kept up to date from Claude's task events. */
export type ChatSubagentState = 'running' | 'quiet' | 'completed' | 'failed' | 'stopped'

export type ExternalAgentRuntime = 'codex' | 'claude' | 'opencode' | 'cursor'

/** Observed by the daemon, without a connection to the agent's runtime. */
export interface ExternalAgentRun {
  id: string
  runtime: ExternalAgentRuntime
  label: string
  state: ChatSubagentState
  startedAt: number
  updatedAt: number
  lastEventAt?: number
  finishedAt?: number
  model?: string
  effort?: string
  toolUses?: number
  lastAction?: string
  durationMs?: number
  summary?: string
  runningCommand?: { command: string; startedAt: number }
}

interface ChatItemBase {
  id: string
  /** Groups items into turns; a turn starts with the user's message. */
  turnId: string
  /** Set when the item came from a subagent's tool call. */
  parentToolUseId?: string
  status: ChatItemStatus
  createdAt: number
  updatedAt: number
}

export type ChatItem = ChatItemBase & (
  | {
      kind: 'user_message'
      text: string
      images?: ChatImageRef[]
      /** Sent with ⌘Enter while Claude worked: it ended the running turn early. */
      steered?: boolean
      /** Relayed through main Claude's SendMessage tool to this subagent. */
      relayTo?: { agentId: string; label: string }
      /** Redline, canvas and auto-fix cards shown in place of the text; added by the web app. */
      tileEvents?: ChatCardEvent[]
    }
  | {
      kind: 'assistant_message'
      text: string
      /** Local images the reply shows with Markdown; added by the daemon. */
      images?: ChatReplyImage[]
      resources?: ChatReplyResource[]
      /** Rendered ```pr-diagram fences; added by the daemon. */
      diagrams?: ChatReplyDiagram[]
      /** HTML mock-ups and canvas boards the reply shows inline; added by the daemon. */
      embeds?: ChatReplyEmbed[]
    }
  | { kind: 'reasoning'; text: string }
  | { kind: 'command'; toolUseId: string; command: string; cwd?: string; description?: string; output?: string; isError?: boolean }
  | {
      kind: 'file_change'
      toolUseId: string
      toolName: string
      path: string
      additions: number
      deletions: number
      /** Unified-style hunk text built from the tool input (not a git diff). */
      patch?: string
      isError?: boolean
      output?: string
    }
  | { kind: 'tool'; toolUseId: string; toolName: string; title: string; detail?: string; output?: string; isError?: boolean; images?: ChatImageRef[] }
  | { kind: 'todo_list'; todos: ChatTodo[] }
  | {
      kind: 'request'
      requestId: string
      requestKind: 'approval' | 'question'
      toolName: string
      title: string
      detail?: string
      /** Why the agent asks even though its mode might skip asking, e.g. a safety check in bypass mode. */
      reason?: string
      /** The agent won't keep an "always allow" for this request, so only once or deny are offered. */
      noAlwaysAllow?: boolean
      /** What "Always allow" keeps, when the agent remembers something narrower than every such request (e.g. this session only). */
      alwaysAllowLabel?: string
      /** A link the user opens to answer, e.g. an MCP sign-in; the card's primary action opens it, then allows. */
      url?: string
      questions?: ChatQuestion[]
      answer?: ChatRequestAnswer
    }
  | { kind: 'notice'; level: 'info' | 'error'; text: string }
  /** Claude's plan from ExitPlanMode, captured instead of a generic approval. */
  | { kind: 'plan'; toolUseId: string; text: string }
  | {
      kind: 'subagent'
      /** The Agent tool call that started it; its own items carry this as parentToolUseId. */
      toolUseId: string
      description: string
      subagentType?: string
      /** Absent for Claude SDK subagents. External runs have no transcript or relay. */
      runtime?: ExternalAgentRuntime
      model?: string
      effort?: string
      lastEventAt?: number
      lastAction?: string
      runningCommand?: { command: string; startedAt: number }
      /** The task id from task events, which is also the subagent's agent id. */
      agentId?: string
      prompt?: string
      /** Runs in the background: the Agent call returned at once and the turn went on. */
      background?: boolean
      /**
       * A background terminal Codex left running (a unified-exec process), not an agent: its
       * agentId is the process id, Stop terminates it, and it takes no messages. Its output is
       * a command item nested under it.
       */
      shell?: boolean
      state: ChatSubagentState
      toolUses?: number
      durationMs?: number
      totalTokens?: number
      lastToolName?: string
      /** Claude's one-line progress summary, or its final report once done. */
      summary?: string
      output?: string
    }
)

export type ChatItemKind = ChatItem['kind']

/** How hard Claude works on a reply (the SDK's effort levels). */
export type ChatEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const CHAT_EFFORTS: readonly ChatEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** The SDK's permission modes; a chat can switch between them while it runs. */
export type ChatSessionPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions'
export const CHAT_SESSION_PERMISSION_MODES: readonly ChatSessionPermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']

/** A model the session can switch to, as `supportedModels()` lists it. */
export interface ChatModelOption {
  /** What `setModel` and `--model` take: an alias (`sonnet`) or a full id. */
  value: string
  displayName: string
  description?: string
  /** The model id the value runs as, to match the id `system/init` reports. */
  resolvedModel?: string
  efforts?: ChatEffort[]
  supportsAutoMode?: boolean
  /** Offers fast mode: quicker output at a higher price. */
  supportsFast?: boolean
}

/** How full the context window is, from `getContextUsage({detail: 'summary'})`. */
export interface ChatContextUsage {
  usedTokens: number
  maxTokens: number
  /** Tokens at which Claude compacts the conversation by itself. */
  autoCompactThreshold?: number
  autoCompact: boolean
  /** What fills the used part of the window, largest first. */
  categories: { name: string; tokens: number }[]
}

/** Cumulative token counts and optional billed cost (when context window size isn't reported). */
export interface ChatSessionUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  totalTokens: number
  /** Billed cost in USD cents, when reported by the provider. */
  chargedCents?: number
  /** Undiscounted model token cost in USD cents, when reported. */
  rawCostCents?: number
  updatedAt: number
}

export type ChatPlanSeverity = 'normal' | 'warning' | 'critical'

/** One of the plan's rate-limit windows, as Claude's `/usage` reports it. */
export interface ChatPlanLimit {
  /** The server's meter kind: `session` (5h), `weekly_all`, `weekly_scoped`, … */
  kind: string
  /** What the window covers, e.g. "Current session" or "Weekly · Fable". */
  title: string
  /** Share of the window used, 0–100. */
  percent: number
  /** Epoch ms. */
  resetsAt?: number
  severity: ChatPlanSeverity
  /** A request was refused against this window; it stays shut until `resetsAt`. */
  reached?: boolean
}

/** The claude.ai plan limits of the account a chat runs as. */
export interface ChatPlanUsage {
  /** In the server's order. */
  limits: ChatPlanLimit[]
  /** `pro`, `max`, `team`, … */
  plan?: string
  /** Epoch ms of the reading. */
  updatedAt: number
}

/** A picker change; at least one field is set. */
export interface ChatSettingsChange {
  model?: string
  effort?: ChatEffort
  fast?: boolean
  permissionMode?: ChatSessionPermissionMode
  /**
   * Move the conversation to this Claude profile once the chat is idle (the
   * chat restarts on it). The chat's current profile cancels a waiting switch.
   */
  configDir?: string
}

export interface ChatLogin {
  state: 'required' | 'pending'
  reason?: string
  url?: string
}

export interface ChatSessionInfo {
  cloud?: { provider: 'cursor'; environment?: string; repoUrl: string; startingRef?: string; branch?: string; prUrl?: string; webUrl?: string }
  aside?: ChatAsideInfo
  login?: ChatLogin
  /** tmux pane id (`%N`) the session belongs to. */
  paneId: string
  provider: ChatProvider
  cwd: string
  status: ChatSessionStatus
  sessionId?: string
  /** The model running, as `system/init` reports it (a full id). */
  model?: string
  /** The model value picked in the chat or at launch; restarts and resumes carry it. */
  selectedModel?: string
  /** The effort picked in the chat or at launch (Claude does not report its default). */
  effort?: ChatEffort
  /** Fast mode, picked in the chat or at launch; only kept while the model offers it. */
  fast?: boolean
  permissionMode?: string
  /** Bypass needs a flag at launch, so only a chat started with it can switch to it. */
  bypassAllowed?: boolean
  /** Muse only: false when the host runs without Muse's sandbox (full access). Absent means sandboxed. */
  sandboxed?: boolean
  models?: ChatModelOption[]
  contextUsage?: ChatContextUsage
  /** Cumulative token counts and optional billed cost when context window size isn't reported. */
  sessionUsage?: ChatSessionUsage
  /** Plan rate limits; absent before the first reading and for API-key logins. */
  planUsage?: ChatPlanUsage
  /** Claude config directory (`~/.claudep`, `~/.claudew`); decides the login used. */
  configDir?: string
  /**
   * Codex only: the chat's CODEX_HOME (`~/.codex` unless set), which decides its login.
   * Kept apart from `configDir`, which callers read as a Claude profile.
   */
  codexHome?: string
  hostPid: number
  hostVersion: number
  /** Fingerprint of the host's source; the daemon compares it with the checkout. */
  hostBuild?: string
  /** Conversation title (Claude's summary, a custom title, or the first prompt). */
  title?: string
  /** The command that resumes this conversation as a chat pane. */
  resumeCommand?: string
  /** Last error that stopped or broke the session. */
  error?: string
  /** Messages held until the running turn ends, oldest first. */
  queue?: ChatQueuedMessage[]
  /** The mode the chat had before it entered plan mode; Implement returns to it. */
  prePlanPermissionMode?: ChatSessionPermissionMode
  /** A switch to Claude Code in this pane: waiting for the turn to end, or under way. */
  claudeCodeSwitch?: ChatClaudeCodeSwitch
  /** The Claude profile this chat moves to once it and its asides are idle. */
  profileSwitch?: string
}

/**
 * `after_turn` waits for the running turn (and any answers it needs) to end;
 * `now` interrupted it; `switching` hands the conversation over.
 */
export type ChatClaudeCodeSwitch = 'after_turn' | 'now' | 'switching'
const CLAUDE_CODE_SWITCHES = new Set<ChatClaudeCodeSwitch>(['after_turn', 'now', 'switching'])

/** What a switch request asks of the host. */
export type ChatSwitchAction = 'after_turn' | 'now' | 'cancel'

export function isChatSwitchAction(value: unknown): value is ChatSwitchAction {
  return value === 'after_turn' || value === 'now' || value === 'cancel'
}

/** The chat's notice when Claude Code exits and the chat resumes the conversation. */
export const RETURNED_FROM_CLAUDE_CODE = 'Returned from Claude Code'

/**
 * What a chat held when it switched to Claude Code (the unsent draft, then
 * its queued messages), offered back to the composer when the chat returns.
 */
export interface ChatCarriedDraft {
  id: string
  text: string
  images: ChatImageRef[]
}

/** `claude-opus-5-5` for `claude-opus-5-5[1m]`: no row lists the context-window variant a setting can pick. */
export function baseModelId(id: string): string {
  return id.replace(/\[[^\]]*\]$/, '')
}

/**
 * The model the session runs, as a row of its list: the explicit pick, else the default row
 * while it runs, or before Claude reports a model at all (a fresh chat runs the default).
 */
export function selectedModelOption(session: Pick<ChatSessionInfo, 'models' | 'selectedModel' | 'model'>): ChatModelOption | undefined {
  const models = session.models ?? []
  // A persisted full id (`--model claude-sonnet-5-5`) may only match an alias row by `resolvedModel`.
  const named = (id: string) => models.find((model) => model.value === id)
    ?? models.find((model) => model.value !== 'default' && model.resolvedModel === id)
    ?? models.find((model) => model.resolvedModel === id)
  const running = session.model && baseModelId(session.model)
  if (session.selectedModel) return named(session.selectedModel) ?? (running ? named(running) : undefined)
  if (!running) return models.find((model) => model.value === 'default')
  return models.find((model) => model.value === 'default' && model.resolvedModel === running)
    ?? models.find((model) => model.value === running || model.resolvedModel === running)
}

/** A chat as the daemon relays it to clients: session plus its items in order. */
export interface ChatState {
  asides?: ChatAsideRecord[]
  asidesError?: string
  paneId: string
  targetId?: string
  session: ChatSessionInfo
  items: ChatItem[]
  /** False while the host is disconnected (daemon restarted, host gone). */
  hostConnected: boolean
  /** The host runs older code than the daemon's checkout; restarting it picks up the update. */
  updateAvailable?: boolean
  /** Claude Code's commands and skills, for the `/` menu. */
  commands?: ChatCommand[]
  /** The draft and queue the chat had when it switched to Claude Code, until a composer takes them. */
  carried?: ChatCarriedDraft
  /** Older items left out of a client's bounded copy (`/ws?chatHistory=`); `chat_history` fetches them. */
  omittedItems?: number
}

// ---- host ⇄ daemon ----

export type HostToDaemonMessage =
  | ({ type: 'aside_result'; paneId: string; requestId: string } & ChatAsideResult)
  | { type: 'asides'; paneId: string; asides: ChatAsideRecord[]; error?: string }
  | { type: 'hello'; hostId: string; version: number; mode: 'pane' | 'shared'; pid: number }
  /** Full state for one session: sent on (re)connect and when a session starts. */
  | { type: 'session_snapshot'; session: ChatSessionInfo; items: ChatItem[] }
  | { type: 'session_update'; session: ChatSessionInfo }
  /** Upserts by item id, in order; `replace` drops the earlier items first (after /clear). */
  | { type: 'items'; paneId: string; items: ChatItem[]; replace?: true }
  | { type: 'session_closed'; paneId: string }
  /** The session couldn't use an answer (it didn't fit the request), so the request still waits for one. */
  | { type: 'answer_refused'; paneId: string; chatRequestId: string }
  /** The full command list; replaces the previous one. */
  | { type: 'commands'; paneId: string; commands: ChatCommand[] }
  | ({ type: 'file_search_result'; paneId: string; requestId: string } & ChatFileSearchResult)
  | ({ type: 'subagent_transcript_result'; paneId: string; requestId: string } & ChatSubagentTranscript)
  | ({ type: 'mcp_result'; paneId: string; requestId: string } & ChatMcpResult)
  /**
   * The host is about to hand the conversation to its TUI: the daemon keeps
   * its queue (and the client's draft) until the chat comes back, and the
   * flags that bring it back. The host waits for `handoff_saved`. Provider is
   * optional so version 5 hosts predating Codex still work as Claude hosts.
   */
  | { type: 'handoff'; paneId: string; sessionId: string; provider?: ChatProvider; cwd: string; queue: ChatQueuedMessage[]; returnFlags: string[] }

/** A finished subagent's own turns, read from its saved transcript. */
export interface ChatSubagentTranscript {
  items: ChatItem[]
  error?: string
}

/** Extra instructions for one send; see `ChatDelivery`. */
export interface ChatSendOptions {
  delivery?: ChatDelivery
  /** Switch to this permission mode first (Implement leaves plan mode). */
  permissionMode?: ChatSessionPermissionMode
  relayTo?: { agentId: string; label: string }
  /** The message answers the pane's open asks with these keys (or this key); the daemon closes them once sent. */
  answersAsk?: string | string[]
}

export type ChatQueueAction =
  | { action: 'edit'; id: string; text: string }
  | { action: 'remove'; id: string }
  /** Take it out of the queue and send it now, steering the running turn. */
  | { action: 'steer'; id: string }
  /** Send the whole queue now as one message, steering the running turn. */
  | { action: 'steer_all' }

export type ChatTaskAction = 'stop' | 'background'

/** What Implement sends, after t3code's buildPlanImplementationPrompt. */
export const PLAN_IMPLEMENTATION_PREFIX = 'PLEASE IMPLEMENT THIS PLAN:\n'

export function planImplementationPrompt(plan: string): string {
  return `${PLAN_IMPLEMENTATION_PREFIX}${plan.trim()}`
}

/** A plan's first heading (as t3code's proposedPlanTitle reads it), else its first line. */
export function chatPlanTitle(markdown: string, max = 200): string {
  const heading = /^\s{0,3}#{1,6}\s+(.+)$/m.exec(markdown)?.[1]?.trim()
  const firstLine = markdown.split('\n').find((line) => line.trim())?.trim()
  const title = (heading || firstLine || 'Claude plan').replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return title.length > max ? `${title.slice(0, max - 1)}…` : title
}

export type ChatAnswer =
  | { kind: 'approval'; decision: 'allow' | 'allow_always' | 'deny'; message?: string }
  | { kind: 'question'; answers: Record<string, string> }

export type DaemonToHostMessage =
  | { type: 'aside'; paneId: string; requestId: string; action: ChatAsideAction }
  | { type: 'welcome'; version: number }
  | ({ type: 'send'; paneId: string; text: string; images?: ChatImageRef[]; requestId: string } & ChatSendOptions)
  | ({ type: 'queue'; paneId: string; requestId: string } & ChatQueueAction)
  /** Stop or background one running subagent. */
  | { type: 'task'; paneId: string; action: ChatTaskAction; agentId: string; toolUseId: string; requestId: string }
  | { type: 'subagent_transcript'; paneId: string; agentId: string; requestId: string }
  /** Lists the agent's MCP servers, or acts on one first. */
  | { type: 'mcp'; paneId: string; request: ChatMcpRequest; requestId: string }
  /** Finds files and folders in the session's folder for an `@` mention. */
  | { type: 'file_search'; paneId: string; query: string; requestId: string }
  /** `dropQueued` names queued messages the client took back into its draft. */
  | { type: 'interrupt'; paneId: string; requestId: string; dropQueued?: string[] }
  | { type: 'answer'; paneId: string; chatRequestId: string; answer: ChatAnswer; requestId: string }
  /** Restart the host on the same conversation once the current turn ends. */
  | { type: 'restart'; paneId: string; requestId: string }
  /** Switch the model, effort or permission mode for the rest of the session. */
  | { type: 'configure'; paneId: string; settings: ChatSettingsChange; requestId: string }
  /** Hand the conversation to Claude Code in this pane, or cancel a switch that waits for the turn. */
  | { type: 'switch'; paneId: string; action: ChatSwitchAction; requestId: string }
  /** Answers `handoff`: false when the daemon couldn't keep it, and the switch is off. */
  | { type: 'handoff_saved'; paneId: string; ok: boolean; error?: string }
  /** The plan limits of the chat's Claude login, read by the daemon for every chat on it. */
  | { type: 'plan_usage'; paneId: string; usage: ChatPlanUsage }

// ---- validation (host and client input both cross a trust boundary) ----

const PANE_ID = /^%\d+$/
const MAX_TEXT = 256 * 1024
export const MAX_FILE_QUERY = 512
const MAX_ID = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shortString(value: unknown, max = MAX_ID): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

function optionalString(value: unknown, max = MAX_TEXT): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= max)
}

export function isPaneId(value: unknown): value is string {
  return typeof value === 'string' && PANE_ID.test(value)
}

const ITEM_STATUSES = new Set<ChatItemStatus>(['running', 'completed', 'failed', 'interrupted'])
/** Model values reach a shell command line (quoted), so keep them to id characters. */
const MODEL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:@[\]/-]{0,199}$/

export function isChatEffort(value: unknown): value is ChatEffort {
  return CHAT_EFFORTS.includes(value as ChatEffort)
}

export function isChatPermissionMode(value: unknown): value is ChatSessionPermissionMode {
  return CHAT_SESSION_PERMISSION_MODES.includes(value as ChatSessionPermissionMode)
}

export function isModelValue(value: unknown): value is string {
  return typeof value === 'string' && MODEL_VALUE.test(value)
}

/** An absolute folder path without control characters; the daemon checks it names a profile. */
/** An absolute, normalised folder for CODEX_HOME: no `.`/`..` segments, trailing slash or control characters. */
export function isCodexHomePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 1 && value.length <= 1024 && value.startsWith('/') && !value.endsWith('/')
    && !/[\u0000-\u001f\u007f]/u.test(value) && !value.split('/').some((segment, index) => index > 0 && (!segment || segment === '.' || segment === '..'))
}

function isConfigDirPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && value.startsWith('/') && !/[\u0000-\u001f\u007f]/u.test(value)
}

/** A picker change from the client or daemon: known fields only, at least one set. */
export function parseChatSettingsChange(value: unknown): ChatSettingsChange | null {
  if (!isRecord(value)) return null
  if (value.model !== undefined && !isModelValue(value.model)) return null
  if (value.effort !== undefined && !isChatEffort(value.effort)) return null
  if (value.fast !== undefined && typeof value.fast !== 'boolean') return null
  if (value.permissionMode !== undefined && !isChatPermissionMode(value.permissionMode)) return null
  if (value.configDir !== undefined && !isConfigDirPath(value.configDir)) return null
  const change = withOptional({} as ChatSettingsChange, { model: value.model, effort: value.effort, fast: value.fast, permissionMode: value.permissionMode, configDir: value.configDir })
  return Object.keys(change).length ? change : null
}

function finiteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Model options from untrusted JSON (a host's session info, the model catalog file). */
export function parseChatModelOptions(value: unknown): ChatModelOption[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.slice(0, 64).flatMap((model) => {
    if (!isRecord(model) || !isModelValue(model.value) || typeof model.displayName !== 'string') return []
    const efforts = Array.isArray(model.efforts) ? model.efforts.filter(isChatEffort) : undefined
    return [withOptional({ value: model.value, displayName: model.displayName.slice(0, 200) } as ChatModelOption, {
      description: optionalText(model.description, 500),
      resolvedModel: isModelValue(model.resolvedModel) ? model.resolvedModel : undefined,
      efforts: efforts?.length ? efforts : undefined,
      supportsAutoMode: model.supportsAutoMode === true ? true : undefined,
      supportsFast: model.supportsFast === true ? true : undefined,
    })]
  })
}

function parseContextUsage(value: unknown): ChatContextUsage | undefined {
  if (!isRecord(value) || !finiteCount(value.usedTokens) || !finiteCount(value.maxTokens) || value.maxTokens === 0) return undefined
  const categories = Array.isArray(value.categories)
    ? value.categories.slice(0, 32).flatMap((category) => (
        isRecord(category) && typeof category.name === 'string' && finiteCount(category.tokens)
          ? [{ name: category.name.slice(0, 120), tokens: category.tokens }]
          : []
      ))
    : []
  return withOptional({ usedTokens: value.usedTokens, maxTokens: value.maxTokens, autoCompact: value.autoCompact === true, categories } as ChatContextUsage, {
    autoCompactThreshold: finiteCount(value.autoCompactThreshold) ? value.autoCompactThreshold : undefined,
  })
}

function parseSessionUsage(value: unknown): ChatSessionUsage | undefined {
  if (!isRecord(value)) return undefined
  if (!finiteCount(value.inputTokens) || !finiteCount(value.outputTokens) || !finiteCount(value.totalTokens) || !finiteCount(value.updatedAt)) {
    return undefined
  }
  const optionalFields = ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'chargedCents', 'rawCostCents'] as const
  for (const field of optionalFields) {
    if (value[field] !== undefined && !finiteCount(value[field])) return undefined
  }
  return withOptional(
    {
      inputTokens: value.inputTokens,
      outputTokens: value.outputTokens,
      totalTokens: value.totalTokens,
      updatedAt: value.updatedAt,
    } as ChatSessionUsage,
    {
      cacheReadTokens: value.cacheReadTokens,
      cacheWriteTokens: value.cacheWriteTokens,
      reasoningTokens: value.reasoningTokens,
      chargedCents: value.chargedCents,
      rawCostCents: value.rawCostCents,
    },
  )
}
const PLAN_SEVERITIES = new Set<ChatPlanSeverity>(['normal', 'warning', 'critical'])

function parsePlanUsage(value: unknown): ChatPlanUsage | undefined {
  if (!isRecord(value) || !finiteCount(value.updatedAt) || !Array.isArray(value.limits)) return undefined
  const limits = value.limits.slice(0, 16).flatMap((limit): ChatPlanLimit[] => (
    isRecord(limit) && shortString(limit.kind, 64) && shortString(limit.title, 120) && finiteCount(limit.percent)
      ? [withOptional({
          kind: limit.kind,
          title: limit.title,
          percent: Math.min(100, limit.percent),
          severity: PLAN_SEVERITIES.has(limit.severity as ChatPlanSeverity) ? limit.severity as ChatPlanSeverity : 'normal',
        } as ChatPlanLimit, {
          resetsAt: finiteCount(limit.resetsAt) ? limit.resetsAt : undefined,
          reached: limit.reached === true ? true : undefined,
        })]
      : []
  ))
  if (!limits.length) return undefined
  return withOptional({ limits, updatedAt: value.updatedAt } as ChatPlanUsage, {
    plan: shortString(value.plan, 32) ? value.plan : undefined,
  })
}

const SESSION_STATUSES = new Set<ChatSessionStatus>(['starting', 'idle', 'running', 'waiting', 'closed', 'error'])

export function parseChatAnswer(value: unknown): ChatAnswer | null {
  if (!isRecord(value)) return null
  if (value.kind === 'approval') {
    if (value.decision !== 'allow' && value.decision !== 'allow_always' && value.decision !== 'deny') return null
    if (!optionalString(value.message, 4096)) return null
    return { kind: 'approval', decision: value.decision, ...(typeof value.message === 'string' ? { message: value.message } : {}) }
  }
  if (value.kind === 'question') {
    if (!isRecord(value.answers)) return null
    const answers: Record<string, string> = {}
    const entries = Object.entries(value.answers)
    if (entries.length > 16) return null
    for (const [question, answer] of entries) {
      if (question.length > 4096 || typeof answer !== 'string' || answer.length > 16_384) return null
      answers[question] = answer
    }
    return { kind: 'question', answers }
  }
  return null
}

function optionalText(value: unknown, max = MAX_TEXT): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

function withOptional<T extends object>(target: T, fields: Record<string, unknown>): T {
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) (target as Record<string, unknown>)[key] = value
  return target
}

function parseTodos(value: unknown): ChatTodo[] | null {
  if (!Array.isArray(value) || value.length > 200) return null
  return value.flatMap((todo) => {
    if (!isRecord(todo) || typeof todo.content !== 'string') return []
    const status = todo.status === 'completed' || todo.status === 'in_progress' ? todo.status : 'pending'
    return [{ content: todo.content.slice(0, 2000), status }]
  })
}

/** The most questions one request card carries; the parser drops the rest. */
export const MAX_CHAT_QUESTIONS = 16
/** The most options a question carries, and the longest question and option label it keeps. */
export const MAX_CHAT_OPTIONS = 32
export const MAX_CHAT_QUESTION_TEXT = 4096
export const MAX_CHAT_OPTION_LABEL = 500

function parseQuestions(value: unknown): ChatQuestion[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.slice(0, MAX_CHAT_QUESTIONS).flatMap((question) => {
    if (!isRecord(question) || typeof question.question !== 'string') return []
    const options = Array.isArray(question.options)
      ? question.options.slice(0, MAX_CHAT_OPTIONS).flatMap((option) => (
          isRecord(option) && typeof option.label === 'string'
            ? [withOptional({ label: option.label.slice(0, MAX_CHAT_OPTION_LABEL) } as ChatQuestionOption, { description: optionalText(option.description, 2000) })]
            : []
        ))
      : []
    const secret = question.secret === true
    return [withOptional({ question: question.question.slice(0, MAX_CHAT_QUESTION_TEXT), options: secret ? [] : options, multiSelect: question.multiSelect === true } as ChatQuestion, {
      header: optionalText(question.header, 200),
      optionsOnly: question.optionsOnly === true && options.length && !secret ? true : undefined,
      optional: question.optional === true ? true : undefined,
      secret: secret ? true : undefined,
    })]
  })
}

/** Image refs on a message or tool result; ids are content hashes, so nothing else is trusted. */
export function parseChatImageRefs(value: unknown, max = MAX_CHAT_IMAGES): ChatImageRef[] | null {
  if (!Array.isArray(value) || value.length > max) return null
  const refs: ChatImageRef[] = []
  for (const ref of value) {
    if (!isRecord(ref) || !isChatAttachmentId(ref.id) || !optionalString(ref.name, 1000)) return null
    refs.push(withOptional({ id: ref.id } as ChatImageRef, { name: typeof ref.name === 'string' ? ref.name.slice(0, 200) : undefined }))
  }
  return refs
}

/** Tool results can carry more images than a message the user sends. */
const MAX_ITEM_IMAGES = 20

function optionalImages(value: unknown): ChatImageRef[] | undefined {
  if (value === undefined) return undefined
  const refs = parseChatImageRefs(value, MAX_ITEM_IMAGES)
  return refs?.length ? refs : undefined
}

function parseChatReplyDeck(value: unknown): ChatReplyDeck | undefined {
  if (!isRecord(value)) return undefined
  const { folder, manifest, title, slides, first } = value
  if (typeof folder !== 'string' || !folder.startsWith('/') || folder.length > 4096 || /[\u0000-\u001f\u007f-\u009f]/u.test(folder) ||
    typeof manifest !== 'string' || !/^[^/\\\u0000-\u001f]{1,250}\.html$/.test(manifest) || manifest.startsWith('.') ||
    typeof title !== 'string' || !title || title.length > 200 ||
    typeof slides !== 'number' || !Number.isSafeInteger(slides) || slides < 1 || slides > 10_000) return undefined
  return withOptional({ folder, manifest, title, slides }, { first: typeof first === 'string' && first && first.length <= 200 ? first : undefined })
}

function parseChatReplyResources(value: unknown): ChatReplyResource[] | undefined {
  if (!Array.isArray(value)) return undefined
  const resources = value.slice(0, 50).flatMap((resource): ChatReplyResource[] => {
    if (!isRecord(resource) || typeof resource.ref !== 'string' || !resource.ref || resource.ref.length > 4096 ||
      typeof resource.path !== 'string' || !resource.path.startsWith('/') || resource.path.length > 4096 || /[\u0000-\u001f\u007f-\u009f]/u.test(resource.path)) return []
    const base = { ref: resource.ref, path: resource.path }
    if (resource.missing === true) return [{ ...base, missing: true }]
    if (resource.kind !== 'file' && resource.kind !== 'folder') return []
    for (const key of ['size', 'mtimeMs', 'entries', 'line'] as const) {
      const number = resource[key]
      if (number !== undefined && (typeof number !== 'number' || !Number.isFinite(number) || number < 0 ||
        (key === 'entries' && (!Number.isInteger(number) || number > 9999)) ||
        (key === 'line' && (!Number.isSafeInteger(number) || number < 1)))) return []
    }
    return [withOptional({ ...base, kind: resource.kind }, {
      size: resource.size as number | undefined, mtimeMs: resource.mtimeMs as number | undefined,
      entries: resource.entries as number | undefined, line: resource.line as number | undefined,
      deck: parseChatReplyDeck(resource.deck),
    })]
  })
  return resources.length ? resources : undefined
}

const REPLY_IMAGE_ERRORS: readonly ChatReplyImageError[] = ['missing', 'unreadable', 'unsupported', 'too_large', 'empty', 'failed']

/** A reply's images; one that doesn't parse is dropped, and the reply shows its address instead. */
function parseChatReplyImages(value: unknown): ChatReplyImage[] | undefined {
  if (!Array.isArray(value)) return undefined
  const images = value.slice(0, MAX_ITEM_IMAGES).flatMap((image): ChatReplyImage[] => {
    if (!isRecord(image) || typeof image.src !== 'string' || !image.src || image.src.length > 4096) return []
    if (isChatReplyImageId(image.id)) {
      const path = typeof image.path === 'string' && image.path.startsWith('/') && image.path.length <= 4096 && !/[\u0000-\u001f\u007f-\u009f]/u.test(image.path) ? image.path : undefined
      return [withOptional({ src: image.src, id: image.id }, { path })]
    }
    if (!REPLY_IMAGE_ERRORS.includes(image.error as ChatReplyImageError)) return []
    const path = typeof image.path === 'string' && image.path && image.path.length <= 4096 && image.path !== image.src ? image.path : undefined
    return [withOptional({ src: image.src, error: image.error as ChatReplyImageError }, { path })]
  })
  return images.length ? images : undefined
}

const REPLY_DIAGRAM_ERRORS: readonly ChatReplyDiagramError[] = ['invalid', 'too_large', 'timeout', 'failed', 'renderer_missing']
const MAX_REPLY_DIAGRAMS = 10

/** A reply's rendered diagrams; one that doesn't parse is dropped, and its fence shows as code. */
export function parseChatReplyDiagrams(value: unknown): ChatReplyDiagram[] | undefined {
  if (!Array.isArray(value)) return undefined
  const diagrams = value.slice(0, MAX_REPLY_DIAGRAMS).flatMap((diagram): ChatReplyDiagram[] => {
    if (!isRecord(diagram) || typeof diagram.hash !== 'string' || !/^[0-9a-f]{64}$/.test(diagram.hash)) return []
    if (isChatReplyImageId(diagram.id) && diagram.id.endsWith('.svg')) return [{ hash: diagram.hash, id: diagram.id }]
    if (!REPLY_DIAGRAM_ERRORS.includes(diagram.error as ChatReplyDiagramError)) return []
    const message = typeof diagram.message === 'string' && diagram.message.trim() ? diagram.message.slice(0, 2000) : undefined
    return [withOptional({ hash: diagram.hash, error: diagram.error as ChatReplyDiagramError }, { message })]
  })
  return diagrams.length ? diagrams : undefined
}

const REPLY_EMBED_ERRORS: readonly ChatReplyEmbedError[] = ['missing', 'not-embeddable', 'invalid']
export const MAX_REPLY_EMBEDS = 10
const MAX_EMBED_FRAMES = 50
/** Only the daemon's own artifact routes: an embed never points a frame anywhere else. */
const ARTIFACT_URL = /^\/redline\/artifacts\/[0-9a-f]{16}\/[^\s\\?#]*$/
/** An artifact URL a browser resolves to itself: no `.` or `..` segment, however it is encoded. */
function embedUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096 || !ARTIFACT_URL.test(value)) return false
  return value.split('/').every((part) => {
    let decoded: string
    try { decoded = decodeURIComponent(part) } catch { return false }
    return decoded !== '.' && decoded !== '..' && !decoded.includes('/') && !decoded.includes('\\')
  })
}
const embedSize = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100_000 ? value : undefined

/** A reply's embeds; one that doesn't parse is dropped, and the reply shows its address instead. */
export function parseChatReplyEmbeds(value: unknown): ChatReplyEmbed[] | undefined {
  if (!Array.isArray(value)) return undefined
  const embeds = value.slice(0, MAX_REPLY_EMBEDS).flatMap((embed): ChatReplyEmbed[] => {
    if (!isRecord(embed) || typeof embed.src !== 'string' || !embed.src || embed.src.length > 4096) return []
    if (embed.kind !== 'html' && embed.kind !== 'canvas') return []
    const path = typeof embed.path === 'string' && embed.path.startsWith('/') && embed.path.length <= 4096 && !/[\u0000-\u001f\u007f-\u009f]/u.test(embed.path) ? embed.path : undefined
    const base = withOptional({ src: embed.src, kind: embed.kind } as ChatReplyEmbed, { path })
    if (embed.error !== undefined) {
      if (!REPLY_EMBED_ERRORS.includes(embed.error as ChatReplyEmbedError)) return []
      return [{ ...base, error: embed.error as ChatReplyEmbedError }]
    }
    if (!embedUrl(embed.url)) return []
    const title = typeof embed.title === 'string' && embed.title.trim() ? embed.title.slice(0, 200) : undefined
    if (embed.kind === 'html') return [withOptional({ ...base, url: embed.url }, { title })]
    const frames = (Array.isArray(embed.frames) ? embed.frames : []).slice(0, MAX_EMBED_FRAMES).flatMap((frame): ChatReplyEmbedFrame[] => {
      if (!isRecord(frame) || typeof frame.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(frame.id) ||
        typeof frame.title !== 'string' || !embedUrl(frame.url)) return []
      return [withOptional({ id: frame.id, title: frame.title.slice(0, 200), url: frame.url } as ChatReplyEmbedFrame, { w: embedSize(frame.w), h: embedSize(frame.h) })]
    })
    return [withOptional({ ...base, url: embed.url, frames }, { title })]
  })
  return embeds.length ? embeds : undefined
}

const COMMAND_NAME = /^[\w][\w:.@-]{0,127}$/

function parseChatCommands(value: unknown): ChatCommand[] | null {
  if (!Array.isArray(value)) return null
  return value.slice(0, 1000).flatMap((command) => {
    if (!isRecord(command) || typeof command.name !== 'string' || !COMMAND_NAME.test(command.name)) return []
    if (command.kind !== 'skill' && command.kind !== 'command') return []
    const aliases = Array.isArray(command.aliases)
      ? command.aliases.filter((alias): alias is string => typeof alias === 'string' && COMMAND_NAME.test(alias)).slice(0, 8)
      : []
    return [withOptional({ name: command.name, description: optionalText(command.description, 500) ?? '', kind: command.kind } as ChatCommand, {
      argumentHint: optionalText(command.argumentHint, 200) || undefined,
      aliases: aliases.length ? aliases : undefined,
    })]
  })
}

const MAX_FILE_ENTRIES = 200

function parseFileEntries(value: unknown): ChatFileEntry[] | null {
  if (!Array.isArray(value) || value.length > MAX_FILE_ENTRIES) return null
  return value.flatMap((entry) => (
    isRecord(entry) && shortString(entry.path, 4096) && !entry.path.includes('\0') && (entry.kind === 'file' || entry.kind === 'directory')
      ? [{ path: entry.path, kind: entry.kind }]
      : []
  ))
}

/** Agent ids are task ids (`a711460f062a7b1ef`); they reach Claude in a relay prompt. */
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/

export function isAgentId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_ID.test(value)
}

const RELAY_LABEL_MAX = 200

function parseRelayTarget(value: unknown): { agentId: string; label: string } | null | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || !isAgentId(value.agentId) || typeof value.label !== 'string') return null
  return { agentId: value.agentId, label: value.label.replace(/[\r\n"]/g, ' ').slice(0, RELAY_LABEL_MAX) }
}

function isAskKeys(value: unknown): value is string | string[] {
  if (!Array.isArray(value)) return isAnswerableAskKey(value)
  // The agent's asks and as many derived from blocks.
  return value.length > 0 && value.length <= 2 * MAX_ASKS && value.every(isAnswerableAskKey) && new Set(value).size === value.length
}

/** The optional delivery fields of a send; null when one is malformed. */
export function parseChatSendOptions(value: Record<string, unknown>): ChatSendOptions | null {
  if (value.delivery !== undefined && value.delivery !== 'queue' && value.delivery !== 'steer') return null
  if (value.permissionMode !== undefined && !isChatPermissionMode(value.permissionMode)) return null
  const relayTo = parseRelayTarget(value.relayTo)
  if (relayTo === null) return null
  if (value.answersAsk !== undefined && !isAskKeys(value.answersAsk)) return null
  return withOptional({} as ChatSendOptions, { delivery: value.delivery, permissionMode: value.permissionMode, relayTo, answersAsk: value.answersAsk })
}

/** The most messages the host holds in a chat's queue. */
export const MAX_QUEUED_MESSAGES = 20
const MAX_QUEUED = MAX_QUEUED_MESSAGES

export function parseChatQueueAction(value: Record<string, unknown>): ChatQueueAction | null {
  if (value.action === 'steer_all') return { action: 'steer_all' }
  if (!shortString(value.id)) return null
  if (value.action === 'remove' || value.action === 'steer') return { action: value.action, id: value.id }
  if (value.action === 'edit' && typeof value.text === 'string' && value.text.trim() && value.text.length <= MAX_TEXT) return { action: 'edit', id: value.id, text: value.text }
  return null
}

/**
 * The queued messages that go out together, oldest first: as many as fit the
 * image limit, but always at least one. Hosts join their text with blank lines.
 */
export function takeQueueBatch(queue: readonly ChatQueuedMessage[]): { batch: ChatQueuedMessage[]; rest: ChatQueuedMessage[] } {
  let images = 0, count = 0
  for (const queued of queue) {
    const next = queued.images?.length ?? 0
    if (count && images + next > MAX_CHAT_IMAGES) break
    images += next
    count += 1
  }
  return { batch: queue.slice(0, count), rest: queue.slice(count) }
}

function parseQueue(value: unknown): ChatQueuedMessage[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.slice(0, MAX_QUEUED).flatMap((entry) => {
    if (!isRecord(entry) || !shortString(entry.id) || typeof entry.text !== 'string') return []
    return [withOptional({ id: entry.id, text: entry.text.slice(0, MAX_TEXT) } as ChatQueuedMessage, { images: optionalImages(entry.images), relayTo: parseRelayTarget(entry.relayTo) ?? undefined })]
  })
}

const SUBAGENT_STATES = new Set<ChatSubagentState>(['running', 'completed', 'failed', 'stopped'])

function optionalCount(value: unknown): number | undefined {
  return finiteCount(value) ? value : undefined
}

function parseRequestAnswer(value: unknown): ChatRequestAnswer | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind === 'cancelled') return { kind: 'cancelled', reason: optionalText(value.reason, 500) ?? 'Cancelled' }
  return parseChatAnswer(value) ?? undefined
}

/**
 * Items come from our own host process, but the socket is still an input
 * boundary: copy only known, well-typed fields (they render straight into the
 * UI), and drop malformed items rather than the batch.
 */
export function parseChatItem(value: unknown): ChatItem | null {
  if (!isRecord(value)) return null
  if (!shortString(value.id) || !shortString(value.turnId) || typeof value.kind !== 'string') return null
  if (!ITEM_STATUSES.has(value.status as ChatItemStatus)) return null
  if (typeof value.createdAt !== 'number' || typeof value.updatedAt !== 'number') return null
  if (value.parentToolUseId !== undefined && !shortString(value.parentToolUseId)) return null
  const base = withOptional(
    { id: value.id, turnId: value.turnId, status: value.status as ChatItemStatus, createdAt: value.createdAt, updatedAt: value.updatedAt },
    { parentToolUseId: value.parentToolUseId },
  )
  const isError = value.isError === true ? true : undefined
  switch (value.kind) {
    case 'user_message':
      return typeof value.text === 'string'
        ? withOptional({ ...base, kind: 'user_message' as const, text: value.text.slice(0, MAX_TEXT) }, {
            images: optionalImages(value.images),
            steered: value.steered === true ? true : undefined,
            relayTo: parseRelayTarget(value.relayTo) ?? undefined,
          })
        : null
    case 'assistant_message':
      return typeof value.text === 'string'
        ? withOptional({ ...base, kind: 'assistant_message' as const, text: value.text.slice(0, MAX_TEXT) }, { images: parseChatReplyImages(value.images), resources: parseChatReplyResources(value.resources), diagrams: parseChatReplyDiagrams(value.diagrams), embeds: parseChatReplyEmbeds(value.embeds) })
        : null
    case 'reasoning':
      return typeof value.text === 'string' ? { ...base, kind: value.kind, text: value.text.slice(0, MAX_TEXT) } : null
    case 'command':
      if (!shortString(value.toolUseId) || typeof value.command !== 'string') return null
      return withOptional({ ...base, kind: 'command' as const, toolUseId: value.toolUseId, command: value.command.slice(0, 16_384) }, {
        cwd: optionalText(value.cwd, 4096), description: optionalText(value.description, 2000), output: optionalText(value.output), isError,
      })
    case 'file_change':
      if (!shortString(value.toolUseId) || typeof value.path !== 'string' || typeof value.toolName !== 'string') return null
      if (!Number.isFinite(value.additions) || !Number.isFinite(value.deletions)) return null
      return withOptional({
        ...base, kind: 'file_change' as const, toolUseId: value.toolUseId, toolName: value.toolName.slice(0, 200), path: value.path.slice(0, 4096),
        additions: value.additions as number, deletions: value.deletions as number,
      }, { patch: optionalText(value.patch), output: optionalText(value.output), isError })
    case 'tool':
      if (!shortString(value.toolUseId) || typeof value.toolName !== 'string' || typeof value.title !== 'string') return null
      return withOptional({ ...base, kind: 'tool' as const, toolUseId: value.toolUseId, toolName: value.toolName.slice(0, 200), title: value.title.slice(0, 4096) }, {
        detail: optionalText(value.detail), output: optionalText(value.output), isError, images: optionalImages(value.images),
      })
    case 'todo_list': {
      const todos = parseTodos(value.todos)
      return todos ? { ...base, kind: 'todo_list', todos } : null
    }
    case 'request':
      if (!shortString(value.requestId) || (value.requestKind !== 'approval' && value.requestKind !== 'question')) return null
      if (typeof value.title !== 'string' || typeof value.toolName !== 'string') return null
      return withOptional({
        ...base, kind: 'request' as const, requestId: value.requestId, requestKind: value.requestKind as 'approval' | 'question', toolName: value.toolName.slice(0, 200), title: value.title.slice(0, 1000),
      }, {
        detail: optionalText(value.detail, 16_384), reason: optionalText(value.reason, 1000), noAlwaysAllow: value.noAlwaysAllow === true ? true : undefined,
        alwaysAllowLabel: value.noAlwaysAllow === true ? undefined : optionalText(value.alwaysAllowLabel, 200),
        url: optionalWebLink(value.url), questions: parseQuestions(value.questions), answer: parseRequestAnswer(value.answer),
      })
    case 'notice':
      return (value.level === 'info' || value.level === 'error') && typeof value.text === 'string'
        ? { ...base, kind: 'notice', level: value.level, text: value.text.slice(0, 16_384) }
        : null
    case 'plan':
      return shortString(value.toolUseId) && typeof value.text === 'string'
        ? { ...base, kind: 'plan', toolUseId: value.toolUseId, text: value.text.slice(0, MAX_TEXT) }
        : null
    case 'subagent':
      if (!shortString(value.toolUseId) || typeof value.description !== 'string' || !SUBAGENT_STATES.has(value.state as ChatSubagentState)) return null
      return withOptional({
        ...base, kind: 'subagent' as const, toolUseId: value.toolUseId, description: value.description.slice(0, 500), state: value.state as ChatSubagentState,
      }, {
        subagentType: optionalText(value.subagentType, 200),
        agentId: isAgentId(value.agentId) ? value.agentId : undefined,
        prompt: optionalText(value.prompt, 16_384),
        background: value.background === true ? true : undefined,
        shell: value.shell === true ? true : undefined,
        toolUses: optionalCount(value.toolUses),
        durationMs: optionalCount(value.durationMs),
        totalTokens: optionalCount(value.totalTokens),
        lastToolName: optionalText(value.lastToolName, 200),
        summary: optionalText(value.summary, 4000),
        output: optionalText(value.output),
      })
    default:
      return null
  }
}

/** An http(s) link of at most 2048 characters, else undefined. */
function optionalWebLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try { return ['http:', 'https:'].includes(new URL(value).protocol) ? value : undefined } catch { return undefined }
}

function parseChatLogin(value: unknown): ChatLogin | undefined {
  if (!isRecord(value) || (value.state !== 'required' && value.state !== 'pending')) return undefined
  let url: string | undefined
  if (typeof value.url === 'string' && value.url.length <= 2048) {
    try { if (new URL(value.url).protocol === 'https:') url = value.url } catch { /* Drop invalid URLs. */ }
  }
  return { state: value.state, ...(typeof value.reason === 'string' ? { reason: value.reason.slice(0, 500) } : {}), ...(url ? { url } : {}) }
}

function parseChatCloud(value: unknown): ChatSessionInfo['cloud'] {
  if (!isRecord(value) || value.provider !== 'cursor' || !shortString(value.repoUrl, 4096)) return undefined
  const repoUrl = value.repoUrl
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/.test(repoUrl) || repoUrl !== repoUrl.trim() || repoUrl.endsWith('.git') || /\/(?:\.|\.\.)$/.test(repoUrl)) return undefined
  const ref = (value: unknown) => shortString(value, 200) && /^[A-Za-z0-9._/-]{1,200}$/.test(value) && value === value.trim() && !value.startsWith('-') && !value.includes('..') ? value : undefined
  let prUrl: string | undefined
  if (shortString(value.prUrl, 4096) && /^https:\/\//i.test(value.prUrl) && !/[\s\\\u0000-\u001f\u007f]/.test(value.prUrl)) {
    try {
      const url = new URL(value.prUrl)
      if (url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password && !url.port) prUrl = value.prUrl
    } catch { /* Drop invalid links. */ }
  }
  const webUrl = shortString(value.webUrl, 4096) && /^https:\/\/cursor\.com\/agents\/bc-[A-Za-z0-9][A-Za-z0-9-]*$/.test(value.webUrl) && value.webUrl === value.webUrl.trim() ? value.webUrl : undefined
  return withOptional({ provider: 'cursor', repoUrl } as NonNullable<ChatSessionInfo['cloud']>, { environment: isCursorEnvironmentName(value.environment) ? value.environment : undefined, startingRef: ref(value.startingRef), branch: ref(value.branch), prUrl, webUrl })
}

export function parseChatSessionInfo(value: unknown): ChatSessionInfo | null {
  if (!isRecord(value)) return null
  if (!isChatKey(value.paneId) || !isChatProvider(value.provider) || typeof value.cwd !== 'string') return null
  if (!SESSION_STATUSES.has(value.status as ChatSessionStatus)) return null
  if (typeof value.hostPid !== 'number' || typeof value.hostVersion !== 'number') return null
  for (const key of ['sessionId', 'model', 'permissionMode', 'configDir', 'error', 'hostBuild', 'title', 'resumeCommand'] as const) {
    if (!optionalString(value[key], 4096)) return null
  }
  if (value.codexHome !== undefined && !isCodexHomePath(value.codexHome)) return null
  if (value.selectedModel !== undefined && !isModelValue(value.selectedModel)) return null
  if (value.effort !== undefined && !isChatEffort(value.effort)) return null
  const aside = value.aside === undefined ? undefined : parseChatAsideInfo(value.aside)
  if (value.aside !== undefined && (!aside || value.paneId !== asideKey(aside.parentPaneId, aside.id))) return null
  if (parseAsideKey(value.paneId) && !aside) return null
  const login = parseChatLogin(value.login)
  const models = parseChatModelOptions(value.models)
  const contextUsage = parseContextUsage(value.contextUsage)
  const sessionUsage = parseSessionUsage(value.sessionUsage)
  const planUsage = parsePlanUsage(value.planUsage)
  const queue = parseQueue(value.queue)
  const cloud = parseChatCloud(value.cloud)
  return {
    ...(aside ? { aside } : {}),
    paneId: value.paneId,
    ...(cloud ? { cloud } : {}),
    provider: value.provider,
    cwd: value.cwd,
    status: value.status as ChatSessionStatus,
    hostPid: value.hostPid,
    hostVersion: value.hostVersion,
    ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
    ...(typeof value.model === 'string' ? { model: value.model } : {}),
    ...(typeof value.permissionMode === 'string' ? { permissionMode: value.permissionMode } : {}),
    ...(typeof value.configDir === 'string' ? { configDir: value.configDir } : {}),
    ...(isCodexHomePath(value.codexHome) ? { codexHome: value.codexHome } : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
    ...(typeof value.hostBuild === 'string' ? { hostBuild: value.hostBuild } : {}),
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(typeof value.resumeCommand === 'string' ? { resumeCommand: value.resumeCommand } : {}),
    ...(typeof value.selectedModel === 'string' ? { selectedModel: value.selectedModel } : {}),
    ...(isChatEffort(value.effort) ? { effort: value.effort } : {}),
    ...(value.fast === true ? { fast: true } : {}),
    ...(value.bypassAllowed === true ? { bypassAllowed: true } : {}),
    ...(typeof value.sandboxed === 'boolean' ? { sandboxed: value.sandboxed } : {}),
    ...(login ? { login } : {}),
    ...(models ? { models } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(sessionUsage ? { sessionUsage } : {}),
    ...(planUsage ? { planUsage } : {}),
    ...(queue?.length ? { queue } : {}),
    ...(isChatPermissionMode(value.prePlanPermissionMode) ? { prePlanPermissionMode: value.prePlanPermissionMode } : {}),
    ...(CLAUDE_CODE_SWITCHES.has(value.claudeCodeSwitch as ChatClaudeCodeSwitch) ? { claudeCodeSwitch: value.claudeCodeSwitch as ChatClaudeCodeSwitch } : {}),
    ...(isConfigDirPath(value.profileSwitch) ? { profileSwitch: value.profileSwitch } : {}),
  }
}

function parseItems(value: unknown): ChatItem[] | null {
  if (!Array.isArray(value)) return null
  // Keep the newest items rather than refusing a long conversation outright.
  return value.slice(-5000).map(parseChatItem).filter((item): item is ChatItem => item !== null)
}

export function parseHostMessage(value: unknown): HostToDaemonMessage | null {
  if (!isRecord(value)) return null
  switch (value.type) {
    case 'aside_result': {
      const result = parseChatAsideResult(value)
      return isPaneId(value.paneId) && shortString(value.requestId) && result
        ? { type: 'aside_result', paneId: value.paneId, requestId: value.requestId, ...result } : null
    }
    case 'asides': {
      const asides = parseChatAsideRecords(value.asides)
      return isPaneId(value.paneId) && asides && optionalString(value.error, 4096)
        ? { type: 'asides', paneId: value.paneId, asides, ...(typeof value.error === 'string' ? { error: value.error } : {}) } : null
    }
    case 'hello':
      if (!shortString(value.hostId) || typeof value.version !== 'number' || typeof value.pid !== 'number') return null
      if (value.mode !== 'pane' && value.mode !== 'shared') return null
      return { type: 'hello', hostId: value.hostId, version: value.version, mode: value.mode, pid: value.pid }
    case 'session_snapshot': {
      const session = parseChatSessionInfo(value.session)
      const items = parseItems(value.items)
      return session && items ? { type: 'session_snapshot', session, items } : null
    }
    case 'session_update': {
      const session = parseChatSessionInfo(value.session)
      return session ? { type: 'session_update', session } : null
    }
    case 'items': {
      const items = parseItems(value.items)
      return isChatKey(value.paneId) && items ? { type: 'items', paneId: value.paneId, items, ...(value.replace === true ? { replace: true } : {}) } : null
    }
    case 'session_closed':
      return isChatKey(value.paneId) ? { type: 'session_closed', paneId: value.paneId } : null
    case 'answer_refused':
      return isChatKey(value.paneId) && shortString(value.chatRequestId) ? { type: 'answer_refused', paneId: value.paneId, chatRequestId: value.chatRequestId } : null
    case 'commands': {
      const commands = parseChatCommands(value.commands)
      return isChatKey(value.paneId) && commands ? { type: 'commands', paneId: value.paneId, commands } : null
    }
    case 'file_search_result': {
      const entries = parseFileEntries(value.entries)
      if (!isChatKey(value.paneId) || !shortString(value.requestId) || !entries) return null
      return withOptional({ type: 'file_search_result' as const, paneId: value.paneId, requestId: value.requestId, entries, truncated: value.truncated === true }, {
        error: optionalText(value.error, 1000),
      })
    }
    case 'subagent_transcript_result': {
      const items = parseItems(value.items)
      if (!isChatKey(value.paneId) || !shortString(value.requestId) || !items) return null
      return withOptional({ type: 'subagent_transcript_result' as const, paneId: value.paneId, requestId: value.requestId, items }, {
        error: optionalText(value.error, 1000),
      })
    }
    case 'mcp_result': {
      const result = parseChatMcpResult(value)
      if (!isChatKey(value.paneId) || !shortString(value.requestId) || !result) return null
      return { type: 'mcp_result', paneId: value.paneId, requestId: value.requestId, ...result }
    }
    case 'handoff': {
      const queue = parseQueue(value.queue)
      const flags = Array.isArray(value.returnFlags) && value.returnFlags.length <= 64 && value.returnFlags.every((flag) => typeof flag === 'string' && flag.length <= 4096 && !flag.includes('\0'))
        ? value.returnFlags as string[]
        : null
      if (!isChatKey(value.paneId) || !shortString(value.sessionId) || !shortString(value.cwd, 4096) || !queue || !flags) return null
      if (value.provider !== undefined && !isChatProvider(value.provider)) return null
      return withOptional({ type: 'handoff' as const, paneId: value.paneId, sessionId: value.sessionId, cwd: value.cwd, queue, returnFlags: flags }, {
        provider: value.provider as ChatProvider | undefined,
      })
    }
    default:
      return null
  }
}

export function parseDaemonMessage(value: unknown): DaemonToHostMessage | null {
  if (!isRecord(value)) return null
  switch (value.type) {
    case 'aside': {
      const action = parseChatAsideAction(value.action)
      return isPaneId(value.paneId) && shortString(value.requestId) && action
        ? { type: 'aside', paneId: value.paneId, requestId: value.requestId, action } : null
    }
    case 'welcome':
      return typeof value.version === 'number' ? { type: 'welcome', version: value.version } : null
    case 'send': {
      if (!isChatKey(value.paneId) || typeof value.text !== 'string' || value.text.length > MAX_TEXT || !shortString(value.requestId)) return null
      const images = value.images === undefined ? [] : parseChatImageRefs(value.images)
      const options = parseChatSendOptions(value)
      if (!images || !options) return null
      return withOptional({ type: 'send' as const, paneId: value.paneId, text: value.text, requestId: value.requestId, ...options }, { images: images.length ? images : undefined })
    }
    case 'queue': {
      const action = parseChatQueueAction(value)
      return isChatKey(value.paneId) && action && shortString(value.requestId) ? { type: 'queue', paneId: value.paneId, requestId: value.requestId, ...action } : null
    }
    case 'task':
      return isChatKey(value.paneId) && (value.action === 'stop' || value.action === 'background') && isAgentId(value.agentId) && shortString(value.toolUseId) && shortString(value.requestId)
        ? { type: 'task', paneId: value.paneId, action: value.action, agentId: value.agentId, toolUseId: value.toolUseId, requestId: value.requestId }
        : null
    case 'subagent_transcript':
      return isChatKey(value.paneId) && isAgentId(value.agentId) && shortString(value.requestId)
        ? { type: 'subagent_transcript', paneId: value.paneId, agentId: value.agentId, requestId: value.requestId }
        : null
    case 'mcp': {
      const request = parseChatMcpRequest(value.request)
      return isChatKey(value.paneId) && request && shortString(value.requestId)
        ? { type: 'mcp', paneId: value.paneId, request, requestId: value.requestId }
        : null
    }
    case 'file_search':
      return isChatKey(value.paneId) && typeof value.query === 'string' && value.query.length <= MAX_FILE_QUERY && shortString(value.requestId)
        ? { type: 'file_search', paneId: value.paneId, query: value.query, requestId: value.requestId }
        : null
    case 'interrupt': {
      const dropQueued = parseQueueIds(value.dropQueued)
      return isChatKey(value.paneId) && shortString(value.requestId) && dropQueued !== null
        ? withOptional({ type: 'interrupt' as const, paneId: value.paneId, requestId: value.requestId }, { dropQueued })
        : null
    }
    case 'restart':
      return isChatKey(value.paneId) && shortString(value.requestId)
        ? { type: 'restart', paneId: value.paneId, requestId: value.requestId }
        : null
    case 'configure': {
      const settings = parseChatSettingsChange(value.settings)
      return isChatKey(value.paneId) && settings && shortString(value.requestId)
        ? { type: 'configure', paneId: value.paneId, settings, requestId: value.requestId }
        : null
    }
    case 'switch':
      return isChatKey(value.paneId) && isChatSwitchAction(value.action) && shortString(value.requestId)
        ? { type: 'switch', paneId: value.paneId, action: value.action, requestId: value.requestId }
        : null
    case 'handoff_saved':
      return isChatKey(value.paneId) && typeof value.ok === 'boolean'
        ? withOptional({ type: 'handoff_saved' as const, paneId: value.paneId, ok: value.ok }, { error: optionalText(value.error, 1000) })
        : null
    case 'plan_usage': {
      const usage = parsePlanUsage(value.usage)
      return isChatKey(value.paneId) && usage ? { type: 'plan_usage', paneId: value.paneId, usage } : null
    }
    case 'answer': {
      const answer = parseChatAnswer(value.answer)
      return isChatKey(value.paneId) && shortString(value.chatRequestId) && answer && shortString(value.requestId)
        ? { type: 'answer', paneId: value.paneId, chatRequestId: value.chatRequestId, answer, requestId: value.requestId }
        : null
    }
    default:
      return null
  }
}

/** Queued message ids a client names; undefined when absent, null when malformed. */
export function parseQueueIds(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_QUEUED || !value.every((id) => shortString(id))) return null
  return value as string[]
}

export const MAX_CHAT_ITEMS = 2000

/** Upserts items by id, keeping first-seen order. Returns a new array. */
export function mergeChatItems(current: readonly ChatItem[], updates: readonly ChatItem[], limit = MAX_CHAT_ITEMS): ChatItem[] {
  if (updates.length === 0) return current as ChatItem[]
  const next = current.slice()
  const index = new Map(next.map((item, position) => [item.id, position]))
  for (const item of updates) {
    const position = index.get(item.id)
    if (position === undefined) {
      index.set(item.id, next.length)
      next.push(item)
    } else {
      next[position] = item
    }
  }
  return next.length > limit ? next.slice(next.length - limit) : next
}


export function isChatAsideMode(value: unknown): value is ChatAsideMode {
  return value === 'read-only' || value === 'inherit'
}
function isAsideId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9]{8}$/.test(value)
}
function parseForkPoint(value: unknown): ChatForkPoint | null {
  if (!isRecord(value) || !shortString(value.sessionId) || !optionalString(value.at, MAX_ID) || value.at === '' || !optionalString(value.itemId, MAX_ID) || value.itemId === '') return null
  return { sessionId: value.sessionId, ...(typeof value.at === 'string' ? { at: value.at } : {}), ...(typeof value.itemId === 'string' ? { itemId: value.itemId } : {}) }
}
export function parseChatAsideInfo(value: unknown): ChatAsideInfo | null {
  if (!isRecord(value) || !isPaneId(value.parentPaneId) || !isAsideId(value.id)
    || !shortString(value.title, 60) || !isChatAsideMode(value.mode)
    || (value.method !== 'fork' && value.method !== 'brief') || typeof value.readOnlyEnforced !== 'boolean'
    || (value.ephemeral !== undefined && value.ephemeral !== true)
    || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt) || value.createdAt < 0) return null
  const forkedFrom = parseForkPoint(value.forkedFrom)
  return forkedFrom ? { parentPaneId: value.parentPaneId, id: value.id, title: value.title, mode: value.mode,
    method: value.method, readOnlyEnforced: value.readOnlyEnforced, forkedFrom, createdAt: value.createdAt, ...(value.ephemeral === true ? { ephemeral: true } : {}) } : null
}
export function parseChatAsideRecord(value: unknown): ChatAsideRecord | null {
  if (!isRecord(value)) return null
  const info = parseChatAsideInfo({ ...value, parentPaneId: '%0' })
  if (!info || !['open', 'closed', 'discarded', 'promoted'].includes(value.status as string)
    || !optionalString(value.lastError, 4096)
    || !optionalString(value.sessionId, MAX_ID) || value.sessionId === ''
    || (value.closedAt !== undefined && (typeof value.closedAt !== 'number' || !Number.isFinite(value.closedAt) || value.closedAt < info.createdAt))) return null
  const { parentPaneId: _parent, ...fields } = info
  return { ...fields, status: value.status as ChatAsideRecord['status'], ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
    ...(typeof value.closedAt === 'number' ? { closedAt: value.closedAt } : {}),
    ...(typeof value.lastError === 'string' ? { lastError: value.lastError } : {}) }
}
export function parseChatAsideRecords(value: unknown): ChatAsideRecord[] | null {
  if (!Array.isArray(value)) return null
  const records = value.map(parseChatAsideRecord)
  if (records.some((record) => record === null)) return null
  const result = records as ChatAsideRecord[]
  // Crashed asides keep open records; the host caps live sessions, not saved tabs.
  if (new Set(result.map((record) => record.id)).size !== result.length) return null
  return result
}
export function parseChatAsideResult(value: unknown): ChatAsideResult | null {
  if (!isRecord(value) || typeof value.ok !== 'boolean' || (value.asideId !== undefined && !isAsideId(value.asideId))
    || !optionalString(value.error, 4096) || (value.promotedPaneId !== undefined && !isPaneId(value.promotedPaneId))) return null
  return { ok: value.ok, ...(typeof value.asideId === 'string' ? { asideId: value.asideId } : {}), ...(typeof value.promotedPaneId === 'string' ? { promotedPaneId: value.promotedPaneId } : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}) }
}
export function parseChatAsideAction(value: unknown): ChatAsideAction | null {
  if (!isRecord(value)) return null
  if (value.action === 'open') {
    const images = value.images === undefined ? undefined : parseChatImageRefs(value.images)
    if (typeof value.text !== 'string' || value.text.length > MAX_TEXT || value.text.includes('\0') || images === null
      || !optionalString(value.at, MAX_ID) || value.at === '' || (value.ephemeral !== undefined && value.ephemeral !== true)
      || (!value.text.trim() && !images?.length) || (value.mode !== undefined && !isChatAsideMode(value.mode))) return null
    return { action: 'open', text: value.text, ...(images ? { images } : {}), ...(isChatAsideMode(value.mode) ? { mode: value.mode } : {}), ...(typeof value.at === 'string' ? { at: value.at } : {}), ...(value.ephemeral === true ? { ephemeral: true } : {}) }
  }
  if (!isAsideId(value.asideId)) return null
  if (value.action === 'mode') return isChatAsideMode(value.mode) ? { action: 'mode', asideId: value.asideId, mode: value.mode } : null
  return value.action === 'close' || value.action === 'reopen' || value.action === 'refork' || value.action === 'keep' || value.action === 'discard' || value.action === 'promote'
    ? { action: value.action, asideId: value.asideId } : null
}
