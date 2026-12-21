import { act, fireEvent, render, screen } from '@testing-library/react-native'

import type { TurnRecord } from '@commando/turn-recap'
import { buildRecap } from '@commando/turn-recap-items'

import { EMPTY_HOST_STATE } from '../daemon/state'
import { useDaemonStore } from '../daemon/store'
import type { Host } from '../hosts/types'
import { NEEDS_INPUT_STATUS, SNAPSHOT, WORKLOG_BRIEF } from '../testing/fixtures'
import { ThemeProvider } from '../theme'
import { PaneInfoSections } from '../ui/PaneInfo'
import { Recap } from './Recap'
import { lastPrTouch, mergedPrKeys, prMergedIn, recapSections } from './recapModel'

jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }))

const NOW = new Date(2026, 11, 1, 15, 0).getTime()
const HOUR = 3_600_000

function record(index: number, fields: Partial<TurnRecord> = {}): TurnRecord {
  return { targetId: '%14', paneId: '%14', turnKey: `k${index}`, outcome: `Outcome ${index}`, outcomeSource: 'model', kind: 'done', endedAt: NOW - (10 - index) * HOUR, ...fields }
}

describe('the Recap model', () => {
  it('cuts after the fifth turn and groups by day, the running turn under Today', () => {
    const turns = Array.from({ length: 7 }, (_, index) => record(index, { endedAt: index === 0 ? NOW - 20 * HOUR : NOW - (7 - index) * 2 * HOUR }))
    const items = buildRecap({ records: turns, updates: [], state: 'working', headline: 'Writing the tests', now: NOW })
    const cut = recapSections(items, false, NOW)
    expect(cut.turnCount).toBe(8)
    expect(cut.hiddenTurns).toBe(3)
    expect(cut.days.map((day) => day.label)).toEqual(['Today'])
    expect(cut.days[0]!.items[0]).toMatchObject({ kind: 'turn', turn: { status: 'running', outcome: 'Writing the tests' } })
    const all = recapSections(items, true, NOW)
    expect(all.hiddenTurns).toBe(0)
    expect(all.days.map((day) => day.label)).toEqual(['Today', 'Yesterday'])
  })

  it('calls a PR merged only on the newest turn that touched it', () => {
    const pr = { repo: 'Leo/Commando', number: 7, relation: 'created' as const }
    const turns = [record(1, { prs: [pr] }), record(2, { prs: [{ ...pr, repo: 'leo/commando', relation: 'pushed' }] })]
    const touch = lastPrTouch(turns)
    const merged = mergedPrKeys([{ repo: 'leo/commando', number: 7, state: 'merged' }, { repo: 'leo/commando', number: 8, state: 'open' }])
    expect(prMergedIn('k2', pr, touch, merged)).toBe(true)
    expect(prMergedIn('k1', pr, touch, merged)).toBe(false)
  })
})

describe('the Recap', () => {
  const renderRecap = (props: Partial<React.ComponentProps<typeof Recap>> = {}) => render(
    <ThemeProvider>
      <Recap headline="Waiting on the build" openAskKeys={[]} state="done" turns={[]} updates={[]} now={NOW} {...props} />
    </ThemeProvider>,
  )

  it('lists turns newest first with outcome, the prompt and chips', async () => {
    renderRecap({ turns: [
      record(1, { prompt: 'Fix the login redirect', files: { count: 2, additions: 9, deletions: 3 }, checks: [{ label: 'tests', status: 'passed' }] }),
      record(2, { prompt: 'Open the PR', prs: [{ repo: 'leo/commando', number: 42, relation: 'created' }] }),
    ] })
    await act(async () => undefined)
    const outcomes = screen.getAllByText(/^Outcome \d$/u).map((node) => node.props.children)
    expect(outcomes).toEqual(['Outcome 2', 'Outcome 1'])
    expect(screen.getByText('You: Open the PR')).toBeTruthy()
    expect(screen.getByText('tests ✓')).toBeTruthy()
    expect(screen.getByLabelText('2 files, 9 added, 3 removed')).toBeTruthy()
    expect(screen.getByText('#42 opened')).toBeTruthy()
    expect(screen.getByText('2 turns')).toBeTruthy()
  })

  it('shows the last turn as waiting while its question is open, and the running turn on top', async () => {
    const asked = record(3, { asks: [{ key: 'layout', question: 'Which layout?' }] })
    const view = renderRecap({ turns: [asked], openAskKeys: ['layout'] })
    await act(async () => undefined)
    expect(screen.getByTestId('recap-turn-waiting')).toBeTruthy()
    expect(screen.getByText('1 question')).toBeTruthy()
    view.rerender(<ThemeProvider><Recap headline="Writing the tests" openAskKeys={[]} state="working" turns={[asked]} updates={[]} now={NOW} /></ThemeProvider>)
    expect(screen.getByTestId('recap-turn-running')).toBeTruthy()
    expect(screen.getByText('now')).toBeTruthy()
  })

  it('folds turns past the fifth into "N earlier turns · show"', async () => {
    renderRecap({ turns: Array.from({ length: 7 }, (_, index) => record(index)) })
    await act(async () => undefined)
    expect(screen.getAllByText(/^Outcome \d$/u)).toHaveLength(5)
    fireEvent.press(screen.getByText(/2 earlier turns/u))
    expect(screen.getAllByText(/^Outcome \d$/u)).toHaveLength(7)
  })
})

describe('the Recap in the worklog', () => {
  const HOST: Host = { id: 'recap-host', name: 'studio', baseUrl: 'http://studio:4310', auth: { kind: 'token', token: 'secret' } }

  beforeEach(() => {
    globalThis.fetch = jest.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch
  })

  it('shows the current conversation\'s turns only, and drops the hook recap the Recap now leads with', async () => {
    const current = { provider: 'claude' as const, id: 'session-current' }
    useDaemonStore.setState({ byHost: { [HOST.id]: { ...EMPTY_HOST_STATE, turnRecords: { '%14': [
      record(2, { outcome: 'Answer channel wired', agentSession: current }),
      record(1, { outcome: 'From the conversation before', agentSession: { provider: 'claude', id: 'session-before' } }),
    ] } } } })
    render(
      <ThemeProvider>
        <PaneInfoSections brief={{ ...WORKLOG_BRIEF, state: 'done', recapSource: 'hook', agentSession: current }} host={HOST} pane={SNAPSHOT.panes[0]} paneId="%14" ports={[]} sections={['worklog']} status={{ ...NEEDS_INPUT_STATUS, status: 'done' }} />
      </ThemeProvider>,
    )
    await act(async () => undefined)
    expect(screen.getByText('Answer channel wired')).toBeTruthy()
    expect(screen.queryByText('From the conversation before')).toBeNull()
    expect(screen.queryByText('buildCompanionSnapshot')).toBeNull()
  })
})
