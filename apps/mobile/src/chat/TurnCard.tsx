import { createContext, memo, use, useState } from 'react'
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import type { PaneScreenshotFolder } from '@commando/protocol'
import { shortPath } from '@commando/chat-timeline'
import type { TurnRecord } from '@commando/turn-recap'
import { plural, turnDuration } from '@commando/turn-recap-items'

import { TurnChips } from '../pane/TurnChips'
import { useTheme } from '../theme'

/** What a turn card's chips can open on the phone; an absent opener leaves its chip as plain text. */
export type TurnCardActions = {
  onOpenPr?: ((repo: string, number: number) => void) | undefined
  /** Opens a tile the phone can show (one that is still open). */
  onOpenTile?: ((id: string) => void) | undefined
  onShowAsks?: (() => void) | undefined
  folders?: readonly PaneScreenshotFolder[] | undefined
  onOpenScreenshot?: ((folder: PaneScreenshotFolder) => void) | undefined
}
export const TurnCardActionsContext = createContext<TurnCardActions>({})

/** More PRs than this fold into one chip; the expanded card lists them. */
const GROUP_PRS_OVER = 2
const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'

function turnMeta(record: TurnRecord): string {
  return [
    record.startedAt !== undefined ? turnDuration(record.endedAt - record.startedAt) : '',
    record.tools ? plural(record.tools, 'tool') : '',
  ].filter(Boolean).join(' · ')
}

/**
 * A finished turn's recap after its last reply, as the web's TurnCard: the
 * outcome line and its chips. Tapping the card lists the files it changed
 * (and its PRs, when they fold into one chip).
 */
export const TurnCard = memo(function TurnCard({ record, cwd }: { record: TurnRecord; cwd: string }) {
  const theme = useTheme()
  const actions = use(TurnCardActionsContext)
  const [open, setOpen] = useState(false)
  const paths = record.files?.paths ?? []
  const prs = record.prs ?? []
  const groupedPrs = prs.length > GROUP_PRS_OVER
  const unlisted = record.files ? record.files.count - paths.length : 0
  const expandable = paths.length > 0 || groupedPrs || unlisted > 0
  const meta = turnMeta(record)
  const label = record.kind === 'needs_you' ? 'Waiting on you' : record.kind === 'stalled' ? 'Stopped' : 'Done'
  const dot = record.kind === 'needs_you' ? theme.amber : record.kind === 'stalled' ? theme.red : theme.green
  const toggle = expandable ? () => setOpen((value) => !value) : undefined
  return (
    <View accessibilityLabel={`Turn recap: ${record.outcome}`} style={[styles.card, { borderColor: theme.border, backgroundColor: theme.surface }]} testID="turn-card">
      <Pressable
        accessibilityHint={expandable ? (open ? 'Hides the files it changed' : 'Lists the files it changed') : undefined}
        accessibilityLabel={`${label}: ${record.outcome}`}
        accessibilityRole={expandable ? 'button' : 'text'}
        accessibilityState={expandable ? { expanded: open } : undefined}
        disabled={!expandable}
        onPress={toggle}
        style={styles.head}
      >
        <View style={[styles.dot, { backgroundColor: dot }]} />
        <Text style={[styles.outcome, { color: theme.text }]}>{record.outcome}</Text>
        {meta ? <Text style={[styles.meta, { color: theme.muted }]}>{meta}</Text> : null}
        {expandable ? <Feather color={theme.mutedDim} name={open ? 'chevron-down' : 'chevron-right'} size={13} style={styles.chevron} /> : null}
      </Pressable>
      <View style={styles.indent}>
        <TurnChips record={record} groupPrsOver={GROUP_PRS_OVER} onOpenPrs={() => setOpen(true)} onOpenFiles={toggle}
          onOpenPr={actions.onOpenPr} onOpenTile={actions.onOpenTile} onShowAsks={actions.onShowAsks}
          folders={actions.folders} onOpenScreenshot={actions.onOpenScreenshot} />
        {open ? (
          <View style={[styles.files, { borderTopColor: theme.border }]} testID="turn-card-files">
            {groupedPrs ? <TurnChips record={{ prs }} onOpenPr={actions.onOpenPr} /> : null}
            {paths.map((file) => (
              <View key={file.path} style={styles.file}>
                <Text numberOfLines={1} ellipsizeMode="head" style={[styles.path, { color: theme.textSoft }]}>{file.path.startsWith('…') ? file.path : shortPath(file.path, cwd)}</Text>
                <Text style={[styles.stat, { color: theme.green }]}>+{file.additions}</Text>
                <Text style={[styles.stat, { color: theme.red }]}>−{file.deletions}</Text>
              </View>
            ))}
            {unlisted > 0 ? <Text style={[styles.more, { color: theme.muted }]}>{plural(unlisted, paths.length ? 'more file' : 'file')}</Text> : null}
          </View>
        ) : null}
      </View>
    </View>
  )
})

const styles = StyleSheet.create({
  card: { marginTop: -4, marginBottom: 14, borderWidth: 1, borderRadius: 10, paddingHorizontal: 11, paddingVertical: 8, gap: 7 },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  dot: { width: 7, height: 7, borderRadius: 4, marginTop: 6 },
  outcome: { flex: 1, fontSize: 13, fontWeight: '500', lineHeight: 19 },
  meta: { fontSize: 11, lineHeight: 19, fontFamily: MONO },
  chevron: { marginTop: 3 },
  indent: { marginLeft: 15, gap: 7 },
  files: { borderTopWidth: 1, paddingTop: 6, gap: 4 },
  file: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  path: { flex: 1, fontSize: 11.5, fontFamily: MONO },
  stat: { fontSize: 11, fontFamily: MONO },
  more: { fontSize: 11.5 },
})
