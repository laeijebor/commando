// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ControlStatus } from '../shared/control'
import { createRemoteControlApi, type RemoteControlApi } from './remoteControlApi'
import { RemoteControlSection } from './RemoteControlSettings'

afterEach(() => { cleanup(); vi.useRealTimers() })

const status = (change: Partial<ControlStatus> = {}): ControlStatus => ({
  supported: true, enabled: true, helper: { installed: true, running: true, version: '20261225.1' },
  permissions: { screenRecording: true, accessibility: false }, session: null, ...change,
})
function setup(initial: ControlStatus, overrides: Partial<RemoteControlApi> = {}) {
  const api: RemoteControlApi = {
    status: vi.fn(async () => initial),
    setEnabled: vi.fn(async (enabled: boolean) => ({ ...initial, enabled })),
    requestPermission: vi.fn(async () => ({ ...initial, permissions: { screenRecording: true, accessibility: true } })),
    disconnect: vi.fn(async () => ({ ...initial, session: null })),
    ...overrides,
  }
  render(<RemoteControlSection api={api} />)
  return api
}
const row = (name: string) => within(screen.getByText(name, { selector: 'strong' }).closest('li')!)

describe('Remote control settings', () => {
  it('says how to connect, shows the helper and its permissions, and asks for the missing one', async () => {
    const api = setup(status())
    expect(await screen.findByText('Running · version 20261225.1')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Remote control' })).toHaveTextContent('open Commando on the phone and tap Control this Mac')
    expect(row('Screen Recording').getByRole('status')).toHaveTextContent(/^Allowed$/)
    expect(screen.queryByRole('button', { name: 'Allow Screen Recording' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Allow Accessibility' }))
    expect(api.requestPermission).toHaveBeenCalledWith('accessibility')
    await waitFor(() => expect(row('Accessibility').getByRole('status')).toHaveTextContent(/^Allowed$/))
  })

  it('shows who is connected and disconnects them', async () => {
    const api = setup(status({ session: { deviceName: 'Leo’s Duo', startedAt: new Date(2026, 11, 25, 14, 2).getTime() } }))
    expect(await screen.findByText(/^Leo’s Duo, since .*2/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(api.disconnect).toHaveBeenCalledOnce()
    await waitFor(() => expect(row('Connected device').getByRole('status')).toHaveTextContent('No phone connected'))
  })

  it('turns off and hides what no longer applies', async () => {
    const api = setup(status())
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Allow remote control of this Mac' }))
    expect(api.setEnabled).toHaveBeenCalledWith(false)
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked())
    expect(screen.queryByText('Helper app')).toBeNull()
  })

  it('covers a helper that is idle, missing or impossible', async () => {
    setup(status({ helper: { installed: true, running: false, version: '1' }, permissions: null }))
    expect(await screen.findByText('Installed. It starts when a phone connects.')).toBeInTheDocument()
    expect(row('Accessibility').getByRole('status')).toHaveTextContent('Not checked yet. Needed to type, click and move windows from the phone.')
    expect(screen.getByRole('button', { name: 'Allow Accessibility' })).toBeEnabled()
    cleanup()
    setup(status({ helper: { installed: false, running: false, version: null }, permissions: null }))
    expect(await screen.findByText('Not installed. Update Commando on this Mac to install it.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Allow Accessibility' })).toBeDisabled()
    cleanup()
    setup(status({ supported: false }))
    expect(await screen.findByText('Commando has to run on a Mac for this.')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('shows failures and keeps the last known state', async () => {
    setup(status(), { requestPermission: vi.fn(async () => { throw new Error('macOS could not open the remote control app') }) })
    fireEvent.click(await screen.findByRole('button', { name: 'Allow Accessibility' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('macOS could not open the remote control app')
    expect(screen.getByRole('checkbox')).toBeChecked()
  })
})

it('sends the documented requests with the owner token', async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(status())))
  const api = createRemoteControlApi('secret', fetcher)
  await api.status()
  await api.setEnabled(false)
  await api.requestPermission('screenRecording')
  await api.disconnect()
  expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
    ['/api/control/status', 'GET', undefined],
    ['/api/control/settings', 'PATCH', '{"enabled":false}'],
    ['/api/control/permissions', 'POST', '{"kind":"screenRecording"}'],
    ['/api/control/disconnect', 'POST', '{}'],
  ])
  expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer secret' })
})
