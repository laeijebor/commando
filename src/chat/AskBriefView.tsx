import type { ReactNode } from 'react'
import { ArrowUpRight, Check, FileText, GitPullRequest, MessageSquare, RefreshCw, Star } from 'lucide-react'
import type { AskBrief } from '../../shared/ask-briefs'
import type { SessionAsk } from '../../shared/protocol'
import { relativeTime } from '../relativeTime'

/** Block-derived asks have no writable daemon brief, even if an older brief is attached. */
export function canWriteAskBrief(ask: SessionAsk): boolean {
  return !ask.block && !ask.key.startsWith('ui:')
}

/** Count the visible prose, rather than metadata such as hashes and model ids. */
export function briefReadMinutes(brief: AskBrief): number {
  const prose = [brief.lede, brief.why, brief.change, brief.recommendation,
    ...brief.options.flatMap((option) => [option.option, option.effect, option.undo]),
    ...brief.checks, ...brief.gaps, ...brief.sources.map((source) => source.label)].filter(Boolean).join(' ')
  return Math.max(1, Math.ceil(prose.trim().split(/\s+/u).length / 200))
}

export function briefModelName(model: string): string {
  const codex = /^gpt-(\d+(?:\.\d+)?)-(sol|astra|terra|luna)$/u.exec(model)
  if (codex) return `${codex[2]![0]!.toUpperCase()}${codex[2]!.slice(1)} ${codex[1]}`
  return model.replace(/^claude-/u, '').split('-').map((part) => /^\d+$/u.test(part) ? part : part[0]?.toUpperCase() + part.slice(1)).join(' ')
}

/** Shared first item in an ask's links row, on both the tray and Today. */
export function AskBriefLink({ ask, expanded, onToggle, onBrief, disabled = false }: {
  ask: SessionAsk
  expanded: boolean
  onToggle: () => void
  onBrief?: (ask: SessionAsk) => void
  disabled?: boolean
}) {
  const state = ask.brief
  if (state?.state === 'writing') return <span className="chat-ask-brief-chip is-writing" role="status"><span className="chat-ask-brief-dot" />Writing brief…</span>
  if (state?.state === 'ready') return <>
    <button type="button" className="chat-ask-brief-link" aria-expanded={expanded} onClick={onToggle}>✦ Read brief</button>
    <span className="chat-ask-brief-chip is-ready">Brief ready · {briefReadMinutes(state.brief)} min read</span>
  </>
  if (state?.state === 'failed') return <>
    <span className="chat-ask-brief-failure">Brief failed: {state.reason}</span>
    {onBrief && canWriteAskBrief(ask) ? <button type="button" disabled={disabled} onClick={() => onBrief(ask)}>Try again</button> : null}
  </>
  return <>
    {onBrief && canWriteAskBrief(ask) ? <button type="button" className="chat-ask-brief-link" disabled={disabled} onClick={() => onBrief(ask)}>✦ Brief me</button> : null}
    {ask.needsContext ? <span className="chat-ask-brief-chip is-context">Needs context</span> : null}
  </>
}

export function AskBriefView({ ask, onBrief, onOpenBriefPage, onCollapse, onCorrection, decide, compact = false, model, disabled = false }: {
  ask: SessionAsk
  onBrief?: (ask: SessionAsk) => void
  onOpenBriefPage?: (ask: SessionAsk) => void
  onCollapse?: () => void
  onCorrection?: () => void
  /** The owner's answer controls, using its existing pick/send state. */
  decide?: ReactNode
  compact?: boolean
  model?: string
  disabled?: boolean
}) {
  const state = ask.brief
  if (!state) return null
  const writing = state.state === 'writing'
  const brief = state.state === 'ready' ? state.brief : state.previous
  return <section className={`chat-ask-brief${compact ? ' is-compact' : ''}`} aria-label="Ask brief" aria-busy={writing}>
    <header className="chat-ask-brief-bar">
      <span className="chat-ask-brief-spark" aria-hidden="true">✦</span><b>Brief</b>
      <span>{writing ? `Writing${model ? ` · ${briefModelName(model)}` : ''}` : brief ? `· ${briefReadMinutes(brief)} min read` : ''}</span>
      <span className="chat-ask-brief-grow" />
      {onOpenBriefPage && brief && state.pageId ? <button type="button" className="chat-ask-brief-link" onClick={() => onOpenBriefPage(ask)}>Open as page <ArrowUpRight aria-hidden="true" /></button> : null}
      {onCollapse && state.state === 'ready' ? <button type="button" aria-expanded="true" onClick={onCollapse}>Collapse</button> : null}
    </header>
    {writing ? <div className="chat-ask-brief-body" role="status" aria-label="Brief progress">
      <ul className="chat-ask-brief-steps">{state.steps.map((step, index) => <li key={`${index}:${step}`}>
        {index === state.steps.length - 1 ? <span className="chat-ask-brief-dot" aria-label="In progress" /> : <Check aria-label="Done" />}{step}
      </li>)}</ul>
      <div className="chat-ask-brief-skeleton" aria-hidden="true">{[82, 64, 95, 88, 70].map((width) => <div key={width} style={{ width: `${width}%` }} />)}</div>
    </div> : null}
    {brief ? <>
      {state.state !== 'ready' ? <p className="chat-ask-brief-outdated">Outdated: the question changed</p> : null}
      <div className={`chat-ask-brief-body${state.state !== 'ready' ? ' is-outdated' : ''}`}>
        <p className="chat-ask-brief-lede">{brief.lede}</p>
        <div className="chat-ask-brief-section"><h5>Why you're being asked</h5><p>{brief.why}</p></div>
        {brief.change ? <div className="chat-ask-brief-section"><h5>What changes</h5><pre>{brief.change}</pre></div> : null}
        {brief.options.length ? <div className="chat-ask-brief-section"><h5>Your options</h5>
          <div className="chat-ask-brief-table"><table><thead><tr><th>Option</th><th>What happens</th><th>Undo</th></tr></thead>
            <tbody>{brief.options.map((option, index) => {
              const recommended = option.option === ask.options[ask.recommend ?? -1]
              return <tr key={index} className={recommended ? 'is-recommended' : undefined}><td>{option.option}{recommended ? <Star aria-label="Recommended" /> : null}</td><td>{option.effect}</td><td>{option.undo ?? '—'}</td></tr>
            })}</tbody></table></div>
        </div> : null}
        {brief.checks.length ? <div className="chat-ask-brief-section"><h5>Worth checking</h5><ul className="chat-ask-brief-callout is-warning">{brief.checks.map((check, index) => <li key={index}>{check}</li>)}</ul></div> : null}
        {brief.recommendation ? <div className="chat-ask-brief-section"><h5>The agent recommends</h5><p className="chat-ask-brief-callout">{brief.recommendation}</p></div> : null}
        {brief.gaps.length ? <div className="chat-ask-brief-section"><h5>Not in the conversation</h5><ul>{brief.gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul></div> : null}
        {brief.sources.length ? <div className="chat-ask-brief-section"><h5>Sources</h5><div className="chat-ask-brief-sources">{brief.sources.map((source, index) => {
          const Icon = source.kind === 'turns' ? MessageSquare : source.kind === 'pr' ? GitPullRequest : source.kind === 'ci' ? Check : FileText
          return <span key={index} title={source.ref}><Icon aria-hidden="true" />{source.label}</span>
        })}</div></div> : null}
      </div>
      {decide ? <div className="chat-ask-brief-decide" role="group" aria-label="Decide"><span>Decide:</span>{decide}</div> : null}
      <footer className="chat-ask-brief-foot">
        <span>{brief.author.kind === 'model' ? briefModelName(brief.author.model) : 'Written by the agent'} · {relativeTime(brief.createdAt, Date.now()).replace('Just now', 'just now')}</span>
        <span className="chat-ask-brief-grow" />
        {onBrief && canWriteAskBrief(ask) ? <button type="button" disabled={disabled || writing} onClick={() => onBrief(ask)}><RefreshCw aria-hidden="true" />Regenerate</button> : null}
        {onCorrection ? <button type="button" disabled={disabled} onClick={onCorrection}>Something's wrong</button> : null}
      </footer>
    </> : null}
  </section>
}
