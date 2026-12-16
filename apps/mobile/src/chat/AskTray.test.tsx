import { FlatList } from 'react-native'
import { act, fireEvent, render, screen, within } from '@testing-library/react-native'

import type { SessionAsk, SessionBrief } from '@commando/protocol'
import type { AskBrief } from '../../../../shared/ask-briefs'

import { EMPTY_HOST_STATE } from '../daemon/state'
import { useDaemonStore } from '../daemon/store'
import type { Host } from '../hosts/types'
import { BRIEFS, SNAPSHOT } from '../testing/fixtures'
import { ThemeProvider } from '../theme'
import { ASK_SENT_RETRY_MS } from './AskTray'
import { ChatView } from './ChatView'
import { ChatChannel } from './channel'
import { ChatComposer } from './ChatComposer'
import { chatState, fakeClient, item, session } from './testing'

const HOST: Host = { id: 'host-asks', name: 'studio', baseUrl: 'http://studio:4310', auth: { kind: 'token', token: 'secret' } }
const PANE = '%14'

const layout: SessionAsk = { key: 'layout', question: 'Which reply layout?', context: 'The phone chat', why: 'It sets the rhythm of every reply.', options: ['Compact', 'Spacious'], recommend: 1, askedAt: 2_000 }
const naming: SessionAsk = { key: 'name', question: 'What should the tray be called?', options: ['Your turn', 'Questions'], askedAt: 2_000 }
const askBrief: AskBrief = {
  lede: 'Should replies be roomy on the phone?',
  why: 'This sets how every reply reads.',
  change: '- compact\n+ spacious',
  options: [
    { option: 'Compact', effect: 'More replies fit on screen.', undo: 'Switch the layout back.' },
    { option: 'Spacious', effect: 'Each reply gets more breathing room.' },
  ],
  checks: ['Check a long reply on a small phone.'],
  recommendation: 'Choose Spacious for readability.',
  gaps: ['The tablet layout has not been discussed.'],
  timeline: [],
  sources: [{ kind: 'turns', label: 'Turns 1–8' }, { kind: 'file', label: 'Layout', ref: 'chat/layout.tsx' }, { kind: 'file', label: 'ask-briefer.ts', ref: 'ask-briefer.ts' }],
  author: { kind: 'model', provider: 'codex', model: 'gpt-6.2-sol' },
  questionHash: 'layout-hash', createdAt: 2_100,
}

function seed(asks: SessionAsk[]) {
  const brief: SessionBrief = { ...BRIEFS['%40']!, paneId: PANE, targetId: PANE, asks }
  useDaemonStore.setState({ byHost: { [HOST.id]: { ...EMPTY_HOST_STATE, phase: 'live', snapshot: SNAPSHOT, briefs: { [PANE]: brief } } } })
}

function chatWithAsk(extra: ReturnType<typeof item>[] = []) {
  return chatState({
    paneId: PANE,
    session: session({ paneId: PANE }),
    items: [
      item('user_message', { text: 'Bring the chat to the phone', createdAt: 1_000 }),
      item('assistant_message', { id: 'reply', text: 'Two things to settle before I go on.', createdAt: 1_500 }),
      ...extra,
    ],
  })
}

function renderChat(client = fakeClient()) {
  const view = render(<ThemeProvider><ChatView chat={chatWithAsk()} client={client} host={HOST} phase="live" /></ThemeProvider>)
  return Object.assign(client, { view })
}

const settle = () => act(async () => undefined)

beforeEach(() => useDaemonStore.setState({ byHost: {} }))
afterEach(() => jest.useRealTimers())

describe('the asks tray', () => {
  it('shows nothing when the agent waits on nothing', async () => {
    seed([])
    renderChat()
    await settle()
    expect(screen.queryByTestId('ask-tray')).toBeNull()
  })

  it('opens with every question, and marks the reply that asked them', async () => {
    seed([layout, naming])
    renderChat()
    await settle()
    expect(screen.getByText('Waiting on you')).toBeTruthy()
    expect(screen.getByText('Which reply layout?')).toBeTruthy()
    expect(screen.getByText('The phone chat')).toBeTruthy()
    expect(screen.getByText('Spacious (recommended)')).toBeTruthy()
    expect(screen.getByText(/Asked you 2 things: see Waiting on you/)).toBeTruthy()
    fireEvent.press(screen.getByText('Why it matters'))
    expect(screen.getByText('It sets the rhythm of every reply.')).toBeTruthy()
    fireEvent.press(screen.getByLabelText('Waiting on you: 2 open'))
    expect(screen.queryByText('Compact')).toBeNull()
    fireEvent.press(screen.getByText(/Asked you 2 things/))
    expect(screen.getByText('Compact')).toBeTruthy()
  })

  it('picks per question and sends every answer once, in one message', async () => {
    seed([layout, naming])
    const client = renderChat()
    await settle()
    fireEvent.press(screen.getByText('Compact'))
    fireEvent.press(screen.getByText('Spacious (recommended)'))
    expect(screen.getByText('1 of 2 picked · the rest stay open')).toBeTruthy()
    fireEvent.press(screen.getByText('Questions'))
    fireEvent.press(screen.getByText('Send 2 answers'))
    const sends = client.sent.filter((message) => message.type === 'chat_send')
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({
      paneId: PANE,
      text: 'Re: Which reply layout? → Spacious\nRe: What should the tray be called? → Questions',
      answersAsk: ['layout', 'name'],
    })
    expect(screen.getByText('✓ Sent “Spacious”')).toBeTruthy()
    // Sent answers can't go out twice while the daemon closes their asks.
    expect(screen.queryByText('Send answer')).toBeNull()
  })

  it('a tap on the picked option takes it back', async () => {
    seed([layout])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('Compact'))
    expect(screen.getByText('1 picked')).toBeTruthy()
    fireEvent.press(screen.getByText('✓ Compact'))
    expect(screen.getByText('Pick an answer')).toBeTruthy()
  })

  it('gives the picks back when the daemon never closed the asks, so one Send retries', async () => {
    jest.useFakeTimers()
    seed([layout])
    const client = renderChat()
    await settle()
    fireEvent.press(screen.getByText('Compact'))
    fireEvent.press(screen.getByText('Send answer'))
    act(() => { jest.advanceTimersByTime(ASK_SENT_RETRY_MS) })
    expect(screen.getByText('✓ Compact')).toBeTruthy()
    fireEvent.press(screen.getByText('Send answer'))
    expect(client.sent.filter((message) => message.type === 'chat_send')).toHaveLength(2)
  })

  it('starts a free-text reply in the composer carrying the earlier picks, and closes those asks on send', async () => {
    seed([layout, naming])
    const client = renderChat()
    await settle()
    fireEvent.press(screen.getByText('Compact'))
    fireEvent.press(screen.getAllByText('Reply…')[1]!)
    await settle()
    // The tray folds so the composer has the room to write in.
    expect(screen.queryByText('Questions')).toBeNull()
    const input = screen.getByPlaceholderText('Ask Claude… / for commands, @ for files')
    expect(input.props.value).toBe('Re: Which reply layout? → Compact\nRe: What should the tray be called? → ')
    fireEvent.changeText(input, `${input.props.value}Asks`)
    fireEvent.press(screen.getByLabelText('Send'))
    expect(client.last('chat_send')).toMatchObject({
      text: 'Re: Which reply layout? → Compact\nRe: What should the tray be called? → Asks',
      answersAsk: ['layout', 'name'],
    })
  })

  it('belongs to the brief of this pane, not one an earlier pane with the same id left', async () => {
    useDaemonStore.setState({ byHost: { [HOST.id]: { ...EMPTY_HOST_STATE, phase: 'live', snapshot: SNAPSHOT, briefs: { [PANE]: { ...BRIEFS['%40']!, paneId: PANE, targetId: '%gone', asks: [layout] } } } } })
    renderChat()
    await settle()
    expect(screen.queryByTestId('ask-tray')).toBeNull()
  })

  it('jumps back to where it asked once; later updates don\'t scroll there again', async () => {
    const toIndex = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => undefined)
    seed([layout])
    const client = renderChat()
    await settle()
    fireEvent.press(screen.getByText('Jump to where I asked ↑'))
    await settle()
    expect(toIndex).toHaveBeenCalledTimes(1)
    client.view.rerender(<ThemeProvider><ChatView chat={chatWithAsk([item('user_message', { text: 'More', createdAt: 3_000 })])} client={client} host={HOST} phase="live" /></ThemeProvider>)
    await settle()
    expect(toIndex).toHaveBeenCalledTimes(1)
    toIndex.mockRestore()
  })

  it('steers tray answers and a Reply… draft into a running Codex turn, and still queues a typed message', async () => {
    seed([layout, naming])
    const client = fakeClient()
    const chat = { ...chatWithAsk(), session: session({ paneId: PANE, provider: 'codex', status: 'running' }) }
    render(<ThemeProvider><ChatView chat={chat} client={client} host={HOST} phase="live" /></ThemeProvider>)
    await settle()
    fireEvent.changeText(screen.getByPlaceholderText('Queue a message…'), 'Then run the tests')
    fireEvent.press(screen.getByLabelText('Queue'))
    expect(client.last('chat_send')).toMatchObject({ text: 'Then run the tests', delivery: 'queue' })
    fireEvent.press(screen.getByText('Questions'))
    fireEvent.press(screen.getByText('Send answer'))
    expect(client.last('chat_send')).toMatchObject({ text: 'Re: What should the tray be called? → Questions', delivery: 'steer', answersAsk: 'name' })
    fireEvent.press(screen.getAllByText('Reply…')[0]!)
    await settle()
    const input = screen.getByPlaceholderText('Queue a message…')
    fireEvent.changeText(input, `${input.props.value}Spacious, roomy`)
    fireEvent.press(screen.getByLabelText('Queue'))
    expect(client.last('chat_send')).toMatchObject({ text: 'Re: Which reply layout? → Spacious, roomy', delivery: 'steer', answersAsk: 'layout' })
  })

  it('still closes the asks a Reply… draft answers after leaving the chat and coming back', async () => {
    seed([layout, naming])
    const client = renderChat()
    await settle()
    fireEvent.press(screen.getAllByText('Reply…')[0]!)
    await settle()
    // Leaving the chat drops the composer; its draft is kept for when the chat opens again.
    client.view.unmount()
    render(<ThemeProvider><ChatView chat={chatWithAsk()} client={client} host={HOST} phase="live" /></ThemeProvider>)
    await settle()
    const input = screen.getByPlaceholderText('Ask Claude… / for commands, @ for files')
    expect(input.props.value).toBe('Re: Which reply layout? → ')
    fireEvent.changeText(input, `${input.props.value}Spacious, roomy`)
    fireEvent.press(screen.getByLabelText('Send'))
    expect(client.last('chat_send')).toMatchObject({ text: 'Re: Which reply layout? → Spacious, roomy', answersAsk: 'layout' })
  })

  it('puts a tray reply in the composer once, even when the composer mounts again', async () => {
    const channel = new ChatChannel(fakeClient(), '%reply-once', { sendRefused: () => undefined, actionRefused: () => undefined })
    const reply = { id: 1, text: 'Re: Which reply layout? → ' }
    const composer = (askReply?: typeof reply) => (
      <ThemeProvider>
        <ChatComposer actionError={null} askReply={askReply} channel={channel} host={HOST} hostConnected onDismissActionError={() => undefined}
          onDismissSendError={() => undefined} sendError={null} session={session({ paneId: '%reply-once' })} />
      </ThemeProvider>
    )
    const input = () => screen.getByPlaceholderText('Ask Claude… / for commands, @ for files')
    const first = render(composer())
    await settle()
    first.rerender(composer(reply))
    await settle()
    expect(input().props.value).toBe('Re: Which reply layout? → ')
    // The composer mounts again (the chat came back on screen) with the same reply still handed to it.
    first.unmount()
    render(composer(reply))
    await settle()
    expect(input().props.value).toBe('Re: Which reply layout? → ')
  })
})

describe('ask briefs in the tray', () => {
  let fetcher: jest.SpyInstance
  beforeEach(() => {
    fetcher = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"ok":true}', { status: 202 }))
  })
  afterEach(() => fetcher.mockRestore())

  const blockAsks: { name: string; ask: SessionAsk }[] = [
    { name: 'block metadata', ask: { ...layout, block: { itemId: 'reply', component: 'choice' } } },
    { name: 'ui key', ask: { ...layout, key: 'ui:layout' } },
    { name: 'both markers', ask: { ...layout, key: 'ui:layout', block: { itemId: 'reply', component: 'choice' } } },
  ]

  it.each(blockAsks)('hides Brief me for an ask with $name', async ({ ask }) => {
    seed([{ ...ask, needsContext: true }])
    renderChat()
    await settle()
    expect(screen.getByText(ask.question)).toBeTruthy()
    expect(screen.getByText('Needs context')).toBeTruthy()
    expect(screen.queryByText('✦ Brief me')).toBeNull()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(blockAsks)('still reads an existing brief with $name, without Regenerate', async ({ ask }) => {
    seed([{ ...ask, brief: { state: 'ready', brief: askBrief, pageId: 'unused-on-mobile' } }])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('✦ Read brief'))
    expect(screen.getByText(askBrief.lede)).toBeTruthy()
    expect(screen.queryByText('↻ Regenerate')).toBeNull()
    fireEvent.press(screen.getByLabelText('Pick Spacious'))
    expect(screen.queryByTestId('ask-brief-sheet')).toBeNull()
    expect(screen.getByText('✓ Spacious (recommended)')).toBeTruthy()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(blockAsks)('still reads a previous brief after failure with $name, without retry controls', async ({ ask }) => {
    seed([{ ...ask, brief: { state: 'failed', at: 2_100, reason: 'No stored ask', previous: askBrief } }])
    renderChat()
    await settle()
    expect(screen.queryByText('Brief failed · Try again')).toBeNull()
    fireEvent.press(screen.getByText('✦ Read brief'))
    expect(screen.getByText(askBrief.lede)).toBeTruthy()
    expect(screen.getByText('Outdated: the question changed')).toBeTruthy()
    expect(screen.queryByText('Try again')).toBeNull()
    expect(screen.queryByText('↻ Regenerate')).toBeNull()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(blockAsks)('hides sheet and tray retries when writing fails without a previous brief with $name', async ({ ask }) => {
    seed([{ ...ask, brief: { state: 'writing', startedAt: 2_100, steps: ['Checking sources'] } }])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('Writing brief…'))
    act(() => seed([{ ...ask, brief: { state: 'failed', at: 2_200, reason: 'No stored ask' } }]))
    expect(screen.getByText('No stored ask')).toBeTruthy()
    expect(screen.queryByText('Brief failed · Try again')).toBeNull()
    expect(screen.queryByText('Try again')).toBeNull()
    expect(screen.queryByText('↻ Regenerate')).toBeNull()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('offers context and requests a brief for this pane/key with the host authentication', async () => {
    seed([{ ...layout, needsContext: true }])
    renderChat()
    await settle()
    expect(screen.getByText('Needs context')).toBeTruthy()
    fireEvent.press(screen.getByText('✦ Brief me'))
    await settle()
    expect(fetcher).toHaveBeenCalledWith(`${HOST.baseUrl}/api/ask-briefs/write`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ paneId: PANE, key: layout.key }),
      headers: expect.objectContaining({ Authorization: 'Bearer secret', 'Content-Type': 'application/json' }),
    }))
  })

  it('opens writing progress and refreshes the same sheet from the session brief stream', async () => {
    seed([{ ...layout, brief: { state: 'writing', startedAt: 2_100, steps: ['Reading the conversation', 'Checking sources'] } }])
    renderChat()
    await settle()
    expect(screen.queryByText('Needs context')).toBeNull()
    fireEvent.press(screen.getByText('Writing brief…'))
    const sheet = () => within(screen.getByTestId('ask-brief-sheet'))
    expect(sheet().getByText('· Reading the conversation')).toBeTruthy()
    expect(sheet().getByText('· Checking sources')).toBeTruthy()
    act(() => seed([{ ...layout, brief: { state: 'ready', brief: askBrief } }]))
    expect(sheet().getByText(askBrief.lede)).toBeTruthy()
    expect(sheet().queryByText('Writing brief…')).toBeNull()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('opens the one-pager with the approved sections, sources, author, and recommended option', async () => {
    seed([{ ...layout, brief: { state: 'ready', brief: askBrief } }])
    renderChat()
    await settle()
    expect(screen.getByText('Brief ready · 1 min read')).toBeTruthy()
    fireEvent.press(screen.getByText('✦ Read brief'))
    const sheet = within(screen.getByTestId('ask-brief-sheet'))
    for (const text of ['✦ Brief · 1 min read', askBrief.lede, "Why you're asked", 'What changes', 'Your options', 'Worth checking', 'The agent recommends', 'Not in the conversation', 'Sources', 'Turns 1–8', 'Layout · chat/layout.tsx', 'Undo: Switch the layout back.']) {
      expect(sheet.getByText(text)).toBeTruthy()
    }
    expect(sheet.getByText(/^Sol 6\.2 · /)).toBeTruthy()
    expect(sheet.getByText('ask-briefer.ts')).toBeTruthy()
    expect(sheet.getAllByText('Spacious ★')).toHaveLength(2)
    fireEvent.press(sheet.getByLabelText('Dismiss brief'))
    expect(screen.queryByTestId('ask-brief-sheet')).toBeNull()
  })

  it('picks from the sheet, closes it, and sends only when the tray Send is tapped', async () => {
    seed([{ ...layout, brief: { state: 'ready', brief: askBrief } }, naming])
    const client = renderChat()
    await settle()
    fireEvent.press(screen.getByText('Questions'))
    fireEvent.press(screen.getByText('✦ Read brief'))
    fireEvent.press(screen.getByLabelText('Pick Spacious'))
    expect(screen.queryByTestId('ask-brief-sheet')).toBeNull()
    expect(screen.getByText('✓ Spacious (recommended)')).toBeTruthy()
    expect(client.sent.filter((message) => message.type === 'chat_send')).toHaveLength(0)
    fireEvent.press(screen.getByText('Send 2 answers'))
    expect(client.last('chat_send')).toMatchObject({ text: 'Re: Which reply layout? → Spacious\nRe: What should the tray be called? → Questions', answersAsk: ['layout', 'name'] })
  })

  it('uses the same toggle and multiple-pick behavior as the tray', async () => {
    seed([{ ...layout, multiple: true, brief: { state: 'ready', brief: askBrief } }])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('Compact'))
    fireEvent.press(screen.getByText('✦ Read brief'))
    expect(screen.getByLabelText('Pick Compact').props.accessibilityState.checked).toBe(true)
    fireEvent.press(screen.getByLabelText('Pick Spacious'))
    expect(screen.getByText('✓ Compact')).toBeTruthy()
    expect(screen.getByText('✓ Spacious (recommended)')).toBeTruthy()
    fireEvent.press(screen.getByText('✦ Read brief'))
    fireEvent.press(screen.getByLabelText('Pick Compact'))
    expect(screen.getByText('Compact')).toBeTruthy()
    expect(screen.getByText('✓ Spacious (recommended)')).toBeTruthy()
  })

  it('regenerates through the same API and dims the previous brief while writing or failed', async () => {
    seed([{ ...layout, brief: { state: 'ready', brief: askBrief } }])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('✦ Read brief'))
    fireEvent.press(screen.getByText('↻ Regenerate'))
    await settle()
    expect(fetcher).toHaveBeenCalledTimes(1)
    act(() => seed([{ ...layout, brief: { state: 'writing', startedAt: 2_200, steps: ['Reading updated question'], previous: askBrief } }]))
    expect(screen.getByText('Outdated: the question changed')).toBeTruthy()
    expect(screen.getByTestId('ask-brief-content')).toHaveStyle({ opacity: 0.5 })
    expect(screen.getByText('· Reading updated question')).toBeTruthy()
    act(() => seed([{ ...layout, brief: { state: 'failed', at: 2_300, reason: 'Model unavailable', previous: askBrief } }]))
    expect(screen.getByText('Model unavailable')).toBeTruthy()
    expect(screen.getByTestId('ask-brief-content')).toHaveStyle({ opacity: 0.5 })
    fireEvent.press(screen.getByText('↻ Regenerate'))
    await settle()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('offers retry after generation fails and shows authenticated HTTP failures', async () => {
    fetcher.mockImplementation(async () => new Response('{"error":"Brief service is resting"}', { status: 400 }))
    seed([{ ...layout, brief: { state: 'failed', at: 2_100, reason: 'Model unavailable' } }])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('Brief failed · Try again'))
    await settle()
    expect(screen.getByText('Brief service is resting')).toBeTruthy()
    fireEvent.press(screen.getByText('Try again'))
    await settle()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('shows a minimum one-minute estimate and rounds up at 200 words per minute', async () => {
    seed([{ ...layout, brief: { state: 'ready', brief: { ...askBrief, lede: 'word '.repeat(201) } } }])
    renderChat()
    await settle()
    expect(screen.getByText('Brief ready · 2 min read')).toBeTruthy()
    fireEvent.press(screen.getByText('✦ Read brief'))
    expect(screen.getByText('✦ Brief · 2 min read')).toBeTruthy()
  })

  it('starts a free-text reply from the sheet using the current tray pick', async () => {
    seed([{ ...layout, brief: { state: 'ready', brief: { ...askBrief, change: undefined, recommendation: undefined, author: { kind: 'agent' } } } }])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('Compact'))
    fireEvent.press(screen.getByText('✦ Read brief'))
    const sheet = within(screen.getByTestId('ask-brief-sheet'))
    expect(sheet.queryByText('What changes')).toBeNull()
    expect(sheet.queryByText('The agent recommends')).toBeNull()
    expect(sheet.getByText(/^Written by the agent · /)).toBeTruthy()
    fireEvent.press(sheet.getByText('Reply…'))
    await settle()
    expect(screen.queryByTestId('ask-brief-sheet')).toBeNull()
    expect(screen.getByPlaceholderText('Ask Claude… / for commands, @ for files').props.value).toBe('Re: Which reply layout? → Compact ')
  })

  it('drops the sheet when the ask is resolved by the daemon', async () => {
    seed([{ ...layout, brief: { state: 'ready', brief: askBrief } }])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('✦ Read brief'))
    act(() => seed([]))
    expect(screen.queryByTestId('ask-brief-sheet')).toBeNull()
    expect(screen.queryByTestId('ask-tray')).toBeNull()
  })

  it('keeps an accepted request in progress until the stream arrives and avoids duplicate writes', async () => {
    seed([layout])
    renderChat()
    await settle()
    fireEvent.press(screen.getByText('✦ Brief me'))
    await settle()
    expect(within(screen.getByTestId('ask-brief-sheet')).getByText('Writing brief…')).toBeTruthy()
    fireEvent.press(screen.getByLabelText('Dismiss brief'))
    fireEvent.press(screen.getByText('Writing brief…'))
    expect(fetcher).toHaveBeenCalledTimes(1)
    act(() => seed([{ ...layout, brief: { state: 'ready', brief: askBrief } }]))
    expect(screen.getByText('✦ Brief · 1 min read')).toBeTruthy()
  })

  it('can read offline, while picks, regeneration and requesting a new brief stay disabled', async () => {
    seed([{ ...layout, brief: { state: 'ready', brief: askBrief } }, naming])
    render(<ThemeProvider><ChatView chat={chatWithAsk()} client={fakeClient()} host={HOST} phase="idle" /></ThemeProvider>)
    await settle()
    fireEvent.press(screen.getByText('✦ Brief me'))
    fireEvent.press(screen.getByText('✦ Read brief'))
    expect(screen.getByText(askBrief.lede)).toBeTruthy()
    fireEvent.press(screen.getByLabelText('Pick Spacious'))
    fireEvent.press(screen.getByText('↻ Regenerate'))
    expect(screen.getByTestId('ask-brief-sheet')).toBeTruthy()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('uses the existing session cookie authentication for session hosts', async () => {
    seed([layout])
    const host: Host = { ...HOST, auth: { kind: 'session' } }
    render(<ThemeProvider><ChatView chat={chatWithAsk()} client={fakeClient()} host={host} phase="live" /></ThemeProvider>)
    await settle()
    fireEvent.press(screen.getByText('✦ Brief me'))
    await settle()
    expect(fetcher).toHaveBeenCalledWith(`${HOST.baseUrl}/api/ask-briefs/write`, expect.objectContaining({
      credentials: 'include', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    }))
  })
})
