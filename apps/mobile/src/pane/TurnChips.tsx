import type { ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import type { PaneScreenshotFolder } from '@commando/protocol'
import type { TurnRecordCheck, TurnRecordDetails, TurnRecordPr } from '@commando/turn-recap'
import { checkMark, plural } from '@commando/turn-recap-items'

import { useTheme } from '../theme'
import { withAlpha } from '../ui/primitives'

/**
 * A finished turn's chips: its PRs, files ±, checks' final states, tiles,
 * screenshots and open questions — the web's TurnChips. Shared by the Recap
 * and the chat's turn card. A chip whose opener is absent is plain text.
 */

const prLabel = (pr: TurnRecordPr, merged: boolean) => merged ? 'merged' : pr.relation === 'created' ? 'opened' : pr.relation

export type TurnChipsProps = {
  record?: TurnRecordDetails | undefined
  /** The running turn's check states so far, when it has no record yet. */
  liveChecks?: readonly TurnRecordCheck[] | undefined
  /** Whether this turn is the one to call the PR merged. */
  merged?: (pr: TurnRecordPr) => boolean
  onOpenPr?: ((repo: string, number: number) => void) | undefined
  /** More PRs than this show as one "N PRs" chip, which calls `onOpenPrs`. */
  groupPrsOver?: number
  onOpenPrs?: (() => void) | undefined
  onOpenFiles?: (() => void) | undefined
  folders?: readonly PaneScreenshotFolder[] | undefined
  onOpenScreenshot?: ((folder: PaneScreenshotFolder) => void) | undefined
  /** Opens a tile the phone can show; others stay plain. */
  onOpenTile?: ((id: string) => void) | undefined
  onShowAsks?: (() => void) | undefined
}

type Tone = 'default' | 'pr' | 'merged' | 'passed' | 'failed' | 'ask' | 'shots'

function Chip({ label, icon, tone = 'default', onPress, children }: { label: string; icon?: React.ComponentProps<typeof Feather>['name']; tone?: Tone; onPress?: (() => void) | undefined; children: ReactNode }) {
  const theme = useTheme()
  const color = tone === 'passed' ? theme.green : tone === 'failed' ? theme.red : tone === 'ask' ? theme.amber : theme.textSoft
  const iconColor = tone === 'pr' ? theme.accent : tone === 'merged' ? theme.purple : tone === 'shots' ? theme.cyan : color
  const style = [styles.chip, { borderColor: tone === 'ask' ? withAlpha(theme.amber, 0.4) : theme.borderMid, backgroundColor: theme.surfaceRaised }]
  const content = <>
    {icon ? <Feather color={iconColor} name={icon} size={11} /> : null}
    <Text numberOfLines={1} style={[styles.label, { color }]}>{children}</Text>
  </>
  return onPress
    ? <Pressable accessibilityLabel={label} accessibilityRole="button" hitSlop={4} onPress={onPress} style={({ pressed }) => [style, pressed && { borderColor: theme.borderStrong }]}>{content}</Pressable>
    : <View accessibilityLabel={label} accessible style={style}>{content}</View>
}

export function TurnChips({
  record, liveChecks, merged = () => false, onOpenPr, groupPrsOver = Infinity, onOpenPrs, onOpenFiles, folders = [], onOpenScreenshot, onOpenTile, onShowAsks,
}: TurnChipsProps): React.JSX.Element | null {
  const theme = useTheme()
  const chips: ReactNode[] = []
  const prs = record?.prs ?? []
  if (prs.length > groupPrsOver) {
    const labels = new Set(prs.map((pr) => prLabel(pr, merged(pr))))
    const label = labels.size === 1 ? ` ${[...labels][0]}` : ''
    chips.push(<Chip key="prs" icon="git-pull-request" label={`${prs.length} PRs${label}`} onPress={onOpenPrs} tone={labels.size === 1 && labels.has('merged') ? 'merged' : 'pr'}>{prs.length} PRs{label}</Chip>)
  } else {
    for (const pr of prs) {
      const isMerged = merged(pr)
      chips.push(<Chip key={`pr:${pr.repo.toLowerCase()}#${pr.number}`} icon="git-pull-request" label={`${pr.repo}#${pr.number} ${prLabel(pr, isMerged)}`}
        onPress={onOpenPr ? () => onOpenPr(pr.repo, pr.number) : undefined} tone={isMerged ? 'merged' : 'pr'}>#{pr.number} {prLabel(pr, isMerged)}</Chip>)
    }
  }
  const files = record?.files
  if (files) {
    chips.push(<Chip key="files" icon="file-text" label={`${plural(files.count, 'file')}, ${files.additions} added, ${files.deletions} removed`} onPress={onOpenFiles}>
      {plural(files.count, 'file')} <Text style={{ color: theme.green }}>+{files.additions}</Text> <Text style={{ color: theme.red }}>−{files.deletions}</Text>
    </Chip>)
  }
  for (const check of record?.checks ?? liveChecks ?? []) {
    chips.push(<Chip key={`check:${check.label}`} label={`${check.label}: ${check.status}`} tone={check.status === 'passed' ? 'passed' : check.status === 'failed' ? 'failed' : 'default'}>{check.label} {checkMark(check)}</Chip>)
  }
  const tiles = record?.tiles ?? []
  for (const tile of tiles.slice(0, 2)) {
    chips.push(<Chip key={`tile:${tile.id}`} icon="sidebar" label={tile.title} onPress={onOpenTile ? () => onOpenTile(tile.id) : undefined}>{tile.title}</Chip>)
  }
  if (tiles.length > 2) chips.push(<Chip key="tiles" label={tiles.slice(2).map((tile) => tile.title).join(', ')}>+{plural(tiles.length - 2, 'tile')}</Chip>)
  for (const shots of record?.screenshots ?? []) {
    const folder = folders.find((candidate) => candidate.id === shots.folderId)
    chips.push(<Chip key={`shots:${shots.folderId}`} icon="image" label={`${shots.topic}, ${plural(shots.imageCount, 'image')}`} onPress={folder && onOpenScreenshot ? () => onOpenScreenshot(folder) : undefined} tone="shots">
      {shots.topic} · {plural(shots.imageCount, 'image')}
    </Chip>)
  }
  if (record?.asks?.length) chips.push(<Chip key="asks" label={record.asks.map((ask) => ask.question).join('\n')} onPress={onShowAsks} tone="ask">{plural(record.asks.length, 'question')}</Chip>)
  return chips.length ? <View style={styles.chips} testID="turn-chips">{chips}</View> : null
}

const styles = StyleSheet.create({
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 5 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '100%', minHeight: 24, borderWidth: 1, borderRadius: 6, paddingHorizontal: 7, paddingVertical: 3 },
  label: { fontSize: 11.5, flexShrink: 1 },
})
