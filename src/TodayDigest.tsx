import { ArrowUpRight, Check, ChevronRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { AgentStatus, PaneScreenshotFolder, SessionAsk, SessionBrief } from '../shared/protocol'
import type { PanePrList } from '../shared/pr-types'
import { TURN_RECORDS_PER_TARGET, type TurnRecordPr } from '../shared/turn-recap'
import { AskBriefLink, AskBriefView } from './chat/AskBriefView'
import type { ChatSendError } from './chat/ChatComposer'
import type { OpenPaneScreenshot } from './PaneScreenshots'
import { plural, TurnChips } from './TurnChips'
import { recapLastTouch, TurnRow, type RecapChipContext } from './TurnRecap'
import {
  digestDuration, matchesDigestFilter, prKey, type Digest, type DigestFilter, type DigestSession, type DigestWindowMode,
} from './todayDigestModel'
import { buildRecap, recapTime } from './turnRecapItems'
import './today-digest.css'

/** A session's newest turns shown before "N earlier turns · show". */
const VISIBLE_TURNS = 4
/** An answer that never closed its ask gets its options back after this long. */
const SENT_RETRY_MS = 15_000
const GROUP_PRS_OVER = 4

export type TodayDigestProps = {
  digest: Digest
  mode: DigestWindowMode
  onModeChange: (mode: DigestWindowMode) => void
  now: number
  briefs: Readonly<Record<string, SessionBrief>>
  statuses: Readonly<Record<string, AgentStatus>>
  prLists: Readonly<Record<string, PanePrList>>
  /** Screenshot folders are only reachable on this Mac. */
  local: boolean
  /** Why a pane can't take an answer from here, or null when it can. */
  answerBlocked: (paneId: string) => string | null
  /** Sends the answer to the pane: its request id, or null when it could not be sent. */
  onAnswer: (paneId: string, ask: SessionAsk, answer: string) => string | null
  /** Sends the daemon refused, by pane, so a refused answer gives its options back. */
  sendErrors: Readonly<Record<string, ChatSendError>>
  onBrief?: (paneId: string, ask: SessionAsk) => void
  onOpenBriefPage?: (paneId: string, ask: SessionAsk) => void
  onOpenPane: (paneId: string) => void
  onOpenPr: (paneId: string, repo: string, number: number) => void
  onOpenScreenshot: (paneId: string, ...args: Parameters<OpenPaneScreenshot>) => void
}

const dayLabel = (at: number) => new Date(at).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })

function stateLabel(session: DigestSession): string {
  switch (session.state) {
    case 'ask': return `◆ ${plural(session.asks.length, 'question')}`
    case 'needs': return 'needs you'
    case 'stalled': return 'stopped'
    case 'working': return 'working'
    case 'done': return 'finished'
  }
}

function SessionMeta({ session, now, mode }: { session: DigestSession; now: number; mode: DigestWindowMode }) {
  const turns = session.turns.length ? plural(session.turns.length, 'turn') : mode === 'since_last_look' ? 'no new turns' : 'no turns today'
  if (session.group === 'done') return <span className="today-s-meta">{session.outcomeAt ? `${recapTime(session.outcomeAt)} · ` : ''}{turns}</span>
  const lead = session.group === 'active'
    ? 'working'
    : `${session.state === 'stalled' ? 'stopped' : 'waiting'} ${digestDuration(now - (session.waitingSince ?? now))}`
  return <span className="today-s-meta"><b>{lead}</b> · {turns}</span>
}

type SentAnswer = { answer: string; requestId: string }

function AskBlock({ session, now, blocked, sent, sendError, onAnswer, onBrief, onOpenBriefPage }: {
  session: DigestSession
  now: number
  blocked: string | null
  sent: ReadonlyMap<string, SentAnswer>
  sendError?: ChatSendError
  onAnswer: (ask: SessionAsk, answer: string) => void
  onBrief?: (ask: SessionAsk) => void
  onOpenBriefPage?: (ask: SessionAsk) => void
}) {
  const [briefOpen, setBriefOpen] = useState<ReadonlySet<string>>(new Set())
  const toggleBrief = (key: string) => setBriefOpen((current) => {
    const next = new Set(current)
    if (!next.delete(key)) next.add(key)
    return next
  })
  return (
    <div className="today-asks" role="group" aria-label={`Questions from ${session.name}`}>
      {session.asks.map((ask) => {
        const entry = sent.get(`${session.paneId}:${ask.key}`)
        // A refused send leaves the ask open: its options come back with the reason.
        const refused = entry && sendError?.refused.some((request) => request.requestId === entry.requestId) ? sendError.message : undefined
        const answered = refused ? undefined : entry?.answer
        const showBrief = ask.brief?.state === 'writing' || (ask.brief?.state === 'failed' && Boolean(ask.brief.previous)) || briefOpen.has(ask.key)
        const answerControls = answered !== undefined ? (
          <p className="today-ask-sent" role="status"><Check aria-hidden="true" /> Sent “{answered}”</p>
        ) : ask.options.length ? (
          <div className="today-ask-opts" role="group" aria-label={ask.question}>
            {ask.options.map((option, index) => (
              <button key={option} type="button" className={`today-opt${index === ask.recommend ? ' is-rec' : ''}`}
                disabled={Boolean(blocked)} title={blocked ?? (index === ask.recommend ? 'Recommended by the agent' : undefined)}
                onClick={() => onAnswer(ask, option)}>
                {option}{index === ask.recommend ? ' (recommended)' : ''}
              </button>
            ))}
          </div>
        ) : null
        return (
          <div className="today-ask" key={ask.key}>
            <div className="today-ask-q">
              <span className="today-ask-diamond" aria-hidden="true">◆</span>
              <b>Waiting on you</b>
              <span>{ask.question}</span>
              <time>asked {digestDuration(now - ask.askedAt)}</time>
            </div>
            {ask.context ? <p className="today-ask-context">{ask.context}</p> : null}
            {answerControls}
            <div className="today-ask-brief-links">
              <AskBriefLink ask={ask} expanded={showBrief} onToggle={() => toggleBrief(ask.key)} onBrief={onBrief} />
            </div>
            {showBrief ? <AskBriefView ask={ask} compact onBrief={onBrief} onOpenBriefPage={onOpenBriefPage}
              onCollapse={() => toggleBrief(ask.key)} decide={blocked ? undefined : answerControls} /> : null}
            {refused ? <p className="today-ask-error" role="alert">Not sent: {refused}</p> : null}
            {blocked && answered === undefined ? <p className="today-ask-hint">{blocked}</p> : null}
          </div>
        )
      })}
    </div>
  )
}

function SessionTurns({ session, status, brief, prList, local, mode, since, onOpenPr, onOpenScreenshot }: {
  session: DigestSession
  status?: AgentStatus
  brief?: SessionBrief
  prList?: PanePrList
  local: boolean
  mode: DigestWindowMode
  since: number
  onOpenPr: (repo: string, number: number) => void
  onOpenScreenshot: OpenPaneScreenshot
}) {
  const [expanded, setExpanded] = useState(false)
  const turns = useMemo(() => buildRecap({
    records: session.turns, updates: [], state: status?.status ?? 'unknown', headline: session.outcome,
    // Only the current conversation's newest turn can still be waiting on you.
    openAsks: new Set(session.asks.map((ask) => ask.key)), ended: session.group !== 'needs' || session.turns[0] !== session.latest,
  }).flatMap((item) => item.kind === 'turn' ? [item.turn] : []), [session, status?.status])
  const folders: readonly PaneScreenshotFolder[] = local ? brief?.screenshots ?? [] : []
  const context: RecapChipContext = { prList, lastTouch: recapLastTouch(session.turns), folders, onOpenPr, onOpenScreenshot }
  const shown = expanded ? turns : turns.slice(0, VISIBLE_TURNS)
  return (
    <div className="turn-recap today-turns" aria-label={`Turns in ${session.name}`}>
      {shown.map((turn) => <TurnRow key={turn.key} turn={turn} showEvents={false} context={context} />)}
      {!turns.length ? <p className="today-turns-empty">{mode === 'since_last_look' ? `No turns since ${recapTime(since)}.` : 'No turns today.'}</p> : null}
      {turns.length > shown.length ? (
        <button type="button" className="turn-recap-earlier" onClick={() => setExpanded(true)}>
          {plural(turns.length - shown.length, 'earlier turn')} · show
        </button>
      ) : null}
    </div>
  )
}

function SessionCard({ session, open, onToggle, props, sent, onAnswer }: {
  session: DigestSession
  open: boolean
  onToggle: () => void
  props: TodayDigestProps
  sent: ReadonlyMap<string, SentAnswer>
  onAnswer: (ask: SessionAsk, answer: string) => void
}) {
  const where = [session.repo, session.provider, session.paneId].filter(Boolean).join(' · ')
  const merged = (pr: TurnRecordPr) => session.prsMerged.includes(prKey(pr))
  const openPr = (repo: string, number: number) => props.onOpenPr(session.paneId, repo, number)
  const showTime = session.outcomeAt !== undefined && session.group === 'needs'
  return (
    <article className={`today-s is-${session.state}${open ? ' is-open' : ''}`} aria-label={`${session.name}: ${stateLabel(session)}`}>
      <div className="today-s-head">
        <button type="button" className="today-s-toggle" aria-expanded={open} onClick={onToggle}>
          <span className="today-dot" aria-hidden="true" />
          <span className="today-s-name">{session.name}</span>
          <span className="today-s-where">{where}</span>
          <SessionMeta session={session} now={props.now} mode={props.mode} />
          <ChevronRight className="today-chev" aria-hidden="true" />
        </button>
        <button type="button" className="today-act" onClick={() => props.onOpenPane(session.paneId)} title={`Show ${session.paneId} in Workspace`}>
          <ArrowUpRight aria-hidden="true" />Open pane
        </button>
      </div>
      <div className="today-s-body">
        {session.outcome ? <p className="today-s-outcome">{session.outcome}{showTime ? <time>{recapTime(session.outcomeAt!)}</time> : null}</p> : null}
        {session.asks.length ? <AskBlock session={session} now={props.now} blocked={props.answerBlocked(session.paneId)} sent={sent} sendError={props.sendErrors[session.paneId]} onAnswer={onAnswer}
          onBrief={props.onBrief ? (ask) => props.onBrief!(session.paneId, ask) : undefined}
          onOpenBriefPage={props.onOpenBriefPage ? (ask) => props.onOpenBriefPage!(session.paneId, ask) : undefined} /> : null}
        <TurnChips record={session.chips} merged={merged} onOpenPr={openPr} groupPrsOver={GROUP_PRS_OVER} onOpenPrs={open ? undefined : onToggle} />
        {open ? (
          <SessionTurns session={session} status={props.statuses[session.paneId]} brief={props.briefs[session.paneId]} prList={props.prLists[session.paneId]}
            local={props.local} mode={props.mode} since={props.digest.since} onOpenPr={openPr}
            onOpenScreenshot={(...args) => props.onOpenScreenshot(session.paneId, ...args)} />
        ) : null}
      </div>
    </article>
  )
}

/** `className` colours the stat only while its count is above zero. */
type Stat = { label: string; count: number; prefix?: string; filter: DigestFilter | null; className?: string; title?: string }

/**
 * The Today page: a strip counting the window, then every session grouped Needs you → Active →
 * Finished. A session expands in place to list its turns in the Recap's format; Open pane jumps
 * to it in Workspace. Read-only apart from answering open questions.
 */
export function TodayDigest(props: TodayDigestProps) {
  const { digest, mode, onModeChange, now } = props
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [filter, setFilter] = useState<DigestFilter | null>(null)
  const [showAllDone, setShowAllDone] = useState(false)
  // Answers on their way, by `paneId:askKey`; the ask stays, marked sent, until the daemon closes it.
  const [sent, setSent] = useState<ReadonlyMap<string, SentAnswer>>(new Map())
  const timers = useRef(new Set<number>())
  useEffect(() => () => { for (const timer of timers.current) window.clearTimeout(timer) }, [])
  const answer = (session: DigestSession, ask: SessionAsk, option: string) => {
    const requestId = props.onAnswer(session.paneId, ask, option)
    if (!requestId) return
    const key = `${session.paneId}:${ask.key}`
    setSent((current) => new Map([...current, [key, { answer: option, requestId }]]))
    // A send that never closed its ask gives the options back, so it can be tried again.
    const timer = window.setTimeout(() => {
      timers.current.delete(timer)
      setSent((current) => {
        if (current.get(key)?.requestId !== requestId) return current
        const next = new Map(current)
        next.delete(key)
        return next
      })
    }, SENT_RETRY_MS)
    timers.current.add(timer)
  }
  const toggle = (paneId: string) => setOpen((current) => {
    const next = new Set(current)
    if (!next.delete(paneId)) next.add(paneId)
    return next
  })
  const { counts } = digest
  const stats: Stat[] = [
    { label: mode === 'today' ? 'turns today' : 'new turns', count: counts.turns, filter: null },
    { label: 'sessions', count: counts.sessions, filter: null },
    { label: 'PRs opened', count: counts.prsOpened, filter: 'prs_opened' },
    { label: 'PRs now merged', count: counts.prsMerged, filter: 'prs_merged', className: 'is-merged', title: 'PRs these turns opened or pushed to that are merged now' },
    { label: 'need you', count: counts.needYou, filter: 'needs', className: 'is-attention' },
    { label: 'questions open', count: counts.questions, prefix: '◆ ', filter: 'asks', className: 'is-ask' },
  ]
  const sinceLabel = recapTime(digest.since)
  const groups = digest.groups.map((group) => ({ ...group, sessions: group.sessions.filter((session) => matchesDigestFilter(session, filter)) }))
  const empty = groups.every((group) => !group.sessions.length)
  return (
    <section className="today-page" aria-label="Today">
      <header className="today-toolbar">
        <h1>Today</h1>
        <small>{dayLabel(now)} · since {mode === 'today' ? '00:00' : `${sinceLabel}${new Date(digest.since).toDateString() === new Date(now).toDateString() ? '' : ` ${dayLabel(digest.since)}`}`} · updated {recapTime(now)}</small>
        <span className="today-grow" />
        <div className="today-window" role="group" aria-label="Time window">
          <button type="button" aria-pressed={mode === 'today'} onClick={() => onModeChange('today')}>Today</button>
          <button type="button" aria-pressed={mode === 'since_last_look'} onClick={() => onModeChange('since_last_look')}>Since last look</button>
        </div>
      </header>
      <div className="today-scroll">
        <div className="today-digest">
          <div className="today-strip" role="group" aria-label="Filter the digest">
            {stats.map((stat) => {
              const pressed = stat.filter !== null && filter === stat.filter
              return (
                <button key={stat.label} type="button" className={`today-stat ${stat.count ? stat.className ?? '' : ''}`.trim()}
                  aria-pressed={stat.filter ? pressed : undefined}
                  title={[stat.title, stat.filter ? (pressed ? 'Show every session' : `Only sessions with ${stat.label}`) : 'Show every session'].filter(Boolean).join('. ')}
                  onClick={() => setFilter(stat.filter === null || pressed ? null : stat.filter)}>
                  <strong>{stat.prefix}{stat.count.toLocaleString('en-US')}</strong><span>{stat.label}</span>
                </button>
              )
            })}
          </div>
          {mode === 'since_last_look' ? <div className="today-divider" role="separator" aria-label={`New since ${sinceLabel}`}><span>New since {sinceLabel}</span></div> : null}
          {empty ? (
            <p className="today-empty" role="status">
              {filter ? 'No sessions match this filter.' : mode === 'today' ? 'No agent turns yet today.' : `Nothing new since ${sinceLabel}.`}
            </p>
          ) : null}
          {groups.map((group) => {
            if (!group.sessions.length) return null
            const fold = group.fold !== undefined && !showAllDone && group.sessions.length > group.fold ? group.fold : group.sessions.length
            const hidden = group.sessions.slice(fold)
            return (
              <section key={group.id} className={`today-group is-${group.id}`} aria-label={group.label}>
                <header>{group.id === 'done' && mode === 'today' ? 'Finished today' : group.label}<small>{group.sessions.length}</small></header>
                {group.sessions.slice(0, fold).map((session) => (
                  <SessionCard key={session.paneId} session={session} open={open.has(session.paneId)} onToggle={() => toggle(session.paneId)}
                    props={props} sent={sent} onAnswer={(ask, option) => answer(session, ask, option)} />
                ))}
                {hidden.length ? (
                  <button type="button" className="today-more" onClick={() => setShowAllDone(true)}>
                    <span>{hidden.length} more finished · {hidden.slice(0, 3).map((session) => session.name).join(', ')}{hidden.length > 3 ? '…' : ''}</span>
                    <span>show</span>
                  </button>
                ) : null}
              </section>
            )
          })}
          <p className="today-footnote">Open panes only: closed panes aren’t included, and each pane keeps its last {TURN_RECORDS_PER_TARGET} turns.</p>
        </div>
      </div>
    </section>
  )
}
