import { memo, use, useMemo, type ReactNode } from 'react'
import { Linking, Platform, ScrollView, StyleSheet, Text, View, type TextStyle } from 'react-native'
import { Lexer, type Token, type Tokens } from 'marked'

import type { ChatReplyDiagram, ChatReplyEmbed, ChatReplyImage, ChatReplyResource } from '@commando/agent-chat'
import { COMMANDO_UI_FENCE } from '@commando/commando-ui'
import { parseRichLink, type RichLink } from '@commando/rich-links'
import { useTheme, type Theme } from '../theme'
import { CodeBlock } from './CodeBlock'
import { CommandoUiFence } from './CommandoUi'
import { MermaidFence, PrDiagramFence } from './DiagramBlock'
import { ReplyContext } from './replyContext'
import { RenderBoundary } from './RenderBoundary'
import { ReplyImage } from './ReplyImage'
import { deckOf, ResourceCardList, ResourceChip } from './ResourceChip'
import { RichLinkCardList, RichLinkChip } from './RichLinks'

export { CodeBlock } from './CodeBlock'

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'

/**
 * Claude's Markdown, drawn with native views: `marked` lexes it (GFM, as the
 * web's remark-gfm does) and each token maps onto `Text` and `View`. Code
 * blocks and tables scroll sideways instead of wrapping, so a long line keeps
 * its shape on a phone. In a reply, the generative UI the desktop draws comes
 * through too: path and link chips, card lists, diagrams, embeds and
 * commando-ui blocks.
 */
export const Markdown = memo(function Markdown({ text, tone = 'body', images, resources, diagrams, embeds, baseUrl, cwd, running, itemId, answerable, notify }: {
  text: string
  tone?: 'body' | 'thought'
  /** A reply's stored local images, the daemon they load from, and whether the reply still streams. */
  images?: readonly ChatReplyImage[] | undefined
  /** What the daemon attached to a reply: the paths it names, its rendered diagrams and its embeds. */
  resources?: readonly ChatReplyResource[] | undefined
  diagrams?: readonly ChatReplyDiagram[] | undefined
  embeds?: readonly ChatReplyEmbed[] | undefined
  baseUrl?: string | undefined
  cwd?: string | undefined
  running?: boolean | undefined
  /** The assistant item this is; with `answerable`, its commando-ui blocks take answers. */
  itemId?: string | undefined
  answerable?: boolean | undefined
  notify?: ((message: string) => void) | undefined
}) {
  const theme = useTheme()
  const tokens = useMemo(() => lex(text), [text])
  const reply = useMemo(
    () => ({ images, resources, diagrams, embeds, baseUrl, cwd, running, itemId, answerable, notify }),
    [images, resources, diagrams, embeds, baseUrl, cwd, running, itemId, answerable, notify],
  )
  const base: TextStyle = tone === 'thought'
    ? { color: theme.muted, fontStyle: 'italic', fontSize: 14, lineHeight: 20 }
    : { color: theme.textSoft, fontSize: 15, lineHeight: 21 }
  // Only a reply draws images (the daemon stores them for replies); thoughts and plans keep the alt text.
  const showImages = baseUrl !== undefined
  return <ReplyContext value={reply}><View style={styles.root}>{blocks(tokens, theme, base, 'md', false, showImages)}</View></ReplyContext>
})

function lex(text: string): Token[] {
  try {
    return new Lexer({ gfm: true }).lex(text)
  } catch {
    // marked doesn't throw on Markdown it can't read, but a half-streamed reply must never take the view down.
    return [{ type: 'paragraph', raw: text, text, tokens: [{ type: 'text', raw: text, text }] } as Tokens.Paragraph]
  }
}

function blocks(tokens: readonly Token[], theme: Theme, base: TextStyle, key: string, completed = false, showImages = false): ReactNode[] {
  return tokens.flatMap((token, index) => {
    const node = block(token, theme, base, `${key}.${index}`, completed, showImages)
    return node === null ? [] : [node]
  })
}

function block(token: Token, theme: Theme, base: TextStyle, key: string, completed: boolean, showImages: boolean): ReactNode {
  switch (token.type) {
    case 'space':
    case 'def':
      return null
    case 'paragraph':
    case 'text': {
      const item = token as Tokens.Paragraph | Tokens.Text
      if (showImages && item.tokens?.some((part) => part.type === 'image')) return <View key={key} style={styles.withImages}>{withImages(item.tokens, theme, base, key, completed)}</View>
      return <Text key={key} selectable style={base}>{item.tokens ? inline(item.tokens, theme, key, completed) : item.text}</Text>
    }
    case 'heading': {
      const heading = token as Tokens.Heading
      return (
        <Text key={key} selectable style={[base, styles.heading, { color: completed ? theme.muted : theme.text, fontSize: heading.depth <= 2 ? 17 : 15.5 }]}>
          {inline(heading.tokens, theme, key, completed)}
        </Text>
      )
    }
    case 'code':
      return <Fence key={key} code={(token as Tokens.Code).text} lang={(token as Tokens.Code).lang} />
    case 'blockquote':
      return (
        <View key={key} style={[styles.quote, { borderLeftColor: theme.borderStrong }]}>
          {blocks((token as Tokens.Blockquote).tokens, theme, { ...base, color: theme.muted }, key, completed, showImages)}
        </View>
      )
    case 'list':
      return <MarkdownList key={key} list={token as Tokens.List} theme={theme} base={base} listKey={key} completed={completed} showImages={showImages} />
    case 'hr':
      return <View key={key} style={[styles.rule, { backgroundColor: theme.border }]} />
    case 'table':
      return <Table key={key} table={token as Tokens.Table} base={base} />
    case 'html':
      return <Text key={key} selectable style={[base, { color: theme.muted }]}>{(token as Tokens.HTML).text.trim()}</Text>
    default:
      return 'text' in token && typeof token.text === 'string' ? <Text key={key} selectable style={base}>{token.text}</Text> : null
  }
}

/** A fenced block: a commando-ui block, a diagram, or code. A block that fails to draw shows its source. */
function Fence({ code, lang }: { code: string; lang?: string | undefined }): React.JSX.Element {
  const language = lang?.trim().split(/\s+/)[0]?.toLowerCase()
  const plain = <CodeBlock code={code} lang={lang} />
  const rich = language === COMMANDO_UI_FENCE ? <CommandoUiFence source={code.trimEnd()} />
    : language === 'pr-diagram' ? <PrDiagramFence source={code} />
    : language === 'mermaid' ? <MermaidFence source={code.trimEnd()} />
    : null
  return rich ? <RenderBoundary fallback={plain} resetKey={code} what={`A ${language} block`}>{rich}</RenderBoundary> : plain
}

type ListLead = { lead: Tokens.Link | Tokens.Codespan; rest: Token[]; more: Token[] }

/** An item's leading link or inline code, the inline text after it, and its further blocks (a nested list). */
function listLead(item: Tokens.ListItem): ListLead | undefined {
  if (item.task) return undefined
  const [first, ...more] = item.tokens.filter((token) => token.type !== 'space')
  if (!first || (first.type !== 'text' && first.type !== 'paragraph')) return undefined
  const parts = (first as Tokens.Text | Tokens.Paragraph).tokens
  if (!parts) return undefined
  const index = parts.findIndex((part) => !(part.type === 'text' && !(part as Tokens.Text).tokens && !(part as Tokens.Text).text.trim()))
  const lead = parts[index]
  if (!lead || (lead.type !== 'link' && lead.type !== 'codespan')) return undefined
  return { lead: lead as Tokens.Link | Tokens.Codespan, rest: parts.slice(index + 1), more }
}

/** A ref as a link writes it; a lone surrogate makes `encodeURI` throw, and then nothing matches. */
function encodedRef(ref: string): string | undefined {
  try {
    return encodeURI(ref)
  } catch {
    return undefined
  }
}

/** The resource a link or inline code names: a link by its address, inline code (one backtick) by its text. */
function resourceFor(resources: readonly ChatReplyResource[] | undefined, token: Tokens.Link | Tokens.Codespan): ChatReplyResource | undefined {
  if (!resources?.length) return undefined
  if (token.type === 'link') return resources.find((resource) => resource.ref === token.href || encodedRef(resource.ref) === token.href)
  if (!/^`[^`]/.test(token.raw)) return undefined
  const text = decode(token.text)
  return resources.find((resource) => resource.ref === text)
}

/** Plain text of inline tokens, for a link's label. */
function plain(tokens: readonly Token[] | undefined): string {
  return (tokens ?? []).map((token) => ('tokens' in token && Array.isArray(token.tokens) ? plain(token.tokens) : 'text' in token && typeof token.text === 'string' ? decode(token.text) : '')).join('')
}

/**
 * A list. When every item starts with a file the reply names (two or more,
 * or one deck), or with a PR or Linear link (two or more), it becomes a card
 * list, as on the desktop; the rest of each item is the card's description.
 */
function MarkdownList({ list, theme, base, listKey, completed, showImages }: { list: Tokens.List; theme: Theme; base: TextStyle; listKey: string; completed: boolean; showImages: boolean }): React.JSX.Element {
  const { resources, cwd = '' } = use(ReplyContext)
  const leads = list.items.map(listLead)
  const description = (lead: ListLead, index: number): ReactNode => {
    const rest = lead.rest.slice()
    const first = rest[0]
    // The separator between the path and its note: "`a.ts` — the entry".
    if (first?.type === 'text' && !(first as Tokens.Text).tokens) rest[0] = { ...first, text: (first as Tokens.Text).text.replace(/^\s*[—–:-]\s*/, '') } as Tokens.Text
    const text = rest.some((part) => part.type !== 'text' || (part as Tokens.Text).text.trim() || (part as Tokens.Text).tokens)
      ? <Text selectable style={[base, styles.description, { color: theme.muted }]}>{inline(rest, theme, `${listKey}.${index}.d`, completed)}</Text>
      : null
    if (!text && !lead.more.length) return undefined
    return <View style={styles.descriptionBlock}>{text}{blocks(lead.more, theme, { ...base, fontSize: 13.5, lineHeight: 19 }, `${listKey}.${index}.m`, completed, showImages)}</View>
  }
  const start = typeof list.start === 'number' ? list.start : 1
  const plainList = (
    <View style={styles.list}>
      {list.items.map((item, index) => (
        <View key={`${listKey}.${index}`} style={styles.listItem}>
          <Text style={[base, styles.marker, { color: item.task && item.checked ? theme.green : theme.muted }]}>
            {item.task ? (item.checked ? '✓' : '☐') : list.ordered ? `${start + index}.` : '•'}
          </Text>
          <View style={styles.listBody}>{blocks(item.tokens, theme, item.task && item.checked ? { ...base, color: theme.muted } : base, `${listKey}.${index}`, completed || Boolean(item.task && item.checked), showImages)}</View>
        </View>
      ))}
    </View>
  )
  const cards = (node: ReactNode) => <RenderBoundary fallback={plainList} resetKey={list.raw} what="A card list">{node}</RenderBoundary>
  if (leads.every((lead) => lead !== undefined)) {
    const found = leads.map((lead) => resourceFor(resources, lead.lead))
    if ((found.length >= 2 || (found.length === 1 && found[0] && deckOf(found[0]))) && found.every((resource) => resource !== undefined)) {
      return cards(<ResourceCardList cwd={cwd} rows={found.map((resource, index) => ({ resource, description: description(leads[index]!, index) }))} />)
    }
    const links = leads.map((lead) => (lead.lead.type === 'link' ? parseRichLink(lead.lead.href) : null))
    if (links.length >= 2 && links.every((link): link is RichLink => link !== null)) {
      return cards(<RichLinkCardList rows={links.map((link, index) => ({ link, label: plain((leads[index]!.lead as Tokens.Link).tokens), description: description(leads[index]!, index) }))} />)
    }
  }
  return plainList
}

/** A paragraph holding images: its text in runs, each image on its own line at the reply's width (a native image can't sit in text). */
function withImages(tokens: readonly Token[], theme: Theme, base: TextStyle, key: string, completed: boolean): ReactNode[] {
  const nodes: ReactNode[] = []
  let run: Token[] = []
  const flush = () => {
    // The line breaks around an image end with it: trim them from the run's edges.
    while (run.length && isBreak(run[0]!)) run.shift()
    while (run.length && isBreak(run.at(-1)!)) run.pop()
    if (run.length) {
      const last = run.length - 1
      run = run.map((part, index) => {
        if (part.type !== 'text' || part.tokens) return part
        let text = (part as Tokens.Text).text
        if (index === 0) text = text.trimStart()
        if (index === last) text = text.trimEnd()
        return { ...part, text }
      })
      nodes.push(<Text key={`${key}.t${nodes.length}`} selectable style={base}>{inline(run, theme, `${key}.t${nodes.length}`, completed)}</Text>)
    }
    run = []
  }
  for (const part of tokens) {
    if (part.type !== 'image') {
      run.push(part)
      continue
    }
    flush()
    const image = part as Tokens.Image
    nodes.push(
      <RenderBoundary key={`${key}.i${nodes.length}`} fallback={<Text selectable style={[base, { color: theme.muted }]}>{image.text || image.href}</Text>} resetKey={image.href} what="A reply image">
        <ReplyImage src={image.href} alt={image.text} />
      </RenderBoundary>,
    )
  }
  flush()
  return nodes
}

function isBreak(token: Token): boolean {
  return token.type === 'br' || (token.type === 'text' && !(token as Tokens.Text).tokens && !(token as Tokens.Text).text.trim())
}

/** Inline code: a chip when it names a file the reply's daemon resolved, else code. */
function CodeSpan({ token, theme, completed, chips }: { token: Tokens.Codespan; theme: Theme; completed: boolean; chips: boolean }): React.JSX.Element {
  const { resources } = use(ReplyContext)
  const text = decode(token.text)
  const resource = chips ? resourceFor(resources, token) : undefined
  if (resource) return <ResourceChip resource={resource}>{text}</ResourceChip>
  return <Text style={[styles.codespan, { color: completed ? theme.muted : theme.text, backgroundColor: theme.surfaceSoft }]}>{text}</Text>
}

/** A link: a chip for a file the reply names or a GitHub PR or Linear issue, else a plain link. */
function InlineLink({ token, theme, id, completed }: { token: Tokens.Link; theme: Theme; id: string; completed: boolean }): React.JSX.Element {
  const { resources } = use(ReplyContext)
  const resource = resourceFor(resources, token)
  if (resource) return <ResourceChip resource={resource}>{inline(token.tokens, theme, id, completed, false)}</ResourceChip>
  const rich = parseRichLink(token.href)
  if (rich) return <RichLinkChip link={rich} label={plain(token.tokens)} />
  return (
    <Text style={{ color: completed ? theme.muted : theme.accent }} onPress={() => { void Linking.openURL(token.href).catch(() => undefined) }}>
      {inline(token.tokens, theme, id, completed, false)}
    </Text>
  )
}

function inline(tokens: readonly Token[], theme: Theme, key: string, completed = false, chips = true): ReactNode[] {
  return tokens.map((token, index) => {
    const id = `${key}.${index}`
    switch (token.type) {
      case 'strong':
        return <Text key={id} style={[styles.strong, { color: completed ? theme.muted : theme.text }]}>{inline((token as Tokens.Strong).tokens, theme, id, completed, chips)}</Text>
      case 'em':
        return <Text key={id} style={styles.em}>{inline((token as Tokens.Em).tokens, theme, id, completed, chips)}</Text>
      case 'del':
        return <Text key={id} style={completed ? undefined : styles.del}>{inline((token as Tokens.Del).tokens, theme, id, completed, chips)}</Text>
      case 'codespan': {
        const code = token as Tokens.Codespan
        const shown = <Text style={[styles.codespan, { color: completed ? theme.muted : theme.text, backgroundColor: theme.surfaceSoft }]}>{decode(code.text)}</Text>
        return chips
          ? <RenderBoundary key={id} fallback={shown} what="A path chip"><CodeSpan token={code} theme={theme} completed={completed} chips /></RenderBoundary>
          : <Text key={id}>{shown}</Text>
      }
      case 'link':
        // A link inside a link can't be tapped apart; it stays the outer link's text.
        return chips
          ? <RenderBoundary key={id} fallback={<Text style={{ color: theme.accent }}>{plain((token as Tokens.Link).tokens) || (token as Tokens.Link).href}</Text>} what="A link chip"><InlineLink token={token as Tokens.Link} theme={theme} id={id} completed={completed} /></RenderBoundary>
          : <Text key={id}>{inline((token as Tokens.Link).tokens, theme, id, completed, false)}</Text>
      case 'image':
        // Outside a reply, or inside a link or table cell, an image's alt text stands in for it.
        return (token as Tokens.Image).text ? <Text key={id} style={{ color: theme.muted }}>{(token as Tokens.Image).text}</Text> : null
      case 'br':
        return '\n'
      case 'text': {
        const text = token as Tokens.Text
        return text.tokens ? <Text key={id}>{inline(text.tokens, theme, id, completed, chips)}</Text> : decode(text.text)
      }
      case 'escape':
        return decode((token as Tokens.Escape).text)
      default:
        return 'text' in token && typeof token.text === 'string' ? decode(token.text) : null
    }
  })
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }

/** marked escapes `&<>"'` in inline text for HTML; native text wants them back. */
function decode(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity)
}

function Table({ table, base }: { table: Tokens.Table; base: TextStyle }): React.JSX.Element {
  const theme = useTheme()
  const row = (cells: Tokens.TableCell[], header: boolean, key: string) => (
    <View key={key} style={[styles.tableRow, { borderBottomColor: theme.border }]}>
      {cells.map((cell, index) => (
        <Text key={`${key}.${index}`} selectable style={[base, styles.tableCell, header && { color: theme.text, fontWeight: '700' }]}>
          {inline(cell.tokens, theme, `${key}.${index}`)}
        </Text>
      ))}
    </View>
  )
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator style={[styles.table, { borderColor: theme.border }]}>
      <View>
        {row(table.header, true, 'h')}
        {table.rows.map((cells, index) => row(cells, false, `r${index}`))}
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  root: { gap: 8 },
  withImages: { gap: 8 },
  heading: { fontWeight: '700', marginTop: 2 },
  strong: { fontWeight: '700' },
  em: { fontStyle: 'italic' },
  del: { textDecorationLine: 'line-through' },
  codespan: { fontFamily: MONO, fontSize: 13 },
  quote: { borderLeftWidth: 3, paddingLeft: 10, gap: 6 },
  list: { gap: 4 },
  listItem: { flexDirection: 'row', gap: 6 },
  marker: { minWidth: 14 },
  listBody: { flex: 1, minWidth: 0, gap: 4 },
  description: { fontSize: 13.5, lineHeight: 19 },
  descriptionBlock: { gap: 4 },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: 4 },
  table: { borderWidth: 1, borderRadius: 8, flexGrow: 0 },
  tableRow: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  tableCell: { width: 160, paddingHorizontal: 8, paddingVertical: 5, fontSize: 13.5, lineHeight: 19 },
})
