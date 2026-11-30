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
