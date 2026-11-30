import { createContext, memo, use, useState, type MouseEvent } from 'react'
import { ChevronRight } from 'lucide-react'

import type { PaneScreenshotFolder } from '../../shared/protocol'
import { shortPath } from '../../shared/chat-timeline'
import type { TurnRecord } from '../../shared/turn-recap'
import type { ResourceActionHandler } from '../paneManagementApi'
import type { OpenPaneScreenshot } from '../PaneScreenshots'
import { plural, TurnChips } from '../TurnChips'
import { cn } from './cn'
import { ResourceChip } from './ResourceChip'

/** What a turn card's chips can open; absent openers leave a chip as a tooltip. */
export type TurnCardActions = {
  onOpenPr?: (repo: string, number: number) => void
  onOpenTile?: (webPaneId: string) => void
  onShowAsks?: () => void
  /** The pane's Changes diff, for the files chip. */
  onOpenChanges?: () => void
  folders?: readonly PaneScreenshotFolder[]
  onOpenScreenshot?: OpenPaneScreenshot
  onResourceAction?: ResourceActionHandler
}
export const TurnCardActionsContext = createContext<TurnCardActions>({})

/** More PRs than this fold into one chip; the expanded card lists them. */
const GROUP_PRS_OVER = 2

/** "45s", "42m", "1h 5m". */
export function turnDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60), rest = minutes % 60
  return rest ? `${hours}h ${rest}m` : `${hours}h`
}

function turnMeta(record: TurnRecord): string {
  return [
    record.startedAt !== undefined ? turnDuration(record.endedAt - record.startedAt) : '',
    record.tools ? plural(record.tools, 'tool') : '',
  ].filter(Boolean).join(' · ')
}

/**
 * A finished turn's recap at the end of the turn in the chat: one outcome line and its
 * chips. Clicking the card lists the files it changed (and its PRs, when they fold into one chip).
 */
export const TurnCard = memo(function TurnCard({ record, cwd }: { record: TurnRecord; cwd: string }) {
  const actions = use(TurnCardActionsContext)
  const [open, setOpen] = useState(false)
  const paths = record.files?.paths ?? []
  const prs = record.prs ?? []
  const groupedPrs = prs.length > GROUP_PRS_OVER
  const expandable = paths.length > 0 || groupedPrs
  const meta = turnMeta(record)
  const toggle = () => { if (expandable) setOpen((value) => !value) }
  // The card toggles from anywhere but its chips, file links and menus.
  const onCardClick = (event: MouseEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest('button, a, [role="menu"]')) return
    if (window.getSelection()?.toString()) return
    toggle()
  }
  const head = <>
    <span className="chat-turn-card-dot" aria-hidden="true" />
    <span className="chat-turn-card-outcome">{record.outcome}</span>
    {meta ? <span className="chat-turn-card-meta">{meta}</span> : null}
    {expandable ? <ChevronRight className="chat-turn-card-chevron" aria-hidden="true" /> : null}
  </>
  const label = record.kind === 'needs_you' ? 'Waiting on you' : record.kind === 'stalled' ? 'Stopped' : 'Done'
  return (
    <section className={cn('chat-turn-card', `is-${record.kind}`, open && 'is-open', expandable && 'is-expandable')} aria-label={`Turn recap: ${record.outcome}`}
      data-turn-key={record.turnKey} onClick={onCardClick}>
      {expandable ? (
        <button type="button" className="chat-turn-card-head" aria-expanded={open} onClick={toggle} title={label}>{head}</button>
      ) : <div className="chat-turn-card-head" title={label}>{head}</div>}
      <TurnChips record={record} groupPrsOver={GROUP_PRS_OVER} onOpenPrs={() => setOpen(true)}
        onOpenPr={actions.onOpenPr} onOpenFiles={actions.onOpenChanges} onOpenTile={actions.onOpenTile} onShowAsks={actions.onShowAsks}
        folders={actions.folders} onOpenScreenshot={actions.onOpenScreenshot} />
      {open ? (
        <div className="chat-turn-card-files">
          {groupedPrs ? <TurnChips record={{ prs }} onOpenPr={actions.onOpenPr} /> : null}
          {paths.length ? (
            <ul aria-label="Files changed">
              {paths.map((file) => {
                // A path clipped to its tail (`…/chat/chat.css`) no longer names a real file, so it opens nothing.
                if (file.path.startsWith('…')) {
                  return (
                    <li key={file.path} className="chat-turn-card-file">
                      <span className="chat-turn-card-path" title={file.path}>{file.path}</span>
                      <ins>+{file.additions}</ins><del>−{file.deletions}</del>
                    </li>
                  )
                }
                const path = file.path.startsWith('/') || !cwd ? file.path : `${cwd.replace(/\/$/, '')}/${file.path}`
                return (
                  <li key={file.path} className="chat-turn-card-file">
                    <ResourceChip resource={{ ref: path, path, kind: 'file' }} onAction={actions.onResourceAction} title={path}>{shortPath(path, cwd)}</ResourceChip>
                    <ins>+{file.additions}</ins><del>−{file.deletions}</del>
                  </li>
                )
              })}
            </ul>
          ) : null}
          {record.files && record.files.count > paths.length ? <p className="chat-turn-card-more">{plural(record.files.count - paths.length, 'more file')}</p> : null}
        </div>
      ) : null}
    </section>
  )
})
