import { formatApproveAnswer, type CommandoUiBlock } from './commando-ui.js'
import type { DismissedAsk, SessionAsk } from './protocol.js'

export const MAX_ASKS = 10
export const MAX_ASK_OPTIONS = 6
/** Dismissed asks a brief remembers; the oldest go first. */
export const MAX_DISMISSED_ASKS = 20
export const ASK_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/**
 * Keys of asks derived from commando-ui blocks: `ui:<id>`, or `ui:#<hash>` when the block has no
 * id fit for a key. The colon keeps them apart from every key an agent can raise.
 */
export const BLOCK_ASK_KEY = /^ui:#?[A-Za-z0-9._-]{1,64}$/
const BLOCK_ID_KEY = /^[A-Za-z0-9._-]{1,64}$/

/** A key a send may name in `answersAsk`: one an agent raised or one derived from a block. */
export function isAnswerableAskKey(value: unknown): value is string {
  return typeof value === 'string' && (ASK_KEY.test(value) || BLOCK_ASK_KEY.test(value))
}

/** 32-bit FNV-1a, in base 36: short and stable across processes. */
function hash(text: string): string {
  let value = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    value ^= text.charCodeAt(i)
    value = Math.imul(value, 0x01000193)
  }
  return (value >>> 0).toString(36)
}

/** One block ask: its reply and key, so a later reply asking again under the same key is a new question. */
export function blockAskId(itemId: string, key: string): string {
  return `${itemId}\0${key}`
}

/** The ask key of an interactive block: its id when that fits a key, else a hash of its id or its question and options. */
export function blockAskKey(block: Extract<CommandoUiBlock, { component: 'choice' | 'approve' }>): string {
  if (block.id !== undefined && BLOCK_ID_KEY.test(block.id)) return `ui:${block.id}`
  const identity = block.id ?? (block.component === 'choice'
    ? ['choice', block.prompt, ...block.options, block.multiple ? 'multiple' : ''].join('\0')
    : ['approve', block.prompt, block.approveLabel, block.rejectLabel].join('\0'))
  return `ui:#${hash(identity)}`
}
const LIMITS = { question: 240, context: 360, why: 600, option: 80, link: 2_048 } as const
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function text(value: unknown, maximum: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed && trimmed.length <= maximum && !CONTROL.test(trimmed) ? trimmed : null
}

function optionalText(value: unknown, maximum: number): string | undefined | null {
  return value === undefined ? undefined : text(value, maximum)
}

function link(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  const candidate = text(value, LIMITS.link)
  if (!candidate) return null
  try {
    const url = new URL(candidate)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

/** The ask an agent raised (no `askedAt`) or a stored one; null when any field is invalid. */
export function parseSessionAsk(value: unknown, askedAt?: number): SessionAsk | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const key = typeof record.key === 'string' && ASK_KEY.test(record.key) ? record.key : null
  const question = text(record.question, LIMITS.question)
  const context = optionalText(record.context, LIMITS.context)
  const why = optionalText(record.why, LIMITS.why)
  const url = link(record.link)
  const optionValues = record.options === undefined ? [] : record.options
  if (!Array.isArray(optionValues) || optionValues.length > MAX_ASK_OPTIONS) return null
  const options = optionValues.map((option) => text(option, LIMITS.option))
  const at = askedAt ?? record.askedAt
  const recommend = record.recommend
  // Picking several needs at least two options to pick from.
  const multiple = record.multiple
  if (multiple !== undefined && (typeof multiple !== 'boolean' || (multiple && options.length < 2))) return null
  if (!key || !question || context === null || why === null || url === null || options.includes(null)
    || new Set(options).size !== options.length
    || (recommend !== undefined && (!Number.isSafeInteger(recommend) || (recommend as number) < 0 || (recommend as number) >= options.length))
    || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return null
  return {
    key, question,
    ...(context ? { context } : {}),
    ...(why ? { why } : {}),
    options: options as string[],
    ...(recommend !== undefined ? { recommend: recommend as number } : {}),
    ...(multiple ? { multiple: true } : {}),
    ...(url ? { link: url } : {}),
    askedAt: at,
  }
}

type AnswerableAsk = Pick<SessionAsk, 'question'> & Partial<Pick<SessionAsk, 'options' | 'block'>>

/**
 * The message an answer sends, so it reads on its own in the agent's conversation. An ask from
 * a block answers in the block's own format (`Prompt: A, B`, `Approved: Prompt`), so the agent
 * reads the same text whether the user answered in the reply or in "Waiting on you".
 */
export function askAnswerText(ask: AnswerableAsk, answer: string): string {
  if (ask.block?.component === 'choice') return `${ask.question}: ${answer}`
  if (ask.block?.component === 'approve' && ask.options?.length === 2) {
    const verdict = answer === ask.options[0] ? 'Approved' : answer === ask.options[1] ? 'Rejected' : undefined
    if (verdict) return formatApproveAnswer({ prompt: ask.question }, verdict)
  }
  return `Re: ${ask.question} → ${answer}`
}

/** Picked options as one answer, in the ask's option order. */
export function joinAskOptions(ask: Pick<SessionAsk, 'options'>, picked: readonly string[]): string {
  return ask.options.filter((option) => picked.includes(option)).join(', ')
}

/** One message answering several asks at once, a line per ask. */
export function askAnswersText(answers: readonly { ask: AnswerableAsk; answer: string }[]): string {
  return answers.map(({ ask, answer }) => askAnswerText(ask, answer)).join('\n')
}

/** A stored dismissal; null when any field is invalid. */
export function parseDismissedAsk(value: unknown): DismissedAsk | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const question = text(record.question, LIMITS.question)
  const stamp = (at: unknown) => typeof at === 'number' && Number.isSafeInteger(at) && at >= 0
  if (!isAnswerableAskKey(record.key) || !question || !stamp(record.dismissedAt)
    || (record.reportedAt !== undefined && !stamp(record.reportedAt))) return null
  return {
    key: record.key, question, dismissedAt: record.dismissedAt as number,
    ...(record.reportedAt !== undefined ? { reportedAt: record.reportedAt as number } : {}),
  }
}

/** What the agent is told about a question the user dismissed. */
export function dismissedAskNote(ask: Pick<DismissedAsk, 'key' | 'question'>): string {
  return `The user dismissed your question "${ask.question}" (key ${ask.key}) without answering; don't ask it again unless it becomes necessary.`
}
