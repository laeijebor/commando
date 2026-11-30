import { use, useMemo, useState, type ReactNode } from 'react'
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import { chatImageStillId, type ChatReplyDiagramError } from '@commando/agent-chat'
import { prDiagramCaption, prDiagramHash } from '@commando/pr-diagram'
import { useTheme } from '../theme'
import { ImageViewer } from './ImageViewer'
import { chatImageUri } from './images'
import { CodeBlock } from './CodeBlock'
import { ReplyContext } from './replyContext'

const DIAGRAM_ERRORS: Record<ChatReplyDiagramError, string> = {
  invalid: "This pr-diagram document isn't valid",
  too_large: 'This pr-diagram document is too large to render (64 KB at most)',
  timeout: 'The pr-diagram renderer took too long',
  failed: "Commando couldn't render this pr-diagram",
  renderer_missing: 'pr-diagram renderer not found',
}

/** The frame a diagram sits in: the picture (or its source) above a caption with a Source toggle. */
export function DiagramFrame({ title, detail, source, error, children }: {
  title: string
  detail: string
  /** What Source shows; without it there is no toggle. */
  source?: string | undefined
  /** Why there is no picture; shown above the source. */
  error?: string | undefined
  /** The picture. */
  children?: ReactNode
}): React.JSX.Element {
  const theme = useTheme()
  const [showSource, setShowSource] = useState(false)
  const picture = !error && children !== undefined
  const sourceShown = Boolean(source) && (showSource || !picture)
  return (
    <View accessibilityLabel={title} style={[styles.frame, { borderColor: theme.border, backgroundColor: theme.surface }]} testID="chat-diagram">
      {error ? <Text accessibilityRole="alert" selectable style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
      {sourceShown && source ? <View style={styles.source}><CodeBlock code={source} /></View> : picture ? children : null}
      <View style={[styles.caption, { borderTopColor: theme.border }]}>
        <Feather name="share-2" size={12} color={theme.muted} />
        <Text numberOfLines={1} style={[styles.captionText, { color: theme.muted }]}>
          <Text style={[styles.captionTitle, { color: theme.textSoft }]}>{title}</Text> · {detail}
        </Text>
        {source && picture ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showSource ? 'Show diagram' : 'Show source'}
            accessibilityState={{ selected: showSource }}
            hitSlop={8}
            onPress={() => setShowSource((value) => !value)}
          >
            <Text style={[styles.toggle, { color: showSource ? theme.accent : theme.muted }]}>Source</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  )
}

/** A stored diagram image at the frame's width, in its own shape; a tap opens it full screen to zoom. */
function DiagramPicture({ uri, title }: { uri: string; title: string }) {
  const theme = useTheme()
  const [ratio, setRatio] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  if (failed) return <Text style={[styles.error, { color: theme.muted }]}>Couldn't load this diagram</Text>
  return (
    <>
      <Pressable accessibilityRole="imagebutton" accessibilityLabel={`Open ${title}`} onPress={() => setOpen(true)}>
        <Image
          accessibilityLabel={title}
          resizeMode="contain"
          source={{ uri }}
          style={[styles.picture, { aspectRatio: ratio ?? 16 / 9 }]}
          testID="chat-diagram-image"
          onLoad={(event) => {
            const { width, height } = event.nativeEvent.source
            if (width > 0 && height > 0) setRatio(width / height)
          }}
          onError={() => setFailed(true)}
        />
      </Pressable>
      <ImageViewer image={open ? { uri, name: title } : null} onClose={() => setOpen(false)} />
    </>
  )
}

/**
 * A ```pr-diagram fence. The daemon renders it and attaches the SVG under the
 * source's hash; the phone shows the PNG the daemon draws of that SVG, as for
 * any SVG reply image. Until it lands a streaming reply shows a placeholder,
 * and outside a reply the fence stays code.
 */
export function PrDiagramFence({ source }: { source: string }): React.JSX.Element {
  const theme = useTheme()
  const { diagrams, baseUrl, running } = use(ReplyContext)
  const hash = useMemo(() => prDiagramHash(source), [source])
  const caption = useMemo(() => prDiagramCaption(source), [source])
  const fallback = <CodeBlock code={source} lang="pr-diagram" />
  if (baseUrl === undefined) return fallback
  const diagram = diagrams?.find((entry) => entry.hash === hash)
  if (!diagram) {
    if (!running) return fallback
    return (
      <View accessibilityRole="progressbar" accessibilityLabel="Rendering diagram" style={[styles.pending, { borderColor: theme.border }]}>
        <ActivityIndicator size="small" color={theme.muted} />
        <Text style={[styles.pendingText, { color: theme.muted }]}>Rendering diagram…</Text>
      </View>
    )
  }
  if ('error' in diagram && diagram.error === 'renderer_missing') {
    return <View style={styles.noted}><Text style={[styles.note, { color: theme.muted }]}>{DIAGRAM_ERRORS.renderer_missing}</Text>{fallback}</View>
  }
  const title = caption.title ?? 'Diagram'
  const detail = caption.type ? `pr-diagram ${caption.type}` : 'pr-diagram'
  if ('error' in diagram) {
    return <DiagramFrame title={title} detail={detail} source={source} error={[DIAGRAM_ERRORS[diagram.error], diagram.message].filter(Boolean).join(':\n')} />
  }
  return (
    <DiagramFrame title={title} detail={detail} source={source}>
      <DiagramPicture uri={chatImageUri(baseUrl, chatImageStillId(diagram.id))} title={title} />
    </DiagramFrame>
  )
}

/** The first word of a Mermaid document names its kind: `flowchart`, `sequenceDiagram`… */
export function mermaidKind(source: string): string {
  const first = source.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('%%') && line !== '---')
  const word = first?.split(/\s+/)[0] ?? ''
  return /^[A-Za-z][\w-]{0,40}$/.test(word) ? word : 'Diagram'
}

/**
 * A ```mermaid fence. Drawing Mermaid needs its JavaScript in a web view, which
 * the phone keeps out of the chat; the source shows as code, labelled, and
 * the Mac draws it.
 */
export function MermaidFence({ source }: { source: string }): React.JSX.Element {
  const theme = useTheme()
  return (
    <View style={styles.noted} testID="chat-mermaid">
      <CodeBlock code={source} lang="mermaid" />
      <Text style={[styles.note, { color: theme.textDim }]}>{mermaidKind(source)} · Mermaid diagrams draw on your Mac</Text>
    </View>
  )
}

const styles = StyleSheet.create({
  frame: { borderWidth: 1, borderRadius: 10, overflow: 'hidden' },
  picture: { width: '100%', maxHeight: 460, backgroundColor: 'transparent' },
  source: { padding: 8 },
  error: { fontSize: 13, lineHeight: 18, paddingHorizontal: 10, paddingTop: 8 },
  caption: { flexDirection: 'row', alignItems: 'center', gap: 6, borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingVertical: 6 },
  captionText: { flex: 1, fontSize: 12 },
  captionTitle: { fontWeight: '600' },
  toggle: { fontSize: 12, fontWeight: '600' },
  pending: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderStyle: 'dashed', borderRadius: 10, paddingHorizontal: 10, paddingVertical: 12 },
  pendingText: { fontSize: 13 },
  noted: { gap: 4 },
  note: { fontSize: 12 },
})
