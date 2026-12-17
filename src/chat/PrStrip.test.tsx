// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PanePrSummary, PrsApiClient } from '../prsApi'
import type { PrAutofixStatus, PrSummary } from '../../shared/pr-types'
import type { PrMergeResult } from '../../shared/pr-merge'
import { refreshPanePrs } from '../prStore'
import { DISMISSED_PRS_STORAGE_KEY, fixAndMergePrompt, fixConflictsPrompt, MINIMISED_PR_STRIPS_STORAGE_KEY, PrStrip, resetFixRequests } from './PrStrip'

const targetId = '123e4567-e89b-42d3-a456-426614174000'
function pr(number: number, state: PanePrSummary['state'] = 'open'): PanePrSummary {
  return { repo: 'acme/widgets', number, state, title: `Change ${number}`, url: `https://github.com/acme/widgets/pull/${number}`, isDraft: false,
    createdAt: '', updatedAt: '', additions: 125, deletions: 16, conflicting: false, unresolvedThreads: 0, threadsTruncated: false, reviewDecision: null,
    checks: { state: 'fail', total: 9, failed: 2, pending: 1, skipped: 3, runs: [], truncated: false } }
}
const head = 'a'.repeat(40)
function mergeable(number: number, patch: Partial<PrSummary> = {}): PanePrSummary {
  const base = pr(number)
  const preview = { number, title: base.title, url: base.url, state: 'open', isDraft: false, author: 'me', bodyExcerpt: '', additions: 1, deletions: 1, changedFiles: 1,
    commitCount: 1, unresolvedThreads: 0, threadsTruncated: false, reviewDecision: null, reviews: [], requestedReviewers: [], conflicting: false,
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', checks: null, createdAt: '', updatedAt: '', headRefName: 'feature', baseRefName: 'main',
    headRefOid: head, baseRefOid: 'b'.repeat(40), viewerIsAuthor: true, viewerReviewRequested: false, commandoMarker: null, ...patch } satisfies PrSummary
  return { ...base, preview }
}
const status = (patch: Partial<PrAutofixStatus> = {}): PrAutofixStatus => ({ repo: 'acme/widgets', number: 12, targetId, enabled: true, status: 'watching', rounds: 0, lastEventAt: null, ...patch })
function setup(prs = [pr(12)], current: PrAutofixStatus | null = null, onOpenPr?: (repo: string, number: number, tab: string) => void, agent: { onSend?: (text: string) => string | void; agentConnected?: boolean } = {}) {
  const api = {
    pane: vi.fn(async () => ({ targetId, totalCount: prs.length, pullRequests: prs, truncated: false, fetchedAt: Date.now() })),
    autofixStatus: vi.fn(async () => current),
    setAutofix: vi.fn(async (_repo: string, _number: number, enabled: boolean, _pane: string) => status({ enabled, status: enabled ? 'watching' : 'stopped', ...(!enabled ? { reason: 'Disabled' } : {}) })),
    list: vi.fn(async () => { throw new Error('unused') }),
    merge: vi.fn(async (_repo: string, _number: number, _head: string, _base?: string): Promise<PrMergeResult> => ({ merged: true })),
  } satisfies Pick<PrsApiClient, 'pane' | 'list' | 'merge' | 'autofixStatus' | 'setAutofix'>
  const view = render(<PrStrip paneId="%1" api={api} connected {...(onOpenPr ? { onOpenPr } : {})} {...agent} />)
  return Object.assign(api, { view })
}
afterEach(() => { cleanup(); window.localStorage.clear(); resetFixRequests() })
async function openCi() {
  fireEvent.click(await screen.findByRole('button', { name: 'CI monitoring for PR #12' }))
  await screen.findByText('CI monitoring')
  await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
  return screen.getByRole('dialog')
}

describe('chat PR strip', () => {
  it('leaves out PRs the pane only pushed to, reviewed or commented on', async () => {
    const api = setup([pr(12)])
    api.pane.mockResolvedValue({ targetId, totalCount: 1, pullRequests: [pr(12)], truncated: false, fetchedAt: Date.now(),
      impacted: [{ ...pr(30), relation: 'reviewed', impactedAt: 1 }] } as never)
    api.view.unmount()
    render(<PrStrip paneId="%2" api={api} connected />)
    const section = await screen.findByRole('region', { name: 'Linked pull requests' })
    expect(within(section).queryByText('#30')).not.toBeInTheDocument()
    expect(within(section).getByText('#12')).toBeInTheDocument()
  })

  it('renders every PR with open PRs first, diffs and external links', async () => {
    setup([pr(10, 'merged'), pr(11, 'closed'), pr(12), pr(13)])
    const section = await screen.findByRole('region', { name: 'Linked pull requests' })
    expect(within(section).getAllByRole('link').map((link) => link.textContent)).toEqual([
      '#12', 'Change 12', '#13', 'Change 13', '#10', 'Change 10', '#11', 'Change 11',
    ])
    expect(screen.getAllByText('+125')).toHaveLength(4)
    expect(screen.getAllByText('−16')).toHaveLength(4)
    const number = screen.getByRole('link', { name: 'Open PR #12 on GitHub' })
    expect(number).toHaveAttribute('href', 'https://github.com/acme/widgets/pull/12')
    expect(number).toHaveAttribute('target', '_blank')
    expect(screen.getByRole('link', { name: 'Change 12' })).toHaveAttribute('href', 'https://github.com/acme/widgets/pull/12')
    expect(screen.getByText('Merged').closest('.chat-pr-row')).toHaveClass('merged')
    expect(screen.getByText('Closed').closest('.chat-pr-row')).toHaveClass('closed')
    expect(screen.queryByRole('button', { name: 'CI monitoring for PR #10' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Show \d+ more/ })).not.toBeInTheDocument()
  })

  it('hides dismissed PRs behind Show more, restores them, and remembers dismissals per pane', async () => {
    const { view } = setup([pr(10, 'merged'), pr(12), pr(13)])
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss PR #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss PR #10' }))
    const section = screen.getByRole('region', { name: 'Linked pull requests' })
    expect(within(section).getAllByRole('link').map((link) => link.textContent)).toEqual(['#13', 'Change 13'])
    expect(JSON.parse(window.localStorage.getItem(DISMISSED_PRS_STORAGE_KEY) ?? '[]')).toEqual([`${targetId}:acme/widgets#12`, `${targetId}:acme/widgets#10`])

    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }))
    expect(within(section).getAllByRole('link').map((link) => link.textContent)).toEqual([
      '#13', 'Change 13', '#12', 'Change 12', '#10', 'Change 10',
    ])
    expect(screen.getByRole('link', { name: 'Open PR #12 on GitHub' }).closest('.chat-pr-row')).toHaveClass('dismissed')
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }))
    expect(screen.queryByRole('link', { name: 'Open PR #12 on GitHub' })).not.toBeInTheDocument()

    view.unmount()
    setup([pr(10, 'merged'), pr(12), pr(13)])
    fireEvent.click(await screen.findByRole('button', { name: 'Show 2 more' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore PR #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore PR #10' }))
    expect(screen.getByRole('link', { name: 'Open PR #12 on GitHub' }).closest('.chat-pr-row')).not.toHaveClass('dismissed')
    expect(screen.queryByRole('button', { name: /^Show/ })).not.toBeInTheDocument()
    expect(JSON.parse(window.localStorage.getItem(DISMISSED_PRS_STORAGE_KEY) ?? '[]')).toEqual([])
  })

  it('dismisses every shown PR at once and restores them from Show more', async () => {
    setup([pr(10, 'merged'), pr(11, 'merged'), pr(12)])
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss PR #11' }))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }))
    const section = screen.getByRole('region', { name: 'Linked pull requests' })
    expect(within(section).queryAllByRole('link')).toEqual([])
    expect(screen.queryByRole('button', { name: 'Dismiss all' })).not.toBeInTheDocument()
    expect(JSON.parse(window.localStorage.getItem(DISMISSED_PRS_STORAGE_KEY) ?? '[]')).toEqual(
      [11, 12, 10].map((number) => `${targetId}:acme/widgets#${number}`))
    fireEvent.click(screen.getByRole('button', { name: 'Show 3 more' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore PR #10' }))
    expect(screen.getByRole('link', { name: 'Open PR #10 on GitHub' }).closest('.chat-pr-row')).not.toHaveClass('dismissed')
  })

  it('dismisses only merged and closed PRs with Dismiss finished', async () => {
    setup([pr(10, 'merged'), pr(11, 'closed'), pr(12)])
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss finished' }))
    const section = screen.getByRole('region', { name: 'Linked pull requests' })
    expect(within(section).getAllByRole('link').map((link) => link.textContent)).toEqual(['#12', 'Change 12'])
    expect(JSON.parse(window.localStorage.getItem(DISMISSED_PRS_STORAGE_KEY) ?? '[]')).toEqual(
      [10, 11].map((number) => `${targetId}:acme/widgets#${number}`))
    expect(screen.getByRole('button', { name: 'Show 2 more' })).toBeInTheDocument()
  })

  it('reports dismissed PRs so their side-panel tabs can close, but not restored ones', async () => {
    const onDismissPrs = vi.fn()
    const api = { pane: vi.fn(async () => ({ targetId, totalCount: 3, pullRequests: [pr(10, 'merged'), pr(11, 'closed'), pr(12)], truncated: false, fetchedAt: Date.now() })),
      autofixStatus: vi.fn(async () => null), setAutofix: vi.fn(), list: vi.fn(), merge: vi.fn() }
    render(<PrStrip paneId="%1" api={api as never} connected onDismissPrs={onDismissPrs} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss finished' }))
    expect(onDismissPrs).toHaveBeenLastCalledWith([expect.objectContaining({ number: 10 }), expect.objectContaining({ number: 11 })])
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss PR #12' }))
    expect(onDismissPrs).toHaveBeenLastCalledWith([expect.objectContaining({ number: 12 })])
    fireEvent.click(screen.getByRole('button', { name: 'Show 3 more' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore PR #12' }))
    expect(onDismissPrs).toHaveBeenCalledTimes(2)
  })

  it('offers Dismiss finished only when open and finished PRs are both shown', async () => {
    const { view } = setup([pr(10, 'merged'), pr(11, 'merged')])
    expect(await screen.findByRole('button', { name: 'Dismiss all' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Dismiss finished' })).not.toBeInTheDocument()
    view.unmount()
    setup([pr(12), pr(13)])
    expect(await screen.findByRole('button', { name: 'Dismiss all' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Dismiss finished' })).not.toBeInTheDocument()
    expect(document.querySelector('.chat-pr-dismiss-all')).toHaveTextContent(/^Dismiss all$/)
  })

  it('shows the shared HUD status chips for open PRs only', async () => {
    const open = { ...pr(12), unresolvedThreads: 7, unansweredThreads: 2, conflicting: true }
    setup([open, { ...pr(10, 'merged'), unresolvedThreads: 4 }])
    const row = (await screen.findByRole('link', { name: 'Open PR #12 on GitHub' })).closest('.chat-pr-row') as HTMLElement
    for (const chip of ['✗ 2 failing', '2 unanswered', '5 unresolved', '⚠ conflicts']) expect(within(row).getByText(chip)).toBeInTheDocument()
    const merged = screen.getByText('Merged').closest('.chat-pr-row') as HTMLElement
    expect(within(merged).queryByText(/unresolved|unanswered|failing/)).not.toBeInTheDocument()
  })

  it('opens GitHub from the PR number and the side panel from the title', async () => {
    const onOpenPr = vi.fn()
    setup([pr(12)], null, onOpenPr)
    const number = await screen.findByRole('link', { name: 'Open PR #12 on GitHub' })
    expect(fireEvent.click(number)).toBe(true)
    expect(onOpenPr).not.toHaveBeenCalled()
    const title = screen.getByRole('link', { name: 'Change 12' })
    expect(fireEvent.click(title)).toBe(false)
    expect(onOpenPr).toHaveBeenCalledWith('acme/widgets', 12, 'Description')
    expect(fireEvent.click(title, { metaKey: true })).toBe(true)
    expect(onOpenPr).toHaveBeenCalledTimes(1)
  })

  it('opens the matching PR sub-tab from each status chip and keeps GitHub links for modified clicks', async () => {
    const onOpenPr = vi.fn()
    setup([{ ...pr(12), unresolvedThreads: 7, unansweredThreads: 2, conflicting: true }], null, onOpenPr)
    const url = 'https://github.com/acme/widgets/pull/12'
    const chips = [
      ['Open diff for PR #12: +125 -16', `${url}/files`, 'Diff'],
      ['Open checks for PR #12: ✗ 2 failing', `${url}/checks`, 'Checks'],
      ['Open conversation for PR #12: 2 unanswered', url, 'Conversation'],
      ['Open conversation for PR #12: 5 unresolved', url, 'Conversation'],
      ['Open conflicts for PR #12: ⚠ conflicts', url, 'Conflicts'],
    ] as const
    await screen.findByRole('link', { name: 'Open PR #12 on GitHub' })
    for (const [name, href, tab] of chips) {
      const chip = screen.getByRole('link', { name })
      expect(chip).toHaveAttribute('href', href)
      expect(chip).toHaveAttribute('target', '_blank')
      onOpenPr.mockClear()
      expect(fireEvent.click(chip)).toBe(false)
      expect(onOpenPr).toHaveBeenCalledWith('acme/widgets', 12, tab)
      for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }]) expect(fireEvent.click(chip, modifier)).toBe(true)
      expect(onOpenPr).toHaveBeenCalledTimes(1)
    }
  })

  it('leaves the status chips as plain text without an in-app opener', async () => {
    setup([{ ...pr(12), unresolvedThreads: 2, conflicting: true }])
    const row = (await screen.findByRole('link', { name: 'Open PR #12 on GitHub' })).closest('.chat-pr-row') as HTMLElement
    expect(within(row).getAllByRole('link')).toHaveLength(2)
    for (const chip of ['✗ 2 failing', '2 unanswered', '⚠ conflicts']) expect(within(row).getByText(chip).tagName).toBe('SPAN')
  })

  it('shows grouped check counts, a checks link, and toggles monitoring through the API', async () => {
    const api = setup()
    const dialog = await openCi()
    for (const [label, count] of [['Passed', '3'], ['Failed', '2'], ['Pending', '1'], ['Skipped', '3']]) {
      expect(within(dialog).getByText(label).parentElement).toHaveTextContent(count)
    }
    expect(within(dialog).getByRole('link', { name: 'Open checks for PR #12' })).toHaveAttribute('href', 'https://github.com/acme/widgets/pull/12/checks')
    const checkbox = screen.getByRole('checkbox', { name: 'Auto-fix CI & address comments' })
    expect(checkbox).not.toBeChecked()
    fireEvent.click(checkbox)
    await waitFor(() => expect(checkbox).toBeChecked())
    expect(api.setAutofix).toHaveBeenCalledWith('acme/widgets', 12, true, '%1')
    expect(screen.getByRole('status')).toHaveTextContent('Watching for CI failures and new comments')
    fireEvent.click(checkbox)
    await waitFor(() => expect(checkbox).not.toBeChecked())
    expect(api.setAutofix).toHaveBeenLastCalledWith('acme/widgets', 12, false, '%1')
    expect(screen.getByRole('status')).toHaveTextContent('Stopped · Disabled')
  })

  it('omits zero count rows and closes with Escape or an outside click', async () => {
    const passing = pr(12)
    passing.checks = { state: 'pass', total: 1, failed: 0, pending: 0, runs: [{ name: 'test', state: 'pass' }], truncated: false }
    setup([passing])
    let dialog = await openCi()
    expect(within(dialog).getByText('Passed')).toBeInTheDocument()
    for (const label of ['Failed', 'Pending', 'Skipped']) expect(within(dialog).queryByText(label)).not.toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('CI monitoring')).not.toBeInTheDocument())
    dialog = await openCi()
    fireEvent.mouseDown(document.body)
    fireEvent.mouseUp(document.body)
    fireEvent.click(document.body)
    await waitFor(() => expect(screen.queryByText('CI monitoring')).not.toBeInTheDocument())
  })

  it.each([
    [status({ status: 'fix-requested', rounds: 2 }), 'Fix requested · round 2/5'],
    [status({ status: 'capped', rounds: 5 }), 'Stopped after 5 rounds'],
    [status({ status: 'stopped', enabled: false, reason: 'PR merged' }), 'Stopped · PR merged'],
  ])('shows persisted status and last event time', async (current, text) => {
    setup([pr(12)], { ...current, lastEventAt: 1000 })
    await openCi()
    expect(screen.getByRole('status')).toHaveTextContent(text)
    expect(screen.getByText(/Last event:/)).toHaveAttribute('dateTime', '1970-01-01T00:00:01.000Z')
  })

  it('shows API errors without optimistically enabling monitoring', async () => {
    const api = setup()
    api.setAutofix.mockRejectedValue(new Error('Pane no longer exists'))
    await openCi()
    fireEvent.click(screen.getByRole('checkbox'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Pane no longer exists')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
  })

  it('merges a mergeable PR from the CI menu and refreshes the pane', async () => {
    const api = setup([mergeable(12)])
    await openCi()
    const button = screen.getByRole('button', { name: 'Merge PR' })
    expect(button).toBeEnabled()
    const calls = api.pane.mock.calls.length
    fireEvent.click(button)
    await waitFor(() => expect(api.merge).toHaveBeenCalledWith('acme/widgets', 12, head, 'main', undefined))
    await waitFor(() => expect(api.pane.mock.calls.length).toBeGreaterThan(calls))
  })

  it.each([
    [mergeable(12, { mergeStateStatus: 'BLOCKED' }), 'GitHub reports unmet merge requirements'],
    [mergeable(12, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }), 'Resolve merge conflicts on GitHub first'],
    [pr(12), 'Checking merge readiness'],
  ])('disables merging and explains why when GitHub blocks it', async (blocked, reason) => {
    const api = setup([blocked])
    await openCi()
    const button = screen.getByRole('button', { name: 'Merge PR' })
    expect(button).toBeDisabled()
    expect(screen.getByText(reason)).toBeInTheDocument()
    fireEvent.click(button)
    expect(api.merge).not.toHaveBeenCalled()
  })

  it('says a stacked PR merges with the ones below it, and tells the agent how', async () => {
    const onSend = vi.fn()
    const stacked = (number: number, position: number) => ({ ...mergeable(number), stack: { number: 7, position, size: 3, baseRefName: 'main' } })
    const api = setup([stacked(11, 1), stacked(12, 2)], null, undefined, { onSend })
    api.merge.mockResolvedValue({ merged: true, numbers: [11, 12] })
    const dialog = await openCi()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fix & merge' }))
    expect(onSend.mock.calls[0]![0]).toContain('2 of 3 in GitHub stack #7')
    expect(onSend.mock.calls[0]![0]).toContain('repos/acme/widgets/pulls/12/merge-async')
    expect(onSend.mock.calls[0]![0]).not.toContain('--match-head-commit')
    const merge = within(dialog).getByRole('button', { name: 'Merge PR & stack below' })
    expect(merge).toHaveAttribute('title', 'Merge this pull request and the open ones below it in stack #7')
    fireEvent.click(merge)
    expect(api.merge).toHaveBeenCalledWith('acme/widgets', 12, head, 'main', expect.objectContaining({ number: 7, position: 2 }))
    await waitFor(() => expect(screen.getAllByText('Merged')).toHaveLength(2))
  })

  it('asks the chat\'s agent to fix merge conflicts, once per head commit', async () => {
    const onSend = vi.fn()
    setup([mergeable(12, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })], null, undefined, { onSend })
    const dialog = await openCi()
    const merge = within(dialog).getByRole('button', { name: 'Merge PR' })
    const fix = within(dialog).getByRole('button', { name: 'Fix conflicts' })
    // Directly below Merge PR, above the reason merging is blocked.
    expect(merge.compareDocumentPosition(fix) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(fix.compareDocumentPosition(within(dialog).getByText('Resolve merge conflicts on GitHub first')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(fix)
    expect(onSend).toHaveBeenCalledWith(fixConflictsPrompt({ repo: 'acme/widgets', number: 12, url: 'https://github.com/acme/widgets/pull/12', baseRefName: 'main' }))
    expect(within(dialog).getByRole('button', { name: 'Fix requested' })).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fix requested' }))
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('offers Fix conflicts from the pane\'s own conflict status before GitHub\'s preview loads', async () => {
    const onSend = vi.fn()
    setup([{ ...pr(12), conflicting: true }], null, undefined, { onSend })
    await openCi()
    fireEvent.click(screen.getByRole('button', { name: 'Fix conflicts' }))
    expect(onSend.mock.calls[0]![0]).toContain('Resolve the merge conflicts on acme/widgets#12: https://github.com/acme/widgets/pull/12')
  })

  it.each([
    ['without conflicts', [mergeable(12)], { onSend: vi.fn() }],
    ['outside a chat', [mergeable(12, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })], {}],
  ] as const)('hides Fix conflicts %s', async (_label, prs, agent) => {
    setup([...prs], null, undefined, agent)
    await openCi()
    expect(screen.queryByRole('button', { name: 'Fix conflicts' })).not.toBeInTheDocument()
  })

  it('lets Fix conflicts be tried again when the daemon refuses the send', async () => {
    const onSend = vi.fn(() => 'chat-send-7')
    const api = setup([mergeable(12, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })], null, undefined, { onSend })
    await openCi()
    fireEvent.click(screen.getByRole('button', { name: 'Fix conflicts' }))
    expect(screen.getByRole('button', { name: 'Fix requested' })).toBeDisabled()
    // An unrelated refusal leaves the request in place.
    api.view.rerender(<PrStrip paneId="%1" api={api} connected onSend={onSend} sendError={{ message: 'Not connected', refused: [{ requestId: 'chat-send-1' }] }} />)
    expect(screen.getByRole('button', { name: 'Fix requested' })).toBeDisabled()
    api.view.rerender(<PrStrip paneId="%1" api={api} connected onSend={onSend} sendError={{ message: 'Not connected', refused: [{ requestId: 'chat-send-7' }] }} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Fix conflicts' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Fix conflicts' }))
    expect(onSend).toHaveBeenCalledTimes(2)
  })

  it('disables Fix conflicts while the agent is disconnected', async () => {
    const onSend = vi.fn()
    setup([mergeable(12, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })], null, undefined, { onSend, agentConnected: false })
    await openCi()
    expect(screen.getByRole('button', { name: 'Fix conflicts' })).toBeDisabled()
  })

  it('names the base branch and rules out rebasing and merging in the prompt', () => {
    expect(fixConflictsPrompt({ repo: 'acme/widgets', number: 12, url: 'https://github.com/acme/widgets/pull/12', baseRefName: 'main' })).toBe([
      'Resolve the merge conflicts on acme/widgets#12: https://github.com/acme/widgets/pull/12',
      'Merge the base branch `main` into the PR branch, resolve each conflict keeping the intent of both sides, run the checks, and push.',
      'Do not rebase or force-push, and do not merge the PR.',
    ].join('\n'))
  })

  it('asks the chat\'s agent to fix and merge a blocked PR, and keeps it requested across the agent\'s pushes', async () => {
    const onSend = vi.fn()
    const blocked = mergeable(12, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })
    const api = setup([blocked], null, undefined, { onSend })
    const dialog = await openCi()
    const merge = within(dialog).getByRole('button', { name: 'Merge PR' })
    const fixAndMerge = within(dialog).getByRole('button', { name: 'Fix & merge' })
    // Directly below Merge PR, above Fix conflicts.
    expect(merge.compareDocumentPosition(fixAndMerge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(fixAndMerge.compareDocumentPosition(within(dialog).getByRole('button', { name: 'Fix conflicts' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(fixAndMerge)
    expect(onSend).toHaveBeenCalledWith(fixAndMergePrompt({ repo: 'acme/widgets', number: 12, url: 'https://github.com/acme/widgets/pull/12', baseRefName: 'main' }))
    // Fixing the conflicts is part of the request, so Fix conflicts isn't offered on top of it.
    expect(within(dialog).getByRole('button', { name: 'Fix & merge requested' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Fix requested' })).toBeDisabled()
    // The agent's own push changes the head without making the request sendable again.
    const pushed = mergeable(12, { mergeStateStatus: 'BLOCKED', headRefOid: 'b'.repeat(40) })
    api.pane.mockResolvedValue({ targetId, totalCount: 1, pullRequests: [pushed], truncated: false, fetchedAt: Date.now() })
    await act(() => refreshPanePrs(api, '%1'))
    expect(within(dialog).getByText('GitHub reports unmet merge requirements')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Fix & merge requested' }))
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('offers Fix & merge on a mergeable PR, retries after a refused send, and needs a connected agent', async () => {
    const onSend = vi.fn(() => 'chat-send-9')
    const api = setup([mergeable(12)], null, undefined, { onSend })
    await openCi()
    fireEvent.click(screen.getByRole('button', { name: 'Fix & merge' }))
    expect(screen.getByRole('button', { name: 'Fix & merge requested' })).toBeDisabled()
    api.view.rerender(<PrStrip paneId="%1" api={api} connected onSend={onSend} sendError={{ message: 'Not connected', refused: [{ requestId: 'chat-send-9' }] }} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Fix & merge' })).toBeEnabled())
    api.view.rerender(<PrStrip paneId="%1" api={api} connected onSend={onSend} agentConnected={false} />)
    expect(screen.getByRole('button', { name: 'Fix & merge' })).toBeDisabled()
  })

  it('still offers Fix & merge after Fix conflicts, and remembers it when the popover remounts', async () => {
    const onSend = vi.fn()
    const api = setup([mergeable(12, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })], null, undefined, { onSend })
    await openCi()
    fireEvent.click(screen.getByRole('button', { name: 'Fix conflicts' }))
    fireEvent.click(screen.getByRole('button', { name: 'Fix & merge' }))
    expect(onSend).toHaveBeenCalledTimes(2)
    expect(onSend).toHaveBeenLastCalledWith(expect.stringMatching(/^Fix and merge acme\/widgets#12/))
    // Minimising or dismissing the strip unmounts the popover; the request must not be offered again.
    api.view.unmount()
    render(<PrStrip paneId="%1" api={api} connected onSend={onSend} />)
    await openCi()
    expect(screen.getByRole('button', { name: 'Fix & merge requested' })).toBeDisabled()
  })

  it('does not carry a Fix & merge request over to another pane that reuses the pane id', async () => {
    const onSend = vi.fn()
    const api = setup([mergeable(12)], null, undefined, { onSend })
    await openCi()
    fireEvent.click(screen.getByRole('button', { name: 'Fix & merge' }))
    api.view.unmount()
    api.pane.mockResolvedValue({ targetId: '123e4567-e89b-42d3-a456-426614174999', totalCount: 1, pullRequests: [mergeable(12)], truncated: false, fetchedAt: Date.now() })
    // The cached list still names the old target until the refresh lands.
    render(<PrStrip paneId="%1" api={api} connected onSend={onSend} />)
    await act(() => refreshPanePrs(api, '%1'))
    await openCi()
    expect(screen.getByRole('button', { name: 'Fix & merge' })).toBeEnabled()
  })

  it('does not offer Fix & merge on a draft', async () => {
    const onSend = vi.fn()
    setup([{ ...mergeable(12, { isDraft: true }), isDraft: true }], null, undefined, { onSend })
    await openCi()
    const button = screen.getByRole('button', { name: 'Fix & merge' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', 'Draft pull requests cannot be merged')
  })

  it('hides Fix & merge outside a chat', async () => {
    setup([mergeable(12)])
    await openCi()
    expect(screen.queryByRole('button', { name: 'Fix & merge' })).not.toBeInTheDocument()
  })

  it('gives the go-ahead to merge, settles answered threads and conflicts, and says when to stop instead', () => {
    const prompt = fixAndMergePrompt({ repo: 'acme/widgets', number: 12, url: 'https://github.com/acme/widgets/pull/12', baseRefName: 'main' })
    expect(prompt.split('\n')[0]).toBe('Fix and merge acme/widgets#12: https://github.com/acme/widgets/pull/12')
    for (const part of ['explicit go-ahead to merge', 'merge the base branch `main` into the PR branch', 'Do not rebase or force-push',
      'resolve threads that are already addressed or answered', 'wait for the required checks to pass', '--match-head-commit',
      'Do not bypass branch protection', 'submit reviews on my behalf', 'Stop and ask me instead of merging']) expect(prompt).toContain(part)
  })

  it('shows merge failures in the CI menu', async () => {
    const api = setup([mergeable(12)])
    api.merge.mockRejectedValue(new Error('The PR has new commits. Resync and try again.'))
    await openCi()
    fireEvent.click(screen.getByRole('button', { name: 'Merge PR' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The PR has new commits. Resync and try again.')
  })

  it('minimises the whole list to a summary line and remembers it per pane', async () => {
    const failing = pr(13)
    const passing = { ...pr(14), checks: { state: 'pass' as const, total: 1, failed: 0, pending: 0, runs: [], truncated: false } }
    const { view } = setup([pr(10, 'merged'), pr(11, 'closed'), failing, passing])
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss PR #10' }))
    const toggle = screen.getByRole('button', { name: '4 PRs · 2 open · 1 merged · 1 closed · 1 failing' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(toggle)
    const section = screen.getByRole('region', { name: 'Linked pull requests' })
    expect(within(section).queryAllByRole('link')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /Show \d+ more/ })).not.toBeInTheDocument()
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(JSON.parse(window.localStorage.getItem(MINIMISED_PR_STRIPS_STORAGE_KEY) ?? '[]')).toEqual([targetId])

    view.unmount()
    setup([pr(10, 'merged'), pr(11, 'closed'), failing, passing])
    fireEvent.click(await screen.findByRole('button', { name: /^4 PRs/ }))
    expect(screen.getByRole('link', { name: 'Open PR #13 on GitHub' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open PR #10 on GitHub' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show 1 more' })).toBeInTheDocument()
    expect(JSON.parse(window.localStorage.getItem(MINIMISED_PR_STRIPS_STORAGE_KEY) ?? '[]')).toEqual([])
  })

  it('keeps changes another strip saved after this one mounted', async () => {
    setup([pr(12), pr(13)])
    const toggle = await screen.findByRole('button', { name: /^2 PRs/ })
    // Another chat pane's strip saves its own state while this one is on screen.
    window.localStorage.setItem(MINIMISED_PR_STRIPS_STORAGE_KEY, JSON.stringify(['other-pane']))
    window.localStorage.setItem(DISMISSED_PRS_STORAGE_KEY, JSON.stringify(['other-pane:acme/widgets#1']))
    fireEvent.click(toggle)
    expect(JSON.parse(window.localStorage.getItem(MINIMISED_PR_STRIPS_STORAGE_KEY) ?? '[]')).toEqual(['other-pane', targetId])
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss PR #12' }))
    expect(JSON.parse(window.localStorage.getItem(DISMISSED_PRS_STORAGE_KEY) ?? '[]')).toEqual(['other-pane:acme/widgets#1', `${targetId}:acme/widgets#12`])
  })

  it('skips the minimise header for a single PR', async () => {
    setup([pr(12)])
    await screen.findByRole('link', { name: 'Open PR #12 on GitHub' })
    expect(screen.queryByRole('button', { name: /PRs/ })).not.toBeInTheDocument()
  })

  it('renders nothing when no PRs are linked', async () => {
    const api = setup([])
    await waitFor(() => expect(api.pane).toHaveBeenCalled())
    expect(screen.queryByRole('region', { name: 'Linked pull requests' })).not.toBeInTheDocument()
  })
})
