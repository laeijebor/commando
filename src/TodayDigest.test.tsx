// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentStatus, SessionAsk, SessionBrief, TmuxPane } from '../shared/protocol'
import type { TurnRecord } from '../shared/turn-recap'
import { askBriefFixture } from './chat/askBriefs.test-fixtures'
import { TodayDigest } from './TodayDigest'
import { buildTodayDigest } from './todayDigestModel'
import { turnRecordsByTarget } from './turnRecapItems'

const NOW = new Date(2026, 11, 2, 14, 0).getTime()
const MIDNIGHT = new Date(2026, 11, 2).getTime()
const at = (hours: number, minutes = 0) => new Date(2026, 11, 2, hours, minutes).getTime()

const pane = (index: number): TmuxPane => ({
  id: `%${index}`, targetId: `target-${index}`, index: 0, windowId: `@${index}`, sessionId: `$${index}`, title: `pane ${index}`, command: 'claude', path: '/tmp',
} as TmuxPane)
const turn = (index: number, turnKey: string, endedAt: number, fields: Partial<TurnRecord> = {}): TurnRecord => ({
  targetId: `target-${index}`, paneId: `%${index}`, turnKey, outcome: `Outcome ${turnKey}`, outcomeSource: 'model', kind: 'done', endedAt, ...fields,
})
const ask: SessionAsk = { key: 'pick', question: 'Which design for fix #1?', options: ['Rebuild now', 'Ring first'], recommend: 0, askedAt: at(13, 44) }
const brief = (index: number, fields: Partial<SessionBrief> = {}): SessionBrief => ({
  paneId: `%${index}`, targetId: `target-${index}`, sessionId: `$${index}`, sessionName: `s${index}`, state: 'done', headline: '', headlineSource: 'hook', updates: [], updatedAt: NOW, ...fields,
})
const status = (index: number, kind: AgentStatus['status'], fields: Partial<AgentStatus> = {}): AgentStatus => ({
  paneId: `%${index}`, provider: 'claude', status: kind, summary: 'Running the e2e suite', source: 'hook', confidence: 'high', reason: 'hook', updatedAt: NOW, ...fields,
})

// 1 asks, 2 needs you, 3 works, 4–11 finished.
const panes = Array.from({ length: 11 }, (_, index) => pane(index + 1))
const sessions = panes.map((entry, index) => ({ id: entry.sessionId, name: ['DO Cost analysis', 'Cath requests', 'Tournament-k'][index] ?? `Finished ${index + 1}`, attached: false, activeWindowId: null, windowIds: [] }))
const records = turnRecordsByTarget([
  turn(1, 'a1', at(13, 40), { kind: 'needs_you', prompt: 'Are we opening a PR?', prs: [{ repo: 'acme/app', number: 7, relation: 'created' }], asks: [{ key: 'pick', question: ask.question }] }),
  turn(1, 'a0', at(9), { prompt: 'Look at storage costs', checks: [{ label: 'tests', status: 'passed' }] }),
  ...Array.from({ length: 5 }, (_, index) => turn(1, `old${index}`, at(8, index))),
  turn(2, 'b1', at(13, 54), { kind: 'needs_you', outcome: 'Both PRs pass CI; your call on timing' }),
  turn(3, 'c1', at(12)),
  ...Array.from({ length: 8 }, (_, index) => turn(index + 4, `d${index}`, at(10, index))),
  turn(4, 'yesterday', MIDNIGHT - 60_000),
])
const briefs = { '%1': brief(1, { asks: [ask] }) }
const statuses = { '%2': status(2, 'done', { settledAt: at(13, 54) }), '%3': status(3, 'working') }
const digest = (since = MIDNIGHT) => buildTodayDigest({ records, briefs, statuses, panes, sessions, since })

function Digest(props: Partial<ComponentProps<typeof TodayDigest>>) {
  return <TodayDigest digest={digest()} mode="today" onModeChange={() => undefined} now={NOW} briefs={briefs} statuses={statuses} prLists={{}} local
    answerBlocked={() => null} onAnswer={() => 'request-1'} sendErrors={{}} onOpenPane={() => undefined} onOpenPr={() => undefined} onOpenScreenshot={() => undefined} {...props} />
}

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('TodayDigest', () => {
  it('counts the day and groups sessions Needs you, Active, Finished (folded after six)', () => {
    render(<Digest />)
    const strip = screen.getByRole('group', { name: 'Filter the digest' })
    expect(within(strip).getByRole('button', { name: /turns today/ })).toHaveTextContent('17')
    expect(within(strip).getByRole('button', { name: /PRs opened/ })).toHaveTextContent('1')
    expect(within(strip).getByRole('button', { name: /PRs now merged/ })).toHaveAttribute('title', expect.stringContaining('opened or pushed to'))
    expect(screen.getByText(/closed panes aren’t included/)).toBeVisible()
    expect(within(strip).getByRole('button', { name: /need you/ })).toHaveTextContent('2')
    expect(within(strip).getByRole('button', { name: /questions open/ })).toHaveTextContent('◆ 1')
    const needs = screen.getByRole('region', { name: 'Needs you' })
    expect(within(needs).getAllByRole('article', { name: /:/ }).map((article) => article.getAttribute('aria-label')))
      .toEqual(['Cath requests: needs you', 'DO Cost analysis: ◆ 1 question'])
    expect(within(needs).getByRole('article', { name: /^Cath requests/ })).toHaveTextContent('waiting 6m · 1 turn')
    expect(screen.getByRole('region', { name: 'Active' })).toHaveTextContent('Running the e2e suite')
    const finished = screen.getByRole('region', { name: 'Finished' })
    expect(finished).toHaveTextContent('Finished today8')
    expect(within(finished).getAllByRole('article')).toHaveLength(6)
    fireEvent.click(within(finished).getByRole('button', { name: /^2 more finished · Finished 5, Finished 4/ }))
    expect(within(finished).getAllByRole('article')).toHaveLength(8)
  })

  it('expands a session in place to list its turns in the Recap format; Open pane is separate', () => {
    const onOpenPane = vi.fn()
    render(<Digest onOpenPane={onOpenPane} />)
    const card = screen.getByRole('article', { name: /^DO Cost analysis/ })
    const toggle = within(card).getByRole('button', { name: /DO Cost analysis/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(within(card).queryByLabelText('Turns in DO Cost analysis')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const turns = within(card).getByLabelText('Turns in DO Cost analysis')
    const rows = within(turns).getAllByRole('article')
    expect(rows).toHaveLength(4)
    expect(rows[0]).toHaveAccessibleName('Waiting on you: Outcome a1')
    expect(rows[0]).toHaveTextContent('You: Are we opening a PR?')
    expect(within(rows[0]!).getByRole('button', { name: '#7 opened' })).toBeVisible()
    fireEvent.click(within(turns).getByRole('button', { name: '3 earlier turns · show' }))
    expect(within(turns).getAllByRole('article')).toHaveLength(7)
    expect(onOpenPane).not.toHaveBeenCalled()
    fireEvent.click(within(card).getByRole('button', { name: 'Open pane' }))
    expect(onOpenPane).toHaveBeenCalledWith('%1')
    fireEvent.click(toggle)
    expect(within(card).queryByLabelText('Turns in DO Cost analysis')).toBeNull()
  })

  it('answers an open question from the digest and shows it sent until the ask closes', () => {
    vi.useFakeTimers({ now: NOW })
    const onAnswer = vi.fn(() => 'request-1')
    render(<Digest onAnswer={onAnswer} />)
    const questions = screen.getByRole('group', { name: 'Questions from DO Cost analysis' })
    expect(questions).toHaveTextContent('◆Waiting on youWhich design for fix #1?asked 16m')
    fireEvent.click(within(questions).getByRole('button', { name: 'Rebuild now (recommended)' }))
    expect(onAnswer).toHaveBeenCalledWith('%1', ask, 'Rebuild now')
    expect(within(questions).getByRole('status')).toHaveTextContent('Sent “Rebuild now”')
    expect(within(questions).queryByRole('button', { name: /Ring first/ })).toBeNull()
    // Never closed: the options come back so it can be tried again.
    act(() => { vi.advanceTimersByTime(15_000) })
    expect(within(questions).getByRole('button', { name: 'Ring first' })).toBeEnabled()
  })

  it('gives the options back with the reason when the daemon refuses the answer', () => {
    const { rerender } = render(<Digest />)
    fireEvent.click(screen.getByRole('button', { name: 'Ring first' }))
    expect(screen.getByText('Sent “Ring first”')).toBeVisible()
    // Another request's refusal is not this answer's.
    rerender(<Digest sendErrors={{ '%1': { message: 'Busy', refused: [{ requestId: 'other' }] } }} />)
    expect(screen.getByText('Sent “Ring first”')).toBeVisible()
    rerender(<Digest sendErrors={{ '%1': { message: 'No agent host is connected for this pane', refused: [{ requestId: 'request-1' }] } }} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Not sent: No agent host is connected for this pane')
    expect(screen.getByRole('button', { name: 'Ring first' })).toBeEnabled()
  })

  it('keeps the options when the answer could not be sent, and disables them where answers can’t go', () => {
    const { rerender } = render(<Digest onAnswer={() => null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ring first' }))
    expect(screen.queryByText(/Sent/)).toBeNull()
    rerender(<Digest answerBlocked={() => 'Answer in its pane'} />)
    expect(screen.getByRole('button', { name: 'Ring first' })).toBeDisabled()
    expect(screen.getByText('Answer in its pane')).toBeVisible()
  })

  it('switches the window; Since last look shows its divider and what is new', () => {
    const onModeChange = vi.fn()
    const { rerender } = render(<Digest onModeChange={onModeChange} />)
    const window = screen.getByRole('group', { name: 'Time window' })
    expect(within(window).getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('separator')).toBeNull()
    fireEvent.click(within(window).getByRole('button', { name: 'Since last look' }))
    expect(onModeChange).toHaveBeenCalledWith('since_last_look')
    rerender(<Digest mode="since_last_look" digest={digest(at(13))} onModeChange={onModeChange} />)
    expect(within(window).getByRole('button', { name: 'Since last look' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('separator', { name: 'New since 13:00' })).toBeVisible()
    expect(screen.getByText(/since 13:00 · updated 14:00/)).toBeVisible()
    expect(within(screen.getByRole('group', { name: 'Filter the digest' })).getByRole('button', { name: /new turns/ })).toHaveTextContent('2')
    expect(screen.queryByRole('region', { name: 'Finished' })).toBeNull()
    // Still waiting on you, with nothing new since the last look.
    expect(screen.getByRole('article', { name: /^Tournament-k/ })).toHaveTextContent('working · no new turns')
  })

  it('filters by a stat and clears it again', () => {
    render(<Digest />)
    const questions = screen.getByRole('button', { name: /questions open/ })
    fireEvent.click(questions)
    expect(questions).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByRole('article', { name: /:/ }).map((article) => article.getAttribute('aria-label'))).toEqual(['DO Cost analysis: ◆ 1 question'])
    fireEvent.click(questions)
    expect(screen.getByRole('region', { name: 'Finished' })).toBeVisible()
  })
})


describe('Today ask briefs', () => {
  const withAsk = (entry: SessionAsk) => {
    const value = digest()
    return { ...value, groups: value.groups.map((group) => ({ ...group, sessions: group.sessions.map((session) => session.paneId === '%1' ? { ...session, asks: [entry] } : session) })) }
  }

  it('writes a brief and toggles a compact ready panel without expanding the session', () => {
    const onBrief = vi.fn(), onOpenBriefPage = vi.fn(), onAnswer = vi.fn(() => 'answer')
    const plain = { ...ask, needsContext: true }
    const { rerender } = render(<Digest digest={withAsk(plain)} onBrief={onBrief} />)
    expect(screen.getByText('Needs context')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '✦ Brief me' }))
    expect(onBrief).toHaveBeenCalledWith('%1', plain)
    const ready: SessionAsk = { ...ask, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }
    rerender(<Digest digest={withAsk(ready)} onBrief={onBrief} onOpenBriefPage={onOpenBriefPage} onAnswer={onAnswer} />)
    expect(screen.queryByRole('region', { name: 'Ask brief' })).toBeNull()
    const toggle = screen.getByRole('button', { name: '✦ Read brief' })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('region', { name: 'Ask brief' })).toHaveClass('is-compact')
    fireEvent.click(screen.getByRole('button', { name: 'Open as page' }))
    expect(onOpenBriefPage).toHaveBeenCalledWith('%1', ready)
    fireEvent.click(within(screen.getByRole('group', { name: 'Decide' })).getByRole('button', { name: 'Rebuild now (recommended)' }))
    expect(onAnswer).toHaveBeenCalledWith('%1', ready, 'Rebuild now')
    expect(screen.getAllByText('Sent “Rebuild now”')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('region', { name: 'Ask brief' })).toBeNull()
  })

  it.each([
    { key: 'pick', block: { itemId: 'a', component: 'choice' as const } },
    { key: 'ui:pick' },
  ])('keeps block-derived briefs readable without writing controls: %j', (fields) => {
    const onBrief = vi.fn(), onOpenBriefPage = vi.fn()
    const plain: SessionAsk = { ...ask, ...fields }
    const { rerender } = render(<Digest digest={withAsk(plain)} onBrief={onBrief} onOpenBriefPage={onOpenBriefPage} />)
    expect(screen.queryByRole('button', { name: '✦ Brief me' })).toBeNull()
    const ready: SessionAsk = { ...plain, brief: { state: 'ready', pageId: 'block-page', brief: askBriefFixture } }
    rerender(<Digest digest={withAsk(ready)} onBrief={onBrief} onOpenBriefPage={onOpenBriefPage} />)
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    expect(screen.getByText(askBriefFixture.lede)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Regenerate' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open as page' }))
    expect(onOpenBriefPage).toHaveBeenCalledWith('%1', ready)
    const noPage: SessionAsk = { ...plain, brief: { state: 'ready', brief: askBriefFixture } }
    rerender(<Digest digest={withAsk(noPage)} onBrief={onBrief} onOpenBriefPage={onOpenBriefPage} />)
    expect(screen.queryByRole('button', { name: 'Open as page' })).toBeNull()
    const failed: SessionAsk = { ...plain, brief: { state: 'failed', at: 1, reason: 'Offline', previous: askBriefFixture } }
    rerender(<Digest digest={withAsk(failed)} onBrief={onBrief} />)
    expect(screen.getByText(askBriefFixture.lede)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Regenerate' })).toBeNull()
    expect(onBrief).not.toHaveBeenCalled()
  })

  it.each(['Disconnected', 'Answer in its pane: only chat panes take answers from here'])('omits Decide when answering is blocked: %s', (reason) => {
    const ready: SessionAsk = { ...ask, brief: { state: 'ready', pageId: 'brief-school', brief: askBriefFixture } }
    const onAnswer = vi.fn()
    render(<Digest digest={withAsk(ready)} answerBlocked={() => reason} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    expect(screen.getByRole('region', { name: 'Ask brief' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Decide' })).toBeNull()
    expect(screen.getByText(reason)).toBeInTheDocument()
    const option = screen.getByRole('button', { name: 'Rebuild now (recommended)' })
    expect(option).toBeDisabled()
    fireEvent.click(option)
    expect(onAnswer).not.toHaveBeenCalled()
  })
})
