import { useEffect, useRef, useState } from 'react'
import type { PanePrSummary, PrSummary, PrsApiClient } from './prsApi'
import { cachedPrSummary, markPrMerged, refreshPanePrs } from './prStore'
import { PrQuickLookView, type PrQuickLookTab } from './PrQuickLook'
import { prMergeAction, prMergeDisabledReason } from '../shared/pr-merge'
import { MergeScopeNotice } from './MergeScopeNotice'
import { GitDiffView } from './GitDiffView'
import type { GitDiffApiClient } from './gitApi'
import type { IdeFilePosition } from '../shared/ide-position'
import './git-diff.css'

export function PrPanel({ paneId, panePath, source, api, gitApi, visible, selection, onSelectionApplied, onOpenInIde }: {
  paneId: string
  panePath: string
  source: PanePrSummary
  api: PrsApiClient
  gitApi: GitDiffApiClient
  visible: boolean
  selection?: { tab: PrQuickLookTab; revision: number }
  onSelectionApplied?(): void
  onOpenInIde?(file: string, position?: IdeFilePosition): void
}) {
  const known = source.preview ?? cachedPrSummary(api, source.repo, source.number)
  const [resolved, setResolved] = useState<{ api: PrsApiClient; repo: string; pr: PrSummary } | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [merging, setMerging] = useState(false)
  const [mergeError, setMergeError] = useState('')
  const mergeInFlight = useRef(false)
  const fetched = resolved?.api === api && resolved.repo === source.repo && resolved.pr.number === source.number ? resolved.pr : undefined
  const full = known ?? fetched
  // Pane membership and status stay authoritative even when an older daemon omits preview.
  const pr = full ? { ...full, ...source } : undefined
  useEffect(() => {
    if (known || !visible) return
    let active = true
    setError('')
    api.list(source.repo, 'all', { scope: 'everyone', ...(retry ? { refresh: true } : {}) })
      .then((list) => {
        if (!active) return
        const found = list.pullRequests.find((candidate) => candidate.number === source.number)
        if (!found) throw new Error('This PR is unavailable in the repository list. Refresh PR, then retry.')
        setResolved({ api, repo: source.repo, pr: found })
      })
      .catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : 'Unable to load PR') })
    return () => { active = false }
  }, [api, source.repo, source.number, source.updatedAt, known, visible, retry])
  const refresh = () => refreshPanePrs(api, paneId).then(() => { setRetry((value) => value + 1) })
  const merge = async () => {
    if (!pr || mergeInFlight.current || prMergeDisabledReason(pr)) return
    mergeInFlight.current = true
    setMerging(true)
    setMergeError('')
    try {
      const { numbers = [pr.number] } = await api.merge(source.repo, pr.number, pr.headRefOid, pr.baseRefName || undefined, pr.stack)
      for (const number of numbers) markPrMerged(api, source.repo, number)
      await refresh()
    } catch (cause) {
      setMergeError(cause instanceof Error ? cause.message : 'Unable to merge pull request')
      await refresh()
    } finally {
      mergeInFlight.current = false
      setMerging(false)
    }
  }
  const comparisonHint = <p>Comparison commits must be available in this pane’s repository.{' '}
    <a href={`${pr?.url ?? source.url}/files`} target="_blank" rel="noreferrer">Open on GitHub</a>
  </p>
  const diffView = (diffVisible: boolean) => pr?.baseRefOid && pr.headRefOid
    ? <GitDiffView key={`${pr.baseRefOid}:${pr.headRefOid}`} paneId={paneId} panePath={panePath} api={gitApi}
        initialSummary={null} visible={diffVisible} comparison={{ base: pr.baseRefOid, head: pr.headRefOid,
          ...(pr.baseRefName ? { baseFallbackRepo: source.repo, baseFallbackBranch: pr.baseRefName } : {}),
          baseLabel: pr.baseRefName || pr.baseRefOid.slice(0, 7), headLabel: pr.headRefName || pr.headRefOid.slice(0, 7) }}
        errorHint={comparisonHint} onOpenInIde={onOpenInIde} />
    : <div className="pr-quick-message" role="alert">The PR’s comparison commits are unavailable.{comparisonHint}</div>
  return <div className="pr-quick-embedded">
    {error ? <p role="alert" className="pr-quick-message">{error} <button type="button" onClick={() => { void refresh() }}>Refresh PR</button></p> : null}
    {pr ? <PrQuickLookView diffView={diffView} pr={pr} repo={source.repo} api={api} visible={visible} selection={selection} onSelectionApplied={onSelectionApplied} onRefresh={refresh} actions={<>
      <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(String(pr.number)).catch(() => undefined) }}>Copy #</button>
      <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(pr.headRefName).catch(() => undefined) }}>Copy branch</button>
      <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(pr.url).catch(() => undefined) }}>Copy URL</button>
      {pr.state === 'open' ? <button type="button" className="pr-pop-btn primary" disabled={merging || Boolean(prMergeDisabledReason(pr))}
        title={prMergeDisabledReason(pr) ?? prMergeAction(pr.stack).title} onClick={() => { void merge() }}>{merging ? 'Merging…' : prMergeAction(pr.stack).label}</button> : null}
      {pr.state === 'open' ? <MergeScopeNotice api={api} error={mergeError} as="span" errorClassName="pr-pop-merge-error" warningClassName="pr-pop-merge-warning" /> : null}
    </>} /> : !error ? <p role="status" className="pr-quick-message">Loading quick look…</p> : null}
  </div>
}
