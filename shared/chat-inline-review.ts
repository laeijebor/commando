/**
 * Inline review: comments the user pins on a mock-up, canvas frame or diagram
 * in a chat reply, sent to the agent as one plain-text message.
 *
 *   Comments on Accounts.html (.redline/settings/Accounts.html):
 *   1. (at 42% across, 18% down, near the element labelled "Connect") Make this button secondary
 *   2. (at 70% across, 55% down) Too much padding here
 *
 * Any agent reads it as written. Commando parses it back from the transcript,
 * so the pins stay on the block as sent, across reloads. The quoted label is
 * what the page reported under the pin, never the user's words, and the
 * message says so.
 */
import type { ChatReplyEmbed, ChatReplyEmbedFrame, ChatReplyImage } from './agent-chat.js'
import { mermaidKind, mermaidTitle } from './mermaid-caption.js'
import { prDiagramCaption, sha256Hex } from './pr-diagram.js'

/** What the comments are on: a name, and the file path, URL or diagram kind it came from. */
export type ReviewTarget = { name: string; source?: string }

/** A pin as a fraction (0 to 1) of the block's content box, so it survives resizes. */
export type ReviewPin = { x: number; y: number; note: string; near?: string }

export const REVIEW_LIMITS = { pins: 50, note: 2000, near: 60 }

const CONTINUATION = '   '
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim()
const percent = (fraction: number) => Math.round(Math.min(1, Math.max(0, fraction)) * 100)

/** The message's first line, which also tells which block a sent message belongs to. */
export function reviewHeader(target: ReviewTarget): string {
  const source = target.source ? oneLine(target.source) : ''
  return `Comments on ${oneLine(target.name) || 'this'}${source ? ` (${source})` : ''}:`
}

/** A point on a box as fractions of it, clamped to the box. */
export function pinPoint(box: { left: number; top: number; width: number; height: number }, clientX: number, clientY: number): { x: number; y: number } {
  const fraction = (offset: number, size: number) => size > 0 ? Math.min(1, Math.max(0, offset / size)) : 0.5
  return { x: fraction(clientX - box.left, box.width), y: fraction(clientY - box.top, box.height) }
}

/**
 * The text of the element under a pin, as a mock-up reports it: one line, no
 * double quotes (it is quoted in the message), and dropped when it is long
 * enough to be a whole section rather than a label.
 */
export function nearText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = oneLine(value).replace(/"/g, "'")
  return text && text.length <= REVIEW_LIMITS.near ? text : undefined
}

/** One numbered line per pin; a note's further lines are indented under it, and blank lines dropped. */
export function formatReviewMessage(target: ReviewTarget, pins: readonly ReviewPin[]): string {
  const lines = [reviewHeader(target)]
  pins.slice(0, REVIEW_LIMITS.pins).forEach((pin, index) => {
    const near = nearText(pin.near)
    const [first = '', ...rest] = pin.note.slice(0, REVIEW_LIMITS.note).split('\n').map((line) => line.trim()).filter(Boolean)
    lines.push(`${index + 1}. (at ${percent(pin.x)}% across, ${percent(pin.y)}% down${near ? `, near the element labelled "${near}"` : ''}) ${first}`)
    for (const line of rest) lines.push(CONTINUATION + line)
  })
  return lines.join('\n')
}

const PIN_LINE = /^(\d+)\. \(at (\d{1,3})%(?: across)?, (\d{1,3})%(?: down)?(?:, near the element labelled "([^"]*)")?\) (.*)$/

/** The pins of a message for this header, or undefined when the message isn't one. */
export function parseReviewMessage(header: string, message: string): ReviewPin[] | undefined {
  const lines = message.trim().split('\n')
  if (lines[0]?.trim() !== header || lines.length < 2) return undefined
  const pins: ReviewPin[] = []
  for (const line of lines.slice(1)) {
    const pin = PIN_LINE.exec(line.trimEnd())
    if (pin) {
      const [, number, x, y, near, note] = pin
      if (Number(number) !== pins.length + 1 || Number(x) > 100 || Number(y) > 100) return undefined
      pins.push({ x: Number(x) / 100, y: Number(y) / 100, note: note.trim(), ...(near ? { near } : {}) })
    } else if (line.startsWith(CONTINUATION) && line.trim() && pins.length) {
      pins[pins.length - 1].note += `\n${line.trim()}`
    } else return undefined
  }
  return pins
}

/**
 * The comments already sent on a block: each text (user messages after its
 * reply, then queued ones) that is a review for this header. A host joins
 * queued messages with a blank line when a turn ends, so each part is tried.
 */
export function settledReviews(header: string, texts: readonly string[]): { text: string; pins: ReviewPin[] }[] {
  const found: { text: string; pins: ReviewPin[] }[] = []
  for (const text of texts) {
    if (!text.includes(header)) continue
    for (const part of text.split('\n\n')) {
      const pins = parseReviewMessage(header, part)
      if (pins) found.push({ text: part.trim(), pins })
    }
  }
  return found
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path
/** A few hex digits of a generated diagram's source, so two untitled diagrams of one kind get different headers. */
const sourceTag = (source: string) => sha256Hex(source.trim()).slice(0, 4)

/** An HTML mock-up: its file name, and its path as the agent wrote it. */
export function htmlEmbedTarget(embed: Pick<ChatReplyEmbed, 'src' | 'path'>): ReviewTarget {
  return { name: fileName(embed.path ?? embed.src), source: embed.src }
}

/** One frame of a canvas board: the board and frame titles, and the frame's file in the canvas folder. */
export function canvasFrameTarget(embed: Pick<ChatReplyEmbed, 'src' | 'url' | 'title'>, frame: ChatReplyEmbedFrame): ReviewTarget {
  const file = embed.url && frame.url.startsWith(embed.url) ? frame.url.slice(embed.url.length) : ''
  let decoded = file
  try { decoded = decodeURIComponent(file) } catch { /* keep it encoded */ }
  return { name: `${embed.title || 'Canvas'} › ${frame.title}`, source: decoded ? `${embed.src.replace(/\/+$/, '')}/${decoded}` : embed.src }
}

/** An image (an SVG or a diagram PNG) the reply shows from a file. */
export function imageTarget(src: string): ReviewTarget {
  return { name: fileName(src), source: src }
}

/** A ```mermaid fence: its title or kind, and the kind with a tag of its source. */
export function mermaidTarget(source: string): ReviewTarget {
  const kind = mermaidKind(source)
  return { name: mermaidTitle(source) ?? kind, source: `mermaid ${kind.toLowerCase()} · ${sourceTag(source)}` }
}

/** A ```pr-diagram fence: its title, and its type with a tag of its source. */
export function prDiagramTarget(source: string): ReviewTarget {
  const caption = prDiagramCaption(source)
  return { name: caption.title ?? 'Diagram', source: `${caption.type ? `pr-diagram ${caption.type}` : 'pr-diagram'} · ${sourceTag(source)}` }
}

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*(mermaid|pr-diagram)[ \t]*\n([\s\S]*?)\n {0,3}\1[`~]*[ \t]*$/gm

/** The headers of every block in an assistant reply that takes comments. */
export function replyReviewHeaders(item: { text: string; images?: readonly ChatReplyImage[]; embeds?: readonly ChatReplyEmbed[] }): string[] {
  const headers: string[] = []
  for (const embed of item.embeds ?? []) {
    if (embed.error || !embed.url) continue
    if (embed.kind === 'html') headers.push(reviewHeader(htmlEmbedTarget(embed)))
    else for (const frame of embed.frames ?? []) headers.push(reviewHeader(canvasFrameTarget(embed, frame)))
  }
  for (const image of item.images ?? []) if ('id' in image) headers.push(reviewHeader(imageTarget(image.src)))
  for (const match of item.text.matchAll(FENCE)) {
    headers.push(reviewHeader(match[2] === 'mermaid' ? mermaidTarget(match[3]) : prDiagramTarget(match[3])))
  }
  return headers
}

/** Where each header's blocks are: the timeline positions of the replies that show it, in order. */
export type ReviewOwners = ReadonlyMap<string, readonly number[]>

export function reviewOwners(replies: readonly { order: number; headers: readonly string[] }[]): ReviewOwners {
  const owners = new Map<string, number[]>()
  for (const reply of [...replies].sort((a, b) => a.order - b.order)) {
    for (const header of new Set(reply.headers)) owners.set(header, [...(owners.get(header) ?? []), reply.order])
  }
  return owners
}

/**
 * The texts a block's comments can be in: user messages after its reply and
 * before the next reply that shows the same block (that copy owns later
 * rounds), then queued messages when no later copy exists.
 */
export function ownedReviewTexts(header: string, replyOrder: number | undefined, userMessages: readonly { text: string; order: number }[], queued: readonly string[], owners: ReviewOwners): readonly string[] {
  if (replyOrder === undefined) return queued
  const next = owners.get(header)?.find((order) => order > replyOrder) ?? Infinity
  const texts = userMessages.filter((message) => message.order > replyOrder && message.order < next).map((message) => message.text)
  return next === Infinity ? [...texts, ...queued] : texts
}
