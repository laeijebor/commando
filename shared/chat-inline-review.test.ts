import { describe, expect, it } from 'vitest'
import {
  canvasFrameTarget, formatReviewMessage, mermaidTarget, nearText, ownedReviewTexts, parseReviewMessage, pinPoint, prDiagramTarget,
  replyReviewHeaders, reviewHeader, reviewOwners, settledReviews,
} from './chat-inline-review.js'
import { sha256Hex } from './pr-diagram.js'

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

describe('review targets', () => {
  const flowchart = 'flowchart LR\n  A --> B'
  const tag = (source: string) => sha256Hex(source.trim()).slice(0, 4)

  it('tags generated diagrams with their source, so two untitled ones differ', () => {
    expect(reviewHeader(mermaidTarget(flowchart))).toBe(`Comments on Flowchart (mermaid flowchart · ${tag(flowchart)}):`)
    expect(reviewHeader(mermaidTarget('flowchart LR\n  A --> C'))).not.toBe(reviewHeader(mermaidTarget(flowchart)))
    expect(mermaidTarget('---\ntitle: Login flow\n---\nsequenceDiagram\n  A->>B: hi').name).toBe('Login flow')
    const pr = JSON.stringify({ type: 'pipeline', title: 'Archive pipeline' })
    expect(reviewHeader(prDiagramTarget(pr))).toBe(`Comments on Archive pipeline (pr-diagram pipeline · ${tag(pr)}):`)
    expect(prDiagramTarget('{}').name).toBe('Diagram')
  })

  it('names a canvas frame by board, frame and its file in the folder', () => {
    expect(canvasFrameTarget({ src: '.canvas/settings/', url: '/redline/artifacts/x/', title: 'Settings' }, { id: 't', title: 'Teal', url: '/redline/artifacts/x/My%20Teal.html' }))
      .toEqual({ name: 'Settings › Teal', source: '.canvas/settings/My Teal.html' })
  })

  it('finds every commentable block of a reply', () => {
    const headers = replyReviewHeaders({
      text: ['Intro', '```mermaid', flowchart, '```', '', '~~~pr-diagram', '{"title":"P"}', '~~~', '```ts', 'const x = 1', '```'].join('\n'),
      images: [{ src: '.pr/a.svg', id: 'x.svg' }, { src: 'gone.svg', error: 'missing' }],
      embeds: [
        { src: 'm/A.html', kind: 'html', path: '/w/m/A.html', url: '/redline/artifacts/x/A.html' },
        { src: 'm/B.html', kind: 'html', error: 'missing' },
        { src: '.canvas/s', kind: 'canvas', url: '/redline/artifacts/y/', title: 'S', frames: [{ id: 'a', title: 'One', url: '/redline/artifacts/y/one.html' }] },
      ],
    })
    expect(headers).toEqual([
      'Comments on A.html (m/A.html):',
      'Comments on S › One (.canvas/s/one.html):',
      'Comments on a.svg (.pr/a.svg):',
      reviewHeader(mermaidTarget(flowchart)),
      reviewHeader(prDiagramTarget('{"title":"P"}')),
    ])
  })
})

describe('which copy of a block owns a review', () => {
  const owners = reviewOwners([{ order: 5, headers: [header] }, { order: 1, headers: [header, header] }, { order: 3, headers: ['Comments on other:'] }])
  const messages = [{ text: 'round one', order: 2 }, { text: 'round two', order: 6 }]

  it('lists each header’s replies in timeline order', () => {
    expect(owners.get(header)).toEqual([1, 5])
  })

  it('gives each message to the latest copy before it, and queued ones to the newest copy', () => {
    expect(ownedReviewTexts(header, 1, messages, ['queued'], owners)).toEqual(['round one'])
    expect(ownedReviewTexts(header, 5, messages, ['queued'], owners)).toEqual(['round two', 'queued'])
    // A block the map doesn't know (written in a way the scan missed) keeps every later message.
    expect(ownedReviewTexts('Comments on unknown:', 1, messages, [], owners)).toEqual(['round one', 'round two'])
    expect(ownedReviewTexts(header, undefined, messages, ['queued'], owners)).toEqual(['queued'])
  })
})
