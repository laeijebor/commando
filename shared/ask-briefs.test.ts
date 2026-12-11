import { describe, expect, it } from 'vitest'
import { askBriefHash, askBriefUrl, askNeedsContext, parseAskBrief } from './ask-briefs.js'

const brief = () => ({ lede: 'Approve this?', why: 'It blocks the next step.', options: [{ option: 'Yes', effect: 'Continues', undo: 'Revert' }], checks: [], gaps: [], timeline: [{ ref: 'turn 1', text: 'You requested this.' }], sources: [{ kind: 'turns', label: 'Chat' }], author: { kind: 'agent' }, questionHash: 'abc', createdAt: 1 })
describe('ask briefs', () => {
  it.each([undefined, '', 'Short', 'x'.repeat(39)])('needs context with missing or short context %s', (context) => {
    expect(askNeedsContext({ question: 'Approve?', context })).toBe(true)
  })
  it.each(['#1234', 'ADR 0001', 'ABC-123', 'as discussed', 'as above', 'earlier', 'layer 3', 'the plan', 'the PR', 'the ticket', 'the ADR', 'server/index.ts', 'README.md'])('recognizes external reference %s', (ref) => {
    expect(askNeedsContext({ question: `Approve ${ref}?`, context: 'This is a sufficiently long explanation of the task and its effects.' })).toBe(true)
  })
  it('accepts a self-contained ask and encodes a daemon page URL', () => {
    expect(askNeedsContext({ question: 'Should I continue?', context: 'Continuing saves the result to disk and takes about ten seconds.' })).toBe(false)
    expect(askBriefUrl('unguessable-token')).toBe('/ask-briefs/unguessable-token')
  })
  it('hashes the question, ordered options and all decision-relevant fields', () => {
    const ask = { question: 'Approve?', options: ['Yes', 'No'], context: 'Details' }
    expect(askBriefHash({ ...ask })).toBe(askBriefHash(ask))
    expect(askBriefHash({ ...ask, options: ['No', 'Yes'] })).not.toBe(askBriefHash(ask))
    expect(askBriefHash({ ...ask, context: 'Other' })).not.toBe(askBriefHash(ask))
    for (const change of [{ recommend: 0 }, { why: 'A reason' }, { link: 'https://example.com' }, { multiple: true }]) {
      expect(askBriefHash({ ...ask, ...change })).not.toBe(askBriefHash(ask))
    }
    expect(askBriefHash({ ...ask, multiple: false })).toBe(askBriefHash(ask))
  })
  it('validates agent and model authors and strips unknown fields', () => {
    expect(parseAskBrief({ ...brief(), extra: true })).toEqual(brief())
    expect(parseAskBrief({ ...brief(), author: { kind: 'model', provider: 'codex', model: 'gpt-6.2-sol' } })?.author.kind).toBe('model')
  })
  it.each([
    null, [], {}, { ...brief(), lede: '' }, { ...brief(), why: 'x'.repeat(2001) },
    { ...brief(), lede: 'bad\x00' }, { ...brief(), checks: ['bad\x1b'] }, { ...brief(), createdAt: -1 },
    { ...brief(), durationMs: 1.5 }, { ...brief(), timeline: Array(7).fill({ ref: 'turn 1', text: 'Hi' }) },
    { ...brief(), sources: [{ kind: 'web', label: 'X' }] }, { ...brief(), author: { kind: 'model', provider: 'other', model: 'x' } },
    { ...brief(), options: [{ option: 'Yes', effect: '' }] }, { ...brief(), gaps: Array(13).fill('Gap') },
  ])('rejects invalid brief %#', (value) => { expect(parseAskBrief(value)).toBeUndefined() })
})
