import type { ControlStatus } from '@commando/control'

import type { Host } from '../hosts/types'
import { controlAvailability, fetchControlAvailability } from './status'

const host: Host = { id: 'host-1', name: 'Studio', baseUrl: 'http://100.72.39.66:4310', auth: { kind: 'token', token: 'secret' } }
const READY: ControlStatus = {
  supported: true,
  enabled: true,
  helper: { installed: true, running: false, version: '1.0' },
  permissions: null,
  session: null,
}
const fetchMock = fetch as jest.Mock

beforeEach(() => fetchMock.mockReset())

describe('controlAvailability', () => {
  it('is ready before the helper has ever run, because the daemon starts it on demand', () => {
    expect(controlAvailability(READY)).toEqual({ kind: 'ready', viewOnly: false })
  })

  it('names the first thing that is in the way', () => {
    const denied = { screenRecording: false, accessibility: false }
    const everything: ControlStatus = {
      supported: false,
      enabled: false,
      helper: { installed: false, running: false, version: null },
      permissions: denied,
      session: { deviceName: 'iPad', startedAt: 1 },
    }
    expect(controlAvailability(everything).kind).toBe('not-a-mac')
    expect(controlAvailability({ ...everything, supported: true }).kind).toBe('off')
    expect(controlAvailability({ ...everything, supported: true, enabled: true }).kind).toBe('helper-missing')
    expect(controlAvailability({ ...READY, permissions: denied }).kind).toBe('no-picture')
    expect(controlAvailability({ ...READY, session: { deviceName: 'iPad', startedAt: 1 } })).toEqual({ kind: 'in-use', deviceName: 'iPad' })
  })

  it('still connects without Accessibility, view only', () => {
    expect(controlAvailability({ ...READY, permissions: { screenRecording: true, accessibility: false } })).toEqual({ kind: 'ready', viewOnly: true })
  })
})

describe('fetchControlAvailability', () => {
  it('asks the daemon with the host’s own credentials', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(READY), { status: 200 }))
    await expect(fetchControlAvailability(host)).resolves.toEqual({ kind: 'ready', viewOnly: false })
    expect(fetchMock.mock.calls[0][0]).toBe('http://100.72.39.66:4310/api/control/status')
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer secret' })
  })

  it('reads a missing route as an older daemon', async () => {
    fetchMock.mockResolvedValue(new Response('Not found', { status: 404 }))
    await expect(fetchControlAvailability(host)).resolves.toEqual({ kind: 'outdated' })
  })

  it('fails on other errors rather than guessing', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 500 }))
    await expect(fetchControlAvailability(host)).rejects.toThrow('500')
  })
})
