// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatItem } from '../../shared/agent-chat'
import type { ChatSessionInfo } from '../../shared/agent-chat'
import { formatReviewMessage } from '../../shared/chat-inline-review'
import { ChatComposer, type ChatInputServices } from './ChatComposer'
import { ChatTimeline } from './ChatTimeline'
import { CommandoUiActionsContext, CommandoUiReplyContext } from './CommandoUiBlock'
import { ReviewLayer, useInlineReview, type ReviewLocate } from './InlineReview'

const host = vi.hoisted(() => ({ local: true }))
vi.mock('../HostContext', () => ({ useHost: () => host }))

const BOX = { left: 0, top: 0, width: 400, height: 200, right: 400, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }
beforeEach(() => { vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(BOX as DOMRect) })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const image = { src: '.pr/arch.svg', id: `${'a'.repeat(64)}.svg`, path: '/work/.pr/arch.svg' }
const reply = (createdAt = 2, extra: { id?: string; text?: string; images?: typeof image[] } = {}): ChatItem => ({
  id: 'a1', turnId: 't1', kind: 'assistant_message', status: 'completed', createdAt, updatedAt: createdAt,
  text: 'Here is the architecture:\n\n![Architecture](.pr/arch.svg)', images: [image], ...extra,
})
const user = (id: string, text: string, createdAt: number): ChatItem => ({ id, turnId: 't2', kind: 'user_message', status: 'completed', createdAt, updatedAt: createdAt, text })
const target = { name: 'arch.svg', source: '.pr/arch.svg' }

function timeline(items: ChatItem[], onUiAnswer?: (text: string) => string | void, queuedAnswers?: string[], refusedAnswers?: string[]) {
  return <ChatTimeline items={items} cwd="/work" working={false} {...(onUiAnswer ? { onUiAnswer } : {})} {...(queuedAnswers ? { queuedAnswers } : {})} {...(refusedAnswers ? { refusedAnswers } : {})} />
}
const block = () => screen.getByRole('figure', { name: 'Architecture' })
const pinAt = (x: number, y: number, on = 'Architecture') => fireEvent.click(screen.getByRole('button', { name: `Pin a comment on ${on}` }), { clientX: x, clientY: y, detail: 1 })
const note = (text: string) => {
  const field = screen.getByRole('textbox', { name: 'Comment' })
  fireEvent.change(field, { target: { value: text } })
  return field
}

describe('inline review', () => {
  it('has no Comment action where the pane cannot send', () => {
    render(timeline([user('u1', 'Draw it', 1), reply()]))
    expect(within(block()).queryByRole('button', { name: 'Comment on this' })).toBeNull()
  })

  it('pins numbered notes and sends them as one message', () => {
    const send = vi.fn((_text: string) => 'r1')
    render(timeline([user('u1', 'Draw it', 1), reply()], send))
    fireEvent.click(within(block()).getByRole('button', { name: 'Comment on this' }))
    expect(within(block()).getByRole('status')).toHaveTextContent('Click to pin a comment')
    expect(within(block()).getByRole('button', { name: /^Send 0 comments/ })).toBeDisabled()

    pinAt(168, 36)
    fireEvent.keyDown(note('Make this box secondary'), { key: 'Enter' })
    expect(screen.queryByRole('textbox', { name: 'Comment' })).toBeNull()
    pinAt(280, 110)
    fireEvent.keyDown(note('Too much padding'), { key: 'Enter' })
    expect(within(block()).getByRole('button', { name: 'Comment 1: Make this box secondary' })).toHaveStyle({ left: '42%', top: '18%' })

    fireEvent.click(within(block()).getByRole('button', { name: /^Send 2 comments/ }))
    expect(send).toHaveBeenCalledWith(formatReviewMessage(target, [
      { x: 0.42, y: 0.18, note: 'Make this box secondary' },
      { x: 0.7, y: 0.55, note: 'Too much padding' },
    ]))
    expect(send.mock.calls[0][0]).toBe([
      'Comments on arch.svg (.pr/arch.svg):',
      '1. (at 42% across, 18% down) Make this box secondary',
      '2. (at 70% across, 55% down) Too much padding',
    ].join('\n'))
    // Sent pins stay, muted, before the transcript has the message.
    expect(screen.getAllByTestId('chat-review-sent-pin')).toHaveLength(2)
    expect(within(block()).getByRole('button', { name: 'Comment on this' })).toBeInTheDocument()
  })

  it('shows sent pins from the transcript after a reload, and hides them on request', () => {
    const sent = formatReviewMessage(target, [{ x: 0.1, y: 0.2, note: 'One' }, { x: 0.3, y: 0.4, note: 'Two' }])
    const before = formatReviewMessage(target, [{ x: 0.9, y: 0.9, note: 'Older' }])
    render(timeline([user('u0', before, 1), reply(2), user('u1', sent, 3)], () => 'r1'))
    const pins = screen.getAllByTestId('chat-review-sent-pin')
    expect(pins.map((pin) => pin.getAttribute('aria-label'))).toEqual(['Sent comment 1: One', 'Sent comment 2: Two'])
    expect(pins[1]).toHaveStyle({ left: '30%', top: '40%' })
    fireEvent.click(within(block()).getByRole('button', { name: 'Hide sent comments' }))
    expect(screen.queryAllByTestId('chat-review-sent-pin')).toHaveLength(0)
    fireEvent.click(within(block()).getByRole('button', { name: 'Show sent comments' }))
    expect(screen.getAllByTestId('chat-review-sent-pin')).toHaveLength(2)
  })

  it('counts a queued review as sent', () => {
    const queued = formatReviewMessage(target, [{ x: 0.5, y: 0.5, note: 'Queued' }])
    render(timeline([user('u1', 'Draw it', 1), reply()], () => 'r1', [queued]))
    expect(screen.getByTestId('chat-review-sent-pin')).toHaveAttribute('aria-label', 'Sent comment 1: Queued')
  })

  it('closes an open note on Esc, then cancels comment mode and its drafts', () => {
    const send = vi.fn()
    render(timeline([user('u1', 'Draw it', 1), reply()], send))
    fireEvent.click(within(block()).getByRole('button', { name: 'Comment on this' }))
    pinAt(100, 100)
    fireEvent.keyDown(note('Keep me'), { key: 'Enter' })
    pinAt(200, 100)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Comment' }), { key: 'Escape' })
    // The empty pin goes with its note; the written one stays.
    expect(within(block()).getAllByRole('button', { name: /^Comment \d/ })).toHaveLength(1)
    expect(within(block()).getByRole('button', { name: /^Send 1 comment/ })).toBeEnabled()
    const capture = screen.getByRole('button', { name: 'Pin a comment on Architecture' })
    expect(capture).toHaveFocus()
    fireEvent.keyDown(capture, { key: 'Escape' })
    expect(within(block()).queryByRole('button', { name: /^Comment \d/ })).toBeNull()
    expect(within(block()).getByRole('button', { name: 'Comment on this' })).toBeInTheDocument()
    expect(send).not.toHaveBeenCalled()
  })

  it('sends everything, the open note included, on Cmd+Enter', () => {
    const send = vi.fn((_text: string) => 'r1')
    render(timeline([user('u1', 'Draw it', 1), reply()], send))
    fireEvent.click(within(block()).getByRole('button', { name: 'Comment on this' }))
    pinAt(40, 20)
    fireEvent.keyDown(note('First'), { key: 'Enter' })
    pinAt(360, 180)
    act(() => { fireEvent.keyDown(note('Second, still open'), { key: 'Enter', metaKey: true }) })
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][0]).toContain('1. (at 10% across, 10% down) First\n2. (at 90% across, 90% down) Second, still open')
  })
})

describe('inline review alongside the rest of the chat', () => {
  const session: ChatSessionInfo = { paneId: '%5', provider: 'claude', cwd: '/work', status: 'idle', hostPid: 1, hostVersion: 3 }
  const services: ChatInputServices = {
    searchFiles: vi.fn(async () => ({ entries: [], truncated: false })),
    pullRequests: vi.fn(async () => []),
    uploadImage: vi.fn(async (picked) => ({ id: 'x.png', name: picked.name })),
  }
  function withComposer(status: ChatSessionInfo['status'], onUiAnswer: (text: string) => string | void) {
    const handlers = { onSend: vi.fn(), onInterrupt: vi.fn(), onAnswer: vi.fn(), onConfigure: vi.fn() }
    render(<>
      {timeline([user('u1', 'Draw it', 1), reply()], onUiAnswer)}
      <ChatComposer session={{ ...session, status }} hostConnected requests={[]} commands={[]} services={services} {...handlers} />
    </>)
    fireEvent.click(within(block()).getByRole('button', { name: 'Comment on this' }))
    pinAt(100, 100)
    fireEvent.keyDown(note('A pinned note'), { key: 'Enter' })
    const input = screen.getByRole('textbox', { name: 'Message Claude' })
    return { ...handlers, input }
  }

  it('leaves Esc in the chat composer to interrupt the agent', () => {
    const review = vi.fn()
    const { input, onInterrupt } = withComposer('running', review)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onInterrupt).toHaveBeenCalledOnce()
    // Comment mode and its pin are untouched.
    expect(within(block()).getByRole('button', { name: /^Send 1 comment/ })).toBeEnabled()
    expect(review).not.toHaveBeenCalled()
  })

  it('leaves Cmd+Enter in the chat composer to send the typed message', () => {
    const review = vi.fn()
    const { input, onSend } = withComposer('idle', review)
    fireEvent.change(input, { target: { value: 'Hello there' } })
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(onSend).toHaveBeenCalledOnce()
    expect(onSend.mock.calls[0][0]).toBe('Hello there')
    expect(review).not.toHaveBeenCalled()
    expect(within(block()).getByRole('button', { name: /^Send 1 comment/ })).toBeEnabled()
  })

  it('keeps one block in comment mode at a time', () => {
    const second = { src: '.pr/flow.svg', id: `${'b'.repeat(64)}.svg`, path: '/work/.pr/flow.svg' }
    const both = reply(2, { text: '![Architecture](.pr/arch.svg)\n\n![Flow](.pr/flow.svg)', images: [image, second] })
    render(timeline([user('u1', 'Draw them', 1), both], () => 'r1'))
    const flow = screen.getByRole('figure', { name: 'Flow' })
    fireEvent.click(within(block()).getByRole('button', { name: 'Comment on this' }))
    pinAt(100, 100)
    fireEvent.keyDown(note('On the architecture'), { key: 'Enter' })
    fireEvent.click(within(flow).getByRole('button', { name: 'Comment on this' }))
    expect(within(flow).getByRole('button', { name: 'Pin a comment on Flow' })).toBeInTheDocument()
    // The first block left comment mode and dropped its draft.
    expect(within(block()).queryByRole('button', { name: 'Pin a comment on Architecture' })).toBeNull()
    expect(within(block()).queryByRole('button', { name: /^Comment 1/ })).toBeNull()
    expect(within(block()).getByRole('button', { name: 'Comment on this' })).toBeInTheDocument()
  })

  it('gives a review to the latest copy of the block before it', () => {
    const round = (note: string) => formatReviewMessage(target, [{ x: 0.5, y: 0.5, note }])
    const again = reply(4, { id: 'a2', text: 'Updated:\n\n![Architecture](.pr/arch.svg)' })
    render(timeline([user('u1', 'Draw it', 1), reply(2), user('u2', round('First round'), 3), again, user('u3', round('Second round'), 5)], () => 'r1'))
    const [older, newer] = screen.getAllByRole('figure', { name: 'Architecture' })
    expect(within(older).getAllByTestId('chat-review-sent-pin').map((pin) => pin.getAttribute('aria-label'))).toEqual(['Sent comment 1: First round'])
    expect(within(newer).getAllByTestId('chat-review-sent-pin').map((pin) => pin.getAttribute('aria-label'))).toEqual(['Sent comment 1: Second round'])
  })
})

describe('text a page reports under a pin', () => {
  function Harness({ locate = async () => 'Connect' }: { locate?: ReviewLocate }) {
    const review = useInlineReview({ name: 'A.html', source: 'm/A.html' }, locate)
    return (
      <span style={{ position: 'relative' }}>
        {review.actions.map((action) => <button key={action.key} type="button" onClick={action.onSelect}>{action.label}</button>)}
        <ReviewLayer review={review} label="A" />
      </span>
    )
  }
  const actions = (onAnswer: (text: string) => string | void) => ({ onAnswer, positions: { replyOrder: new Map([['a', 0]]), userMessages: [] }, queued: [], refused: [] })

  it('shows as a removable chip and goes out marked as the page’s label', async () => {
    const send = vi.fn((_text: string) => 'r1')
    render(<CommandoUiActionsContext value={actions(send)}><CommandoUiReplyContext value={{ itemId: 'a', answerable: true }}><Harness /></CommandoUiReplyContext></CommandoUiActionsContext>)
    fireEvent.click(screen.getByRole('button', { name: 'Comment on this' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin a comment on A' }), { clientX: 40, clientY: 20, detail: 1 })
    expect(await screen.findByText('Connect')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Comment 1' })).toHaveTextContent('Near the element labelled “Connect”')
    fireEvent.keyDown(note('Secondary'), { key: 'Enter', metaKey: true })
    expect(send).toHaveBeenLastCalledWith('Comments on A.html (m/A.html):\n1. (at 10% across, 10% down, near the element labelled "Connect") Secondary')

    fireEvent.click(screen.getByRole('button', { name: 'Comment on this' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin a comment on A' }), { clientX: 40, clientY: 20, detail: 1 })
    await screen.findByText('Connect')
    fireEvent.click(screen.getByRole('button', { name: "Don't mention the element" }))
    expect(screen.queryByText('Connect')).toBeNull()
    fireEvent.keyDown(note('Plain'), { key: 'Enter', metaKey: true })
    expect(send).toHaveBeenLastCalledWith('Comments on A.html (m/A.html):\n1. (at 10% across, 10% down) Plain')
  })

  it('drops an answer that comes after the note was saved, so nothing is sent unseen', async () => {
    const send = vi.fn((_text: string) => 'r1')
    const answers: ((text: string) => void)[] = []
    const locate: ReviewLocate = () => new Promise((resolve) => { answers.push(resolve) })
    render(<CommandoUiActionsContext value={actions(send)}><CommandoUiReplyContext value={{ itemId: 'a', answerable: true }}><Harness locate={locate} /></CommandoUiReplyContext></CommandoUiActionsContext>)
    fireEvent.click(screen.getByRole('button', { name: 'Comment on this' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin a comment on A' }), { clientX: 40, clientY: 20, detail: 1 })
    fireEvent.keyDown(note('Saved early'), { key: 'Enter' })
    // The second pin's answer arrives while its composer is open, so it shows.
    fireEvent.click(screen.getByRole('button', { name: 'Pin a comment on A' }), { clientX: 200, clientY: 100, detail: 1 })
    await act(async () => { answers[1]('Shown label') })
    expect(screen.getByRole('dialog', { name: 'Comment 2' })).toHaveTextContent('Near the element labelled “Shown label”')
    // The first pin's answer comes late, even while it is open again for editing: it is dropped.
    fireEvent.keyDown(note('Seen'), { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Comment 1: Saved early' }))
    await act(async () => { answers[0]('Late label') })
    expect(screen.getByRole('dialog', { name: 'Comment 1' })).not.toHaveTextContent('Late label')
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Comment' }), { key: 'Enter', metaKey: true })
    expect(send).toHaveBeenLastCalledWith([
      'Comments on A.html (m/A.html):',
      '1. (at 10% across, 10% down) Saved early',
      '2. (at 50% across, 50% down, near the element labelled "Shown label") Seen',
    ].join('\n'))
  })
})

describe('pins just sent', () => {
  function Board({ frame }: { frame: string }) {
    const review = useInlineReview({ name: `Board › ${frame}`, source: `.canvas/b/${frame}.html` })
    return (
      <span style={{ position: 'relative' }}>
        {review.actions.map((action) => <button key={action.key} type="button" onClick={action.onSelect}>{action.label}</button>)}
        <ReviewLayer review={review} label={frame} />
      </span>
    )
  }
  const view = (send: (text: string) => string | void, frame: string, messages: string[] = []) => (
    <CommandoUiActionsContext value={{ onAnswer: send, positions: { replyOrder: new Map([['a', 0]]), userMessages: messages.map((text, index) => ({ text, order: index + 1 })) }, queued: [], refused: [] }}>
      <CommandoUiReplyContext value={{ itemId: 'a', answerable: true }}><Board frame={frame} /></CommandoUiReplyContext>
    </CommandoUiActionsContext>
  )

  it('show only on the target they were sent for, and give way to the transcript', () => {
    const send = vi.fn((_text: string) => 'r1')
    const { rerender } = render(view(send, 'A'))
    fireEvent.click(screen.getByRole('button', { name: 'Comment on this' }))
    pinAt(40, 20, 'A')
    fireEvent.keyDown(note('On frame A'), { key: 'Enter', metaKey: true })
    expect(screen.getAllByTestId('chat-review-sent-pin')).toHaveLength(1)

    // Another frame of the same board shows none of them; back on A they are there.
    rerender(view(send, 'B'))
    expect(screen.queryAllByTestId('chat-review-sent-pin')).toHaveLength(0)
    rerender(view(send, 'A'))
    expect(screen.getAllByTestId('chat-review-sent-pin')).toHaveLength(1)

    // Settled from the transcript, the optimistic copy is dropped: the message alone decides.
    const message = send.mock.calls[0][0]
    rerender(view(send, 'A', [message]))
    expect(screen.getAllByTestId('chat-review-sent-pin')).toHaveLength(1)
    rerender(view(send, 'A'))
    expect(screen.queryAllByTestId('chat-review-sent-pin')).toHaveLength(0)
  })
})

describe('a refused send', () => {
  const items = () => [user('u1', 'Draw it', 1), reply()]
  const pinTwo = () => {
    fireEvent.click(within(block()).getByRole('button', { name: 'Comment on this' }))
    pinAt(168, 36)
    fireEvent.keyDown(note('Make this box secondary'), { key: 'Enter' })
    pinAt(280, 110)
    fireEvent.keyDown(note('Too much padding'), { key: 'Enter' })
  }

  it('gives the comments back in comment mode, and Retry sends the same message', () => {
    let request = 0
    const send = vi.fn((_text: string) => `r${++request}`)
    const { rerender } = render(timeline(items(), send))
    pinTwo()
    fireEvent.click(within(block()).getByRole('button', { name: /^Send 2 comments/ }))
    expect(within(block()).queryByRole('button', { name: /^Comment \d/ })).toBeNull()

    rerender(timeline(items(), send, [], ['r1']))
    expect(within(block()).getByRole('status')).toHaveTextContent('Send failed')
    expect(within(block()).getByRole('button', { name: 'Pin a comment on Architecture' })).toBeInTheDocument()
    expect(within(block()).getAllByRole('button', { name: /^Comment \d/ }).map((pin) => pin.getAttribute('aria-label')))
      .toEqual(['Comment 1: Make this box secondary', 'Comment 2: Too much padding'])
    expect(screen.queryAllByTestId('chat-review-sent-pin')).toHaveLength(0)

    fireEvent.click(within(block()).getByRole('button', { name: /^Retry sending 2 comments/ }))
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0]).toBe(send.mock.calls[0][0])
    expect(screen.getAllByTestId('chat-review-sent-pin')).toHaveLength(2)
    expect(within(block()).queryByRole('status')).toBeNull()
  })

  it('waits quietly with a Retry when another block is in comment mode', () => {
    const second = { src: '.pr/flow.svg', id: `${'b'.repeat(64)}.svg`, path: '/work/.pr/flow.svg' }
    const both = () => [user('u1', 'Draw them', 1), reply(2, { text: '![Architecture](.pr/arch.svg)\n\n![Flow](.pr/flow.svg)', images: [image, second] })]
    let request = 0
    const send = vi.fn((_text: string) => `r${++request}`)
    const { rerender } = render(timeline(both(), send))
    pinTwo()
    fireEvent.click(within(block()).getByRole('button', { name: /^Send 2 comments/ }))
    const flow = screen.getByRole('figure', { name: 'Flow' })
    fireEvent.click(within(flow).getByRole('button', { name: 'Comment on this' }))

    rerender(timeline(both(), send, [], ['r1']))
    // The other block keeps comment mode; this one shows its pins back, with Retry and Discard.
    expect(within(flow).getByRole('button', { name: 'Pin a comment on Flow' })).toBeInTheDocument()
    expect(within(block()).queryByRole('button', { name: 'Pin a comment on Architecture' })).toBeNull()
    expect(within(block()).getByRole('status')).toHaveTextContent('Send failed')
    expect(within(block()).getAllByRole('button', { name: /^Comment \d/ })).toHaveLength(2)
    expect(within(block()).getByRole('button', { name: 'Discard unsent comments' })).toBeInTheDocument()

    fireEvent.click(within(block()).getByRole('button', { name: /^Retry sending 2 comments/ }))
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0]).toBe(send.mock.calls[0][0])
    expect(within(block()).queryByRole('button', { name: /^Comment \d/ })).toBeNull()
    expect(within(flow).getByRole('button', { name: 'Pin a comment on Flow' })).toBeInTheDocument()
  })
})
