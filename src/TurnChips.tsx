import { FileDiff, GitPullRequest, Images, PanelRight } from 'lucide-react'
import type { ReactNode } from 'react'

import type { PaneScreenshotFolder } from '../shared/protocol'
import type { TurnRecordCheck, TurnRecordDetails, TurnRecordPr } from '../shared/turn-recap'
import type { OpenPaneScreenshot } from './PaneScreenshots'

/**
 * A finished turn's chips: its PRs, files ±, checks' final states, tiles, screenshots and
 * open questions. Shared by the Details Recap and the chat turn card; each surface styles
 * `.turn-recap-chip` itself. A chip whose opener is absent renders as a plain span with a tooltip.
 */

export const plural = (count: number, word: string) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`

export function checkMark(check: TurnRecordCheck): string {
  return check.status === 'passed' ? '✓' : check.status === 'failed' ? '✗' : '…'
}

const prRef = (pr: TurnRecordPr) => `${pr.repo}#${pr.number}`
const prLabel = (pr: TurnRecordPr, merged: boolean) => merged ? 'merged' : pr.relation === 'created' ? 'opened' : pr.relation

export type TurnChipsProps = {
  record?: TurnRecordDetails
  /** The running turn's check states so far, when it has no record yet. */
  liveChecks?: readonly TurnRecordCheck[]
  /** Whether this turn is the one to call the PR merged. */
  merged?: (pr: TurnRecordPr) => boolean
  onOpenPr?: (repo: string, number: number) => void
  /** More PRs than this show as one "N PRs" chip, which calls `onOpenPrs`. */
  groupPrsOver?: number
  onOpenPrs?: () => void
  /** Opens what the files chip names (a diff); its tooltip lists the files either way. */
  onOpenFiles?: () => void
  folders?: readonly PaneScreenshotFolder[]
  onOpenScreenshot?: OpenPaneScreenshot
  onOpenTile?: (id: string) => void
  onShowAsks?: () => void
}

function Chip({ className, title, onClick, children }: { className: string; title?: string; onClick?: (target: HTMLElement) => void; children: ReactNode }) {
  return onClick
    ? <button type="button" className={`turn-recap-chip ${className}`} title={title} onClick={(event) => onClick(event.currentTarget)}>{children}</button>
    : <span className={`turn-recap-chip ${className}`} title={title}>{children}</span>
}

export function TurnChips({
  record, liveChecks, merged = () => false, onOpenPr, groupPrsOver = Infinity, onOpenPrs, onOpenFiles, folders = [], onOpenScreenshot, onOpenTile, onShowAsks,
}: TurnChipsProps) {
  const chips: ReactNode[] = []
  const prs = record?.prs ?? []
  if (prs.length > groupPrsOver) {
    const labels = new Set(prs.map((pr) => prLabel(pr, merged(pr))))
    const label = labels.size === 1 ? ` ${[...labels][0]}` : ''
    chips.push(<Chip key="prs" className={`is-pr${labels.size === 1 && labels.has('merged') ? ' is-merged' : ''}`} title={prs.map((pr) => `${prRef(pr)} ${prLabel(pr, merged(pr))}`).join('\n')} onClick={onOpenPrs}>
      <GitPullRequest aria-hidden="true" />{prs.length} PRs{label}
    </Chip>)
  } else {
    for (const pr of prs) {
      const isMerged = merged(pr)
      chips.push(<Chip key={`pr:${pr.repo.toLowerCase()}#${pr.number}`} className={`is-pr${isMerged ? ' is-merged' : ''}`} title={prRef(pr)} onClick={onOpenPr ? () => onOpenPr(pr.repo, pr.number) : undefined}>
        <GitPullRequest aria-hidden="true" />#{pr.number} {prLabel(pr, isMerged)}
      </Chip>)
    }
  }
  const files = record?.files
  if (files) {
    chips.push(<Chip key="files" className="is-files" title={files.paths?.map((file) => `${file.path} +${file.additions} −${file.deletions}`).join('\n')} onClick={onOpenFiles}>
      <FileDiff aria-hidden="true" />{plural(files.count, 'file')} <ins>+{files.additions}</ins> <del>−{files.deletions}</del>
    </Chip>)
  }
  for (const check of record?.checks ?? liveChecks ?? []) {
    chips.push(<Chip key={`check:${check.label}`} className={`is-check is-${check.status}`} title={`${check.label}: ${check.status}`}>{check.label} {checkMark(check)}</Chip>)
  }
  const tiles = record?.tiles ?? []
  for (const tile of tiles.slice(0, 2)) {
    chips.push(<Chip key={`tile:${tile.id}`} className="is-tile" title={tile.title} onClick={onOpenTile ? () => onOpenTile(tile.id) : undefined}><PanelRight aria-hidden="true" />{tile.title}</Chip>)
  }
  if (tiles.length > 2) chips.push(<Chip key="tiles" className="is-tile" title={tiles.slice(2).map((tile) => tile.title).join('\n')}>+{plural(tiles.length - 2, 'tile')}</Chip>)
  for (const shots of record?.screenshots ?? []) {
    const folder = folders.find((candidate) => candidate.id === shots.folderId)
    chips.push(<Chip key={`shots:${shots.folderId}`} className="is-screenshots" onClick={folder && onOpenScreenshot ? (target) => onOpenScreenshot(folder, undefined, target) : undefined}>
      <Images aria-hidden="true" />{shots.topic} · {plural(shots.imageCount, 'image')}
    </Chip>)
  }
  if (record?.asks?.length) chips.push(<Chip key="asks" className="is-ask" title={record.asks.map((ask) => ask.question).join('\n')} onClick={onShowAsks}>{plural(record.asks.length, 'question')}</Chip>)
  return chips.length ? <div className="turn-recap-chips">{chips}</div> : null
}
