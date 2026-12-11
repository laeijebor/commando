// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionAsk } from '../../shared/protocol'
import { AskBriefLink, AskBriefView, briefReadMinutes } from './AskBriefView'
import { askBriefFixture as brief } from './askBriefs.test-fixtures'

afterEach(cleanup)
const ask: SessionAsk = { key: 'school', question: 'Ship the school contract?', options: ['Approve', 'Hold'], recommend: 0, askedAt: 1, brief: { state: 'ready', brief } }

describe('AskBriefView', () => {
  it('renders the one-pager, recommendation, sources and working footer actions', () => {
    const onBrief = vi.fn(), onOpenBriefPage = vi.fn(), onCorrection = vi.fn(), onCollapse = vi.fn()
    render(<AskBriefView ask={ask} {...{ onBrief, onOpenBriefPage, onCorrection, onCollapse }} />)
    for (const heading of ["Why you're being asked", 'What changes', 'Your options', 'Worth checking', 'The agent recommends', 'Not in the conversation', 'Sources']) {
      expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument()
    }
    expect(screen.getByText(/GET \/data\/schools/).tagName).toBe('PRE')
    expect(screen.getByRole('row', { name: /Approve/ })).toHaveClass('is-recommended')
    expect(screen.getByText('Turns 61–94')).toBeInTheDocument()
    expect(screen.getByText(/Sol 6.2 ·/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open as page' }))
    expect(onOpenBriefPage).toHaveBeenCalledWith(ask)
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
    expect(onBrief).toHaveBeenCalledWith(ask)
    fireEvent.click(screen.getByRole('button', { name: "Something's wrong" }))
    expect(onCorrection).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
    expect(onCollapse).toHaveBeenCalledOnce()
  })

  it('shows writing progress with completed steps, a skeleton, and known model', () => {
    const writing: SessionAsk = { ...ask, brief: { state: 'writing', startedAt: 1, steps: ['Read the conversation', 'Writing the one-pager…'] } }
    const { container } = render(<AskBriefView ask={writing} model="gpt-6.2-sol" />)
    expect(screen.getByRole('region', { name: 'Ask brief' })).toHaveAttribute('aria-busy', 'true')
    const steps = within(screen.getByRole('status', { name: 'Brief progress' })).getAllByRole('listitem')
    expect(within(steps[0]!).getByLabelText('Done')).toBeInTheDocument()
    expect(within(steps[1]!).getByLabelText('In progress')).toBeInTheDocument()
    expect(screen.getByText('Writing · Sol 6.2')).toBeInTheDocument()
    expect(container.querySelector('.chat-ask-brief-skeleton')).toBeInTheDocument()
  })

  it.each(['writing', 'failed'] as const)('dims the previous brief while %s', (state) => {
    const stale: SessionAsk = { ...ask, brief: state === 'writing'
      ? { state, startedAt: 1, steps: [], previous: brief }
      : { state, at: 1, reason: 'Offline', previous: brief } }
    const { container } = render(<AskBriefView ask={stale} />)
    expect(screen.getByText('Outdated: the question changed')).toBeInTheDocument()
    expect(container.querySelector('.is-outdated')).toHaveTextContent(brief.lede)
  })

  it('uses visible words to calculate reading time, with a minimum of one minute', () => {
    expect(briefReadMinutes(brief)).toBe(1)
    expect(briefReadMinutes({ ...brief, lede: 'word '.repeat(401) })).toBe(3)
  })

  it('shows needs context, ready, writing and failed affordances', () => {
    const onBrief = vi.fn(), onToggle = vi.fn()
    const link = (entry: SessionAsk) => <AskBriefLink ask={entry} expanded={false} onBrief={onBrief} onToggle={onToggle} />
    const plain = { ...ask, brief: undefined, needsContext: true }
    const { rerender } = render(link(plain))
    expect(screen.getByText('Needs context')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '✦ Brief me' }))
    expect(onBrief).toHaveBeenCalledWith(plain)
    rerender(link(ask))
    expect(screen.getByText('Brief ready · 1 min read')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '✦ Read brief' })).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: '✦ Read brief' }))
    expect(onToggle).toHaveBeenCalledOnce()
    rerender(link({ ...ask, brief: { state: 'writing', startedAt: 1, steps: [] } }))
    expect(screen.getByRole('status')).toHaveTextContent('Writing brief…')
    const failed: SessionAsk = { ...ask, brief: { state: 'failed', at: 1, reason: 'No login' } }
    rerender(link(failed))
    expect(screen.getByText('Brief failed: No login')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onBrief).toHaveBeenLastCalledWith(failed)
  })
})
