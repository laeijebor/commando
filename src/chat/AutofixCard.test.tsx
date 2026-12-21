// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { Profiler } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatItem } from '../../shared/agent-chat'
import { readableComment, tileEventMarker, withTileEvents, type ChatAutofixEvent } from '../../shared/chat-tile-events'
import { AutofixCard, CommandoPromptCard } from './AutofixCard'
import { ChatTimeline, userMessageJumps } from './ChatTimeline'

afterEach(cleanup)

const event: ChatAutofixEvent = {
  id: 'te-af', kind: 'autofix', paneId: '%1', at: 0, repo: 'Save-All/Save-All', number: 28072,
  url: 'https://github.com/Save-All/Save-All/pull/28072', round: 2, maxRounds: 5, headSha: 'edd962830f5e',
  failingChecks: ['web / typecheck'],
  comments: [
    { author: 'chatgpt-codex-connector[bot]', body: '<!-- codex-review-state:v1 {"x":1} -->\n\n## Codex Review Summary\n\nOne finding.', url: 'https://github.com/c/1' },
    { author: 'reviewer', body: 'Handle the empty input', url: 'https://github.com/c/2' },
  ],
}

describe('AutofixCard', () => {
  it('summarises the round and expands to checks and readable comments', () => {
    const onOpenPr = vi.fn()
    render(<AutofixCard event={event} onOpenPr={onOpenPr} />)
    const toggle = screen.getByRole('button', { name: /Auto-fix · Save-All#28072/ })
    expect(toggle).toHaveTextContent('1 failing check, 2 comments')
    expect(toggle).toHaveTextContent('Round 2/5')
    fireEvent.click(toggle)
    expect(screen.getByText('web / typecheck')).toBeInTheDocument()
    expect(screen.getByText(/Codex Review Summary/)).toBeInTheDocument()
    expect(screen.queryByText(/codex-review-state/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open PR' }))
    expect(onOpenPr).toHaveBeenCalledWith('Save-All/Save-All', 28072, 'Checks')
  })

  it('shows merge conflicts the round told the agent about', () => {
    render(<AutofixCard event={{ ...event, comments: [], conflictsWith: 'feat/layer-1' }} />)
    const toggle = screen.getByRole('button', { name: /Auto-fix/ })
    expect(toggle).toHaveTextContent('1 failing check, merge conflicts')
    fireEvent.click(toggle)
    expect(screen.getByText('feat/layer-1')).toBeInTheDocument()
  })

  it('drops HTML comment markers from bot comments', () => {
    expect(readableComment('<!-- a -->\n<!-- b\nc -->\n\n\n\n## Hello\nworld #1')).toBe('Hello\nworld #1')
    // A lone delimiter in real feedback is text, not hidden state.
    expect(readableComment('Escape the `<!--` in header.html')).toBe('Escape the `<!--` in header.html')
  })
})

describe('ChatTimeline with an auto-fix prompt', () => {
  it('shows the tagged prompt as its card', () => {
    const pushed: ChatItem = { id: 'u1', kind: 'user_message', text: `Auto-fix CI & address comments for Save-All/Save-All#28072: …\n${tileEventMarker(['te-af'])}`, turnId: 't1', status: 'completed', createdAt: 1, updatedAt: 1 }
    render(<ChatTimeline items={withTileEvents([pushed], [event])} cwd="/tmp" working={false} />)
    expect(screen.getByTestId('autofix-card')).toHaveTextContent('Auto-fix · Save-All#28072')
    expect(screen.queryByText(/Auto-fix CI & address comments/)).not.toBeInTheDocument()
  })
})

describe('a pushed prompt whose card is gone', () => {
  const text = `Auto-fix CI & address comments for Save-All/Save-All#33130: https://github.com/Save-All/Save-All/pull/33130\n- cursor[bot]: Warm failure latch\nThis is fix round 2/5.\n${tileEventMarker(['te-gone'])}`

  it('reads as Commando’s and opens to the prompt without its marker', () => {
    render(<CommandoPromptCard text={text} />)
    const toggle = screen.getByRole('button', { name: /Auto-fix · Save-All#33130/ })
    expect(toggle).toHaveTextContent('Round 2/5')
    expect(screen.queryByText(/Warm failure latch/)).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(screen.getByText(/Warm failure latch/)).toBeInTheDocument()
    expect(screen.queryByText(/commando-tile-event/)).not.toBeInTheDocument()
  })

  it('is not shown as the user’s own message in the timeline', () => {
    const items: ChatItem[] = [
      { id: 'u0', kind: 'user_message', text: 'Typed by me', turnId: 't0', status: 'completed', createdAt: 0, updatedAt: 0 },
      { id: 'u1', kind: 'user_message', text, turnId: 't1', status: 'completed', createdAt: 1, updatedAt: 1 },
    ]
    const { container } = render(<ChatTimeline items={items} cwd="/tmp" working={false} />)
    expect(screen.getByTestId('commando-prompt-card')).toBeInTheDocument()
    expect([...container.querySelectorAll('[data-user-message]')].map((node) => node.getAttribute('data-chat-item-id'))).toEqual(['u0'])
  })
})

describe('userMessageJumps', () => {
  const tops = [100, 600, 1200]
  it('steps to the message above the view and the next one below', () => {
    expect(userMessageJumps(tops, 700, 2000)).toEqual({ previous: 588, next: 1188 })
    // A message just scrolled to is not its own previous.
    expect(userMessageJumps(tops, 588, 2000)).toEqual({ previous: 88, next: 1188 })
  })
  it('hides the arrows that have nowhere to go', () => {
    expect(userMessageJumps(tops, 0, 2000)).toEqual({ next: 88 })
    expect(userMessageJumps(tops, 2000, 2000)).toEqual({ previous: 1188 })
    expect(userMessageJumps([], 500, 2000)).toEqual({})
  })
  it('stops a jump at the end of the chat', () => {
    expect(userMessageJumps(tops, 700, 1000)).toEqual({ previous: 588, next: 1000 })
  })
})

describe('message arrows', () => {
  // They measure in a layout effect on every new set of rows. A state update there, even one that keeps the
  // value, re-rendered synchronously; with the app re-rendering the chat in a loop that hit React error #185.
  it('add no commit when new rows leave them as they are', () => {
    const spies = [
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400),
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000),
      // The second message sits below the view, so the down arrow shows.
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return { top: this.dataset.chatItemId === 'u1' ? 1000 : 0 } as DOMRect
      }),
    ]
    const items: ChatItem[] = [
      { id: 'u0', kind: 'user_message', text: 'First', turnId: 't0', status: 'completed', createdAt: 0, updatedAt: 0 },
      { id: 'u1', kind: 'user_message', text: 'Second', turnId: 't1', status: 'completed', createdAt: 1, updatedAt: 1 },
    ]
    let commits = 0
    const timeline = () => <Profiler id="timeline" onRender={() => { commits += 1 }}><ChatTimeline items={[...items]} cwd="/tmp" working /></Profiler>
    const view = render(timeline())
    expect(screen.getByRole('button', { name: 'Next message you sent' })).toBeEnabled()
    for (let round = 0; round < 3; round += 1) view.rerender(timeline())
    commits = 0
    for (let round = 0; round < 6; round += 1) view.rerender(timeline())
    expect(commits).toBe(6)
    for (const spy of spies) spy.mockRestore()
  })
})
