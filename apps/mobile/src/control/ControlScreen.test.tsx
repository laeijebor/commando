import { act, fireEvent, render, screen } from '@testing-library/react-native'
import type { ControlStatus } from '@commando/control'

import type { ControlViewProps } from '../../modules/commando-control'
import { demoHost } from '../demo/flags'
import { useHostsStore } from '../hosts/store'
import type { Host } from '../hosts/types'
import { ThemeProvider } from '../theme'

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) }
let mockFocused = true
let mockHostId = 'host-1'
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useIsFocused: () => mockFocused,
  useLocalSearchParams: () => ({ hostId: mockHostId }),
}))

/** What the native view was last given; null while it is not mounted. */
let mockNative: ControlViewProps | null = null
let mockMounts = 0
let mockAvailable = true
let mockPreview = false
jest.mock('../../modules/commando-control', () => {
  const { useEffect } = jest.requireActual('react')
  function ControlView(props: ControlViewProps) {
    mockNative = props
    useEffect(() => {
      mockMounts += 1
      return () => { mockNative = null }
    }, [])
    return null
  }
  return {
    get ControlView() { return mockAvailable ? ControlView : null },
    get hasControlPreview() { return mockPreview },
  }
})

import { ControlScreen } from './ControlScreen'

const tokenHost: Host = { id: 'host-1', name: 'Studio', baseUrl: 'http://100.72.39.66:4310', auth: { kind: 'token', token: 'secret' } }
const READY: ControlStatus = {
  supported: true,
  enabled: true,
  helper: { installed: true, running: true, version: '1.0' },
  permissions: { screenRecording: true, accessibility: true },
  session: null,
}
const fetchMock = fetch as jest.Mock
const answer = (status: ControlStatus): void => {
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(status), { status: 200 }))
}
const tree = () => <ThemeProvider><ControlScreen /></ThemeProvider>
const settle = (ms = 0) => act(async () => { await jest.advanceTimersByTimeAsync(ms) })

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  mockFocused = true
  mockHostId = 'host-1'
  mockNative = null
  mockMounts = 0
  mockAvailable = true
  mockPreview = false
  answer(READY)
  useHostsStore.setState({ hosts: [tokenHost], cookies: {}, reachability: {} })
})
afterEach(() => jest.useRealTimers())

it('hands the native view the same credentials as the live socket', async () => {
  render(tree())
  await settle()
  expect(mockNative).toMatchObject({ baseUrl: tokenHost.baseUrl, hostName: 'Studio', headers: { Authorization: 'Bearer secret' } })
})

it('sends the sign-in cookie for a session host', async () => {
  useHostsStore.setState({ hosts: [{ ...tokenHost, auth: { kind: 'session' } }], cookies: { 'host-1': 'session=abc' } })
  render(tree())
  await settle()
  expect(mockNative?.headers).toEqual({ Cookie: 'session=abc' })
})

it('keeps one session through re-renders and later status changes', async () => {
  const view = render(tree())
  await settle()
  // Our own session makes the Mac busy; that must not replace the picture with a message.
  answer({ ...READY, session: { deviceName: 'iPhone', startedAt: 1 } })
  view.rerender(tree())
  await settle(10_000)
  expect(mockNative).not.toBeNull()
  expect(mockMounts).toBe(1)
})

it('ends the session when the route loses focus, though its screen stays mounted', async () => {
  const view = render(tree())
  await settle()
  mockFocused = false
  view.rerender(tree())
  expect(mockNative).toBeNull()
})

it('goes back when the user closes the session', async () => {
  render(tree())
  await settle()
  act(() => mockNative?.onClose())
  expect(mockRouter.back).toHaveBeenCalledTimes(1)
})

it('opens the sessions list when there is nothing to go back to', async () => {
  mockRouter.canGoBack.mockReturnValueOnce(false)
  render(tree())
  await settle()
  act(() => mockNative?.onClose())
  expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/(host)/[hostId]/sessions', params: { hostId: 'host-1' } })
})

it('explains why it cannot start, and starts by itself once that is fixed on the Mac', async () => {
  answer({ ...READY, enabled: false })
  render(tree())
  await settle()
  expect(screen.getByText('Remote control is off')).toBeTruthy()
  expect(mockNative).toBeNull()
  answer(READY)
  await settle(3_000)
  expect(mockNative).not.toBeNull()
})

it('asks before taking over from another device', async () => {
  answer({ ...READY, session: { deviceName: 'Leo’s iPad', startedAt: 1 } })
  render(tree())
  await settle()
  expect(screen.getByText('Leo’s iPad is controlling this Mac')).toBeTruthy()
  expect(mockNative).toBeNull()
  fireEvent.press(screen.getByText('Take over'))
  expect(mockNative).not.toBeNull()
})

it('leaves an unreachable Mac to the native screen, which keeps trying', async () => {
  fetchMock.mockRejectedValue(new Error('offline'))
  render(tree())
  await settle()
  expect(mockNative).not.toBeNull()
})

it('marks the host signed out when the Mac refuses its token', async () => {
  render(tree())
  await settle()
  act(() => mockNative?.onPhase?.({ nativeEvent: { phase: 'failed', reason: 'unauthorized' } }))
  expect(useHostsStore.getState().reachability['host-1']).toMatchObject({ state: 'unauthorized' })
})

it('asks for an update in a build without the native module, without calling the Mac', async () => {
  mockAvailable = false
  render(tree())
  await settle()
  expect(screen.getByText('Update Commando to control this Mac')).toBeTruthy()
  expect(fetchMock).not.toHaveBeenCalled()
  fireEvent.press(screen.getByText('Back'))
  expect(mockRouter.back).toHaveBeenCalledTimes(1)
})

it('explains the demo host', async () => {
  useHostsStore.setState({ hosts: [demoHost()] })
  mockHostId = demoHost().id
  render(tree())
  await settle()
  expect(screen.getByText('Nothing to control in the demo')).toBeTruthy()
  expect(mockNative).toBeNull()
})

it('shows the stand-in Mac for the demo host in a debug build, without asking a daemon', async () => {
  mockPreview = true
  useHostsStore.setState({ hosts: [demoHost()] })
  mockHostId = demoHost().id
  render(tree())
  await settle()
  expect(mockNative).toMatchObject({ preview: true, headers: {} })
  expect(fetchMock).not.toHaveBeenCalled()
  act(() => mockNative!.onClose())
  expect(mockRouter.back).toHaveBeenCalled()
})
