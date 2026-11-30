import { use, type ReactNode } from 'react'
import { ActionSheetIOS, Alert, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'
import * as Clipboard from 'expo-clipboard'

import type { ChatReplyDeck, ChatReplyResource } from '@commando/agent-chat'
import { useTheme } from '../theme'
import { withAlpha } from '../ui/primitives'
import { ReplyContext, ReplyServicesContext, type ResourceTileAction } from './replyContext'
import { resourceActionNotice } from './resourceActions'

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'

export type MenuOption = { label: string; run: () => void }

/** A native menu of actions (an action sheet on iOS); Cancel is added. */
export function showMenu(title: string, options: readonly MenuOption[]): void {
  if (!options.length) return
  if (Platform.OS === 'ios') {
    ActionSheetIOS.showActionSheetWithOptions(
      { title, options: [...options.map((option) => option.label), 'Cancel'], cancelButtonIndex: options.length, userInterfaceStyle: 'dark' },
      (index) => options[index]?.run(),
    )
    return
  }
  Alert.alert(title, undefined, [...options.map((option) => ({ text: option.label, onPress: option.run })), { text: 'Cancel', style: 'cancel' as const }])
}

export function copyText(text: string, notify?: (message: string) => void, what = 'Path'): void {
  Clipboard.setStringAsync(text).then(() => notify?.(`${what} copied`), () => Alert.alert(`Couldn't copy the ${what.toLowerCase()}`))
}

/** Files the daemon can show as a tile: pages, images and PDFs, as on the desktop. */
export const canTileResource = (path: string): boolean => /\.(?:html?|svg|png|jpe?g|gif|webp|pdf)$/i.test(path)
const imagePath = (path: string) => /\.(?:svg|png|jpe?g|gif|webp|avif|heic|bmp|ico|tiff?)$/i.test(path)
const codePath = (path: string) => /\.(?:[cm]?[jt]sx?|py|rb|go|rs|c|cpp|h|hpp|swift|kt|java|sh|css|scss|less|json|xml|ya?ml|toml|sql|txt|md|markdown|csv|log|ini|conf|env)$/i.test(path)

export const deckOf = (resource: ChatReplyResource): ChatReplyDeck | undefined => ('deck' in resource ? resource.deck : undefined)
export const isMissing = (resource: ChatReplyResource): boolean => 'missing' in resource
export const fileName = (path: string): string => path.split('/').filter(Boolean).at(-1) || '/'
const slideCount = (slides: number) => `${slides} ${slides === 1 ? 'slide' : 'slides'}`

/** What the Mac can do with a resource from the phone: present a deck, show a page or image as a tile, or nothing. */
export function tileActionFor(resource: ChatReplyResource): ResourceTileAction | undefined {
  if (isMissing(resource)) return undefined
  if (deckOf(resource)) return 'slides'
  return 'kind' in resource && resource.kind === 'file' && canTileResource(resource.path) ? 'tile' : undefined
}

type IconName = React.ComponentProps<typeof Feather>['name']
export function resourceIcon(resource: ChatReplyResource): IconName {
  if (deckOf(resource)) return 'monitor'
  if ('kind' in resource && resource.kind === 'folder') return 'folder'
  return imagePath(resource.path) ? 'image' : codePath(resource.path) ? 'code' : 'file'
}

/** A resource's folder, relative to the chat's folder when it is inside it, else with `~` for the home folder. */
export function resourceDirectory(path: string, cwd: string): string {
  const directory = path.slice(0, path.lastIndexOf('/')) || '/'
  const root = cwd.replace(/\/$/, '')
  if (root && (directory === root || directory.startsWith(`${root}/`))) return directory === root ? '.' : directory.slice(root.length + 1)
  return directory.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
}

export function resourceMeta(resource: ChatReplyResource, now = Date.now()): string {
  if ('missing' in resource) return 'Not found'
  if (resource.deck) return slideCount(resource.deck.slides)
  if (resource.kind === 'folder') return resource.entries === undefined ? 'Folder' : `${resource.entries} items`
  const size = resource.size
  const bytes = size === undefined ? '' : size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 ** 2).toFixed(1)} MB`
  const seconds = Math.max(0, (now - (resource.mtimeMs ?? now)) / 1000)
  const age = seconds < 60 ? 'just now' : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` : seconds < 86400 ? `${Math.floor(seconds / 3600)}h ago` : `${Math.floor(seconds / 86400)}d ago`
  return [bytes, resource.mtimeMs === undefined ? '' : age].filter(Boolean).join(' · ')
}

const ACTION_LABEL: Record<ResourceTileAction, string> = { tile: 'Open as tile on Mac', slides: 'Present on Mac' }

/** Runs a tile action on the Mac and reports how it went: a line under the reply, or an alert when it failed. */
export function useMacAction(): ((path: string, action: ResourceTileAction) => void) | undefined {
  const { resourceAction } = use(ReplyServicesContext)
  const { notify } = use(ReplyContext)
  if (!resourceAction) return undefined
  return (path, action) => {
    resourceAction(path, action).then(
      (result) => notify?.(resourceActionNotice(action, result)),
      (error: unknown) => Alert.alert("Couldn't open it on your Mac", error instanceof Error ? error.message : String(error)),
    )
  }
}

/** The menu a resource chip or card opens: the Mac action the daemon can do with it, and Copy path. */
export function useResourceMenu(resource: ChatReplyResource): () => void {
  const mac = useMacAction()
  const { notify } = use(ReplyContext)
  const action = tileActionFor(resource)
  const deck = deckOf(resource)
  return () => {
    const options: MenuOption[] = []
    if (mac && action) options.push({ label: ACTION_LABEL[action], run: () => mac(resource.path, action) })
    options.push({ label: 'Copy path', run: () => copyText(resource.path, notify) })
    showMenu(isMissing(resource) ? `${resource.path} — not found` : deck ? `${deck.title} · ${slideCount(deck.slides)}` : resource.path, options)
  }
}

/** An inline file, folder or deck the reply names: a tinted run of text, as a native view can't sit inside text. */
export function ResourceChip({ resource, children }: { resource: ChatReplyResource; children: ReactNode }): React.JSX.Element {
  const theme = useTheme()
  const open = useResourceMenu(resource)
  const missing = isMissing(resource)
  const deck = deckOf(resource)
  const color = missing ? theme.muted : theme.accent
  return (
    <Text
      accessibilityRole="button"
      accessibilityLabel={missing ? `${resource.path}, not found` : deck ? `${deck.title}, ${slideCount(deck.slides)}` : resource.path}
      onPress={open}
      suppressHighlighting={false}
      style={[styles.chip, { color, backgroundColor: withAlpha(missing ? theme.muted : theme.accent, 0.12) }, missing && styles.missing]}
      testID="chat-resource-chip"
    >
      <Feather name={resourceIcon(resource)} size={12} color={color} />{' '}{children}
      {deck ? <Text style={{ color: theme.muted }}>{` · ${slideCount(deck.slides)}`}</Text> : null}
    </Text>
  )
}

export type ResourceCardRow = { resource: ChatReplyResource; description?: ReactNode }

/** A list whose items each start with a resource: one card per item, as on the desktop. */
export function ResourceCardList({ rows, cwd }: { rows: readonly ResourceCardRow[]; cwd: string }): React.JSX.Element {
  const theme = useTheme()
  return (
    <View accessibilityRole="list" style={[styles.cards, { borderColor: theme.border, backgroundColor: theme.surface }]} testID="chat-resource-cards">
      {rows.map((row, index) => <ResourceCard key={`${row.resource.ref}:${index}`} {...row} cwd={cwd} first={index === 0} />)}
    </View>
  )
}

function ResourceCard({ resource, description, cwd, first }: ResourceCardRow & { cwd: string; first: boolean }) {
  const theme = useTheme()
  const open = useResourceMenu(resource)
  const mac = useMacAction()
  const { notify } = use(ReplyContext)
  const missing = isMissing(resource)
  const deck = deckOf(resource)
  const action = tileActionFor(resource)
  return (
    <Pressable
      accessibilityLabel={deck ? deck.title : fileName(resource.path)}
      accessibilityHint="Shows what you can do with it"
      onPress={open}
      style={({ pressed }) => [styles.card, !first && { borderTopColor: theme.border, borderTopWidth: StyleSheet.hairlineWidth }, pressed && { backgroundColor: theme.surfaceHover }]}
      testID="chat-resource-card"
    >
      <View style={[styles.iconTile, { borderColor: theme.border, backgroundColor: theme.surfaceSoft }]}>
        <Feather name={resourceIcon(resource)} size={14} color={missing ? theme.muted : theme.accent} />
      </View>
      <View style={styles.cardBody}>
        <View style={styles.cardTitleRow}>
          <Text numberOfLines={1} style={[deck ? styles.cardTitle : styles.cardTitleMono, { color: missing ? theme.muted : theme.text }, missing && styles.missing]}>
            {deck ? deck.title : fileName(resource.path)}
          </Text>
          <Text numberOfLines={1} style={[styles.meta, { color: theme.muted }]}>{resourceMeta(resource)}</Text>
        </View>
        {description}
        <Text numberOfLines={1} style={[styles.directory, { color: theme.textDim }]}>
          {deck ? `Slide 1 · ${deck.first ?? 'Slide 1'}` : resourceDirectory(resource.path, cwd)}
        </Text>
        <View style={styles.cardActions}>
          {mac && action ? (
            <Pressable accessibilityRole="button" accessibilityLabel={action === 'slides' ? 'Present on Mac' : 'Open on Mac'} hitSlop={6} onPress={() => mac(resource.path, action)} style={[styles.cardButton, { borderColor: theme.borderMid }]}>
              <Feather name={action === 'slides' ? 'monitor' : 'external-link'} size={12} color={theme.textSoft} />
              <Text style={[styles.cardButtonText, { color: theme.textSoft }]}>{action === 'slides' ? 'Present on Mac' : 'Open on Mac'}</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel="Copy path" hitSlop={6} onPress={() => copyText(resource.path, notify)} style={[styles.cardButton, { borderColor: theme.borderMid }]}>
            <Feather name="copy" size={12} color={theme.textSoft} />
            <Text style={[styles.cardButtonText, { color: theme.textSoft }]}>Copy path</Text>
          </Pressable>
        </View>
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  chip: { fontFamily: MONO, fontSize: 13 },
  missing: { textDecorationLine: 'line-through' },
  cards: { borderWidth: 1, borderRadius: 10, overflow: 'hidden' },
  card: { flexDirection: 'row', gap: 10, paddingHorizontal: 10, paddingVertical: 9 },
  iconTile: { width: 28, height: 28, borderRadius: 7, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  cardBody: { flex: 1, minWidth: 0, gap: 3 },
  cardTitleRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  cardTitle: { flex: 1, fontSize: 14, fontWeight: '600' },
  cardTitleMono: { flex: 1, fontSize: 13, fontFamily: MONO },
  meta: { flexShrink: 0, fontSize: 11.5 },
  directory: { fontSize: 11.5, fontFamily: MONO },
  cardActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  cardButton: { flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderRadius: 7, paddingHorizontal: 8, paddingVertical: 4 },
  cardButtonText: { fontSize: 12, fontWeight: '600' },
})
