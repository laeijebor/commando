import { use, useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import {
  COMMANDO_UI_LIMITS,
  formatApproveAnswer,
  formatChoiceAnswer,
  parseCommandoUi,
  settledAnswer,
  type ApproveVerdict,
  type CommandoUiBlock as Block,
} from '@commando/commando-ui'
import { useTheme } from '../theme'
import { withAlpha } from '../ui/primitives'
import { CodeBlock } from './CodeBlock'
import { AnswerPositionsContext, ReplyContext, ReplyServicesContext } from './replyContext'

/** How long a queued answer may be out of the queue before it shows up as a message; past that it was taken back. */
const QUEUE_GRACE_MS = 1500
const NONE: readonly string[] = []

/**
 * A fenced `commando-ui` block: native components from the validated JSON
 * (shared with the web, so the phone accepts exactly what the desktop does),
 * or the plain code when it isn't valid. Only an assistant reply's blocks
 * take answers; elsewhere a question shows read-only.
 */
export function CommandoUiFence({ source }: { source: string }): React.JSX.Element {
  const theme = useTheme()
  const { running } = use(ReplyContext)
  const parsed = parseCommandoUi(source)
  if (parsed.ok) {
    return <View style={styles.blocks} testID="commando-ui">{parsed.blocks.map((block, index) => <UiBlock key={index} block={block} />)}</View>
  }
  const code = <CodeBlock code={source} lang="commando-ui" />
  // While the reply streams, half-written JSON is expected; only a finished one is worth flagging.
  if (running && parsed.incomplete) return code
  return (
    <View style={styles.blocks}>
      {code}
      <Text style={[styles.invalid, { color: theme.amber }]}>Invalid commando-ui block: {parsed.reason}</Text>
    </View>
  )
}

function UiBlock({ block }: { block: Block }) {
  switch (block.component) {
    case 'choice': return <ChoiceBlock block={block} />
    case 'approve': return <ApproveBlock block={block} />
    case 'checklist': return <ChecklistBlock block={block} />
    case 'table': return <TableBlock block={block} />
    case 'stats': return <StatsBlock block={block} />
    default: return null
  }
}

/** The answer already given (found in the transcript or queue) or just sent from this block, and whether answering is possible. */
function useAnswer(block: Block) {
  const { onAnswer, queued = NONE, refused = NONE } = use(ReplyServicesContext)
  const positions = use(AnswerPositionsContext)
  const { itemId, answerable } = use(ReplyContext)
  const [sent, setSent] = useState<{ label: string; text: string; id?: string }>()
  const wasQueued = useRef(false)
  const settled = useMemo(() => {
    const order = itemId === undefined ? undefined : positions.replyOrder.get(itemId)
    if (order === undefined) return settledAnswer(block, queued)
    return settledAnswer(block, [...positions.userMessages.filter((message) => message.order > order).map((message) => message.text), ...queued])
  }, [block, itemId, positions, queued])
  // The optimistic "Sent" holds while the send is in flight, queued or settled; a refusal or a queued answer taken back clears it.
  useEffect(() => {
    if (!sent) { wasQueued.current = false; return }
    if (sent.id !== undefined && refused.includes(sent.id)) { setSent(undefined); return }
    if (queued.includes(sent.text)) { wasQueued.current = true; return }
    if (!wasQueued.current || settled !== undefined) return
    const timer = setTimeout(() => setSent(undefined), QUEUE_GRACE_MS)
    return () => clearTimeout(timer)
  }, [sent, queued, refused, settled])
  const answer = settled ?? sent?.label
  return {
    answer,
    disabled: answer !== undefined || !onAnswer || !answerable,
    send: (text: string, label: string) => {
      if (!onAnswer) return
      const id = onAnswer(text)
      setSent({ label, text: text.trim(), ...(typeof id === 'string' ? { id } : {}) })
    },
  }
}

function Card({ children, label }: { children: React.ReactNode; label?: string }) {
  const theme = useTheme()
  return <View accessibilityLabel={label} style={[styles.card, { borderColor: theme.border, backgroundColor: theme.surface }]}>{children}</View>
}

function Settled({ answer }: { answer: string }) {
  const theme = useTheme()
  return (
    <View style={styles.settled} testID="commando-ui-settled">
      <Feather name="check" size={12} color={theme.green} />
      <Text style={[styles.settledText, { color: theme.muted }]}>Sent · {answer}</Text>
    </View>
  )
}

function Title({ children, count }: { children: React.ReactNode; count?: string }) {
  const theme = useTheme()
  return (
    <View style={styles.titleRow}>
      <Text style={[styles.title, { color: theme.text }]}>{children}</Text>
      {count ? <Text style={[styles.count, { color: theme.muted }]}>{count}</Text> : null}
    </View>
  )
}

function OptionButton({ label, onPress, disabled, on, primary, multiple }: { label: string; onPress: () => void; disabled: boolean; on?: boolean; primary?: boolean; multiple?: boolean }) {
  const theme = useTheme()
  const fill = primary ? theme.accent : on ? withAlpha(theme.accent, 0.16) : 'transparent'
  return (
    <Pressable
      accessibilityRole={multiple ? 'checkbox' : 'button'}
      accessibilityState={{ disabled, ...(multiple ? { checked: Boolean(on) } : {}), ...(on && !multiple ? { selected: true } : {}) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.option, { borderColor: on || primary ? theme.accent : theme.borderMid, backgroundColor: fill }, pressed && { opacity: 0.7 }, disabled && !on && { opacity: 0.5 }]}
    >
      {multiple ? <Feather name={on ? 'check-square' : 'square'} size={14} color={on ? theme.accent : theme.muted} /> : null}
      <Text style={[styles.optionText, { color: primary ? theme.accentInk : theme.text }]}>{label}</Text>
    </Pressable>
  )
}

/** Outside a reply (a thought, a plan) a question shows, but takes no answers. */
function ReadOnlyAsk({ prompt, labels }: { prompt: string; labels: readonly string[] }) {
  const theme = useTheme()
  return (
    <Card label={prompt}>
      <Title>{prompt}</Title>
      {labels.map((label, index) => <Text key={index} style={[styles.readonly, { color: theme.textSoft }]}>• {label}</Text>)}
    </Card>
  )
}

function ChoiceBlock({ block }: { block: Extract<Block, { component: 'choice' }> }) {
  const { answerable } = use(ReplyContext)
  return answerable ? <LiveChoice block={block} /> : <ReadOnlyAsk prompt={block.prompt} labels={block.options} />
}

function LiveChoice({ block }: { block: Extract<Block, { component: 'choice' }> }) {
  const { answer, disabled, send } = useAnswer(block)
  const [picked, setPicked] = useState<readonly string[]>([])
  return (
    <Card label={block.prompt}>
      <Title>{block.prompt}</Title>
      <View style={styles.options}>
        {block.options.map((option) => (
          <OptionButton
            key={option}
            label={option}
            multiple={block.multiple}
            disabled={disabled}
            on={block.multiple ? picked.includes(option) : answer === option}
            onPress={() => block.multiple
              ? setPicked((current) => (current.includes(option) ? current.filter((entry) => entry !== option) : [...current, option]))
              : send(formatChoiceAnswer(block, [option]), option)}
          />
        ))}
      </View>
      {block.multiple && answer === undefined ? (
        <View style={styles.options}>
          <OptionButton
            label="Send"
            primary
            disabled={disabled || picked.length === 0}
            onPress={() => send(formatChoiceAnswer(block, picked), block.options.filter((option) => picked.includes(option)).join(', '))}
          />
        </View>
      ) : null}
      {answer !== undefined ? <Settled answer={answer} /> : null}
    </Card>
  )
}

function ApproveBlock({ block }: { block: Extract<Block, { component: 'approve' }> }) {
  const { answerable } = use(ReplyContext)
  return answerable ? <LiveApprove block={block} /> : <ReadOnlyAsk prompt={block.prompt} labels={[block.approveLabel, block.rejectLabel]} />
}

function LiveApprove({ block }: { block: Extract<Block, { component: 'approve' }> }) {
  const theme = useTheme()
  const { answer, disabled, send } = useAnswer(block)
  const [note, setNote] = useState('')
  const decide = (verdict: ApproveVerdict) => send(formatApproveAnswer(block, verdict, note), verdict === 'Approved' ? block.approveLabel : block.rejectLabel)
  return (
    <Card label={block.prompt}>
      <Title>{block.prompt}</Title>
      {answer === undefined ? (
        <TextInput
          accessibilityLabel="Note"
          editable={!disabled}
          maxLength={COMMANDO_UI_LIMITS.note}
          onChangeText={setNote}
          placeholder="Add a note (optional)"
          placeholderTextColor={theme.textDim}
          style={[styles.note, { color: theme.text, borderColor: theme.borderMid, backgroundColor: theme.surfaceSoft }]}
          value={note}
        />
      ) : null}
      <View style={styles.options}>
        <OptionButton label={block.approveLabel} primary disabled={disabled} onPress={() => decide('Approved')} />
        <OptionButton label={block.rejectLabel} disabled={disabled} onPress={() => decide('Rejected')} />
      </View>
      {answer !== undefined ? <Settled answer={answer} /> : null}
    </Card>
  )
}

function ChecklistBlock({ block }: { block: Extract<Block, { component: 'checklist' }> }) {
  const theme = useTheme()
  const done = block.items.filter((item) => item.done).length
  return (
    <Card label={block.title ?? 'Checklist'}>
      <Title count={`${done}/${block.items.length}`}>{block.title ?? 'Checklist'}</Title>
      {block.items.map((item, index) => (
        <View key={index} style={styles.check}>
          <Feather accessibilityLabel={item.done ? 'Done' : 'Not done'} name={item.done ? 'check-circle' : 'circle'} size={15} color={item.done ? theme.green : theme.muted} style={styles.checkIcon} />
          <Text style={[styles.checkText, { color: item.done ? theme.muted : theme.textSoft }]}>{item.label}</Text>
        </View>
      ))}
    </Card>
  )
}

function TableBlock({ block }: { block: Extract<Block, { component: 'table' }> }) {
  const theme = useTheme()
  const row = (cells: readonly (string | number)[], header: boolean, key: string) => (
    <View key={key} style={[styles.tableRow, { borderBottomColor: theme.border }]}>
      {cells.map((cell, index) => (
        <Text key={index} selectable style={[styles.tableCell, { color: header ? theme.text : theme.textSoft }, header && styles.tableHead, typeof cell === 'number' && styles.number]}>
          {String(cell)}
        </Text>
      ))}
    </View>
  )
  return (
    <View style={styles.tableWrap}>
      <ScrollView horizontal showsHorizontalScrollIndicator style={[styles.table, { borderColor: theme.border, backgroundColor: theme.surface }]}>
        <View>
          {row(block.columns, true, 'h')}
          {block.rows.map((cells, index) => row(cells, false, `r${index}`))}
        </View>
      </ScrollView>
      {block.truncatedRows > 0 ? <Text style={[styles.more, { color: theme.muted }]}>+{block.truncatedRows} more rows not shown</Text> : null}
    </View>
  )
}

function StatsBlock({ block }: { block: Extract<Block, { component: 'stats' }> }) {
  const theme = useTheme()
  const tone = { good: theme.green, bad: theme.red, neutral: theme.muted } as const
  return (
    <View style={styles.stats}>
      {block.items.map((item, index) => (
        <View key={index} accessibilityLabel={`${item.label}: ${item.value}${item.delta ? `, ${item.delta}` : ''}`} style={[styles.stat, { borderColor: theme.border, backgroundColor: theme.surface }]}>
          <Text numberOfLines={1} style={[styles.statLabel, { color: theme.muted }]}>{item.label}</Text>
          <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.statValue, { color: theme.text }]}>{item.value}</Text>
          {item.delta ? <Text numberOfLines={1} style={[styles.statDelta, { color: tone[item.tone] ?? theme.muted }]}>{item.delta}</Text> : null}
        </View>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  blocks: { gap: 8 },
  invalid: { fontSize: 12.5 },
  card: { borderWidth: 1, borderRadius: 12, padding: 12, gap: 8 },
  titleRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  title: { flex: 1, fontSize: 14.5, fontWeight: '600', lineHeight: 20 },
  count: { fontSize: 12, fontVariant: ['tabular-nums'] },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  option: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7, maxWidth: '100%' },
  optionText: { fontSize: 13.5, fontWeight: '500', flexShrink: 1 },
  settled: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  settledText: { fontSize: 12.5 },
  readonly: { fontSize: 13.5, lineHeight: 19 },
  note: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7, fontSize: 14 },
  check: { flexDirection: 'row', gap: 8 },
  checkIcon: { marginTop: 2 },
  checkText: { flex: 1, fontSize: 14, lineHeight: 20 },
  tableWrap: { gap: 4 },
  table: { borderWidth: 1, borderRadius: 8, flexGrow: 0 },
  tableRow: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  tableCell: { width: 140, paddingHorizontal: 8, paddingVertical: 6, fontSize: 13.5, lineHeight: 19 },
  tableHead: { fontWeight: '700' },
  number: { fontVariant: ['tabular-nums'] },
  more: { fontSize: 12 },
  stats: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  stat: { flexGrow: 1, flexBasis: '45%', borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, gap: 2 },
  statLabel: { fontSize: 11.5, fontWeight: '600', letterSpacing: 0.3 },
  statValue: { fontSize: 20, fontWeight: '700', fontVariant: ['tabular-nums'] },
  statDelta: { fontSize: 12, fontWeight: '600' },
})
