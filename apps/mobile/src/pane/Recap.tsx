import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import type { AgentStatusKind, PaneScreenshotFolder, SessionBriefUpdate, SessionBriefUpdateKind } from '@commando/protocol'
import type { TurnRecord } from '@commando/turn-recap'
import { buildRecap, plural, recapTime, type RecapItem, type RecapTurn } from '@commando/turn-recap-items'

import { useTheme, type Theme } from '../theme'
import { WorkingPulse } from '../ui/ChatIndicator'
import { lastPrTouch, prMergedIn, recapSections } from './recapModel'
import { TurnChips } from './TurnChips'

const NO_MERGED: ReadonlySet<string> = new Set()

function updateIcon(update: SessionBriefUpdate): React.ComponentProps<typeof Feather>['name'] {
  if (update.author === 'user') return 'message-square'
  const icons: Record<SessionBriefUpdateKind, React.ComponentProps<typeof Feather>['name']> = {
    changed: 'file-text', decision: 'sun', check: 'check', blocker: 'alert-circle', note: 'message-square', screenshots: 'image',
  }
  return icons[update.kind] ?? 'circle'
}

const STATUS_LABEL: Record<RecapTurn['status'], string> = { running: 'Working', waiting: 'Waiting on you', stalled: 'Stopped', done: 'Done' }

function statusColor(theme: Theme, status: RecapTurn['status']): string {
  return status === 'waiting' ? theme.amber : status === 'stalled' ? theme.red : status === 'running' ? theme.accent : theme.green
}

type Context = {
  folders: readonly PaneScreenshotFolder[]
  merged: (turnKey: string) => (pr: NonNullable<TurnRecord['prs']>[number]) => boolean
  onOpenPr?: ((repo: string, number: number) => void) | undefined
  onOpenScreenshot?: ((folder: PaneScreenshotFolder) => void) | undefined
}

function UpdateRow({ update, context, event = false }: { update: SessionBriefUpdate; context: Context; event?: boolean }) {
  const theme = useTheme()
  const folder = update.screenshotFolderId ? context.folders.find((candidate) => candidate.id === update.screenshotFolderId) : undefined
  const content = <>
    <Feather color={event ? theme.textDim : theme.muted} name={updateIcon(update)} size={12} style={styles.updateIcon} />
    <View style={styles.updateText}>
      <Text style={[styles.updateLine, { color: event ? theme.muted : theme.textSoft }]}>{update.author === 'user' ? `You: ${update.text}` : update.text}</Text>
      {update.detail ? <Text style={[styles.updateDetail, { color: theme.muted }]}>{update.detail}</Text> : null}
    </View>
    <Text style={[styles.time, { color: theme.textDim }]}>{recapTime(update.createdAt)}</Text>
  </>
  return folder && context.onOpenScreenshot
    ? <Pressable accessibilityRole="button" accessibilityLabel={`Open screenshots: ${update.text}`} onPress={() => context.onOpenScreenshot?.(folder)} style={styles.update}>{content}</Pressable>
    : <View style={styles.update}>{content}</View>
}

function TurnRow({ turn, showEvents, context }: { turn: RecapTurn; showEvents: boolean; context: Context }) {
  const theme = useTheme()
  // With events shown, the turn's rows read as one newest-first sequence.
  const rows = showEvents ? [...turn.notes, ...turn.events].sort((left, right) => right.createdAt - left.createdAt) : turn.notes
  const label = STATUS_LABEL[turn.status]
  return (
    <View accessibilityLabel={`${label}: ${turn.outcome}`} style={styles.turn} testID={`recap-turn-${turn.status}`}>
      <View style={styles.dotColumn}>
        {turn.status === 'running' ? <WorkingPulse /> : <View style={[styles.dot, { backgroundColor: statusColor(theme, turn.status) }]} />}
      </View>
      <View style={styles.turnBody}>
        <View style={styles.outcomeRow}>
          <Text style={[styles.outcome, { color: theme.text }]}>{turn.outcome}</Text>
          <Text style={[styles.time, { color: theme.textDim }]}>{turn.status === 'running' ? 'now' : recapTime(turn.at)}</Text>
        </View>
        {turn.status === 'waiting' || turn.status === 'stalled' ? <Text style={[styles.statusLine, { color: statusColor(theme, turn.status) }]}>{label}</Text> : null}
        {turn.prompt ? <Text numberOfLines={2} style={[styles.prompt, { color: theme.muted }]}><Text style={styles.you}>You: </Text>{turn.prompt}</Text> : null}
        <TurnChips record={turn.record} liveChecks={turn.liveChecks} merged={context.merged(turn.key)} onOpenPr={context.onOpenPr}
          folders={context.folders} onOpenScreenshot={context.onOpenScreenshot} />
        {rows.length ? <View style={styles.updates}>{rows.map((update) => <UpdateRow context={context} event={turn.events.includes(update)} key={update.id} update={update} />)}</View> : null}
      </View>
    </View>
  )
}

/**
 * The Details Recap on the phone, after the web's TurnRecap: the current
 * conversation's turns newest first under day headings — each its outcome,
 * "You: prompt" and chips, with the running or waiting turn on top — then
 * "N earlier turns · show". Lifecycle rows fold into their turn and come back
 * with "Show events"; what the agent posted itself stays visible.
 */
export function Recap({ turns, updates, state, headline, openAskKeys, ended = false, folders = [], mergedPrs = NO_MERGED, onOpenPr, onOpenScreenshot, now }: {
  turns: readonly TurnRecord[]
  updates: readonly SessionBriefUpdate[]
  state: AgentStatusKind
  headline: string
  openAskKeys: readonly string[]
  /** The conversation's agent exited, so nothing in it waits on you. */
  ended?: boolean
  folders?: readonly PaneScreenshotFolder[]
  /** `repo#number` keys of the pane's merged PRs. */
  mergedPrs?: ReadonlySet<string>
  onOpenPr?: ((repo: string, number: number) => void) | undefined
  onOpenScreenshot?: ((folder: PaneScreenshotFolder) => void) | undefined
  /** The clock for a running turn and day headings (tests). */
  now?: number
}): React.JSX.Element | null {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const [showEvents, setShowEvents] = useState(false)
  const askKeys = openAskKeys.join('\n')
  const items = useMemo(() => buildRecap({ records: turns, updates, state, headline, openAsks: new Set(openAskKeys), ended, ...(now !== undefined ? { now } : {}) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [turns, updates, state, headline, askKeys, ended, now])
  const lastTouch = useMemo(() => lastPrTouch(turns), [turns])
  if (!items.length) return null
  const { days, turnCount, hiddenTurns } = recapSections(items, expanded, now)
  const context: Context = { folders, merged: (turnKey) => (pr) => prMergedIn(turnKey, pr, lastTouch, mergedPrs), onOpenPr, onOpenScreenshot }
  const hasEvents = items.some((item) => item.kind === 'turn' && item.turn.events.length)
  return (
    <View style={styles.recap} testID="recap">
      <View style={styles.header}>
        <Text style={[styles.heading, { color: theme.muted }]}>RECAP</Text>
        <Text style={[styles.count, { color: theme.textDim }]}>{turnCount ? plural(turnCount, 'turn') : plural(items.length, 'update')}</Text>
        <View style={styles.spacer} />
        {hasEvents ? (
          <Pressable accessibilityRole="switch" accessibilityState={{ checked: showEvents }} hitSlop={6} onPress={() => setShowEvents((value) => !value)}
            style={[styles.toggle, { borderColor: showEvents ? theme.borderStrong : theme.border, backgroundColor: showEvents ? theme.surfaceSoft : 'transparent' }]}>
            <Text style={[styles.toggleLabel, { color: showEvents ? theme.text : theme.muted }]}>Show events</Text>
          </Pressable>
        ) : null}
      </View>
      {days.map((day) => (
        <View key={`${day.label}:${itemKey(day.items[0]!)}`} style={styles.day}>
          <Text style={[styles.dayLabel, { color: theme.textDim }]}>{day.label}</Text>
          {day.items.map((item) => item.kind === 'turn'
            ? <TurnRow context={context} key={itemKey(item)} showEvents={showEvents} turn={item.turn} />
            : <UpdateRow context={context} key={itemKey(item)} update={item.update} />)}
        </View>
      ))}
      {hiddenTurns > 0 ? (
        <Pressable accessibilityRole="button" onPress={() => setExpanded(true)} style={[styles.earlier, { borderColor: theme.border }]}>
          <Text style={[styles.earlierLabel, { color: theme.muted }]}>{plural(hiddenTurns, 'earlier turn')} · <Text style={{ color: theme.accent }}>show</Text></Text>
        </Pressable>
      ) : null}
    </View>
  )
}

function itemKey(item: RecapItem): string {
  return item.kind === 'turn' ? `turn:${item.turn.key}` : `update:${item.update.id}`
}

const styles = StyleSheet.create({
  recap: { gap: 10 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  heading: { fontSize: 11, fontWeight: '700', letterSpacing: 0.8 },
  count: { fontSize: 11 },
  spacer: { flex: 1 },
  toggle: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3 },
  toggleLabel: { fontSize: 11.5, fontWeight: '600' },
  day: { gap: 10 },
  dayLabel: { fontSize: 11.5, fontWeight: '600' },
  turn: { flexDirection: 'row', gap: 9 },
  dotColumn: { width: 9, paddingTop: 6, alignItems: 'center' },
  dot: { width: 7, height: 7, borderRadius: 4 },
  turnBody: { flex: 1, gap: 5 },
  outcomeRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  outcome: { flex: 1, fontSize: 14, fontWeight: '600', lineHeight: 19 },
  statusLine: { fontSize: 11.5, fontWeight: '600' },
  prompt: { fontSize: 12.5, lineHeight: 17 },
  you: { fontWeight: '700' },
  time: { fontSize: 11, fontVariant: ['tabular-nums'], lineHeight: 19 },
  updates: { gap: 5, paddingTop: 2 },
  update: { flexDirection: 'row', alignItems: 'flex-start', gap: 7 },
  updateIcon: { marginTop: 3 },
  updateText: { flex: 1, gap: 1 },
  updateLine: { fontSize: 12.5, lineHeight: 17 },
  updateDetail: { fontSize: 11.5, lineHeight: 16 },
  earlier: { borderWidth: 1, borderRadius: 10, paddingVertical: 8, alignItems: 'center' },
  earlierLabel: { fontSize: 12.5 },
})
