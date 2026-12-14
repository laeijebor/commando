import type { SessionAsk } from './protocol.js'
import type { NamingModel } from './session-naming.js'

export type AskBriefSource = { kind: 'turns' | 'pr' | 'file' | 'ci'; label: string; ref?: string }
export type AskBriefOption = { option: string; effect: string; undo?: string }
export type AskBrief = {
  lede: string
  why: string
  change?: string
  options: AskBriefOption[]
  checks: string[]
  recommendation?: string
  gaps: string[]
  timeline: { ref: string; text: string }[]
  sources: AskBriefSource[]
  author: { kind: 'model'; provider: 'codex' | 'claude'; model: string } | { kind: 'agent' }
  questionHash: string
  createdAt: number
  durationMs?: number
}
export type AskBriefState = (
  | { state: 'ready'; brief: AskBrief }
  | { state: 'writing'; startedAt: number; steps: string[]; previous?: AskBrief }
  | { state: 'failed'; at: number; reason: string; previous?: AskBrief }
) & {
  /** Opaque page capability, present when a ready or previous brief is available. */
  pageId?: string
}

export type AskBriefSettings = {
  mode: 'off' | 'click' | 'needs-context' | 'all'
  model: NamingModel
  sources: { transcript: boolean; prs: boolean; files: boolean }
  maxAutoPerDay: number
}
export const DEFAULT_ASK_BRIEFS: AskBriefSettings = {
  mode: 'needs-context', model: { provider: 'codex', model: 'gpt-6.2-sol' },
  sources: { transcript: true, prs: true, files: true }, maxAutoPerDay: 40,
}
export const ASK_BRIEF_ROUTES = {
  settings: '/api/ask-briefs', retry: '/api/ask-briefs/retry', write: '/api/ask-briefs/write',
} as const
export type AskBriefResponse = {
  settings: AskBriefSettings
  status: { state: 'available' } | { state: 'unavailable'; since: number; reason: string; canRetry: boolean } | { state: 'resting'; until: number; reason: string }
  lastBriefAt?: number
  briefsToday: number
}

/** Relative daemon URL; callers may resolve it against their daemon origin. */
export function askBriefUrl(pageId: string): string {
  return `/ask-briefs/${encodeURIComponent(pageId)}`
}

type HashAsk = Pick<SessionAsk, 'question' | 'options' | 'context' | 'recommend' | 'why' | 'link' | 'multiple'>
export function askBriefHash(ask: HashAsk): string {
  const input = JSON.stringify([ask.question, ask.options, ask.context ?? '', ask.recommend ?? null, ask.why ?? '', ask.link ?? '', ask.multiple ?? false])
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) hash = Math.imul(hash ^ input.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(36)
}

export function askNeedsContext(ask: Pick<SessionAsk, 'question' | 'context'>): boolean {
  if (!ask.context || ask.context.trim().length < 40) return true
  return /#\d+|\bADR\b|\b[A-Z][A-Z0-9]+-\d+\b|\bas (?:discussed|above)\b|\bearlier\b|\blayer\s+\d+\b|\bthe\s+(?:plan|PR|ticket|ADR)\b|(?:\b|\.{1,2}\/)[\w.@-]+\/[\w./@-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|json|md|py|go|rs|ya?ml)\b/i.test(`${ask.question}\n${ask.context}`)
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/
function text(value: unknown, cap: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= cap && !CONTROL.test(value)
}
function stamp(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
function texts(value: unknown, cap: number, length: number): value is string[] {
  return Array.isArray(value) && value.length <= length && value.every((entry) => text(entry, cap))
}

/** Validate all fields, reject oversized or unsafe text, and return only known fields. */
export function parseAskBrief(value: unknown): AskBrief | undefined {
  if (!record(value) || !text(value.lede, 600) || !text(value.why, 2000)
    || !text(value.questionHash, 128) || !stamp(value.createdAt) || value.createdAt > 8_640_000_000_000_000
    || (value.durationMs !== undefined && !stamp(value.durationMs))
    || (value.change !== undefined && !text(value.change, 8000))
    || (value.recommendation !== undefined && !text(value.recommendation, 1200))
    || !texts(value.checks, 600, 12) || !texts(value.gaps, 600, 12)
    || !Array.isArray(value.options) || value.options.length > 6
    || !Array.isArray(value.timeline) || value.timeline.length > 6
    || !Array.isArray(value.sources) || value.sources.length > 16 || !record(value.author)) return undefined
  const author = value.author
  if (author.kind !== 'agent' && !(author.kind === 'model' && (author.provider === 'codex' || author.provider === 'claude') && text(author.model, 200))) return undefined
  const options: AskBriefOption[] = []
  for (const entry of value.options) {
    if (!record(entry) || !text(entry.option, 80) || !text(entry.effect, 1200) || (entry.undo !== undefined && !text(entry.undo, 600))) return undefined
    options.push({ option: entry.option, effect: entry.effect, ...(entry.undo !== undefined ? { undo: entry.undo as string } : {}) })
  }
  const timeline: AskBrief['timeline'] = []
  for (const entry of value.timeline) {
    if (!record(entry) || !text(entry.ref, 200) || !text(entry.text, 1000)) return undefined
    timeline.push({ ref: entry.ref, text: entry.text })
  }
  const sources: AskBriefSource[] = []
  for (const entry of value.sources) {
    if (!record(entry) || !['turns', 'pr', 'file', 'ci'].includes(entry.kind as string) || !text(entry.label, 240) || (entry.ref !== undefined && !text(entry.ref, 2048))) return undefined
    sources.push({ kind: entry.kind as AskBriefSource['kind'], label: entry.label, ...(entry.ref !== undefined ? { ref: entry.ref as string } : {}) })
  }
  return {
    lede: value.lede, why: value.why, options, checks: [...value.checks], gaps: [...value.gaps], timeline, sources,
    author: author.kind === 'agent' ? { kind: 'agent' } : { kind: 'model', provider: author.provider as 'codex' | 'claude', model: author.model as string },
    questionHash: value.questionHash, createdAt: value.createdAt,
    ...(value.change !== undefined ? { change: value.change as string } : {}),
    ...(value.recommendation !== undefined ? { recommendation: value.recommendation as string } : {}),
    ...(value.durationMs !== undefined ? { durationMs: value.durationMs as number } : {}),
  }
}
