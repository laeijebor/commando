import { describe, expect, it } from 'vitest'
import { formatReviewMessage, nearText, parseReviewMessage, pinPoint, reviewHeader, settledReviews } from './chat-inline-review.js'

const target = { name: 'Accounts.html', source: '.redline/settings/Accounts.html' }
const header = reviewHeader(target)

describe('inline review pins', () => {
  it('places a pin as fractions of the content box, clamped to it', () => {
    const box = { left: 100, top: 50, width: 400, height: 200 }
    expect(pinPoint(box, 268, 86)).toEqual({ x: 0.42, y: 0.18 })
    expect(pinPoint(box, 40, 400)).toEqual({ x: 0, y: 1 })
    expect(pinPoint({ left: 0, top: 0, width: 0, height: 0 }, 5, 5)).toEqual({ x: 0.5, y: 0.5 })
  })

  it('keeps a pin in place when the box is resized', () => {
    const pin = pinPoint({ left: 0, top: 0, width: 400, height: 200 }, 100, 150)
    const wider = { width: 800, height: 400 }
    expect([pin.x * wider.width, pin.y * wider.height]).toEqual([200, 300])
  })

  it('keeps only short element text, on one line and without double quotes', () => {
    expect(nearText('  Connect\n account ')).toBe('Connect account')
    expect(nearText('Say "hi"')).toBe("Say 'hi'")
    expect(nearText('x'.repeat(61))).toBeUndefined()
    expect(nearText('   ')).toBeUndefined()
    expect(nearText(42)).toBeUndefined()
  })
})

describe('inline review message', () => {
  it('reads as plain text, one numbered line per pin', () => {
    expect(formatReviewMessage(target, [
      { x: 0.421, y: 0.18, near: 'Connect', note: 'Make this button secondary' },
      { x: 0.7, y: 0.554, note: '  Too much padding here  ' },
    ])).toBe([
      'Comments on Accounts.html (.redline/settings/Accounts.html):',
      '1. (at 42% across, 18% down, near the element labelled "Connect") Make this button secondary',
      '2. (at 70% across, 55% down) Too much padding here',
    ].join('\n'))
  })

  it('names a generated diagram without a source, and keeps the header on one line', () => {
    expect(reviewHeader({ name: 'Flowchart' })).toBe('Comments on Flowchart:')
    expect(reviewHeader({ name: 'Archive\npipeline', source: 'pr-diagram  pipeline' })).toBe('Comments on Archive pipeline (pr-diagram pipeline):')
  })

  it('indents a note’s further lines and drops blank ones, so the message has no blank line', () => {
    const text = formatReviewMessage(target, [{ x: 0, y: 1, note: 'First\n\n  second line\n' }])
    expect(text).toBe(`${header}\n1. (at 0% across, 100% down) First\n   second line`)
    expect(text).not.toContain('\n\n')
  })
})

describe('parsing a sent review back', () => {
  const pins = [
    { x: 0.42, y: 0.18, near: 'Connect', note: 'Make this button secondary' },
    { x: 0.7, y: 0.55, note: 'Too much padding\nand the border is heavy' },
  ]

  it('round-trips the pins, at the precision the message carries', () => {
    expect(parseReviewMessage(header, formatReviewMessage(target, pins))).toEqual(pins)
    expect(parseReviewMessage(header, formatReviewMessage(target, [{ x: 0.4219, y: 0.1849, note: 'x' }]))).toEqual([{ x: 0.42, y: 0.18, note: 'x' }])
  })

  it('reads the page’s label only in its marked form', () => {
    expect(parseReviewMessage(header, `${header}\n1. (at 1% across, 2% down, near the element labelled "Save") Bigger`)).toEqual([{ x: 0.01, y: 0.02, near: 'Save', note: 'Bigger' }])
    expect(parseReviewMessage(header, `${header}\n1. (at 1% across, 2% down, near "Save") Bigger`)).toBeUndefined()
  })

  it('accepts the short position form', () => {
    expect(parseReviewMessage(header, `${header}\n1. (at 70%, 55%) Too much padding here`)).toEqual([{ x: 0.7, y: 0.55, note: 'Too much padding here' }])
  })

  it('rejects another block’s comments and anything that isn’t a review', () => {
    expect(parseReviewMessage(reviewHeader({ name: 'Teal.html' }), formatReviewMessage(target, pins))).toBeUndefined()
    expect(parseReviewMessage(header, header)).toBeUndefined()
    expect(parseReviewMessage(header, `${header}\nMake it blue`)).toBeUndefined()
    expect(parseReviewMessage(header, `${header}\n2. (at 1% across, 2% down) Out of order`)).toBeUndefined()
    expect(parseReviewMessage(header, `${header}\n1. (at 140% across, 2% down) Off the block`)).toBeUndefined()
  })
})

describe('settled reviews', () => {
  const first = formatReviewMessage(target, [{ x: 0.1, y: 0.2, note: 'One' }])
  const second = formatReviewMessage(target, [{ x: 0.3, y: 0.4, note: 'Two' }, { x: 0.5, y: 0.6, note: 'Three' }])

  it('collects every message for this block, in order, each with its own numbering', () => {
    const found = settledReviews(header, ['Looks good', first, formatReviewMessage({ name: 'Teal.html' }, [{ x: 0, y: 0, note: 'Other' }]), second])
    expect(found.map((entry) => entry.pins.map((pin) => pin.note))).toEqual([['One'], ['Two', 'Three']])
    expect(found[1].text).toBe(second)
  })

  it('finds a review a host joined with other queued messages', () => {
    expect(settledReviews(header, [`Also rename the tab\n\n${first}`]).map((entry) => entry.text)).toEqual([first])
  })
})
