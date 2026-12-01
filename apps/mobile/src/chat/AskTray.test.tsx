import { FlatList } from 'react-native'
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import type { SessionAsk, SessionBrief } from '@commando/protocol'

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
