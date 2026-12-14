import { describe, expect, it } from 'vitest'
import { codexAutoCompactThreshold, codexCompactConfig, codexContextUsage } from './context.js'

describe('Codex context meter', () => {
  it('reads the current context from last.totalTokens, which a compaction resets alone', () => {
    const usage = (last: Record<string, number>) => codexContextUsage({ modelContextWindow: 258_400, total: { totalTokens: 999_999 }, last })
    expect(usage({ totalTokens: 17_282, inputTokens: 17_277, outputTokens: 5 })).toEqual({
      usedTokens: 17_282, maxTokens: 258_400, autoCompactThreshold: 244_800, autoCompact: true,
      categories: [{ name: 'Input', tokens: 17_277 }, { name: 'Output', tokens: 5 }],
    })
    // After a compaction Codex reports its estimate with the counts at zero.
    expect(usage({ totalTokens: 20_294, inputTokens: 0, outputTokens: 0 })).toMatchObject({ usedTokens: 20_294, categories: [{ name: 'Conversation', tokens: 20_294 }] })
    // Older servers without totalTokens.
    expect(usage({ inputTokens: 200, outputTokens: 50 })).toMatchObject({ usedTokens: 250 })
    expect(codexContextUsage({ modelContextWindow: null, last: { totalTokens: 1 } })).toBeUndefined()
    expect(codexContextUsage({ modelContextWindow: 1000, last: {} })).toBeUndefined()
  })
  it('places auto-compact at 90% of the full window, or the lower configured limit', () => {
    // 258,400 is the usable 95% of GPT's 272,000-token window.
    expect(codexAutoCompactThreshold(258_400)).toBe(244_800)
    expect(codexAutoCompactThreshold(258_400, { limit: 100_000 })).toBe(100_000)
    expect(codexAutoCompactThreshold(258_400, { limit: 900_000 })).toBe(244_800)
    expect(codexAutoCompactThreshold(258_400, { limit: 100_000, scope: 'body_after_prefix' })).toBeUndefined()
    expect(codexCompactConfig({ config: { model_auto_compact_token_limit: 120_000, model_auto_compact_token_limit_scope: 'total' } })).toEqual({ limit: 120_000, scope: 'total' })
    expect(codexCompactConfig({ config: { model_auto_compact_token_limit: null, model_auto_compact_token_limit_scope: null } })).toEqual({})
  })
})
