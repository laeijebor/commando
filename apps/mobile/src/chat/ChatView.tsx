import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'
import { router } from 'expo-router'

import { hostTakesTurnFlow, type ChatItem, type ChatLogin, type ChatSessionStatus, type ChatState, type ChatSubagentTranscript, type ChatTaskAction } from '@commando/agent-chat'
import { findSubagent, relaysToSubagents, subagentLabel, subagentLive, switcherSubagents } from '@commando/chat-subagents'
import { pendingRequests, withExternalAgentRuns, type SubagentItem } from '@commando/chat-timeline'
import { parseTileEventIds, withTileEvents, type ChatCardEvent } from '@commando/chat-tile-events'

import type { PaneScreenshotFolder, SessionAsk } from '@commando/protocol'
import { askAnchors, askMarkerCounts, paneAsks } from '@commando/pane-asks'
import { conversationRecords } from '@commando/turn-cards'

import type { DaemonClient } from '../daemon/client'
import { useDaemonStore } from '../daemon/store'
import { useScreenshotViewer } from '../pane/ScreenshotViewer'
import type { ConnectionPhase } from '../daemon/state'
import type { Host } from '../hosts/types'
import { routeParams } from '../layout/routeParams'
import { usePanePrs } from '../pane/usePanePrs'
import { useTheme } from '../theme'
import { providerPresentation } from '../ui/providerPresentation'
import { Button, withAlpha } from '../ui/primitives'
import { useChatChannel, type ChatChannel } from './channel'
import { ChatComposer } from './ChatComposer'
import { ChatTimeline } from './ChatTimeline'
import { Markdown } from './Markdown'
import { RequestCard } from './RequestCard'
import { useExternalRuns, useTileEvents } from './store'
import { AsideThreads, type ThreadOptions } from './AsideThreads'
import { AgentSwitcher, SubagentHeader, useNow } from './Subagents'
import { prKey, ReplyServicesContext, type KnownPr, type ReplyServices, type ResourceTileAction } from './replyContext'
import { requestResourceAction } from './resourceActions'
import { AskTray } from './AskTray'
import { askAnswersMessage, askReplyInsert, type AskAnswer, type AskReplyInsert } from './asks'
import { TurnCardActionsContext, type TurnCardActions } from './TurnCard'

type TranscriptState = { loading: true } | ({ loading: false } & ChatSubagentTranscript)

/**
 * The cards that belong to the loaded part of the chat. The phone loads a
 * bounded copy of a long chat, so a card from before its first message would
 * otherwise sit at the top as if it had just happened; it shows again once
 * "Load earlier" brings its turn in.
 */
export function loadedTileEvents(items: readonly ChatItem[], events: readonly ChatCardEvent[], omittedItems: number): readonly ChatCardEvent[] {
  if (!omittedItems || !events.length) return events
  const first = items.find((item) => !item.parentToolUseId)?.createdAt
  if (first === undefined) return []
  const referenced = new Set(items.flatMap((item) => (item.kind === 'user_message' ? parseTileEventIds(item.text) : [])))
  return events.filter((event) => event.at >= first || referenced.has(event.id))
}

/** The nav subtitle's word for where the chat is. */
export function chatStatusWord(status: ChatSessionStatus): string {
  switch (status) {
    case 'running': return 'working'
    case 'waiting': return 'needs you'
    case 'starting': return 'starting'
    case 'idle': return 'idle'
    case 'closed': return 'ended'
    case 'error': return 'stopped'
  }
}

/**
 * A chat pane drawn natively (slice 1c·3): the turns, the oldest open
 * request, and the composer. The phone's pane screen and the iPad cockpit's
 * centre column both show it, through `PaneView`.
 */
export function ChatView(props: Omit<React.ComponentProps<typeof ChatThread>, 'mainPaneId'>): React.JSX.Element {
  return <AsideThreads key={`${props.host.id}:${props.chat.paneId}`} host={props.host} main={props.chat} client={props.client} phase={props.phase}
    renderThread={(chat, options) => <ChatThread {...props} chat={chat} mainPaneId={props.chat.paneId} threadOptions={options}
      onOpenTile={chat.session.aside ? undefined : props.onOpenTile} openTileIds={chat.session.aside ? undefined : props.openTileIds} />} />
}

function ChatThread({ host, chat, mainPaneId, client, phase, onOpenTile, openTileIds, threadOptions }: {
  threadOptions?: ThreadOptions
  host: Host
  chat: ChatState
  /** The tmux pane the chat runs in; an aside's resources open beside it. */
  mainPaneId: string
  client: DaemonClient | undefined
  phase: ConnectionPhase
  /** Opens a redline or canvas tile from its chat card. */
  onOpenTile?: ((webPaneId: string) => void) | undefined
  /** The tiles that still exist, so a card for a closed one offers no Open. */
  openTileIds?: ReadonlySet<string> | undefined
}): React.JSX.Element {
  const theme = useTheme()
  const active = threadOptions?.active ?? true
  const [sendVersion, setSendVersion] = useState(0)
  const { channel, sendError, dismissSendError, actionError, dismissActionError } = useChatChannel(client, chat.paneId)
  // The new-aside composer uses Main's channel, with an empty timeline of its own.
  const timelineKey = threadOptions?.newAside ? undefined : chat.paneId
  const externalRuns = useExternalRuns(host.id, timelineKey)
  // External runs (`codex exec`, `claude -p`) join the turn that launched them, as on the web.
  const items = useMemo(() => (externalRuns.length ? withExternalAgentRuns(chat.items, externalRuns) : chat.items), [chat.items, externalRuns])
  const tileEvents = useTileEvents(host.id, timelineKey, chat.session.sessionId)
  // Cards only join the main timeline; requests and subagents read the conversation itself.
  const timelineItems = useMemo(() => {
    const shown = loadedTileEvents(items, tileEvents, chat.omittedItems ?? 0)
    return shown.length ? withTileEvents(items, shown, chat.session.sessionId) : items
  }, [items, tileEvents, chat.omittedItems, chat.session.sessionId])
  const requests = useMemo(() => pendingRequests(chat.items), [chat.items])
  const connected = phase === 'live'
  const hostConnected = connected && chat.hostConnected
  const working = chat.session.status === 'running'
  const provider = providerPresentation(chat.session.provider).name
  const view = useSubagentView(items, channel, hostTakesTurnFlow(chat.session))
  const { agent, agents, relay } = view
  const request = requests[0]
  const replyServices = useReplyServices({ host, chat, mainPaneId, channel, connected, active, sendError: sendError?.refused, onSent: () => setSendVersion((version) => version + 1) })
  const pane = usePaneContext(host.id, mainPaneId, !chat.session.aside && !threadOptions?.newAside)
  const asks = pane.asks
  const turnRecords = useMemo(() => conversationRecords(pane.turnRecords, chat.session), [pane.turnRecords, chat.session.provider, chat.session.sessionId])
  const anchors = useMemo(() => askAnchors(items, asks), [items, asks])
  const askMarkers = useMemo(() => askMarkerCounts(anchors), [anchors])
  const anchored = useMemo(() => new Set(anchors.keys()), [anchors])
  const [askTraySignal, setAskTraySignal] = useState(0)
  const [askReply, setAskReply] = useState<AskReplyInsert>()
  const [focusItem, setFocusItem] = useState<{ id: string; nonce: number }>()
  const showAsks = useCallback(() => setAskTraySignal((value) => value + 1), [])
  const clearFocus = useCallback(() => setFocusItem(undefined), [])
  // Answers follow the composer's rules: none while the host would drop them, and while the
  // turn runs (or waits on a request) they queue like a typed message would.
  const asksDisabled = !channel || !connected || !chat.hostConnected || chat.session.status === 'closed' || chat.session.status === 'error'
    || (chat.session.provider !== 'cursor' && Boolean(chat.session.claudeCodeSwitch))
  const answerAsks = (answers: readonly AskAnswer[]) => {
    if (!channel) return
    const { text, options } = askAnswersMessage(answers)
    const queue = (chat.session.status === 'running' || chat.session.status === 'waiting') && hostTakesTurnFlow(chat.session)
    channel.send(text, undefined, { ...(queue ? { delivery: 'queue' as const } : {}), ...options })
    setSendVersion((version) => version + 1)
  }
  // An answer goes to the main agent, never to a subagent picked for a relay.
  const replyToAsk = (ask: SessionAsk, picked: readonly AskAnswer[], current?: string) => {
    view.setRelay(undefined)
    setAskReply((previous) => askReplyInsert((previous?.id ?? 0) + 1, ask, picked, current))
  }
  const jumpToAsk = (ask: SessionAsk) => {
    const id = anchors.get(ask.key)
    if (!id) return
    view.select(undefined)
    setFocusItem((previous) => ({ id, nonce: (previous?.nonce ?? 0) + 1 }))
  }
  const screenshots = useScreenshotViewer(host)
  const cardActions = useMemo<TurnCardActions>(() => ({
    onOpenPr: replyServices.openPr,
    ...(onOpenTile && openTileIds ? { onOpenTile: (id: string) => { if (openTileIds.has(id)) onOpenTile(id) } } : {}),
    ...(asks.length ? { onShowAsks: showAsks } : {}),
    folders: pane.screenshots,
    onOpenScreenshot: (folder) => { void screenshots.open(folder) },
  }), [replyServices.openPr, onOpenTile, openTileIds, asks.length, showAsks, pane.screenshots, screenshots.open])
  // A reconnect that finishes within the grace period changes nothing on screen.
  const reconnecting = useLingering(!connected, RECONNECT_BANNER_DELAY_MS)
  const banner = reconnecting
    ? 'Reconnecting to Commando… The agent keeps working in its pane.'
    : !chat.hostConnected
      ? 'The agent host is disconnected. It keeps working in its pane and will reconnect.'
      : null

  return (
    <ReplyServicesContext value={replyServices}>
    <TurnCardActionsContext value={cardActions}>
    <View style={styles.root} testID="chat-view">
      {banner ? <Banner icon="wifi-off" text={banner} tone="amber" /> : null}
      {chat.session.status === 'error' && chat.session.error ? <Banner icon="alert-circle" text={chat.session.error} tone="red" /> : null}
      {agent ? (
        <>
          <SubagentHeader
            agent={agent}
            disabled={!hostConnected}
            items={items}
            now={view.now}
            onBack={() => view.select(undefined)}
            onMessage={relaysToSubagents(chat.session.provider) ? () => agent.agentId && view.setRelay({ agentId: agent.agentId, label: subagentLabel(agent) }) : undefined}
            onTask={view.task}
            provider={provider}
          />
          <SubagentTimeline
            active={active}
            agent={agent}
            baseUrl={host.baseUrl}
            cwd={chat.session.cwd}
            items={items}
            key={agent.id}
            onOpenSubagent={view.select}
            onRetry={view.retryTranscript}
            provider={chat.session.provider}
            transcript={agent.agentId ? view.transcripts[agent.agentId] : undefined}
          />
        </>
      ) : (
        <ChatTimeline
          active={active}
          baseUrl={host.baseUrl}
          omittedItems={chat.omittedItems}
          onLoadEarlier={channel ? () => channel.loadHistory() : undefined}
          controlsDisabled={!connected}
          cwd={chat.session.cwd}
          items={timelineItems}
          onOpenSubagent={view.turnFlow ? view.select : undefined}
          onOpenReport={threadOptions?.onOpenReport}
          onOpenTile={onOpenTile}
          onTask={view.task}
          openTileIds={openTileIds}
          provider={chat.session.provider}
          sendVersion={sendVersion}
          working={working}
          turnRecords={turnRecords}
          {...(askMarkers.size ? { askMarkers, onShowAsks: showAsks } : {})}
          focusItem={focusItem}
          onFocused={clearFocus}
        />
      )}
      {agents.length ? (
        <AgentSwitcher
          agents={agents}
          disabled={!hostConnected}
          externalDisabled={!connected}
          items={items}
          now={view.now}
          onSelect={view.select}
          onTask={view.task}
          provider={provider}
          viewing={view.viewing}
        />
      ) : null}
      {chat.session.claudeCodeSwitch ? (
        <Banner
          icon="terminal"
          text={chat.session.claudeCodeSwitch === 'after_turn' ? 'Switching to Claude Code when this turn ends…' : 'Switching to Claude Code…'}
          tone="accent"
        />
      ) : null}
      {chat.session.login ? (
        <CursorLoginBanner
          disabled={!hostConnected || !channel}
          login={chat.session.login}
          onSend={(text) => { channel?.send(text) }}
        />
      ) : null}
      {request && channel ? (
        <RequestCard
          provider={chat.session.provider}
          cwd={chat.session.cwd}
          disabled={!hostConnected}
          key={request.requestId}
          onAnswer={(answer) => channel.answer(request.requestId, answer)}
          pendingCount={requests.length}
          request={request}
        />
      ) : null}
      {asks.length ? (
        <AskTray host={host} paneId={chat.paneId} anchored={anchored} asks={asks} disabled={asksDisabled} onAnswer={answerAsks} onJump={jumpToAsk} onReply={replyToAsk} openSignal={askTraySignal} />
      ) : null}
      {channel ? (
        <View testID="chat-composer-dock" style={styles.composerDock}><ChatComposer
          askReply={askReply}
          openAsks={asks}
          active={active}
          newAside={threadOptions?.newAside}
          composerDisabled={threadOptions?.composerDisabled}
          onStartAside={threadOptions?.onStartAside}
          reportDraft={threadOptions?.reportDraft}
          onReportDraftTaken={threadOptions?.onReportDraftTaken}
          actionError={actionError}
          carried={chat.carried}
          channel={channel}
          commands={chat.commands}
          host={host}
          hostConnected={hostConnected}
          onSend={() => setSendVersion((version) => version + 1)}
          onDismissActionError={dismissActionError}
          onDismissSendError={dismissSendError}
          {...(relay ? { relayTarget: relay, onClearRelay: () => view.setRelay(undefined) } : {})}
          sendError={sendError}
          session={chat.session}
        /></View>
      ) : (
        <Text style={[styles.waiting, { color: theme.muted }]}>Connecting…</Text>
      )}
      {screenshots.viewer}
    </View>
    </TurnCardActionsContext>
    </ReplyServicesContext>
  )
}

const NO_ASKS: readonly SessionAsk[] = []
const NO_FOLDERS: readonly PaneScreenshotFolder[] = []

/**
 * What the daemon knows about the chat's pane beyond the chat: its open asks,
 * its finished turns and its screenshot folders. An aside has none of its own.
 * Narrow selectors, so a status change elsewhere doesn't re-render the chat.
 */
function usePaneContext(hostId: string, paneId: string, main: boolean) {
  const brief = useDaemonStore((state) => (main ? state.byHost[hostId]?.briefs[paneId] : undefined))
  const targetId = useDaemonStore((state) => (main ? state.byHost[hostId]?.snapshot?.panes.find((pane) => pane.id === paneId)?.targetId : undefined))
  const turnRecords = useDaemonStore((state) => (targetId ? state.byHost[hostId]?.turnRecords[targetId] : undefined))
  const asks = useMemo(() => (brief ? paneAsks(brief, targetId ? { targetId } : undefined) : NO_ASKS), [brief, targetId])
  return { asks, turnRecords, screenshots: brief?.screenshots ?? NO_FOLDERS }
}

const NO_PANES: readonly string[] = []
const NO_TEXTS: readonly string[] = []

/** A reply links a GitHub pull request somewhere, so its chips want the pane's PR list. */
function linksPullRequests(items: readonly ChatItem[]): boolean {
  return items.some((item) => item.kind === 'assistant_message' && item.text.includes('github.com/') && item.text.includes('/pull/'))
}

/**
 * What the chat's rich blocks can do from the phone, as the web's ChatPane
 * wires them: open a file or deck as a tile on the Mac (the pane's resource
 * route), open a linked PR in the app's PR screen, and send a commando-ui
 * answer as a chat message. Answers follow the composer's rules: none while
 * the host would drop them, and queued like a typed message while the turn
 * runs. PR state comes from the pane's linked-PR list, read only once a
 * reply links a PR.
 */
function useReplyServices({ host, chat, mainPaneId, channel, connected, active, sendError, onSent }: {
  host: Host
  chat: ChatState
  mainPaneId: string
  channel: ChatChannel | null
  connected: boolean
  active: boolean
  sendError: readonly { requestId: string }[] | undefined
  onSent: () => void
}): ReplyServices {
  const { session } = chat
  const wantsPrs = useMemo(() => linksPullRequests(chat.items), [chat.items])
  const panePrs = usePanePrs(host, wantsPrs ? [mainPaneId] : NO_PANES, active && connected)[0]?.data?.pullRequests
  const prs = useMemo(() => new Map<string, KnownPr>((panePrs ?? []).map((pr) => [prKey(pr.repo, pr.number), { title: pr.title, state: pr.state === 'open' && pr.isDraft ? 'draft' : pr.state }])), [panePrs])
  const askBusy = session.status === 'running' || session.status === 'waiting'
  const answersDisabled = !channel || !connected || !chat.hostConnected || session.status === 'closed' || session.status === 'error'
    || (session.provider !== 'cursor' && Boolean(session.claudeCodeSwitch))
  // Stable, so streaming flushes don't re-render every block: the changing inputs are read from a ref.
  const send = useRef({ channel, queue: false, onSent })
  send.current = { channel, queue: askBusy && hostTakesTurnFlow(session), onSent }
  const onAnswer = useCallback((text: string) => {
    const { channel: current, queue, onSent: sent } = send.current
    if (!current) return undefined
    const id = current.send(text, undefined, queue ? { delivery: 'queue' } : {})
    sent()
    return id
  }, [])
  const resourceAction = useCallback((path: string, action: ResourceTileAction) => requestResourceAction(host, mainPaneId, path, action), [host, mainPaneId])
  const openPr = useCallback((repo: string, number: number) => {
    router.push({ pathname: '/(host)/[hostId]/pr/[number]', params: routeParams({ hostId: host.id, number: String(number), repo, paneId: mainPaneId, from: 'chat' }) })
  }, [host.id, mainPaneId])
  const queue = session.queue
  const queued = useMemo(() => (queue?.length ? queue.map((message) => message.text.trim()) : NO_TEXTS), [queue])
  const refused = useMemo(() => (sendError?.length ? sendError.map((entry) => entry.requestId) : NO_TEXTS), [sendError])
  return useMemo<ReplyServices>(() => ({
    resourceAction,
    openPr,
    prs,
    queued,
    refused,
    ...(answersDisabled ? {} : { onAnswer }),
  }), [resourceAction, openPr, prs, queued, refused, answersDisabled, onAnswer])
}

/** How long the socket may be down before the chat says it is reconnecting. */
export const RECONNECT_BANNER_DELAY_MS = 2_000

/** True once `value` has held for `delayMs`; false again as soon as it stops. */
function useLingering(value: boolean, delayMs: number): boolean {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (!value) {
      setHeld(false)
      return
    }
    const timer = setTimeout(() => setHeld(true), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return value && held
}

/**
 * Which agent the chat shows (main, or one subagent by its Agent call's id),
 * the transcripts read for subagents with no live items, and the relay
 * target, as the web's ChatPane keeps them.
 */
function useSubagentView(items: readonly ChatItem[], channel: ChatChannel | null, turnFlowHost: boolean) {
  const [viewing, setViewing] = useState<string | undefined>()
  const [relay, setRelay] = useState<{ agentId: string; label: string } | undefined>()
  const [transcripts, setTranscripts] = useState<Record<string, TranscriptState>>({})
  const turnFlow = turnFlowHost && Boolean(channel)
  const agent = viewing ? findSubagent(items, viewing) : undefined
  const agents = useMemo(() => (channel ? switcherSubagents(items, viewing).filter((entry) => turnFlow || entry.runtime) : []), [channel, items, viewing, turnFlow])
  const now = useNow(agents.some(subagentLive) || Boolean(agent && subagentLive(agent)))

  // A subagent with no live items (after a resume, or from before this chat opened) is read from its saved transcript.
  const agentId = agent?.agentId
  const hasOwnItems = useMemo(() => Boolean(agent && items.some((item) => item.parentToolUseId === agent.id)), [agent, items])
  const needsTranscript = Boolean(agent && agentId && !hasOwnItems && channel && !transcripts[agentId])
  useEffect(() => {
    if (!needsTranscript || !agentId || !channel) return
    // Not cancelled when the effect re-runs: marking it loading is what re-runs it.
    setTranscripts((entries) => ({ ...entries, [agentId]: { loading: true } }))
    void channel.subagentTranscript(agentId).then((result) => {
      setTranscripts((entries) => ({ ...entries, [agentId]: { loading: false, ...result } }))
    })
  }, [needsTranscript, agentId, channel])

  // A subagent that left the item window can't be shown; go back to main.
  useEffect(() => {
    if (viewing && !agent) setViewing(undefined)
  }, [viewing, agent])

  const forget = (id: string) => setTranscripts((entries) => {
    if (!entries[id]) return entries
    const next = { ...entries }
    delete next[id]
    return next
  })
  const select = useCallback((toolUseId: string | undefined) => {
    const target = toolUseId ? findSubagent(items, toolUseId) : undefined
    if (target?.runtime) return
    setViewing(toolUseId)
    setRelay(undefined)
    // Reopening a finished subagent reads its transcript afresh (it may have been resumed).
    const id = target?.agentId
    if (id) setTranscripts((entries) => {
      const entry = entries[id]
      if (!entry || entry.loading) return entries
      const next = { ...entries }
      delete next[id]
      return next
    })
  }, [items])
  const task = useCallback((action: ChatTaskAction, target: SubagentItem) => {
    if (!channel) return
    if (target.runtime) {
      if (action === 'stop') channel.stopExternal(target.id)
      return
    }
    if (target.agentId) channel.task(action, target.agentId, target.toolUseId)
  }, [channel])
  return { viewing, agent, agents, now, relay, setRelay, transcripts, select, task, turnFlow, retryTranscript: () => agentId && forget(agentId) }
}

/**
 * One subagent's own turns: live from items tagged with its Agent call, or
 * from its saved transcript when none are in the chat (after a resume).
 */
function SubagentTimeline({ active, agent, items, transcript, provider, cwd, baseUrl, onOpenSubagent, onRetry }: {
  active: boolean
  agent: SubagentItem
  items: readonly ChatItem[]
  transcript: TranscriptState | undefined
  provider: ChatState['session']['provider']
  cwd: string
  baseUrl: string
  onOpenSubagent: (toolUseId: string) => void
  onRetry: () => void
}): React.JSX.Element {
  const theme = useTheme()
  const ownItems = useMemo(() => items.filter((item) => item.parentToolUseId === agent.id), [items, agent.id])
  const live = ownItems.length > 0
  const shown = live ? items : transcript && !transcript.loading ? transcript.items : []
  const saidSomething = (live ? ownItems : shown).some((item) => item.kind === 'assistant_message')
  const report = agent.state !== 'running' && !saidSomething ? agent.output || agent.summary : undefined
  const loading = !live && transcript?.loading === true
  const error = !live && transcript && !transcript.loading ? transcript.error : undefined
  const showTask = Boolean(agent.prompt) && (live || !transcript || transcript.loading || Boolean(transcript.error) || !transcript.items.length)
  const header = showTask ? (
    <View style={[styles.task, { backgroundColor: theme.surface, borderColor: theme.border }]} testID="subagent-task">
      <View style={styles.taskHead}>
        <Feather color={theme.muted} name="cpu" size={11} />
        <Text style={[styles.taskLabel, { color: theme.muted }]}>TASK FROM MAIN {providerPresentation(provider).name.toUpperCase()}</Text>
      </View>
      <Text selectable style={[styles.taskText, { color: theme.textSoft }]}>{agent.prompt}</Text>
    </View>
  ) : null
  const footer = loading && header
    ? <Text accessibilityLiveRegion="polite" style={[styles.footerNote, { color: theme.muted }]}>Loading the subagent's transcript…</Text>
    : error || report ? (
      <>
        {error ? (
          <View accessibilityRole="alert" style={styles.footerError}>
            <Text style={[styles.footerErrorText, { color: theme.red }]}>{error}</Text>
            <Pressable accessibilityRole="button" onPress={onRetry} style={[styles.retry, { borderColor: theme.borderMid }]}>
              <Text style={[styles.retryText, { color: theme.textSoft }]}>Retry</Text>
            </Pressable>
          </View>
        ) : null}
        {report ? <View style={styles.report}><Markdown text={report} /></View> : null}
      </>
    ) : null
  return (
    <ChatTimeline
      active={active}
      answerable={false}
      baseUrl={baseUrl}
      cwd={cwd}
      emptyText={error ? '' : loading ? "Loading the subagent's transcript…" : agent.state === 'running' ? 'The subagent is starting…' : 'This subagent left no transcript.'}
      footer={footer}
      header={header}
      items={shown}
      onOpenSubagent={onOpenSubagent}
      provider={provider}
      scope={live ? agent.id : undefined}
      working={agent.state === 'running'}
    />
  )
}

function safeHttpsUrl(url: string | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

function CursorLoginBanner({ login, disabled, onSend }: {
  login: ChatLogin
  disabled: boolean
  onSend: (text: string) => void
}): React.JSX.Element {
  const theme = useTheme()
  const url = safeHttpsUrl(login.url)
  const message = login.state === 'required'
    ? login.reason || 'Cursor needs you to log in.'
    : 'Finish logging in to Cursor in your browser.'
  return (
    <View
      accessibilityRole="alert"
      style={[styles.loginBanner, { backgroundColor: theme.surface, borderColor: theme.borderMid }]}
      testID="cursor-login-banner"
    >
      <View style={styles.loginRow}>
        <Feather color={theme.accent} name="log-in" size={14} />
        <Text style={[styles.bannerText, { color: theme.textSoft }]}>{message}</Text>
      </View>
      <View style={styles.loginActions}>
        {login.state === 'required' ? (
          <Button
            disabled={disabled}
            label="Log in to Cursor"
            onPress={() => onSend('/login')}
            style={styles.loginButton}
            variant="primary"
          />
        ) : (
          <>
            {url ? (
              <Button
                label="Open login page"
                onPress={() => { void Promise.resolve(Linking.openURL(url)).catch(() => undefined) }}
                style={styles.loginButton}
                variant="primary"
              />
            ) : null}
            <Button
              disabled={disabled}
              label="Cancel"
              onPress={() => onSend('/login cancel')}
              style={styles.loginButton}
            />
          </>
        )}
      </View>
    </View>
  )
}

function Banner({ icon, text, tone }: { icon: React.ComponentProps<typeof Feather>['name']; text: string; tone: 'amber' | 'red' | 'accent' }): React.JSX.Element {
  const theme = useTheme()
  const color = tone === 'amber' ? theme.amber : tone === 'red' ? theme.red : theme.accent
  return (
    <View accessibilityRole="alert" style={[styles.banner, { backgroundColor: withAlpha(color, 0.08), borderColor: withAlpha(color, 0.3) }]}>
      <Feather color={color} name={icon} size={13} />
      <Text style={[styles.bannerText, { color: tone === 'accent' ? theme.textSoft : color }]}>{text}</Text>
    </View>
  )
}

/** Keeps a rendering bug in the chat from taking down the app (the web's ChatErrorBoundary). */
export class ChatErrorBoundary extends Component<{ children: ReactNode; fallback: (error: Error) => ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children
  }
}

const styles = StyleSheet.create({
  root: { flex: 1, height: 0, minHeight: 0, overflow: 'hidden' },
  composerDock: { flexShrink: 0 },
  banner: { flexShrink: 0, marginBottom: 10, flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 12, marginTop: 6, borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 7 },
  bannerText: { flex: 1, fontSize: 12.5, lineHeight: 17 },
  loginBanner: { flexShrink: 0, gap: 8, marginHorizontal: 12, marginTop: 6, marginBottom: 6, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10 },
  loginRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  loginActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  loginButton: { paddingVertical: 7, paddingHorizontal: 12, minHeight: 34, borderRadius: 9 },
  waiting: { fontSize: 13, textAlign: 'center', padding: 12 },
  task: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, marginBottom: 16, gap: 4 },
  taskHead: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  taskLabel: { fontSize: 10.5, fontWeight: '700', letterSpacing: 0.6 },
  taskText: { fontSize: 13.5, lineHeight: 19 },
  footerNote: { fontSize: 12.5, paddingBottom: 12 },
  footerError: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingBottom: 12 },
  footerErrorText: { flex: 1, fontSize: 12.5 },
  retry: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 4 },
  retryText: { fontSize: 12.5, fontWeight: '600' },
  report: { paddingBottom: 12 },
})
