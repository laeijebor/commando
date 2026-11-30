import { use, type ReactNode } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import type { RichLink } from '@commando/rich-links'
import { useTheme, type Theme } from '../theme'
import { withAlpha } from '../ui/primitives'
import { prKey, ReplyContext, ReplyServicesContext, type KnownPr } from './replyContext'
import { copyText, showMenu, type MenuOption } from './ResourceChip'

const STATE_LABEL: Record<KnownPr['state'], string> = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' }

function stateColor(theme: Theme, state: KnownPr['state'] | undefined): string {
  switch (state) {
    case 'open': return theme.green
    case 'merged': return theme.purple
    case 'closed': return theme.red
    default: return theme.muted
  }
}

/** A link's own text, when the agent wrote one rather than the bare address. */
export function ownLabel(link: RichLink, label: string | undefined): string | undefined {
  const text = label?.trim()
  if (!text || text === link.url || link.url.replace(/^https:\/\/(?:www\.)?/, '').startsWith(text.replace(/^https?:\/\/(?:www\.)?/, ''))) return undefined
  return text
}

const linkName = (link: RichLink): string => (link.kind === 'pr' ? `${link.repo}#${link.number}` : link.identifier)

/** What the pane's linked-PR list says about this PR; nothing for a Linear issue or a PR the pane isn't linked to. */
function useKnownPr(link: RichLink): KnownPr | undefined {
  const { prs } = use(ReplyServicesContext)
  return link.kind === 'pr' ? prs?.get(prKey(link.repo, link.number)) : undefined
}

function useLinkMenu(link: RichLink): () => void {
  const { openPr } = use(ReplyServicesContext)
  const { notify } = use(ReplyContext)
  return () => {
    const options: MenuOption[] = []
    if (link.kind === 'pr' && openPr) options.push({ label: 'Open pull request', run: () => openPr(link.repo, link.number) })
    options.push({ label: link.kind === 'pr' ? 'Open on GitHub' : 'Open in Linear', run: () => { void Linking.openURL(link.url).catch(() => undefined) } })
    options.push({ label: 'Copy link', run: () => copyText(link.url, notify, 'Link') })
    showMenu(linkName(link), options)
  }
}

/** An inline GitHub PR or Linear issue link: its name, its title, and the PR's state when the pane knows it. */
export function RichLinkChip({ link, label }: { link: RichLink; label?: string }): React.JSX.Element {
  const theme = useTheme()
  const known = useKnownPr(link)
  const open = useLinkMenu(link)
  const title = known?.title ?? ownLabel(link, label)
  const icon = link.kind === 'linear' ? 'hexagon' : known?.state === 'merged' ? 'git-merge' : 'git-pull-request'
  const iconColor = link.kind === 'pr' && known ? stateColor(theme, known.state) : theme.accent
  return (
    <Text
      accessibilityRole="link"
      accessibilityLabel={[linkName(link), title, known ? STATE_LABEL[known.state] : undefined].filter(Boolean).join(', ')}
      onPress={open}
      style={[styles.chip, { color: theme.accent, backgroundColor: withAlpha(theme.accent, 0.12) }]}
      testID="chat-rich-link"
    >
      <Feather name={icon} size={12} color={iconColor} />{' '}
      <Text style={styles.name}>{linkName(link)}</Text>
      {title ? <Text style={{ color: theme.text }}>{` ${title}`}</Text> : null}
      {known ? <Text style={[styles.state, { color: stateColor(theme, known.state) }]}>{` · ${STATE_LABEL[known.state]}`}</Text> : null}
    </Text>
  )
}

export type RichLinkCardRow = { link: RichLink; label?: string; description?: ReactNode }

/** A list where every item starts with a PR or Linear link. */
export function RichLinkCardList({ rows }: { rows: readonly RichLinkCardRow[] }): React.JSX.Element {
  const theme = useTheme()
  return (
    <View accessibilityRole="list" style={[styles.cards, { borderColor: theme.border, backgroundColor: theme.surface }]} testID="chat-rich-link-cards">
      {rows.map((row, index) => <RichLinkCard key={`${row.link.url}:${index}`} {...row} first={index === 0} />)}
    </View>
  )
}

function RichLinkCard({ link, label, description, first }: RichLinkCardRow & { first: boolean }) {
  const theme = useTheme()
  const known = useKnownPr(link)
  const open = useLinkMenu(link)
  const title = known?.title ?? ownLabel(link, label) ?? linkName(link)
  const icon = link.kind === 'linear' ? 'hexagon' : known?.state === 'merged' ? 'git-merge' : 'git-pull-request'
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={[...new Set([title, linkName(link)]), known ? STATE_LABEL[known.state] : undefined].filter(Boolean).join(', ')}
      onPress={open}
      style={({ pressed }) => [styles.card, !first && { borderTopColor: theme.border, borderTopWidth: StyleSheet.hairlineWidth }, pressed && { backgroundColor: theme.surfaceHover }]}
      testID="chat-rich-link-card"
    >
      <View style={[styles.iconTile, { borderColor: theme.border, backgroundColor: theme.surfaceSoft }]}>
        <Feather name={icon} size={14} color={link.kind === 'pr' && known ? stateColor(theme, known.state) : theme.accent} />
      </View>
      <View style={styles.cardBody}>
        <View style={styles.titleRow}>
          <Text numberOfLines={2} style={[styles.cardTitle, { color: theme.text }]}>{title}</Text>
          {known ? (
            <Text style={[styles.badge, { color: stateColor(theme, known.state), backgroundColor: withAlpha(stateColor(theme, known.state), 0.12) }]}>{STATE_LABEL[known.state]}</Text>
          ) : null}
        </View>
        {description}
        {title !== linkName(link) ? <Text numberOfLines={1} style={[styles.detail, { color: theme.textDim }]}>{linkName(link)}</Text> : null}
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  chip: { fontSize: 14 },
  name: { fontWeight: '600' },
  state: { fontWeight: '600' },
  cards: { borderWidth: 1, borderRadius: 10, overflow: 'hidden' },
  card: { flexDirection: 'row', gap: 10, paddingHorizontal: 10, paddingVertical: 9 },
  iconTile: { width: 28, height: 28, borderRadius: 7, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  cardBody: { flex: 1, minWidth: 0, gap: 3 },
  titleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  cardTitle: { flex: 1, fontSize: 14, fontWeight: '600' },
  badge: { flexShrink: 0, fontSize: 11, fontWeight: '700', borderRadius: 6, overflow: 'hidden', paddingHorizontal: 6, paddingVertical: 2 },
  detail: { fontSize: 11.5 },
})
