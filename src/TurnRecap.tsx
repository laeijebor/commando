import { Check, CircleAlert, FileDiff, Images, Lightbulb, MessageSquareText, X } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'

import type { PaneScreenshotFolder, SessionBriefUpdate, SessionBriefUpdateKind } from '../shared/protocol'
import type { PanePrList } from '../shared/pr-types'
import type { TurnRecord, TurnRecordPr } from '../shared/turn-recap'
import type { OpenPaneScreenshot } from './PaneScreenshots'
import { plural, TurnChips } from './TurnChips'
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

export type RecapChipContext = {
  prList?: PanePrList | null
  /** The newest turn that touched each PR, so only it says "merged". */
  lastTouch: Map<string, string>
  folders: readonly PaneScreenshotFolder[]
  onOpenPr?: (repo: string, number: number) => void
  onOpenScreenshot: OpenPaneScreenshot
}

function Chips({ turn, context }: { turn: RecapTurn; context: RecapChipContext }) {
  const merged = (pr: TurnRecordPr) => {
    const key = `${pr.repo.toLowerCase()}#${pr.number}`
    const known = [...context.prList?.pullRequests ?? [], ...context.prList?.impacted ?? []]
      .find((candidate) => candidate.repo.toLowerCase() === pr.repo.toLowerCase() && candidate.number === pr.number)
    return known?.state === 'merged' && context.lastTouch.get(key) === turn.key
  }
  return <TurnChips record={turn.record} liveChecks={turn.liveChecks} merged={merged} onOpenPr={context.onOpenPr} folders={context.folders} onOpenScreenshot={context.onOpenScreenshot} />
}

function UpdateRow({ update, context, className = '' }: { update: SessionBriefUpdate; context: RecapChipContext; className?: string }) {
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

/** One turn in the Recap's format; the Today digest lists a session's turns with it too. */
export function TurnRow({ turn, showEvents, context }: { turn: RecapTurn; showEvents: boolean; context: RecapChipContext }) {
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
  const lastTouch = useMemo(() => recapLastTouch(turns), [turns])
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
  const context: RecapChipContext = { prList, lastTouch, folders, onOpenPr, onOpenScreenshot }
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

/** The newest turn that touched each PR, so only it says "merged". */
export function recapLastTouch(turns: readonly TurnRecord[]): Map<string, string> {
  const touched = new Map<string, string>()
  for (const record of [...turns].sort((left, right) => left.endedAt - right.endedAt)) {
    for (const pr of record.prs ?? []) touched.set(`${pr.repo.toLowerCase()}#${pr.number}`, record.turnKey)
  }
  return touched
}

function itemKey(item: RecapItem): string {
  return item.kind === 'turn' ? `turn:${item.turn.key}` : `update:${item.update.id}`
}
