import { useHost } from '../HostContext'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react'
import { Archive, ArrowUp, CheckSquare, Circle, CircleDot, Paperclip, Square, SquareCheckBig, X, Rabbit } from 'lucide-react'
import {
  asideReportText,
  type AsideReport,
  CHAT_IMAGE_TYPES,
  CHAT_VIDEO_TYPES,
  MAX_CHAT_VIDEO_BYTES,
  MAX_CHAT_IMAGES,
  chatImageUrl,
  chatPlanTitle,
  hostTakesInput,
  hostTakesSettings,
  hostTakesSteerAll,
  hostTakesTurnFlow,
  hostTakesVideos,
  isChatVideoId,
  type ChatAnswer,
  type ChatCarriedDraft,
  type ChatCommand,
  type ChatFileSearchResult,
  type ChatImageRef,
  type ChatItem,
  type ChatModelOption,
  type ChatProvider,
  type ChatQuestion,
  type ChatQueueAction,
  type ChatSendOptions,
  type ChatSessionInfo,
  type ChatSessionPermissionMode,
  type ChatSettingsChange,
  providerTuiLabel,
  takesReadOnlyAsides,
} from '../../shared/agent-chat'
import { prepareImage, type PreparedImage } from './attachImages'
import { ImageViewer, Thumbnail, type ViewableImage } from './ChatImages'
import { cn } from './cn'
import { ReplyInput, type ReplyField } from './ReplyInput'
import { insertReply, replyParts, replyPrompt } from './replyText'
import { handleLineKey } from './composerKeys'
import { ComposerMenu, type ComposerMenuGroup, type ComposerMenuItem } from './ComposerMenu'
import type { ClaudeProfile } from '../../shared/tmux-create'
import { ContextMeter, ModelPicker, PermissionPicker, PlanUsageMeter, ProfilePicker, SessionUsageBadge, profileFolderName, type ChatHandoffTarget } from './ComposerControls'
import { usePlanUsage } from './planUsage'
import { implementPermissionMode } from './turnFlow'
import { ImplementButton, PlanReadyBanner, QueuedMessages, RelayChip } from './ComposerFlow'
import {
  detectTrigger,
  fastModeAvailable,
  fastModeOn,
  filterCommands,
  fitAttachments,
  mentionText,
  modelMenuAvailable,
  moveCommandToStart,
  providerLabel,
  replaceRange,
  type ComposerTrigger,
} from '../../shared/chat-composer'
import { filterPullRequests, pullRequestText, useTriggerState, type PullRequestOption } from './composerTriggers'
import { StashMenu } from './StashMenu'
import { useNow } from './Subagents'
import { shortPath, type PlanItem } from '../../shared/chat-timeline'
import type { LinearChipIssue } from '../../shared/rich-links'
import { Button } from './ui/button'
import { useComposerStash, type StashedDraft } from './useComposerStash'
import { CHAT_SEND_REFUSAL_MS, loadDraft, saveDraft } from './draftStore'
import type { AsideReportDraft } from './AsideReport'

/** What the composer asks of the app for `@`, `#` and images. */
export interface ChatInputServices {
  searchFiles: (query: string) => Promise<ChatFileSearchResult>
  /** Open pull requests in the chat's repository. */
  pullRequests: () => Promise<PullRequestOption[]>
  uploadImage: (image: PreparedImage) => Promise<ChatImageRef>
  /** Uploads a video as it is; absent where the app can't. */
  uploadVideo?: (file: File, signal?: AbortSignal) => Promise<ChatImageRef>
  /** The Linear issue a reply links to, for its chip; absent where the app can't look one up. */
  linearIssue?: (url: string) => Promise<LinearChipIssue | null>
  /** The Claude profiles a chat can move to; absent where the app can't list them. */
  claudeProfiles?: () => Promise<ClaudeProfile[]>
}

/** Sends the daemon refused, named by the request ids `onSend` returned. */
export interface ChatSendError {
  /** The latest refusal's reason. */
  message: string
  /** Every refusal since the error was last cleared, so two that land together each restore. */
  refused: { requestId: string; code?: string }[]
}

/** How long the app matches a refusal to its send; the composer keeps a sent draft as long. */
export { CHAT_SEND_REFUSAL_MS } from './draftStore'

type RequestItem = Extract<ChatItem, { kind: 'request' }>
type TodoItem = Extract<ChatItem, { kind: 'todo_list' }>

// Approval panel, after t3code's ComposerPendingApprovalPanel/Actions.
function ApprovalPanel({ request, pendingCount, cwd, disabled, onAnswer }: { request: RequestItem; pendingCount: number; cwd: string; disabled: boolean; onAnswer: (answer: ChatAnswer) => void }) {
  const { url } = request
  // A link request (an MCP sign-in) shows its link on its own, not again in the detail.
  const detail = url ? request.detail?.split('\n').filter((line) => line !== url).join('\n') : request.detail
  return (
    <div className="flex flex-col gap-2 border-b border-border bg-warning-surface px-3 py-2.5" role="group" aria-label={request.title}>
      <div className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
        <span className="shrink-0 font-semibold uppercase tracking-wide text-warning">{request.title}</span>
        {pendingCount > 1 ? <span className="ml-auto shrink-0 tabular-nums">1/{pendingCount}</span> : null}
      </div>
      {request.reason ? <p className="text-xs text-foreground">{shortPath(request.reason, cwd)}</p> : null}
      {detail ? (
        <code className="block max-h-24 w-full min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs text-foreground">
          {shortPath(detail, cwd)}
        </code>
      ) : null}
      {url ? <a className="block min-w-0 truncate text-xs text-primary underline" href={url} target="_blank" rel="noopener noreferrer" title={url}>{url}</a> : null}
      <div className="flex flex-wrap gap-1.5">
        {url
          ? <Button size="xs" disabled={disabled} onClick={() => { window.open(url, '_blank', 'noopener,noreferrer'); onAnswer({ kind: 'approval', decision: 'allow' }) }}>Open link</Button>
          : <Button size="xs" disabled={disabled} onClick={() => onAnswer({ kind: 'approval', decision: 'allow' })}>Allow once</Button>}
        {request.noAlwaysAllow ? null : <Button size="xs" variant="outline" disabled={disabled} onClick={() => onAnswer({ kind: 'approval', decision: 'allow_always' })}>{request.alwaysAllowLabel ?? 'Always allow'}</Button>}
        <Button size="xs" variant="destructive-outline" disabled={disabled} onClick={() => onAnswer({ kind: 'approval', decision: 'deny' })}>Deny</Button>
      </div>
    </div>
  )
}

// AskUserQuestion, after t3code's ComposerPendingUserInputPanel.
function QuestionPanel({ request, provider, disabled, onAnswer }: { request: RequestItem; provider: string; disabled: boolean; onAnswer: (answer: ChatAnswer) => void }) {
  const questions = request.questions ?? []
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [other, setOther] = useState<Record<string, string>>({})
  const toggle = (question: string, label: string, multi: boolean) => {
    setSelected((current) => {
      const chosen = current[question] ?? []
      const next = multi ? (chosen.includes(label) ? chosen.filter((value) => value !== label) : [...chosen, label]) : [label]
      return { ...current, [question]: next }
    })
  }
  const answerFor = ({ question, secret }: ChatQuestion) => {
    // A secret is sent exactly as typed.
    const typed = secret ? other[question] : other[question]?.trim()
    return typed || (selected[question] ?? []).join(', ')
  }
  const complete = questions.every((question) => question.optional || answerFor(question))
  return (
    <div className="flex max-h-[50vh] flex-col gap-3 overflow-y-auto border-b border-border bg-warning-surface px-3 py-2.5" role="group" aria-label={`${provider} is asking`}>
      {/* An MCP server's form names the server. */}
      <span className="text-2xs font-semibold uppercase tracking-wide text-warning">{request.title || `${provider} is asking`}</span>
      {request.detail ? <p className="whitespace-pre-wrap break-words text-sm text-foreground">{request.detail}</p> : null}
      {questions.map((question) => {
        const chosen = selected[question.question] ?? []
        return (
          <fieldset key={question.question} className="flex min-w-0 flex-col gap-1.5">
            <legend className="mb-1 text-sm text-foreground">
              {question.header ? <span className="mr-1.5 rounded-sm bg-secondary px-1 py-0.5 text-2xs text-muted-foreground">{question.header}</span> : null}
              {question.question}
            </legend>
            {question.options.map((option) => {
              const active = chosen.includes(option.label)
              const Icon = question.multiSelect ? (active ? SquareCheckBig : Square) : active ? CircleDot : Circle
              return (
                <button
                  key={option.label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggle(question.question, option.label, question.multiSelect)}
                  className={cn(
                    'flex w-full items-start gap-2 rounded-md border bg-popover px-2.5 py-1.5 text-left text-sm',
                    active ? 'border-primary text-foreground' : 'border-border text-secondary-label hover:bg-accent',
                  )}
                >
                  <Icon className={cn('mt-0.5 size-3.5 shrink-0', active ? 'text-primary' : 'text-icon-muted')} aria-hidden="true" />
                  <span className="min-w-0">
                    {option.label}
                    {option.description ? <span className="block text-xs text-muted-foreground">{option.description}</span> : null}
                  </span>
                </button>
              )
            })}
            {question.optionsOnly ? null : (
              <input
                className="h-7 rounded-md border border-input bg-background px-2 text-sm text-foreground placeholder:text-muted-foreground"
                // A secret is masked and kept only until it is sent.
                {...(question.secret ? { type: 'password', autoComplete: 'off', 'aria-label': question.question } : {})}
                placeholder={question.options.length ? 'Or type an answer' : question.optional ? 'Type an answer (optional)' : 'Type an answer'}
                value={other[question.question] ?? ''}
                onChange={(event) => setOther((current) => ({ ...current, [question.question]: event.target.value }))}
              />
            )}
          </fieldset>
        )
      })}
      <div className="flex gap-1.5">
        <Button size="xs" disabled={disabled || !complete} onClick={() => onAnswer({ kind: 'question', answers: Object.fromEntries(questions.map((question) => [question.question, answerFor(question)])) })}>
          Answer
        </Button>
      </div>
    </div>
  )
}

function TodoChip({ todos }: { todos: TodoItem }) {
  const [open, setOpen] = useState(false)
  const done = todos.todos.filter((todo) => todo.status === 'completed').length
  return (
    <span className="relative">
      <Button size="xs" variant="ghost-muted" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <CheckSquare aria-hidden="true" />
        {done}/{todos.todos.length} tasks
      </Button>
      {open ? (
        <ul className="absolute bottom-8 left-0 z-10 flex w-72 flex-col gap-1 rounded-lg border border-border bg-popover p-2 text-sm shadow-lg">
          {todos.todos.map((todo, index) => (
            <li key={index} className={cn('flex items-start gap-1.5', todo.status === 'completed' ? 'text-muted-foreground line-through' : todo.status === 'in_progress' ? 'text-foreground' : 'text-secondary-label')}>
              {todo.status === 'completed' ? <SquareCheckBig className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" /> : <Square className={cn('mt-0.5 size-3.5 shrink-0', todo.status === 'in_progress' ? 'text-primary' : 'text-icon-muted')} aria-hidden="true" />}
              <span className="min-w-0">{todo.content}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </span>
  )
}

/** A file the composer attaches as a video: by type, or by name when Finder gives none. */
const isVideoFile = (file: File) => file.type.startsWith('video/') || /\.(mov|mp4|m4v|webm)$/i.test(file.name)

type Attachment = { key: string; name: string; previewUrl: string; ref?: ChatImageRef; video?: boolean }

const isVideoAttachment = (attachment: Attachment) => attachment.video ?? (attachment.ref ? isChatVideoId(attachment.ref.id) : false)

const uploadedRefs = (attachments: Attachment[]) => attachments.flatMap((attachment) => (attachment.ref ? [attachment.ref] : []))

/** A saved draft's images, previewed from the daemon's copies. */
const savedAttachments = (refs: ChatImageRef[]): Attachment[] => refs.map((ref, index) => ({
  key: `saved-${index}-${ref.id}`,
  name: ref.name ?? 'image',
  previewUrl: chatImageUrl(ref.id),
  ref,
}))

/** The draft a switch to Claude Code carries across: text and uploaded images. */
export type ChatDraft = { text: string; images: ChatImageRef[] }

/**
 * Carried drafts this page already put in a composer, with how many of their
 * images, so a remount before the daemon clears one doesn't add it twice.
 */
const takenCarries = new Map<string, number>()

const FILE_SEARCH_DEBOUNCE_MS = 80
const PR_CACHE_MS = 60_000
/** A failed load is retried sooner (e.g. once the branch is pushed). */
const PR_ERROR_CACHE_MS = 5_000

/** `@` results for the trigger's query; stale answers are dropped. */
function useFileSearch(trigger: ComposerTrigger | null, services: ChatInputServices | undefined, enabled: boolean) {
  const query = trigger?.kind === 'mention' && enabled ? trigger.query : null
  const [state, setState] = useState<{ query: string; result: ChatFileSearchResult } | null>(null)
  useEffect(() => {
    if (query === null || !services) return
    let current = true
    const timer = setTimeout(() => {
      services.searchFiles(query).then(
        (result) => { if (current) setState({ query, result }) },
        (error: unknown) => { if (current) setState({ query, result: { entries: [], truncated: false, error: error instanceof Error ? error.message : 'File search failed' } }) },
      )
    }, FILE_SEARCH_DEBOUNCE_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, services])
  // Keep showing the last answer while the next one loads, so the list doesn't flicker.
  return { result: state?.result ?? null, loading: query !== null && state?.query !== query }
}

/** Open pull requests, loaded when `#` opens and reused for a minute. */
function usePullRequests(open: boolean, services: ChatInputServices | undefined) {
  const [state, setState] = useState<{ at: number; prs: PullRequestOption[]; error?: string } | null>(null)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    if (!open || !services || loading || (state && Date.now() - state.at < (state.error ? PR_ERROR_CACHE_MS : PR_CACHE_MS))) return
    setLoading(true)
    services.pullRequests().then(
      (prs) => setState({ at: Date.now(), prs }),
      (error: unknown) => setState({ at: Date.now(), prs: [], error: error instanceof Error ? error.message : 'Pull requests failed to load' }),
    ).finally(() => setLoading(false))
  }, [open, services, loading, state])
  return { prs: state?.prs ?? [], error: state?.error, loading: loading && !state }
}

const MENU_LABELS: Record<ComposerTrigger['kind'], string> = { slash: 'Commands and skills', mention: 'Files and folders', pr: 'Pull requests' }

function menuGroups(
  trigger: ComposerTrigger,
  session: ChatSessionInfo,
  commands: readonly ChatCommand[] | undefined,
  files: { result: ChatFileSearchResult | null; loading: boolean },
  asides: boolean,
  newAside: boolean,
  prs: { prs: PullRequestOption[]; error?: string; loading: boolean },
): { groups: ComposerMenuGroup[]; status: string | null } {
  if (trigger.kind === 'slash') {
    const query = trigger.query.toLowerCase()
    const natives = [
      ...(asides ? [{ name: 'aside', description: "Ask in a side thread with this chat’s context" }, ...(!newAside && takesReadOnlyAsides(session) ? [{ name: 'btw', description: 'Quick answer, no tools, nothing saved' }] : [])] : []),
      ...(!newAside && modelMenuAvailable(session) ? [{ name: 'model', description: 'Choose the model and effort' }] : []),
      ...(!newAside && fastModeAvailable(session) ? [{ name: 'fast', description: fastModeOn(session) ? 'Turn fast mode off' : 'Turn fast mode on' }] : []),
      // Muse has no plan mode.
      ...(!newAside && hostTakesSettings(session) && session.permissionMode && session.provider !== 'muse'
        ? [{ name: 'plan', description: session.permissionMode === 'plan' ? 'Leave plan mode' : 'Switch to plan mode' }]
        : []),
    ].filter((native) => native.name.includes(query))
    const matched = filterCommands(commands ?? [], trigger.query)
    const skills = matched.filter((command) => command.kind === 'skill')
    const rest = matched.filter((command) => command.kind === 'command')
    const skillGroup: ComposerMenuGroup = {
      label: 'Skills',
      ...(trigger.atStart ? {} : { note: `${providerLabel(session)} can run these mid-message` }),
      items: skills.map((command) => ({ key: `skill:${command.name}`, type: 'command' as const, command, runsHere: true })),
    }
    const commandGroup: ComposerMenuGroup = {
      label: 'Commands',
      ...(trigger.atStart ? {} : { note: 'only run at the start of a message' }),
      items: [
        ...natives.map((native) => ({ key: `native:${native.name}`, type: 'native' as const, ...native })),
        ...rest.map((command) => ({ key: `command:${command.name}`, type: 'command' as const, command, runsHere: trigger.atStart })),
      ],
    }
    // Whichever group holds the best match comes first (`/re` → recap and rename before skills).
    const commandsFirst = Boolean(query) && (natives.some((native) => native.name.startsWith(query)) || matched[0]?.kind === 'command')
    return {
      groups: commandsFirst ? [commandGroup, skillGroup] : [skillGroup, commandGroup],
      status: commands ? null : hostTakesInput(session) ? `${providerLabel(session)}'s commands appear once the session has started` : `Restart this chat to list ${providerLabel(session)}'s commands`,
    }
  }
  if (trigger.kind === 'mention') {
    const entries = files.result?.entries ?? []
    return {
      groups: [{ label: 'Files and folders', items: entries.map((entry) => ({ key: `file:${entry.path}`, type: 'file' as const, entry })) }],
      status: files.result?.error ?? (files.loading && !entries.length ? 'Searching files…' : !entries.length && files.result ? 'No matching files or folders' : files.result?.truncated ? 'Showing the best matches; type more to narrow' : null),
    }
  }
  const matching = filterPullRequests(prs.prs, trigger.query)
  return {
    groups: [{ label: 'Pull requests', items: matching.map((pr) => ({ key: `pr:${pr.number}`, type: 'pr' as const, pr })) }],
    status: prs.error ?? (prs.loading ? 'Loading open pull requests…' : matching.length ? null : 'No open pull requests match'),
  }
}


export function ChatComposer({
  session,
  hostConnected,
  requests,
  todos,
  commands,
  services,
  sendError,
  onDismissSendError,
  actionError,
  onDismissActionError,
  onSend,
  onInterrupt,
  onAnswer,
  onConfigure,
  providerModels,
  onHandoff,
  plan,
  onImplement,
  onImplementInNewPane,
  onQueue,
  relayTarget,
  onClearRelay,
  carried,
  onCarriedTaken,
  registerDraft,
  reply,
  onUploadingChange,
  onOpenAside,
  onQuickAside,
  quickAside,
  newAside = false,
  hidden = false,
  reportSheet,
  reportDraft,
  onReportDraftTaken,
  reportReferences = [],
  onRemoveReportReference,
  onReportsSent,
}: {
  quickAside?: ReactNode
  onQuickAside?: (text?: string, images?: ChatImageRef[]) => Promise<boolean>
  reportSheet?: ReactNode
  reportDraft?: AsideReportDraft
  onReportDraftTaken?: () => void
  reportReferences?: AsideReport[]
  /** The pane shows another chat in this one's place. */
  hidden?: boolean
  onRemoveReportReference?: (index: number) => void
  onReportsSent?: (requestId: string | void, text: string) => void
  onOpenAside?: (text: string, images?: ChatImageRef[]) => Promise<boolean>
  newAside?: boolean
  session: ChatSessionInfo
  hostConnected: boolean
  requests: RequestItem[]
  todos?: TodoItem
  /** Claude Code's commands and skills, for the `/` menu. */
  commands?: ChatCommand[]
  services?: ChatInputServices
  sendError?: ChatSendError
  onDismissSendError?: () => void
  /** A queue, subagent or plan action that failed; unlike a refused send, nothing goes back into the draft. */
  actionError?: string
  onDismissActionError?: () => void
  /** Returns the send's request id, which a refusal names. */
  onSend: (text: string, images?: ChatImageRef[], options?: ChatSendOptions) => string | void
  /** `dropQueued`: queued messages Stop took back into the draft. */
  onInterrupt: (dropQueued?: string[]) => void
  onAnswer: (requestId: string, answer: ChatAnswer) => void
  onConfigure: (change: ChatSettingsChange) => void
  /** Cached models per provider for the model picker's cross-provider handoff menu. */
  providerModels?: Partial<Record<ChatProvider, ChatModelOption[]>>
  /** Hands this chat pane over to another provider in the same worktree. */
  onHandoff?: (target: ChatHandoffTarget) => Promise<void>
  /** Claude's latest plan, while it waits to be implemented or refined. */
  plan?: { item: PlanItem; implementMode: ChatSessionPermissionMode }
  onImplement?: () => void
  onImplementInNewPane?: () => void
  onQueue?: (change: ChatQueueAction) => void
  /** Messages go to this subagent, relayed through main Claude. */
  relayTarget?: { agentId: string; label: string }
  onClearRelay?: () => void
  /** The draft and queue the chat had when it switched to Claude Code, back in the composer. */
  carried?: ChatCarriedDraft
  /** `images`: how many of the carried images came back; the rest wait for room. */
  onCarriedTaken?: (carryId: string, images: number) => void
  reply?: React.RefObject<((text: string) => void) | null>
  /** Lets a switch to Claude Code read the unsent draft. */
  registerDraft?: (read: (() => ChatDraft) | null) => void
  /** An image is still uploading: a switch now would leave it behind. */
  onUploadingChange?: (uploading: boolean) => void
}) {
  const { activeHost } = useHost()
  const hostDraftId = session.sessionId && (activeHost === 'local' ? session.sessionId : `${activeHost}:${session.sessionId}`)
  const [initial] = useState(() => loadDraft(hostDraftId))
  const [draft, setDraft] = useState(initial.text)
  const [attachments, setAttachments] = useState<Attachment[]>(() => savedAttachments(initial.images))
  const [draftSessionId, setDraftSessionId] = useState(session.sessionId)
  const restoredDraft = useRef(draft)
  // The session id can arrive after mount; restore before an effect saves an empty draft.
  if (session.sessionId !== draftSessionId) {
    setDraftSessionId(session.sessionId)
    const late = draft && attachments.length ? null : loadDraft(hostDraftId)
    if (late && !draft) {
      restoredDraft.current = late.text
      setDraft(late.text)
    }
    if (late && !attachments.length) setAttachments(savedAttachments(late.images))
  }
  const images = useMemo(() => uploadedRefs(attachments), [attachments])
  const storedDraft = useMemo(() => ({ text: draft, images }), [session.sessionId])
  useLayoutEffect(() => {
    storedDraft.text = draft
    storedDraft.images = images
  }, [storedDraft, draft, images])
  useEffect(() => {
    const flush = () => saveDraft(hostDraftId, storedDraft.text, storedDraft.images)
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [session.sessionId, storedDraft])
  useEffect(() => {
    if (!draft && !images.length) {
      saveDraft(hostDraftId, '')
      return
    }
    const timeout = window.setTimeout(() => saveDraft(hostDraftId, draft, images), 300)
    return () => window.clearTimeout(timeout)
  }, [session.sessionId, draft, images])
  const textarea = useRef<HTMLTextAreaElement>(null)
  const replyField = useRef<ReplyField>(null)
  // Keep the editor's undo stack if an edit removes the last quote, even
  // when the user selects and deletes the entire draft.
  const [keepReplyEditor, setKeepReplyEditor] = useState(false)
  const showReplyEditor = keepReplyEditor || replyParts(draft).length > 1
  const takenReportDraft = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!reportDraft || takenReportDraft.current === reportDraft.id) return
    takenReportDraft.current = reportDraft.id
    const text = draft === reportDraft.savedText ? draft : [draft, reportDraft.text].filter(Boolean).join('\n\n')
    storedDraft.text = text
    saveDraft(hostDraftId, text, storedDraft.images)
    setDraft(text)
    onReportDraftTaken?.()
  }, [reportDraft, onReportDraftTaken])
  const fileInput = useRef<HTMLInputElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const menuId = useId()
  const provider = providerLabel(session)
  const running = session.status === 'running' || session.status === 'waiting'
  const closed = session.status === 'closed' || session.status === 'error'
  // A switch to Claude Code takes the draft as it is; answers and Stop still work.
  const switching = session.provider !== 'cursor' && Boolean(session.claudeCodeSwitch)
  const [openingAside, setOpeningAside] = useState(false)
  const disabled = openingAside || !hostConnected || closed || switching
  const request = requests[0]
  // Hosts started before 1b·2 can't search files or take images.
  const richInput = Boolean(services) && hostTakesInput(session)
  // Hosts started before 1b·3 can't hold a queue or steer.
  const turnFlow = hostTakesTurnFlow(session)
  const queue = turnFlow ? session.queue ?? [] : []
  const { trigger, update: updateTrigger, dismiss } = useTriggerState()
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [attachError, setAttachError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [viewing, setViewing] = useState<ViewableImage | null>(null)
  const files = useFileSearch(trigger, services, richInput)
  const prs = usePullRequests(trigger?.kind === 'pr', services)

  useEffect(() => {
    const element = textarea.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`
    // Nothing has a height while hidden, so it is measured again on return.
  }, [draft, hidden])

  // Object URLs for previews are released when attachments go or the composer unmounts.
  const previews = useRef(new Set<string>())
  /** Video uploads still running, by attachment key: a large one stops when its chip goes. */
  const videoUploads = useRef(new Map<string, AbortController>())
  useEffect(() => () => {
    for (const url of previews.current) URL.revokeObjectURL(url)
    for (const upload of videoUploads.current.values()) upload.abort()
  }, [])
  const release = (attachment: Attachment) => {
    URL.revokeObjectURL(attachment.previewUrl)
    previews.current.delete(attachment.previewUrl)
    videoUploads.current.get(attachment.key)?.abort()
    videoUploads.current.delete(attachment.key)
  }

  const syncTrigger = useCallback((element: ReplyField) => {
    updateTrigger(element.selectionStart === element.selectionEnd ? detectTrigger(element.value, element.selectionStart) : null)
  }, [updateTrigger])

  // After a pick rewrites the draft, put the caret after the inserted text.
  useLayoutEffect(() => {
    const element = replyField.current ?? textarea.current
    const caret = pendingCaret.current
    if (!element || caret === null) return
    pendingCaret.current = null
    element.focus()
    element.setSelectionRange(caret, caret)
    syncTrigger(element)
  }, [draft, syncTrigger])

  // `@` needs a host that can search; `#` needs the app's PR access.
  const menuOpen = trigger !== null && !disabled
    && (trigger.kind === 'slash' || (trigger.kind === 'mention' && richInput) || (trigger.kind === 'pr' && Boolean(services)))
  const { groups, status } = useMemo(
    () => (menuOpen && trigger ? menuGroups(trigger, session, commands, files, Boolean(onOpenAside), newAside, prs) : { groups: [], status: null }),
    [menuOpen, trigger, session, commands, files, prs, onOpenAside, newAside],
  )
  const items = useMemo(() => groups.flatMap((group) => group.items), [groups])
  const active = items.find((item) => item.key === activeKey) ?? items[0]

  useEffect(() => { setActiveKey(null) }, [trigger?.kind, trigger?.rangeStart, trigger?.query])

  const applyText = (next: { text: string; cursor: number }) => {
    pendingCaret.current = next.cursor
    setDraft(next.text)
  }

  useLayoutEffect(() => {
    if (!reply || disabled) return
    reply.current = passage => {
      const field = replyField.current ?? textarea.current
      window.getSelection()?.removeAllRanges()
      restoredDraft.current = ''
      applyText(insertReply(draft, field?.selectionEnd ?? draft.length, passage))
    }
    return () => { reply.current = null }
  }, [reply, disabled, draft])

  const pick = (item: ComposerMenuItem) => {
    if (!trigger) return
    switch (item.type) {
      case 'native':
        if (item.name === 'aside' || item.name === 'btw') {
          applyText(moveCommandToStart(draft, trigger, item.name))
          return
        }
        applyText(replaceRange(draft, trigger.rangeStart, trigger.rangeEnd, ''))
        if (item.name === 'model') setModelMenuOpen(true)
        else if (item.name === 'fast') onConfigure({ fast: !fastModeOn(session) })
        // Cursor's 'default' is Sandboxed, so leaving plan returns to the mode the chat planned from.
        else onConfigure({ permissionMode: session.permissionMode !== 'plan' ? 'plan' : session.provider === 'cursor' ? implementPermissionMode(session) : 'default' })
        return
      case 'command':
        applyText(item.runsHere
          ? replaceRange(draft, trigger.rangeStart, trigger.rangeEnd, `/${item.command.name} `)
          : moveCommandToStart(draft, trigger, item.command.name))
        return
      case 'file':
        applyText(replaceRange(draft, trigger.rangeStart, trigger.rangeEnd, mentionText(item.entry)))
        return
      case 'pr':
        applyText(replaceRange(draft, trigger.rangeStart, trigger.rangeEnd, pullRequestText(item.pr)))
    }
  }

  const addImages = (files: File[]) => {
    if (!files.length) return
    if (!richInput || !services) {
      setAttachError('Restart this chat to attach images')
      return
    }
    const videos = files.filter(isVideoFile)
    let refused: string | null = null
    if (videos.length && (!services.uploadVideo || !hostTakesVideos(session))) refused = 'Restart this chat to attach videos'
    else if (videos.some((file) => file.size > MAX_CHAT_VIDEO_BYTES)) refused = `Videos must be ${MAX_CHAT_VIDEO_BYTES / 1024 / 1024} MB or smaller`
    const incoming = files.filter((file) => !isVideoFile(file) || (!refused && file.size <= MAX_CHAT_VIDEO_BYTES))
    const fit = fitAttachments(attachments.length, incoming.length)
    setAttachError(refused ?? fit.error ?? null)
    for (const file of incoming.slice(0, fit.accepted)) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`
      const previewUrl = URL.createObjectURL(file)
      previews.current.add(previewUrl)
      const video = isVideoFile(file)
      const name = file.name || (video ? 'pasted video' : 'pasted image')
      setAttachments((current) => [...current, { key, name, previewUrl, ...(video ? { video } : {}) }])
      const drop = (error: string) => {
        setAttachments((current) => current.filter((attachment) => {
          if (attachment.key === key) release(attachment)
          return attachment.key !== key
        }))
        setAttachError(error)
      }
      void (async () => {
        if (video) {
          const upload = new AbortController()
          videoUploads.current.set(key, upload)
          try {
            const ref = await services.uploadVideo!(file, upload.signal)
            setAttachments((current) => current.map((attachment) => (attachment.key === key ? { ...attachment, ref } : attachment)))
          } catch (error) {
            // Removed while it uploaded: nothing to report.
            if (!upload.signal.aborted) drop(`${name} didn't upload: ${error instanceof Error ? error.message : String(error)}`)
          } finally {
            videoUploads.current.delete(key)
          }
          return
        }
        const prepared = await prepareImage(file)
        if (!prepared.ok) return drop(prepared.error)
        try {
          const ref = await services.uploadImage(prepared.image)
          setAttachments((current) => current.map((attachment) => (attachment.key === key ? { ...attachment, name: prepared.image.name, ref } : attachment)))
        } catch (error) {
          drop(`${name} didn't upload: ${error instanceof Error ? error.message : String(error)}`)
        }
      })()
    }
  }

  const removeAttachment = (key: string) => {
    // A limit or upload error is about the set being changed now.
    setAttachError(null)
    setAttachments((current) => current.filter((attachment) => {
      if (attachment.key === key) release(attachment)
      return attachment.key !== key
    }))
  }

  const clearDraft = () => {
    for (const attachment of attachments) release(attachment)
    setAttachments([])
    setAttachError(null)
    // A send or stash can unmount the composer before its empty state commits.
    storedDraft.text = ''
    storedDraft.images = []
    saveDraft(hostDraftId, '')
    restoredDraft.current = ''
    if (showReplyEditor) pendingCaret.current = 0
    setKeepReplyEditor(false)
    setDraft('')
    updateTrigger(null)
  }

  // A draft taken from the stash goes before anything typed since, with its images as fit.
  const latestAttachments = useRef(attachments)
  latestAttachments.current = attachments
  const bringBack = ({ text, images }: StashedDraft) => {
    if (text) {
      pendingCaret.current = text.length
      setDraft((current) => [text, current.trim()].filter(Boolean).join('\n\n'))
    }
    if (!images.length) return
    const fit = fitAttachments(latestAttachments.current.length, images.length)
    if (fit.error) setAttachError(fit.error)
    const restored = images.slice(0, fit.accepted).map((ref) => ({
      key: `stash-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      name: ref.name ?? 'image',
      previewUrl: chatImageUrl(ref.id),
      ref,
    }))
    setAttachments((current) => [...restored, ...current])
  }

  const stashMenuId = useId()
  const stash = useComposerStash({
    session,
    draft,
    images,
    uploading: attachments.some((attachment) => !attachment.ref),
    clear: clearDraft,
    bringBack,
    setError: setAttachError,
  })
  const stashNow = useNow(stash.menuOpen)
  // The stash list and the `/`, `@` and `#` menus share the space; the stash list wins.
  const triggerMenuOpen = menuOpen && !stash.menuOpen
  const openStashMenu = () => {
    updateTrigger(null)
    stash.openMenu(!stash.menuOpen)
    const field = replyField.current ?? textarea.current
    field?.focus()
  }

  // Each send's draft is kept by its request id, so a refusal puts back what it refused
  // even after later follow-ups were sent.
  const sentDrafts = useRef(new Map<string, { text: string; images: ChatImageRef[] }>())
  useEffect(() => {
    let restored = attachments.length
    for (const { requestId, code } of sendError?.refused ?? []) {
      const sent = sentDrafts.current.get(requestId)
      if (!sent) continue
      sentDrafts.current.delete(requestId)
      if (sent.text) setDraft((current) => (current.trim() ? `${current}\n\n${sent.text}` : sent.text))
      // A missing image has to be attached again, as the error says.
      if (!sent.images.length || code === 'chat_image_missing') continue
      const fit = fitAttachments(restored, sent.images.length)
      if (fit.error) setAttachError(fit.error)
      restored += fit.accepted
      const images = sent.images.slice(0, fit.accepted).map((ref) => ({
        key: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: ref.name ?? 'image',
        previewUrl: chatImageUrl(ref.id),
        ref,
      }))
      setAttachments((current) => [...current, ...images])
    }
    // Only a new refusal restores; the attachments it reads are this render's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendError])

  const latestDraft = useRef<ChatDraft>({ text: '', images: [] })
  latestDraft.current = { text: draft, images }
  useEffect(() => {
    if (!registerDraft) return
    registerDraft(() => latestDraft.current)
    return () => registerDraft(null)
  }, [registerDraft])

  // Back from Claude Code: what the chat held comes back into the composer, once.
  // Images beyond a message's limit stay with Commando and come back as room frees up.
  const reportedCarries = useRef(new Set<string>())
  useEffect(() => {
    // A pending switch has taken the draft as it was; what's carried stays with Commando until then.
    if (!carried || switching || reportedCarries.current.has(carried.id)) return
    let restored = takenCarries.get(carried.id)
    if (restored === undefined) {
      // The saved draft may have brought some of the carried images back already.
      const attached = new Set(images.map((ref) => ref.id))
      let room = MAX_CHAT_IMAGES - attachments.length
      const adding: ChatImageRef[] = []
      let taken = 0
      for (const ref of carried.images) {
        if (!attached.has(ref.id)) {
          if (room <= 0) break
          room -= 1
          adding.push(ref)
        }
        taken += 1
      }
      const waiting = carried.images.length - taken
      if (waiting) setAttachError(`${waiting} image${waiting === 1 ? '' : 's'} from before ${providerTuiLabel(session.provider)} ${waiting === 1 ? "doesn't" : "don't"} fit in this message yet; ${waiting === 1 ? 'it comes' : 'they come'} back once you send or remove attachments`)
      if (!carried.text && taken === 0) return
      restored = taken
      takenCarries.set(carried.id, restored)
      if (carried.text) {
        const saved = restoredDraft.current
        setDraft((current) => {
          const text = current.trim()
          // A handoff carries the saved draft, sometimes with the queue before it.
          const included = current === saved && text
            && (carried.text.trim() === text || carried.text.trim().endsWith(`\n\n${text}`))
          return [carried.text, included ? '' : text].filter(Boolean).join('\n\n')
        })
      }
      const back = adding.map((ref, index) => ({
        key: `carried-${carried.id}-${index}`,
        name: ref.name ?? 'image',
        previewUrl: chatImageUrl(ref.id),
        ref,
      }))
      if (back.length) setAttachments((current) => [...back, ...current])
    }
    reportedCarries.current.add(carried.id)
    onCarriedTaken?.(carried.id, restored)
    // A carried draft is taken once; room for its images is what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [carried?.id, attachments.length, switching])

  const uploading = attachments.some((attachment) => !attachment.ref)
  useEffect(() => {
    if (!onUploadingChange) return
    onUploadingChange(uploading)
    return () => onUploadingChange(false)
  }, [uploading, onUploadingChange])
  const canSend = !openingAside && !disabled && !uploading && Boolean(draft.trim() || attachments.length)
  const planFollowUp = plan && !running && !relayTarget ? plan : undefined
  const refining = Boolean(draft.trim() || attachments.length)
  /**
   * Enter queues while Claude works (the host holds it until the turn ends);
   * ⌘Enter steers. A relay always goes now: main Claude forwards it.
   */
  const submitAside = async () => {
    if (!canSend || !onOpenAside || openingAside) return
    const text = replyPrompt(draft).replace(/^\/aside(?:\s+|$)/, '')
    if (!text && !images.length) return
    setOpeningAside(true)
    try {
      if (await onOpenAside(text, images.length ? images : undefined)) clearDraft()
    } finally { setOpeningAside(false) }
  }
  const submit = (steer = false) => {
    if (onQuickAside && /^\/btw(?:\s|$)/.test(replyPrompt(draft))) {
      if (!hostConnected || openingAside || attachments.some((attachment) => !attachment.ref)) return
      setOpeningAside(true)
      const images = attachments.flatMap((attachment) => attachment.ref ? [attachment.ref] : [])
      void onQuickAside(replyPrompt(draft).replace(/^\/btw(?:\s+|$)/, ''), images.length ? images : undefined).then((ok) => { if (ok) clearDraft() }).finally(() => setOpeningAside(false))
      return
    }
    if (onOpenAside && (newAside || /^\/aside(?:\s|$)/.test(replyPrompt(draft)))) { void submitAside(); return }

    if (!canSend) return
    const images = attachments.flatMap((attachment) => (attachment.ref ? [attachment.ref] : []))
    const typedText = replyPrompt(draft)
    const text = [...reportReferences.map(asideReportText), typedText].filter(Boolean).join('\n\n')
    const options: ChatSendOptions = relayTarget
      ? { relayTo: relayTarget }
      : running && turnFlow ? { delivery: steer ? 'steer' as const : 'queue' as const } : {}
    const requestId = Object.keys(options).length ? onSend(text, images, options) : images.length ? onSend(text, images) : onSend(text)
    if (requestId) {
      sentDrafts.current.set(requestId, { text: reportReferences.length && onReportsSent ? '' : text, images })
      window.setTimeout(() => sentDrafts.current.delete(requestId), CHAT_SEND_REFUSAL_MS)
    }
    clearDraft()
    if (reportReferences.length) onReportsSent?.(requestId, text)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.target instanceof HTMLButtonElement) return
    if (onQuickAside && event.key === '/' && !event.shiftKey && !event.altKey && (/Mac|iPhone|iPad/.test(navigator.platform) ? event.metaKey : event.ctrlKey)) {
      event.preventDefault()
      void onQuickAside()
      return
    }
    if (onOpenAside && event.key === 'Enter' && event.shiftKey && !event.altKey && (/Mac|iPhone|iPad/.test(navigator.platform) ? event.metaKey : event.ctrlKey)) {
      event.preventDefault()
      void submitAside()
      return
    }
    if (stash.onKeyDown(event)) return
    if (triggerMenuOpen && trigger) {
      if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault()
        const index = active ? items.indexOf(active) : -1
        const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        setActiveKey(items[next]!.key)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        dismiss(trigger)
        return
      }
      // A fully typed command sends on Enter, as in the TUI; Tab still completes it.
      const exact = (active?.type === 'command' && active.runsHere && active.command.name === trigger.query) || (active?.type === 'native' && (active.name === 'aside' || active.name === 'btw') && trigger.query === active.name)
      if (active && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !exact))) {
        event.preventDefault()
        pick(active)
        return
      }
    }
    if (event.currentTarget instanceof HTMLTextAreaElement && handleLineKey(event, event.currentTarget)) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit(event.metaKey || event.ctrlKey)
    } else if (event.key === 'Escape' && running) {
      event.preventDefault()
      interrupt()
    } else if (event.key === 'Escape' && relayTarget) {
      event.preventDefault()
      onClearRelay?.()
    }
  }

  /** Stop. As in the Claude Code TUI, queued messages come back into the composer to edit. */
  const interrupt = () => {
    if (!queue.length) {
      onInterrupt()
      return
    }
    // Only what fits beside the attachments already here comes back; the rest stays queued.
    let room = MAX_CHAT_IMAGES - attachments.length
    const taken = queue.filter((queued) => {
      const count = queued.images?.length ?? 0
      if (count > room) return false
      room -= count
      return true
    })
    setDraft((current) => [...taken.map((queued) => queued.text), current.trim()].filter(Boolean).join('\n\n'))
    const restored: Attachment[] = taken.flatMap((queued) => queued.images ?? []).map((image, index) => ({
      key: `queued-${index}-${image.id}`,
      name: image.name ?? image.id,
      previewUrl: chatImageUrl(image.id),
      ref: image,
    }))
    if (restored.length) setAttachments((current) => [...restored, ...current])
    if (taken.length < queue.length) setAttachError(`${queue.length - taken.length} queued message${queue.length - taken.length === 1 ? ' has' : 's have'} too many images to bring back here, so ${queue.length - taken.length === 1 ? 'it stays' : 'they stay'} queued`)
    onInterrupt(taken.map((queued) => queued.id))
  }

  const onPaste = (event: ClipboardEvent<HTMLElement>) => {
    const files = [...event.clipboardData.files].filter((file) => file.type.startsWith('image/') || isVideoFile(file))
    if (!files.length) return
    event.preventDefault()
    event.stopPropagation()
    addImages(files)
  }

  const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files')
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || !hasFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    setDragging(true)
  }
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || !hasFiles(event)) return
    event.preventDefault()
    setDragging(false)
    addImages([...event.dataTransfer.files])
  }

  const shownError = attachError ?? sendError?.message ?? actionError ?? null
  const dismissError = () => {
    if (attachError) setAttachError(null)
    else if (sendError) onDismissSendError?.()
    else onDismissActionError?.()
  }
  const asideHint = onOpenAside ? `${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘⇧↵' : 'Ctrl+Shift+Enter'} send as new aside` : ''
  const profile = session.configDir ? profileFolderName(session.configDir) : null
  const planUsage = usePlanUsage(session)
  // Stable, so the memoised meter skips the re-render each keystroke causes.
  const compact = useCallback(() => onSend('/compact'), [onSend])
  const closeViewer = useCallback(() => setViewing(null), [])
  return (
    <div className="px-4 pb-3 pt-2">
      {quickAside}
      {reportSheet}
      <div
        hidden={Boolean(reportSheet)}
        className={cn(
          'mx-auto w-full max-w-[var(--chat-content-max-width)] overflow-hidden rounded-xl border border-input bg-card shadow-sm focus-within:border-primary/60',
          dragging && 'border-primary ring-2 ring-primary/30',
        )}
        onDragOver={onDragOver}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }}
        onDrop={onDrop}
        data-testid="chat-composer"
      >
        {reportReferences.length ? <div className="chat-aside-references" aria-label="Aside references">
          {reportReferences.map((report, index) => <span key={`${report.asideId}-${index}`} className="chat-aside-reference">
            From aside {report.title}<button type="button" aria-label={`Remove reference ${report.title}`} onClick={() => onRemoveReportReference?.(index)}>✕</button>
          </span>)}
        </div> : null}
        {relayTarget && onClearRelay ? <RelayChip provider={provider} label={relayTarget.label} onClear={onClearRelay} /> : null}
        {planFollowUp ? <PlanReadyBanner provider={provider} session={session} title={chatPlanTitle(planFollowUp.item.text)} implementMode={planFollowUp.implementMode} refining={refining} /> : null}
        {queue.length && onQueue ? (
          <QueuedMessages
            provider={provider}
            queue={queue}
            disabled={!hostConnected}
            canSteerAll={hostTakesSteerAll(session)}
            onChange={onQueue}
            onEditOrphaned={(text) => {
              setDraft((current) => [current.trim(), text].filter(Boolean).join('\n\n'))
              setAttachError("That message was sent before your edit was saved; your edit is in the composer")
            }}
          />
        ) : null}
        {request ? (
          request.requestKind === 'question'
            ? <QuestionPanel provider={provider} key={request.requestId} request={request} disabled={!hostConnected} onAnswer={(answer) => onAnswer(request.requestId, answer)} />
            : <ApprovalPanel request={request} pendingCount={requests.length} cwd={session.cwd} disabled={!hostConnected} onAnswer={(answer) => onAnswer(request.requestId, answer)} />
        ) : null}
        {stash.menuOpen ? (
          <StashMenu
            id={stashMenuId}
            entries={stash.entries}
            activeId={stash.activeId}
            paneId={session.paneId}
            now={stashNow}
            onHighlight={stash.setActiveId}
            onRestore={stash.restore}
            onRemove={stash.remove}
          />
        ) : triggerMenuOpen && trigger ? (
          <ComposerMenu
            id={menuId}
            label={MENU_LABELS[trigger.kind]}
            groups={groups}
            activeKey={active?.key ?? null}
            status={status}
            onHighlight={setActiveKey}
            onPick={pick}
          />
        ) : null}
        {attachments.length || shownError ? (
          <div className="flex flex-col gap-1.5 px-3 pt-2.5">
            {attachments.length ? (
              <div className="flex flex-wrap gap-2" aria-label="Attachments">
                {attachments.map((attachment) => (
                  <Thumbnail
                    key={attachment.key}
                    src={attachment.previewUrl}
                    name={attachment.name}
                    busy={!attachment.ref}
                    video={isVideoAttachment(attachment)}
                    onOpen={() => setViewing({ src: attachment.previewUrl, name: attachment.name, video: isVideoAttachment(attachment) })}
                    onRemove={() => removeAttachment(attachment.key)}
                  />
                ))}
              </div>
            ) : null}
            {shownError ? (
              <p className="flex items-start gap-1 text-xs text-destructive" role="alert">
                <span className="min-w-0 flex-1">{shownError}</span>
                <button type="button" className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground" aria-label="Dismiss" onClick={dismissError}>
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </p>
            ) : null}
          </div>
        ) : null}
        {showReplyEditor ? (
          <div onKeyDownCapture={onKeyDown} onPasteCapture={onPaste} onBlur={() => {
            updateTrigger(null)
            if (stash.menuOpen) stash.openMenu(false)
          }}>
            <ReplyInput field={replyField} value={draft} disabled={disabled} label={`Message ${provider}`}
              onSelect={syncTrigger} onEdit={text => {
                restoredDraft.current = ''
                setKeepReplyEditor(true)
                setDraft(text)
              }} />
          </div>
        ) : <textarea
          ref={textarea}
          data-chat-composer=""
          rows={1}
          value={draft}
          disabled={disabled}
          onChange={(event) => {
            restoredDraft.current = ''
            setDraft(event.target.value)
            syncTrigger(event.target)
          }}
          onSelect={(event) => syncTrigger(event.currentTarget)}
          onBlur={() => {
            updateTrigger(null)
            if (stash.menuOpen) stash.openMenu(false)
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={!hostConnected
            ? 'Reconnecting to the agent host…'
            : switching
              ? `Switching to ${providerTuiLabel(session.provider)}…`
                : closed
                ? 'This session has ended'
                : newAside
                  ? 'Ask in a new aside…'
                  : relayTarget
                  ? `Message @${relayTarget.label} through main ${provider}…`
                  : running
                    ? turnFlow ? `Queue a follow-up (Enter) · ⌘Enter steers now${asideHint ? ` · ${asideHint}` : ''}` : 'Queue a follow-up…'
                    : planFollowUp ? 'Implement the plan, or type changes to refine it' : `Ask ${provider}… / for commands, @ for files${asideHint ? ` · ${asideHint}` : ''}`}
          aria-label={`Message ${provider}`}
          aria-controls={stash.menuOpen ? stashMenuId : triggerMenuOpen ? menuId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={stash.menuOpen ? (stash.activeId ? `${stashMenuId}-${stash.activeId}` : undefined) : triggerMenuOpen && active ? `${menuId}-${active.key}` : undefined}
          className="chat-composer-input block max-h-60 min-h-11 w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-base text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />}
        <div className="flex min-w-0 items-center gap-1 px-1.5 pb-1.5">
          <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {richInput ? (
              <>
                <Button size="icon-sm" variant="ghost-muted" aria-label="Attach images or videos" title="Attach images or videos (or paste / drop them)" disabled={disabled} onClick={() => fileInput.current?.click()}>
                  <Paperclip aria-hidden="true" />
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  accept={[...CHAT_IMAGE_TYPES, ...CHAT_VIDEO_TYPES, '.mov', '.mp4', '.m4v', '.webm'].join(',')}
                  multiple
                  hidden
                  data-testid="chat-image-input"
                  onChange={(event) => {
                    addImages([...(event.target.files ?? [])])
                    event.target.value = ''
                  }}
                />
              </>
            ) : null}
            {/* A resumed chat replays its history before Claude starts, and can't switch until then. */}
            <ModelPicker
              session={session}
              disabled={newAside || disabled || session.status === 'starting'}
              onConfigure={onConfigure}
              {...(providerModels && !newAside && !session.aside ? { providerModels } : {})}
              {...(onHandoff && !newAside && !session.aside ? { onHandoff } : {})}
              open={modelMenuOpen}
              onOpenChange={setModelMenuOpen}
            />
            {newAside ? (
              <span className="truncate rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground" title="The aside uses Main's permission mode; switch it to read-only from its tab">
                Main’s permissions
              </span>
            ) : session.aside?.mode === 'read-only' ? (
              <span className="truncate rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground">
                {session.aside.readOnlyEnforced === false ? 'Read-only (advisory)' : 'Read-only'}
              </span>
            ) : <PermissionPicker session={session} disabled={disabled || session.status === 'starting'} onConfigure={onConfigure} />}
            <ProfilePicker
              session={session}
              // A stopped chat (its login failed, say) is the one to move, so only the host and other switches matter.
              disabled={newAside || openingAside || !hostConnected || switching || session.status === 'starting'}
              {...(services?.claudeProfiles && !newAside ? { loadProfiles: services.claudeProfiles } : {})}
              onConfigure={onConfigure}
            />
            {todos && todos.todos.length ? <TodoChip todos={todos} /> : null}
            {stash.entries.length ? (
              <Button
                size="xs"
                variant="ghost-muted"
                aria-expanded={stash.menuOpen}
                aria-haspopup="listbox"
                title="Stashed drafts (Ctrl+Shift+S). Ctrl+S stashes a draft, or brings back the newest on an empty composer"
                disabled={disabled}
                // Keep focus (and the caret) in the textarea.
                onMouseDown={(event) => event.preventDefault()}
                onClick={openStashMenu}
              >
                <Archive aria-hidden="true" />
                {stash.entries.length} stashed
              </Button>
            ) : null}
          </span>
          {planUsage ? <PlanUsageMeter usage={planUsage} profile={profile} /> : null}
          {session.contextUsage ? (
            <ContextMeter usage={session.contextUsage} canCompact={(session.provider === 'claude' || session.provider === 'deepseek' || session.provider === 'gpt' || session.provider === 'codex') && !disabled && !running} onCompact={compact} />
          ) : session.sessionUsage && session.sessionUsage.totalTokens > 0 ? (
            <SessionUsageBadge usage={session.sessionUsage} />
          ) : null}
          {running ? (
            <Button size="icon-sm" variant="outline" aria-label="Stop" title={queue.length ? 'Stop (Esc): queued messages come back here' : 'Stop (Esc)'} onClick={interrupt} disabled={!hostConnected}>
              <span className="size-2.5 rounded-[2px] bg-destructive" aria-hidden="true" />
            </Button>
          ) : null}
          {running && turnFlow && !relayTarget ? (
            <Button size="icon-sm" variant="outline" aria-label="Steer now" title={`Steer now (⌘Enter): ends ${provider}'s turn at its next safe point and sends this`} onClick={() => submit(true)} disabled={!canSend}>
              <Rabbit aria-hidden="true" />
            </Button>
          ) : null}
          {planFollowUp && onImplement && !refining ? (
            <ImplementButton disabled={disabled} onImplement={onImplement} {...(onImplementInNewPane ? { onImplementInNewPane } : {})} />
          ) : planFollowUp && refining ? (
            <Button size="sm" onClick={() => submit()} disabled={!canSend} title={`Send your notes; ${provider} stays in plan mode`}>Refine</Button>
          ) : (
            <Button
              size="icon-sm"
              aria-label={running && turnFlow && !relayTarget ? 'Queue' : 'Send'}
              title={uploading ? 'Waiting for images to upload' : running && turnFlow && !relayTarget ? `Queue (Enter): sent when ${provider} finishes this turn` : 'Send (Enter)'}
              onClick={() => submit()}
              disabled={!canSend}
            >
              <ArrowUp aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      <ImageViewer image={viewing} onClose={closeViewer} />
    </div>
  )
}
