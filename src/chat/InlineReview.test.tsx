// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatItem } from '../../shared/agent-chat'
import { formatReviewMessage } from '../../shared/chat-inline-review'
import { ChatTimeline } from './ChatTimeline'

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

function timeline(items: ChatItem[], onUiAnswer?: (text: string) => string | void, queuedAnswers?: string[]) {
  return <ChatTimeline items={items} cwd="/work" working={false} {...(onUiAnswer ? { onUiAnswer } : {})} {...(queuedAnswers ? { queuedAnswers } : {})} />
}
const block = () => screen.getByRole('figure', { name: 'Architecture' })
const pinAt = (x: number, y: number) => fireEvent.click(screen.getByRole('button', { name: 'Pin a comment on Architecture' }), { clientX: x, clientY: y, detail: 1 })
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

  it('gives a review to the latest copy of the block before it', () => {
    const round = (note: string) => formatReviewMessage(target, [{ x: 0.5, y: 0.5, note }])
    const again = reply(4, { id: 'a2', text: 'Updated:\n\n![Architecture](.pr/arch.svg)' })
    render(timeline([user('u1', 'Draw it', 1), reply(2), user('u2', round('First round'), 3), again, user('u3', round('Second round'), 5)], () => 'r1'))
    const [older, newer] = screen.getAllByRole('figure', { name: 'Architecture' })
    expect(within(older).getAllByTestId('chat-review-sent-pin').map((pin) => pin.getAttribute('aria-label'))).toEqual(['Sent comment 1: First round'])
    expect(within(newer).getAllByTestId('chat-review-sent-pin').map((pin) => pin.getAttribute('aria-label'))).toEqual(['Sent comment 1: Second round'])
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
    fireEvent.keyDown(window, { key: 'Escape' })
    // The empty pin goes with its note; the written one stays.
    expect(within(block()).getAllByRole('button', { name: /^Comment \d/ })).toHaveLength(1)
    expect(within(block()).getByRole('button', { name: /^Send 1 comment/ })).toBeEnabled()
    fireEvent.keyDown(window, { key: 'Escape' })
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
    note('Second, still open')
    act(() => { fireEvent.keyDown(window, { key: 'Enter', metaKey: true }) })
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][0]).toContain('1. (at 10% across, 10% down) First\n2. (at 90% across, 90% down) Second, still open')
  })
})
