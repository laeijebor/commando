import { ActionSheetIOS, Linking, StyleSheet } from 'react-native'
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import type { ChatModelOption, ChatState } from '@commando/agent-chat'

import type { Host } from '../hosts/types'
import { ThemeProvider } from '../theme'
import { ChatView } from './ChatView'
import { ChatTimeline } from './ChatTimeline'
import { chatState, fakeClient, item, session } from './testing'

const HOST: Host = { id: 'host-1', name: 'studio', baseUrl: 'http://studio:4310', auth: { kind: 'token', token: 'secret' } }

function renderChat(chat: ChatState, client = fakeClient()) {
  const view = render(
    <ThemeProvider>
      <ChatView chat={chat} client={client} host={HOST} phase="live" />
    </ThemeProvider>,
  )
  return { client, rerender: (next: ChatState) => view.rerender(<ThemeProvider><ChatView chat={next} client={client} host={HOST} phase="live" /></ThemeProvider>) }
}

async function settle(): Promise<void> {
  await act(async () => undefined)
}

describe('the phone chat view', () => {
  it.each(['codex', 'cursor', 'muse', 'future'])('uses %s presentation throughout a chat', async (provider) => {
    const name = provider === 'future' ? 'Agent' : provider.charAt(0).toUpperCase() + provider.slice(1)
    renderChat(chatState({ session: session({ provider: provider as ChatState['session']['provider'] }) }))
    await settle()
    expect(screen.getByLabelText(`Message ${name}`)).toBeTruthy()
    expect(screen.getByPlaceholderText(`Ask ${name}… / for commands, @ for files`)).toBeTruthy()
    expect(screen.getByText(`Ask ${name} anything about this folder.`)).toBeTruthy()
  })

  it('draws the conversation: messages, a collapsed work group, a thought and a plan', async () => {
    renderChat(chatState({
      items: [
        item('user_message', { text: 'Where does the HUD card get its attention line?' }),
        item('reasoning', { text: 'Looking at the registry', createdAt: 1_000, updatedAt: 15_000 }),
        item('tool', { toolUseId: 'u1', toolName: 'Read', title: 'Read /Users/me/dev/commando/src/AgentHudCard.tsx' }),
        item('tool', { toolUseId: 'u2', toolName: 'Grep', title: 'Grep answerAgentRequest' }),
        item('file_change', { toolUseId: 'u3', toolName: 'Edit', path: '/Users/me/dev/commando/src/AgentHudCard.tsx', additions: 4, deletions: 1 }),
        item('assistant_message', { text: 'From **details.attention**, set by the hook:\n\n```ts\nconst attention = details.attention ?? status.summary // a long line that scrolls\n```' }),
        item('plan', { toolUseId: 'p1', text: '# Add approvals\n\n- Deny\n- Allow once' }),
      ],
    }))
    await settle()
    expect(screen.getByText('Where does the HUD card get its attention line?')).toBeTruthy()
    expect(screen.getByText('Edited 1 file, read 1 file, searched 1 time')).toBeTruthy()
    expect(screen.getByText('details.attention')).toBeTruthy()
    // Code keeps its lines and scrolls sideways.
    const code = screen.getByTestId('chat-code-scroll')
    expect(code.props.horizontal).toBe(true)
    expect(screen.getByText(/const attention = details\.attention/)).toBeTruthy()
    expect(screen.getByText('Add approvals')).toBeTruthy()

    // Thinking now shares the desktop's collapsed activity summary.
    fireEvent.press(screen.getByText('Edited 1 file, read 1 file, searched 1 time'))
    expect(screen.getByText('Thought for 14s')).toBeTruthy()
    expect(screen.getByText('Edited src/AgentHudCard.tsx')).toBeTruthy()
  })

  it('sends when idle, queues while Claude works, and steers on request', async () => {
    const { client, rerender } = renderChat(chatState())
    await settle()
    fireEvent.changeText(screen.getByTestId('chat-input'), 'Add the buttons')
    fireEvent.press(screen.getByLabelText('Send'))
    expect(client.last('chat_send')).toMatchObject({ type: 'chat_send', paneId: '%7', text: 'Add the buttons' })
    expect(client.last('chat_send')).not.toHaveProperty('delivery')

    rerender(chatState({ session: session({ status: 'running' }) }))
    fireEvent.changeText(screen.getByTestId('chat-input'), 'and run the tests')
    fireEvent.press(screen.getByLabelText('Queue'))
    expect(client.last('chat_send')).toMatchObject({ text: 'and run the tests', delivery: 'queue' })

    fireEvent.changeText(screen.getByTestId('chat-input'), 'stop and look at this')
    fireEvent.press(screen.getByLabelText('Steer now'))
    expect(client.last('chat_send')).toMatchObject({ text: 'stop and look at this', delivery: 'steer' })
  })

  it('edits, removes and steers queued messages, and Stop brings them back', async () => {
    const queue = [{ id: 'q1', text: 'first follow-up' }, { id: 'q2', text: 'second' }]
    const { client } = renderChat(chatState({ session: session({ status: 'running', queue }) }))
    await settle()
    expect(screen.getByText('first follow-up')).toBeTruthy()
    fireEvent.press(screen.getAllByLabelText('Steer')[0]!)
    expect(client.last('chat_queue')).toMatchObject({ action: 'steer', id: 'q1' })
    fireEvent.press(screen.getAllByLabelText('Remove queued message')[1]!)
    expect(client.last('chat_queue')).toMatchObject({ action: 'remove', id: 'q2' })
    fireEvent.press(screen.getAllByLabelText('Edit queued message')[0]!)
    fireEvent.changeText(screen.getByDisplayValue('first follow-up'), 'first, edited')
    fireEvent.press(screen.getByLabelText('Save'))
    expect(client.last('chat_queue')).toMatchObject({ action: 'edit', id: 'q1', text: 'first, edited' })

    fireEvent.press(screen.getByLabelText('Stop'))
    expect(client.last('chat_interrupt')).toMatchObject({ dropQueued: ['q1', 'q2'] })
    expect(screen.getByTestId('chat-input').props.value).toBe('first follow-up\n\nsecond')
  })

  it('answers an approval inline', async () => {
    const { client } = renderChat(chatState({
      session: session({ status: 'waiting' }),
      items: [item('request', { requestId: 'req-1', requestKind: 'approval', toolName: 'Bash', title: 'Allow Bash?', detail: 'npm test -- hud', status: 'running' })],
    }))
    await settle()
    expect(screen.getByText('PERMISSION REQUEST')).toBeTruthy()
    expect(screen.getByText('npm test -- hud')).toBeTruthy()
    fireEvent.press(screen.getByText('Allow once'))
    expect(client.last('chat_answer')).toMatchObject({ chatRequestId: 'req-1', answer: { kind: 'approval', decision: 'allow' } })
  })

  it('shows why Claude asks and hides Always when Claude refuses one', async () => {
    renderChat(chatState({
      session: session({ status: 'waiting' }),
      items: [item('request', { requestId: 'req-3', requestKind: 'approval', toolName: 'Bash', title: 'Allow Bash?', detail: 'rm -f f/*', reason: 'Safety check: Dangerous rm operation', noAlwaysAllow: true, status: 'running' })],
    }))
    await settle()
    expect(screen.getByText('Safety check: Dangerous rm operation')).toBeTruthy()
    expect(screen.queryByText('Always')).toBeNull()
    expect(screen.getByText('Allow once')).toBeTruthy()
  })

  it('opens a link request, then allows it', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const url = 'https://deploy.example/login'
    const { client } = renderChat(chatState({
      session: session({ status: 'waiting' }),
      items: [item('request', { requestId: 'req-6', requestKind: 'approval', toolName: 'deploy', title: 'Open a deploy link?', detail: `Sign in to deploy\n${url}`, url, noAlwaysAllow: true, status: 'running' })],
    }))
    await settle()
    expect(screen.getByText('Sign in to deploy')).toBeTruthy()
    expect(screen.getByText(url)).toBeTruthy()
    expect(screen.queryByText('Allow once')).toBeNull()
    expect(screen.queryByText('Always')).toBeNull()
    fireEvent.press(screen.getByText('Open link'))
    expect(openURL).toHaveBeenCalledWith(url)
    expect(client.last('chat_answer')).toMatchObject({ chatRequestId: 'req-6', answer: { kind: 'approval', decision: 'allow' } })
    openURL.mockRestore()
  })

  it('answers a question inline', async () => {
    const { client } = renderChat(chatState({
      session: session({ status: 'waiting' }),
      items: [item('request', {
        requestId: 'req-2',
        requestKind: 'question',
        toolName: 'AskUserQuestion',
        title: 'Claude is asking',
        status: 'running',
        questions: [{ question: 'Which layout?', options: [{ label: 'Stacked' }, { label: 'Side by side' }], multiSelect: false }],
      })],
    }))
    await settle()
    expect(screen.getByRole('button', { name: 'Answer' })).toBeDisabled()
    fireEvent.press(screen.getByText('Side by side'))
    fireEvent.press(screen.getByRole('button', { name: 'Answer' }))
    expect(client.last('chat_answer')).toMatchObject({ chatRequestId: 'req-2', answer: { kind: 'question', answers: { 'Which layout?': 'Side by side' } } })
  })

  it('masks a secret question and sends it exactly as typed', async () => {
    const { client } = renderChat(chatState({
      session: session({ provider: 'codex', status: 'waiting' }),
      items: [item('request', {
        requestId: 'req-4', requestKind: 'question', toolName: 'request_user_input', title: '', status: 'running',
        questions: [{ question: 'API key?', options: [], multiSelect: false, secret: true }],
      })],
    }))
    await settle()
    const input = screen.getByLabelText('Type an answer to: API key?')
    expect(input.props.secureTextEntry).toBe(true)
    expect(input.props.autoCorrect).toBe(false)
    fireEvent.changeText(input, ' sk-1 ')
    fireEvent.press(screen.getByRole('button', { name: 'Answer' }))
    expect(client.last('chat_answer')).toMatchObject({ chatRequestId: 'req-4', answer: { kind: 'question', answers: { 'API key?': ' sk-1 ' } } })
  })

  it('offers no typed answer for an option-only question, and lets an optional one stay blank', async () => {
    const { client } = renderChat(chatState({
      session: session({ provider: 'codex', status: 'waiting' }),
      items: [item('request', {
        requestId: 'req-5', requestKind: 'question', toolName: 'deploy', title: 'deploy is asking', status: 'running',
        questions: [
          { question: 'Environment?', options: [{ label: 'Staging' }, { label: 'Production' }], multiSelect: false, optionsOnly: true },
          { question: 'Regions', options: [{ label: 'EU' }, { label: 'US' }], multiSelect: true, optionsOnly: true, optional: true },
        ],
      })],
    }))
    await settle()
    expect(screen.queryByPlaceholderText('Or type an answer')).toBeNull()
    expect(screen.getByRole('button', { name: 'Answer' })).toBeDisabled()
    fireEvent.press(screen.getByText('Staging'))
    fireEvent.press(screen.getByRole('button', { name: 'Answer' }))
    expect(client.last('chat_answer')).toMatchObject({ chatRequestId: 'req-5', answer: { kind: 'question', answers: { 'Environment?': 'Staging', Regions: '' } } })
  })

  it('opens the / menu and puts the picked command in the draft', async () => {
    renderChat(chatState({ commands: [{ name: 'compact', description: 'Compact the conversation', kind: 'command' }, { name: 'review', description: 'Review a PR', kind: 'skill' }] }))
    await settle()
    const input = screen.getByTestId('chat-input')
    fireEvent.changeText(input, '/rev')
    fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 4, end: 4 } } })
    fireEvent.press(screen.getByText('/review'))
    expect(screen.getByTestId('chat-input').props.value).toBe('/review ')
  })

  it('searches files for @ and inserts the mention', async () => {
    jest.useFakeTimers()
    const { client } = renderChat(chatState())
    await settle()
    const input = screen.getByTestId('chat-input')
    fireEvent.changeText(input, 'look at @src/Ag')
    fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 15, end: 15 } } })
    await act(async () => { jest.advanceTimersByTime(100) })
    const search = client.last('chat_file_search')
    expect(search).toMatchObject({ query: 'src/Ag' })
    await act(async () => {
      client.emit({ type: 'chat_file_search_result', paneId: '%7', requestId: search!.requestId, entries: [{ path: 'src/AgentHudCard.tsx', kind: 'file' }], truncated: false })
    })
    fireEvent.press(screen.getByText('src/AgentHudCard.tsx'))
    expect(screen.getByTestId('chat-input').props.value).toBe('look at @src/AgentHudCard.tsx ')
    jest.useRealTimers()
  })

  it('puts a refused send back in the draft with the reason', async () => {
    const { client } = renderChat(chatState())
    await settle()
    fireEvent.changeText(screen.getByTestId('chat-input'), 'hello')
    fireEvent.press(screen.getByLabelText('Send'))
    await act(async () => {
      client.emit({ type: 'error', code: 'chat_unavailable', message: 'No agent host is connected for this pane', requestId: client.last('chat_send')!.requestId })
    })
    expect(screen.getByText('No agent host is connected for this pane')).toBeTruthy()
    expect(screen.getByTestId('chat-input').props.value).toBe('hello')
  })

  it('switches the permission mode from its native menu', async () => {
    const sheet = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation((options, callback) => {
      callback(options.options.findIndex((option) => option === 'Plan mode'))
    })
    const { client } = renderChat(chatState())
    await settle()
    await act(async () => { fireEvent.press(screen.getByLabelText('Permissions: Ask before edits')) })
    expect(sheet.mock.calls[0]![0].options).toEqual(['✓ Ask before edits', 'Accept edits', 'Plan mode', 'Cancel'])
    expect(client.last('chat_configure')).toMatchObject({ settings: { permissionMode: 'plan' } })
    sheet.mockRestore()
  })

  it('shows Cursor settings pills including fast mode toggle and Cursor permission options', async () => {
    const sheet = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation((options, callback) => {
      callback(options.options.findIndex((option) => option === 'Auto-review'))
    })
    const cursorModels: ChatModelOption[] = [
      { value: 'claude-4.5-sonnet', displayName: 'Sonnet 4.5', resolvedModel: 'claude-4.5-sonnet', efforts: ['low', 'medium', 'high'], supportsFast: true },
      { value: 'gpt-5', displayName: 'GPT-5', resolvedModel: 'gpt-5' },
    ]
    const { client, rerender } = renderChat(chatState({
      session: session({
        provider: 'cursor',
        permissionMode: 'default',
        models: [...cursorModels],
        model: 'claude-4.5-sonnet',
        selectedModel: 'claude-4.5-sonnet',
        effort: 'medium',
      }),
    }))
    await settle()

    expect(screen.getByLabelText('Model: Sonnet 4.5')).toBeTruthy()
    expect(screen.getByLabelText('Effort: Medium')).toBeTruthy()
    const fastOff = screen.getByLabelText('Fast mode: Fast off')
    expect(fastOff.props.accessibilityState).toMatchObject({ checked: false })
    fireEvent.press(fastOff)
    expect(client.last('chat_configure')).toMatchObject({ settings: { fast: true } })

    rerender(chatState({
      session: session({
        provider: 'cursor',
        permissionMode: 'default',
        models: [...cursorModels],
        model: 'claude-4.5-sonnet',
        selectedModel: 'claude-4.5-sonnet',
        effort: 'medium',
        fast: true,
      }),
    }))
    const fastOn = screen.getByLabelText('Fast mode: ⚡ Fast')
    expect(fastOn.props.accessibilityState).toMatchObject({ checked: true })
    fireEvent.press(fastOn)
    expect(client.last('chat_configure')).toMatchObject({ settings: { fast: false } })

    await act(async () => { fireEvent.press(screen.getByLabelText('Permissions: Sandboxed')) })
    expect(sheet.mock.calls[0]![0].options).toEqual(['Full access', '✓ Sandboxed', 'Auto-review', 'Plan', 'Cancel'])
    expect(client.last('chat_configure')).toMatchObject({ settings: { permissionMode: 'auto' } })
    sheet.mockRestore()

    // Models without supportsFast hide the fast toggle.
    rerender(chatState({
      session: session({
        provider: 'cursor',
        permissionMode: 'default',
        models: [...cursorModels],
        model: 'gpt-5',
        selectedModel: 'gpt-5',
      }),
    }))
    expect(screen.queryByLabelText(/^Fast mode:/)).toBeNull()
  })

  it('shows the Cursor login banner when login is required and sends /login', async () => {
    const { client, rerender } = renderChat(chatState({
      session: session({ provider: 'cursor', login: { state: 'required' } }),
    }))
    await settle()
    expect(screen.getByTestId('cursor-login-banner')).toBeTruthy()
    expect(screen.getByText('Cursor needs you to log in.')).toBeTruthy()
    fireEvent.press(screen.getByRole('button', { name: 'Log in to Cursor' }))
    expect(client.last('chat_send')).toMatchObject({ paneId: '%7', text: '/login' })

    // Custom reason and disconnected state disable the button.
    rerender(chatState({
      hostConnected: false,
      session: session({ provider: 'cursor', login: { state: 'required', reason: 'Session expired' } }),
    }))
    expect(screen.getByText('Session expired')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Log in to Cursor' })).toBeDisabled()
  })

  it('shows pending Cursor login actions, opens safe https URLs, and cancels login', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
    const { client, rerender } = renderChat(chatState({
      session: session({
        provider: 'cursor',
        login: { state: 'pending', url: 'https://cursor.com/login?code=abc' },
      }),
    }))
    await settle()
    expect(screen.getByText('Finish logging in to Cursor in your browser.')).toBeTruthy()
    fireEvent.press(screen.getByRole('button', { name: 'Open login page' }))
    expect(openURL).toHaveBeenCalledWith('https://cursor.com/login?code=abc')

    fireEvent.press(screen.getByRole('button', { name: 'Cancel' }))
    expect(client.last('chat_send')).toMatchObject({ paneId: '%7', text: '/login cancel' })

    // Unsafe non-https URLs must not offer the open button.
    rerender(chatState({
      session: session({
        provider: 'cursor',
        login: { state: 'pending', url: 'http://cursor.com/login' },
      }),
    }))
    expect(screen.queryByRole('button', { name: 'Open login page' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()

    rerender(chatState({
      hostConnected: false,
      session: session({
        provider: 'cursor',
        login: { state: 'pending', url: 'javascript:alert(1)' },
      }),
    }))
    expect(screen.queryByRole('button', { name: 'Open login page' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    openURL.mockRestore()
  })
})

it('bounds the list viewport and keeps the composer dock below it in the same flex column', async () => {
  renderChat(chatState({ items: [item('user_message', { text: 'Keep the latest reply visible' }), item('assistant_message', { text: 'A reply inside the viewport.' })] }))
  await settle()
  const root = screen.getByTestId('chat-view')
  const viewport = screen.getByTestId('chat-timeline-viewport')
  const list = screen.getByTestId('chat-timeline')
  const dock = screen.getByTestId('chat-composer-dock')
  expect(root).toHaveStyle({ flex: 1, height: 0, minHeight: 0 })
  expect(viewport).toHaveStyle({ flex: 1, height: 0, minHeight: 0 })
  expect(list).toHaveStyle({ flex: 1, height: 0, minHeight: 0 })
  expect(dock).toHaveStyle({ flexShrink: 0 })
  expect(StyleSheet.flatten(list.props.contentContainerStyle).flexGrow).toBeUndefined()
  const hostParent = (node: ReturnType<typeof screen.getByTestId>) => {
    let parent = node.parent
    while (parent && typeof parent.type !== 'string') parent = parent.parent
    return parent
  }
  expect(hostParent(viewport)).toBe(root)
  expect(hostParent(dock)).toBe(root)
  const children = root.props.children as { type?: unknown; props?: { testID?: string } }[]
  const timelineIndex = children.findIndex((child) => child?.type === ChatTimeline)
  const dockIndex = children.findIndex((child) => child?.props?.testID === 'chat-composer-dock')
  expect(timelineIndex).toBeGreaterThanOrEqual(0)
  expect(dockIndex).toBeGreaterThan(timelineIndex)
})

describe('a reconnect under a draft', () => {
  function renderPhase(chat: ChatState, phase: 'live' | 'reconnecting') {
    return <ThemeProvider><ChatView chat={chat} client={fakeClient()} host={HOST} phase={phase} /></ThemeProvider>
  }

  it('keeps the same editable field and the draft, and stays quiet when it is quick', async () => {
    const client = fakeClient()
    const view = render(<ThemeProvider><ChatView chat={chatState()} client={client} host={HOST} phase="live" /></ThemeProvider>)
    await settle()
    const field = screen.getByTestId('chat-input')
    fireEvent.changeText(field, 'Half a thought about the')

    jest.useFakeTimers()
    try {
      // The socket drops; the daemon's reconnect snapshot then replaces the chat object.
      view.rerender(<ThemeProvider><ChatView chat={chatState()} client={client} host={HOST} phase="reconnecting" /></ThemeProvider>)
      expect(screen.getByTestId('chat-input')).toBe(field)
      expect(field.props.editable).not.toBe(false)
      expect(screen.queryByText(/Reconnecting to Commando/)).toBeNull()
      act(() => { jest.advanceTimersByTime(1_000) })
      view.rerender(<ThemeProvider><ChatView chat={chatState()} client={client} host={HOST} phase="live" /></ThemeProvider>)
    } finally {
      jest.useRealTimers()
    }

    // Same host instance: the field was never unmounted or remounted, so iOS
    // never resigned it, and it was never read-only, so the keyboard stayed up.
    expect(screen.getByTestId('chat-input')).toBe(field)
    expect(field.props.editable).not.toBe(false)
    expect(field.props.value).toBe('Half a thought about the')
    expect(screen.queryByText(/Reconnecting to Commando/)).toBeNull()
  })

  it('says it is reconnecting after a grace period, still taking typing but not sends', async () => {
    jest.useFakeTimers()
    try {
      const view = render(renderPhase(chatState(), 'live'))
      fireEvent.changeText(screen.getByTestId('chat-input'), 'Draft')
      view.rerender(renderPhase(chatState(), 'reconnecting'))
      act(() => { jest.advanceTimersByTime(2_000) })
      expect(screen.getByText(/Reconnecting to Commando/)).toBeTruthy()
      const field = screen.getByTestId('chat-input')
      expect(field.props.editable).not.toBe(false)
      fireEvent.changeText(field, 'Draft, still typing')
      expect(screen.getByTestId('chat-input').props.value).toBe('Draft, still typing')
      expect(screen.getByLabelText('Send')).toBeDisabled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('offers the history the daemon left out, and asks for it', async () => {
    const client = fakeClient()
    render(<ThemeProvider><ChatView chat={chatState({ omittedItems: 120, items: [item('user_message', { text: 'Latest' })] })} client={client} host={HOST} phase="live" /></ThemeProvider>)
    await settle()
    fireEvent.press(screen.getByLabelText('Load 120 earlier items'))
    expect(client.last('chat_history')).toMatchObject({ type: 'chat_history', paneId: '%7' })
  })
})

describe('generative UI in the phone chat', () => {
  const choice = '```commando-ui\n{"component":"choice","prompt":"Archive storage","options":["SQLite","JSON files"]}\n```'

  it('sends a commando-ui answer as a chat message, queued while the agent works', async () => {
    const { client } = renderChat(chatState({
      session: session({ status: 'running' }),
      items: [item('assistant_message', { id: 'a1', text: choice })],
    }))
    await settle()
    await act(async () => fireEvent.press(screen.getByText('JSON files')))
    expect(client.last('chat_send')).toMatchObject({ type: 'chat_send', paneId: '%7', text: 'Archive storage: JSON files', delivery: 'queue' })
    expect(screen.getByText('Sent · JSON files')).toBeTruthy()
  })

  it('steers a commando-ui answer into a running Codex turn', async () => {
    const { client } = renderChat(chatState({
      session: session({ provider: 'codex', status: 'running' }),
      items: [item('assistant_message', { id: 'a1', text: choice })],
    }))
    await settle()
    await act(async () => fireEvent.press(screen.getByText('JSON files')))
    expect(client.last('chat_send')).toMatchObject({ text: 'Archive storage: JSON files', delivery: 'steer' })
  })

  it('sends straight away when the agent is idle, and takes no answers while the host is away', async () => {
    const { client, rerender } = renderChat(chatState({ items: [item('assistant_message', { id: 'a1', text: choice })] }))
    await settle()
    await act(async () => fireEvent.press(screen.getByText('SQLite')))
    expect(client.last('chat_send')).toMatchObject({ text: 'Archive storage: SQLite' })
    expect(client.last('chat_send')).not.toHaveProperty('delivery')
    rerender(chatState({ hostConnected: false, items: [item('assistant_message', { id: 'a2', text: choice })] }))
    await settle()
    expect(screen.getByRole('button', { name: 'JSON files' })).toBeDisabled()
  })

  it('opens a reply’s file as a tile on the Mac through the pane’s resource route, and says so under the reply', async () => {
    const sheet = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation((_options, callback) => callback(0))
    const fetcher = jest.fn(async (_url: unknown, _init: unknown) => new Response(JSON.stringify({ ok: true, performed: 'tile', webPaneId: 'w1' }), { status: 200 }))
    globalThis.fetch = fetcher as unknown as typeof fetch
    renderChat(chatState({
      items: [item('assistant_message', { id: 'a1', text: 'Mock-up: `docs/mock.html`', resources: [{ ref: 'docs/mock.html', path: '/Users/me/dev/commando/docs/mock.html', kind: 'file' }] })],
    }))
    await settle()
    await act(async () => fireEvent.press(screen.getByTestId('chat-resource-chip')))
    await settle()
    expect(sheet.mock.calls[0]![0].options).toEqual(['Open as tile on Mac', 'Copy path', 'Cancel'])
    expect(fetcher).toHaveBeenCalledWith('http://studio:4310/api/pane-management/panes/%257/resource', expect.objectContaining({ method: 'POST', body: JSON.stringify({ path: '/Users/me/dev/commando/docs/mock.html', action: 'tile' }) }))
    expect(screen.getByTestId('chat-reply-notice')).toHaveTextContent('Opened as a tile on your Mac')
    sheet.mockRestore()
  })

  it('shows the state of a PR the pane is linked to', async () => {
    const fetcher = jest.fn(async (url: unknown) => String(url).includes('/api/prs/pane')
      ? new Response(JSON.stringify({ list: { targetId: '%7', totalCount: 1, truncated: false, fetchedAt: 1, pullRequests: [{ repo: 'leo/commando', number: 142, title: 'Owner auth', url: 'https://github.com/leo/commando/pull/142', state: 'open', isDraft: true, createdAt: '', updatedAt: '' }] } }), { status: 200 })
      : new Response('{}', { status: 200 }))
    globalThis.fetch = fetcher as unknown as typeof fetch
    renderChat(chatState({ items: [item('assistant_message', { id: 'a1', text: 'Opened https://github.com/leo/commando/pull/142' })] }))
    await settle()
    await settle()
    expect(screen.getByTestId('chat-rich-link').props.accessibilityLabel).toBe('leo/commando#142, Owner auth, Draft')
  })
})
