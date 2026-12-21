import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowLeft, ArrowUpRight, Bot, ChevronDown, CircleAlert, CircleCheck, CircleSlash, CircleX, LoaderCircle, MessageSquareShare, MoveDownRight, Square, SquareTerminal } from 'lucide-react'
import type { ChatItem, ChatTaskAction } from '../../shared/agent-chat'
import { cn } from './cn'
import type { SubagentItem, TimelineRow } from '../../shared/chat-timeline'
import { elapsedLabel, subagentMetrics, type SubagentMetrics } from '../../shared/chat-subagents'
import type { OpenedChat } from '../openedChats'
import { relativeTime } from '../relativeTime'
import { relayAvailability, subagentLabel, subagentTypeLabel } from './turnFlow'
import { Button } from './ui/button'

/** A clock that ticks once a second while something live is on screen. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

export function SubagentStateIcon({ agent, className }: { agent: SubagentItem; className?: string }) {
  const base = cn('size-3.5 shrink-0', className)
  switch (agent.state) {
    case 'quiet': return <CircleAlert className={cn(base, 'text-warning')} aria-label="Quiet" />
    case 'running': return <LoaderCircle className={cn(base, 'animate-spin text-primary')} aria-label="Running" />
    case 'completed': return <CircleCheck className={cn(base, 'text-success')} aria-label="Done" />
    case 'failed': return <CircleX className={cn(base, 'text-destructive')} aria-label="Failed" />
    case 'stopped': return <CircleSlash className={cn(base, 'text-icon-muted')} aria-label="Stopped" />
  }
}

const metrics = subagentMetrics

function MetricsLine({ info, showLastAction = true }: { info: SubagentMetrics; showLastAction?: boolean }) {
  return (
    <>
      <span className="tabular-nums">{info.line}</span>
      {info.quiet ? <> · <span className="text-warning">{info.quiet}</span></> : null}
      {showLastAction && info.lastAction ? ` · ${info.lastAction}` : ''}
    </>
  )
}

/** Subagents of one turn as a card; SDK rows open their transcript. */
export function SubagentGroup({ row, items, now, onOpen, onTask, controlsDisabled }: {
  row: Extract<TimelineRow, { kind: 'subagents' }>
  items: readonly ChatItem[]
  now: number
  onOpen?: (toolUseId: string) => void
  onTask?: (action: ChatTaskAction, agent: SubagentItem) => void
  controlsDisabled?: boolean
}) {
  const running = row.items.filter((agent) => agent.state === 'running' || agent.state === 'quiet').length
  const shells = row.items.every((agent) => agent.shell)
  return (
    <div className="mb-2 overflow-hidden rounded-lg border border-border bg-card" data-testid="subagent-group">
      {row.items.length > 1 ? (
        <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1 text-2xs text-muted-foreground">
          {shells ? <SquareTerminal className="size-3.5" aria-hidden="true" /> : <Bot className="size-3.5" aria-hidden="true" />}
          {row.items.length} {shells ? 'background shells' : 'subagents'}{running ? ` · ${running} running` : ''}
        </div>
      ) : null}
      <ul className="flex flex-col">
        {row.items.map((agent) => {
          const info = metrics(agent, items, now)
          return (
            <li key={agent.id} className="flex items-center border-b border-border last:border-b-0">
              <button
                type="button"
                className="flex w-full min-w-0 flex-1 cursor-pointer items-start gap-2 px-2.5 py-1.5 text-left hover:bg-accent disabled:cursor-default"
                onClick={() => onOpen?.(agent.id)}
                disabled={!onOpen || Boolean(agent.runtime)}
                aria-label={`Open subagent ${subagentLabel(agent)}`}
              >
                <SubagentStateIcon agent={agent} className="mt-1" />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-baseline gap-1.5">
                    <span className="truncate text-sm text-foreground">{subagentLabel(agent)}</span>
                    {subagentTypeLabel(agent) ? <span className="min-w-0 shrink truncate text-2xs text-muted-foreground">{subagentTypeLabel(agent)}</span> : null}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    <MetricsLine info={info} />
                  </span>
                </span>
              </button>
              {agent.runtime && onTask ? <span className="pr-2"><SubagentControls agent={agent} onTask={onTask} disabled={controlsDisabled} /></span> : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** Stop and Background for one running subagent. */
export function SubagentControls({ provider = 'Claude', agent, onTask, disabled }: { provider?: string; agent: SubagentItem; onTask: (action: ChatTaskAction, agent: SubagentItem) => void; disabled?: boolean }) {
  if ((agent.state !== 'running' && agent.state !== 'quiet') || (!agent.runtime && !agent.agentId)) return null
  return (
    <>
      {!agent.runtime && !agent.background ? (
        <Button size="icon-xs" variant="ghost-muted" disabled={disabled} aria-label={`Background ${subagentLabel(agent)}`} title={`Run in the background (${provider} carries on)`} onClick={(event) => { event.stopPropagation(); onTask('background', agent) }}>
          <MoveDownRight aria-hidden="true" />
        </Button>
      ) : null}
      <Button size="icon-xs" variant="ghost-muted" disabled={disabled} aria-label={`Stop ${subagentLabel(agent)}`} title={agent.shell ? 'Stop this shell' : 'Stop this subagent'} onClick={(event) => { event.stopPropagation(); onTask('stop', agent) }}>
        <Square className="size-3 fill-current text-destructive" aria-hidden="true" />
      </Button>
    </>
  )
}

/** An opened chat's state in the words and icons subagents use: one that ended its turn reads as done. */
function OpenedChatStateIcon({ chat: { group, row, disconnected } }: { chat: OpenedChat }) {
  const base = 'size-3.5 shrink-0'
  if (disconnected) return <CircleSlash className={cn(base, 'text-icon-muted')} aria-label="Not connected" />
  if (group === 'needs_you') return <CircleAlert className={cn(base, 'text-warning')} aria-label="Needs you" />
  if (group === 'working') return <LoaderCircle className={cn(base, 'animate-spin text-primary')} aria-label="Running" />
  if (row.briefTone === 'warn') return <CircleAlert className={cn(base, 'text-warning')} aria-label="Stalled" />
  return <CircleCheck className={cn(base, 'text-success')} aria-label="Done" />
}

function openedChatMetrics({ group, row, disconnected }: OpenedChat, now: number): string {
  if (disconnected) return 'not connected'
  if (group === 'needs_you') return `needs you · ${relativeTime(row.time, now)}`
  if (group !== 'working') return `${row.briefTone === 'warn' ? 'stalled' : 'done'} · ${relativeTime(row.time, now)}`
  return ['running', row.toolCount ? `${row.toolCount} ${row.toolCount === 1 ? 'tool' : 'tools'}` : '', elapsedLabel(now - row.time)].filter(Boolean).join(' · ')
}

type SwitcherEntry = { key: string; agent?: SubagentItem; chat?: OpenedChat }

/**
 * Main plus each subagent and each chat this one opened, like the Claude Code
 * TUI's agent list: ↑/↓ move, Enter opens. Shows which one the pane is viewing.
 */
export function AgentSwitcher({ provider = 'Claude', title = 'Agents', agents, opened = [], items, viewing, viewingChat, mainNeedsYou, now, disabled, externalDisabled, userOpen, onUserOpen, onSelect, onSelectChat, onTask }: {
  provider?: string
  title?: string
  agents: SubagentItem[]
  /** Chats this chat opened. */
  opened?: readonly OpenedChat[]
  items: readonly ChatItem[]
  /** The viewed subagent's id; with no viewed chat either, the pane shows main. */
  viewing: string | undefined
  /** The viewed opened chat's target id. */
  viewingChat?: string
  /** Main waits on the user while its own composer is off screen. */
  mainNeedsYou?: boolean
  now: number
  disabled?: boolean
  externalDisabled?: boolean
  /** Whether the user opened or closed the list; null leaves it to what is running. */
  userOpen: boolean | null
  onUserOpen: (open: boolean) => void
  onSelect: (toolUseId: string | undefined) => void
  onSelectChat?: (targetId: string) => void
  onTask: (action: ChatTaskAction, agent: SubagentItem) => void
}) {
  const entries: SwitcherEntry[] = [{ key: 'main' }, ...agents.map((agent) => ({ key: agent.id, agent })), ...opened.map((chat) => ({ key: chat.row.targetId, chat }))]
  const viewingKey = viewingChat ?? viewing ?? 'main'
  const list = useRef<HTMLUListElement>(null)
  const [focusIndex, setFocusIndex] = useState(() => Math.max(0, entries.findIndex((entry) => entry.key === viewingKey)))
  const focusRow = (index: number) => {
    const next = (index + entries.length) % entries.length
    setFocusIndex(next)
    list.current?.querySelectorAll<HTMLElement>('[role="option"]')[next]?.focus()
  }
  const choose = (entry: SwitcherEntry | undefined) => {
    if (!entry || entry.agent?.runtime) return
    if (entry.chat) onSelectChat?.(entry.chat.row.targetId)
    else onSelect(entry.agent?.id)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if ((event.target as HTMLElement).closest('button')) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      focusRow(focusIndex + (event.key === 'ArrowDown' ? 1 : -1))
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      choose(entries[focusIndex])
    } else if (event.key === 'Escape' && viewingKey !== 'main') {
      event.preventDefault()
      onSelect(undefined)
    }
  }
  const running = agents.filter((agent) => agent.state === 'running' || agent.state === 'quiet').length + opened.filter((chat) => chat.group === 'working').length
  const needYou = opened.filter((chat) => chat.group === 'needs_you').length
  // Open while something runs, waits on the user or is on screen, so a short pane keeps its timeline otherwise.
  const open = userOpen ?? (running > 0 || needYou > 0 || viewingKey !== 'main')
  const viewed = entries.find((entry) => entry.key === viewingKey)
  const viewedLabel = viewed?.agent ? subagentLabel(viewed.agent) : viewed?.chat?.row.title ?? 'Main'
  return (
    <div className="mx-auto mb-1.5 w-full max-w-[var(--chat-content-max-width)] rounded-lg border border-border bg-card" data-testid="agent-switcher">
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1 text-left text-2xs text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => onUserOpen(!open)}
      >
        <Bot className="size-3" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {title} · viewing {viewedLabel}{running ? ` · ${running} running` : ''}{needYou ? <> · <span className="text-warning">{needYou} {needYou === 1 ? 'needs' : 'need'} you</span></> : null}
        </span>
        {open ? <span className="hidden sm:inline">↑↓ to choose · Enter to open</span> : null}
        <ChevronDown className={cn('size-3 shrink-0 transition-transform', !open && '-rotate-90')} aria-hidden="true" />
      </button>
      {open ? (
      <ul ref={list} role="listbox" aria-label={title} className={cn('flex flex-col overflow-y-auto px-1 pb-1', opened.length ? 'max-h-44' : 'max-h-28')} onKeyDown={onKeyDown}>
        {entries.map((entry, index) => {
          const { agent, chat } = entry
          const selected = entry.key === viewingKey
          const info = agent ? metrics(agent, items, now) : null
          const type = agent ? subagentTypeLabel(agent) : chat ? 'chat' : undefined
          return (
            <li
              key={entry.key}
              role="option"
              aria-selected={selected}
              tabIndex={index === focusIndex ? 0 : -1}
              onFocus={() => setFocusIndex(index)}
              aria-disabled={agent?.runtime ? true : undefined}
              onClick={() => choose(entry)}
              className={cn('flex min-h-7 min-w-0 shrink-0 items-center gap-2 rounded-md px-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring', agent?.runtime ? 'cursor-default' : 'cursor-pointer', selected ? 'bg-accent text-foreground' : 'text-secondary-label hover:bg-accent')}
            >
              {agent ? <SubagentStateIcon agent={agent} /> : chat ? <OpenedChatStateIcon chat={chat} />
                : mainNeedsYou ? <CircleAlert className="size-3.5 shrink-0 text-warning" aria-label="Needs you" />
                : <span className="flex size-3.5 shrink-0 items-center justify-center"><span className="size-2 rounded-full bg-primary" /></span>}
              <span className={cn('min-w-0 flex-1 truncate', chat?.row.unread && !selected && 'font-semibold text-foreground')}>{agent ? subagentLabel(agent) : chat ? chat.row.title : 'Main'}{type ? <span className="ml-1.5 text-2xs font-normal text-muted-foreground">{type}</span> : null}</span>
              {info ? <span className="min-w-0 truncate text-2xs tabular-nums text-muted-foreground"><MetricsLine info={info} showLastAction={Boolean(agent?.runtime || agent?.shell)} /></span> : null}
              {chat ? <span className={cn('min-w-0 max-w-[60%] truncate text-2xs tabular-nums', chat.group === 'needs_you' ? 'text-warning' : 'text-muted-foreground')}>{chat.group === 'needs_you' ? chat.row.brief || 'Needs you' : openedChatMetrics(chat, now)}</span> : null}
              {!agent && !chat && mainNeedsYou ? <span className="text-2xs text-warning">Needs you</span> : null}
              {agent ? <SubagentControls provider={provider} agent={agent} onTask={onTask} disabled={agent.runtime ? externalDisabled : disabled} /> : null}
            </li>
          )
        })}
      </ul>
      ) : null}
    </div>
  )
}

/** The top of an opened chat shown in its opener's pane: back to main, what it is, and the way to its own session. */
export function OpenedChatHeader({ chat, now, onBack, onOpenSession }: {
  chat: OpenedChat
  now: number
  onBack: () => void
  onOpenSession: () => void
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 border-b border-border bg-card px-2 py-1.5" data-testid="opened-chat-header">
      <Button size="xs" variant="ghost-muted" onClick={onBack} aria-label="Back to main" title="Back to main (Esc)">
        <ArrowLeft aria-hidden="true" />
        Main
      </Button>
      <OpenedChatStateIcon chat={chat} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-foreground">{chat.row.title}</span>
        <span className="block truncate text-2xs tabular-nums text-muted-foreground">{[chat.row.sessionName, openedChatMetrics(chat, now)].filter(Boolean).join(' · ')}</span>
      </span>
      <Button size="xs" variant="outline" onClick={onOpenSession} title="Open its own session">
        <ArrowUpRight aria-hidden="true" />
        Open in session
      </Button>
    </div>
  )
}

/** The top of a subagent's view: back to main, what it is, and what can be done with it. */
export function SubagentHeader({ provider = 'Claude', agent, items, now, disabled, onBack, onTask, onMessage }: {
  provider?: string
  agent: SubagentItem
  items: readonly ChatItem[]
  now: number
  disabled?: boolean
  onBack: () => void
  onTask: (action: ChatTaskAction, agent: SubagentItem) => void
  /** Starts a relayed message to it; absent when relaying isn't possible. */
  onMessage?: () => void
}) {
  const { line } = metrics(agent, items, now)
  const relay = relayAvailability(agent)
  return (
    <div className="flex min-w-0 items-center gap-1.5 border-b border-border bg-card px-2 py-1.5" data-testid="subagent-header">
      <Button size="xs" variant="ghost-muted" onClick={onBack} aria-label="Back to main" title="Back to main (Esc)">
        <ArrowLeft aria-hidden="true" />
        Main
      </Button>
      <SubagentStateIcon agent={agent} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-foreground">{subagentLabel(agent)}{agent.subagentType ? <span className="ml-1.5 text-2xs text-muted-foreground">{agent.subagentType}</span> : null}</span>
        <span className="block truncate text-2xs tabular-nums text-muted-foreground">{line}</span>
      </span>
      <SubagentControls provider={provider} agent={agent} onTask={onTask} disabled={disabled} />
      {onMessage ? (
        <Button
          size="xs"
          variant="outline"
          disabled={disabled || !relay.ok}
          title={relay.ok ? `Main ${provider} forwards your message to this subagent` : relay.reason}
          onClick={onMessage}
        >
          <MessageSquareShare aria-hidden="true" />
          Message
        </Button>
      ) : null}
    </div>
  )
}
