// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrQuickLook } from './PrQuickLook'
import type { PrsApiClient, PrSummary } from './prsApi'
import type { PrDetails, PrRemoteDiff } from '../shared/pr-quick-look'

afterEach(cleanup)
const pr = {
  number: 12,
  title: 'Quick look',
  state: 'open',
  author: 'leo',
  headRefName: 'feature',
  baseRefName: 'main',
  additions: 1,
  deletions: 1,
  commitCount: 1,
  changedFiles: 2,
  reviews: [],
  requestedReviewers: [],
  unresolvedThreads: 1,
  url: 'https://github.com/acme/widgets/pull/12',
} as unknown as PrSummary

function setup(
  overrides: Partial<PrSummary> = {},
  target?: string,
  conversation?: import('../shared/pr-quick-look').PrConversationEntry[],
  body?: string,
) {
  const api = {
    asset: vi.fn(async (src: string) => src.endsWith('0000') ? Promise.reject(new Error('404')) : 'data:image/svg+xml;base64,PHN2Zy8+'),
    renderDiff: vi.fn().mockImplementation(async (_path: string, patch: string) => patch),
    threadAction: vi.fn().mockResolvedValue({ ok: true }),
    details: vi.fn().mockResolvedValue({
      body: body ?? '# Complete description\n\nFull body\n\n<sub>Badge text</sub>\n\n<script>window.bad = true</script>\n\n<a href="javascript:alert(1)">Unsafe link</a>',
      conversation: conversation ?? [
        {
          id: '1',
          author: 'reviewer',
          body: '**Complete comment**',
          createdAt: '2026-01-01',
          kind: 'inline comment',
          path: 'a.ts',
          url: pr.url,
        },
      ],
      checks: [{ name: 'build', state: 'pass', url: pr.url }],
      headOid: overrides.headRefOid,
      ...(target ? { mergeTarget: { branch: target, oid: 'a'.repeat(40) } } : {}),
    }),
    diff: vi.fn().mockResolvedValue({
      base: '1'.repeat(40),
      head: overrides.headRefOid ?? '2'.repeat(40),
      truncated: false,
      files: [
        { path: 'a.ts', additions: 1, deletions: 1, patch: '@@\n-old\n+new' },
        { path: 'image.png', additions: 0, deletions: 0, patch: null },
      ],
    }),
    conflicts: vi.fn().mockResolvedValue({
      state: 'clean',
      baseRefName: overrides.baseRefName ?? pr.baseRefName,
      headRefName: 'feature',
      baseOid: overrides.baseRefOid ?? 'a'.repeat(40),
      headOid: overrides.headRefOid ?? 'b'.repeat(40),
      files: [],
      messages: [],
      truncated: false,
      fetchedAt: Date.now(),
    }),
  }
  const onClose = vi.fn()
  const onRefresh = vi.fn().mockResolvedValue(undefined)
  const element = (next: Partial<PrSummary> = {}) => (
    <PrQuickLook
      pr={{ ...pr, ...overrides, ...next }}
      repo="acme/widgets"
      api={api as unknown as PrsApiClient}
      onClose={onClose}
      onRefresh={onRefresh}
      actions={null}
    />
  )
  const view = render(element())
  return { api, onClose, onRefresh, rerender: (next: Partial<PrSummary>) => view.rerender(element(next)) }
}

describe('PR quick look', () => {
  it('loads GitHub attachments through the daemon and leaves other images alone', async () => {
    const diagram = 'https://github.com/user-attachments/assets/ae328c6b-f0ea-4b47-8b77-ad5ae9424e6f'
    const missing = 'https://github.com/user-attachments/assets/ae328c6b-f0ea-4b47-8b77-000000000000'
    const { api } = setup({}, undefined, undefined, `![Architecture](${diagram})\n\n![Gone](${missing})\n\n![Badge](https://img.shields.io/badge/x)`)
    await waitFor(() => expect(screen.getByAltText('Architecture')).toHaveAttribute('src', 'data:image/svg+xml;base64,PHN2Zy8+'), { timeout: 5000 })
    await waitFor(() => expect(screen.getByAltText('Gone')).toHaveAttribute('src', missing))
    expect(screen.getByAltText('Badge')).toHaveAttribute('src', 'https://img.shields.io/badge/x')
    expect(api.asset).toHaveBeenCalledTimes(2)
  }, 10_000)

  it('opens a description image full screen, and Escape closes only the viewer', async () => {
    const { onClose } = setup({}, undefined, undefined, '![Board](https://example.com/board.png)')
    const image = await screen.findByRole('button', { name: 'Open Board' })
    image.focus()
    fireEvent.click(image)
    const viewer = await screen.findByRole('dialog', { name: 'Board' })
    expect(within(viewer).getByAltText('Board')).toHaveAttribute('src', 'https://example.com/board.png')
    await waitFor(() => expect(viewer).toContainElement(document.activeElement as HTMLElement))

    // A zoom button that disables itself drops focus to the body; Escape must still go to the viewer.
    fireEvent.keyDown(document.body, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Board' })).not.toBeInTheDocument())
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(image).toHaveFocus())
    fireEvent.keyDown(image, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('opens an image in a conversation comment from the keyboard', async () => {
    setup({}, undefined, [{ id: '1', author: 'reviewer', body: '![Shot](https://example.com/shot.png)', createdAt: '2026-01-01', kind: 'comment', path: '', url: pr.url }])
    fireEvent.click(await screen.findByRole('tab', { name: /Conversation/ }))
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Open Shot' }), { key: 'Enter' })
    expect(await screen.findByRole('dialog', { name: 'Shot' })).toBeInTheDocument()
  })

  it('leaves linked and broken images as plain images', async () => {
    setup({}, undefined, undefined, '[![Badge](https://example.com/badge.svg)](https://example.com/build)\n\n![Broken](https://example.com/gone.png)')
    const badge = await screen.findByRole('img', { name: 'Badge' })
    expect(badge.closest('a')).toHaveAttribute('href', 'https://example.com/build')
    fireEvent.error(screen.getByRole('button', { name: 'Open Broken' }))
    expect(screen.getByRole('img', { name: 'Broken' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Open / })).not.toBeInTheDocument()
  })

  it('keeps the modal on the Delta renderer outside the embedded panel container', async () => {
    const { api } = setup()
    await screen.findByRole('heading', { name: 'Complete description' })
    fireEvent.click(screen.getByRole('tab', { name: /Diff/ }))
    const patch = await screen.findByLabelText('Delta syntax-highlighted diff')
    expect(patch.closest('.pr-quick-modal')).toBe(screen.getByRole('dialog'))
    expect(patch.closest('.pr-quick-embedded')).toBeNull()
    expect(screen.queryByLabelText('PR diff')).not.toBeInTheDocument()
    expect(api.renderDiff).toHaveBeenCalledWith('a.ts', '@@\n-old\n+new', 120)
  })

  it('shows an actionable saved-but-refresh-failed error and retries reads without repeating the write', async () => {
    const entry = { id: '2:10', commentId: 10, kind: 'inline comment', author: 'Reviewer', body: 'Resolve this finding', url: '', createdAt: '',
      thread: { id: 'PRRT_10', commentId: 10, isResolved: false, viewerCanReply: true, viewerCanResolve: true, viewerCanUnresolve: true } }
    const { api } = setup({}, undefined, [entry])
    await screen.findByRole('heading', { name: 'Complete description' })
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }))
    api.details.mockRejectedValueOnce(new Error('Conversation offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Saved on GitHub, but conversation refresh failed: Conversation offline')
    api.details.mockResolvedValueOnce({ body: '', checks: [], unresolvedThreads: 0, conversation: [{ ...entry, thread: { ...entry.thread, isResolved: true } }] })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('✓ Resolved')).toBeVisible()
    expect(api.threadAction).toHaveBeenCalledTimes(1)
  })

  it('refreshes actual conversation and unresolved counts after resolving a thread', async () => {
    const entry = { id: '2:10', commentId: 10, kind: 'inline comment', author: 'Reviewer', body: 'Resolve this finding', url: '', createdAt: '',
      thread: { id: 'PRRT_10', commentId: 10, isResolved: false, viewerCanReply: true, viewerCanResolve: true, viewerCanUnresolve: true } }
    const { api, onRefresh } = setup({}, undefined, [entry])
    await screen.findByRole('heading', { name: 'Complete description' })
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }))
    api.details.mockResolvedValueOnce({ body: '', checks: [], unresolvedThreads: 0, conversation: [{ ...entry, thread: { ...entry.thread, isResolved: true } }] })
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    expect(await screen.findByText('✓ Resolved')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeVisible()
    expect(screen.getByRole('heading', { name: /Conversation/ })).toHaveTextContent('0 unresolved threads')
    expect(onRefresh).toHaveBeenCalledTimes(1)
    expect(api.details).toHaveBeenCalledTimes(2)
  })

  it('keeps the conversation on screen while a resolve refreshes the PR card and details', async () => {
    const entry = { id: '2:10', commentId: 10, kind: 'inline comment', author: 'Reviewer', body: 'Resolve this finding', url: '', createdAt: '',
      thread: { id: 'PRRT_10', commentId: 10, isResolved: false, viewerCanReply: true, viewerCanResolve: true, viewerCanUnresolve: true } }
    const { api, onRefresh, rerender } = setup({}, undefined, [entry])
    await screen.findByRole('heading', { name: 'Complete description' })
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }))
    let finishDetails!: (value: PrDetails) => void
    api.details.mockImplementation(() => new Promise((resolve) => { finishDetails = resolve }))
    onRefresh.mockImplementationOnce(async () => rerender({ unresolvedThreads: 0, updatedAt: '2026-01-04' }))
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    expect(screen.getByText('✓ Resolved')).toBeVisible()
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Loading conversation…')).not.toBeInTheDocument()
    expect(screen.getByText('Resolve this finding')).toBeVisible()
    expect(screen.getByText('✓ Resolved')).toBeVisible()
    await act(async () => finishDetails({ body: '', checks: [], unresolvedThreads: 0, conversation: [{ ...entry, thread: { ...entry.thread, isResolved: true } }] }))
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeVisible()
    expect(screen.getByRole('heading', { name: /Conversation/ })).toHaveTextContent('0 unresolved threads')
  })

  it('rejects a newer returned diff rather than tagging it with the old card revision', async () => {
    const { api } = setup({ headRefOid: 'b'.repeat(40) })
    await screen.findByRole('heading', { name: 'Complete description' })
    api.diff.mockResolvedValueOnce({ base: 'a'.repeat(40), head: 'c'.repeat(40), truncated: false,
      files: [{ path: 'newer.ts', status: 'modified', additions: 1, deletions: 0, patch: '+unpolled-revision' }] })
    fireEvent.click(screen.getByRole('tab', { name: /Diff/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('PR head changed')
    expect(screen.queryByText('+unpolled-revision')).not.toBeInTheDocument()
  })

  it('rejects detail metadata from a different head or target before publishing it', async () => {
    const { api, rerender } = setup({ headRefOid: 'b'.repeat(40), baseRefOid: 'a'.repeat(40), baseRefName: 'release' }, 'release')
    await screen.findByRole('heading', { name: 'Complete description' })
    api.details.mockResolvedValueOnce({ body: '# Unpolled description', headOid: 'c'.repeat(40), checks: [], conversation: [], mergeTarget: { branch: 'another-target', oid: 'd'.repeat(40) } })
    rerender({ updatedAt: '2026-01-03' })
    expect(await screen.findByRole('alert')).toHaveTextContent('PR or merge target changed')
    expect(screen.queryByRole('heading', { name: 'Unpolled description' })).not.toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent('Merges into release, not main.')
  })

  it('refreshes all detail and diff data on retarget/head changes and ignores superseded requests', async () => {
    const { api, rerender } = setup(
      { baseRefName: 'release/old', headRefOid: '1'.repeat(40), baseRefOid: 'a'.repeat(40) },
      'release/old',
    )
    await screen.findByRole('heading', { name: 'Complete description' })
    fireEvent.click(screen.getByRole('tab', { name: /Diff/ }))
    await screen.findByText('+new')
    let finishOldDetails!: (value: PrDetails) => void
    let finishOldDiff!: (value: PrRemoteDiff) => void
    api.details.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOldDetails = resolve
        }),
    )
    api.diff.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOldDiff = resolve
        }),
    )
    rerender({ baseRefName: 'release/next', headRefOid: '2'.repeat(40), baseRefOid: 'b'.repeat(40) })
    expect(screen.queryByText('+new')).not.toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent('Merges into release/next, not main.')
    const latest: PrDetails = {
      headOid: '3'.repeat(40),
      body: '# Current description',
      checks: [{ name: 'current-check', state: 'pass', url: pr.url }],
      conversation: [
        {
          id: '0:55',
          kind: 'comment',
          author: 'QA',
          body: 'Latest conversation',
          url: pr.url,
          createdAt: '2026-01-03',
        },
      ],
      mergeTarget: { branch: 'release/final', oid: 'c'.repeat(40) },
    }
    const latestDiff: PrRemoteDiff = {
      base: 'c'.repeat(40),
      head: '3'.repeat(40),
      files: [{ path: 'updated.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@\n+current' }],
      truncated: false,
    }
    api.details.mockResolvedValueOnce(latest)
    api.diff.mockResolvedValueOnce(latestDiff)
    rerender({ baseRefName: 'release/final', headRefOid: '3'.repeat(40), baseRefOid: 'c'.repeat(40) })
    await screen.findByText('+current')
    await act(async () => {
      finishOldDetails({
        ...latest,
        body: '# Stale description',
        mergeTarget: { branch: 'release/next', oid: 'b'.repeat(40) },
      })
      finishOldDiff({ ...latestDiff, files: [{ ...latestDiff.files[0], patch: '+stale' }] })
    })
    expect(screen.getByRole('note')).toHaveTextContent('Merges into release/final, not main.')
    expect(screen.queryByText('+stale')).not.toBeInTheDocument()
    expect(screen.getByText('+current')).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Description' }))
    expect(await screen.findByRole('heading', { name: 'Current description' })).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Checks' }))
    expect(screen.getByRole('link', { name: 'current-check' })).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }))
    expect(screen.getByText('Latest conversation')).toBeVisible()
    expect(api.details).toHaveBeenCalledTimes(3)
    expect(api.diff).toHaveBeenCalledTimes(3)
  })

  it('refreshes check/comment metadata without discarding an unchanged diff', async () => {
    const pending: NonNullable<PrSummary['checks']> = {
      state: 'pending',
      runs: [{ name: 'build', state: 'pending' }],
      failed: 0,
      pending: 1,
      total: 1,
      truncated: false,
    }
    const { api, rerender } = setup({ checks: pending }, 'release/current')
    await screen.findByRole('heading', { name: 'Complete description' })
    fireEvent.click(screen.getByRole('tab', { name: /Diff/ }))
    await screen.findByText('+new')
    api.details.mockResolvedValueOnce({
      body: '# Refreshed metadata',
      conversation: [],
      checks: [{ name: 'finished-check', state: 'pass', url: pr.url }],
      mergeTarget: { branch: 'release/current', oid: 'a'.repeat(40) },
    })
    rerender({ checks: { ...pending, state: 'pass', pending: 0, runs: [{ name: 'build', state: 'pass' }] } })
    expect(screen.getByRole('note')).toHaveTextContent('Merges into release/current, not main.')
    expect(screen.getByText('+new')).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Description' }))
    await screen.findByRole('heading', { name: 'Refreshed metadata' })
    fireEvent.click(screen.getByRole('tab', { name: 'Checks' }))
    expect(screen.getByRole('link', { name: 'finished-check' })).toBeVisible()
    expect(api.details).toHaveBeenCalledTimes(2)
    expect(api.diff).toHaveBeenCalledTimes(1)
  })

  it('renders replies inside their original comment and suppresses empty reply review wrappers', async () => {
    const entry = {
      author: 'reviewer',
      body: 'Original inline finding',
      url: pr.url,
      createdAt: '2026-01-01',
      kind: 'inline comment',
      path: 'same-file.ts',
    }
    setup({}, undefined, [
      { ...entry, id: '2:10', commentId: 10 },
      { ...entry, id: '2:20', commentId: 20, body: 'Different finding on the same file' },
      { ...entry, id: '1:30', kind: 'commented', reviewId: 30, body: '', createdAt: '2026-01-02' },
      {
        ...entry,
        id: '2:40',
        commentId: 40,
        reviewId: 30,
        replyTo: 10,
        body: 'Fix for the original finding',
        createdAt: '2026-01-02',
      },
    ])
    await screen.findByRole('heading', { name: 'Complete description' })
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }))
    const parent = screen.getByText('Original inline finding').closest('.pr-quick-comment')!
    expect(parent).toContainElement(screen.getByText('Fix for the original finding'))
    expect(screen.getByText('Fix for the original finding').closest('.pr-quick-reply')).not.toBeNull()
    expect(
      screen.getByText('Different finding on the same file').closest('.pr-quick-comment'),
    ).not.toContainElement(screen.getByText('Fix for the original finding'))
    expect(screen.queryByText('No review body.')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Conversation/ })).toHaveTextContent('3 entries · 1 reply')
  })

  it('highlights the actual non-main merge target and inspects conflicts on demand', async () => {
    const { api } = setup({ baseRefName: 'release', conflicting: true })
    expect(screen.getByRole('note')).toHaveTextContent('Merges into release, not main.')
    expect(screen.getByRole('note')).toHaveTextContent('Diff tab still compares against origin/main')
    expect(api.conflicts).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'View conflicts' }))
    expect(await screen.findByText('No merge conflicts')).toBeVisible()
    expect(api.conflicts).toHaveBeenCalledWith('acme/widgets', 12)
    expect(screen.queryByRole('button', { name: 'View conflicts' })).not.toBeInTheDocument()
  })

  it('uses the freshly fetched merge target if the PR was retargeted after the HUD polled', async () => {
    setup({}, 'stacked-base')
    expect(await screen.findByRole('note')).toHaveTextContent('Merges into stacked-base, not main.')
  })

  it('keeps the rendered description mounted when the panel re-renders with the same text', async () => {
    const diagram = 'https://github.com/user-attachments/assets/ae328c6b-f0ea-4b47-8b77-ad5ae9424e6f'
    const { rerender } = setup({}, undefined, undefined, `See [the docs](https://example.com/docs).\n\n![Architecture](${diagram})`)
    const link = await screen.findByRole('link', { name: 'the docs' })
    await waitFor(() => expect(screen.getByAltText('Architecture')).toHaveAttribute('src', 'data:image/svg+xml;base64,PHN2Zy8+'), { timeout: 5000 })
    const image = screen.getByAltText('Architecture')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noreferrer')
    expect(link).not.toHaveAttribute('node')

    rerender({ title: 'Renamed while the description is open' })

    expect(screen.getByRole('link', { name: 'the docs' })).toBe(link)
    expect(screen.getByAltText('Architecture')).toBe(image)
  }, 10_000)

  it('renders GitHub HTML while removing scripts and unsafe link protocols', async () => {
    setup()
    expect(await screen.findByText('Badge text')).toHaveProperty('tagName', 'SUB')
    expect(document.querySelector('.pr-quick-markdown script')).toBeNull()
    expect(screen.getByText('Unsafe link')).not.toHaveAttribute('href')
  })

  it('renders complete Markdown, checks, conversation, and lazily loaded diff files', async () => {
    const { api } = setup()
    expect(await screen.findByRole('heading', { name: 'Complete description' })).toBeVisible()
    expect(api.diff).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('tab', { name: 'Checks' }))
    expect(screen.getByRole('link', { name: 'build' })).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }))
    expect(screen.getByText('Complete comment')).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: /Diff/ }))
    expect(await screen.findByText('+new')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /image.png/ }))
    expect(screen.getByText(/GitHub did not provide a text patch/)).toBeVisible()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter diff files' }), {
      target: { value: 'nope' },
    })
    expect(screen.getByText('No matching files.')).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Description' }))
    fireEvent.click(screen.getByRole('tab', { name: /Diff/ }))
    expect(api.diff).toHaveBeenCalledTimes(1)
  })

  it('supports keyboard tabs, Escape, and focus restoration', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const { onClose } = setup()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close PR quick look' })).toHaveFocus())
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Description' }), { key: 'ArrowRight' })
    expect(screen.getByRole('tab', { name: 'Checks' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    cleanup()
    expect(opener).toHaveFocus()
    opener.remove()
  })
})
