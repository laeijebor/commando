import { act, render, screen } from '@testing-library/react-native'

import type { Host } from '../hosts/types'
import { ThemeProvider } from '../theme'
import { ChatView } from './ChatView'
import { chatState, fakeClient, item } from './testing'

// One reply's Markdown throws, as a renderer bug or unexpected daemon data would; the commando-ui renderer throws too.
jest.mock('./Markdown', () => {
  const actual = jest.requireActual('./Markdown')
  return {
    ...actual,
    Markdown: (props: { text: string }) => {
      if (props.text.includes('BOOM')) throw new Error('renderer bug')
      return <actual.Markdown {...props} />
    },
  }
})
jest.mock('./CommandoUi', () => ({
  CommandoUiFence: () => { throw new Error('block bug') },
}))

const HOST: Host = { id: 'host-boundary', name: 'studio', baseUrl: 'http://studio:4310', auth: { kind: 'token', token: 'secret' } }

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

it('replaces a reply that fails to draw with its text, and keeps the rest of the chat and the composer', async () => {
  render(
    <ThemeProvider>
      <ChatView
        chat={chatState({ items: [
          item('user_message', { text: 'Show me' }),
          item('assistant_message', { text: 'BOOM: this reply breaks its renderer' }),
          item('assistant_message', { text: 'This reply **draws** fine' }),
        ] })}
        client={fakeClient()}
        host={HOST}
        phase="live"
      />
    </ThemeProvider>,
  )
  await act(async () => undefined)
  expect(screen.getByText('BOOM: this reply breaks its renderer')).toBeTruthy()
  expect(screen.getByText('draws')).toBeTruthy()
  expect(screen.getByText('Show me')).toBeTruthy()
  expect(screen.getByTestId('chat-input')).toBeTruthy()
  expect(console.warn).toHaveBeenCalledWith('A reply failed to render; showing its text instead.', expect.any(Error), expect.anything())
})

it('shows a block that fails to draw as its source, and the reply around it', async () => {
  render(
    <ThemeProvider>
      <ChatView
        chat={chatState({ items: [item('assistant_message', { text: 'Pick one:\n\n```commando-ui\n{"component":"choice","prompt":"Storage","options":["A","B"]}\n```\n\nThanks.' })] })}
        client={fakeClient()}
        host={HOST}
        phase="live"
      />
    </ThemeProvider>,
  )
  await act(async () => undefined)
  expect(screen.getByText('Pick one:')).toBeTruthy()
  expect(screen.getByLabelText('commando-ui code')).toBeTruthy()
  expect(screen.getByText('Thanks.')).toBeTruthy()
  expect(screen.getByTestId('chat-input')).toBeTruthy()
})
