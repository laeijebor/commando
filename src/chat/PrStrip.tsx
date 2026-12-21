import { useHost } from '../HostContext'
import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { CheckCircle2, ChevronDown, ChevronRight, CircleDashed, CircleMinus, ExternalLink, GitMerge, GitPullRequest, GitPullRequestArrow, Undo2, WandSparkles, X, XCircle } from 'lucide-react'
import type { PrAutofixStatus } from '../../shared/pr-types'
import { prHasMergeConflicts, prMergeAction, prMergeDisabledReason } from '../../shared/pr-merge'
import type { PrStackMembership } from '../../shared/pr-stacks'
import type { PanePrSummary, PrsApiClient } from '../prsApi'
import { usePanePullRequests } from '../PanePullRequests'
import { PrBadges } from '../PrBadges'
import type { PrQuickLookTab } from '../PrQuickLook'
import { cachedPrSummary, markPrMerged, refreshPanePrs } from '../prStore'
import { MergeScopeNotice } from '../MergeScopeNotice'
import type { ChatSendError } from './ChatComposer'
import { Button } from './ui/button'
import { Popover, PopoverPopup, PopoverTrigger } from './ui/popover'

type StripApi = Pick<PrsApiClient, 'pane' | 'list' | 'merge' | 'autofixStatus' | 'setAutofix'> & Partial<Pick<PrsApiClient, 'storeKey' | 'missingMergeScopes'>>

export const DISMISSED_PRS_STORAGE_KEY = 'commando.chat.dismissed-prs'
export const MINIMISED_PR_STRIPS_STORAGE_KEY = 'commando.chat.minimised-pr-strips'
const MAX_STORED_KEYS = 200

function storedKeys(storageKey: string, fallback: string[] = []): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string').slice(-MAX_STORED_KEYS) : []
  } catch {
    return fallback
  }
}

function storeKeys(storageKey: string, keys: string[]): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(keys.slice(-MAX_STORED_KEYS)))
  } catch {
    // The strip still works in memory when storage is unavailable.
  }
}

// Re-reads storage first so strips mounted side by side don't overwrite each other's changes.
function setStoredKey(storageKey: string, current: string[], key: string | string[], present: boolean): string[] {
  const changed = new Set(Array.isArray(key) ? key : [key])
  const keys = storedKeys(storageKey, current).filter((stored) => !changed.has(stored))
  const next = present ? [...keys, ...changed] : keys
  storeKeys(storageKey, next)
  return next
}

function stripSummary(prs: PanePrSummary[]): string {
  const count = (state: PanePrSummary['state']) => prs.filter((pr) => pr.state === state).length
  const failing = prs.filter((pr) => pr.state === 'open' && pr.checks?.state === 'fail').length
  return [
    `${prs.length} PRs`,
    ...(['open', 'merged', 'closed'] as const).flatMap((state) => count(state) ? [`${count(state)} ${state}`] : []),
    ...(failing ? [`${failing} failing`] : []),
  ].join(' · ')
}

export function autofixStatusText(status: PrAutofixStatus | null): string {
  if (!status) return 'Enable to watch CI failures and new comments'
  if (status.status === 'watching') return 'Watching for CI failures and new comments'
  if (status.status === 'fix-requested') return `Fix requested · round ${status.rounds}/5`
  if (status.status === 'capped') return 'Stopped after 5 rounds'
  return `Stopped${status.reason ? ` · ${status.reason}` : ''}`
}

/** What the Fix conflicts button asks the pane's agent to do. */
export function fixConflictsPrompt(pr: { repo: string; number: number; url: string; baseRefName?: string }): string {
  const base = pr.baseRefName ? ` \`${pr.baseRefName}\`` : ''
  return [
    `Resolve the merge conflicts on ${pr.repo}#${pr.number}: ${pr.url}`,
    `Merge the base branch${base} into the PR branch, resolve each conflict keeping the intent of both sides, run the checks, and push.`,
    'Do not rebase or force-push, and do not merge the PR.',
  ].join('\n')
}

/** What the Fix & merge button asks the pane's agent to do: the user's go-ahead to land a reviewed PR. */
export function fixAndMergePrompt(pr: { repo: string; number: number; url: string; baseRefName?: string; stack?: PrStackMembership | null }): string {
  const base = pr.baseRefName ? ` \`${pr.baseRefName}\`` : ''
  const merge = pr.stack
    ? [
        `This PR is ${pr.stack.position} of ${pr.stack.size} in GitHub stack #${pr.stack.number}. Merging it also merges every open PR below it, all or nothing; my go-ahead covers those too, so get them ready the same way. Leave the PRs above it alone.`,
        `\`gh pr merge\` can't merge a stacked PR. Use \`gh api --method PUT repos/${pr.repo}/pulls/${pr.number}/merge-async -f sha=<head sha> -f merge_method=<method>\`, then poll \`gh api repos/${pr.repo}/pulls/${pr.number}/merge-async/<uuid>\` until its status is no longer \`pending\`. Use a merge method the repository allows (merge commit, else squash, else rebase). Do not bypass branch protection.`,
      ]
    : ['Then merge with `gh pr merge --match-head-commit <head sha>`, using a merge method the repository allows (merge commit, else squash, else rebase). Do not bypass branch protection or use `--admin`.']
  return [
    `Fix and merge ${pr.repo}#${pr.number}: ${pr.url}`,
    'I have reviewed this PR and approve it. This is my explicit go-ahead to merge it once it is ready.',
    `- Merge conflicts: merge the base branch${base} into the PR branch, resolve each conflict keeping the intent of both sides, run the checks, and push. Do not rebase or force-push.`,
    '- Review threads: resolve threads that are already addressed or answered. Address any that are not (fix, or reply with your reasoning) within the PR\'s original scope, then resolve them.',
    '- CI: fix failing checks and wait for the required checks to pass.',
    ...merge,
    'Do not mark a draft ready for review or submit reviews on my behalf.',
    'Stop and ask me instead of merging if a conflict or comment needs a decision from me, a fix would change the PR\'s approach or scope, or checks keep failing.',
  ].join('\n')
}

type SendToAgent = (text: string) => string | void
type FixRequest = { kind: 'conflicts' | 'merge'; head: string; requestId: string | null }

// Outlives the popover, so minimising or dismissing the strip mid-run can't offer a second send.
const fixRequests = new Map<string, FixRequest>()
/** For tests: forget every request sent this page load. */
export function resetFixRequests(): void { fixRequests.clear() }

function CiPopover({ pr, paneId, requestScope, api, connected, onSend, agentConnected, sendError }: { pr: PanePrSummary; paneId: string; requestScope: string; api: StripApi; connected: boolean; onSend?: SendToAgent | undefined; agentConnected: boolean; sendError?: ChatSendError | undefined }) {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<PrAutofixStatus | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const writing = useRef(false)
  const generation = useRef(0)
  useEffect(() => {
    if (!open || !connected) return
    let cancelled = false
    let loading = false
    const load = async () => {
      if (writing.current || loading) return
      loading = true
      const version = generation.current
      try {
        const next = await api.autofixStatus(pr.repo, pr.number)
        if (!cancelled && version === generation.current) { setStatus(next); setLoaded(true); setError('') }
      } catch (error) {
        if (!cancelled && version === generation.current) setError(error instanceof Error ? error.message : String(error))
      } finally { loading = false }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, 15_000)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [open, connected, api, pr.repo, pr.number])

  const toggle = async (enabled: boolean) => {
    writing.current = true
    generation.current++
    setSaving(true)
    setError('')
    try { setStatus(await api.setAutofix(pr.repo, pr.number, enabled, paneId)) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { writing.current = false; setSaving(false) }
  }
  const [merging, setMerging] = useState(false)
  const [mergeError, setMergeError] = useState('')
  const mergeInFlight = useRef(false)
  // Pane status stays authoritative; the preview supplies GitHub's mergeability and head commit.
  const full = pr.preview ?? cachedPrSummary(api, pr.repo, pr.number)
  const mergeTarget = full ? { ...full, ...pr } : undefined
  const mergeBlocked = !connected ? 'Disconnected' : mergeTarget ? prMergeDisabledReason(mergeTarget) : 'Checking merge readiness'
  const mergeAction = prMergeAction(pr.stack)
  const conflicts = prHasMergeConflicts(mergeTarget ?? pr)
  // Fix conflicts is sent once per head commit: a push by the agent makes a fresh request possible.
  // Fix & merge stays requested across the agent's own pushes, for this page load, so it isn't sent twice.
  // Scoped to the host and the pane's stable target: tmux pane ids repeat across hosts and reused panes.
  const requestKey = `${requestScope}:${pr.repo}#${pr.number}`
  const [fixRequest, setFixRequestState] = useState<FixRequest | null>(() => fixRequests.get(requestKey) ?? null)
  const setFixRequest = (next: FixRequest | null) => {
    if (next) fixRequests.set(requestKey, next)
    else fixRequests.delete(requestKey)
    setFixRequestState(next)
  }
  const head = mergeTarget?.headRefOid ?? ''
  const mergeRequested = fixRequest?.kind === 'merge'
  const fixRequested = mergeRequested || fixRequest?.head === head
  // A send the daemon refused never reached the agent, so it can be tried again.
  useEffect(() => {
    if (fixRequest?.requestId && sendError?.refused.some((refusal) => refusal.requestId === fixRequest.requestId)) setFixRequest(null)
  }, [sendError, fixRequest])
  const draft = (mergeTarget ?? pr).isDraft
  const request = (kind: 'conflicts' | 'merge') => {
    if (!onSend || (kind === 'merge' ? mergeRequested || draft : fixRequested)) return
    const prompt = kind === 'merge' ? fixAndMergePrompt : fixConflictsPrompt
    const requestId = onSend(prompt({ repo: pr.repo, number: pr.number, url: pr.url, ...(mergeTarget?.baseRefName ? { baseRefName: mergeTarget.baseRefName } : {}), stack: pr.stack ?? null }))
    setFixRequest({ kind, head, requestId: requestId ?? null })
  }
  const merge = async () => {
    if (!mergeTarget || mergeInFlight.current || mergeBlocked) return
    mergeInFlight.current = true
    setMerging(true)
    setMergeError('')
    try {
      const { numbers = [pr.number] } = await api.merge(pr.repo, pr.number, mergeTarget.headRefOid, mergeTarget.baseRefName || undefined, pr.stack)
      for (const number of numbers) markPrMerged(api, pr.repo, number)
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : 'Unable to merge pull request')
    } finally {
      mergeInFlight.current = false
      setMerging(false)
      await refreshPanePrs(api, paneId).catch(() => undefined)
    }
  }
  const checks = pr.checks
  const skipped = checks?.skipped ?? checks?.runs.filter((run) => run.skipped).length ?? 0
  const counts = [
    { label: 'Passed', count: checks ? Math.max(0, checks.total - checks.failed - checks.pending - skipped) : 0, Icon: CheckCircle2, className: 'text-success' },
    { label: 'Failed', count: checks?.failed ?? 0, Icon: XCircle, className: 'text-destructive' },
    { label: 'Pending', count: checks?.pending ?? 0, Icon: CircleDashed, className: 'text-warning' },
    { label: 'Skipped', count: skipped, Icon: CircleMinus, className: 'text-muted-foreground' },
  ]
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="chat-pr-ci" aria-label={`CI monitoring for PR #${pr.number}`}>
        CI <ChevronDown className="size-3" />
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-[290px] p-3" aria-label={`CI monitoring for PR #${pr.number}`}>
        <div className="flex items-center justify-between gap-2 mb-3">
          <strong>CI monitoring</strong>
          <a href={`${pr.url}/checks`} target="_blank" rel="noopener noreferrer" aria-label={`Open checks for PR #${pr.number}`} className="p-1 rounded-sm hover:bg-accent"><ExternalLink className="size-4" /></a>
        </div>
        {counts.filter((row) => row.count > 0).map(({ label, count, Icon, className }) => (
          <div key={label} className="flex items-center gap-2 py-1"><Icon className={`size-4 ${className}`} /><span>{label}</span><span className="ml-auto font-mono">{count}</span></div>
        ))}
        {!checks ? <p className="text-muted-foreground">No checks reported</p> : null}
        {checks?.truncated ? <p className="text-xs text-muted-foreground">More checks on GitHub</p> : null}
        <div className="border-t mt-3 pt-3">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" className="chat-pr-autofix-toggle" checked={status?.enabled ?? false} disabled={!connected || !loaded || saving} onChange={(event) => { void toggle(event.target.checked) }} />
            <span>Auto-fix CI &amp; address comments</span>
          </label>
          <p className="mt-2 text-xs text-muted-foreground" role="status">{loaded ? autofixStatusText(status) : connected ? 'Loading monitoring status…' : 'Disconnected'}</p>
          {status?.lastEventAt ? <time className="block mt-1 text-xs text-muted-foreground" dateTime={new Date(status.lastEventAt).toISOString()}>Last event: {new Date(status.lastEventAt).toLocaleString()}</time> : null}
          {error ? <p className="mt-2 text-xs text-destructive" role="alert">{error}</p> : null}
        </div>
        <div className="border-t mt-3 pt-3">
          <Button size="sm" className="w-full" disabled={merging || Boolean(mergeBlocked)} title={mergeBlocked ?? mergeAction.title}
            onClick={() => { void merge() }}><GitMerge className="size-4" />{merging ? 'Merging…' : mergeAction.label}</Button>
          {onSend ? (
            <Button size="sm" variant="outline" className="w-full mt-2" disabled={!connected || !agentConnected || mergeRequested || draft}
              title={draft ? 'Draft pull requests cannot be merged' : "Ask this chat's agent to resolve conflicts, settle answered threads and failing CI, then merge"} onClick={() => request('merge')}>
              <WandSparkles className="size-4" />{mergeRequested ? 'Fix & merge requested' : 'Fix & merge'}
            </Button>
          ) : null}
          {conflicts && onSend ? (
            <Button size="sm" variant="outline" className="w-full mt-2" disabled={!connected || !agentConnected || fixRequested}
              title="Ask this chat's agent to resolve the conflicts and push" onClick={() => request('conflicts')}>
              <GitPullRequestArrow className="size-4" />{fixRequested ? 'Fix requested' : 'Fix conflicts'}
            </Button>
          ) : null}
          {mergeBlocked && !merging ? <p className="mt-2 text-xs text-muted-foreground">{mergeBlocked}</p> : null}
          <MergeScopeNotice api={api} error={mergeError} errorClassName="mt-2 text-xs text-destructive" warningClassName="mt-2 text-xs text-warning" />
        </div>
      </PopoverPopup>
    </Popover>
  )
}

export function PrStrip({ paneId, api, connected, onOpenPr, onDismissPrs, onSend, agentConnected = true, sendError }: {
  paneId: string
  api: StripApi
  connected: boolean
  onOpenPr?: (repo: string, number: number, tab: PrQuickLookTab) => void
  /** Called with the PRs just dismissed here, so their side-panel tabs can close too. */
  onDismissPrs?: (prs: PanePrSummary[]) => void
  /** Sends a message to this pane's agent, as if typed in the chat. */
  onSend?: SendToAgent | undefined
  agentConnected?: boolean
  /** Sends the daemon refused, by the request ids `onSend` returned. */
  sendError?: ChatSendError | undefined
}) {
  const { activeHost } = useHost()
  const dismissedKey = activeHost === 'local' ? DISMISSED_PRS_STORAGE_KEY : `${DISMISSED_PRS_STORAGE_KEY}.${activeHost}`
  const minimisedKey = activeHost === 'local' ? MINIMISED_PR_STRIPS_STORAGE_KEY : `${MINIMISED_PR_STRIPS_STORAGE_KEY}.${activeHost}`
  const list = usePanePullRequests(paneId, api, connected)
  const [expanded, setExpanded] = useState(false)
  const [dismissed, setDismissed] = useState(() => storedKeys(dismissedKey))
  const [minimisedStrips, setMinimisedStrips] = useState(() => storedKeys(minimisedKey))
  if (!list?.pullRequests.length) return null
  const openInPanel = (event: MouseEvent<HTMLAnchorElement>, pr: PanePrSummary, tab: PrQuickLookTab) => {
    // Modified clicks keep the browser's open-in-new-tab behaviour.
    if (!onOpenPr || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
    event.preventDefault()
    onOpenPr(pr.repo, pr.number, tab)
  }
  // Keyed by the pane's stable target so a reused tmux pane id starts clean.
  const dismissKey = (pr: PanePrSummary) => `${list.targetId}:${pr.repo}#${pr.number}`
  const setDismissedPr = (pr: PanePrSummary, isDismissed: boolean) => {
    setDismissed(setStoredKey(dismissedKey, dismissed, dismissKey(pr), isDismissed))
    if (isDismissed) onDismissPrs?.([pr])
  }
  const prs = [...list.pullRequests].sort((left, right) => Number(right.state === 'open') - Number(left.state === 'open'))
  // A single PR is already one line, so only longer lists get the minimise header.
  const minimisable = prs.length > 1
  const minimised = minimisable && minimisedStrips.includes(list.targetId)
  const toggleMinimised = () => setMinimisedStrips(setStoredKey(minimisedKey, minimisedStrips, list.targetId, !minimised))
  const shown = prs.filter((pr) => !dismissed.includes(dismissKey(pr)))
  const hidden = prs.filter((pr) => dismissed.includes(dismissKey(pr)))
  const finished = shown.filter((pr) => pr.state !== 'open')
  const dismissPrs = (prs: PanePrSummary[]) => {
    setDismissed(setStoredKey(dismissedKey, dismissed, prs.map(dismissKey), true))
    onDismissPrs?.(prs)
  }
  const restore = (pr: PanePrSummary) => {
    setDismissedPr(pr, false)
    if (hidden.length === 1) setExpanded(false)
  }
  return (
    <section className="chat-pr-strip" aria-label="Linked pull requests">
      {minimisable ? (
        <div className="chat-pr-header">
          <button type="button" className="chat-pr-toggle" aria-expanded={!minimised} title={minimised ? 'Show pull requests' : 'Minimise pull requests'} onClick={toggleMinimised}>
            {minimised ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            <span>{stripSummary(prs)}</span>
          </button>
          {!minimised && shown.length > 1 ? (
            <span className="chat-pr-dismiss-all">
              <button type="button" title="Hide every PR below; restore them from Show more" onClick={() => dismissPrs(shown)}>Dismiss all</button>
              {/* Only offered alongside open PRs; otherwise it would do the same as Dismiss all. */}
              {finished.length > 0 && finished.length < shown.length ? <>
                <span aria-hidden="true">/</span>
                <button type="button" aria-label="Dismiss finished" title="Hide merged and closed PRs; restore them from Show more" onClick={() => dismissPrs(finished)}>finished</button>
              </> : null}
            </span>
          ) : null}
        </div>
      ) : null}
      {minimised ? null : <>
        {(expanded ? [...shown, ...hidden] : shown).map((pr) => {
          const Icon = pr.state === 'merged' ? GitMerge : GitPullRequest
          const isDismissed = hidden.includes(pr)
          return (
            <div key={`${pr.repo}#${pr.number}`} className={`chat-pr-row ${pr.state}${isDismissed ? ' dismissed' : ''}`}>
              <Icon className="size-4 shrink-0" />
              <span className="chat-pr-link" title={`${pr.repo}#${pr.number}: ${pr.title}`}>
                <a className="font-mono shrink-0" href={pr.url} target="_blank" rel="noopener noreferrer"
                  aria-label={`Open PR #${pr.number} on GitHub`}>#{pr.number}</a>
                <a className="truncate" href={pr.url} target="_blank" rel="noopener noreferrer"
                  onClick={(event) => openInPanel(event, pr, 'Description')}>{pr.title}</a>
              </span>
              {pr.state === 'open' ? <>
                {/* The same shared PR status the HUD shows, updated as any view refreshes it. */}
                <span className="chat-pr-badges">
                  <PrBadges pr={pr} number={pr.number} {...(onOpenPr ? { links: { url: pr.url, onClick: (tab, event) => openInPanel(event, pr, tab) } } : {})} />
                  {/* Keyed by scope so a pane whose stable target changes reads its own request state. */}
                  <CiPopover key={`${activeHost}:${list.targetId}`} pr={pr} paneId={paneId} requestScope={`${activeHost}:${list.targetId}`} api={api} connected={connected} onSend={onSend} agentConnected={agentConnected} sendError={sendError} />
                </span>
              </> : <>
                <span className="chat-pr-diff"><span className="text-success">+{pr.additions.toLocaleString('en-US')}</span> <span className="text-destructive">−{pr.deletions.toLocaleString('en-US')}</span></span>
                <span className="shrink-0">{pr.state === 'merged' ? 'Merged' : 'Closed'}</span>
              </>}
              {isDismissed
                ? <button type="button" className="chat-pr-dismiss" aria-label={`Restore PR #${pr.number}`} title="Restore" onClick={() => restore(pr)}><Undo2 className="size-3.5" /></button>
                : <button type="button" className="chat-pr-dismiss" aria-label={`Dismiss PR #${pr.number}`} title="Dismiss" onClick={() => setDismissedPr(pr, true)}><X className="size-3.5" /></button>}
            </div>
          )
        })}
        {hidden.length ? <button type="button" className="chat-pr-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : `Show ${hidden.length} more`}</button> : null}
      </>}
    </section>
  )
}
