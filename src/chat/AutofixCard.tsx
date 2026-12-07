import { useState, type ReactNode } from 'react'
import { ChevronRight, CircleX, GitMerge, Wrench } from 'lucide-react'

import { autofixSummary, parseAutofixPrompt, readableComment, withoutTileEventMarker, type ChatAutofixEvent } from '../../shared/chat-tile-events'
import type { PrQuickLookTab } from '../PrQuickLook'
import { cn } from './cn'

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function Comment({ author, body, url }: ChatAutofixEvent['comments'][number]) {
  const [open, setOpen] = useState(false)
  const text = readableComment(body) || '(no text)'
  const long = text.length > 280 || text.split('\n').length > 4
  return (
    <div className="border-b border-border py-1.5 last:border-b-0">
      <div className="flex items-baseline gap-2 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground">{author}</span>
        <a className="ml-auto shrink-0 text-primary hover:underline" href={url} target="_blank" rel="noreferrer">View</a>
      </div>
      <div className={cn('mt-0.5 whitespace-pre-wrap break-words text-xs text-secondary-label', !open && long && 'line-clamp-4')}>{text}</div>
      {long ? <button type="button" className="mt-0.5 text-2xs text-primary hover:underline" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? 'Show less' : 'Show more'}</button> : null}
    </div>
  )
}

/**
 * The quiet header Commando's own prompts share: a centred line across the
 * chat, so they read as events rather than as messages the user typed.
 */
function CommandoEventHeader({ open, onToggle, title, children, testId }: { open: boolean; onToggle: () => void; title?: string; children: ReactNode; testId: string }) {
  return (
    <button
      type="button"
      className="group flex w-full items-center gap-2 py-0.5 text-left text-xs text-muted-foreground hover:text-secondary-label"
      aria-expanded={open}
      data-testid={testId}
      {...(title ? { title } : {})}
      onClick={onToggle}
    >
      <span className="h-px min-w-4 flex-1 bg-border" aria-hidden="true" />
      <Wrench className="size-3 shrink-0" aria-hidden="true" />
      <span className="flex min-w-0 max-w-[85%] items-center gap-1.5">{children}</span>
      <ChevronRight className={cn('size-3 shrink-0 text-icon-muted transition-transform', open && 'rotate-90')} aria-hidden="true" />
      <span className="h-px min-w-4 flex-1 bg-border" aria-hidden="true" />
    </button>
  )
}

const panel = 'mx-auto mt-1.5 w-full max-w-[85%] rounded-lg border border-border bg-card px-3 pb-2.5 pt-1 text-sm text-secondary-label'

/** A PR auto-fix round Commando sent on the user's behalf. */
export function AutofixCard({ event, onOpenPr }: { event: ChatAutofixEvent; onOpenPr?: (repo: string, number: number, tab: PrQuickLookTab) => void }) {
  const [open, setOpen] = useState(false)
  const name = `${event.repo.split('/').at(-1) ?? event.repo}#${event.number}`
  const summary = autofixSummary(event)
  return (
    <div className="@container w-full" data-testid="autofix-card">
      <CommandoEventHeader open={open} onToggle={() => setOpen((value) => !value)} title={`${event.repo}#${event.number}`} testId="autofix-card-toggle">
        <span className="min-w-0 truncate">Auto-fix · <span className="font-medium text-secondary-label">{name}</span></span>
        {/* Narrow chats drop the summary rather than squeeze the PR name; expanding shows it all. */}
        {summary ? <span className="hidden min-w-0 shrink-[4] truncate @[400px]:inline">· {summary}</span> : null}
        <span className="shrink-0">· Round {event.round}/{event.maxRounds}</span>
      </CommandoEventHeader>
      {open ? (
        <div className={panel}>
          {event.failingChecks.length ? (
            <div className="py-1.5">
              <div className="text-xs text-muted-foreground">Failing checks{event.headSha ? <> on <span className="font-mono text-2xs">{event.headSha.slice(0, 7)}</span></> : null}</div>
              <ul className="mt-1 list-none space-y-0.5 pl-0">
                {event.failingChecks.map((name) => (
                  <li key={name} className="flex items-center gap-1.5 text-xs text-foreground">
                    <CircleX className="size-3 shrink-0 text-destructive" aria-hidden="true" />
                    <span className="min-w-0 truncate">{name}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {event.comments.length ? (
            <div className={cn('py-1', event.failingChecks.length && 'border-t border-border')}>
              <div className="pt-0.5 text-xs text-muted-foreground">New comments</div>
              {event.comments.map((comment, index) => <Comment key={`${comment.url}-${index}`} {...comment} />)}
            </div>
          ) : null}
          {event.conflictsWith !== undefined ? (
            <div className={cn('flex items-center gap-1.5 py-1.5 text-xs text-foreground', (event.failingChecks.length || event.comments.length) && 'border-t border-border')}>
              <GitMerge className="size-3 shrink-0 text-destructive" aria-hidden="true" />
              <span className="min-w-0 truncate">Merge conflicts{event.conflictsWith ? <> with <span className="font-mono text-2xs">{event.conflictsWith}</span></> : null}</span>
            </div>
          ) : null}
          <div className="flex items-center gap-3 pt-2 text-xs">
            {onOpenPr ? <button type="button" className="text-primary hover:underline" onClick={() => onOpenPr(event.repo, event.number, event.failingChecks.length ? 'Checks' : 'Conversation')}>Open PR</button> : null}
            <a className="text-primary hover:underline" href={event.url} target="_blank" rel="noreferrer">GitHub</a>
            <span className="ml-auto text-muted-foreground">Sent {time(event.at)}</span>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/**
 * A prompt Commando pushed whose card is no longer on record (older events
 * are dropped). It still reads as Commando's, with the prompt one click away.
 */
export function CommandoPromptCard({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const body = withoutTileEventMarker(text)
  const autofix = parseAutofixPrompt(body)
  const firstLine = body.split('\n', 1)[0] ?? ''
  return (
    <div className="w-full" data-testid="commando-prompt-card">
      <CommandoEventHeader open={open} onToggle={() => setOpen((value) => !value)} testId="commando-prompt-toggle" {...(autofix ? { title: `${autofix.repo}#${autofix.number}` } : {})}>
        {autofix ? (
          <>
            <span className="min-w-0 truncate">Auto-fix · <span className="font-medium text-secondary-label">{autofix.repo.split('/').at(-1)}#{autofix.number}</span></span>
            {autofix.round ? <span className="shrink-0">· Round {autofix.round}/{autofix.maxRounds}</span> : null}
          </>
        ) : <span className="min-w-0 truncate">Sent by Commando · {firstLine}</span>}
      </CommandoEventHeader>
      {open ? <div className={cn(panel, 'whitespace-pre-wrap break-words pt-2 text-xs')}>{body}</div> : null}
    </div>
  )
}
