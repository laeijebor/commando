import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Check, ChevronRight, ExternalLink, X } from 'lucide-react'
import type { SessionAsk } from '../../shared/protocol'
import { joinAskOptions } from '../../shared/session-asks'
import { relativeTime } from '../relativeTime'
import { cn } from './cn'
import { Button } from './ui/button'
import { AskBriefLink, AskBriefView, canWriteAskBrief } from './AskBriefView'

const SENT_RETRY_MS = 15_000

/** An option picked for an ask, waiting to be sent with the others. */
export type AskAnswer = { ask: SessionAsk; answer: string }

export type AskTrayProps = {
  asks: readonly SessionAsk[]
  /** Not connected, so answers can't be sent. */
  disabled: boolean
  /** Keys of asks with a place in the conversation to jump back to. */
  anchored: ReadonlySet<string>
  /** Bumped to open the tray, e.g. from an inline marker. */
  openSignal?: number
  /** Sends every picked answer as one message. */
  onAnswer: (answers: readonly AskAnswer[]) => void
  /** Starts a free-text answer to `ask` (after its own pick, if any) in the composer, below the other answers picked so far. */
  onReply: (ask: SessionAsk, picked: readonly AskAnswer[], current?: string) => void
  onJump: (ask: SessionAsk) => void
  /** Closes `ask` without answering; nothing is sent to the agent now, it hears on its next turn. */
  onDismiss?: (ask: SessionAsk) => void
  onBrief?: (ask: SessionAsk) => void
  onOpenBriefPage?: (ask: SessionAsk) => void
}

/**
 * Pinned above the composer: every question the agent is waiting on, until it is answered or
 * the agent resolves it, including the choice and approve blocks of its latest reply. It opens
 * whenever a new question arrives; collapsed, it's one line with the count and the first
 * question. Options are picked per question (several for a `multiple` one) and sent together.
 */
export function AskTray({ asks, disabled, anchored, openSignal, onAnswer, onReply, onJump, onDismiss, onBrief, onOpenBriefPage }: AskTrayProps) {
  const [open, setOpen] = useState(true)
  const [whyOpen, setWhyOpen] = useState<ReadonlySet<string>>(new Set())
  const [briefOpen, setBriefOpen] = useState<ReadonlySet<string>>(new Set())
  const toggleBrief = (key: string) => setBriefOpen((current) => {
    const next = new Set(current)
    if (!next.delete(key)) next.add(key)
    return next
  })
  // Picked options by ask key, until they are sent; one each unless the ask takes several.
  const [picked, setPicked] = useState<ReadonlyMap<string, readonly string[]>>(new Map())
  // Answers on their way: the ask stays, marked sent, until the daemon closes it.
  // A refused send leaves the ask open, so its options come back after a while.
  const [sent, setSent] = useState<ReadonlyMap<string, string>>(new Map())
  const known = useRef<ReadonlySet<string>>(new Set(asks.map((ask) => ask.key)))
  useEffect(() => { if (openSignal) setOpen(true) }, [openSignal])
  useEffect(() => {
    if (asks.some((ask) => !known.current.has(ask.key))) setOpen(true)
    known.current = new Set(asks.map((ask) => ask.key))
    setBriefOpen((current) => {
      const kept = [...current].filter((key) => asks.some((ask) => ask.key === key))
      return kept.length === current.size ? current : new Set(kept)
    })
    // An ask that closed or was raised again without an option drops its picks.
    setPicked((current) => {
      const kept = [...current].filter(([key, options]) => asks.some((ask) => ask.key === key && options.every((option) => ask.options.includes(option))))
      return kept.length === current.size ? current : new Map(kept)
    })
    setSent((current) => {
      const kept = [...current].filter(([key]) => asks.some((ask) => ask.key === key))
      return kept.length === current.size ? current : new Map(kept)
    })
  }, [asks])
  if (!asks.length) return null
  const waiting = asks.filter((ask) => !sent.has(ask.key))
  const isBriefExpanded = (ask: SessionAsk) => ask.brief?.state === 'writing' || (ask.brief?.state === 'failed' && Boolean(ask.brief.previous)) || briefOpen.has(ask.key)
  const unbriefed = waiting.filter((ask) => !ask.brief && canWriteAskBrief(ask))
  const first = waiting[0] ?? asks[0]!
  const now = Date.now()
  const choices: AskAnswer[] = waiting.flatMap((ask) => {
    const options = picked.get(ask.key)
    return options?.length ? [{ ask, answer: joinAskOptions(ask, options) }] : []
  })
  const pick = (ask: SessionAsk, option: string) => setPicked((current) => {
    const next = new Map(current)
    const options = current.get(ask.key) ?? []
    const toggled = options.includes(option) ? options.filter((entry) => entry !== option) : ask.multiple ? [...options, option] : [option]
    if (toggled.length) next.set(ask.key, toggled)
    else next.delete(ask.key)
    return next
  })
  const unpick = (keys: readonly string[]) => setPicked((current) => {
    const next = new Map(current)
    for (const key of keys) next.delete(key)
    return next
  })
  const send = () => {
    if (!choices.length) return
    onAnswer(choices)
    unpick(choices.map(({ ask }) => ask.key))
    setSent((current) => {
      const next = new Map(current)
      for (const { ask, answer } of choices) next.set(ask.key, answer)
      return next
    })
    // A send that never closed its asks gives the picks back, so one Send retries them all.
    window.setTimeout(() => setSent((current) => {
      const stale = choices.filter(({ ask, answer }) => current.get(ask.key) === answer)
      if (!stale.length) return current
      setPicked((picks) => new Map([...picks, ...stale.map(({ ask }) => [ask.key, picked.get(ask.key) ?? []] as const)]))
      const next = new Map(current)
      for (const { ask } of stale) next.delete(ask.key)
      return next
    }), SENT_RETRY_MS)
  }
  const reply = (ask: SessionAsk) => {
    const others = choices.filter((choice) => choice.ask.key !== ask.key)
    const own = picked.get(ask.key)
    onReply(ask, others, own?.length ? joinAskOptions(ask, own) : undefined)
    unpick([ask.key, ...others.map((choice) => choice.ask.key)])
  }
  const sendLabel = choices.length > 1 ? `Send ${choices.length} answers` : 'Send answer'
  return (
    <div className="chat-ask-tray" data-testid="ask-tray">
      <div className={cn('chat-ask-panel', open && 'open')}>
        <div className="chat-ask-heading">
          <button type="button" className="chat-ask-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            <ChevronRight className="chat-ask-chevron size-3.5 shrink-0" aria-hidden="true" />
            <span className="chat-ask-diamond" aria-hidden="true">◆</span>
            <b className="shrink-0">Waiting on you</b>
            <span className="chat-ask-count" aria-label={`${waiting.length} open`}>{waiting.length}</span>
            {!open ? <span className="min-w-0 flex-1 truncate text-muted-foreground">{first.question}</span> : <span className="flex-1" />}
            <span className="shrink-0 text-2xs text-muted-foreground">asked {relativeTime(first.askedAt, now).replace('Just now', 'just now')}</span>
          </button>
          {open && onBrief && unbriefed.length >= 2 ? <div className="chat-ask-brief-all"><Button size="xs" variant="ghost-muted" disabled={disabled} onClick={() => unbriefed.forEach((ask) => onBrief(ask))}>✦ Brief all</Button></div> : null}
        </div>
        {open ? (
          <>
            <ul className={cn('chat-ask-list', asks.some(isBriefExpanded) && 'has-expanded-brief')} aria-label="Questions waiting on you">
              {asks.map((ask) => {
                const answered = sent.get(ask.key)
                const choice = picked.get(ask.key) ?? []
                const showWhy = whyOpen.has(ask.key)
                const showBrief = isBriefExpanded(ask)
                const answerControls = answered !== undefined ? (
                  <p className="chat-ask-sent text-success" role="status"><Check className="size-3.5" aria-hidden="true" /> Sent “{answered}”</p>
                ) : (
                  <div className="chat-ask-options" role="group" aria-label={ask.question}>
                    {ask.multiple ? <span className="chat-ask-hint text-2xs text-muted-foreground">Pick any</span> : null}
                    {ask.options.map((option, index) => {
                      const chosen = choice.includes(option)
                      const recommended = index === ask.recommend
                      return (
                        <Button key={option} size="xs" variant={chosen ? 'default' : 'outline'} disabled={disabled} aria-pressed={chosen}
                          className={cn(recommended && !chosen && 'chat-ask-recommended')}
                          title={recommended ? 'Recommended by the agent' : undefined}
                          onClick={() => pick(ask, option)}>
                          {chosen ? <Check className="size-3" aria-hidden="true" /> : null}
                          {option}{recommended ? ' (recommended)' : ''}
                        </Button>
                      )
                    })}
                    {/* A block takes only its own options, as it does in the reply. */}
                    {ask.block ? null : <Button size="xs" variant="ghost-muted" onClick={() => reply(ask)}>Reply…</Button>}
                  </div>
                )
                return (
                  <li key={ask.key} className={cn('chat-ask-item', answered !== undefined && 'sent')}>
                    <div className="chat-ask-item-head">
                      <h4>{ask.question}</h4>
                      {onDismiss && answered === undefined ? (
                        <Button size="xs" variant="ghost-muted" className="chat-ask-dismiss" aria-label={`Dismiss “${ask.question}”`}
                          title="Dismiss without answering; the agent is told on its next turn"
                          onClick={() => { unpick([ask.key]); onDismiss(ask) }}>
                          <X className="size-3" aria-hidden="true" /> Dismiss
                        </Button>
                      ) : null}
                    </div>
                    {ask.context ? <p className="chat-ask-context">{ask.context}</p> : null}
                    {ask.why && showWhy ? <p className="chat-ask-why">{ask.why}</p> : null}
                    {answerControls}
                    {onBrief || ask.brief || ask.needsContext || ask.why || anchored.has(ask.key) || ask.link ? (
                      <div className="chat-ask-links">
                        <AskBriefLink ask={ask} expanded={showBrief} onToggle={() => toggleBrief(ask.key)} onBrief={onBrief} disabled={disabled} />
                        {ask.why ? (
                          <button type="button" aria-expanded={showWhy} onClick={() => setWhyOpen((current) => {
                            const next = new Set(current)
                            if (!next.delete(ask.key)) next.add(ask.key)
                            return next
                          })}>{showWhy ? 'Hide why' : 'Why it matters'}</button>
                        ) : null}
                        {anchored.has(ask.key) ? <button type="button" onClick={() => onJump(ask)}>Jump to where I asked <ArrowUp className="size-3" aria-hidden="true" /></button> : null}
                        {ask.link ? <a href={ask.link} target="_blank" rel="noopener noreferrer">Open link <ExternalLink className="size-3" aria-hidden="true" /></a> : null}
                      </div>
                    ) : null}
                    {showBrief ? <AskBriefView ask={ask} onBrief={onBrief} onOpenBriefPage={onOpenBriefPage}
                      onCollapse={() => toggleBrief(ask.key)} disabled={disabled}
                      decide={answerControls}
                      onCorrection={answered === undefined ? () => {
                        const others = choices.filter((choice) => choice.ask.key !== ask.key)
                        onReply(ask, others, 'About the brief: ')
                        unpick([ask.key, ...others.map((choice) => choice.ask.key)])
                      } : undefined} /> : null}
                  </li>
                )
              })}
            </ul>
            {waiting.length ? (
              <div className="chat-ask-actions">
                <span className="text-muted-foreground">
                  {/* Several questions count answered questions; one counts its picked options. */}
                  {waiting.length > 1 ? `${choices.length} of ${waiting.length} picked` : choices.length ? `${picked.get(waiting[0]!.key)?.length ?? 1} picked` : 'Pick an answer'}
                  {choices.length && choices.length < waiting.length ? ' · the rest stay open' : ''}
                </span>
                <Button size="xs" disabled={disabled || !choices.length} onClick={send}>{sendLabel}</Button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}
