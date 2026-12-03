import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { ChromiumEngine } from './chromium-engine.js'
import { selectionExpression } from '../shared/tile-selection.js'

describe('Board Chromium selection probe without a browser or network', () => {
  it('uses the normal copy probe when clip is explicitly false', async () => {
    const value = { ok: true as const, source: 'textarea' as const, text: 'x'.repeat(5000) }
    const send = vi.fn(async () => ({ result: { value } }))
    const engine = { tiles: new Map([['w-11111111', { cdp: { send } }]]) } as unknown as ChromiumEngine

    await expect(ChromiumEngine.prototype.readSelection.call(engine, 'w-11111111', false)).resolves.toEqual(value)
    expect(send).toHaveBeenCalledExactlyOnceWith('Runtime.evaluate', {
      expression: selectionExpression(),
      returnByValue: true,
    })
  })

  it('evaluates a bounded DOM selection and leaves the copy probe separate', async () => {
    const send = vi.fn(async (_method: string, params: { expression: string }) => ({ result: { value: runInNewContext(params.expression, { window: { getSelection: () => ({ toString: () => '€'.repeat(6000) }) }, TextEncoder, TextDecoder }) } }))
    const engine = { tiles: new Map([['w-11111111', { cdp: { send } }]]) } as unknown as ChromiumEngine
    const result = await ChromiumEngine.prototype.readSelection.call(engine, 'w-11111111', true)
    expect(send.mock.calls[0][0]).toBe('Runtime.evaluate')
    expect(result.ok).toBe(true)
    if (result.ok) { expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(4096); expect(result.text).not.toContain('�'); expect(result.source).toBe('dom') }
    await expect(ChromiumEngine.prototype.readSelection.call(engine, 'missing', true)).resolves.toEqual({ ok: false, error: 'Tile has no live chromium target' })
  })
})
