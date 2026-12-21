// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CHAT_FLOW_HOST_VERSION, type ChatItem, type ChatSessionInfo, type ChatState } from '../../shared/agent-chat'
import type { SessionAsk } from '../../shared/protocol'
import { askBriefFixture } from './askBriefs.test-fixtures'
import { AskTray } from './AskTray'
import { ChatPane } from './ChatPane'

// jsdom decodes no images, so a pasted one is taken as it is.
vi.mock('./attachImages', async (actual) => ({
  ...await actual<typeof import('./attachImages')>(),
  prepareImage: async (file: File) => ({ ok: true, image: { blob: file, name: file.name, type: file.type } }),
}))
URL.createObjectURL ??= () => 'blob:preview'
URL.revokeObjectURL ??= () => {}

const pasteImages = (target: HTMLElement, ...names: string[]) => fireEvent.paste(target, {
  clipboardData: { files: names.map((name) => new File(['png'], name, { type: 'image/png' })) },
})

const push: SessionAsk = {
  key: 'push-31226', question: 'Push the two small #31226 fixes as round 4?', context: 'Two one-line CodeRabbit nits.',
  why: 'Costs one more review loop.', options: ['Push as round 4', 'Leave them'], recommend: 0, link: 'https://github.com/o/r/pull/31226', askedAt: 40,
}
const decline: SessionAsk = { key: 'decline-31225', question: 'Decline the #31225 driver-tests request?', options: ['Decline', 'Add the tests'], askedAt: 41 }

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function renderTray(props: Partial<Parameters<typeof AskTray>[0]> = {}) {
  const handlers = { onAnswer: vi.fn(), onJump: vi.fn() }
  const view = render(<AskTray asks={[push, decline]} disabled={false} anchored={new Set([push.key])} {...handlers} {...props} />)
  return { ...handlers, view }
}

describe('AskTray', () => {
  it('shows nothing without open asks', () => {
    renderTray({ asks: [] })
    expect(screen.queryByTestId('ask-tray')).toBeNull()
  })

  it('opens to every ask, and collapses to the count and first question', () => {
    renderTray()
    const head = screen.getByRole('button', { name: /^Waiting on you/ })
    expect(head).toHaveAttribute('aria-expanded', 'true')
    expect(head).toHaveTextContent('2')
    expect(screen.getByRole('heading', { name: push.question })).toBeInTheDocument()
    expect(screen.getByText(push.context!)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: decline.question })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Push as round 4 (recommended)' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Open link/ })).toHaveAttribute('href', push.link)
    fireEvent.click(head)
    expect(head).toHaveAttribute('aria-expanded', 'false')
    expect(head).toHaveTextContent(push.question)
    expect(screen.queryByRole('heading', { name: push.question })).toBeNull()
  })

  it('opens again when a new ask arrives after it was collapsed', () => {
    const { view } = renderTray({ asks: [push] })
    fireEvent.click(screen.getByRole('button', { name: /^Waiting on you/ }))
    view.rerender(<AskTray asks={[push]} disabled={false} anchored={new Set()} onAnswer={vi.fn()} onJump={vi.fn()} />)
    expect(screen.getByRole('button', { name: /^Waiting on you/ })).toHaveAttribute('aria-expanded', 'false')
    view.rerender(<AskTray asks={[push, decline]} disabled={false} anchored={new Set()} onAnswer={vi.fn()} onJump={vi.fn()} />)
    expect(screen.getByRole('button', { name: /^Waiting on you/ })).toHaveAttribute('aria-expanded', 'true')
  })

  it('dismisses one ask without answering it, dropping its pick and leaving the others', () => {
    const onDismiss = vi.fn()
    const { onAnswer } = renderTray({ onDismiss })
    fireEvent.click(screen.getByRole('button', { name: 'Leave them' }))
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    fireEvent.click(screen.getByRole('button', { name: `Dismiss “${push.question}”` }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(onDismiss).toHaveBeenCalledWith(push)
    expect(onAnswer).not.toHaveBeenCalled()
    // Its pick is gone, so Send answers only the other one.
    expect(screen.getByRole('button', { name: 'Leave them' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: decline, answer: 'Decline' }])
  })

  it('offers no dismiss without a handler, nor on an ask whose answer is on its way', () => {
    const { view } = renderTray()
    expect(screen.queryByRole('button', { name: /^Dismiss/ })).toBeNull()
    view.rerender(<AskTray asks={[push, decline]} disabled={false} anchored={new Set()} onAnswer={vi.fn()} onJump={vi.fn()} onDismiss={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }))
    expect(screen.getAllByRole('button', { name: /^Dismiss/ }).map((button) => button.getAttribute('aria-label'))).toEqual([`Dismiss “${push.question}”`])
  })

  it('sends every picked answer together', () => {
    const { onAnswer } = renderTray()
    const send = () => screen.getByRole('button', { name: /^Send/ })
    expect(send()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Push as round 4 (recommended)' }))
    expect(screen.getByRole('button', { name: 'Push as round 4 (recommended)' })).toHaveAttribute('aria-pressed', 'true')
    expect(send()).toHaveTextContent('Send answer')
    // Picking another option for the same ask replaces it; picking it again clears it.
    fireEvent.click(screen.getByRole('button', { name: 'Leave them' }))
    expect(screen.getByRole('button', { name: 'Push as round 4 (recommended)' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    expect(screen.getByText('2 of 2 answered')).toBeInTheDocument()
    fireEvent.click(send())
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith([{ ask: push, answer: 'Leave them' }, { ask: decline, answer: 'Decline' }])
    expect(screen.getAllByRole('status').map((node) => node.textContent?.trim())).toEqual(['Sent “Leave them”', 'Sent “Decline”'])
  })

  it('answers with an option, then shows it as sent until the ask closes', () => {
    vi.useFakeTimers()
    const { onAnswer, view } = renderTray({ openSignal: 1 })
    fireEvent.click(screen.getByRole('button', { name: 'Leave them' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: push, answer: 'Leave them' }])
    expect(screen.getByRole('status')).toHaveTextContent('Sent “Leave them”')
    expect(screen.getByRole('button', { name: /^Waiting on you/ })).toHaveTextContent('1')
    // A send that never closed the ask offers its options again, still picked, so Send retries it.
    act(() => { vi.advanceTimersByTime(15_000) })
    expect(screen.getByRole('button', { name: 'Leave them' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeEnabled()
    view.rerender(<AskTray asks={[decline]} disabled={false} anchored={new Set()} onAnswer={onAnswer} onJump={vi.fn()} openSignal={1} />)
    expect(screen.queryByRole('heading', { name: push.question })).toBeNull()
  })

  it('offers the reasoning and a jump back to where it was asked', () => {
    const { onJump } = renderTray({ openSignal: 1 })
    fireEvent.click(screen.getByRole('button', { name: 'Why it matters' }))
    expect(screen.getByText(push.why!)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Jump to where I asked/ }))
    expect(onJump).toHaveBeenCalledWith(push)
    // Only asks with a place in the conversation offer the jump.
    expect(screen.getAllByRole('button', { name: /Jump to where I asked/ })).toHaveLength(1)
  })

  it('types a reply under its ask and sends it with the options picked for the others', () => {
    const { onAnswer } = renderTray({ openSignal: 1 })
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Reply…' })[0]!)
    const input = screen.getByRole('textbox', { name: `Reply to “${push.question}”` })
    expect(input).toHaveFocus()
    // The pick for the other ask stays where it was.
    expect(screen.getByRole('button', { name: 'Decline' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByRole('button', { name: 'Reply…' })).toHaveLength(1)
    fireEvent.change(input, { target: { value: 'Hold until CI is green' } })
    expect(screen.getByText(/^2 of 2 answered/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: push, answer: 'Hold until CI is green' }, { ask: decline, answer: 'Decline' }])
    expect(screen.getByText('Sent “Hold until CI is green”')).toBeInTheDocument()
  })

  it('adds a reply to its own pick, sends on Enter and keeps Shift+Enter for new lines', () => {
    const { onAnswer } = renderTray({ asks: [decline] })
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reply…' }))
    const input = screen.getByRole('textbox', { name: `Reply to “${decline.question}”` })
    fireEvent.change(input, { target: { value: 'say why in the thread' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(onAnswer).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAnswer).toHaveBeenCalledWith([{ ask: decline, answer: 'Decline — say why in the thread' }])
  })

  it('closes an empty reply on Escape or Discard, and a blank one answers nothing', () => {
    renderTray({ asks: [decline] })
    fireEvent.click(screen.getByRole('button', { name: 'Reply…' }))
    const input = screen.getByRole('textbox', { name: `Reply to “${decline.question}”` })
    fireEvent.change(input, { target: { value: '   ' } })
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: `Discard reply to “${decline.question}”` }))
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reply…' }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: `Reply to “${decline.question}”` }), { key: 'Escape' })
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('attaches pasted images to a reply, waits for their upload, and numbers them across the message', async () => {
    const uploads: ((ref: { id: string; name: string }) => void)[] = []
    const uploadImage = vi.fn(() => new Promise<{ id: string; name: string }>((resolve) => { uploads.push(resolve) }))
    const { onAnswer } = renderTray({ uploadImage })
    const replies = screen.getAllByRole('button', { name: 'Reply…' })
    fireEvent.click(replies[0]!)
    fireEvent.click(replies[1]!)
    fireEvent.change(screen.getByRole('textbox', { name: `Reply to “${push.question}”` }), { target: { value: 'like this' } })
    pasteImages(screen.getByRole('textbox', { name: `Reply to “${push.question}”` }), 'one.png')
    pasteImages(screen.getByRole('textbox', { name: `Reply to “${decline.question}”` }), 'two.png', 'three.png')
    await act(async () => {})
    expect(uploadImage).toHaveBeenCalledTimes(3)
    // Still uploading: nothing can be sent yet.
    expect(screen.getByRole('button', { name: 'Send 2 answers' })).toBeDisabled()
    expect(screen.getByText(/uploading images/)).toBeInTheDocument()
    await act(async () => { uploads.forEach((resolve, index) => resolve({ id: `img-${index}`, name: `${index}.png` })) })
    fireEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }))
    expect(onAnswer).toHaveBeenCalledWith(
      [{ ask: push, answer: 'like this [image 1]' }, { ask: decline, answer: '[images 2–3]' }],
      [{ id: 'img-0', name: '0.png' }, { id: 'img-1', name: '1.png' }, { id: 'img-2', name: '2.png' }],
    )
  })

  it('removes a pasted image, and says so when the chat takes no images', async () => {
    const uploadImage = vi.fn(async () => ({ id: 'img', name: 'one.png' }))
    const { view } = renderTray({ asks: [decline], uploadImage })
    fireEvent.click(screen.getByRole('button', { name: 'Reply…' }))
    pasteImages(screen.getByRole('textbox'), 'one.png')
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Remove one.png' }))
    expect(screen.queryByRole('button', { name: /one\.png/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
    view.rerender(<AskTray asks={[decline]} disabled={false} anchored={new Set()} onAnswer={vi.fn()} onJump={vi.fn()} />)
    pasteImages(screen.getByRole('textbox'), 'two.png')
    expect(screen.getByRole('alert')).toHaveTextContent('Restart this chat to attach images')
  })

  it("doesn't bring back a reply discarded while its image uploaded", async () => {
    let finish: (ref: { id: string; name: string }) => void = () => {}
    const uploadImage = vi.fn(() => new Promise<{ id: string; name: string }>((resolve) => { finish = resolve }))
    renderTray({ asks: [decline], uploadImage })
    fireEvent.click(screen.getByRole('button', { name: 'Reply…' }))
    pasteImages(screen.getByRole('textbox'), 'one.png')
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: `Discard reply to “${decline.question}”` }))
    // Focus goes back to the Reply… button the box replaced.
    expect(screen.getByRole('button', { name: 'Reply…' })).toHaveFocus()
    await act(async () => { finish({ id: 'img', name: 'one.png' }) })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
  })

  it('keeps Escape in a reply from reaching the pane', () => {
    const onPaneKey = vi.fn((event: { defaultPrevented: boolean }) => event.defaultPrevented)
    render(<div onKeyDown={(event) => onPaneKey(event)}><AskTray asks={[decline]} disabled={false} anchored={new Set()} onAnswer={vi.fn()} onJump={vi.fn()} /></div>)
    fireEvent.click(screen.getByRole('button', { name: 'Reply…' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'half a thought' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
    expect(onPaneKey).toHaveReturnedWith(true)
    expect(screen.getByRole('textbox')).toHaveValue('half a thought')
  })

  it('keeps unsent picks and replies, with uploaded images, when the tray unmounts and comes back', async () => {
    const uploadImage = vi.fn(async () => ({ id: `${'b'.repeat(64)}.png`, name: 'shot.png' }))
    const tray = (draftKey: string) => <AskTray asks={[push, decline]} disabled={false} anchored={new Set()} draftKey={draftKey} onAnswer={vi.fn()} onJump={vi.fn()} uploadImage={uploadImage} />
    const { unmount } = render(tray('local:s1'))
    fireEvent.click(screen.getByRole('button', { name: 'Leave them' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Reply…' })[1]!)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'not this week' } })
    pasteImages(screen.getByRole('textbox'), 'shot.png')
    await act(async () => {})
    // Off to an aside and back.
    unmount()
    const onAnswer = vi.fn()
    render(<AskTray asks={[push, decline]} disabled={false} anchored={new Set()} draftKey="local:s1" onAnswer={onAnswer} onJump={vi.fn()} uploadImage={uploadImage} />)
    expect(screen.getByRole('button', { name: 'Leave them' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('textbox')).toHaveValue('not this week')
    expect(screen.getByRole('button', { name: 'Open shot.png' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: push, answer: 'Leave them' }, { ask: decline, answer: 'not this week [image 1]' }], [{ id: `${'b'.repeat(64)}.png`, name: 'shot.png' }])
    cleanup()
    // Another conversation has its own, and a sent tray leaves nothing behind.
    render(tray('local:s2'))
    expect(screen.queryByRole('textbox')).toBeNull()
    cleanup()
    render(tray('local:s1'))
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('hands unsent picks and replies to a tray that takes its place in the same step', async () => {
    const image = { id: `${'c'.repeat(64)}.png`, name: 'shot.png' }
    const uploadImage = vi.fn(async () => image)
    const onAnswer = vi.fn()
    // "Open in session" swaps one view of the chat for another in one commit: the new tray renders before the old one is gone.
    const view = (place: string, asks = [push, decline]) => <AskTray key={place} asks={asks} disabled={false} anchored={new Set()} draftKey="local:swap" onAnswer={onAnswer} onJump={vi.fn()} uploadImage={uploadImage} />
    const { rerender } = render(view('peek'))
    fireEvent.click(screen.getByRole('button', { name: 'Leave them' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Reply…' })[1]!)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'not this week' } })
    pasteImages(screen.getByRole('textbox'), 'shot.png')
    await act(async () => {})
    rerender(view('pane'))
    expect(screen.getByRole('button', { name: 'Leave them' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('textbox')).toHaveValue('not this week')
    // And back again, with what changed since; an ask that closed on the way takes its pick with it.
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'next week' } })
    rerender(view('peek', [decline]))
    expect(screen.getByRole('textbox')).toHaveValue('next week')
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: decline, answer: 'next week [image 1]' }], [image])
    // Once sent, nothing is left to hand over.
    rerender(view('pane'))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('button', { name: 'Leave them' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('hands over the latest picks when a second tray on the chat had put older ones away', () => {
    const view = (tile: boolean, place: string) => <>
      {tile ? <section aria-label="tile"><AskTray asks={[push]} disabled={false} anchored={new Set()} draftKey="local:two" onAnswer={vi.fn()} onJump={vi.fn()} /></section> : null}
      <section aria-label="peek"><AskTray key={place} asks={[push]} disabled={false} anchored={new Set()} draftKey="local:two" onAnswer={vi.fn()} onJump={vi.fn()} /></section>
    </>
    const { rerender } = render(view(true, 'split'))
    fireEvent.click(within(screen.getByRole('region', { name: 'tile' })).getByRole('button', { name: 'Leave them' }))
    rerender(view(false, 'split'))
    fireEvent.click(screen.getByRole('button', { name: /^Push as round 4/ }))
    rerender(view(false, 'maximized'))
    expect(screen.getByRole('button', { name: /^Push as round 4/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Leave them' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('gives a typed reply back when its send never closed the ask', () => {
    vi.useFakeTimers()
    const { onAnswer } = renderTray({ asks: [decline] })
    fireEvent.click(screen.getByRole('button', { name: 'Reply…' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'not this week' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: decline, answer: 'not this week' }])
    expect(screen.queryByRole('textbox')).toBeNull()
    act(() => { vi.advanceTimersByTime(15_000) })
    expect(screen.getByRole('textbox')).toHaveValue('not this week')
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeEnabled()
  })

  it("can't answer while disconnected", () => {
    renderTray({ openSignal: 1, disabled: true })
    expect(screen.getByRole('button', { name: 'Leave them' })).toBeDisabled()
  })
})

describe('asks in a chat', () => {
  const session: ChatSessionInfo = { paneId: '%5', provider: 'claude', cwd: '/work', status: 'idle', hostPid: 1, hostVersion: 3 }
  const base = { status: 'completed' as const }
  const items: ChatItem[] = [
    { ...base, id: 'u1', kind: 'user_message', text: 'Fix the PR', turnId: 't1', createdAt: 10, updatedAt: 10 },
    { ...base, id: 'a1', kind: 'assistant_message', text: 'Two comments are left.', turnId: 't1', createdAt: 50, updatedAt: 50 },
  ]
  const state: ChatState = { paneId: '%5', session, items, hostConnected: true }
  const renderChat = (onSend = vi.fn(), chat: ChatState = state) => {
    render(<ChatPane chat={chat} asks={[push, decline]} connected focused={false} onFocus={vi.fn()} onSend={onSend} onInterrupt={vi.fn()} onAnswer={vi.fn()} onConfigure={vi.fn()} />)
    return onSend
  }

  it('marks the reply where the agent asked, and opens the tray from it', () => {
    renderChat()
    fireEvent.click(screen.getByRole('button', { name: 'Asked you 2 things: see Waiting on you' }))
    expect(screen.getByRole('button', { name: /^Waiting on you/ })).toHaveAttribute('aria-expanded', 'true')
  })

  it('sends a picked option as an answer to its ask', () => {
    const onSend = renderChat()
    fireEvent.click(screen.getByRole('button', { name: 'Push as round 4 (recommended)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onSend).toHaveBeenCalledWith(`Re: ${push.question} → Push as round 4`, undefined, { answersAsk: push.key })
  })

  it('answers several asks in one message', () => {
    const onSend = renderChat()
    fireEvent.click(screen.getByRole('button', { name: 'Push as round 4 (recommended)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add the tests' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith(`Re: ${push.question} → Push as round 4\nRe: ${decline.question} → Add the tests`, undefined, { answersAsk: [push.key, decline.key] })
  })

  it('queues an answer while the turn waits on a request, like a typed message', () => {
    const onSend = renderChat(vi.fn(), { ...state, session: { ...session, status: 'waiting', hostVersion: CHAT_FLOW_HOST_VERSION } })
    fireEvent.click(screen.getByRole('button', { name: 'Leave them' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onSend).toHaveBeenCalledWith(`Re: ${push.question} → Leave them`, undefined, { delivery: 'queue', answersAsk: push.key })
  })

  it('steers an answer into a running Codex turn', () => {
    const onSend = renderChat(vi.fn(), { ...state, session: { ...session, provider: 'codex', status: 'running', hostVersion: CHAT_FLOW_HOST_VERSION } })
    fireEvent.click(screen.getByRole('button', { name: 'Leave them' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onSend).toHaveBeenCalledWith(`Re: ${push.question} → Leave them`, undefined, { delivery: 'steer', answersAsk: push.key })
  })

  it("doesn't offer answers a closed chat would drop", () => {
    renderChat(vi.fn(), { ...state, session: { ...session, status: 'closed' } })
    expect(screen.getByRole('button', { name: 'Leave them' })).toBeDisabled()
  })

  it('sends a reply typed in the tray as the answer to its ask, leaving the composer alone', () => {
    const onSend = renderChat()
    fireEvent.click(screen.getAllByRole('button', { name: 'Reply…' })[1]!)
    expect((screen.getByRole('textbox', { name: 'Message Claude' }) as HTMLTextAreaElement).value).toBe('')
    const input = screen.getByRole('textbox', { name: `Reply to “${decline.question}”` })
    fireEvent.change(input, { target: { value: 'decline, but say why' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith(`Re: ${decline.question} → decline, but say why`, undefined, { answersAsk: decline.key })
  })

  it('sends picks and typed replies for several asks in one message', () => {
    const onSend = renderChat()
    fireEvent.click(screen.getByRole('button', { name: 'Leave them' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Reply…' })[1]!)
    fireEvent.change(screen.getByRole('textbox', { name: `Reply to “${decline.question}”` }), { target: { value: 'decline' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }))
    expect(onSend).toHaveBeenCalledWith(`Re: ${push.question} → Leave them\nRe: ${decline.question} → decline`, undefined, { answersAsk: [push.key, decline.key] })
  })

  it('sends images pasted into a tray reply with the answers', async () => {
    const onSend = vi.fn()
    const services = { searchFiles: vi.fn(), pullRequests: vi.fn(), uploadImage: vi.fn(async () => ({ id: 'img-1', name: 'shot.png' })) }
    render(<ChatPane chat={state} asks={[push, decline]} connected focused={false} onFocus={vi.fn()} onSend={onSend} onInterrupt={vi.fn()} onAnswer={vi.fn()} onConfigure={vi.fn()} services={services} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Reply…' })[0]!)
    pasteImages(screen.getByRole('textbox', { name: `Reply to “${push.question}”` }), 'shot.png')
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onSend).toHaveBeenCalledWith(`Re: ${push.question} → [image 1]`, [{ id: 'img-1', name: 'shot.png' }], { answersAsk: push.key })
  })
})

describe('agent asks that take several options', () => {
  const steps: SessionAsk = { key: 'next-steps', question: 'Which next steps should I start on?', options: ['Padlock unlock', 'Lobby fallback', 'Solo stats'], recommend: 0, multiple: true, askedAt: 50 }

  it('marks the ask "Pick any", keeps the free reply, and sends the picks in option order', () => {
    const { onAnswer } = renderTray({ asks: [steps] })
    const group = screen.getByRole('group', { name: steps.question })
    expect(group).toHaveTextContent('Pick any')
    expect(within(group).getByRole('button', { name: 'Reply…' })).toBeInTheDocument()
    fireEvent.click(within(group).getByRole('button', { name: 'Solo stats' }))
    fireEvent.click(within(group).getByRole('button', { name: /^Padlock unlock/ }))
    expect(screen.getByText('2 picked')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: steps, answer: 'Padlock unlock, Solo stats' }])
  })
})

describe('asks from commando-ui blocks', () => {
  const targets: SessionAsk = { key: 'ui:targets', question: 'Targets', options: ['iOS', 'Android', 'Web'], multiple: true, askedAt: 60, block: { itemId: 'a1', component: 'choice' } }
  const storage: SessionAsk = { key: 'ui:storage', question: 'Archive storage', options: ['SQLite', 'JSONL'], askedAt: 60, block: { itemId: 'a1', component: 'choice' } }
  const ship: SessionAsk = { key: 'ui:#ship', question: 'Ship the migration', options: ['Ship it', 'Hold'], askedAt: 60, block: { itemId: 'a1', component: 'approve' } }

  it('toggles several options of a multi-select ask, keeps single-select asks to one, and sends them in option order', () => {
    const { onAnswer } = renderTray({ asks: [push, targets, storage] })
    fireEvent.click(screen.getByRole('button', { name: 'Web' }))
    fireEvent.click(screen.getByRole('button', { name: 'iOS' }))
    fireEvent.click(screen.getByRole('button', { name: 'Android' }))
    // Picking a picked option again takes it off.
    fireEvent.click(screen.getByRole('button', { name: 'Android' }))
    expect(screen.getByRole('button', { name: 'Web' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'iOS' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Android' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'SQLite' }))
    fireEvent.click(screen.getByRole('button', { name: 'JSONL' }))
    expect(screen.getByRole('button', { name: 'SQLite' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText(/^2 of 3 answered/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: targets, answer: 'iOS, Web' }, { ask: storage, answer: 'JSONL' }])
    expect(screen.getByText('Sent “iOS, Web”')).toBeInTheDocument()
  })

  it('offers no free reply for a block, which takes only its own options, and lists an approve block\'s two labels', () => {
    renderTray({ asks: [push, ship] })
    expect(screen.getAllByRole('button', { name: 'Reply…' })).toHaveLength(1)
    expect(screen.getByRole('group', { name: ship.question })).toHaveTextContent('Ship itHold')
  })
})

describe('block asks in a chat', () => {
  const session: ChatSessionInfo = { paneId: '%5', provider: 'claude', cwd: '/work', status: 'idle', hostPid: 1, hostVersion: 3 }
  const base = { status: 'completed' as const, turnId: 't1' }
  const fence = (json: unknown) => `\`\`\`commando-ui\n${JSON.stringify(json)}\n\`\`\``
  const reply = `Two calls:\n\n${fence({ component: 'choice', id: 'storage', prompt: 'Archive storage', options: ['SQLite', 'JSONL'] })}\n\n${fence({ component: 'choice', id: 'targets', prompt: 'Targets', options: ['iOS', 'Android', 'Web'], multiple: true })}`
  const items: ChatItem[] = [
    { ...base, id: 'u1', kind: 'user_message', text: 'Plan it', createdAt: 10, updatedAt: 10 },
    { ...base, id: 'a1', kind: 'assistant_message', text: reply, createdAt: 50, updatedAt: 50 },
  ]
  const storage: SessionAsk = { key: 'ui:storage', question: 'Archive storage', options: ['SQLite', 'JSONL'], askedAt: 50, block: { itemId: 'a1', component: 'choice' } }
  const targets: SessionAsk = { key: 'ui:targets', question: 'Targets', options: ['iOS', 'Android', 'Web'], multiple: true, askedAt: 50, block: { itemId: 'a1', component: 'choice' } }
  const view = (chatItems: ChatItem[], asks: SessionAsk[], onSend = vi.fn(), chatSession = session) => (
    <ChatPane chat={{ paneId: '%5', session: chatSession, items: chatItems, hostConnected: true }} asks={asks} connected focused={false} onFocus={vi.fn()} onSend={onSend} onInterrupt={vi.fn()} onAnswer={vi.fn()} onConfigure={vi.fn()} />
  )
  const tray = () => screen.getByTestId('ask-tray')
  const inTray = (name: string) => within(tray()).getByRole('button', { name })

  it('answers agent and block asks in one message, in the block\'s format, and the blocks then show as answered', () => {
    const onSend = vi.fn()
    const { rerender } = render(view(items, [push, storage, targets], onSend))
    // The inline blocks point at the tray rather than repeat a marker for them.
    expect(screen.getAllByTestId('commando-ui-also-waiting')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Asked you 1 thing: see Waiting on you' })).toBeInTheDocument()
    fireEvent.click(inTray('Leave them'))
    fireEvent.click(inTray('JSONL'))
    fireEvent.click(inTray('Web'))
    fireEvent.click(inTray('iOS'))
    fireEvent.click(inTray('Send 3 answers'))
    const text = `Re: ${push.question} → Leave them\nArchive storage: JSONL\nTargets: iOS, Web`
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith(text, undefined, { answersAsk: [push.key, storage.key, targets.key] })
    // The message arrives and the daemon closes the asks: the blocks read as answered.
    rerender(view([...items, { ...base, id: 'u2', kind: 'user_message', text, createdAt: 60, updatedAt: 60 }], []))
    expect(screen.queryByTestId('ask-tray')).toBeNull()
    expect(screen.getAllByTestId('commando-ui-settled').map((node) => node.textContent)).toEqual(['Sent · JSONL', 'Sent · iOS, Web'])
    const targetsBlock = within(screen.getByTestId('chat-timeline')).getByRole('group', { name: 'Targets' })
    expect(within(targetsBlock).getAllByRole('button').map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'true'])
  })

  it('steers an inline answer into a running Codex turn', () => {
    const onSend = vi.fn()
    render(view(items, [storage], onSend, { ...session, provider: 'codex', status: 'running', hostVersion: CHAT_FLOW_HOST_VERSION }))
    const block = within(screen.getByTestId('chat-timeline')).getByRole('group', { name: 'Archive storage' })
    fireEvent.click(within(block).getByRole('button', { name: 'SQLite' }))
    expect(onSend).toHaveBeenCalledWith('Archive storage: SQLite', undefined, { delivery: 'steer' })
  })

  it('sends an inline answer as the block does, and the tray loses the ask once the daemon closes it', () => {
    const onSend = vi.fn()
    const { rerender } = render(view(items, [storage, targets], onSend))
    const block = within(screen.getByTestId('chat-timeline')).getByRole('group', { name: 'Archive storage' })
    fireEvent.click(within(block).getByRole('button', { name: 'SQLite' }))
    expect(onSend).toHaveBeenCalledWith('Archive storage: SQLite', undefined, undefined)
    rerender(view([...items, { ...base, id: 'u2', kind: 'user_message', text: 'Archive storage: SQLite', createdAt: 60, updatedAt: 60 }], [targets]))
    expect(within(tray()).queryByRole('heading', { name: 'Archive storage' })).toBeNull()
    expect(within(tray()).getByRole('heading', { name: 'Targets' })).toBeInTheDocument()
    expect(screen.getAllByTestId('commando-ui-also-waiting')).toHaveLength(1)
  })

  it('sends a picked approve block with a typed reply to an agent ask, in their own formats', () => {
    const ship: SessionAsk = { key: 'ui:#ship', question: 'Ship the migration', options: ['Ship it', 'Hold'], askedAt: 50, block: { itemId: 'a1', component: 'approve' } }
    const onSend = vi.fn()
    render(view(items, [push, ship], onSend))
    fireEvent.click(inTray('Hold'))
    fireEvent.click(inTray('Reply…'))
    fireEvent.change(within(tray()).getByRole('textbox', { name: `Reply to “${push.question}”` }), { target: { value: 'after the release' } })
    fireEvent.click(inTray('Send 2 answers'))
    expect(onSend).toHaveBeenCalledWith(`Re: ${push.question} → after the release\nRejected: Ship the migration`, undefined, { answersAsk: [push.key, ship.key] })
  })

  it('dismisses a block ask from the tray without sending anything to the agent', () => {
    const onSend = vi.fn()
    const onDismissAsk = vi.fn()
    render(<ChatPane chat={{ paneId: '%5', session, items, hostConnected: true }} asks={[storage, targets]} connected focused={false} onFocus={vi.fn()} onSend={onSend} onInterrupt={vi.fn()} onAnswer={vi.fn()} onConfigure={vi.fn()} onDismissAsk={onDismissAsk} />)
    fireEvent.click(inTray('Dismiss “Archive storage”'))
    expect(onDismissAsk).toHaveBeenCalledWith(storage)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('jumps from the tray to the reply that holds the block', () => {
    render(view(items, [storage]))
    const node = document.querySelector<HTMLElement>('.chat-reply[data-chat-item-id="a1"]')!
    node.scrollIntoView = vi.fn()
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { callback(0); return 0 })
    fireEvent.click(within(tray()).getByRole('button', { name: /Jump to where I asked/ }))
    expect(node.scrollIntoView).toHaveBeenCalled()
  })
})


describe('Ask briefs in the tray', () => {
  const school: SessionAsk = { key: 'school', question: 'Ship the school contract?', options: ['Approve', 'Hold'], recommend: 0, askedAt: 1 }

  it('writes one brief or all missing briefs, leaving writing and ready asks alone', () => {
    const onBrief = vi.fn()
    const writing: SessionAsk = { ...push, brief: { state: 'writing', startedAt: 1, steps: ['Reading'] } }
    const ready: SessionAsk = { ...decline, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }
    const other = { ...school, key: 'other' }
    const block: SessionAsk = { ...school, key: 'block', block: { itemId: 'a', component: 'choice' } }
    const uiKey: SessionAsk = { ...school, key: 'ui:school' }
    renderTray({ asks: [school, other, writing, ready, block, uiKey], onBrief })
    expect(screen.getAllByRole('button', { name: '✦ Brief me' })).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: '✦ Brief me' })[0]!)
    expect(onBrief).toHaveBeenCalledWith(school)
    onBrief.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '✦ Brief all' }))
    expect(onBrief.mock.calls).toEqual([[school], [other]])
    expect(screen.getByRole('status', { name: 'Brief progress' })).toHaveTextContent('Reading')
  })

  it('does not count block-derived asks toward Brief all, but keeps attached briefs readable', () => {
    const onBrief = vi.fn(), onOpenBriefPage = vi.fn()
    const block: SessionAsk = { ...school, key: 'ui:school', block: { itemId: 'a', component: 'choice' } }
    const props = { disabled: false, anchored: new Set<string>(), onAnswer: vi.fn(), onJump: vi.fn(), onBrief, onOpenBriefPage }
    const { rerender } = render(<AskTray {...props} asks={[school, block]} />)
    expect(screen.queryByRole('button', { name: '✦ Brief all' })).toBeNull()
    expect(screen.getAllByRole('button', { name: '✦ Brief me' })).toHaveLength(1)
    const ready: SessionAsk = { ...block, brief: { state: 'ready', pageId: 'block-page', brief: askBriefFixture } }
    rerender(<AskTray {...props} asks={[ready]} />)
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    expect(screen.getByText(askBriefFixture.lede)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Regenerate' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open as page' }))
    expect(onOpenBriefPage).toHaveBeenCalledWith(ready)
    rerender(<AskTray {...props} asks={[{ ...ready, brief: { state: 'ready', brief: askBriefFixture } }]} />)
    expect(screen.queryByRole('button', { name: 'Open as page' })).toBeNull()
    rerender(<AskTray {...props} asks={[{ ...block, brief: { state: 'failed', at: 1, reason: 'Offline', previous: askBriefFixture } }]} />)
    expect(screen.getByText(askBriefFixture.lede)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Regenerate' })).toBeNull()
    expect(onBrief).not.toHaveBeenCalled()
  })

  it('keeps ready briefs closed, shares picks and Send with Decide, and opens the page', () => {
    const ready: SessionAsk = { ...school, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }
    const onOpenBriefPage = vi.fn()
    const { onAnswer } = renderTray({ asks: [ready], onOpenBriefPage })
    expect(screen.queryByRole('region', { name: 'Ask brief' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    const decide = screen.getByRole('group', { name: 'Decide' })
    fireEvent.click(within(decide).getByRole('button', { name: 'Approve (recommended)' }))
    expect(screen.getAllByRole('button', { name: 'Approve (recommended)' })).toHaveLength(2)
    for (const button of screen.getAllByRole('button', { name: 'Approve (recommended)' })) expect(button).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Open as page' }))
    expect(onOpenBriefPage).toHaveBeenCalledWith(ready)
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith([{ ask: ready, answer: 'Approve' }])
    expect(within(decide).getByRole('status')).toHaveTextContent('Sent “Approve”')
  })

  it('keeps a finished auto brief collapsed after writing', () => {
    const { view } = renderTray({ asks: [{ ...school, brief: { state: 'writing', startedAt: 1, steps: ['Writing'] } }] })
    expect(screen.getByRole('region', { name: 'Ask brief' })).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Questions waiting on you' })).toHaveClass('has-expanded-brief')
    view.rerender(<AskTray asks={[{ ...school, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }]} disabled={false} anchored={new Set()} onAnswer={vi.fn()} onJump={vi.fn()} />)
    expect(screen.queryByRole('region', { name: 'Ask brief' })).toBeNull()
    expect(screen.getByRole('list', { name: 'Questions waiting on you' })).not.toHaveClass('has-expanded-brief')
  })

  it('gives expanded briefs more list space and keeps Send outside the scrolling list', () => {
    const ready: SessionAsk = { ...school, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }
    renderTray({ asks: [ready] })
    const list = screen.getByRole('list', { name: 'Questions waiting on you' })
    expect(list).not.toHaveClass('has-expanded-brief')
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    expect(list).toHaveClass('has-expanded-brief')
    const send = screen.getByRole('button', { name: 'Send answer' })
    expect(send).toBeVisible()
    expect(list).not.toContainElement(send)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
    expect(list).not.toHaveClass('has-expanded-brief')
  })

  it('opens a reply about the brief from Something\'s wrong, keeping other picks', () => {
    const ready: SessionAsk = { ...school, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }
    renderTray({ asks: [ready, decline] })
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    fireEvent.click(screen.getByRole('button', { name: "Something's wrong" }))
    const reply = screen.getByRole('textbox', { name: `Reply to “${ready.question}”` })
    expect(reply).toHaveValue('About the brief: ')
    expect(reply).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Decline' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.change(reply, { target: { value: 'The deadline is wrong' } })
    fireEvent.click(screen.getByRole('button', { name: "Something's wrong" }))
    expect(reply).toHaveValue('The deadline is wrong')
  })

  it('opens the same reply box from Reply in Decide', () => {
    const ready: SessionAsk = { ...school, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }
    renderTray({ asks: [ready] })
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    fireEvent.click(within(screen.getByRole('group', { name: 'Decide' })).getByRole('button', { name: 'Reply…' }))
    expect(screen.getByRole('textbox', { name: `Reply to “${ready.question}”` })).toHaveValue('')
  })

  it('does not offer Reply for a block in Decide', () => {
    const block: SessionAsk = { ...school, block: { itemId: 'a', component: 'choice' }, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }
    renderTray({ asks: [block] })
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    expect(within(screen.getByRole('group', { name: 'Decide' })).queryByRole('button', { name: 'Reply…' })).toBeNull()
  })
})
