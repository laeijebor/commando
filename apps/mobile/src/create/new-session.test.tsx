import { ActionSheetIOS } from 'react-native'
import * as SecureStore from 'expo-secure-store'
import type { CreateTmuxSessionRequest, ModelCatalogs } from '@commando/tmux-create'
import { TmuxAgentLaunchCompatibilityError } from '@commando/tmux-create'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'
import NewSessionScreen from '../../app/(host)/[hostId]/new-session'
import { useHostsStore } from '../hosts/store'
import { ThemeProvider } from '../theme'
import { createTmuxSession, dismissSessionCreation, fetchClaudeProfiles, fetchCursorCloudEnvironments, fetchModelCatalogs, fetchRepoInfo, runInPane, startSessionCreation, suggestSessionName } from '../daemon/paneApi'
import { whenSessionCreated } from '../daemon/sessionCreations'
import { toggleMutedSession } from '../notifications'
import { LAUNCH_KEY, loadDirectoryHistory, rememberDirectory } from './prefs'

const mockRouter = { replace: jest.fn(), back: jest.fn() }
let mockParams: Record<string, string> = { hostId: 'host-1' }
let mockFocused = true
jest.mock('expo-router', () => ({ useLocalSearchParams: () => mockParams, useRouter: () => mockRouter, useIsFocused: () => mockFocused }))
let mockSnapshot: unknown = null
jest.mock('../daemon/useDaemonConnection', () => ({ useDaemonConnection: () => ({ snapshot: mockSnapshot }) }))
jest.mock('../daemon/sessionCreations', () => ({ whenSessionCreated: jest.fn() }))
// `createTmuxSession` stands for the daemon's create: by default it finishes quickly, as a done creation.
jest.mock('../daemon/paneApi', () => ({ createTmuxSession: jest.fn(), startSessionCreation: jest.fn(), dismissSessionCreation: jest.fn(async () => undefined), fetchClaudeProfiles: jest.fn(async () => []), fetchModelCatalogs: jest.fn(async () => ({})), fetchRepoInfo: jest.fn(async () => ({ isRepo: false })), runInPane: jest.fn(), fetchCursorCloudEnvironments: jest.fn(), suggestSessionName: jest.fn() }))
jest.mock('./prefs', () => ({
  ...jest.requireActual('./prefs'),
  loadDirectoryHistory: jest.fn(async () => []),
  loadPrepareCommands: async () => ({}),
  rememberDirectory: jest.fn(async () => []),
  rememberPrepareCommand: jest.fn(),
}))
const mockSetRules = jest.fn(async () => undefined)
jest.mock('../notifications', () => ({ usePushStore: { getState: () => ({ rules: { mutedSessions: [] }, setRules: mockSetRules }) }, toggleMutedSession: jest.fn() }))
jest.mock('../chat/clipboard', () => ({ ...jest.requireActual('../chat/clipboard'), useClipboardImage: () => ({ available: false, recheck: jest.fn(), dismiss: jest.fn() }) }))
const mockImageRef = { id: `${'e'.repeat(64)}.png`, name: 'shot.png' }
jest.mock('../chat/images', () => ({
  ...jest.requireActual('../chat/images'),
  pickImages: jest.fn(async () => [{ uri: 'file:///shot.png', name: 'shot.png', type: 'image/png', width: 800, height: 600, size: 1000 }]),
  prepareImage: jest.fn(async (image: { uri: string; name: string; type: string }) => ({ ok: true, image })),
  uploadChatImage: jest.fn(async () => mockImageRef),
}))

const created = { kind: 'session', sessionId: '$1', sessionName: 'cursor', windowId: '@1', windowIndex: 0, windowName: 'agent', paneId: '%7', paneIndex: 0, panePath: '/tmp' }
const store = (SecureStore as unknown as { __store: Map<string, string> }).__store

beforeEach(() => {
  jest.clearAllMocks()
  jest.restoreAllMocks()
  store.clear()
  mockParams = { hostId: 'host-1' }
  mockSnapshot = null
  mockFocused = true
  ;(loadDirectoryHistory as jest.Mock).mockResolvedValue([])
  ;(createTmuxSession as jest.Mock).mockImplementation(async (_host: unknown, input: CreateTmuxSessionRequest) => ({ created, ...(input.agent ? { agentLaunch: { version: 1, provider: input.agent.provider, paneId: created.paneId, mode: 'interactive-pty', state: 'initiated' } } : {}) }))
  ;(startSessionCreation as jest.Mock).mockImplementation(async (host: unknown, input: CreateTmuxSessionRequest) => ({ id: 'c1', name: input.name, cwd: input.cwd ?? '', stage: 'done', startedAt: 0, result: await (createTmuxSession as jest.Mock)(host, input) }))
  ;(rememberDirectory as jest.Mock).mockResolvedValue([])
  ;(fetchClaudeProfiles as jest.Mock).mockResolvedValue([])
  ;(fetchModelCatalogs as jest.Mock).mockResolvedValue({})
  ;(fetchRepoInfo as jest.Mock).mockResolvedValue({ isRepo: false })
  useHostsStore.setState({ hosts: [{ id: 'host-1', name: 'studio', baseUrl: 'http://localhost:4310', auth: { kind: 'token', token: 'fixture' } }], hydrated: true })
})

/** Answers the next action sheets with the option labelled `label` (a ✓ marks the current one). */
function answerSheets(...labels: string[]): jest.SpyInstance {
  const queue = [...labels]
  return jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation((options, callback) => {
    const label = queue.shift()
    const index = options.options.findIndex((option) => option.replace(/^✓ /u, '') === label)
    callback(index === -1 ? options.cancelButtonIndex ?? options.options.length - 1 : index)
  })
}

async function openScreen(name = 'cursor') {
  render(<ThemeProvider><NewSessionScreen /></ThemeProvider>)
  await act(async () => undefined)
  fireEvent.changeText(screen.getByLabelText('Name'), name)
}

/** Opens a "Start with" row and picks from its sheet; a profile follows its agent, as "Claude chat, Personal". */
async function pick(row: string, option: string) {
  fireEvent.press(screen.getByRole('button', { name: row }))
  await act(async () => { fireEvent.press(screen.getByRole('radio', { name: option })) })
}

function expectRow(row: string, value: string) {
  expect(screen.getByRole('button', { name: row }).props.accessibilityValue).toEqual({ text: value })
}

async function rerender() {
  screen.rerender(<ThemeProvider><NewSessionScreen /></ThemeProvider>)
  await act(async () => undefined)
}

/** The check of a new directory waits for typing to pause. */
async function repoChecked() {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Create' }).props.accessibilityState.disabled).toBe(false))
}

async function create() {
  await act(async () => { fireEvent.press(screen.getByRole('button', { name: 'Create' })) })
}

function lastRequest(): CreateTmuxSessionRequest {
  return (createTmuxSession as jest.Mock).mock.calls.at(-1)[1] as CreateTmuxSessionRequest
}

it('defaults to Claude chat and creates Cursor with one interactive request, navigating to its reported pane', async () => {
  await openScreen()
  expectRow('Agent', 'Claude chat')
  await pick('Agent', 'Cursor')
  const prompt = "Leo's spec\n$HOME `whoami`"
  fireEvent.changeText(screen.getByLabelText('Opening prompt'), prompt)
  await create()
  expect(createTmuxSession).toHaveBeenCalledTimes(1)
  expect(createTmuxSession).toHaveBeenCalledWith(expect.any(Object), { name: 'cursor', agent: { provider: 'cursor', prompt } })
  expect(runInPane).not.toHaveBeenCalled()
  expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/(host)/[hostId]/pane/[paneId]', params: { hostId: 'host-1', paneId: '~7' } })
})

it('resets the form after a create, so the next visit is not stuck on a spinner', async () => {
  await openScreen()
  fireEvent.changeText(screen.getByLabelText('Opening prompt'), 'Do the thing')
  await create()
  expect(mockRouter.replace).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('Name').props.value).toBe('')
  expect(screen.getByLabelText('Opening prompt').props.value).toBe('')
  // Ready again once a name is typed: no spinner, no "Open session" left over.
  fireEvent.changeText(screen.getByLabelText('Name'), 'next')
  expect(screen.getByRole('button', { name: 'Create' }).props.accessibilityState.disabled).toBe(false)
})

it('leaves for the chat list while a slow worktree checkout runs, and sets the push rule once it is done', async () => {
  ;(startSessionCreation as jest.Mock).mockResolvedValue({ id: 'c1', name: 'cursor', cwd: '', stage: 'checking-out', percent: 3, startedAt: 0 })
  await openScreen()
  fireEvent.press(screen.getByRole('switch', { name: 'Notify me when it needs input or finishes' }))
  await create()
  expect(mockRouter.back).toHaveBeenCalledTimes(1)
  expect(mockRouter.replace).not.toHaveBeenCalled()
  expect(rememberDirectory).toHaveBeenCalled()
  expect(screen.getByLabelText('Name').props.value).toBe('')
  expect(whenSessionCreated).toHaveBeenCalledWith('host-1', 'c1', expect.any(Function))
  expect(toggleMutedSession).not.toHaveBeenCalled()
  const finish = (whenSessionCreated as jest.Mock).mock.calls[0][2] as (result: { created: typeof created }) => Promise<void>
  await finish({ created: { ...created, sessionName: 'cursor-2' } })
  expect(toggleMutedSession).toHaveBeenCalledWith({ mutedSessions: [] }, 'cursor-2')
  expect(mockSetRules).toHaveBeenCalledTimes(1)
  expect(dismissSessionCreation).toHaveBeenCalledWith(expect.objectContaining({ id: 'host-1' }), 'c1')
})

it('keeps the form and shows creation errors without detached launch or navigation', async () => {
  ;(createTmuxSession as jest.Mock).mockRejectedValue(new Error('Cannot start agent: executable not found'))
  await openScreen()
  await pick('Agent', 'Cursor')
  await create()
  expect(screen.getByText('Cannot start agent: executable not found')).toBeTruthy()
  expect(runInPane).not.toHaveBeenCalled()
  expect(mockRouter.replace).not.toHaveBeenCalled()
})

it('offers the already created pane after a preferences error without creating twice', async () => {
  ;(rememberDirectory as jest.Mock).mockRejectedValue(new Error('Storage unavailable'))
  await openScreen()
  await create()
  expect(screen.getByText(/Session cursor was created, but preferences could not be saved/)).toBeTruthy()
  await act(async () => { fireEvent.press(screen.getByRole('button', { name: 'Open session' })) })
  expect(createTmuxSession).toHaveBeenCalledTimes(1)
  expect(mockRouter.replace).toHaveBeenCalledWith(expect.objectContaining({ params: { hostId: 'host-1', paneId: '~7' } }))
})

it.each(['old-host', 'wrong-provider', 'api-error'])('preserves and opens the created target after %s without silently claiming launch or creating twice', async (scenario) => {
  if (scenario === 'old-host') (createTmuxSession as jest.Mock).mockResolvedValue({ created })
  else if (scenario === 'api-error') (createTmuxSession as jest.Mock).mockRejectedValue(new TmuxAgentLaunchCompatibilityError({ created: { ...created, kind: 'session' } }, 'cursor'))
  else (createTmuxSession as jest.Mock).mockResolvedValue({ created, agentLaunch: { version: 1, provider: 'claude', paneId: created.paneId, mode: 'interactive-pty', state: 'initiated' } })
  await openScreen()
  await pick('Agent', 'Cursor')
  await create()
  expect(screen.getByText(/daemon did not confirm the requested Cursor interactive launch/)).toBeTruthy()
  expect(mockRouter.replace).not.toHaveBeenCalled()
  expect(rememberDirectory).not.toHaveBeenCalled()
  expect(runInPane).not.toHaveBeenCalled()
  fireEvent.changeText(screen.getByLabelText('Name'), '')
  await act(async () => { fireEvent.press(screen.getByRole('button', { name: 'Open session' })) })
  expect(createTmuxSession).toHaveBeenCalledTimes(1)
  expect(mockRouter.replace).toHaveBeenCalledWith(expect.objectContaining({ params: { hostId: 'host-1', paneId: '~7' } }))
})

it.each([
  ['Claude chat', 'claude-chat', 'Accept edits', { permissionMode: 'acceptEdits' }],
  ['Codex chat', 'codex-chat', 'Plan mode', { permissionMode: 'plan' }],
  ['Muse chat', 'muse-chat', 'Full access (--yolo)', { permissionMode: 'bypassPermissions', fullAccess: true }],
])('creates %s with the permission picked from its row', async (label, provider, modeLabel, permission) => {
  await openScreen()
  await pick('Agent', label)
  await pick('Permissions', modeLabel)
  expectRow('Permissions', modeLabel)
  fireEvent.changeText(screen.getByLabelText('Opening prompt'), 'Hello from the phone')
  await create()
  expect(createTmuxSession).toHaveBeenCalledWith(expect.any(Object), { name: 'cursor', agent: { provider, ...permission, prompt: 'Hello from the phone' } })
})

it('keeps each chat provider’s permission and hides the row for CLI agents', async () => {
  await openScreen()
  await pick('Permissions', 'Plan mode')
  await pick('Agent', 'Muse chat')
  expectRow('Permissions', 'Ask when needed')
  await pick('Agent', 'Cursor chat')
  expectRow('Permissions', 'Full access')
  await pick('Agent', 'Claude chat')
  expectRow('Permissions', 'Plan mode')
  await pick('Agent', 'Cursor')
  expect(screen.queryByRole('button', { name: 'Permissions' })).toBeNull()
})

const PROFILES = [
  { name: '', configDir: '/Users/me/.claude', lastUsedAt: 30 },
  { name: 'p', configDir: '/Users/me/.claudep', lastUsedAt: 10, label: 'Personal', isDefault: true },
  { name: 'w', configDir: '/Users/me/.claudew', lastUsedAt: 20 },
]

it('starts a Claude chat with the default profile, or the one picked', async () => {
  ;(fetchClaudeProfiles as jest.Mock).mockResolvedValue(PROFILES)
  await openScreen()
  expectRow('Agent', 'Claude chat · Personal')
  await create()
  expect(lastRequest()).toEqual({ name: 'cursor', agent: { provider: 'claude-chat', permissionMode: 'default', configDir: '/Users/me/.claudep' } })
})

it('sends the profile picked instead of the default, for a Claude terminal too', async () => {
  ;(fetchClaudeProfiles as jest.Mock).mockResolvedValue(PROFILES)
  await openScreen()
  await pick('Agent', 'Claude terminal, w')
  expectRow('Agent', 'Claude terminal · w')
  await create()
  expect(lastRequest().agent).toEqual({ provider: 'claude', configDir: '/Users/me/.claudew' })
})

it('starts a GPT chat on its own profile, and other agents without one', async () => {
  ;(fetchClaudeProfiles as jest.Mock).mockResolvedValue(PROFILES)
  await openScreen()
  await pick('Agent', 'GPT chat, w')
  await create()
  expect(lastRequest().agent).toEqual({ provider: 'gpt-chat', permissionMode: 'default', configDir: '/Users/me/.claudew' })
  expect(JSON.parse(store.get(LAUNCH_KEY) ?? '{}')['*']).toEqual({ startWith: 'gpt-chat', permissions: { 'gpt-chat': 'default' }, gptConfigDir: '/Users/me/.claudew' })
  fireEvent.changeText(screen.getByLabelText('Name'), 'next')
  await pick('Agent', 'Codex chat')
  await create()
  expect(lastRequest().agent).not.toHaveProperty('configDir')
})

it('says so when the profiles cannot be loaded, and still starts on the remembered one', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  store.set(LAUNCH_KEY, JSON.stringify({ '*': { configDir: '/Users/me/.claudew' } }))
  ;(fetchClaudeProfiles as jest.Mock).mockRejectedValue(new Error('timed out'))
  await openScreen()
  fireEvent.press(screen.getByRole('button', { name: 'Agent' }))
  expect(screen.getByText(/profiles could not be loaded/u)).toBeTruthy()
  fireEvent.press(screen.getByLabelText('Dismiss'))
  await create()
  expect(lastRequest().agent).toEqual({ provider: 'claude-chat', permissionMode: 'default', configDir: '/Users/me/.claudew' })
})

const CATALOGS: ModelCatalogs = {
  'claude:/Users/me/.claudep': {
    updatedAt: 5,
    models: [
      { value: 'default', displayName: 'Default (recommended)' },
      { value: 'opus', displayName: 'Opus', supportsFast: true, efforts: ['low', 'high'] },
      { value: 'haiku', displayName: 'Haiku' },
    ],
  },
}

it('starts on the picked model, with the effort and fast mode it offers', async () => {
  ;(fetchClaudeProfiles as jest.Mock).mockResolvedValue(PROFILES)
  ;(fetchModelCatalogs as jest.Mock).mockResolvedValue(CATALOGS)
  await openScreen()
  expectRow('Model', 'Default model')
  expect(screen.queryByRole('switch', { name: 'Fast mode' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Effort' })).toBeNull()
  await pick('Model', 'Opus')
  expectRow('Effort', 'Default')
  await pick('Effort', 'High')
  fireEvent.press(screen.getByRole('switch', { name: 'Fast mode' }))
  expect(screen.getByRole('switch', { name: 'Fast mode' }).props.accessibilityState.checked).toBe(true)
  await create()
  expect(lastRequest().agent).toEqual({ provider: 'claude-chat', permissionMode: 'default', configDir: '/Users/me/.claudep', model: 'opus', effort: 'high', fast: true })
  // Effort is chosen per session, as on the desktop.
  expectRow('Effort', 'Default')
})

it('remembers how the last session started and uses it next time', async () => {
  ;(fetchClaudeProfiles as jest.Mock).mockResolvedValue(PROFILES)
  ;(fetchModelCatalogs as jest.Mock).mockResolvedValue(CATALOGS)
  await openScreen()
  await pick('Model', 'Opus')
  fireEvent.press(screen.getByRole('switch', { name: 'Fast mode' }))
  await pick('Permissions', 'Accept edits')
  await create()
  const saved = JSON.parse(store.get(LAUNCH_KEY) ?? '{}') as Record<string, unknown>
  expect(saved['*']).toEqual({ startWith: 'claude-chat', permissions: { 'claude-chat': 'acceptEdits' }, configDir: '/Users/me/.claudep', models: { 'claude:/Users/me/.claudep': 'opus' }, fast: true })

  screen.unmount()
  await openScreen('again')
  expectRow('Model', 'Opus')
  expect(screen.getByRole('switch', { name: 'Fast mode' }).props.accessibilityState.checked).toBe(true)
  expectRow('Permissions', 'Accept edits')
})

it('starts with what the repository last used, ahead of the last session anywhere', async () => {
  store.set(LAUNCH_KEY, JSON.stringify({
    '*': { startWith: 'claude-chat' },
    '/code/app': { startWith: 'codex-chat', permissions: { 'codex-chat': 'plan' } },
  }))
  mockParams = { hostId: 'host-1', repo: '/code/app', at: '1' }
  await openScreen()
  expect(screen.getByLabelText('Directory').props.value).toBe('/code/app')
  expectRow('Agent', 'Codex chat')
  expectRow('Permissions', 'Plan mode')
})

it('sends uploaded images with a chat’s opening prompt', async () => {
  await openScreen()
  answerSheets('Choose from Library')
  await act(async () => { fireEvent.press(screen.getByRole('button', { name: 'Attach images' })) })
  await act(async () => undefined)
  expect(screen.getByLabelText('Remove shot.png')).toBeTruthy()
  fireEvent.changeText(screen.getByLabelText('Opening prompt'), 'What is wrong here?')
  await create()
  expect(lastRequest().agent).toEqual({ provider: 'claude-chat', permissionMode: 'default', prompt: 'What is wrong here?', images: [mockImageRef] })
  expect(screen.queryByLabelText('Remove shot.png')).toBeNull()
})

it('keeps the picked settings while a directory without a record is typed', async () => {
  ;(fetchClaudeProfiles as jest.Mock).mockResolvedValue(PROFILES)
  ;(fetchModelCatalogs as jest.Mock).mockResolvedValue(CATALOGS)
  await openScreen()
  await pick('Model', 'Opus')
  await pick('Permissions', 'Plan mode')
  fireEvent.changeText(screen.getByLabelText('Directory'), '/t')
  fireEvent.changeText(screen.getByLabelText('Directory'), '/tmp')
  await act(async () => undefined)
  expectRow('Model', 'Opus')
  expectRow('Permissions', 'Plan mode')
})

it('treats a new "+" as a fresh request after a create that was not opened', async () => {
  ;(rememberDirectory as jest.Mock).mockRejectedValue(new Error('Storage unavailable'))
  await openScreen()
  await create()
  expect(screen.getByRole('button', { name: 'Open session' })).toBeTruthy()
  mockParams = { hostId: 'host-1', repo: '/code/other', at: '2' }
  screen.rerender(<ThemeProvider><NewSessionScreen /></ThemeProvider>)
  await act(async () => undefined)
  expect(screen.queryByText(/preferences could not be saved/u)).toBeNull()
  expect(screen.getByLabelText('Directory').props.value).toBe('/code/other')
  await repoChecked()
  ;(rememberDirectory as jest.Mock).mockResolvedValue([])
  await create()
  expect(createTmuxSession).toHaveBeenCalledTimes(2)
  expect(lastRequest().cwd).toBe('/code/other')
})

it('starts a newly chosen repository on what was last used anywhere, not on what was picked for another', async () => {
  store.set(LAUNCH_KEY, JSON.stringify({
    '*': { startWith: 'claude-chat', permissions: { 'claude-chat': 'default' } },
    '/code/app': { permissions: { 'claude-chat': 'bypassPermissions' } },
  }))
  mockParams = { hostId: 'host-1', repo: '/code/app', at: '1' }
  await openScreen()
  expectRow('Permissions', 'Bypass permissions')
  mockParams = { hostId: 'host-1', repo: '/code/new', at: '2' }
  await rerender()
  await repoChecked()
  const label = screen.getByRole('button', { name: 'Permissions' }).props.accessibilityValue.text as string
  expect(label).not.toBe('Bypass permissions')
  // What was picked and then left behind does not survive a second "+" either.
  await pick('Permissions', 'Plan mode')
  mockParams = { hostId: 'host-1', repo: '/code/new', at: '3' }
  await rerender()
  expectRow('Permissions', label)
})

it('defaults to the last directory used, not the first repository a pane is in', async () => {
  mockSnapshot = { panes: [{ id: '%1', repo: { root: '/code/alpha', name: 'alpha' } }] }
  ;(loadDirectoryHistory as jest.Mock).mockResolvedValue(['/tmp/last'])
  await openScreen()
  expect(screen.getByLabelText('Directory').props.value).toBe('/tmp/last')
})

describe('a session without a name', () => {
  const actionDisabled = (name: string) => screen.getByRole('button', { name }).props.accessibilityState.disabled as boolean

  it('needs a prompt, and is named from it on the chat’s own model', async () => {
    ;(fetchClaudeProfiles as jest.Mock).mockResolvedValue(PROFILES)
    ;(suggestSessionName as jest.Mock).mockResolvedValue('fix-login')
    await openScreen('')
    expect(actionDisabled('Create')).toBe(true)
    fireEvent.changeText(screen.getByLabelText('Opening prompt'), 'Fix the login page')
    expect(actionDisabled('Create')).toBe(false)
    await create()
    expect(suggestSessionName).toHaveBeenCalledWith(expect.any(Object), { prompt: 'Fix the login page', chat: { provider: 'claude', configDir: '/Users/me/.claudep' } }, expect.any(Object))
    expect(lastRequest()).toMatchObject({ name: 'fix-login', autoName: true })
  })

  it('falls back to the prompt’s first words when naming fails or is skipped', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    ;(suggestSessionName as jest.Mock).mockRejectedValueOnce(new Error('no model'))
    await openScreen('')
    fireEvent.changeText(screen.getByLabelText('Opening prompt'), 'One')
    await create()
    expect(lastRequest()).toMatchObject({ name: '', autoName: true })

    ;(suggestSessionName as jest.Mock).mockImplementationOnce((_host: unknown, _input: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))))
    fireEvent.changeText(screen.getByLabelText('Opening prompt'), 'Two')
    await create()
    expect(createTmuxSession).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.press(screen.getByRole('button', { name: 'Skip' })) })
    expect(lastRequest()).toMatchObject({ name: '', autoName: true, agent: { prompt: 'Two' } })
  })

  it('creates nothing when cancelled while it is being named', async () => {
    ;(suggestSessionName as jest.Mock).mockImplementationOnce((_host: unknown, _input: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))))
    await openScreen('')
    fireEvent.changeText(screen.getByLabelText('Opening prompt'), 'Never mind')
    await create()
    await act(async () => { fireEvent.press(screen.getByRole('button', { name: 'Cancel' })) })
    expect(createTmuxSession).not.toHaveBeenCalled()
    expect(mockRouter.back).toHaveBeenCalledTimes(1)
    expect(actionDisabled('Create')).toBe(false)
  })

  it('creates nothing when the screen is left while it is being named', async () => {
    ;(suggestSessionName as jest.Mock).mockImplementationOnce((_host: unknown, _input: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))))
    await openScreen('')
    fireEvent.changeText(screen.getByLabelText('Opening prompt'), 'Later')
    await create()
    mockFocused = false
    await rerender()
    expect(createTmuxSession).not.toHaveBeenCalled()
    expect(mockRouter.back).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Opening prompt').props.value).toBe('Later')
    expect(actionDisabled('Create')).toBe(false)
  })
})

it('starts a session with nothing in it', async () => {
  await openScreen()
  await pick('Agent', 'Nothing')
  expect(screen.queryByLabelText('Opening prompt')).toBeNull()
  await create()
  expect(lastRequest()).toEqual({ name: 'cursor', empty: true })
})

describe('Cursor cloud', () => {
  const github = { repoUrl: 'https://github.com/leo/app', remote: 'origin', ref: 'main', pushed: true, ahead: 0, behind: 0 }
  beforeEach(() => {
    mockParams = { hostId: 'host-1', repo: '/code/app', at: '1' }
    ;(fetchRepoInfo as jest.Mock).mockResolvedValue({ isRepo: true, mainRoot: '/code/app', root: '/code/app', github })
    ;(fetchCursorCloudEnvironments as jest.Mock).mockResolvedValue({ login: 'ok', environments: [{ id: 'e1', name: 'staging', repoUrls: [github.repoUrl] }] })
  })
  const openCloud = async () => {
    await openScreen()
    await pick('Agent', 'Cursor chat')
    await screen.findByRole('tab', { name: 'Cursor cloud' })
    await act(async () => { fireEvent.press(screen.getByRole('tab', { name: 'Cursor cloud' })) })
  }

  it('starts in the picked environment, without a worktree, and remembers it for the repository', async () => {
    await openCloud()
    expect(screen.queryByText('Create a worktree and branch')).toBeNull()
    await pick('Environment', 'staging')
    await create()
    expect(lastRequest()).toEqual({ name: 'cursor', cwd: '/code/app', agent: { provider: 'cursor-chat', permissionMode: 'bypassPermissions', cursorCloud: { repoUrl: github.repoUrl, ref: 'main', environment: 'staging' } } })
    expect(JSON.parse(store.get(LAUNCH_KEY) ?? '{}')['/code/app']).toMatchObject({ cursorRuntime: 'cloud', cursorEnvironment: 'staging' })
  })

  it('waits for the newly chosen repository to be checked, so it never starts against the last one', async () => {
    await openCloud()
    let answer: (info: unknown) => void = () => undefined
    ;(fetchRepoInfo as jest.Mock).mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    mockParams = { hostId: 'host-1', repo: '/code/other', at: '2' }
    await rerender()
    await pick('Agent', 'Cursor chat')
    expect(screen.queryByRole('tab', { name: 'Cursor cloud' })).toBeNull()
    await create()
    expect(startSessionCreation).not.toHaveBeenCalled()
    await waitFor(() => expect(fetchRepoInfo).toHaveBeenLastCalledWith(expect.any(Object), '/code/other'))
    await act(async () => answer({ isRepo: true, mainRoot: '/code/other', root: '/code/other', github: { ...github, repoUrl: 'https://github.com/leo/other' } }))
    await act(async () => { fireEvent.press(screen.getByRole('tab', { name: 'Cursor cloud' })) })
    await create()
    expect(lastRequest()).toMatchObject({ cwd: '/code/other', agent: { cursorCloud: { repoUrl: 'https://github.com/leo/other' } } })
  })

  it('does not turn a cloud start into a local one when the repository cannot be checked', async () => {
    store.set(LAUNCH_KEY, JSON.stringify({ '/code/app': { startWith: 'cursor-chat', cursorRuntime: 'cloud' } }))
    ;(fetchRepoInfo as jest.Mock).mockRejectedValueOnce(new Error('offline'))
    await openScreen()
    fireEvent.press(await screen.findByRole('button', { name: 'Try again' }))
    expect(startSessionCreation).not.toHaveBeenCalled()
    await repoChecked()
    await create()
    expect(lastRequest()).toMatchObject({ agent: { cursorCloud: { repoUrl: github.repoUrl } } })
  })

  it('offers Cursor’s own two modes, and says why there are no environments', async () => {
    ;(fetchCursorCloudEnvironments as jest.Mock).mockResolvedValue({ login: 'required', environments: [] })
    await openCloud()
    expect(screen.getByText(/Log in to Cursor/u)).toBeTruthy()
    fireEvent.press(screen.getByRole('button', { name: 'Permissions' }))
    expect(screen.getAllByRole('radio').map((option) => option.props.accessibilityLabel)).toEqual(['Full access', 'Plan'])
  })
})
