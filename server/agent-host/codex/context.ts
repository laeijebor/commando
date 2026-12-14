import type { ChatContextUsage } from '../../../shared/agent-chat.js'
import { record, string } from './protocol.js'

/** Codex's default share of the full window that the usable window reports (`effective_context_window_percent`). */
const EFFECTIVE_WINDOW_PERCENT = 95

export interface CodexCompactConfig {
  /** `model_auto_compact_token_limit`; Codex clamps it to 90% of the full window. */
  limit?: number
  /** `model_auto_compact_token_limit_scope`: `body_after_prefix` counts from a baseline the chat can't see. */
  scope?: string
}

/** The auto-compact settings from a `config/read` answer. */
export function codexCompactConfig(value: unknown): CodexCompactConfig {
  const config = record(record(value).config)
  const limit = Number(config.model_auto_compact_token_limit)
  const scope = string(config.model_auto_compact_token_limit_scope)
  return { ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}), ...(scope ? { scope } : {}) }
}

/**
 * Where Codex compacts by itself, on the meter's scale. `modelContextWindow` is
 * the usable window (95% of the full one); Codex compacts at 90% of the full
 * window, or the configured limit when that is lower.
 */
export function codexAutoCompactThreshold(maxTokens: number, config: CodexCompactConfig = {}): number | undefined {
  if (config.scope === 'body_after_prefix') return undefined
  const full = Math.round(maxTokens * 100 / EFFECTIVE_WINDOW_PERCENT)
  const fallback = Math.floor(full * 9 / 10)
  return Math.min(maxTokens, config.limit ? Math.min(config.limit, fallback) : fallback)
}

/**
 * The context meter's figures from a `thread/tokenUsage/updated` payload. `last.totalTokens`
 * is the current context, as the Codex TUI reads it; after a compaction it is Codex's
 * estimate of the compacted context, with the input and output counts left at zero.
 */
export function codexContextUsage(value: unknown, config?: CodexCompactConfig): ChatContextUsage | undefined {
  const usage = record(value)
  const last = record(usage.last)
  const max = usage.modelContextWindow
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  const input = count(last.inputTokens) ?? 0
  const output = count(last.outputTokens) ?? 0
  const used = count(last.totalTokens) ?? (count(last.inputTokens) !== undefined && count(last.outputTokens) !== undefined ? input + output : undefined)
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0 || used === undefined) return undefined
  // Totals are cumulative billing usage, not the size of the current context.
  const categories = input + output === used
    ? [{ name: 'Input', tokens: input }, { name: 'Output', tokens: output }].filter((category) => category.tokens > 0)
    : used > 0 ? [{ name: 'Conversation', tokens: used }] : []
  const threshold = codexAutoCompactThreshold(max, config)
  return { usedTokens: used, maxTokens: max, ...(threshold ? { autoCompactThreshold: threshold } : {}), autoCompact: true, categories }
}
