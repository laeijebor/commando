import { act, fireEvent, render, screen } from '@testing-library/react-native'

import type { TurnRecord } from '@commando/turn-recap'

import { EMPTY_HOST_STATE } from '../daemon/state'
import { useDaemonStore } from '../daemon/store'
import type { Host } from '../hosts/types'
import { SNAPSHOT } from '../testing/fixtures'
import { ThemeProvider } from '../theme'
import { ChatView } from './ChatView'
import { chatState, fakeClient, item, session } from './testing'

const mockPush = jest.fn()
jest.mock('expo-router', () => ({ router: { push: (...args: unknown[]) => mockPush(...args) } }))

const HOST: Host = { id: 'host-cards', name: 'studio', baseUrl: 'http://studio:4310', auth: { kind: 'token', token: 'secret' } }
const PANE = '%14'

function record(fields: Partial<TurnRecord> & Pick<TurnRecord, 'turnKey' | 'outcome' | 'endedAt'>): TurnRecord {
  return { targetId: PANE, paneId: PANE, outcomeSource: 'model', kind: 'done', agentSession: { provider: 'claude', id: 'session-abc123' }, ...fields }
}

function renderChat(records: TurnRecord[], items = defaultItems()) {
  useDaemonStore.setState({ byHost: { [HOST.id]: { ...EMPTY_HOST_STATE, phase: 'live', snapshot: SNAPSHOT, turnRecords: { [PANE]: records } } } })
  const chat = chatState({ paneId: PANE, session: session({ paneId: PANE, sessionId: 'session-abc123', cwd: '/repo' }), items })
  render(<ThemeProvider><ChatView chat={chat} client={fakeClient()} host={HOST} phase="live" /></ThemeProvider>)
}

function defaultItems() {
  return [
    item('user_message', { text: 'Fix the login', turnId: 'turn-1', createdAt: 1_000 }),
    item('assistant_message', { text: 'Fixed the login redirect.', turnId: 'turn-1', createdAt: 1_100 }),
    item('user_message', { text: 'Now the tests', turnId: 'turn-2', createdAt: 2_000 }),
    item('assistant_message', { text: 'Running them now…', turnId: 'turn-2', createdAt: 2_100, status: 'running' }),
  ]
}

const settle = () => act(async () => undefined)

beforeEach(() => {
  mockPush.mockReset()
  useDaemonStore.setState({ byHost: {} })
})

describe('turn cards in the chat', () => {
  it('puts a card after a finished turn and none after the turn still running', async () => {
    renderChat([record({ turnKey: 'k1', turnId: 'turn-1', outcome: 'Login redirect fixed', endedAt: 1_500, startedAt: 1_000, tools: 3 })])
    await settle()
    expect(screen.getAllByTestId('turn-card')).toHaveLength(1)
    expect(screen.getByText('Login redirect fixed')).toBeTruthy()
    expect(screen.getByText('1s · 3 tools')).toBeTruthy()
  })

  it('merges the records of a turn the agent finished twice, and skips other conversations', async () => {
    renderChat([
      record({ turnKey: 'k1', turnId: 'turn-1', outcome: 'First pass', endedAt: 1_200, files: { count: 1, additions: 2, deletions: 1, paths: [{ path: 'src/a.ts', additions: 2, deletions: 1 }] } }),
      record({ turnKey: 'k2', turnId: 'turn-1', outcome: 'Login redirect fixed', endedAt: 1_400, files: { count: 1, additions: 5, deletions: 0, paths: [{ path: 'src/a.ts', additions: 5, deletions: 0 }] } }),
      record({ turnKey: 'k3', turnId: 'turn-1', outcome: 'From another conversation', endedAt: 1_450, agentSession: { provider: 'claude', id: 'other-session' } }),
    ])
    await settle()
    expect(screen.getAllByTestId('turn-card')).toHaveLength(1)
    expect(screen.getByText('Login redirect fixed')).toBeTruthy()
    expect(screen.queryByText('From another conversation')).toBeNull()
    expect(screen.getByLabelText('1 file, 7 added, 1 removed')).toBeTruthy()
  })

  it('lists the files it changed on tap, and opens a PR chip in the phone PR view', async () => {
    renderChat([record({
      turnKey: 'k1', turnId: 'turn-1', outcome: 'Login redirect fixed', endedAt: 1_500,
      files: { count: 3, additions: 9, deletions: 2, paths: [{ path: '/repo/src/auth/login.ts', additions: 7, deletions: 2 }, { path: 'src/auth/login.test.ts', additions: 2, deletions: 0 }] },
      prs: [{ repo: 'leo/commando', number: 42, relation: 'created' }],
      checks: [{ label: 'tests', status: 'passed' }],
      tiles: [{ id: 'gone-tile', title: 'Login preview', kind: 'page' }],
    })])
    await settle()
    expect(screen.queryByTestId('turn-card-files')).toBeNull()
    fireEvent.press(screen.getByLabelText('Done: Login redirect fixed'))
    expect(screen.getByText('src/auth/login.ts')).toBeTruthy()
    expect(screen.getByText('src/auth/login.test.ts')).toBeTruthy()
    expect(screen.getByText('1 more file')).toBeTruthy()
    expect(screen.getByText('tests ✓')).toBeTruthy()
    fireEvent.press(screen.getByLabelText('leo/commando#42 opened'))
    expect(mockPush).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/(host)/[hostId]/pr/[number]', params: expect.objectContaining({ number: '42', repo: 'leo/commando' }) }))
    // A tile the phone has no tab for is not a button.
    expect(screen.getByLabelText('Login preview').props.accessibilityRole).toBeUndefined()
  })

  it('places a record without a turn id by when it ended', async () => {
    renderChat([record({ turnKey: 'k1', outcome: 'Placed by time', endedAt: 1_900 })])
    await settle()
    expect(screen.getByText('Placed by time')).toBeTruthy()
  })
})
