import { createContext, memo, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ActivityIndicator, FlatList, Image, Platform, Pressable, ScrollView, StyleSheet, Text, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'
import Feather from '@expo/vector-icons/Feather'
import * as Clipboard from 'expo-clipboard'

import { parseAsideReports, type AsideReport, PLAN_IMPLEMENTATION_PREFIX, chatPlanTitle, isChatVideoId, type ChatImageRef, type ChatItem } from '@commando/agent-chat'
import {
  canCollapsePlan,
  collapsedPlanPreview,
  deriveTimelineRows,
  mergeActivityRows,
  activitySummary,
  type QuietTimelineRow,
  type ActivityRow,
  patchLines,
  planBody,
  shortPath,
  thoughtLabel,
  type PlanItem,
  type ReasoningItem,
  type TimelineRow,
  type WorkItem,
} from '@commando/chat-timeline'

import { providerPresentation } from '../ui/providerPresentation'
import { WorkingPulse } from '../ui/ChatIndicator'
import { useTheme } from '../theme'
import { withAlpha } from '../ui/primitives'
import { ImageViewer, type ViewableImage } from './ImageViewer'
import { chatImageUri } from './images'
import { VideoTile } from './VideoTile'
import { Markdown } from './Markdown'
import { RenderBoundary } from './RenderBoundary'
import { AnswerPositionsContext, NO_POSITIONS, stableAnswerPositions } from './replyContext'
import { SubagentGroup, useNow, type SubagentTask } from './Subagents'
import { ChatEventCard } from './TileEventCard'
import { isNearTimelineEnd, shouldFollowTimeline, type TimelineScrollReason } from './timelineScroll'
import { TurnCard } from './TurnCard'
import { recordsByChatTurn, turnCardRows } from '@commando/turn-cards'
import type { TurnRecord } from '@commando/turn-recap'

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'

/** What rows need beyond their own item: where images load from, the session folder, and how a chat card opens its tile. */
const TimelineContext = createContext<{
  baseUrl: string
  cwd: string
  provider: string
  onOpenTile?: ((webPaneId: string) => void) | undefined
  onOpenReport?: ((report: AsideReport) => void) | undefined
  openTileIds?: ReadonlySet<string> | undefined
  /** Whether replies' commando-ui blocks take answers; a subagent's never do. */
  answerable: boolean
}>({ baseUrl: '', cwd: '', provider: 'Agent', answerable: true })

/**
 * What subagent rows need: every item (their metrics read the subagent's own),
 * a clock that ticks while one is live, and what opening or stopping one does.
 * Apart from TimelineContext so the clock only re-renders subagent rows.
 */
const SubagentContext = createContext<{
  items: readonly ChatItem[]
  now: number
  provider: string
  onOpenSubagent?: ((toolUseId: string) => void) | undefined
  onTask?: SubagentTask | undefined
  controlsDisabled?: boolean | undefined
}>({ items: [], now: 0, provider: 'Agent' })

/** Replies the agent asked its open questions in (how many each), and how the inline marker opens the tray. */
const AskMarkersContext = createContext<{ markers?: ReadonlyMap<string, number> | undefined; onShowAsks?: (() => void) | undefined }>({})

type Entry = QuietTimelineRow | { kind: 'working'; id: 'working' }

const NO_CARDS: ReadonlyMap<number, TurnRecord> = new Map()

/** The rows that hold `itemId`, for a jump back to where the agent asked. */
function rowHolding(entries: readonly Entry[], itemId: string): number {
  return entries.findIndex((entry) => entry.kind !== 'working' && ('item' in entry ? entry.item.id === itemId : entry.items.some((item) => item.id === itemId)))
}

/**
 * The chat's turns, drawn from the same rows as the web's ChatTimeline:
 * messages, collapsed work groups, thoughts, notices and plan cards. The list
 * follows the newest turn on open/send and while already near the bottom.
 * A reader who scrolls up keeps their place while the agent streams.
 */
export function ChatTimeline({ active = true, answerable = true, items, cwd, baseUrl, working, provider, sendVersion = 0, omittedItems = 0, onLoadEarlier, scope, header, footer, emptyText, onOpenSubagent, onTask, controlsDisabled, onOpenTile, openTileIds, onOpenReport, turnRecords, askMarkers, onShowAsks, focusItem, onFocused }: {
  active?: boolean
  /** The current conversation's finished turns; each gets a card after its last reply. */
  turnRecords?: readonly TurnRecord[] | undefined
  /** Replies that asked the open questions, with how many each. */
  askMarkers?: ReadonlyMap<string, number> | undefined
  onShowAsks?: (() => void) | undefined
  /** Scrolls to this item (a jump back to where the agent asked) once; `onFocused` says it was used, so a remount doesn't jump again. */
  focusItem?: { id: string; nonce: number } | undefined
  onFocused?: (() => void) | undefined
  /**
   * Whether the replies' commando-ui blocks take answers. A subagent's view
   * passes false: an answer would go to the main agent, which never asked.
   */
  answerable?: boolean
  sendVersion?: number
  /** Older items the daemon left on the Mac (a bounded replay), and how to fetch them. */
  omittedItems?: number
  onLoadEarlier?: () => void
  provider?: string
  items: readonly ChatItem[]
  cwd: string
  baseUrl: string
  working: boolean
  /** One subagent's conversation (its Agent call's id) instead of main's. */
  scope?: string | undefined
  /** Above the turns (a subagent's task); hides the empty prompt. */
  header?: ReactNode
  footer?: ReactNode
  emptyText?: string | undefined
  /** Opens a subagent's view from its row. */
  onOpenSubagent?: ((toolUseId: string) => void) | undefined
  onTask?: SubagentTask | undefined
  controlsDisabled?: boolean | undefined
  /** Opens a redline or canvas tile from its chat card; only tiles in `openTileIds` still exist. */
  onOpenTile?: ((webPaneId: string) => void) | undefined
  onOpenReport?: ((report: AsideReport) => void) | undefined
  openTileIds?: ReadonlySet<string> | undefined
}): React.JSX.Element {
  const theme = useTheme()
  const rows = useMemo(() => mergeActivityRows(deriveTimelineRows(items, scope)), [items, scope])
  // A card the user sent after the latest activity doesn't end that activity.
  const last = rows.findLast((row) => !(row.kind === 'user' && row.item.tileEvents?.length))
  const streaming = last?.kind === 'assistant' && last.item.status === 'running'
  const liveWork = (last?.kind === 'activity' || last?.kind === 'subagents') && last.live
  const data = useMemo<Entry[]>(() => {
    const entries: Entry[] = rows.slice()
    return working && !streaming && !liveWork ? [...entries, { kind: 'working', id: 'working' }] : entries
  }, [rows, working, streaming, liveWork])
  // Cards sit outside the rows, so a record arriving re-renders only its card.
  const cardsByRow = useMemo(() => scope || !turnRecords?.length ? NO_CARDS : turnCardRows(rows, recordsByChatTurn(items, turnRecords)), [rows, items, turnRecords, scope])
  const asks = useMemo(() => ({ markers: askMarkers, onShowAsks }), [askMarkers, onShowAsks])
  const context = useMemo(() => ({ baseUrl, cwd, provider: providerPresentation(provider).name, onOpenTile, openTileIds, onOpenReport, answerable }), [baseUrl, cwd, provider, onOpenTile, openTileIds, onOpenReport, answerable])
  const now = useNow(rows.some((row) => row.kind === 'subagents' && row.live))
  const subagents = useMemo(() => ({ items, now, provider: context.provider, onOpenSubagent, onTask, controlsDisabled }), [items, now, context.provider, onOpenSubagent, onTask, controlsDisabled])
  // Where each reply sits among the user's messages, so a commando-ui block finds the answer given after it.
  const lastPositions = useRef(NO_POSITIONS)
  const positions = useMemo(() => (lastPositions.current = stableAnswerPositions(lastPositions.current, items)), [items])
  const list = useRef<FlatList<Entry>>(null)
  const [scrolledBack, setScrolledBack] = useState(false)
  const following = useRef(true)
  const userScrolling = useRef(false)
  const frame = useRef<number | null>(null)
  const previousSend = useRef(sendVersion)
  const follow = useCallback((reason: TimelineScrollReason) => {
    if (!active || !shouldFollowTimeline(reason, following.current, userScrolling.current)) return
    following.current = true
    userScrolling.current = false
    setScrolledBack(false)
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    // Content/viewport measurements must land before scrolling, including keyboard resize.
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      list.current?.scrollToEnd({ animated: false })
    })
  }, [active])
  const opened = useRef(false)
  // A jump waiting to land (opened from a subagent's view) takes the place of the open scroll to the end.
  const pendingJump = useRef(focusItem)
  pendingJump.current = focusItem
  useLayoutEffect(() => {
    if (active && !opened.current) { opened.current = true; if (!pendingJump.current) follow('open') }
    // Cancel before a frame can scroll a thread that has just been hidden.
    return () => { if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null } }
  }, [follow])
  useLayoutEffect(() => {
    if (sendVersion === previousSend.current) return
    previousSend.current = sendVersion
    follow('send')
  }, [sendVersion, follow])
  const jumpTo = useCallback((index: number) => {
    following.current = false
    setScrolledBack(true)
    list.current?.scrollToIndex({ index, animated: true, viewPosition: 0.25 })
  }, [])
  useEffect(() => {
    if (!focusItem || !active) return
    const index = rowHolding(data, focusItem.id)
    if (index >= 0) jumpTo(index)
    // Used up: the owner clears it, so a remount or coming back on screen doesn't jump again.
    onFocused?.()
    // Only a new jump scrolls; the rows changing under it don't.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusItem?.nonce, focusItem?.id, active])
  const trackPosition = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!active) return
    following.current = isNearTimelineEnd(event.nativeEvent)
    setScrolledBack(!following.current)
  }

  const beginUserScroll = () => {
    if (!active) return
    userScrolling.current = true
    following.current = false
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
  }
  const endUserScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    // iOS also ends a programmatic scrollToEnd with onMomentumScrollEnd; following it
    // would scroll again every frame and swallow taps on the rows.
    if (!active || !userScrolling.current) return
    trackPosition(event)
    userScrolling.current = false
    follow('content')
  }

  return (
    <TimelineContext value={context}>
      <AskMarkersContext value={asks}>
      <SubagentContext value={subagents}>
      <AnswerPositionsContext value={positions}>
      <View testID="chat-timeline-viewport" style={styles.viewport}>
        <FlatList
          contentContainerStyle={[styles.content, data.length === 0 && styles.emptyContent]}
          data={data}
          // SafeAreaView and our own header already account for iOS chrome.
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustContentInsets={false}
          automaticallyAdjustKeyboardInsets={false}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          keyExtractor={(entry) => entry.id}
          ListHeaderComponent={(omittedItems > 0 && onLoadEarlier) || header ? (<>
            {omittedItems > 0 && onLoadEarlier ? <Pressable
              accessibilityLabel={`Load ${omittedItems} earlier ${omittedItems === 1 ? 'item' : 'items'}`}
              accessibilityRole="button"
              onPress={onLoadEarlier}
              style={[styles.earlier, { borderColor: theme.border }]}
              testID="chat-load-earlier"
            >
              <Text style={[styles.earlierLabel, { color: theme.muted }]}>
                {omittedItems} earlier {omittedItems === 1 ? 'item is' : 'items are'} on your Mac · <Text style={{ color: theme.accent }}>Load</Text>
              </Text>
            </Pressable> : null}
            {header}
          </>) : null}
          ListEmptyComponent={header ? null : (
            <View style={styles.empty}>
              <Text style={[styles.emptyText, { color: theme.muted }]}>{emptyText ?? `Ask ${context.provider} anything about this folder.`}</Text>
            </View>
          )}
          ListFooterComponent={footer ? <>{footer}</> : null}
          onLayout={() => follow('resize')}
          onContentSizeChange={() => follow('content')}
          onScrollBeginDrag={beginUserScroll}
          onScroll={(event) => { if (userScrolling.current) trackPosition(event) }}
          onScrollEndDrag={endUserScroll}
          onMomentumScrollBegin={beginUserScroll}
          onMomentumScrollEnd={endUserScroll}
          ref={list}
          extraData={cardsByRow}
          onScrollToIndexFailed={(info) => {
            // Rows above haven't been measured yet: get close, then land on it once they have.
            list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false })
            requestAnimationFrame(() => { if (info.index < data.length) list.current?.scrollToIndex({ index: info.index, animated: true, viewPosition: 0.25 }) })
          }}
          renderItem={({ item, index }) => {
            const card = cardsByRow.get(index)
            return card ? <><Row entry={item} /><TurnCard cwd={cwd} record={card} /></> : <Row entry={item} />
          }}
          scrollEventThrottle={100}
          style={styles.list}
          testID="chat-timeline"
        />
        {scrolledBack ? (
          <Pressable
            accessibilityLabel="Jump to the newest turn"
            accessibilityRole="button"
            onPress={() => follow('jump')}
            style={[styles.jump, { backgroundColor: withAlpha(theme.accent, 0.9) }]}
          >
            <Text style={[styles.jumpLabel, { color: theme.accentInk }]}>Jump to latest</Text>
          </Pressable>
        ) : null}
      </View>
      </AnswerPositionsContext>
      </SubagentContext>
      </AskMarkersContext>
    </TimelineContext>
  )
}

/** How long a reply's status line ("Path copied") stays. */
const REPLY_NOTICE_MS = 2_500

/**
 * A reply, with what the daemon attached to it: local images loaded from the
 * paired Mac, path chips, diagrams, embeds and commando-ui blocks. A chip's
 * action reports back in a short line under the reply.
 */
function AssistantRow({ item }: { item: Extract<ChatItem, { kind: 'assistant_message' }> }) {
  const theme = useTheme()
  const { baseUrl, cwd, answerable } = use(TimelineContext)
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), REPLY_NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])
  return (
    <View style={styles.assistant}>
      <RenderBoundary fallback={<Text selectable style={[styles.replyFallback, { color: theme.textSoft }]}>{item.text}</Text>} resetKey={item.text} what="A reply">
      <Markdown
        text={item.text}
        images={item.images}
        resources={item.resources}
        diagrams={item.diagrams}
        embeds={item.embeds}
        baseUrl={baseUrl}
        cwd={cwd}
        running={item.status === 'running'}
        itemId={item.id}
        answerable={answerable}
        notify={setNotice}
      />
      </RenderBoundary>
      {notice ? <Text accessibilityLiveRegion="polite" accessibilityRole="text" style={[styles.replyNotice, { color: theme.muted }]} testID="chat-reply-notice">{notice}</Text> : null}
      <AskMarker itemId={item.id} />
    </View>
  )
}

/** "Asked you 2 things: see Waiting on you" under the reply that asked them, opening the tray. */
function AskMarker({ itemId }: { itemId: string }): React.JSX.Element | null {
  const theme = useTheme()
  const { markers, onShowAsks } = use(AskMarkersContext)
  const count = markers?.get(itemId)
  if (!count) return null
  return (
    <Pressable accessibilityRole="button" disabled={!onShowAsks} hitSlop={6} onPress={onShowAsks} style={styles.askMarker} testID="ask-marker">
      <Text style={[styles.askMarkerText, { color: theme.muted }]}>
        <Text style={{ color: theme.purple }}>◆ </Text>Asked you {count === 1 ? '1 thing' : `${count} things`}: see Waiting on you
      </Text>
    </Pressable>
  )
}

const Row = memo(function Row({ entry }: { entry: Entry }) {
  const theme = useTheme()
  switch (entry.kind) {
    case 'working':
      return (
        <View style={styles.working}>
          <WorkingPulse />
          <Text style={[styles.mutedLine, { color: theme.muted }]}>Working…</Text>
        </View>
      )
    case 'user':
      return <UserRow item={entry.item} />
    case 'assistant':
      return <AssistantRow item={entry.item} />
    case 'activity':
      return <WorkGroup row={entry} />
    case 'notice':
      return (
        <View style={styles.notice}>
          <Feather color={entry.item.level === 'error' ? theme.red : theme.muted} name={entry.item.level === 'error' ? 'alert-circle' : 'info'} size={13} style={styles.noticeIcon} />
          <Text selectable style={[styles.noticeText, { color: entry.item.level === 'error' ? theme.red : theme.muted }]}>{entry.item.text}</Text>
        </View>
      )
    case 'plan':
      return <PlanCard item={entry.item} />
    case 'subagents':
      return <SubagentRow row={entry} />
  }
})

function UserRow({ item }: { item: Extract<ChatItem, { kind: 'user_message' }> }): React.JSX.Element {
  const theme = useTheme()
  const { provider, onOpenTile, openTileIds, onOpenReport } = use(TimelineContext)
  const segments = parseAsideReports(item.text)
  // A message Commando sent for a redline, canvas or auto-fix is its card, not the prompt it typed.
  if (item.tileEvents?.length) {
    return (
      <View style={styles.cards}>
        {item.tileEvents.map((event) => (
          <ChatEventCard
            event={event}
            key={event.id}
            onOpenTile={event.kind !== 'autofix' && openTileIds?.has(event.webPaneId) ? onOpenTile : undefined}
          />
        ))}
      </View>
    )
  }
  return (
    <View style={styles.userRow}>
      {item.steered || item.relayTo ? (
        <View style={styles.userTag}>
          <Feather color={theme.muted} name={item.relayTo ? 'share' : 'zap'} size={11} />
          <Text numberOfLines={1} style={[styles.userTagText, { color: theme.muted }]}>
            {item.relayTo ? `To @${item.relayTo.label}, relayed through main ${provider}` : `Steered: sent while ${provider} worked`}
          </Text>
        </View>
      ) : null}
      {item.images?.length ? <ImageStrip images={item.images} /> : null}
      {segments.map((segment, index) => (
        <View key={index} testID={segment.kind === 'report' ? 'aside-report-bubble' : undefined} style={[styles.bubble,
          segment.kind === 'report' ? [styles.reportBubble, { backgroundColor: withAlpha(theme.cyan, 0.08), borderColor: withAlpha(theme.cyan, 0.3) }] : { backgroundColor: theme.surfaceSoft }]}>
          {segment.kind === 'report' ? <>
            <View testID="aside-report-header" style={styles.reportHeader}>
              <View style={styles.reportHeading}>
                <Text style={[styles.reportTag, { color: theme.cyan, backgroundColor: withAlpha(theme.cyan, 0.12) }]}>From aside</Text>
                <Text numberOfLines={2} style={[styles.reportTitle, { color: theme.textSoft }]}>{segment.title}</Text>
              </View>
              {onOpenReport ? <Pressable accessibilityRole="button" accessibilityLabel={`Open aside ${segment.title}`} onPress={() => onOpenReport(segment)} style={styles.reportLink}><Text style={{ color: theme.cyan }}>Open aside</Text></Pressable> : null}
            </View>
            <View testID="aside-report-body" style={styles.reportBody}><Markdown text={segment.body} /></View>
          </> : <UserText text={segment.text} />}
        </View>
      ))}
    </View>
  )
}

/** "Implement this plan" messages carry the whole plan; it is already on the card above. */
function UserText({ text }: { text: string }): React.JSX.Element {
  const theme = useTheme()
  const [open, setOpen] = useState(false)
  if (!text.startsWith(PLAN_IMPLEMENTATION_PREFIX)) {
    return <Text selectable style={[styles.userText, { color: theme.text }]}>{text}</Text>
  }
  const plan = text.slice(PLAN_IMPLEMENTATION_PREFIX.length)
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((value) => !value)}>
      <Text style={[styles.userText, { color: theme.text }]}>
        Implement the plan: {chatPlanTitle(plan)} {open ? '▾' : '▸'}
      </Text>
      {open ? <Text selectable style={[styles.planText, { color: theme.textSoft }]}>{plan}</Text> : null}
    </Pressable>
  )
}

export function ImageStrip({ images }: { images: readonly ChatImageRef[] }): React.JSX.Element {
  const { baseUrl } = use(TimelineContext)
  const theme = useTheme()
  const [open, setOpen] = useState<ViewableImage | null>(null)
  return (
    <>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.images} style={styles.imagesScroll}>
        {images.map((image, index) => {
          // The phone doesn't play attached videos yet; it marks them.
          if (isChatVideoId(image.id)) return <VideoTile key={image.id} name={image.name ?? `Video ${index + 1}`} style={styles.image} />
          const viewable = { uri: chatImageUri(baseUrl, image.id), name: image.name ?? `Image ${index + 1}` }
          return (
            <Pressable key={image.id} onPress={() => setOpen(viewable)} accessibilityRole="imagebutton" accessibilityLabel={`Open ${viewable.name}`}>
              <Image
                accessibilityLabel={image.name ?? 'Attached image'}
                source={{ uri: viewable.uri }}
                style={[styles.image, { borderColor: theme.border, backgroundColor: theme.surface }]}
              />
            </Pressable>
          )
        })}
      </ScrollView>
      <ImageViewer image={open} onClose={() => setOpen(null)} />
    </>
  )
}

function workIcon(item: WorkItem): React.ComponentProps<typeof Feather>['name'] {
  switch (item.kind) {
    case 'command': return 'terminal'
    case 'file_change': return 'edit-3'
    case 'request':
      if (item.requestKind === 'question') return 'help-circle'
      return item.answer?.kind === 'approval' && item.answer.decision !== 'deny' ? 'shield' : 'shield-off'
    default:
      return item.toolName === 'Grep' || item.toolName === 'Glob' || item.toolName === 'WebSearch' ? 'search' : 'tool'
  }
}

function workLabel(item: WorkItem, cwd: string): string {
  switch (item.kind) {
    case 'command': return item.command || 'Running a command'
    case 'file_change': return `${item.toolName === 'Write' ? 'Wrote' : 'Edited'} ${shortPath(item.path, cwd)}`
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

function WorkEntry({ item }: { item: WorkItem }): React.JSX.Element {
  const theme = useTheme()
  const { cwd } = use(TimelineContext)
  const [open, setOpen] = useState(false)
  const expandable = hasDetails(item)
  const color = item.status === 'failed' ? theme.red : theme.muted
  return (
    <View>
      <Pressable
        accessibilityRole={expandable ? 'button' : 'text'}
        accessibilityState={expandable ? { expanded: open } : {}}
        disabled={!expandable}
        onPress={() => setOpen((value) => !value)}
        style={styles.workLine}
      >
        <View style={styles.workIcon}>
          {item.status === 'running'
            ? <ActivityIndicator color={theme.accent} size="small" style={styles.spinner} />
            : <Feather color={color} name={workIcon(item)} size={13} />}
        </View>
        <Text numberOfLines={1} style={[styles.workLabel, { color: theme.textSoft }, item.kind === 'command' && styles.mono]}>
          {workLabel(item, cwd)}
        </Text>
        {item.kind === 'file_change' ? (
          <Text style={styles.counts}>
            <Text style={{ color: theme.green }}>+{item.additions}</Text> <Text style={{ color: theme.red }}>−{item.deletions}</Text>
          </Text>
        ) : item.kind === 'command' && item.isError ? (
          <Text style={[styles.counts, { color: theme.red }]}>failed</Text>
        ) : null}
      </Pressable>
      {open ? <WorkDetails item={item} /> : null}
    </View>
  )
}

function WorkDetails({ item }: { item: WorkItem }): React.JSX.Element | null {
  switch (item.kind) {
    case 'command':
      return item.output ? <View style={styles.details}><Output text={item.output} /></View> : null
    case 'file_change':
      return (
        <View style={styles.details}>
          {item.patch ? <PatchView patch={item.patch} /> : null}
          {item.isError && item.output ? <Output text={item.output} /> : null}
        </View>
      )
    case 'tool':
      return (
        <View style={styles.details}>
          {item.detail ? <Output text={item.detail} /> : null}
          {item.images?.length ? <ImageStrip images={item.images} /> : null}
          {item.output ? <Output text={item.output} /> : null}
        </View>
      )
    default:
      return null
  }
}

/** The tail of a long output: the end is what tells you how a command went. */
const OUTPUT_TAIL = 6_000

function Output({ text }: { text: string }): React.JSX.Element {
  const theme = useTheme()
  const shown = text.length > OUTPUT_TAIL ? `…${text.slice(-OUTPUT_TAIL)}` : text
  return (
    <ScrollView horizontal style={[styles.output, { backgroundColor: theme.surface, borderColor: theme.border }]} contentContainerStyle={styles.outputContent}>
      <Text selectable style={[styles.outputText, { color: theme.textSoft }]}>{shown}</Text>
    </ScrollView>
  )
}

function PatchView({ patch }: { patch: string }): React.JSX.Element {
  const theme = useTheme()
  return (
    <ScrollView horizontal style={[styles.output, { backgroundColor: theme.surface, borderColor: theme.border }]} contentContainerStyle={styles.outputContent}>
      <View>
        {patchLines(patch).map((line, index) => (
          <Text
            key={index}
            style={[
              styles.outputText,
              { color: line.kind === 'add' ? theme.green : line.kind === 'del' ? theme.red : line.kind === 'gap' ? theme.textDim : theme.textSoft },
              line.kind === 'add' && { backgroundColor: withAlpha(theme.green, 0.08) },
              line.kind === 'del' && { backgroundColor: withAlpha(theme.red, 0.08) },
            ]}
          >
            {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}{line.text}
          </Text>
        ))}
      </View>
    </ScrollView>
  )
}

function WorkGroup({ row }: { row: ActivityRow }): React.JSX.Element {
  const theme = useTheme()
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  // Live groups show their rows; finished ones fold to a summary unless opened.
  const open = userOpen ?? row.live
  const summary = activitySummary(row.items)
  const label = [summary.edits?.label, summary.rest].filter(Boolean).join(', ')
  if (row.items.length === 1 && row.items[0]!.kind === 'reasoning') return <ThoughtRow item={row.items[0]!} />
  return (
    <View style={[styles.work, { backgroundColor: 'transparent', borderColor: theme.border }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setUserOpen(!open)}
        style={styles.workHead}
      >
        {row.live
          ? <ActivityIndicator color={theme.accent} size="small" style={styles.spinner} />
          : <Feather color={theme.muted} name={open ? 'chevron-down' : 'chevron-right'} size={14} />}
        <Text numberOfLines={open ? undefined : 1} style={[styles.workSummary, { color: theme.textSoft }]}>{label}{summary.failed ? ` · ${summary.failed} failed` : ''}</Text>
      </Pressable>
      {open ? (
        <View style={[styles.workList, { borderLeftColor: theme.border }]}>
          {row.items.map((item) => item.kind === 'reasoning' ? <ThoughtRow item={item} key={item.id} /> : <WorkEntry item={item} key={item.id} />)}
        </View>
      ) : null}
    </View>
  )
}

/** Claude's thinking summary: a collapsed "Thought for 14s" row that opens to the text. */
function ThoughtRow({ item }: { item: ReasoningItem }): React.JSX.Element {
  const theme = useTheme()
  const [open, setOpen] = useState(false)
  const expandable = Boolean(item.text)
  return (
    <View style={styles.thought}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open, disabled: !expandable }}
        disabled={!expandable}
        onPress={() => setOpen((value) => !value)}
        style={styles.thoughtHead}
      >
        <Text style={{ color: theme.accent, fontSize: 11 }}>◆</Text>
        <Text style={[styles.mutedLine, { color: theme.muted }]}>{thoughtLabel(item)}</Text>
        {expandable ? <Feather color={theme.textDim} name={open ? 'chevron-down' : 'chevron-right'} size={13} /> : null}
      </Pressable>
      {open ? (
        <View style={[styles.thoughtBody, { borderLeftColor: theme.border }]}>
          <Markdown text={item.text} tone="thought" />
        </View>
      ) : null}
    </View>
  )
}

function PlanCard({ item }: { item: PlanItem }): React.JSX.Element {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const collapsible = canCollapsePlan(item.text)
  const collapsed = collapsible && !expanded
  const copy = () => {
    Clipboard.setStringAsync(`${item.text.trimEnd()}\n`).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }, () => undefined)
  }
  return (
    <View accessibilityLabel="Plan" style={[styles.plan, { backgroundColor: theme.surface, borderColor: theme.border }]} testID="plan-card">
      <View style={styles.planHead}>
        <View style={[styles.planTag, { backgroundColor: theme.surfaceSoft }]}>
          <Feather color={theme.accent} name="list" size={11} />
          <Text style={[styles.planTagText, { color: theme.accent }]}>PLAN</Text>
        </View>
        <Text numberOfLines={1} style={[styles.planTitle, { color: theme.text }]}>{chatPlanTitle(item.text)}</Text>
        <Pressable accessibilityLabel={copied ? 'Copied' : 'Copy plan'} accessibilityRole="button" hitSlop={8} onPress={copy}>
          <Feather color={copied ? theme.green : theme.muted} name={copied ? 'check' : 'copy'} size={15} />
        </Pressable>
      </View>
      <Markdown text={collapsed ? collapsedPlanPreview(item.text) : planBody(item.text)} />
      {collapsible ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((value) => !value)}
          style={[styles.planToggle, { borderColor: theme.borderMid }]}
        >
          <Text style={[styles.planToggleText, { color: theme.textSoft }]}>{expanded ? 'Collapse plan' : 'Expand plan'}</Text>
        </Pressable>
      ) : null}
    </View>
  )
}

/** A turn's subagents: state, metrics, and (for SDK ones) a way into their own transcript. */
function SubagentRow({ row }: { row: Extract<TimelineRow, { kind: 'subagents' }> }): React.JSX.Element {
  const { items, now, provider, onOpenSubagent, onTask, controlsDisabled } = use(SubagentContext)
  return <SubagentGroup controlsDisabled={controlsDisabled} items={items} now={now} onOpen={onOpenSubagent} onTask={onTask} provider={provider} row={row} />
}

const styles = StyleSheet.create({
  askMarker: { alignSelf: 'flex-start', marginTop: 4 },
  askMarkerText: { fontSize: 12 },
  cards: { gap: 6, paddingTop: 4, paddingBottom: 20 },
  // Height belongs to the flex viewport, never to the transcript's intrinsic size.
  viewport: { flex: 1, height: 0, minHeight: 0, overflow: 'hidden' },
  list: { flex: 1, height: 0, minHeight: 0 },
  jump: { position: 'absolute', right: 16, bottom: 10, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  jumpLabel: { fontSize: 12.5, fontWeight: '700' },
  earlier: { alignSelf: 'center', borderWidth: 1, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, marginBottom: 12 },
  earlierLabel: { fontSize: 12.5 },
  content: { paddingHorizontal: 20, paddingVertical: 24, width: '100%', maxWidth: 776, alignSelf: 'center' },
  emptyContent: { flexGrow: 1 },
  empty: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  emptyText: { fontSize: 14 },
  working: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 },
  pulse: { width: 6, height: 6, borderRadius: 3 },
  mutedLine: { fontSize: 13.5 },
  userRow: { alignItems: 'flex-end', gap: 6, paddingTop: 4, paddingBottom: 24 },
  userTag: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '85%' },
  userTagText: { fontSize: 11.5 },
  bubble: { maxWidth: '88%', borderWidth: 0, borderRadius: 18, borderBottomRightRadius: 5, paddingHorizontal: 12, paddingVertical: 8 },
  reportBubble: { width: '88%', borderWidth: 1, gap: 8, flexShrink: 0 },
  reportHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  reportHeading: { flex: 1, minWidth: 0, gap: 4 },
  reportTag: { alignSelf: 'flex-start', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, fontSize: 10.5, fontWeight: '700' },
  reportTitle: { fontSize: 12.5, fontWeight: '600' },
  reportLink: { flexShrink: 0, paddingVertical: 4 },
  reportBody: { alignSelf: 'stretch', flexShrink: 0, minWidth: 0 },
  userText: { fontSize: 15, lineHeight: 21 },
  planText: { fontSize: 13.5, lineHeight: 19, marginTop: 6 },
  imagesScroll: { flexGrow: 0, maxWidth: '85%' },
  images: { gap: 6 },
  image: { width: 72, height: 72, borderRadius: 10, borderWidth: 1 },
  assistant: { paddingBottom: 24 },
  replyNotice: { fontSize: 12, marginTop: 6 },
  replyFallback: { fontSize: 15, lineHeight: 21 },
  notice: { flexDirection: 'row', gap: 6, paddingBottom: 10 },
  noticeIcon: { marginTop: 2 },
  noticeText: { flex: 1, fontSize: 12.5, lineHeight: 18 },
  workSingle: { paddingBottom: 8 },
  work: { paddingVertical: 6, marginBottom: 16 },
  workHead: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36 },
  workSummary: { flex: 1, fontSize: 13.5, fontWeight: '600' },
  workList: { marginLeft: 6, paddingLeft: 6, borderLeftWidth: 1, marginTop: 2 },
  workLine: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 36 },
  workIcon: { width: 18, alignItems: 'center' },
  spinner: { transform: [{ scale: 0.7 }] },
  workLabel: { flex: 1, fontSize: 13.5 },
  mono: { fontFamily: MONO, fontSize: 12 },
  counts: { fontFamily: MONO, fontSize: 11.5 },
  details: { marginLeft: 24, gap: 6, paddingBottom: 6 },
  output: { maxHeight: 260, borderWidth: 1, borderRadius: 8 },
  outputContent: { paddingHorizontal: 8, paddingVertical: 6 },
  outputText: { fontFamily: MONO, fontSize: 11.5, lineHeight: 16 },
  thought: { paddingBottom: 8 },
  thoughtHead: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 36 },
  thoughtBody: { marginLeft: 5, paddingLeft: 10, borderLeftWidth: 2, marginTop: 2 },
  plan: { borderWidth: 1, borderRadius: 14, padding: 12, gap: 8, marginBottom: 12 },
  planHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  planTag: { flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  planTagText: { fontSize: 10.5, fontWeight: '700', letterSpacing: 0.8 },
  planTitle: { flex: 1, fontSize: 14, fontWeight: '600' },
  planToggle: { alignSelf: 'center', borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 5 },
  planToggleText: { fontSize: 12.5, fontWeight: '600' },
})
