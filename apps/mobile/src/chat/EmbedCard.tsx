import { use } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import type { ChatReplyEmbed, ChatReplyEmbedError } from '@commando/agent-chat'
import { useTheme } from '../theme'
import { ReplyContext } from './replyContext'
import { copyText, fileName, resourceDirectory, useMacAction } from './ResourceChip'

const EMBED_NOTES: Record<ChatReplyEmbedError, string> = {
  missing: 'File not found',
  'not-embeddable': "Can't be shown inline",
  invalid: 'Not a canvas Commando can read',
}

function embedDetail(embed: ChatReplyEmbed): string {
  if (embed.kind === 'html') return 'HTML mock-up'
  const frames = embed.frames?.length ?? 0
  return frames ? `Canvas · ${frames} ${frames === 1 ? 'frame' : 'frames'}` : 'Canvas'
}

/**
 * An HTML mock-up or canvas board the reply shows inline. The phone draws no
 * frames in the chat: a card names it, and Open on Mac shows it as a tile
 * through the same resource route the desktop's chips use.
 */
export function EmbedCard({ embed, alt }: { embed: ChatReplyEmbed; alt: string }): React.JSX.Element {
  const theme = useTheme()
  const mac = useMacAction()
  const { notify, cwd = '' } = use(ReplyContext)
  const path = embed.path
  const title = embed.title ?? (alt.trim() || fileName(path ?? embed.src))
  const canOpen = Boolean(mac && path && embed.error !== 'missing')
  return (
    <View accessibilityLabel={`${title}, ${embedDetail(embed)}`} style={[styles.card, { borderColor: theme.border, backgroundColor: theme.surface }]} testID="chat-embed">
      <View style={styles.head}>
        <View style={[styles.iconTile, { borderColor: theme.border, backgroundColor: theme.surfaceSoft }]}>
          <Feather name={embed.kind === 'canvas' ? 'grid' : 'layout'} size={15} color={embed.error ? theme.muted : theme.accent} />
        </View>
        <View style={styles.body}>
          <Text numberOfLines={2} style={[styles.title, { color: theme.text }]}>{title}</Text>
          <Text numberOfLines={1} style={[styles.detail, { color: theme.muted }]}>
            {embedDetail(embed)}{path ? ` · ${resourceDirectory(embed.kind === 'canvas' ? `${path}/` : path, cwd)}` : ''}
          </Text>
          {embed.error ? <Text style={[styles.detail, { color: theme.amber }]}>{EMBED_NOTES[embed.error]}</Text> : null}
        </View>
      </View>
      <View style={styles.actions}>
        {canOpen && path ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Open on Mac" onPress={() => mac!(path, 'tile')} style={[styles.button, { backgroundColor: theme.accent }]}>
            <Feather name="external-link" size={13} color={theme.accentInk} />
            <Text style={[styles.buttonText, { color: theme.accentInk }]}>Open on Mac</Text>
          </Pressable>
        ) : null}
        {path ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Copy path" onPress={() => copyText(path, notify)} style={[styles.button, { borderColor: theme.borderMid, borderWidth: 1 }]}>
            <Feather name="copy" size={13} color={theme.textSoft} />
            <Text style={[styles.buttonText, { color: theme.textSoft }]}>Copy path</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 12, padding: 10, gap: 10 },
  head: { flexDirection: 'row', gap: 10 },
  iconTile: { width: 34, height: 34, borderRadius: 8, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  body: { flex: 1, minWidth: 0, gap: 2 },
  title: { fontSize: 14.5, fontWeight: '600' },
  detail: { fontSize: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6 },
  buttonText: { fontSize: 12.5, fontWeight: '600' },
})
