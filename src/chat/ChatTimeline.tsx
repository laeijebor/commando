import { Children, cloneElement, isValidElement, createContext, memo, use, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type UrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ArrowDown, ChevronDown, ChevronRight, ChevronUp, CircleAlert, Diamond, FilePen, Info, ListChecks, LoaderCircle, MessageCircleQuestion, MessageSquareShare, Search, ShieldCheck, ShieldX, SquareTerminal, Wrench, Rabbit } from 'lucide-react'
import { PLAN_IMPLEMENTATION_PREFIX, parseAsideReports, type AsideReport, chatPlanTitle, stripAttachmentNotes, type ChatItem, type ChatProvider, type ChatReplyDiagram, type ChatReplyEmbed, type ChatReplyImage, findChatReplyEmbed, type ChatReplyResource, type ChatTaskAction } from '../../shared/agent-chat'
import { handoffDividerLabel, isHandoffNotice } from '../../shared/chat-handoff'
import { normalizeMessageSearchText } from '../../shared/chat-messages'
import { ImageStrip } from './ChatImages'
import { cn } from './cn'
import { Button } from './ui/button'
import { providerLabel } from './ComposerControls'
import { MarkdownPre, fenceLanguage, textOf, type HastNode } from '../MarkdownCode'
import { COMMANDO_UI_FENCE } from '../../shared/commando-ui'
import { replyReviewHeaders, reviewOwners } from '../../shared/chat-inline-review'
import { CommandoUiActionsContext, CommandoUiFence, CommandoUiReplyContext, stableAnswerPositions } from './CommandoUiBlock'
import { PlanCard, type SavePlan } from './PlanCard'
import type { ResourceActionHandler } from '../paneManagementApi'
import { ResourceChip, ResourceCardList } from './ResourceChip'
import { RichLinkCardList, RichLinkChip } from './RichLinks'
import { parseRichLink } from '../../shared/rich-links'
import { ReplyImage } from './ReplyImage'
import { EmbedFrame } from './EmbedFrame'
import { ReplyDiagramsContext } from './DiagramBlock'
import { SubagentGroup, useNow } from './Subagents'
import { TileEventCard } from './TileEventCard'
import { AutofixCard, CommandoPromptCard } from './AutofixCard'
import { parseTileEventIds } from '../../shared/chat-tile-events'
import type { PrQuickLookTab } from '../PrQuickLook'
import type { OpenPaneScreenshot } from '../PaneScreenshots'
import { activitySummary, deriveTimelineRows, isWork, mergeActivityRows, patchLines, shortPath, thoughtLabel, type ActivityRow, type ActivitySummary, type QuietTimelineRow, type ReasoningItem, type SubagentItem, type WorkItem } from '../../shared/chat-timeline'
import { elapsedLabel } from './turnFlow'
import { WorkLogDetails, WorkLogList, WorkLogRow, WorkLogResourceActions } from './WorkLog'
import type { TurnRecord } from '../../shared/turn-recap'
import { TurnCard, TurnCardActionsContext, type TurnCardActions } from './TurnCard'
import { recordsByChatTurn, turnCardRows } from './turnCards'

const markdownPlugins = [remarkGfm]
const CODE_URL = /^https?:\/\/\S+$/
type HastParent = Pick<NonNullable<ExtraProps['node']>, 'children'>

/** Links inline code that is only a web address, as agents often write a URL in backticks. Code already in a link or a code block is left alone. */
function linkCodeUrls(parent: HastParent) {
  parent.children = parent.children.map((child) => {
    if (child.type !== 'element' || child.tagName === 'a' || child.tagName === 'pre') return child
    const [text] = child.children
    if (child.tagName === 'code' && child.children.length === 1 && text.type === 'text' && CODE_URL.test(text.value)) {
      return { type: 'element', tagName: 'a', properties: { href: text.value }, children: [child] }
    }
    linkCodeUrls(child)
    return child
  })
}
const rehypePlugins = [() => linkCodeUrls]
const markdownComponents: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
  pre: MarkdownPre,
  // Wide tables scroll sideways; the frame lets a reply's table grow past the text column.
  table: ({ node: _node, ...props }) => <div className="chat-table-scroll"><div className="chat-table-frame"><table {...props} /></div></div>,
}

/** What rows need beyond their own item: the whole list, the clock and the pane's actions. */
const TimelineContext = createContext<{ items: readonly ChatItem[]; now: number; provider: string; onOpenSubagent?: (toolUseId: string) => void; onSavePlan?: SavePlan; onTask?: (action: ChatTaskAction, agent: SubagentItem) => void; controlsDisabled?: boolean; onOpenTile?: (webPaneId: string) => boolean; onOpenPr?: (repo: string, number: number, tab: PrQuickLookTab) => void; askMarkers?: ReadonlyMap<string, number>; onShowAsks?: () => void; onOpenReport?: (report: AsideReport) => void; onAsideFromHere?: (item: ChatItem) => void }>({ items: [], now: 0, provider: 'Claude' })

/** Resource actions stay stable while timeline items and clocks update. */
const NO_QUEUED: readonly string[] = []
const NO_CARDS: ReadonlyMap<number, TurnRecord> = new Map()
const ResourceActionsContext = createContext<{ cwd: string; onResourceAction?: ResourceActionHandler }>({ cwd: '' })

/** Image addresses reach `ReplyImage` as written: it decides what loads, and a local path is never a link. */
const keepImageSources: UrlTransform = (url, key, node) => (key === 'src' && node.tagName === 'img') || (key === 'href' && /^(?:\/(?!\/)|~\/|\.\.?\/|file:\/\/)/i.test(url)) ? url : defaultUrlTransform(url)

/** The reply a Markdown image belongs to; context keeps `img` one component, so images don't reload as a reply streams. */
const ReplyImagesContext = createContext<{ images?: readonly ChatReplyImage[]; embeds?: readonly ChatReplyEmbed[]; running?: boolean }>({})

/** Notices are plain text, but a sign-in address in one must still open. */
function NoticeText({ text }: { text: string }) {
  return text.split(/(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)])/).map((part, index) => (
    index % 2 ? <a key={index} className="text-primary underline" href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part
  ))
}

function MarkdownImage({ src, alt }: { src?: unknown; alt?: string }) {
  const { images, embeds, running } = use(ReplyImagesContext)
  const { onAction, cwd } = use(ReplyResourcesContext)
  // HTML mock-ups and canvas boards use image syntax too.
  const embed = typeof src === 'string' ? findChatReplyEmbed(embeds, src) : undefined
  if (embed) return <EmbedFrame embed={embed} alt={alt ?? ''} cwd={cwd} onAction={onAction} />
  return <ReplyImage src={typeof src === 'string' ? src : ''} alt={alt ?? ''} images={images} running={running} onAction={onAction} />
}

const ReplyResourcesContext = createContext<{ resources?: readonly ChatReplyResource[]; text: string; cwd: string; onAction?: ResourceActionHandler }>({ text: '', cwd: '' })
const InlineResourceContext = createContext(true)
function resourceForHref(resources: readonly ChatReplyResource[] | undefined, href: string | undefined) {
  return resources?.find((resource) => resource.ref === href || encodeURI(resource.ref) === href)
}
type ReplyHastNode = NonNullable<ExtraProps['node']>['children'][number]
const hastText = (node: ReplyHastNode | NonNullable<ExtraProps['node']>): string => node.type === 'text' ? node.value : 'children' in node ? node.children.map(hastText).join('') : ''
function MarkdownLink({ href, children, node, ...props }: ComponentProps<'a'> & ExtraProps) {
  const { resources, onAction } = use(ReplyResourcesContext)
  const resource = resourceForHref(resources, href)
  if (resource) return <ResourceChip resource={resource} onAction={onAction}><InlineResourceContext value={false}>{children}</InlineResourceContext></ResourceChip>
  const { running } = use(ReplyImagesContext)
  const rich = parseRichLink(href)
  if (rich) return <RichLinkChip link={rich} label={node ? hastText(node) : undefined} running={running} />
  return <a {...props} href={href} target="_blank" rel="noreferrer"><InlineResourceContext value={false}>{children}</InlineResourceContext></a>
}
function MarkdownCode({ children, node, ...props }: ComponentProps<'code'> & ExtraProps) {
  const { resources, onAction, text } = use(ReplyResourcesContext)
  const inline = use(InlineResourceContext)
  const raw = text.slice(node?.position?.start.offset, node?.position?.end.offset)
  const resource = inline && /^`[^`]/.test(raw) ? resources?.find((resource) => resource.ref === children) : undefined
  return resource ? <ResourceChip resource={resource} onAction={onAction}>{children}</ResourceChip> : <code {...props}>{children}</code>
}
function MarkdownResourcePre(props: Parameters<typeof MarkdownPre>[0]) {
  const hast = props.node as HastNode | undefined
  if (hast && fenceLanguage(hast) === COMMANDO_UI_FENCE) return <CommandoUiFence source={textOf(hast).trimEnd()} />
  return <InlineResourceContext value={false}><MarkdownPre {...props} /></InlineResourceContext>
}

/** Remove the leading link/code while retaining the rendered description and its formatting. */
function resourceDescription(children: ReactNode): ReactNode {
  const nodes = Children.toArray(children)
  const index = nodes.findIndex((child) => typeof child !== 'string' || child.trim())
  const first = nodes[index]
  if (isValidElement<{ children?: ReactNode }>(first) && first.type === 'p') {
    nodes[index] = cloneElement(first, {}, resourceDescription(first.props.children))
  } else if (index >= 0) nodes.splice(index, 1)
  return nodes
}
function MarkdownResourceList({ ordered, node, children, ...props }: ExtraProps & { ordered?: boolean; children?: ReactNode; className?: string; start?: number }) {
  const { resources, cwd, onAction, text: replyText } = use(ReplyResourcesContext)
  const { running } = use(ReplyImagesContext)
  const listItems = node?.children.filter((child) => child.type === 'element' && child.tagName === 'li') ?? []
  const firsts = listItems.map((item) => {
    if (item.type !== 'element') return undefined
    let first = item.children.find((child) => child.type !== 'text' || child.value.trim())
    if (first?.type === 'element' && first.tagName === 'p') first = first.children.find((child) => child.type !== 'text' || child.value.trim())
    return first?.type === 'element' ? first : undefined
  })
  const matches = firsts.map((first) => {
    if (!first) return undefined
    if (first.tagName === 'a') return resourceForHref(resources, String(first.properties.href ?? ''))
    if (first.tagName === 'code' && first.children[0]?.type === 'text') {
      const raw = replyText.slice(first.position?.start.offset, first.position?.end.offset)
      const value = first.children[0].value
      return /^`[^`]/.test(raw) ? resources?.find((resource) => resource.ref === value) : undefined
    }
    return undefined
  })
  const rendered = Children.toArray(children).filter((child) => isValidElement(child))
  const description = (index: number) => isValidElement<{ children?: ReactNode }>(rendered[index]) ? resourceDescription(rendered[index].props.children) : null
  // One deck alone still earns its slides card.
  if ((matches.length >= 2 || (matches.length === 1 && matches[0] && 'deck' in matches[0])) && matches.every((match) => match !== undefined) && rendered.length === matches.length) {
    return <ResourceCardList cwd={cwd} onAction={onAction} rows={matches.map((resource, index) => ({ resource: resource!, description: description(index) }))} />
  }
  const links = firsts.map((first) => first?.tagName === 'a' ? parseRichLink(String(first.properties.href ?? '')) : null)
  if (links.length >= 2 && links.every((link) => link !== null) && rendered.length === links.length) {
    return <RichLinkCardList running={running} rows={links.map((link, index) => ({ link: link!, label: hastText(firsts[index]!), description: description(index) }))} />
  }
  return ordered ? <ol {...props}>{children}</ol> : <ul {...props}>{children}</ul>
}
const replyComponents: Components = {
  ...markdownComponents, img: MarkdownImage, a: MarkdownLink, code: MarkdownCode, pre: MarkdownResourcePre,
  ul: MarkdownResourceList, ol: (props) => <MarkdownResourceList {...props} ordered />,
}

/** Local images and resources are attached by the daemon while a reply streams. */
export const Markdown = memo(function Markdown({ text, images, resources, diagrams, embeds, running, itemId, answerable = false }: { text: string; images?: readonly ChatReplyImage[]; resources?: readonly ChatReplyResource[]; diagrams?: readonly ChatReplyDiagram[]; embeds?: readonly ChatReplyEmbed[]; running?: boolean; /** The assistant reply this text is; only its commando-ui blocks take answers. */ itemId?: string; answerable?: boolean }) {
  const actions = use(ResourceActionsContext)
  const reply = useMemo(() => ({ images, embeds, running }), [images, embeds, running])
  const resourceReply = useMemo(() => ({ resources, text, cwd: actions.cwd, onAction: actions.onResourceAction }), [resources, text, actions])
  const uiReply = useMemo(() => ({ itemId, answerable, running }), [itemId, answerable, running])
  const diagramReply = useMemo(() => ({ diagrams, running }), [diagrams, running])
  return (
    <CommandoUiReplyContext value={uiReply}>
    <ReplyImagesContext value={reply}>
      <ReplyResourcesContext value={resourceReply}>
        <ReplyDiagramsContext value={diagramReply}>
          <div className="chat-markdown">
            <ReactMarkdown remarkPlugins={markdownPlugins} rehypePlugins={rehypePlugins} components={replyComponents} urlTransform={keepImageSources}>
              {text}
            </ReactMarkdown>
          </div>
        </ReplyDiagramsContext>
      </ReplyResourcesContext>
    </ReplyImagesContext>
    </CommandoUiReplyContext>
  )
})

function WorkIcon({ item }: { item: WorkItem }) {
  const className = cn('size-3.5', item.status === 'running' ? 'text-primary' : item.status === 'failed' ? 'text-destructive' : 'text-icon-muted')
  if (item.status === 'running') return <LoaderCircle className={cn(className, 'animate-spin')} aria-hidden="true" />
  switch (item.kind) {
    case 'command': return <SquareTerminal className={className} aria-hidden="true" />
    case 'file_change': return <FilePen className={className} aria-hidden="true" />
    case 'request': if (item.requestKind === 'question') return <MessageCircleQuestion className={className} aria-hidden="true" />
      return item.answer?.kind === 'approval' && item.answer.decision !== 'deny'
      ? <ShieldCheck className={className} aria-hidden="true" />
      : <ShieldX className={className} aria-hidden="true" />
    default: return item.toolName === 'Grep' || item.toolName === 'Glob' || item.toolName === 'WebSearch'
      ? <Search className={className} aria-hidden="true" />
      : <Wrench className={className} aria-hidden="true" />
  }
}

function workLabel(item: WorkItem, cwd: string) {
  switch (item.kind) {
    case 'command':
      return <span className="font-mono text-xs text-foreground">{item.command || 'Running a command'}</span>
    case 'file_change':
      return (
        <span>
          {item.toolName === 'Write' ? 'Wrote ' : 'Edited '}
          <span className="font-mono text-xs text-foreground">{shortPath(item.path, cwd)}</span>
        </span>
      )
    case 'request': {
      const answer = item.answer
      if (answer?.kind === 'approval') return `${answer.decision === 'deny' ? 'Denied' : answer.decision === 'allow_always' ? 'Always allowed' : 'Allowed'} ${item.toolName}`
      if (answer?.kind === 'question') return `Answered: ${Object.values(answer.answers).join(' · ')}`
      return `${item.title} (cancelled)`
    }
    default:
      return shortPath(item.title, cwd)
  }
}

function hasDetails(item: WorkItem): boolean {
  switch (item.kind) {
    case 'command': return Boolean(item.output)
    case 'file_change': return Boolean(item.patch || item.output)
    case 'tool': return Boolean(item.detail || item.output || item.images?.length)
    default: return false
  }
}

function PatchView({ patch }: { patch: string }) {
  return (
    <div className="overflow-x-auto rounded-md border border-border bg-card py-1 font-mono text-xs leading-5">
      {patchLines(patch).map((line, index) => (
        <div
          key={index}
          className={cn(
            'whitespace-pre px-2',
            line.kind === 'add' && 'bg-diff-addition text-diff-addition-foreground',
            line.kind === 'del' && 'bg-diff-deletion text-diff-deletion-foreground',
            line.kind === 'gap' && 'text-muted-foreground',
          )}
        >
          {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}{line.text}
        </div>
      ))}
    </div>
  )
}

function Output({ text }: { text: string }) {
  return <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card px-2 py-1.5 font-mono text-xs leading-5 text-secondary-label">{text}</pre>
}

function WorkDetails({ item }: { item: WorkItem }) {
  switch (item.kind) {
    case 'command':
      return <WorkLogDetails>{item.output ? <Output text={item.output} /> : null}</WorkLogDetails>
    case 'file_change':
      return <WorkLogDetails>{item.patch ? <PatchView patch={item.patch} /> : null}{item.isError && item.output ? <Output text={item.output} /> : null}</WorkLogDetails>
    case 'tool':
      return (
        <WorkLogDetails>
          {item.detail ? <Output text={item.detail} /> : null}
          {item.images?.length ? <ImageStrip images={item.images} /> : null}
          {item.output ? <Output text={item.output} /> : null}
        </WorkLogDetails>
      )
    default:
      return null
  }
}

/** Row props that open and close a div-based disclosure from the mouse or keyboard. */
function disclosure(toggle: () => void) {
  return { onClick: toggle, role: 'button', tabIndex: 0, onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle() } } }
}

function DiffCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="shrink-0 font-mono text-2xs"><span className="text-success">+{additions}</span> <span className="text-destructive">−{deletions}</span></span>
}

function WorkEntry({ item, cwd, defaultOpen = false }: { item: WorkItem; cwd: string; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const { onResourceAction } = use(ResourceActionsContext)
  const expandable = hasDetails(item)
  const trailing = item.kind === 'file_change'
    ? <><WorkLogResourceActions path={item.path} onAction={onResourceAction} /><DiffCounts additions={item.additions} deletions={item.deletions} /></>
    : item.kind === 'command' && item.isError
      ? <span className="shrink-0 text-2xs text-destructive">failed</span>
      : null
  return (
    <WorkLogRow
      icon={<WorkIcon item={item} />}
      label={workLabel(item, cwd)}
      trailing={trailing}
      aria-expanded={expandable ? open : undefined}
      {...(expandable ? disclosure(() => setOpen((value) => !value)) : {})}
    >
      {open ? <WorkDetails item={item} /> : null}
    </WorkLogRow>
  )
}

/** Claude's thinking inside an opened stretch: "Thought for 14s", opening to the text. */
function ThoughtEntry({ item, defaultOpen = false }: { item: ReasoningItem; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const expandable = Boolean(item.text)
  return (
    <WorkLogRow
      icon={<Diamond className={cn('size-3 text-primary', item.status === 'running' && 'chat-pulse')} aria-hidden="true" />}
      label={<span className="italic text-muted-foreground">{thoughtLabel(item)}</span>}
      aria-expanded={expandable ? open : undefined}
      {...(expandable ? disclosure(() => setOpen((value) => !value)) : {})}
    >
      {open ? (
        <WorkLogDetails>
          <div className="chat-thought italic text-muted-foreground"><Markdown text={item.text} running={item.status === 'running'} /></div>
        </WorkLogDetails>
      ) : null}
    </WorkLogRow>
  )
}

function SummaryText({ summary }: { summary: ActivitySummary }) {
  return (
    <>
      {summary.edits ? <>{summary.edits.label} <DiffCounts additions={summary.edits.additions} deletions={summary.edits.deletions} /></> : null}
      {summary.edits && summary.rest ? ', ' : null}
      {summary.rest}
    </>
  )
}

/**
 * Everything between two messages as one faint line, so the conversation
 * reads on its own. It brightens on hover and opens to every step in order.
 * While live it names the step running now; failures always show.
 */
function ActivityGroup({ row, cwd }: { row: ActivityRow; cwd: string }) {
  const { now } = use(TimelineContext)
  const [open, setOpen] = useState(false)
  const current = row.live ? [...row.items].reverse().find((item) => item.status === 'running') : undefined
  const summary = activitySummary(row.items, row.live ? now : undefined)
  const done = row.items.filter((item) => item !== current)
  const work = row.items.filter(isWork)
  // A lone step opens already showing its output, diff or thinking.
  const lone = row.items.length === 1 ? row.items[0]! : undefined
  const expandable = !lone || (isWork(lone) ? hasDetails(lone) : Boolean(lone.text))
  let label: ReactNode
  if (current) {
    label = (
      <>
        {current.kind === 'reasoning' ? thoughtLabel(current) : workLabel(current, cwd)}
        {done.some(isWork) ? <> · <SummaryText summary={activitySummary(done)} /></> : null}
      </>
    )
  } else if (work.length === 1) {
    const only = work[0]!
    label = <>{workLabel(only, cwd)}{only.kind === 'file_change' ? <> <DiffCounts additions={only.additions} deletions={only.deletions} /></> : null}</>
  } else {
    label = <SummaryText summary={summary} />
  }
  const line = (
    <>
      <span className="flex size-3 shrink-0 items-center justify-center">
        {current ? <LoaderCircle className="size-3 animate-spin text-primary" aria-hidden="true" /> : <span className="size-1 rounded-full bg-current" aria-hidden="true" />}
      </span>
      <span className="min-w-0 truncate">
        {label}
        {summary.failed ? <span className="text-destructive"> · {summary.failed} failed</span> : null}
        {summary.elapsedMs !== null ? ` · ${elapsedLabel(summary.elapsedMs)}` : null}
      </span>
      {expandable ? <ChevronRight className={cn('size-3 shrink-0 opacity-0 transition group-hover/activity:opacity-100', open && 'rotate-90 opacity-100')} aria-hidden="true" /> : null}
    </>
  )
  const lineClassName = cn(
    'flex min-h-5 w-full min-w-0 items-center gap-2 rounded-md text-left text-xs transition-colors [&_.text-foreground]:text-inherit',
    open || current ? 'text-muted-foreground' : 'text-faint',
    expandable && 'hover:text-muted-foreground',
  )
  return (
    <div className="group/activity -mt-1 pb-3">
      {expandable
        ? <button type="button" className={lineClassName} aria-expanded={open} onClick={() => setOpen((value) => !value)}>{line}</button>
        : <div className={lineClassName}>{line}</div>}
      {open ? (
        <div className="ms-1.5 mt-1 border-s border-border ps-2">
          <WorkLogList>
            {row.items.map((item) => item.kind === 'reasoning'
              ? <ThoughtEntry key={item.id} item={item} defaultOpen={item === lone} />
              : <WorkEntry key={item.id} item={item} cwd={cwd} defaultOpen={item === lone} />)}
          </WorkLogList>
        </div>
      ) : null}
    </div>
  )
}

/** "Implement this plan" messages carry the whole plan; it is already on the card above. */
function UserText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  if (!text.startsWith(PLAN_IMPLEMENTATION_PREFIX)) return <>{text}</>
  const plan = text.slice(PLAN_IMPLEMENTATION_PREFIX.length)
  return (
    <>
      <button type="button" className="flex cursor-pointer items-center gap-1.5 text-left" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <ListChecks className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        Implement the plan: {chatPlanTitle(plan)}
        <ChevronRight className={cn('size-3 shrink-0 text-icon-muted transition-transform', open && 'rotate-90')} aria-hidden="true" />
      </button>
      {open ? <div className="mt-1.5 text-sm text-secondary-label">{plan}</div> : null}
    </>
  )
}

type TurnCardHandlers = Omit<TurnCardActions, 'onOpenPr' | 'onOpenTile'> & {
  onOpenPr?: (repo: string, number: number, tab: PrQuickLookTab) => void
  onOpenTile?: (webPaneId: string) => boolean
}

/**
 * The turn cards' openers, as a value that changes only when an opener appears or goes
 * (or the screenshot folders change), so the memoised cards skip the timeline's re-renders.
 */
function useTurnCardActions(handlers: TurnCardHandlers): TurnCardActions {
  const latest = useRef(handlers)
  latest.current = handlers
  const { onOpenPr, onOpenTile, onShowAsks, onOpenChanges, onOpenScreenshot, onResourceAction, folders } = handlers
  return useMemo<TurnCardActions>(() => ({
    ...(onOpenPr ? { onOpenPr: (repo: string, number: number) => latest.current.onOpenPr?.(repo, number, 'Description') } : {}),
    ...(onOpenTile ? { onOpenTile: (id: string) => { latest.current.onOpenTile?.(id) } } : {}),
    ...(onShowAsks ? { onShowAsks: () => latest.current.onShowAsks?.() } : {}),
    ...(onOpenChanges ? { onOpenChanges: () => latest.current.onOpenChanges?.() } : {}),
    ...(onOpenScreenshot ? { onOpenScreenshot: (...args: Parameters<OpenPaneScreenshot>) => latest.current.onOpenScreenshot?.(...args) } : {}),
    ...(onResourceAction ? { onResourceAction: (...args: Parameters<ResourceActionHandler>) => latest.current.onResourceAction!(...args) } : {}),
    ...(folders ? { folders } : {}),
  }), [Boolean(onOpenPr), Boolean(onOpenTile), Boolean(onShowAsks), Boolean(onOpenChanges), Boolean(onOpenScreenshot), Boolean(onResourceAction), folders])
}

export interface ChatFocusMessageRequest {
  itemId?: string
  text?: string
  seq: number
}

function AsideFromHere({ item }: { item: ChatItem }) {
  const context = use(TimelineContext)
  return context.onAsideFromHere && !item.parentToolUseId ? <button type="button" className="chat-message-aside-action" onClick={() => context.onAsideFromHere?.(item)}>↳ Aside from here</button> : null
}

function Row({ row, cwd, highlighted }: { row: QuietTimelineRow; cwd: string; highlighted?: boolean }) {
  const context = use(TimelineContext)
  switch (row.kind) {
    case 'user': {
      const segments = parseAsideReports(row.item.text)
      if (row.item.tileEvents?.length) {
        return (
          <div className="flex flex-col items-end gap-1.5 pb-3 pt-1" data-chat-item-id={row.item.id}>
            {row.item.tileEvents.map((event) => event.kind === 'autofix'
              ? <div key={event.id} className="self-stretch"><AutofixCard event={event} {...(context.onOpenPr ? { onOpenPr: context.onOpenPr } : {})} /></div>
              : <TileEventCard key={event.id} event={event} {...(context.onOpenTile ? { onOpenTile: context.onOpenTile } : {})} />)}
            <AsideFromHere item={row.item} />
          </div>
        )
      }
      // Commando pushed this prompt, but its card is no longer on record.
      if (parseTileEventIds(row.item.text).length) {
        return (
          <div className="flex flex-col items-end gap-1.5 pb-3 pt-1" data-chat-item-id={row.item.id}>
            <div className="self-stretch"><CommandoPromptCard text={row.item.text} /></div>
            <AsideFromHere item={row.item} />
          </div>
        )
      }
      return (
        <div className="flex flex-col items-end gap-1.5 pb-3 pt-1" data-chat-item-id={row.item.id} data-user-message="">
          {row.item.steered || row.item.relayTo ? (
            <span className="flex max-w-[85%] items-center gap-1 text-2xs text-muted-foreground">
              {row.item.relayTo ? <MessageSquareShare className="size-3" aria-hidden="true" /> : <Rabbit className="size-3" aria-hidden="true" />}
              <span className="truncate">{row.item.relayTo ? `To @${row.item.relayTo.label}, relayed through main ${context.provider}` : `Steered: sent while ${context.provider} worked`}</span>
            </span>
          ) : null}
          {row.item.images?.length ? <ImageStrip images={row.item.images} className="max-w-[85%] justify-end" /> : null}
          {segments.map((segment, index) => segment.kind === 'report' ? (
            <div key={index} className={cn('chat-aside-report-bubble', highlighted && 'chat-message-highlight')}>
              <div className="chat-aside-report-source"><span>From aside</span><strong>{segment.title}</strong>
                {context.onOpenReport ? <button type="button" onClick={() => context.onOpenReport?.(segment)}>Open aside ↗</button> : null}</div>
              <Markdown text={segment.body} />
            </div>
          ) : (
            <div key={index} className={cn(
              'max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm border border-border bg-message px-3.5 py-2 text-base text-foreground',
              highlighted && 'chat-message-highlight',
            )}>
              <UserText text={segment.text} />
            </div>
          ))}
          <AsideFromHere item={row.item} />
        </div>
      )
    }
    case 'plan':
      return <PlanCard item={row.item} markdown={Markdown} {...(context.onSavePlan ? { onSave: context.onSavePlan } : {})} />
    case 'subagents':
      return <SubagentGroup row={row} items={context.items} now={context.now} onTask={context.onTask} controlsDisabled={context.controlsDisabled} {...(context.onOpenSubagent ? { onOpen: context.onOpenSubagent } : {})} />
    case 'assistant': {
      const asks = context.askMarkers?.get(row.item.id)
      return (
        <div className="chat-reply pb-3" data-chat-item-id={row.item.id} {...(asks ? { 'data-ask-anchor': row.item.id } : {})}>
          <Markdown text={row.item.text} images={row.item.images} resources={row.item.resources} diagrams={row.item.diagrams} embeds={row.item.embeds} running={row.item.status === 'running'} itemId={row.item.id} answerable />
          {asks ? (
            <button type="button" className="chat-ask-marker" onClick={context.onShowAsks}>
              <span className="chat-ask-marker-diamond" aria-hidden="true">◆</span>
              Asked you {asks === 1 ? '1 thing' : `${asks} things`}: see Waiting on you
            </button>
          ) : null}
          <AsideFromHere item={row.item} />
        </div>
      )
    }
    case 'activity':
      return <ActivityGroup row={row} cwd={cwd} />
    case 'notice':
      if (row.item.level === 'info' && isHandoffNotice(row.item.text)) {
        const label = handoffDividerLabel(row.item.text)
        return (
          <div
            role="separator"
            aria-label={label}
            data-testid="chat-handoff-divider"
            className="my-3 flex items-center gap-3 text-2xs font-medium text-muted-foreground"
          >
            <span className="h-px flex-1 bg-border" aria-hidden="true" />
            <span className="shrink-0 whitespace-nowrap">{label}</span>
            <span className="h-px flex-1 bg-border" aria-hidden="true" />
          </div>
        )
      }
      return (
        <div className={cn('flex items-start gap-1.5 pb-2 text-xs', row.item.level === 'error' ? 'text-destructive' : 'text-muted-foreground')}>
          {row.item.level === 'error' ? <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" /> : <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />}
          <span className="whitespace-pre-wrap break-words"><NoticeText text={row.item.text} /></span>
        </div>
      )
  }
}

/** Space left above a message the arrows scroll to. */
const JUMP_MARGIN = 12

/**
 * Where the arrows would scroll: to the user's message above the view, or the
 * next one below it. `tops` are the messages' offsets in the scroller, in order.
 */
export function userMessageJumps(tops: readonly number[], scrollTop: number, maxScrollTop: number): { previous?: number; next?: number } {
  const targets = tops.map((top) => Math.max(0, top - JUMP_MARGIN))
  const previous = targets.filter((target) => target < scrollTop - 4).at(-1)
  const next = scrollTop < maxScrollTop - 4 ? targets.find((target) => target > scrollTop + 4) : undefined
  return { ...(previous !== undefined ? { previous } : {}), ...(next !== undefined ? { next: Math.min(next, maxScrollTop) } : {}) }
}

function userMessageTops(element: HTMLElement): number[] {
  const origin = element.getBoundingClientRect().top - element.scrollTop
  return [...element.querySelectorAll<HTMLElement>('[data-user-message]')].map((node) => node.getBoundingClientRect().top - origin)
}

/** Small arrows that step between the messages the user sent. */
const UserMessageNav = memo(function UserMessageNav({ scroller, content }: { scroller: RefObject<HTMLDivElement | null>; content: unknown }) {
  const [shown, setShown] = useState({ up: false, down: false })
  // What was last asked for. Measuring runs in a layout effect on every new set of rows, and a
  // setShown there, even one that keeps the value, can re-render synchronously; so call it only on a change.
  const latest = useRef(shown)
  const measure = useRef<() => void>(() => undefined)
  measure.current = () => {
    const element = scroller.current
    if (!element || element.clientHeight === 0) return
    const jumps = userMessageJumps(userMessageTops(element), element.scrollTop, element.scrollHeight - element.clientHeight)
    const next = { up: jumps.previous !== undefined, down: jumps.next !== undefined }
    if (latest.current.up === next.up && latest.current.down === next.down) return
    latest.current = next
    setShown(next)
  }
  useEffect(() => {
    const element = scroller.current
    if (!element) return
    let frame = 0
    const onChange = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; measure.current() })
    }
    element.addEventListener('scroll', onChange, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(onChange)
    observer?.observe(element)
    return () => {
      element.removeEventListener('scroll', onChange)
      observer?.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [scroller])
  useLayoutEffect(() => measure.current(), [content])

  const jump = (direction: 'previous' | 'next') => {
    const element = scroller.current
    if (!element) return
    const top = userMessageJumps(userMessageTops(element), element.scrollTop, element.scrollHeight - element.clientHeight)[direction]
    if (top === undefined) return
    if (typeof element.scrollTo === 'function') element.scrollTo({ top, behavior: 'smooth' })
    else element.scrollTop = top
  }
  if (!shown.up && !shown.down) return null
  const button = 'flex size-6 items-center justify-center rounded-full border border-border bg-background/80 text-muted-foreground opacity-70 shadow-sm backdrop-blur-sm transition-opacity hover:text-foreground hover:opacity-100 disabled:invisible'
  return (
    <div className="absolute bottom-3 right-3 flex flex-col gap-1" data-testid="user-message-nav">
      <button type="button" className={button} disabled={!shown.up} aria-label="Previous message you sent" title="Previous message you sent" onClick={() => jump('previous')}>
        <ChevronUp className="size-3.5" aria-hidden="true" />
      </button>
      <button type="button" className={button} disabled={!shown.down} aria-label="Next message you sent" title="Next message you sent" onClick={() => jump('next')}>
        <ChevronDown className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  )
})

export function ChatTimeline({ provider = 'claude', items, cwd, working, scope, header, footer, emptyText, onOpenSubagent, onSavePlan, onTask, controlsDisabled, userMessageCard, onOpenTile, onOpenPr, onResourceAction, onUiAnswer, queuedAnswers, refusedAnswers, askMarkers, onShowAsks, openBlockAsks, focusMessage, onFocusMessageHandled, onOpenReport, onAsideFromHere, asideMarkers, turnRecords, turnCardActions }: {
  /** This pane's finished-turn records; each gets a card after its turn. */
  turnRecords?: readonly TurnRecord[]
  /** Openers the turn cards need beyond the timeline's own. */
  turnCardActions?: Pick<TurnCardActions, 'onOpenChanges' | 'folders' | 'onOpenScreenshot'>
  onOpenReport?: (report: AsideReport) => void
  onAsideFromHere?: (item: ChatItem) => void
  asideMarkers?: { itemId: string; id: string; title: string; status: string; onSelect: () => void }[]
  provider?: ChatProvider
  items: readonly ChatItem[]
  cwd: string
  working: boolean
  /** A subagent's Agent call id to show its transcript; the main conversation otherwise. */
  scope?: string
  /** Shown above the first row (a subagent's task). */
  header?: ReactNode
  userMessageCard?: { itemId: string; content: ReactNode }
  footer?: ReactNode
  emptyText?: string
  onOpenSubagent?: (toolUseId: string) => void
  onSavePlan?: SavePlan
  onTask?: (action: ChatTaskAction, agent: SubagentItem) => void
  controlsDisabled?: boolean
  /** Brings a redline/canvas card's tile forward; false when it is gone. */
  onOpenTile?: (webPaneId: string) => boolean
  onResourceAction?: ResourceActionHandler
  /** Sends a commando-ui answer as a chat message; absent while the pane can't send, which disables the blocks. */
  onUiAnswer?: (text: string) => string | void
  /** Request ids of answers the host refused. */
  refusedAnswers?: readonly string[]
  /** Texts queued to send when the turn ends; a queued answer already counts as given. */
  queuedAnswers?: readonly string[]
  /** Opens an auto-fix card's PR in the side panel. */
  onOpenPr?: (repo: string, number: number, tab: PrQuickLookTab) => void
  /** Replies where the agent raised asks that are still open, by item id, with how many. */
  askMarkers?: ReadonlyMap<string, number>
  /** Blocks also listed in "Waiting on you", by `blockAskId`. */
  openBlockAsks?: ReadonlySet<string>
  /** Opens the Waiting on you tray. */
  onShowAsks?: () => void
  /** Scrolls to and briefly highlights a specific user message. */
  focusMessage?: ChatFocusMessageRequest
  onFocusMessageHandled?: (seq: number) => void
}) {
  const rows = useMemo(() => mergeActivityRows(deriveTimelineRows(items, scope)), [items, scope])
  // Decorations sit outside the derived rows. Updating a marker never changes
  // message counts or the scroll-to-latest effect's dependencies.
  const markersByRow = new Map<number, NonNullable<typeof asideMarkers>>()
  for (const marker of asideMarkers ?? []) {
    const turn = items.find((item) => item.id === marker.itemId)?.turnId
    if (!turn) continue
    let last = -1
    rows.forEach((row, index) => {
      const entries = 'item' in row ? [row.item] : row.items
      if (entries.some((item) => item.turnId === turn)) last = index
    })
    if (last >= 0) markersByRow.set(last, [...(markersByRow.get(last) ?? []), marker])
  }
  // Cards sit outside the rows too, so a record arriving re-renders only its card.
  const cardsByRow = useMemo(() => scope || !turnRecords?.length ? NO_CARDS : turnCardRows(rows, recordsByChatTurn(items, turnRecords)),
    [rows, items, turnRecords, scope])
  const cardActions = useTurnCardActions({ onOpenPr, onOpenTile, onShowAsks, onResourceAction, ...turnCardActions })
  const live = rows.some((row) => (row.kind === 'subagents' || row.kind === 'activity') && row.live)
  const now = useNow(live)
  const context = useMemo(() => ({ items, now, onOpenReport, onAsideFromHere, provider: providerLabel({ provider }), onTask, controlsDisabled, ...(onOpenSubagent ? { onOpenSubagent } : {}), ...(onSavePlan ? { onSavePlan } : {}), ...(onOpenTile ? { onOpenTile } : {}), ...(onOpenPr ? { onOpenPr } : {}), ...(askMarkers?.size ? { askMarkers } : {}), ...(onShowAsks ? { onShowAsks } : {}) }), [items, now, provider, onOpenReport, onAsideFromHere, onOpenSubagent, onSavePlan, onTask, controlsDisabled, onOpenTile, onOpenPr, askMarkers, onShowAsks])
  const resourceActions = useMemo(() => ({ cwd, onResourceAction }), [cwd, onResourceAction])
  const positionsRef = useRef<ReturnType<typeof stableAnswerPositions>>({ replyOrder: new Map(), userMessages: [], keys: [] })
  const positions = (positionsRef.current = stableAnswerPositions(positionsRef.current, items))
  // Rebuilt only when user or assistant messages come or go (positions keeps its identity otherwise), so streaming flushes
  // don't rescan replies. A reply's blocks only matter against a user message after it, which changes positions anyway.
  const reviewOwnersMap = useMemo(() => reviewOwners(items.flatMap((item) => item.kind === 'assistant_message' && positions.replyOrder.has(item.id)
    ? [{ order: positions.replyOrder.get(item.id)!, headers: replyReviewHeaders(item) }] : [])), [positions])
  const uiActions = useMemo(() => ({
    ...(onUiAnswer ? { onAnswer: onUiAnswer } : {}), positions, queued: queuedAnswers ?? NO_QUEUED, refused: refusedAnswers ?? NO_QUEUED, reviewOwners: reviewOwnersMap,
    ...(openBlockAsks?.size ? { openAsks: openBlockAsks } : {}), ...(onShowAsks ? { onShowAsks } : {}),
  }), [onUiAnswer, positions, queuedAnswers, refusedAnswers, reviewOwnersMap, openBlockAsks, onShowAsks])
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const lastTop = useRef(0)
  const [scrolledUp, setScrolledUp] = useState(false)
  const [highlightedItemId, setHighlightedItemId] = useState<string | null>(null)
  const handledFocusSeq = useRef<number | null>(null)

  useEffect(() => {
    if (!focusMessage || handledFocusSeq.current === focusMessage.seq) return
    const targetNeedle = focusMessage.text ? normalizeMessageSearchText(focusMessage.text) : undefined
    const matched = rows.find((row) => row.kind === 'user' && (
      (focusMessage.itemId && row.item.id === focusMessage.itemId)
      || (targetNeedle && normalizeMessageSearchText(stripAttachmentNotes(row.item.text)) === targetNeedle)
    ))
    if (!matched || matched.kind !== 'user') return
    const node = scroller.current?.querySelector<HTMLElement>(`[data-chat-item-id="${CSS.escape(matched.item.id)}"]`)
    if (!node) return
    handledFocusSeq.current = focusMessage.seq
    pinned.current = false
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
    setHighlightedItemId(matched.item.id)
    onFocusMessageHandled?.(focusMessage.seq)
    const timer = window.setTimeout(() => {
      setHighlightedItemId((current) => current === matched.item.id ? null : current)
    }, 2400)
    return () => window.clearTimeout(timer)
  }, [focusMessage, rows, onFocusMessageHandled])

  useLayoutEffect(() => {
    const element = scroller.current
    if (element && pinned.current) element.scrollTop = element.scrollHeight
    // A turn card can arrive after the last reply and the idle status; it grows the end like a row does.
  }, [rows, working, cardsByRow])

  useEffect(() => {
    const element = scroller.current
    if (!element) return
    // WebKit resets a hidden timeline's scroll position (e.g. behind a maximised side-panel tab)
    // and reports the reset as a scroll once it shows again. Ignore scrolls until the observer
    // sees it visible, then put the position back.
    let hidden = false
    const onScroll = () => {
      if (hidden || element.clientHeight === 0) return
      pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48
      lastTop.current = element.scrollTop
      setScrolledUp(!pinned.current)
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      const visible = element.clientHeight > 0
      if (visible && hidden) element.scrollTop = pinned.current ? element.scrollHeight : lastTop.current
      hidden = !visible
    })
    observer?.observe(element)
    return () => {
      element.removeEventListener('scroll', onScroll)
      observer?.disconnect()
    }
  }, [])

  const jumpToEnd = () => {
    const element = scroller.current
    if (!element) return
    pinned.current = true
    setScrolledUp(false)
    element.scrollTop = element.scrollHeight
  }

  // A card the user sent after the latest activity doesn't end that activity.
  const last = [...rows].reverse().find((row) => !(row.kind === 'user' && row.item.tileEvents?.length))
  const streaming = last?.kind === 'assistant' && last.item.status === 'running'
  const liveWork = (last?.kind === 'activity' || last?.kind === 'subagents') && last.live
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} className="chat-timeline min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-4" data-testid="chat-timeline">
        <div className="mx-auto w-full max-w-[var(--chat-content-max-width)]">
          {header}
          <ResourceActionsContext value={resourceActions}>
            <CommandoUiActionsContext value={uiActions}>
            <TimelineContext value={context}>
            <TurnCardActionsContext value={cardActions}>
              {rows.length === 0 && !header ? (
                <div className="py-10 text-center text-sm text-muted-foreground">{emptyText ?? `Ask ${providerLabel({ provider })} anything about this folder.`}</div>
              ) : rows.flatMap((row, index) => {
                // One flat keyed list, so a card whose turn grows a row moves without remounting (and keeps its expanded state).
                const card = cardsByRow.get(index)
                return [
                  <div key={row.id} className="chat-message-row">
                    {row.kind === 'user' && row.item.id === userMessageCard?.itemId
                      ? <div className="flex flex-col items-end" data-chat-item-id={row.item.id} data-user-message="">{userMessageCard.content}<AsideFromHere item={row.item} /></div>
                      : <Row row={row} cwd={cwd} highlighted={row.kind === 'user' && row.item.id === highlightedItemId} />}
                  </div>,
                  ...(markersByRow.get(index) ?? []).map((marker) => <button key={`aside-marker:${marker.id}`} type="button" className={`chat-aside-marker${marker.status === 'closed' || marker.status === 'Opened as chat' ? ' is-closed' : ''}`} onClick={marker.onSelect}>↳ Aside: {marker.title} · {marker.status}</button>),
                  ...(card ? [<TurnCard key={`turn-card:${card.turnKey}`} record={card} cwd={cwd} />] : []),
                ]
              })}
            </TurnCardActionsContext>
            </TimelineContext>
            </CommandoUiActionsContext>
          </ResourceActionsContext>
          {working && !streaming && !liveWork ? (
            <div className="flex items-center gap-1.5 pb-3 text-sm text-muted-foreground">
              <span className="size-1.5 rounded-full bg-primary chat-pulse" aria-hidden="true" />
              Working…
            </div>
          ) : null}
          {footer}
        </div>
      </div>
      <UserMessageNav scroller={scroller} content={rows} />
      {scrolledUp ? (
        <Button variant="outline" size="sm" className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-md" onClick={jumpToEnd}>
          <ArrowDown aria-hidden="true" />
          Jump to latest
        </Button>
      ) : null}
    </div>
  )
}
