import { Check, CircleAlert, FileDiff, GitPullRequest, Images, Lightbulb, MessageSquareText, PanelRight, X } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'

import type { PaneScreenshotFolder, SessionBriefUpdate, SessionBriefUpdateKind } from '../shared/protocol'
import type { PanePrList } from '../shared/pr-types'
import type { TurnRecord, TurnRecordCheck } from '../shared/turn-recap'
import type { OpenPaneScreenshot } from './PaneScreenshots'
import { buildRecap, itemTime, recapDay, recapTime, type RecapItem, type RecapTurn } from './turnRecapItems'

/** Newest turns shown before "N earlier turns · show". */
const VISIBLE_TURNS = 5

function updateIcon(kind: SessionBriefUpdateKind): ReactNode {
  switch (kind) {
    case 'changed': return <FileDiff aria-hidden="true" />
    case 'decision': return <Lightbulb aria-hidden="true" />
    case 'check': return <Check aria-hidden="true" />
    case 'blocker': return <CircleAlert aria-hidden="true" />
    case 'note': return <MessageSquareText aria-hidden="true" />
    case 'screenshots': return <Images aria-hidden="true" />
  }
}

function checkMark(check: TurnRecordCheck): string {
  return check.status === 'passed' ? '✓' : check.status === 'failed' ? '✗' : '…'
}

const plural = (count: number, word: string) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`

type ChipContext = {
  prList?: PanePrList | null
  /** The newest turn that touched each PR, so only it says "merged". */
  lastTouch: Map<string, string>
  folders: readonly PaneScreenshotFolder[]
  onOpenPr?: (repo: string, number: number) => void
  onOpenScreenshot: OpenPaneScreenshot
}

function Chips({ turn, context }: { turn: RecapTurn; context: ChipContext }) {
  const record = turn.record
  const chips: ReactNode[] = []
  for (const pr of record?.prs ?? []) {
    const key = `${pr.repo.toLowerCase()}#${pr.number}`
    const known = [...context.prList?.pullRequests ?? [], ...context.prList?.impacted ?? []]
      .find((candidate) => candidate.repo.toLowerCase() === pr.repo.toLowerCase() && candidate.number === pr.number)
    const merged = known?.state === 'merged' && context.lastTouch.get(key) === turn.key
    const label = merged ? 'merged' : pr.relation === 'created' ? 'opened' : pr.relation
    chips.push(context.onOpenPr
      ? <button type="button" key={`pr:${key}`} className={`turn-recap-chip is-pr${merged ? ' is-merged' : ''}`} title={`${pr.repo}#${pr.number}`} onClick={() => context.onOpenPr?.(pr.repo, pr.number)}><GitPullRequest aria-hidden="true" />#{pr.number} {label}</button>
      : <span key={`pr:${key}`} className={`turn-recap-chip is-pr${merged ? ' is-merged' : ''}`} title={`${pr.repo}#${pr.number}`}><GitPullRequest aria-hidden="true" />#{pr.number} {label}</span>)
  }
  const files = record?.files
  if (files) {
    chips.push(<span key="files" className="turn-recap-chip is-files" title={files.paths?.map((file) => `${file.path} +${file.additions} −${file.deletions}`).join('\n')}>
      <FileDiff aria-hidden="true" />{plural(files.count, 'file')} <ins>+{files.additions}</ins> <del>−{files.deletions}</del>
    </span>)
  }
  for (const check of record?.checks ?? turn.liveChecks ?? []) {
    chips.push(<span key={`check:${check.label}`} className={`turn-recap-chip is-check is-${check.status}`} title={`${check.label}: ${check.status}`}>{check.label} {checkMark(check)}</span>)
  }
  const tiles = record?.tiles ?? []
  for (const tile of tiles.slice(0, 2)) chips.push(<span key={`tile:${tile.id}`} className="turn-recap-chip is-tile" title={tile.title}><PanelRight aria-hidden="true" />{tile.title}</span>)
  if (tiles.length > 2) chips.push(<span key="tiles" className="turn-recap-chip is-tile" title={tiles.slice(2).map((tile) => tile.title).join('\n')}>+{plural(tiles.length - 2, 'tile')}</span>)
  for (const shots of record?.screenshots ?? []) {
    const folder = context.folders.find((candidate) => candidate.id === shots.folderId)
    const content = <><Images aria-hidden="true" />{shots.topic} · {plural(shots.imageCount, 'image')}</>
    chips.push(folder
      ? <button type="button" key={`shots:${shots.folderId}`} className="turn-recap-chip is-screenshots" onClick={(event) => context.onOpenScreenshot(folder, undefined, event.currentTarget)}>{content}</button>
      : <span key={`shots:${shots.folderId}`} className="turn-recap-chip is-screenshots">{content}</span>)
  }
  if (record?.asks?.length) chips.push(<span key="asks" className="turn-recap-chip is-ask" title={record.asks.map((ask) => ask.question).join('\n')}>{plural(record.asks.length, 'question')}</span>)
  return chips.length ? <div className="turn-recap-chips">{chips}</div> : null
}

function UpdateRow({ update, context, className = '' }: { update: SessionBriefUpdate; context: ChipContext; className?: string }) {
  const folder = update.screenshotFolderId ? context.folders.find((candidate) => candidate.id === update.screenshotFolderId) : undefined
  const content = <>
    <span className="turn-recap-update-icon">{update.author === 'user' ? <MessageSquareText aria-hidden="true" /> : updateIcon(update.kind)}</span>
    <span>
      <strong>{update.author === 'user' ? `You: ${update.text}` : update.text}</strong>
      {update.detail ? <small>{update.detail}</small> : null}
    </span>
    <time>{recapTime(update.createdAt)}</time>
  </>
  return (
    <li className={`turn-recap-update kind-${update.kind}${update.author === 'user' ? ' is-user' : ''} ${className}`.trim()}>
      {folder
        ? <button type="button" onClick={(event) => context.onOpenScreenshot(folder, undefined, event.currentTarget)}>{content}</button>
        : content}
    </li>
  )
}

function TurnRow({ turn, showEvents, context }: { turn: RecapTurn; showEvents: boolean; context: ChipContext }) {
  // With events shown, the turn's rows read as one newest-first sequence.
  const rows = showEvents ? [...turn.notes, ...turn.events].sort((left, right) => right.createdAt - left.createdAt) : turn.notes
  const label = turn.status === 'running' ? 'Working' : turn.status === 'waiting' ? 'Waiting on you' : turn.status === 'stalled' ? 'Stopped' : 'Done'
  return (
    <article className={`turn-recap-turn is-${turn.status}`} aria-label={`${label}: ${turn.outcome}`}>
      <span className="turn-recap-dot" aria-hidden="true" />
      <div className="turn-recap-body">
        <div className="turn-recap-outcome">
          <strong>{turn.outcome}</strong>
          <time>{turn.status === 'running' ? 'now' : recapTime(turn.at)}</time>
        </div>
        {turn.prompt ? <p className="turn-recap-prompt" title={turn.prompt}><b>You:</b> {turn.prompt}</p> : null}
        <Chips turn={turn} context={context} />
        {rows.length ? (
          <ul className="turn-recap-updates">
            {rows.map((update) => <UpdateRow key={update.id} update={update} context={context} className={turn.events.includes(update) ? 'is-event' : ''} />)}
          </ul>
        ) : null}
      </div>
    </article>
  )
}

export function TurnRecap({
  turns, updates, state, headline, openAskKeys, ended = false, paneLabel, showEvents, onShowEventsChange, prList, folders, onOpenPr, onOpenScreenshot,
}: {
  turns: readonly TurnRecord[]
  updates: readonly SessionBriefUpdate[]
  state: Parameters<typeof buildRecap>[0]['state']
  headline: string
  openAskKeys: readonly string[]
  /** The conversation's agent exited. */
  ended?: boolean
  paneLabel: string
  showEvents: boolean
  onShowEventsChange: (show: boolean) => void
  prList?: PanePrList | null
  folders: readonly PaneScreenshotFolder[]
  onOpenPr?: (repo: string, number: number) => void
  onOpenScreenshot: OpenPaneScreenshot
}) {
  const [expanded, setExpanded] = useState(false)
  const items = useMemo(() => buildRecap({ records: turns, updates, state, headline, openAsks: new Set(openAskKeys), ended }),
    [turns, updates, state, headline, openAskKeys.join('\n'), ended])
  const lastTouch = useMemo(() => {
    const touched = new Map<string, string>()
    for (const record of [...turns].sort((left, right) => left.endedAt - right.endedAt)) {
      for (const pr of record.prs ?? []) touched.set(`${pr.repo.toLowerCase()}#${pr.number}`, record.turnKey)
    }
    return touched
  }, [turns])
  if (!items.length) return null
  const turnCount = items.filter((item) => item.kind === 'turn').length
  // Cut after the fifth turn; loose rows older than it fold away with the earlier turns.
  let seen = 0
  const cut = items.findIndex((item) => item.kind === 'turn' && ++seen > VISIBLE_TURNS)
  const shown = expanded || cut < 0 ? items : items.slice(0, cut)
  const hiddenTurns = expanded || cut < 0 ? 0 : turnCount - VISIBLE_TURNS
  const days: Array<{ label: string; items: RecapItem[] }> = []
  for (const item of shown) {
    const label = item.kind === 'turn' && item.turn.status === 'running' ? 'Today' : recapDay(itemTime(item))
    if (days.at(-1)?.label === label) days.at(-1)!.items.push(item)
    else days.push({ label, items: [item] })
  }
  const context: ChipContext = { prList, lastTouch, folders, onOpenPr, onOpenScreenshot }
  return (
    <section className="turn-recap" aria-label={`Recap for ${paneLabel}`}>
      <header>
        <strong>Recap</strong>
        <small>{turnCount ? plural(turnCount, 'turn') : plural(items.length, 'update')}</small>
        <button type="button" className="turn-recap-events-toggle" aria-pressed={showEvents} onClick={() => onShowEventsChange(!showEvents)}>
          {showEvents ? <X aria-hidden="true" /> : null}Show events
        </button>
      </header>
      {days.map((day) => (
        <div className="turn-recap-day" key={`${day.label}:${day.items[0] ? itemKey(day.items[0]) : ''}`}>
          <h4>{day.label}</h4>
          {day.items.map((item) => item.kind === 'turn'
            ? <TurnRow key={itemKey(item)} turn={item.turn} showEvents={showEvents} context={context} />
            : <ul key={itemKey(item)} className="turn-recap-updates is-loose"><UpdateRow update={item.update} context={context} /></ul>)}
        </div>
      ))}
      {hiddenTurns > 0 ? (
        <button type="button" className="turn-recap-earlier" onClick={() => setExpanded(true)}>
          {plural(hiddenTurns, 'earlier turn')} · show
        </button>
      ) : null}
    </section>
  )
}

function itemKey(item: RecapItem): string {
  return item.kind === 'turn' ? `turn:${item.turn.key}` : `update:${item.update.id}`
}
