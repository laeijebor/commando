// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import ReactMarkdown from 'react-markdown'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatItem } from '../../shared/agent-chat'
import type { PaneScreenshotFolder } from '../../shared/protocol'
import type { TurnRecord } from '../../shared/turn-recap'
import { ChatTimeline } from './ChatTimeline'
import { turnDuration } from './TurnCard'

vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-markdown')>()
  return { ...actual, default: vi.fn(actual.default) }
})

afterEach(() => {
  cleanup()
  vi.mocked(ReactMarkdown).mockClear()
})

const base = (id: string, turnId: string, createdAt: number) => ({ id, turnId, status: 'completed' as const, createdAt, updatedAt: createdAt })
const user = (id: string, turnId: string, at: number, text: string): ChatItem => ({ ...base(id, turnId, at), kind: 'user_message', text })
const reply = (id: string, turnId: string, at: number, text: string, status: 'completed' | 'running' = 'completed'): ChatItem => ({ ...base(id, turnId, at), status, kind: 'assistant_message', text })
const record = (endedAt: number, fields: Partial<TurnRecord> = {}): TurnRecord => ({
  targetId: 'target', paneId: '%1', turnKey: String(endedAt), outcome: `Outcome ${endedAt}`, outcomeSource: 'model', kind: 'done', endedAt, ...fields,
})
const folder: PaneScreenshotFolder = { id: '0123456789abcdef', dir: '/tmp/shots', topic: 'Login', imageCount: 3, otherCount: 0, bytes: 1, updatedAt: 1, preview: [] }

const minute = 60_000
const items: ChatItem[] = [
  user('u1', 't1', 1_000, 'Fix the previews'), reply('a1', 't1', 2_000, 'Previews now wrap.'),
  user('u2', 't2', 10 * minute, 'Merge the stack'), reply('a2', 't2', 11 * minute, 'All merged.'),
  user('u3', 't3', 60 * minute, 'Now promote next'), reply('a3', 't3', 61 * minute, 'Promoting…', 'running'),
]
const rich = record(52 * minute, {
  outcome: 'Merged all five PRs and promoted next', startedAt: 10 * minute, tools: 9,
  prs: [{ repo: 'acme/app', number: 253, relation: 'created' }],
  files: { count: 3, additions: 31, deletions: 12, paths: [
    { path: '/work/src/chat/ChatTimeline.tsx', additions: 14, deletions: 6 },
    { path: 'src/chat/chat.css', additions: 17, deletions: 6 },
  ] },
  checks: [{ label: 'tests', status: 'passed' }, { label: 'e2e', status: 'failed' }],
  tiles: [{ id: 'w-1', title: 'Proposal', kind: 'canvas' }],
  screenshots: [{ folderId: folder.id, topic: 'Login', imageCount: 3 }],
})

describe('turn cards in the chat timeline', () => {
  it('follow the right replies, not the running turn or a turn whose record has not arrived', () => {
    const { rerender } = render(<ChatTimeline items={items} cwd="/work" working turnRecords={[rich]} />)
    const cards = screen.getAllByRole('region', { name: /^Turn recap:/ })
    expect(cards).toHaveLength(1)
    // t2's card sits after its reply and before the next prompt; t1 (no record) and t3 (running) have none.
    const card = cards[0]!
    expect(screen.getByText('All merged.').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(card.compareDocumentPosition(screen.getByText('Now promote next')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(card).toHaveAccessibleName('Turn recap: Merged all five PRs and promoted next')

    // Once t3 settles, its record lands after its own reply.
    const settled = items.map((item) => item.id === 'a3' ? { ...item, status: 'completed' as const } : item)
    rerender(<ChatTimeline items={settled} cwd="/work" working={false} turnRecords={[rich, record(61 * minute + 30_000, { turnId: 't3' })]} />)
    const after = screen.getAllByRole('region', { name: /^Turn recap:/ })
    expect(after.map((element) => element.getAttribute('data-turn-key'))).toEqual([String(52 * minute), String(61 * minute + 30_000)])
  })

  it('keeps one card, open and in place, when the agent finishes a turn twice', () => {
    const settled = items.map((item) => item.id === 'a3' ? { ...item, status: 'completed' as const } : item)
    const first = record(62 * minute, { turnId: 't3', outcome: 'Started the promotion', tools: 2,
      files: { count: 1, additions: 3, deletions: 1, paths: [{ path: '/work/a.ts', additions: 3, deletions: 1 }] } })
    const { rerender } = render(<ChatTimeline items={settled} cwd="/work" working={false} turnRecords={[first]} />)
    const card = screen.getByRole('region', { name: 'Turn recap: Started the promotion' })
    fireEvent.click(card)
    expect(within(card).getByRole('list', { name: 'Files changed' })).toBeInTheDocument()

    // A background job wakes the agent in the same turn: the card stays while it works and its rows move it down.
    const woke = [...settled, { ...reply('a3b', 't3', 63 * minute, 'The job finished; promoting now.'), status: 'running' as const }]
    rerender(<ChatTimeline items={woke} cwd="/work" working turnRecords={[first]} />)
    expect(screen.getByRole('region', { name: 'Turn recap: Started the promotion' })).toBe(card)
    expect(screen.getByText('The job finished; promoting now.').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Its second record merges in place: same element, still open, both stretches of work counted.
    const second = record(64 * minute, { turnId: 't3', outcome: 'Promoted next to main', tools: 1,
      files: { count: 1, additions: 2, deletions: 0, paths: [{ path: '/work/b.ts', additions: 2, deletions: 0 }] } })
    const done = woke.map((item) => item.id === 'a3b' ? { ...item, status: 'completed' as const } : item)
    rerender(<ChatTimeline items={done} cwd="/work" working={false} turnRecords={[second, first]} />)
    expect(screen.getAllByRole('region', { name: /^Turn recap:/ })).toEqual([card])
    expect(card).toHaveAccessibleName('Turn recap: Promoted next to main')
    expect(within(card).getByText(/2 files/)).toHaveTextContent('2 files +5 −1')
    expect(within(within(card).getByRole('list', { name: 'Files changed' })).getAllByRole('listitem')).toHaveLength(2)
  })

  it('shows a clipped path as text, and a card with nothing to list as a static line', () => {
    const onResourceAction = vi.fn(async () => ({ ok: true as const, performed: 'editor' as const }))
    const clipped = record(52 * minute, { outcome: 'Edited a deep file',
      files: { count: 1, additions: 1, deletions: 0, paths: [{ path: '…/very/deep/folder/file.ts', additions: 1, deletions: 0 }] } })
    const plain = record(62 * minute, { outcome: 'Answered a question' })
    const settled = items.map((item) => item.id === 'a3' ? { ...item, status: 'completed' as const } : item)
    render(<ChatTimeline items={settled} cwd="/work" working={false} turnRecords={[clipped, plain]} onResourceAction={onResourceAction} />)
    const card = screen.getByRole('region', { name: 'Turn recap: Edited a deep file' })
    fireEvent.click(card)
    const files = within(card).getByRole('list', { name: 'Files changed' })
    expect(within(files).queryByRole('button')).not.toBeInTheDocument()
    expect(within(files).getByText('…/very/deep/folder/file.ts')).toBeInTheDocument()
    const still = screen.getByRole('region', { name: 'Turn recap: Answered a question' })
    expect(within(still).queryByRole('button')).not.toBeInTheDocument()
    fireEvent.click(still)
    expect(still).not.toHaveClass('is-open')
  })

  it('collapses to the outcome and chips, and expands to the file list on click', () => {
    const onResourceAction = vi.fn(async () => ({ ok: true as const, performed: 'editor' as const }))
    render(<ChatTimeline items={items.slice(0, 4)} cwd="/work" working={false} turnRecords={[rich]} onResourceAction={onResourceAction} />)
    const card = screen.getByRole('region', { name: /^Turn recap:/ })
    expect(within(card).getByText('42m · 9 tools')).toBeInTheDocument()
    expect(within(card).getByText(/3 files/)).toHaveTextContent('3 files +31 −12')
    expect(within(card).getByText('tests ✓')).toHaveClass('is-passed')
    expect(within(card).getByText('e2e ✗')).toHaveClass('is-failed')
    expect(within(card).queryByRole('list', { name: 'Files changed' })).not.toBeInTheDocument()

    const head = within(card).getByRole('button', { name: /Merged all five PRs/ })
    expect(head).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(card)
    expect(head).toHaveAttribute('aria-expanded', 'true')
    const files = within(card).getByRole('list', { name: 'Files changed' })
    expect(within(files).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['src/chat/ChatTimeline.tsx+14−6', 'src/chat/chat.css+17−6'])
    expect(within(card).getByText('1 more file')).toBeInTheDocument()

    // A file opens through the chat's resource actions; a relative path resolves against the session folder.
    fireEvent.click(within(files).getByRole('button', { name: 'src/chat/chat.css' }))
    expect(onResourceAction).toHaveBeenCalledWith('/work/src/chat/chat.css', 'editor', undefined)
    expect(head).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(head)
    expect(within(card).queryByRole('list', { name: 'Files changed' })).not.toBeInTheDocument()
  })

  it('opens what each chip names, where the chat has an opener', () => {
    const onOpenPr = vi.fn(), onOpenTile = vi.fn(() => true), onOpenChanges = vi.fn(), onOpenScreenshot = vi.fn()
    render(<ChatTimeline items={items.slice(0, 4)} cwd="/work" working={false} turnRecords={[rich]}
      onOpenPr={onOpenPr} onOpenTile={onOpenTile} turnCardActions={{ onOpenChanges, onOpenScreenshot, folders: [folder] }} />)
    const card = screen.getByRole('region', { name: /^Turn recap:/ })
    fireEvent.click(within(card).getByRole('button', { name: /#253 opened/ }))
    expect(onOpenPr).toHaveBeenCalledWith('acme/app', 253, 'Description')
    fireEvent.click(within(card).getByRole('button', { name: /Proposal/ }))
    expect(onOpenTile).toHaveBeenCalledWith('w-1')
    fireEvent.click(within(card).getByRole('button', { name: /3 files/ }))
    expect(onOpenChanges).toHaveBeenCalledOnce()
    const shots = within(card).getByRole('button', { name: /Login · 3 images/ })
    fireEvent.click(shots)
    expect(onOpenScreenshot).toHaveBeenCalledWith(folder, undefined, shots)
    // Chip clicks open their target without toggling the card.
    expect(within(card).getByRole('button', { name: /Merged all five PRs/ })).toHaveAttribute('aria-expanded', 'false')
    // Checks have no opener: a tooltip only.
    expect(within(card).getByText('tests ✓').tagName).toBe('SPAN')
  })

  it('folds many PRs into one chip that expands to list them', () => {
    const onOpenPr = vi.fn()
    const many = record(52 * minute, { prs: [247, 248, 253].map((number) => ({ repo: 'acme/app', number, relation: 'pushed' as const })) })
    render(<ChatTimeline items={items.slice(0, 4)} cwd="/work" working={false} turnRecords={[many]} onOpenPr={onOpenPr} />)
    const card = screen.getByRole('region', { name: /^Turn recap:/ })
    expect(within(card).queryByRole('button', { name: /#248/ })).not.toBeInTheDocument()
    fireEvent.click(within(card).getByRole('button', { name: '3 PRs pushed' }))
    fireEvent.click(within(card).getByRole('button', { name: /#248 pushed/ }))
    expect(onOpenPr).toHaveBeenCalledWith('acme/app', 248, 'Description')
  })

  it("doesn't re-render the replies when a record arrives", () => {
    const { rerender } = render(<ChatTimeline items={items.slice(0, 4)} cwd="/work" working={false} turnRecords={[]} />)
    const renders = vi.mocked(ReactMarkdown).mock.calls.length
    rerender(<ChatTimeline items={items.slice(0, 4)} cwd="/work" working={false} turnRecords={[rich]} />)
    expect(screen.getByRole('region', { name: /^Turn recap:/ })).toBeInTheDocument()
    expect(vi.mocked(ReactMarkdown).mock.calls.length).toBe(renders)
  })
})

describe('turnDuration', () => {
  it('reads as seconds, minutes, then hours and minutes', () => {
    expect([turnDuration(45_000), turnDuration(42 * minute), turnDuration(65 * minute), turnDuration(120 * minute)]).toEqual(['45s', '42m', '1h 5m', '2h'])
  })
})
