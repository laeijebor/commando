import { AlertTriangle, ArrowUpCircle, ChevronDown, LoaderCircle, X } from 'lucide-react'
import { memo, useState } from 'react'
import type { ReleaseStatus } from '../shared/protocol'

const DISMISSED_KEY = 'commando.releaseUpdate.dismissed'

function readDismissed(): string | null {
  try { return localStorage.getItem(DISMISSED_KEY) } catch { return null }
}

type Props = {
  status: ReleaseStatus
  onUpdate: () => void
  /** Why the last Update click was refused, if it was. */
  requestError?: string
}

/**
 * Release mode: says when local `main` has moved past the running build and
 * runs the update. Dismissing hides it until `main` moves again.
 */
export const ReleaseUpdateBanner = memo(function ReleaseUpdateBanner({ status, onUpdate, requestError }: Props) {
  const [dismissed, setDismissed] = useState(readDismissed)
  const [expanded, setExpanded] = useState(false)
  const { available, update } = status

  if (update?.state === 'running') {
    return (
      <div className="release-banner" role="status">
        <LoaderCircle className="spin" aria-hidden="true" />
        <span>Updating Commando{update.stage ? `: ${update.stage}` : '…'} Commando restarts when the build is ready.</span>
      </div>
    )
  }

  if (update?.state === 'failed') {
    const lastLine = update.logTail.split('\n').at(-1)
    return (
      <div className="release-banner failed" role="alert">
        <AlertTriangle aria-hidden="true" />
        <span>Update failed; this build is still running. {lastLine}</span>
        <button type="button" className="release-banner-details" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
          Log <ChevronDown aria-hidden="true" />
        </button>
        {available ? <button type="button" onClick={onUpdate}>Try again</button> : null}
        {expanded ? <pre className="release-banner-log">{update.logTail}{'\n\n'}Full log: {update.logPath}</pre> : null}
      </div>
    )
  }

  if (!available || dismissed === available.mainCommit) return null

  const dismiss = () => {
    try { localStorage.setItem(DISMISSED_KEY, available.mainCommit) } catch { /* hiding still works for this page */ }
    setDismissed(available.mainCommit)
  }
  const more = available.count - available.commits.length
  return (
    <div className="release-banner" role="status">
      <ArrowUpCircle aria-hidden="true" />
      <span>
        {available.count === 1 ? '1 new commit' : `${available.count} new commits`} on main. Updating rebuilds
        Commando and reopens the app.
        {available.changesDependencies ? ' Dependencies changed: run npm install in the main checkout first.' : ''}
        {requestError ? ` ${requestError}` : ''}
      </span>
      <button type="button" className="release-banner-details" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
        What's new <ChevronDown aria-hidden="true" />
      </button>
      <button type="button" className="release-banner-update" onClick={onUpdate}>Update</button>
      <button type="button" className="release-banner-dismiss" aria-label="Hide until main changes again" title="Hide until main changes again" onClick={dismiss}>
        <X aria-hidden="true" />
      </button>
      {expanded ? (
        <ul className="release-banner-commits">
          {available.commits.map((commit) => <li key={commit.hash}><code>{commit.hash.slice(0, 8)}</code> {commit.subject}</li>)}
          {more > 0 ? <li>and {more} more</li> : null}
        </ul>
      ) : null}
    </div>
  )
})
