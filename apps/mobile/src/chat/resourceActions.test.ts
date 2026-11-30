import type { Host } from '../hosts/types'
import { requestResourceAction, resourceActionNotice } from './resourceActions'

const host: Host = { id: 'mac', name: 'Mac', baseUrl: 'http://mac.local:4310', auth: { kind: 'token', token: 'secret' } }

function respond(status: number, body: unknown) {
  const fetcher = jest.fn(async (_url: unknown, _init: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
  globalThis.fetch = fetcher as unknown as typeof fetch
  return fetcher
}

it('asks the pane’s resource route, with the app’s token, to open a path as a tile', async () => {
  const fetcher = respond(200, { ok: true, performed: 'tile', webPaneId: 'w1' })
  await expect(requestResourceAction(host, '%7', '/Users/me/a.html', 'tile')).resolves.toEqual({ performed: 'tile', webPaneId: 'w1' })
  const [url, init] = fetcher.mock.calls[0] as [string, RequestInit]
  expect(url).toBe('http://mac.local:4310/api/pane-management/panes/%257/resource')
  expect(init.method).toBe('POST')
  expect(JSON.parse(String(init.body))).toEqual({ path: '/Users/me/a.html', action: 'tile' })
  expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret')
})

it('reports the daemon’s reason for a refusal', async () => {
  respond(403, { error: 'Resource is outside the home, pane, and temporary directories' })
  await expect(requestResourceAction(host, '%7', '/etc/hosts', 'tile')).rejects.toThrow('Resource is outside the home, pane, and temporary directories')
})

it('refuses an answer that doesn’t say what the Mac did', async () => {
  respond(200, { ok: true, performed: 'launch' })
  await expect(requestResourceAction(host, '%7', '/Users/me/a.html', 'tile')).rejects.toThrow('The daemon did not report what it opened')
  respond(200, null)
  await expect(requestResourceAction(host, '%7', '/Users/me/a.html', 'tile')).rejects.toThrow('The daemon did not report what it opened')
})

it('says what happened on the Mac', () => {
  expect(resourceActionNotice('tile', { performed: 'tile' })).toBe('Opened as a tile on your Mac')
  expect(resourceActionNotice('slides', { performed: 'slides' })).toBe('Presenting on your Mac')
  expect(resourceActionNotice('tile', { performed: 'open' })).toBe('Opened on your Mac instead')
})
