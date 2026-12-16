import { expect, it } from 'vitest'
import { insertReply, replyParts, replyPrompt, replyText } from './replyText'

it('inserts at the caret and keeps both sides of the draft', () => {
  const next = insertReply('Check this', 6, 'the claim')
  expect(replyPrompt(next.text)).toBe('Check ⟦Reply: the claim⟧ this')
  expect(next.text.slice(next.cursor)).toBe('this')
})

it('keeps long, multiline and nested references intact as separate pills', () => {
  const first = replyText('x'.repeat(5000) + '\n' + replyText('inner'))
  const second = replyText('second')
  expect(replyParts(first + second)).toEqual(['', first, '', second, ''])
})
