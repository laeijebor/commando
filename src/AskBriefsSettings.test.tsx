// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_ASK_BRIEFS, type AskBriefResponse, type AskBriefSettings } from '../shared/ask-briefs'
import type { AskBriefsApi } from './askBriefsApi'
import { createAskBriefsApi } from './askBriefsApi'
import { AskBriefsSection } from './AskBriefsSettings'

afterEach(cleanup)
const response = (change: Partial<AskBriefResponse> = {}): AskBriefResponse => ({ settings: DEFAULT_ASK_BRIEFS, status: { state: 'available' }, briefsToday: 3, ...change })
const catalogs = { codex: { models: [{ value: 'gpt-6.2-sol', displayName: 'Sol 6.2' }, { value: 'gpt-6-luna', displayName: 'Luna 6' }], updatedAt: 1 } }
function setup(info = response(), overrides: Partial<AskBriefsApi> = {}) {
  let current = info
  const api: AskBriefsApi = {
    describe: vi.fn(async () => current),
    update: vi.fn(async (change: Partial<AskBriefSettings>) => { current = { ...current, settings: { ...current.settings, ...change } }; return current }),
    retry: vi.fn(async () => response()), write: vi.fn(), ...overrides,
  }
  render(<AskBriefsSection api={api} loadModels={async () => catalogs} profiles={[]} />)
  return api
}

describe('Ask briefs settings', () => {
  it('saves all modes, selected model, and each allowed source through the API', async () => {
    const api = setup()
    await screen.findByRole('heading', { name: 'Ask briefs' })
    expect(screen.getByText(/Commando writes a brief when/)).toBeInTheDocument()
    for (const [label, mode] of [['Off', 'off'], ['Only when I click ✦ Brief me', 'click'], ['Automatically for every ask', 'all'], ['Automatically when an ask needs context', 'needs-context']]) {
      fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${label}`) }))
      await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ mode }))
      await waitFor(() => expect(screen.getByRole('radio', { name: new RegExp(`^${label}`) })).toBeEnabled())
      expect(Boolean(screen.queryByText(/Commando writes a brief when/))).toBe(mode === 'needs-context')
    }
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2))
    fireEvent.change(screen.getByRole('combobox', { name: 'Brief model' }), { target: { value: 'codex||gpt-6-luna' } })
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ model: { provider: 'codex', model: 'gpt-6-luna' } }))
    let sources = { ...DEFAULT_ASK_BRIEFS.sources }
    for (const [label, key] of [['The conversation around the ask', 'transcript'], ['Linked PRs: description, diff summary, checks', 'prs'], ['Files the ask or conversation names', 'files']] as const) {
      await waitFor(() => expect(screen.getByRole('checkbox', { name: label })).toBeEnabled())
      fireEvent.click(screen.getByRole('checkbox', { name: label }))
      sources = { ...sources, [key]: false }
      await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ sources }))
    }
  })

  it('commits limits on blur and Enter and rejects empty, fractional or out-of-range values', async () => {
    const api = setup()
    const limit = await screen.findByRole('spinbutton', { name: 'Automatic briefs per day' })
    for (const value of ['', '-1', '10001', '1.5']) {
      fireEvent.change(limit, { target: { value } })
      fireEvent.blur(limit)
      expect(limit).toHaveValue(40)
    }
    expect(api.update).not.toHaveBeenCalled()
    fireEvent.change(limit, { target: { value: '0' } })
    fireEvent.blur(limit)
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ maxAutoPerDay: 0 }))
    await waitFor(() => expect(limit).toBeEnabled())
    limit.focus()
    fireEvent.change(limit, { target: { value: '10000' } })
    fireEvent.keyDown(limit, { key: 'Enter' })
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ maxAutoPerDay: 10000 }))
  })

  it.each(['unavailable', 'resting'] as const)('shows %s and retries the model', async (state) => {
    const api = setup(response({ status: state === 'unavailable' ? { state, since: 1, reason: 'No login', canRetry: true } : { state, until: Date.now() + 10000, reason: 'Rate limited' } }))
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(api.retry).toHaveBeenCalledOnce())
    expect(await screen.findByText('Available · 3 today')).toBeInTheDocument()
  })

  it('shows load and save errors without losing settings', async () => {
    const api = setup(response(), { update: vi.fn(async () => { throw new Error('Cannot save') }) })
    fireEvent.click(await screen.findByRole('radio', { name: 'Off' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot save')
    expect(api.update).toHaveBeenCalledWith({ mode: 'off' })
    cleanup()
    setup(response(), { describe: vi.fn(async () => { throw new Error('Cannot load') }) })
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot load')
  })
})

describe('Ask briefs API transport', () => {
  it('uses the shared routes, credentials, token and payloads', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(response())))
    const api = createAskBriefsApi('secret', fetcher)
    await api.describe()
    await api.update({ mode: 'click' })
    await api.retry()
    await api.write({ paneId: '%1', key: 'school' })
    expect(fetcher.mock.calls).toEqual([
      ['/api/ask-briefs', expect.objectContaining({ method: 'GET', credentials: 'same-origin', headers: expect.objectContaining({ Authorization: 'Bearer secret' }) })],
      ['/api/ask-briefs', expect.objectContaining({ method: 'PUT', body: '{"mode":"click"}' })],
      ['/api/ask-briefs/retry', expect.objectContaining({ method: 'POST', body: '{}' })],
      ['/api/ask-briefs/write', expect.objectContaining({ method: 'POST', body: '{"paneId":"%1","key":"school"}' })],
    ])
  })

  it('reports daemon write failures', async () => {
    const api = createAskBriefsApi('', vi.fn(async () => new Response('{"error":"No login"}', { status: 503 })))
    await expect(api.write({ paneId: '%1', key: 'school' })).rejects.toThrow('No login')
  })
})
