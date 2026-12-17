import { useHost } from './HostContext'
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Eye, GitPullRequest, GitPullRequestArrow, Pin, PinOff, Plus, RefreshCw } from 'lucide-react'
import {
  createPrsApi,
  type PrsApiClient,
  type PrList,
  type PrScope,
  type PrStateFilter,
  type PrSummary,
  type PrThreads,
} from './prsApi'
import type { PrQuickLookTab } from './PrQuickLook'
import { markPrMerged, useRepoPrs } from './prStore'
import { PrBadges } from './PrBadges'
import { PrStackComposer } from './PrStackComposer'
import { prMergeAction, prMergeDisabledReason } from '../shared/pr-merge'
import { MergeScopeNotice } from './MergeScopeNotice'
import './prs-section.css'

const PrQuickLook = lazy(() => import('./PrQuickLook').then((module) => ({ default: module.PrQuickLook })))

export const PRS_POLL_INTERVAL_MS = 30_000
export const PR_HOVER_DELAY_MS = 350
const PR_HOVER_CLOSE_DELAY_MS = 120
const PR_POP_WIDTH = 260
const PR_POP_MAX_CHECKS = 12

function relativeTime(iso: string): string {
  const then = Date.parse(iso)
  if (!Number.isFinite(then)) return ''
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(then).toLocaleDateString()
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

export function prsNeedAttention(list: PrList | null): boolean {
  if (!list) return false
  return list.pullRequests.some((pr) =>
    pr.state === 'open' && (
      pr.viewerReviewRequested ||
      (pr.viewerIsAuthor && (pr.checks?.state === 'fail' || pr.reviewDecision === 'changes_requested' || pr.conflicting))
    ),
  )
}

function fileName(path: string): string {
  return path.split('/').pop() ?? path
}

function PrPopover({ pr, api, position, threads, threadsFailed, onEnter, onLeave, targetIsLive, onJumpToTarget, merging, mergeError, onMerge }: {
  pr: PrSummary
  api: Pick<PrsApiClient, 'missingMergeScopes'>
  position: { top: number; left: number }
  threads: PrThreads | null
  threadsFailed: boolean
  onEnter: () => void
  onLeave: () => void
  targetIsLive: boolean
  onJumpToTarget?: (targetId: string) => void
  merging: boolean
  mergeError: string
  onMerge: () => void
}) {
  const stateLabel = pr.state === 'open' ? (pr.isDraft ? 'Draft' : 'Open') : pr.state === 'merged' ? 'Merged' : 'Closed'
  const stateClass = pr.state === 'open' ? (pr.isDraft ? 'draft' : 'open') : pr.state
  const pendingReviewers = pr.requestedReviewers.filter((login) => !pr.reviews.some((review) => review.login === login))
  const checkRuns = pr.checks?.runs ?? []
  const mergeDisabledReason = prMergeDisabledReason(pr)
  return createPortal(
    <div
      className="pr-pop"
      data-native-terminal-occluder=""
      style={{ top: position.top, left: position.left, width: PR_POP_WIDTH }}
      role="dialog"
      aria-label={`Details for #${pr.number}`}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onFocus={onEnter}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) onLeave() }}
    >
      <div className="pr-pop-head">
        <span className="pr-pop-num">#{pr.number}</span>
        <span className={`pr-state ${stateClass}`}>{stateLabel}</span>
      </div>
      <div className="pr-pop-title">{pr.title}</div>
      {pr.bodyExcerpt ? <p className="pr-pop-body">{pr.bodyExcerpt}</p> : null}
      <div className="pr-pop-row mono">
        <span className="pr-pop-strong">{pr.headRefName}</span>
        <span className="pr-pop-dim">→</span>
        <span className={pr.baseRefName && pr.baseRefName !== 'main' ? 'pr-target-highlight' : undefined}>{pr.baseRefName}{pr.baseRefName && pr.baseRefName !== 'main' ? ' · merge target, not main' : ''}</span>
      </div>
      {pr.stack ? <div className="pr-pop-row">Stack #{pr.stack.number} · {pr.stack.position} of {pr.stack.size} · targets {pr.stack.baseRefName}</div> : null}
      <div className="pr-pop-row">
        {pr.createdAt ? `opened ${relativeTime(pr.createdAt)}` : 'opened'}
        {pr.author ? ` by ${pr.author}` : ''} · {formatCount(pr.commitCount)} commits · {formatCount(pr.changedFiles)} files
      </div>
      {pr.reviews.length > 0 || pendingReviewers.length > 0 ? (
        <div className="pr-pop-sec">
          <span className="pr-pop-label">Reviews</span>
          {pr.reviews.map((review) => (
            <span key={review.login} className={`pr-pop-line ${review.state === 'approved' ? 'pass' : 'fail'}`}>
              <span className="pr-pop-glyph">{review.state === 'approved' ? '✓' : '✗'}</span>
              <span>{review.login}</span>
              <span className="pr-pop-dim">{review.state === 'approved' ? 'approved' : 'changes requested'}</span>
            </span>
          ))}
          {pendingReviewers.map((login) => (
            <span key={login} className="pr-pop-line pending">
              <span className="pr-pop-glyph">●</span>
              <span>{login} requested</span>
            </span>
          ))}
        </div>
      ) : null}
      {checkRuns.length > 0 ? (
        <div className="pr-pop-sec">
          <span className="pr-pop-label">
            Checks{pr.checks && pr.checks.failed > 0 ? ` · ${pr.checks.failed} of ${pr.checks.total} failing` : ` · ${checkRuns.length}`}
          </span>
          {checkRuns.slice(0, PR_POP_MAX_CHECKS).map((run) => (
            <span key={run.name} className={`pr-pop-line ${run.state}`}>
              <span className="pr-pop-glyph">{run.state === 'fail' ? '✗' : run.state === 'pending' ? '●' : '✓'}</span>
              <span>{run.name}</span>
            </span>
          ))}
          {checkRuns.length > PR_POP_MAX_CHECKS || pr.checks?.truncated ? (
            <span className="pr-pop-line dim">…more on GitHub</span>
          ) : null}
        </div>
      ) : null}
      {pr.unresolvedThreads > 0 ? (
        <div className="pr-pop-sec">
          <span className="pr-pop-label">Unresolved · {pr.unresolvedThreads}{pr.threadsTruncated ? '+' : ''}</span>
          {threadsFailed ? (
            <span className="pr-pop-line dim">comments unavailable</span>
          ) : !threads ? (
            <span className="pr-pop-line dim">loading comments…</span>
          ) : (
            threads.threads.map((thread, index) => (
              <span key={index} className="pr-pop-thread">
                <span className="pr-pop-strong">{thread.author ?? 'someone'}</span>
                {thread.path ? <span className="pr-pop-dim"> on {fileName(thread.path)}</span> : null}
                {thread.excerpt ? <>: “{thread.excerpt}”</> : null}
              </span>
            ))
          )}
          {threads?.truncated ? <span className="pr-pop-line dim">…more on GitHub</span> : null}
        </div>
      ) : null}
      <div className="pr-pop-actions">
        {targetIsLive && pr.commandoMarker ? (
          <button
            type="button"
            className="pr-pop-btn primary"
            onClick={() => onJumpToTarget?.(pr.commandoMarker!.targetId)}
          >
            Jump to pane
          </button>
        ) : null}
        <a className="pr-pop-btn primary" href={pr.url} target="_blank" rel="noreferrer">Open on GitHub</a>
        <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(String(pr.number)).catch(() => undefined) }}>Copy #</button>
        <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(pr.headRefName).catch(() => undefined) }}>Copy branch</button>
        <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(pr.url).catch(() => undefined) }}>Copy URL</button>
        {pr.state === 'open' ? (
          <button
            type="button"
            className="pr-pop-btn primary pr-merge-btn"
            disabled={merging || Boolean(mergeDisabledReason)}
            title={mergeDisabledReason ?? prMergeAction(pr.stack).title}
            onClick={onMerge}
          >{merging ? 'Merging…' : prMergeAction(pr.stack).label}</button>
        ) : null}
      </div>
      {pr.state === 'open' ? <MergeScopeNotice api={api} error={mergeError} errorClassName="pr-pop-merge-error" warningClassName="pr-pop-merge-warning" /> : null}
    </div>,
    document.body,
  )
}

export function PrCard({ pr: sourcePr, viewer, repo, api, liveTargetIds, targetSessionNames, onJumpToTarget, onOpenQuickLook, onOpenDiff, onMerged, pill }: {
  pr: PrSummary
  viewer: string
  repo: string
  api: ReturnType<typeof createPrsApi>
  liveTargetIds: ReadonlySet<string>
  targetSessionNames?: ReadonlyMap<string, string | undefined>
  onJumpToTarget?: (targetId: string) => void
  onOpenQuickLook?: (pr: PrSummary) => boolean | Promise<boolean | undefined>
  onOpenDiff?: (pr: PrSummary) => boolean | Promise<boolean | undefined>
  onMerged: () => Promise<void>
  pill?: { count: number; sessionName: string; tone: string; status: string }
}) {
  const [merged, setMerged] = useState(false)
  const [merging, setMerging] = useState(false)
  const [mergeError, setMergeError] = useState('')
  const mergeInFlight = useRef(false)
  const pr = merged ? { ...sourcePr, state: 'merged' as const } : sourcePr
  const stateLabel = pr.state === 'open' ? (pr.isDraft ? 'Draft' : 'Open') : pr.state === 'merged' ? 'Merged' : 'Closed'
  const stateClass = pr.state === 'open' ? (pr.isDraft ? 'draft' : 'open') : pr.state
  const attention = pr.state === 'open' && (pr.conflicting || (pr.viewerIsAuthor && pr.checks?.state === 'fail'))
  const targetId = pr.commandoMarker?.targetId
  const targetIsLive = targetId !== undefined && liveTargetIds.has(targetId)
  const sessionName = targetIsLive ? targetSessionNames?.get(targetId) : undefined

  const cardRef = useRef<HTMLElement | null>(null)
  const openTimer = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)
  const [popover, setPopover] = useState<{ top: number; left: number } | null>(null)
  const [threads, setThreads] = useState<PrThreads | null>(null)
  const [threadsFailed, setThreadsFailed] = useState(false)
  const [quickLook, setQuickLook] = useState(false)
  const quickLookRequest = useRef(0)
  const [quickLookSelection, setQuickLookSelection] = useState<{ tab: PrQuickLookTab; revision: number }>({ tab: 'Description', revision: 0 })

  useEffect(() => () => {
    quickLookRequest.current += 1
    if (openTimer.current !== null) window.clearTimeout(openTimer.current)
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
  }, [])

  const openNow = () => {
    const rect = cardRef.current?.getBoundingClientRect()
    if (!rect) return
    // The HUD hugs the right edge, so prefer opening leftward over the pane
    // grid; drop below the card when there is no room.
    const fitsLeft = rect.left >= PR_POP_WIDTH + 18
    const fitsRight = rect.right + PR_POP_WIDTH + 18 <= window.innerWidth
    setPopover(fitsLeft
      ? { top: Math.max(8, Math.min(rect.top - 8, window.innerHeight - 340)), left: rect.left - PR_POP_WIDTH - 10 }
      : fitsRight
      ? { top: Math.max(8, Math.min(rect.top - 8, window.innerHeight - 340)), left: rect.right + 10 }
      : { top: rect.bottom + 6, left: Math.max(8, Math.min(rect.left, window.innerWidth - PR_POP_WIDTH - 8)) })
  }
  const cancelTimers = () => {
    if (openTimer.current !== null) { window.clearTimeout(openTimer.current); openTimer.current = null }
    if (closeTimer.current !== null) { window.clearTimeout(closeTimer.current); closeTimer.current = null }
  }
  const showQuickLook = (tab: PrQuickLookTab) => {
    setQuickLookSelection((current) => ({ tab, revision: current.revision + 1 }))
    setQuickLook(true)
  }
  const openQuickLook = () => {
    cancelTimers()
    setPopover(null)
    const request = ++quickLookRequest.current
    const opened = onOpenQuickLook?.(pr) ?? false
    const fallback = (result: boolean | undefined) => {
      if (request === quickLookRequest.current && result === false) showQuickLook('Description')
    }
    if (typeof opened === 'boolean') fallback(opened)
    else void opened.then(fallback, () => fallback(false))
  }
  const openDiff = () => {
    cancelTimers()
    setPopover(null)
    const request = ++quickLookRequest.current
    const opened = onOpenDiff?.(pr) ?? false
    if (typeof opened === 'boolean') {
      if (!opened) window.open(pr.url, '_blank', 'noopener,noreferrer')
    } else {
      const fallback = (result: boolean | undefined) => {
        if (request === quickLookRequest.current && result === false) showQuickLook('Diff')
      }
      void opened.then(fallback, () => fallback(false))
    }
  }
  const scheduleOpen = () => {
    if (quickLook) return
    if (closeTimer.current !== null) { window.clearTimeout(closeTimer.current); closeTimer.current = null }
    if (popover || openTimer.current !== null) return
    openTimer.current = window.setTimeout(() => { openTimer.current = null; openNow() }, PR_HOVER_DELAY_MS)
  }
  const scheduleClose = () => {
    // Disabling the focused merge button blurs it. Keep the result visible
    // instead of closing the popover halfway through the request.
    if (mergeInFlight.current) { cancelTimers(); return }
    if (openTimer.current !== null) { window.clearTimeout(openTimer.current); openTimer.current = null }
    if (closeTimer.current !== null) return
    closeTimer.current = window.setTimeout(() => { closeTimer.current = null; setPopover(null) }, PR_HOVER_CLOSE_DELAY_MS)
  }
  const keepOpen = () => cancelTimers()
  const merge = async () => {
    if (mergeInFlight.current || prMergeDisabledReason(pr)) return
    mergeInFlight.current = true
    setMerging(true)
    setMergeError('')
    try {
      const { numbers = [pr.number] } = await api.merge(repo, pr.number, pr.headRefOid, pr.baseRefName || undefined, pr.stack)
      setMerged(true)
      for (const number of numbers) markPrMerged(api, repo, number)
      await onMerged()
    } catch (cause) {
      setMergeError(cause instanceof Error ? cause.message : 'Unable to merge pull request')
      await onMerged()
    } finally {
      mergeInFlight.current = false
      setMerging(false)
    }
  }

  useEffect(() => {
    if (!popover || pr.unresolvedThreads === 0 || threads || threadsFailed) return
    let active = true
    api.threads(repo, pr.number)
      .then((next) => { if (active) setThreads(next) })
      .catch(() => { if (active) setThreadsFailed(true) })
    return () => { active = false }
  }, [popover, threads, threadsFailed, api, repo, pr.number, pr.unresolvedThreads])

  return (
    <article
      ref={cardRef}
      className={pill ? 'session-pr-preview' : `pr-card${attention ? ' attention' : ''}`}
      onMouseEnter={scheduleOpen}
      onMouseLeave={scheduleClose}
      onFocus={scheduleOpen}
      onBlur={scheduleClose}
    >
      {pill ? (
        <button type="button" className={`session-pr-count tone-${pill.tone}`}
          aria-label={`PR #${pr.number} in ${pill.sessionName}: ${pill.status}${pill.count > 1 ? `; ${pill.count - 1} more open pull request${pill.count > 2 ? 's' : ''}` : ''}`}
          onClick={openQuickLook}>
          <GitPullRequest aria-hidden="true" />
          {pill.count > 1 ? <span className="session-pr-more">{pill.count}</span> : null}
        </button>
      ) : <>
      <div className="pr-idrow">
        <span className="pr-number">#{pr.number}</span>
        {pr.baseRefName && pr.baseRefName !== 'main'
          ? <span className="pr-target-badge" aria-label={`Merge target: ${pr.baseRefName}`} title={`Merges into ${pr.baseRefName}, not main`}><span aria-hidden="true">→</span><code>{pr.baseRefName}</code></span>
          : <span className="pr-idrule" aria-hidden="true" />}
        <span className={`pr-state ${stateClass}`}>{stateLabel}</span>
        <button
          type="button"
          className="pr-quick-trigger"
          aria-label={`Quick look at PR #${pr.number}`}
          title="Quick look"
          onClick={openQuickLook}
        ><Eye aria-hidden="true" /></button>
      </div>
      <a className="pr-card-title" href={pr.url} target="_blank" rel="noreferrer">{pr.title}</a>
      </>}
      {quickLook ? (
        <Suspense fallback={<span role="status">Loading quick look…</span>}>
          <PrQuickLook
            pr={pr}
            repo={repo}
            api={api}
            selection={quickLookSelection}
            onClose={() => setQuickLook(false)}
            onRefresh={async () => { setThreads(null); setThreadsFailed(false); await onMerged() }}
            actions={<>
              {targetIsLive && targetId ? (
                <button type="button" className="pr-pop-btn" onClick={() => {
                  setQuickLook(false)
                  onJumpToTarget?.(targetId)
                }}>Jump to pane</button>
              ) : null}
              <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(String(pr.number)).catch(() => undefined) }}>Copy #</button>
              <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(pr.headRefName).catch(() => undefined) }}>Copy branch</button>
              <button type="button" className="pr-pop-btn" onClick={() => { void navigator.clipboard?.writeText(pr.url).catch(() => undefined) }}>Copy URL</button>
              {pr.state === 'open' ? (
                <button
                  type="button"
                  className="pr-pop-btn primary"
                  disabled={merging || Boolean(prMergeDisabledReason(pr))}
                  title={prMergeDisabledReason(pr) ?? prMergeAction(pr.stack).title}
                  onClick={() => { void merge() }}
                >{merging ? 'Merging…' : prMergeAction(pr.stack).label}</button>
              ) : null}
              {pr.state === 'open' ? <MergeScopeNotice api={api} error={mergeError} as="span" errorClassName="pr-pop-merge-error" warningClassName="pr-pop-merge-warning" /> : null}
            </>}
          />
        </Suspense>
      ) : null}
      {popover && !quickLook ? (
        <PrPopover
          pr={pr}
          api={api}
          position={popover}
          threads={threads}
          threadsFailed={threadsFailed}
          onEnter={keepOpen}
          onLeave={scheduleClose}
          targetIsLive={targetIsLive}
          onJumpToTarget={onJumpToTarget}
          merging={merging}
          mergeError={mergeError}
          onMerge={() => { void merge() }}
        />
      ) : null}
      {!pill ? <>
      <div className="pr-meta">
        <PrBadges pr={pr} number={pr.number} onOpenDiff={onOpenDiff ? openDiff : undefined}>
          {targetIsLive ? (
            <button
              type="button"
              className="pr-chip pr-pane-link"
              aria-label={`Jump to producing pane for PR #${pr.number}`}
              onClick={() => onJumpToTarget?.(targetId)}
            >
              pane
            </button>
          ) : null}
        </PrBadges>
      </div>
      <div className="pr-foot">
        {sessionName && targetId
          ? <button
              type="button"
              className="pr-branch pr-session-link"
              title={`Session: ${sessionName}\nBranch: ${pr.headRefName}`}
              onClick={() => onJumpToTarget?.(targetId)}
            >{sessionName}</button>
          : pr.author && pr.author !== viewer
          ? <span className="pr-author"><span className="pr-avatar">{pr.author.slice(0, 2).toUpperCase()}</span>{pr.author}</span>
          : <span className="pr-branch" title={pr.headRefName}>{pr.headRefName}</span>}
        <span className="pr-time">{relativeTime(pr.updatedAt)}</span>
      </div>
      </> : null}
    </article>
  )
}

export function PrsSection({
  token,
  api: suppliedApi,
  active = true,
  currentPaneId,
  currentPanePath,
  onAttentionChange,
  liveTargetIds = new Set<string>(),
  targetSessionNames,
  onJumpToTarget,
  onOpenQuickLook,
  onOpenDiff,
}: {
  token: string
  api?: PrsApiClient
  active?: boolean
  currentPaneId?: string | null
  currentPanePath?: string | null
  onAttentionChange?: (attention: boolean) => void
  liveTargetIds?: ReadonlySet<string>
  targetSessionNames?: ReadonlyMap<string, string | undefined>
  onJumpToTarget?: (targetId: string) => void
  onOpenQuickLook?: (pr: PrSummary) => boolean | Promise<boolean | undefined>
  onOpenDiff?: (pr: PrSummary) => boolean | Promise<boolean | undefined>
}) {
  const { daemonFetch } = useHost()
  const defaultApi = useMemo(() => createPrsApi(token, daemonFetch), [token])
  const api = suppliedApi ?? defaultApi
  const repoRef = useRef('')
  const manualPaneContext = useRef<string | null>(null)
  const [repos, setRepos] = useState<string[]>([])
  const [pinnedRepos, setPinnedRepos] = useState<string[]>([])
  const [repo, setRepo] = useState('')
  const [filter, setFilter] = useState<PrStateFilter>('open')
  const [scope, setScope] = useState<PrScope>('mine')
  const [ready, setReady] = useState(false)
  const [localError, setLocalError] = useState('')
  const [addingRepo, setAddingRepo] = useState(false)
  const [repoDraft, setRepoDraft] = useState('')
  const [creatingStack, setCreatingStack] = useState(false)
  const [stackBusy, setStackBusy] = useState(false)
  const stackBusyRef = useRef(stackBusy)
  stackBusyRef.current = stackBusy
  repoRef.current = repo
  const paneContext = currentPaneId && currentPanePath ? `${currentPaneId}\u0000${currentPanePath}` : ''
  const repoState = useRepoPrs(repo, filter, api, { enabled: ready && active, scope })
  const { list, polling, error: listError, errorCode } = repoState
  const loading = !ready || repoState.loading
  const error = localError || listError

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const [prefs, options] = await Promise.all([api.prefs(), api.repos()])
        if (!active) return
        const names = options.map((option) => option.nameWithOwner)
        setRepos(names)
        setPinnedRepos(options.filter((option) => option.pinned).map((option) => option.nameWithOwner))
        setFilter(prefs.lastFilter)
        setScope(prefs.lastScope)
        setRepo(prefs.lastRepo && names.includes(prefs.lastRepo) ? prefs.lastRepo : (prefs.lastRepo ?? names[0] ?? ''))
      } catch (cause) {
        if (!active) return
        setLocalError(cause instanceof Error ? cause.message : 'Unable to load PR settings')
      } finally {
        if (active) setReady(true)
      }
    })()
    return () => { active = false }
  }, [api])

  useEffect(() => {
    manualPaneContext.current = null
    if (!ready || !currentPaneId || !paneContext) return
    let active = true
    let inFlight = false
    let persistedRepo = ''

    const resolvePaneRepo = async () => {
      if (inFlight || stackBusyRef.current || manualPaneContext.current === paneContext) return
      inFlight = true
      try {
        const next = await api.repoForPane(currentPaneId)
        if (!active || !next || stackBusyRef.current || manualPaneContext.current === paneContext) return
        setRepos((current) => current.some((candidate) => candidate.toLowerCase() === next.toLowerCase())
          ? current
          : [next, ...current])
        const nextKey = next.toLowerCase()
        if (persistedRepo !== nextKey) {
          persistedRepo = nextKey
          void api.updatePrefs({ lastRepo: next }).catch(() => {
            if (active && persistedRepo === nextKey) persistedRepo = ''
          })
        }
        if (repoRef.current.toLowerCase() === nextKey) return
        repoRef.current = next
        setRepo(next)
      } catch {
        // Pane repository discovery is best-effort; the manual picker stays usable.
      } finally {
        inFlight = false
      }
    }

    void resolvePaneRepo()
    const timer = window.setInterval(() => { void resolvePaneRepo() }, PRS_POLL_INTERVAL_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [api, currentPaneId, paneContext, ready])

  const attention = useMemo(() => prsNeedAttention(list), [list])
  useEffect(() => { onAttentionChange?.(attention) }, [attention, onAttentionChange])
  useEffect(() => () => { onAttentionChange?.(false) }, [onAttentionChange])

  const groups = useMemo(() => {
    const pullRequests = list?.pullRequests ?? []
    const yours = pullRequests.filter((pr) => pr.viewerIsAuthor)
    const needsReview = pullRequests.filter((pr) => !pr.viewerIsAuthor && pr.viewerReviewRequested)
    const everyone = pullRequests.filter((pr) => !pr.viewerIsAuthor && !pr.viewerReviewRequested)
    return { yours, needsReview, everyone }
  }, [list])

  const changeRepo = (next: string) => {
    if (paneContext) manualPaneContext.current = paneContext
    setLocalError('')
    repoRef.current = next
    setRepo(next)
    void api.updatePrefs({ lastRepo: next }).catch(() => undefined)
  }
  const changeFilter = (next: PrStateFilter) => {
    setLocalError('')
    setFilter(next)
    void api.updatePrefs({ lastFilter: next }).catch(() => undefined)
  }
  const changeScope = (next: PrScope) => {
    setScope(next)
    void api.updatePrefs({ lastScope: next }).catch(() => undefined)
  }
  const togglePin = () => {
    if (!repo) return
    const next = pinnedRepos.includes(repo)
      ? pinnedRepos.filter((pinned) => pinned !== repo)
      : [...pinnedRepos, repo]
    setPinnedRepos(next)
    void api.updatePrefs({ pinnedRepos: next }).catch(() => undefined)
  }
  const addRepo = () => {
    if (stackBusyRef.current) return
    const next = repoDraft.trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(next)) {
      setLocalError('Repos look like owner/name')
      return
    }
    setRepoDraft('')
    setAddingRepo(false)
    setRepos((current) => current.includes(next) ? current : [...current, next])
    const pinned = pinnedRepos.includes(next) ? pinnedRepos : [...pinnedRepos, next]
    setPinnedRepos(pinned)
    setLocalError('')
    void api.updatePrefs({ pinnedRepos: pinned, lastRepo: next }).catch(() => undefined)
    setRepo(next)
  }

  const hiddenCount = list ? Math.max(0, list.totalCount - groups.yours.length - groups.needsReview.length) : 0
  const showEveryone = scope === 'everyone'

  return (
    <div className="prs-section">
      <div className="prs-controls">
        <div className="prs-repo-row">
          <select
            className="prs-repo-select"
            aria-label="Repository"
            disabled={stackBusy}
            value={repo}
            onChange={(event) => changeRepo(event.target.value)}
          >
            {repo && !repos.includes(repo) ? <option value={repo}>{repo}</option> : null}
            {repos.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
          <button
            type="button"
            className="icon-button prs-pin"
            onClick={togglePin}
            disabled={!repo}
            aria-label={pinnedRepos.includes(repo) ? `Unpin ${repo}` : `Pin ${repo}`}
            title={pinnedRepos.includes(repo) ? 'Unpin repo' : 'Pin repo'}
          >
            {pinnedRepos.includes(repo) ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="icon-button prs-add"
            disabled={stackBusy}
            onClick={() => setAddingRepo((current) => !current)}
            aria-label="Add a repo"
            aria-expanded={addingRepo}
            title="Add a repo"
          >
            <Plus aria-hidden="true" />
          </button>
        </div>
        {addingRepo ? (
          <form
            className="prs-add-row"
            onSubmit={(event) => { event.preventDefault(); addRepo() }}
          >
            <input
              type="text"
              value={repoDraft}
              placeholder="owner/name"
              aria-label="Repository to add"
              autoFocus
              onChange={(event) => setRepoDraft(event.target.value)}
            />
            <button type="submit">Add</button>
          </form>
        ) : null}
        <div className="prs-filters" role="group" aria-label="Pull request filters">
          {(['open', 'closed', 'all'] as const).map((value) => (
            <button
              key={value}
              type="button"
              className="prs-filter"
              aria-pressed={filter === value}
              onClick={() => changeFilter(value)}
            >
              {value === 'all' ? 'All states' : value}
            </button>
          ))}
          <button
            type="button"
            className="prs-filter prs-scope"
            aria-pressed={showEveryone}
            onClick={() => changeScope(showEveryone ? 'mine' : 'everyone')}
          >
            Everyone&rsquo;s{list ? <span className="count">{formatCount(list.totalCount)}</span> : null}
          </button>
        </div>
        <button type="button" className="prs-filter" disabled={!repo || !list || stackBusy} aria-expanded={creatingStack} onClick={() => setCreatingStack((value) => !value)}>Create stack</button>
      </div>
      <div className="prs-stream">
        {creatingStack && repo && list ? <PrStackComposer key={repo} repo={repo} prs={list.pullRequests} api={api} paneId={currentPaneId}
          onBusyChange={setStackBusy} onRefresh={repoState.refresh} onClose={() => setCreatingStack(false)} /> : null}
        {!repo && ready && !loading ? (
          <div className="prs-empty">
            <GitPullRequestArrow aria-hidden="true" />
            <strong>No repo selected</strong>
            <p>Add a repo with the + button, or open a PR somewhere so it shows up in your recent activity.</p>
          </div>
        ) : null}
        {error && !list ? (
          <div className="prs-empty">
            <GitPullRequestArrow aria-hidden="true" />
            <strong>{errorCode === 'auth_required' ? 'GitHub sign-in needed' : 'Pull requests unavailable'}</strong>
            <p>{errorCode === 'auth_required' ? 'Run `gh auth login` on the daemon host, then come back.' : error}</p>
          </div>
        ) : null}
        {loading && !list && !error ? <div className="prs-loading">Loading pull requests…</div> : null}
        {list ? (
          <>
            {groups.yours.length > 0 ? (
              <section className="prs-group" aria-label="Your pull requests">
                <header><strong>Yours</strong><small>{groups.yours.length}</small></header>
                {groups.yours.map((pr) => <PrCard pr={pr} viewer={list.viewer} repo={list.repo} api={api} liveTargetIds={liveTargetIds} targetSessionNames={targetSessionNames} onJumpToTarget={onJumpToTarget} onOpenQuickLook={onOpenQuickLook} onOpenDiff={onOpenDiff} onMerged={repoState.refresh} key={`${list.repo}:${pr.number}`} />)}
              </section>
            ) : null}
            {groups.needsReview.length > 0 ? (
              <section className="prs-group" aria-label="Pull requests awaiting your review">
                <header><strong>Needs your review</strong><small>{groups.needsReview.length}</small></header>
                {groups.needsReview.map((pr) => <PrCard pr={pr} viewer={list.viewer} repo={list.repo} api={api} liveTargetIds={liveTargetIds} targetSessionNames={targetSessionNames} onJumpToTarget={onJumpToTarget} onOpenQuickLook={onOpenQuickLook} onOpenDiff={onOpenDiff} onMerged={repoState.refresh} key={`${list.repo}:${pr.number}`} />)}
              </section>
            ) : null}
            {showEveryone && groups.everyone.length > 0 ? (
              <section className="prs-group" aria-label="Everyone's pull requests">
                <header><strong>Everyone&rsquo;s</strong><small>{groups.everyone.length}</small></header>
                {groups.everyone.map((pr) => <PrCard pr={pr} viewer={list.viewer} repo={list.repo} api={api} liveTargetIds={liveTargetIds} targetSessionNames={targetSessionNames} onJumpToTarget={onJumpToTarget} onOpenQuickLook={onOpenQuickLook} onOpenDiff={onOpenDiff} onMerged={repoState.refresh} key={`${list.repo}:${pr.number}`} />)}
              </section>
            ) : null}
            {list.mineTruncated ? (
              <p className="prs-truncated">Some of your PRs and review requests are not shown — the rest are on GitHub.</p>
            ) : null}
            {!showEveryone && hiddenCount > 0 ? (
              <button type="button" className="prs-reveal" onClick={() => changeScope('everyone')}>
                Everyone&rsquo;s {filter === 'all' ? '' : `${filter} `}PRs · {formatCount(hiddenCount)} · show
              </button>
            ) : null}
            {list.pullRequests.length === 0 ? (
              <div className="prs-empty">
                <GitPullRequestArrow aria-hidden="true" />
                <strong>No {filter === 'all' ? '' : `${filter} `}pull requests</strong>
                <p>{showEveryone ? `Nothing in ${list.repo} right now.` : `None authored by you or awaiting your review in ${list.repo} right now.`}</p>
              </div>
            ) : showEveryone && list.truncated ? (
              <p className="prs-truncated">Showing {list.pullRequests.length} of {formatCount(list.totalCount)} — the rest are on GitHub.</p>
            ) : null}
          </>
        ) : null}
      </div>
      <button
        type="button"
        className="prs-sync"
        onClick={() => { void repoState.refresh() }}
        disabled={!repo || loading || polling}
        aria-label="Resync pull requests"
        title={polling ? 'Syncing pull requests' : 'Resync pull requests'}
      >
        <RefreshCw aria-hidden="true" className={polling ? 'spinning' : ''} />
        <span aria-live="polite">
          {list ? `synced ${relativeTime(new Date(list.fetchedAt).toISOString())}` : 'not synced yet'}
          {list ? ` · gh · ${list.viewer}` : ''}
          {error && list ? ' · stale' : ''}
        </span>
      </button>
    </div>
  )
}
