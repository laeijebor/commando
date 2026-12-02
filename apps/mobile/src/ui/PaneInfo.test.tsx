import type { AgentProvider } from '@commando/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native'

import type { Host } from '../hosts/types'
import {
  GIT_SUMMARY,
  NEEDS_INPUT_STATUS,
  PANE_PRS,
  SNAPSHOT,
  WORKLOG_BRIEF,
} from '../testing/fixtures'
import { ThemeProvider } from '../theme'
import { PaneInfo } from './PaneInfo'

const mockPush = jest.fn()
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }))

const HOST: Host = {
  id: 'h1',
  name: 'studio',
  baseUrl: 'http://studio.tail-1a2b.ts.net:4310',
  auth: { kind: 'token', token: 'secret' },
}

const requested: string[] = []
let hostGeneration = 0

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  // Each case gets a fresh host cache; separate cache tests cover reuse.
  HOST.id = `pane-info-test-${++hostGeneration}`
  requested.length = 0
  globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    requested.push(url)
    if (url.includes('/api/git/summary')) return jsonResponse(GIT_SUMMARY)
    if (url.includes('/api/prs/pane')) return jsonResponse({ list: PANE_PRS })
    return jsonResponse({})
  }) as unknown as typeof fetch
})

async function renderSheet(provider: AgentProvider = 'claude'): Promise<void> {
  render(
    <ThemeProvider>
      <PaneInfo
        brief={WORKLOG_BRIEF}
        host={HOST}
        onClose={() => undefined}
        pane={SNAPSHOT.panes[0]}
        paneId="%14"
        ports={SNAPSHOT.ports}
        sessionName="commando"
        status={{ ...NEEDS_INPUT_STATUS, provider }}
      />
    </ThemeProvider>,
  )
  // Let the theme read and the two fetches settle before asserting.
  await act(async () => undefined)
}

describe('the pane Info sheet', () => {
  it('labels Cursor in the Info heading', async () => {
    await renderSheet('cursor')
    expect(screen.getByText(/commando · Cursor/u)).toBeTruthy()
  })

  it('heads the sheet with the session, provider, pane and status', async () => {
    await renderSheet()
    expect(screen.getByText(/commando · Claude/u)).toBeTruthy()
    expect(screen.getByText(/%14/u)).toBeTruthy()
    expect(screen.getByText('Needs you')).toBeTruthy()
  })

  it('offers a chip for every section', async () => {
    await renderSheet()
    for (const label of ['Worklog', 'Changes', 'PR', 'Ports', 'Screenshots']) {
      expect(screen.getByText(label)).toBeTruthy()
    }
  })

  it('renders the worklog headline, recap, next action and plan progress', async () => {
    await renderSheet()
    // The headline leads the worklog card and is the waiting turn's line in the Recap.
    expect(screen.getAllByText('Add an owner-auth answer channel for the companion')).toHaveLength(2)
    expect(screen.getByText('buildCompanionSnapshot')).toBeTruthy()
    expect(screen.getByText('Wire answer_agent_request on /ws')).toBeTruthy()
    // Four of the seven tasks that count are done; the cancelled one is shown
    // but never counted.
    expect(screen.getByText('4 / 7')).toBeTruthy()
    expect(screen.getByText('Rewrite the tile proxy')).toBeTruthy()
  })

  it('shows the Recap in place of the activity list: the agent\'s posts newest first, lifecycle rows under Show events', async () => {
    await renderSheet()
    expect(screen.queryByText('ACTIVITY')).toBeNull()
    expect(screen.getByText('RECAP')).toBeTruthy()
    expect(screen.getByTestId('recap-turn-waiting')).toBeTruthy()
    const posts = screen.getAllByText(/Keep the hook token|rejects non-loopback/u)
    expect(posts.map((node) => node.props.children)).toEqual([
      'Keep the hook token separate from owner sessions',
      '/companion/ws rejects non-loopback peers',
    ])
    expect(screen.queryByText('vitest · 41 passed')).toBeNull()
    fireEvent.press(screen.getByRole('switch', { name: 'Show events' }))
    expect(screen.getByText('vitest · 41 passed')).toBeTruthy()
  })

  it('reads the diff, the pull request and the ports from the daemon', async () => {
    await renderSheet()
    expect(requested.some((url) => url.includes('/api/git/summary?paneId=%2514'))).toBe(true)
    expect(requested.some((url) => url.includes('/api/prs/pane?paneId=%2514'))).toBe(true)
    expect(screen.getByText('+212 −48 · 4 files · ⎇ feat/companion-app')).toBeTruthy()
    expect(screen.getByText('protocol.ts')).toBeTruthy()
    expect(screen.getByText('feat: owner-auth companion channel')).toBeTruthy()
    expect(screen.getByText(':4310')).toBeTruthy()
    expect(screen.getByText('Open as tile')).toBeTruthy()
  })

  it('opens a linked pull request in the native PR view', async () => {
    await renderSheet()
    fireEvent.press(screen.getByLabelText('Open pull request leo/commando #142'))
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/(host)/[hostId]/pr/[number]',
      params: { hostId: HOST.id, number: '142', repo: 'leo/commando', paneId: '~14' },
    })
  })

  it('shows the screenshot folder from the brief', async () => {
    await renderSheet()
    expect(screen.getByText(/answer-channel/u)).toBeTruthy()
    expect(screen.getByLabelText('Open sheet.png')).toBeTruthy()
  })
})

it('shows a failed uncached PR lookup instead of leaving the section loading', async () => {
  globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/prs/pane')) return new Response(JSON.stringify({ error: 'GitHub is disabled' }), { status: 503 })
    if (url.includes('/api/git/summary')) return jsonResponse(GIT_SUMMARY)
    return jsonResponse({})
  }) as unknown as typeof fetch
  await renderSheet()
  expect(screen.getByRole('alert')).toHaveTextContent('GitHub is disabled')
  expect(screen.queryByText('Looking for linked pull requests…')).toBeNull()
})
it('keeps linked PRs visible with the error when refreshing cached data fails', async () => {
  jest.useFakeTimers()
  try {
    await renderSheet()
    expect(screen.getByText('feat: owner-auth companion channel')).toBeTruthy()
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/prs/pane')) return new Response(JSON.stringify({ error: 'GitHub authentication expired' }), { status: 401 })
      if (url.includes('/api/git/summary')) return jsonResponse(GIT_SUMMARY)
      return jsonResponse({})
    }) as unknown as typeof fetch
    await act(async () => { jest.advanceTimersByTime(60_000) })
    expect(screen.getByRole('alert')).toHaveTextContent('GitHub authentication expired')
    expect(screen.getByText('feat: owner-auth companion channel')).toBeTruthy()
    expect(screen.queryByText('Looking for linked pull requests…')).toBeNull()
  } finally {
    cleanup()
    jest.useRealTimers()
  }
})
