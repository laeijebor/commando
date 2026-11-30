// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { useState, type ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PanePrList } from '../shared/pr-types'
import type { PaneScreenshotFolder } from '../shared/protocol'
import type { TurnRecord } from '../shared/turn-recap'
import { TurnRecap } from './TurnRecap'

afterEach(cleanup)

const now = Date.now()
const hour = 3_600_000
const record = (turnKey: string, endedAt: number, fields: Partial<TurnRecord> = {}): TurnRecord => ({
  targetId: 'target', paneId: '%1', turnKey, outcome: `Turn ${turnKey} outcome`, outcomeSource: 'model', kind: 'done', endedAt, ...fields,
})
const folder: PaneScreenshotFolder = { id: '0123456789abcdef', dir: '/tmp/shots', topic: 'Login', imageCount: 3, otherCount: 0, bytes: 1, updatedAt: now, preview: [] }
const prList = { targetId: 'target', totalCount: 1, truncated: false, fetchedAt: now,
  pullRequests: [{ repo: 'acme/app', number: 248, state: 'merged' }, { repo: 'acme/app', number: 253, state: 'open' }],
} as unknown as PanePrList

function Recap(props: Partial<ComponentProps<typeof TurnRecap>>) {
  const [showEvents, setShowEvents] = useState(false)
  return <TurnRecap turns={[]} updates={[]} state="done" headline="Idle" openAskKeys={[]} paneLabel="Pane" folders={[folder]}
    showEvents={showEvents} onShowEventsChange={setShowEvents} onOpenScreenshot={() => undefined} prList={prList} {...props} />
}

describe('TurnRecap', () => {
  it('leads each turn with its outcome and prompt, then chips that open what they name', () => {
    const onOpenPr = vi.fn(), onOpenScreenshot = vi.fn()
    render(<Recap onOpenPr={onOpenPr} onOpenScreenshot={onOpenScreenshot} turns={[
      record('3', now - 60_000, {
        prompt: 'These previews get cut off', files: { count: 4, additions: 31, deletions: 12, paths: [{ path: 'src/a.tsx', additions: 31, deletions: 12 }] },
        checks: [{ label: 'tests', status: 'passed' }, { label: 'e2e', status: 'failed' }],
        prs: [{ repo: 'acme/app', number: 253, relation: 'created' }, { repo: 'acme/app', number: 248, relation: 'commented' }],
        tiles: [{ id: 'w-1', title: 'Proposal', kind: 'canvas' }], screenshots: [{ folderId: folder.id, topic: 'Login', imageCount: 3 }],
      }),
      record('2', now - 2 * hour, { prs: [{ repo: 'acme/app', number: 248, relation: 'pushed' }] }),
    ]} />)
    const recap = screen.getByRole('region', { name: 'Recap for Pane' })
    expect(within(recap).getByText('2 turns')).toBeInTheDocument()
    const latest = within(recap).getByRole('article', { name: 'Done: Turn 3 outcome' })
    expect(latest).toHaveTextContent('You: These previews get cut off')
    expect(within(latest).getByText(/4 files/)).toHaveAttribute('title', 'src/a.tsx +31 −12')
    expect(within(latest).getByText('tests ✓')).toHaveClass('is-passed')
    expect(within(latest).getByText('e2e ✗')).toHaveClass('is-failed')
    expect(within(latest).getByText('Proposal')).toBeInTheDocument()
    // Only the newest turn that touched a merged PR says "merged".
    expect(within(latest).getByRole('button', { name: '#248 merged' })).toBeInTheDocument()
    expect(within(recap).getByRole('button', { name: '#248 pushed' })).toBeInTheDocument()
    fireEvent.click(within(latest).getByRole('button', { name: '#253 opened' }))
    expect(onOpenPr).toHaveBeenCalledWith('acme/app', 253)
    fireEvent.click(within(latest).getByRole('button', { name: 'Login · 3 images' }))
    expect(onOpenScreenshot).toHaveBeenCalledWith(folder, undefined, expect.any(HTMLElement))
  })

  it('shows the running turn first with its pulse, a waiting turn in amber, and hides events until asked', () => {
    render(<Recap state="working" headline="Running the e2e suite" openAskKeys={['pick']} turns={[
      record('1', now - 5 * 60_000, { kind: 'needs_you', asks: [{ key: 'pick', question: 'Which next?' }] }),
    ]} updates={[
      { id: 'p', paneId: '%1', kind: 'note', text: 'Add the e2e', author: 'user', source: 'hook', createdAt: now - 60_000 },
      { id: 'c', paneId: '%1', kind: 'check', text: 'e2e: running', source: 'hook', createdAt: now - 30_000 },
      { id: 'd', paneId: '%1', kind: 'decision', text: 'Mock the daemon', source: 'agent', createdAt: now - 20_000 },
    ]} />)
    const turns = screen.getAllByRole('article')
    expect(turns[0]).toHaveAccessibleName('Working: Running the e2e suite')
    expect(turns[0]).toHaveClass('is-running')
    expect(turns[0]).toHaveTextContent('now')
    expect(turns[0]).toHaveTextContent('You: Add the e2e')
    expect(turns[0]).toHaveTextContent('e2e …')
    expect(turns[0]).toHaveTextContent('Mock the daemon')
    expect(screen.queryByText('e2e: running')).toBeNull()
    // A newer turn is running, so the earlier question is no longer the one waiting.
    expect(turns[1]).toHaveClass('is-done')
    expect(turns[1]).toHaveTextContent('1 question')
    fireEvent.click(screen.getByRole('button', { name: 'Show events' }))
    expect(screen.getByRole('button', { name: 'Show events' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(turns[0]!).getByText('e2e: running')).toBeInTheDocument()
    expect(within(turns[0]!).getByText('You: Add the e2e', { selector: 'strong' })).toBeInTheDocument()
  })

  it('marks the latest finished turn waiting while its question is open', () => {
    render(<Recap openAskKeys={['pick']} turns={[record('1', now, { kind: 'done', asks: [{ key: 'pick', question: 'Which next?' }] })]} />)
    expect(screen.getByRole('article', { name: 'Waiting on you: Turn 1 outcome' })).toHaveClass('is-waiting')
  })

  it('groups by day and folds all but the newest five turns', () => {
    const day = 24 * hour
    const turns = Array.from({ length: 8 }, (_, index) => record(String(index), now - index * day - 1))
    render(<Recap turns={turns} />)
    expect(screen.getAllByRole('article')).toHaveLength(5)
    expect(screen.getByRole('heading', { name: 'Today' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Yesterday' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '3 earlier turns · show' }))
    expect(screen.getAllByRole('article')).toHaveLength(8)
    expect(screen.queryByRole('button', { name: /earlier turns/ })).toBeNull()
  })

  it('renders nothing without turns or updates', () => {
    const { container } = render(<Recap />)
    expect(container).toBeEmptyDOMElement()
  })
})
