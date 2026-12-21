import { memo, useEffect, useState, type ReactNode } from 'react'
import { ArrowRightLeft, Check, ChevronDown, Minimize2, Zap } from 'lucide-react'
import {
  hostTakesProfileSwitch,
  hostTakesSettings,
  providerName,
  selectedModelOption,
  type ChatContextUsage,
  type ChatModelOption,
  type ChatPlanLimit,
  type ChatPlanUsage,
  type ChatProvider,
  type ChatSessionInfo,
  type ChatSessionUsage,
  type ChatSettingsChange,
} from '../../shared/agent-chat'
import { EFFORT_LABELS, fastModeAvailable, fastModeOn, formatSessionUsageSummary, formatTokens, formatUsdCents, modelLabel, modelMenuAvailable, permissionDescription, permissionLabel, permissionModeOptions } from '../../shared/chat-composer'
import { HANDOFF_PROVIDERS } from '../../shared/chat-handoff'
import { claudeProfileLabel, type ClaudeProfile } from '../../shared/tmux-create'
import { cn } from './cn'
import { formatDuration, formatReadingAge, formatResetTime, headlineLimits, isLimitReached, isPlanUsageStale, reachedLimit, shortLimitLabel } from './planUsage'
import { Button } from './ui/button'
import { Popover, PopoverPopup, PopoverTrigger } from './ui/popover'

export { providerLabel } from '../../shared/chat-composer'

function Pill({ children, title }: { children: ReactNode; title?: string }) {
  return <span className="truncate rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground" title={title}>{children}</span>
}

export function PillTrigger({ label, open, disabled }: { label: string; open: boolean; disabled: boolean }) {
  return (
    <PopoverTrigger
      disabled={disabled}
      className={cn(
        'flex min-w-0 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-2xs disabled:cursor-default disabled:opacity-60',
        open ? 'border-primary text-foreground' : 'border-border text-muted-foreground hover:text-foreground',
      )}
    >
      <span className="truncate">{label}</span>
      <ChevronDown className="size-2.5 shrink-0 text-icon-muted" aria-hidden="true" />
    </PopoverTrigger>
  )
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return <h5 className="mx-2 mt-1 mb-0.5 text-2xs font-semibold uppercase tracking-wide text-icon-muted">{children}</h5>
}

export function MenuOption({ checked, label, description, truncateLabel, onSelect }: { checked: boolean; label: string; description?: string; truncateLabel?: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      title={description ?? (truncateLabel ? label : undefined)}
      onClick={onSelect}
      className={cn('flex w-full min-w-0 items-baseline gap-2 rounded-[5px] px-2 py-1 text-left', checked ? 'bg-accent text-foreground' : 'text-secondary-label hover:bg-accent')}
    >
      <span className="w-3 shrink-0 self-center text-primary">{checked ? <Check className="size-3" aria-hidden="true" /> : null}</span>
      <span className={truncateLabel ? 'min-w-0 flex-1 truncate' : 'shrink-0'}>{label}</span>
      {description ? <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{description}</span> : null}
    </button>
  )
}

export type ChatHandoffTarget = { provider: ChatProvider; model?: string }

type PendingHandoff = {
  provider: ChatProvider
  model?: string
  modelLabel?: string
}

function HandoffConfirmStrip({
  pending,
  turnBusy,
  handingOff,
  onConfirm,
  onCancel,
}: {
  pending: PendingHandoff
  turnBusy: boolean
  handingOff: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const targetLabel = pending.modelLabel
    ? `${providerName(pending.provider)} (${pending.modelLabel})`
    : providerName(pending.provider)
  return (
    <div className="sticky bottom-0 z-10 mx-1 my-1.5 flex flex-col gap-1.5 rounded-md border border-border bg-card p-2 text-xs shadow-sm" role="region" aria-label="Confirm provider handoff" data-testid="handoff-confirm">
      <p className="text-foreground">
        Hand off to <span className="font-medium">{targetLabel}</span> in this worktree? Sends a brief of this chat.
      </p>
      {turnBusy ? (
        <p className="text-2xs text-warning">Wait for the current turn to finish before handing off.</p>
      ) : null}
      <div className="flex items-center gap-1.5">
        <Button size="xs" disabled={handingOff || turnBusy} onClick={onConfirm}>
          {handingOff ? 'Handing off…' : 'Hand off'}
        </Button>
        <Button size="xs" variant="outline" disabled={handingOff} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

function HandoffProviderSection({
  currentProvider,
  providerModels,
  pending,
  disabled,
  onSelect,
}: {
  currentProvider: ChatProvider
  providerModels?: Partial<Record<ChatProvider, ChatModelOption[]>>
  pending: PendingHandoff | null
  disabled: boolean
  onSelect: (choice: PendingHandoff) => void
}) {
  const providers = HANDOFF_PROVIDERS.filter((provider) => provider !== currentProvider)
  return (
    <div role="group" aria-label="Hand off to another provider">
      <SectionLabel>Hand off to another provider</SectionLabel>
      {providers.map((provider) => {
        const models = providerModels?.[provider] ?? []
        const choices: PendingHandoff[] = models.length
          ? models.map((model) => ({
              provider,
              ...(model.value !== 'default' ? { model: model.value, modelLabel: model.displayName } : {}),
            }))
          : [{ provider }]
        return (
          <div key={provider} className="mt-1">
            <div className="mx-2 mb-0.5 text-2xs font-medium text-muted-foreground">{providerName(provider)}</div>
            <div role="menu" aria-label={`Hand off to ${providerName(provider)}`}>
              {choices.map((choice, index) => {
                const option = models[index]
                const label = option ? option.displayName : 'Default'
                const description = option?.description ?? (models.length ? undefined : `Start with ${providerName(provider)}'s default`)
                const selected = pending?.provider === choice.provider && pending.model === choice.model
                return (
                  <button
                    key={`${provider}:${choice.model ?? 'default'}`}
                    type="button"
                    role="menuitem"
                    disabled={disabled}
                    title={description}
                    onClick={() => onSelect(choice)}
                    className={cn(
                      'flex w-full min-w-0 items-baseline gap-2 rounded-[5px] px-2 py-1 text-left disabled:opacity-60',
                      selected ? 'bg-accent text-foreground' : 'text-secondary-label hover:bg-accent',
                    )}
                  >
                    <span className="w-3 shrink-0 self-center text-icon-muted">
                      <ArrowRightLeft className="size-3" aria-hidden="true" />
                    </span>
                    <span className="shrink-0">{label}</span>
                    {description ? <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{description}</span> : null}
                  </button>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Model, effort, fast mode and cross-provider handoff, after t3code's ProviderModelPicker and TraitsPicker. */
export const ModelPicker = memo(function ModelPicker({ session, disabled, onConfigure, providerModels, onHandoff, open: controlledOpen, onOpenChange }: {
  session: ChatSessionInfo
  disabled: boolean
  onConfigure: (change: ChatSettingsChange) => void
  /** Cached models per provider for the cross-provider handoff section. */
  providerModels?: Partial<Record<ChatProvider, ChatModelOption[]>>
  /** Hands this pane over to another provider in the same worktree. */
  onHandoff?: (target: ChatHandoffTarget) => Promise<void>
  /** Lets the composer's `/model` open the menu. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const [ownOpen, setOwnOpen] = useState(false)
  const [pendingHandoff, setPendingHandoff] = useState<PendingHandoff | null>(null)
  const [handingOff, setHandingOff] = useState(false)
  const open = controlledOpen ?? ownOpen
  const setOpenRaw = onOpenChange ?? setOwnOpen
  const setOpen = (next: boolean) => {
    if (!next && !handingOff) setPendingHandoff(null)
    setOpenRaw(next)
  }
  const label = modelLabel(session)
  if (!label) return null
  const fast = fastModeOn(session)
  const pill = [label, ...(session.effort ? [EFFORT_LABELS[session.effort]] : [])].join(' · ')
  if (!session.models?.length || !modelMenuAvailable(session)) return <Pill title={session.model}>{pill}{fast ? ' · Fast' : ''}</Pill>
  const selected = selectedModelOption(session)
  const efforts = selected?.efforts ?? []
  const turnBusy = session.status === 'running' || session.status === 'starting' || session.status === 'waiting'
  const pick = (change: ChatSettingsChange) => {
    setOpen(false)
    onConfigure(change)
  }
  const confirmHandoff = async () => {
    if (!pendingHandoff || !onHandoff || handingOff || turnBusy) return
    setHandingOff(true)
    try {
      await onHandoff({ provider: pendingHandoff.provider, ...(pendingHandoff.model ? { model: pendingHandoff.model } : {}) })
      setPendingHandoff(null)
      setOpenRaw(false)
    } catch {
      setPendingHandoff(null)
      setOpenRaw(false)
    } finally {
      setHandingOff(false)
    }
  }
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PillTrigger label={pill} open={open} disabled={disabled} />
        <PopoverPopup className="max-h-[min(70vh,460px)] w-[320px] overflow-y-auto" aria-label="Model and effort">
          <SectionLabel>Model</SectionLabel>
          <div role="menu" aria-label="Model">
            {session.models.map((model) => (
              <MenuOption
                key={model.value}
                checked={model === selected}
                label={model.displayName}
                {...(model.description ? { description: model.description } : {})}
                onSelect={() => pick({ model: model.value })}
              />
            ))}
          </div>
          {efforts.length ? (
            <>
              <div className="mx-0.5 my-1 h-px bg-border" />
              <SectionLabel>Effort</SectionLabel>
              <div role="radiogroup" aria-label="Effort" className="mx-2 mt-0.5 mb-1.5 inline-flex overflow-hidden rounded-md border border-input">
                {efforts.map((effort) => (
                  <button
                    key={effort}
                    type="button"
                    role="radio"
                    aria-checked={session.effort === effort}
                    onClick={() => pick({ effort })}
                    className={cn('px-2 py-0.5 text-xs', session.effort === effort ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground')}
                  >
                    {EFFORT_LABELS[effort]}
                  </button>
                ))}
              </div>
            </>
          ) : null}
          {selected?.supportsFast ? (
            <>
              <div className="mx-0.5 my-1 h-px bg-border" />
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={fast}
                onClick={() => pick({ fast: !fast })}
                className={cn('flex w-full min-w-0 items-center gap-2 rounded-[5px] px-2 py-1 text-left', fast ? 'text-foreground' : 'text-secondary-label hover:bg-accent')}
              >
                <Zap className={cn('size-3 shrink-0', fast ? 'fill-current text-primary' : 'text-icon-muted')} aria-hidden="true" />
                <span className="shrink-0">Fast mode</span>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">Faster replies, higher usage</span>
                <span className={cn('relative h-3.5 w-6 shrink-0 rounded-full transition-colors', fast ? 'bg-primary' : 'bg-input')} aria-hidden="true">
                  <span className={cn('absolute top-0.5 size-2.5 rounded-full bg-background transition-[left]', fast ? 'left-3' : 'left-0.5')} />
                </span>
              </button>
            </>
          ) : null}
          {onHandoff ? (
            <>
              <div className="mx-0.5 my-1.5 h-px bg-border" />
              <HandoffProviderSection
                currentProvider={session.provider}
                {...(providerModels ? { providerModels } : {})}
                pending={pendingHandoff}
                disabled={handingOff}
                onSelect={setPendingHandoff}
              />
              {pendingHandoff ? (
                <HandoffConfirmStrip
                  pending={pendingHandoff}
                  turnBusy={turnBusy}
                  handingOff={handingOff}
                  onConfirm={() => void confirmHandoff()}
                  onCancel={() => setPendingHandoff(null)}
                />
              ) : null}
            </>
          ) : null}
        </PopoverPopup>
      </Popover>
      {fastModeAvailable(session) ? (
        <button
          type="button"
          aria-pressed={fast}
          disabled={disabled}
          title="Fast mode: faster replies, higher usage"
          onClick={() => onConfigure({ fast: !fast })}
          className={cn(
            'flex shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60',
            fast ? 'border-primary/40 text-primary hover:bg-primary/10' : 'border-border text-muted-foreground hover:text-foreground',
          )}
        >
          <Zap className={cn('size-3 shrink-0', fast && 'fill-current')} aria-hidden="true" />
          {fast ? 'Fast on' : 'Fast off'}
        </button>
      ) : null}
    </>
  )
})

export const PermissionPicker = memo(function PermissionPicker({ session, disabled, onConfigure }: { session: ChatSessionInfo; disabled: boolean; onConfigure: (change: ChatSettingsChange) => void }) {
  const [open, setOpen] = useState(false)
  const current = session.permissionMode
  if (!current) return null
  if (!hostTakesSettings(session)) return <Pill title="Restart this chat to change its settings">{permissionLabel(current, session)}</Pill>
  const modes = permissionModeOptions(session)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PillTrigger label={permissionLabel(current, session)} open={open} disabled={disabled} />
      <PopoverPopup className="w-[300px]" aria-label="Permissions">
        <div role="menu" aria-label="Permissions">
          {modes.map((mode) => (
            <MenuOption
              key={mode}
              checked={mode === current}
              label={permissionLabel(mode, session)}
              description={session.cloud && mode === 'bypassPermissions' ? "Full access in Cursor's VM." : permissionDescription(mode, session)}
              onSelect={() => {
                setOpen(false)
                if (mode !== current) onConfigure({ permissionMode: mode })
              }}
            />
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  )
})

/** `~/.claudep` reads as `claudep` until the profiles (and their Settings labels) load. */
export function profileFolderName(configDir: string): string {
  return configDir.split('/').filter(Boolean).pop()?.replace(/^\./u, '') || configDir
}

const homePath = (path: string) => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/u, '~')

/**
 * The chat's Claude profile. Picking another moves the conversation to that
 * login once the chat is idle; picking the current one withdraws that.
 */
export const ProfilePicker = memo(function ProfilePicker({ session, disabled, loadProfiles, onConfigure }: {
  session: ChatSessionInfo
  disabled: boolean
  loadProfiles?: () => Promise<ClaudeProfile[]>
  onConfigure: (change: ChatSettingsChange) => void
}) {
  const [open, setOpen] = useState(false)
  const [profiles, setProfiles] = useState<ClaudeProfile[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!open || !loadProfiles) return
    let live = true
    setError(null)
    loadProfiles().then(
      (loaded) => { if (live) setProfiles(loaded) },
      (failure: unknown) => { if (live) setError(failure instanceof Error ? failure.message : "Couldn't load your Claude profiles") },
    )
    return () => { live = false }
  }, [open, loadProfiles])
  const current = session.configDir
  if (!current) return null
  const nameOf = (configDir: string) => {
    const profile = profiles?.find((candidate) => candidate.configDir === configDir)
    return profile ? claudeProfileLabel(profile) : profileFolderName(configDir)
  }
  if (!loadProfiles || !hostTakesProfileSwitch(session)) return <Pill title={current}>{nameOf(current)}</Pill>
  const pending = session.profileSwitch
  const chosen = pending ?? current
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PillTrigger label={pending ? `${nameOf(current)} → ${nameOf(pending)}` : nameOf(current)} open={open} disabled={disabled} />
      <PopoverPopup className="w-[320px]" aria-label="Claude profile">
        <p className="px-2 pb-1.5 pt-0.5 text-xs text-muted-foreground">
          {pending
            ? `Moves to ${nameOf(pending)} when this chat and its asides are idle.`
            : 'Moves this conversation to another login. Its next reply reads the whole conversation again on that plan.'}
        </p>
        <div role="menu" aria-label="Claude profile">
          {profiles?.map((profile) => (
            <MenuOption
              key={profile.configDir}
              checked={profile.configDir === chosen}
              label={claudeProfileLabel(profile)}
              description={pending && profile.configDir === current ? 'Stay here' : homePath(profile.configDir)}
              onSelect={() => {
                setOpen(false)
                if (profile.configDir !== chosen) onConfigure({ configDir: profile.configDir })
              }}
            />
          ))}
          {!profiles ? <p className="px-2 py-1 text-xs text-muted-foreground">{error ?? 'Loading profiles…'}</p> : null}
        </div>
      </PopoverPopup>
    </Popover>
  )
})

function percent(part: number, whole: number): number {
  return Math.max(0, Math.min(100, (part / whole) * 100))
}

function formatPercent(value: number): string {
  return value < 10 ? `${value.toFixed(1).replace(/\.0$/, '')}%` : `${Math.round(value)}%`
}

/** Stable colours per kind of context, so a category keeps its colour as it grows. */
function categoryColor(name: string): string {
  if (/message|conversation/i.test(name)) return 'var(--accent)'
  if (/memory|skill/i.test(name)) return 'var(--amber)'
  if (/agent/i.test(name)) return 'var(--green)'
  return 'var(--cyan)'
}

/** A ring for how full the context window is, after t3code's ContextWindowMeter. */
export const ContextMeter = memo(function ContextMeter({ usage, canCompact, onCompact }: { usage: ChatContextUsage; canCompact: boolean; onCompact: () => void }) {
  const [open, setOpen] = useState(false)
  const used = percent(usage.usedTokens, usage.maxTokens)
  const overloaded = used > 90
  const radius = 9
  const circumference = 2 * Math.PI * radius
  const color = overloaded ? 'var(--red)' : 'var(--accent)'
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-accent"
        aria-label={`Context window ${formatPercent(used)} used`}
        data-overloaded={overloaded || undefined}
      >
        <svg viewBox="0 0 24 24" className="size-[22px] -rotate-90" aria-hidden="true">
          <circle cx="12" cy="12" r={radius} fill="none" stroke="var(--surface-hover)" strokeWidth="4" />
          <circle cx="12" cy="12" r={radius} fill="none" stroke={color} strokeWidth="4" strokeDasharray={circumference} strokeDashoffset={circumference * (1 - used / 100)} />
        </svg>
      </PopoverTrigger>
      <PopoverPopup className="grid w-[300px] gap-2 px-3 py-2.5" side="top" align="end" aria-label="Context window">
        <div className="flex items-baseline justify-between gap-3 text-sm">
          <b className="font-semibold text-foreground">Context</b>
          <span className={cn('tabular-nums', overloaded ? 'text-destructive' : 'text-muted-foreground')}>
            {formatTokens(usage.usedTokens)} / {formatTokens(usage.maxTokens)} · {formatPercent(used)}
          </span>
        </div>
        <div className="flex h-1.5 overflow-hidden rounded-[3px] bg-accent" role="progressbar" aria-label="Context window usage" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used)}>
          {usage.categories.map((category) => (
            <span key={category.name} className="block h-full" style={{ width: `${percent(category.tokens, usage.maxTokens)}%`, background: categoryColor(category.name) }} />
          ))}
        </div>
        {usage.categories.length ? (
          <div className="grid grid-cols-[10px_1fr_auto] items-center gap-x-1.5 gap-y-0.5 text-xs">
            {usage.categories.map((category) => (
              <span key={category.name} className="contents">
                <i className="block size-2 rounded-xs" style={{ background: categoryColor(category.name) }} />
                <span className="truncate">{category.name}</span>
                <span className="font-mono text-2xs text-muted-foreground">{formatTokens(category.tokens)}</span>
              </span>
            ))}
          </div>
        ) : null}
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {usage.autoCompact && usage.autoCompactThreshold
              ? `Auto-compacts at ${formatPercent(percent(usage.autoCompactThreshold, usage.maxTokens))}`
              : usage.autoCompact ? 'Compacts automatically' : 'Auto-compact is off'}
          </span>
          <Button size="xs" variant="outline" disabled={!canCompact} onClick={() => { setOpen(false); onCompact() }}>
            <Minimize2 aria-hidden="true" />
            Compact now
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  )
})

function sessionUsageTokenRows(usage: ChatSessionUsage): { label: string; tokens: number }[] {
  const rows = [
    { label: 'Total tokens', tokens: usage.totalTokens },
    { label: 'Input', tokens: usage.inputTokens },
    { label: 'Output', tokens: usage.outputTokens },
  ]
  if (usage.cacheReadTokens && usage.cacheReadTokens > 0) rows.push({ label: 'Cache read', tokens: usage.cacheReadTokens })
  if (usage.cacheWriteTokens && usage.cacheWriteTokens > 0) rows.push({ label: 'Cache write', tokens: usage.cacheWriteTokens })
  if (usage.reasoningTokens && usage.reasoningTokens > 0) rows.push({ label: 'Reasoning', tokens: usage.reasoningTokens })
  return rows
}

function sessionUsageCostRows(usage: ChatSessionUsage): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = []
  const planIncluded = usage.chargedCents === 0 && (usage.rawCostCents ?? 0) > 0
  if (usage.chargedCents !== undefined) {
    rows.push({ label: 'Billed', value: planIncluded ? 'Plan-included ($0.00)' : formatUsdCents(usage.chargedCents) })
  }
  if (usage.rawCostCents !== undefined && (usage.rawCostCents > 0 || usage.chargedCents === undefined)) {
    rows.push({ label: 'Undiscounted', value: formatUsdCents(usage.rawCostCents) })
  }
  return rows
}

/** Cumulative session tokens and optional billed cost when context window size isn't reported. */
export const SessionUsageBadge = memo(function SessionUsageBadge({ usage }: { usage: ChatSessionUsage }) {
  const [open, setOpen] = useState(false)
  const summary = formatSessionUsageSummary(usage)
  const tokenRows = sessionUsageTokenRows(usage)
  const costRows = sessionUsageCostRows(usage)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(
          'flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground hover:bg-accent hover:text-secondary-label',
          open && 'bg-accent text-secondary-label',
        )}
        aria-label={`Session usage: ${summary}`}
        title={`Session usage: ${summary}`}
        data-testid="session-usage-badge"
      >
        {summary}
      </PopoverTrigger>
      <PopoverPopup className="grid w-[260px] gap-2 px-3 py-2.5" side="top" align="end" aria-label="Session usage">
        <div className="flex items-baseline justify-between gap-3 text-sm">
          <b className="font-semibold text-foreground">Session usage</b>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">{summary}</span>
        </div>
        <div className="grid grid-cols-[1fr_auto] items-baseline gap-x-3 gap-y-0.5 text-xs">
          {tokenRows.map((row) => (
            <span key={row.label} className="contents">
              <span className="truncate text-muted-foreground">{row.label}</span>
              <span className="font-mono text-2xs tabular-nums text-foreground" title={row.tokens.toLocaleString()}>
                {formatTokens(row.tokens)}
              </span>
            </span>
          ))}
        </div>
        {costRows.length ? (
          <div className="grid grid-cols-[1fr_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border pt-2 text-xs">
            {costRows.map((row) => (
              <span key={row.label} className="contents">
                <span className="truncate text-muted-foreground">{row.label}</span>
                <span className="font-mono text-2xs tabular-nums text-foreground">{row.value}</span>
              </span>
            ))}
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  )
})

const SEVERITY_TEXT = { normal: '', warning: 'text-warning', critical: 'text-destructive' } as const
const SEVERITY_FILL = { normal: 'bg-primary', warning: 'bg-warning', critical: 'bg-destructive' } as const

function limitSeverity(limit: ChatPlanLimit, now: number): ChatPlanLimit['severity'] {
  if (isLimitReached(limit, now)) return 'critical'
  // A full window that has reset since the reading is open again.
  return limit.reached ? 'normal' : limit.severity
}

/** Re-renders on an interval, so reset countdowns and staleness keep up. */
function useClock(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}

function resetText(limit: ChatPlanLimit, now: number): string | null {
  if (limit.resetsAt === undefined) return null
  if (limit.resetsAt <= now) return 'Reset since this reading'
  const at = formatResetTime(limit.resetsAt, now)
  return limit.resetsAt - now < 24 * 3_600_000 ? `Resets ${at} · in ${formatDuration(limit.resetsAt - now)}` : `Resets ${at}`
}

/** The plan's 5h and weekly windows as two small bars, with every window in a popover. */
export const PlanUsageMeter = memo(function PlanUsageMeter({ usage, profile }: { usage: ChatPlanUsage; profile: string | null }) {
  const [open, setOpen] = useState(false)
  const now = useClock(30_000)
  const reached = reachedLimit(usage, now)
  const stale = isPlanUsageStale(usage, now)
  const age = formatReadingAge(usage.updatedAt, now)
  const headline = headlineLimits(usage)
  const summary = headline.map((limit) => `${limit.title} ${Math.round(limit.percent)}% used`).join(', ')
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(
          'flex shrink-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-2xs tabular-nums text-muted-foreground hover:bg-accent hover:text-secondary-label',
          open && 'bg-accent text-secondary-label',
          stale && !reached && 'opacity-50',
          reached && 'rounded-full border border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive',
        )}
        aria-label={reached ? `${reached.title} limit reached` : `Plan usage: ${summary}`}
        title={reached ? undefined : `Plan usage, ${age}${stale ? ' (stale)' : ''}`}
        data-testid="plan-usage-meter"
      >
        {reached ? (
          <span>{shortLimitLabel(reached)} limit reached{reached.resetsAt !== undefined ? ` · resets ${formatResetTime(reached.resetsAt, now)}` : ''}</span>
        ) : headline.map((limit) => (
          <span key={`${limit.kind}:${limit.title}`} className={cn('flex items-center gap-1', SEVERITY_TEXT[limitSeverity(limit, now)])}>
            {shortLimitLabel(limit)}
            <span className="block h-1 w-6 overflow-hidden rounded-[2px] bg-accent" aria-hidden="true">
              <span className={cn('block h-full', SEVERITY_FILL[limitSeverity(limit, now)])} style={{ width: `${limit.percent}%` }} />
            </span>
            {Math.round(limit.percent)}%
          </span>
        ))}
      </PopoverTrigger>
      <PopoverPopup className="grid w-[300px] gap-2.5 px-3 py-2.5" side="top" align="end" aria-label="Plan usage">
        <div className="flex items-baseline justify-between gap-3 text-sm">
          <b className="font-semibold text-foreground">Plan usage</b>
          <span className="truncate text-xs text-muted-foreground">{[usage.plan && usage.plan[0]!.toUpperCase() + usage.plan.slice(1), profile].filter(Boolean).join(' · ')}</span>
        </div>
        {usage.limits.map((limit) => {
          const severity = limitSeverity(limit, now)
          const reset = resetText(limit, now)
          return (
            <div key={`${limit.kind}:${limit.title}`} className="grid gap-1">
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="truncate text-foreground">{limit.title}</span>
                <span className={cn('tabular-nums', severity === 'normal' ? 'text-muted-foreground' : SEVERITY_TEXT[severity])}>
                  {isLimitReached(limit, now) ? 'Limit reached' : `${Math.round(limit.percent)}% used`}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-[3px] bg-accent" role="progressbar" aria-label={`${limit.title} usage`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(limit.percent)}>
                <span className={cn('block h-full', SEVERITY_FILL[severity])} style={{ width: `${limit.percent}%` }} />
              </div>
              {reset ? <span className="text-2xs text-muted-foreground">{reset}</span> : null}
            </div>
          )
        })}
        <div className={cn('border-t border-border pt-2 text-2xs', stale ? 'text-warning' : 'text-muted-foreground')}>
          Updated {age}{stale ? ' · refreshes after the next turn' : ''}
        </div>
      </PopoverPopup>
    </Popover>
  )
})
