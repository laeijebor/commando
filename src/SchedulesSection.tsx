import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'
import {
  defaultSchedulePermissionMode, isLiveRun, isUnreadRun, SCHEDULE_RETENTION_DAYS, schedulePermissionModes,
  type Schedule, type ScheduleInput, type ScheduleRun,
} from '../shared/schedules'
import { PERMISSION_MODES } from '../shared/chat-composer'
import {
  chatUsesClaudeProfile,
  claudeProfileLabel, defaultClaudeProfile, modelCatalogFor, modelChoices, modelProvider,
  type ChatLaunchProvider, type ChatPermissionMode, type ClaudeProfile, type ModelCatalogs,
} from '../shared/tmux-create'
import { describeSchedule, relativeTime, type ScheduleData, type SchedulesApi } from './schedulesApi'
import './cloud-tasks.css'
import './schedules.css'

const PROVIDERS: { value: ChatLaunchProvider; label: string }[] = [
  { value: 'claude-chat', label: 'Claude' }, { value: 'codex-chat', label: 'Codex' }, { value: 'cursor-chat', label: 'Cursor' },
  { value: 'muse-chat', label: 'Muse' }, { value: 'deepseek-chat', label: 'DeepSeek' }, { value: 'gpt-chat', label: 'GPT' },
]
const PRESETS: { label: string; cron: string }[] = [
  { label: 'Weekdays 09:00', cron: '0 9 * * 1-5' }, { label: 'Daily 07:30', cron: '30 7 * * *' },
  { label: 'Fridays 16:00', cron: '0 16 * * 5' }, { label: 'Hourly', cron: '0 * * * *' },
]
const STATUS: Record<ScheduleRun['status'], { glyph: string; label: string }> = {
  starting: { glyph: '◌', label: 'Starting' }, running: { glyph: '●', label: 'Running' }, needs_you: { glyph: '●', label: 'Needs you' },
  done: { glyph: '✓', label: 'Done' }, failed: { glyph: '✕', label: 'Failed' }, skipped: { glyph: '–', label: 'Skipped' },
}
const providerLabel = (provider: ChatLaunchProvider) => PROVIDERS.find((entry) => entry.value === provider)?.label ?? provider
const modeLabel = (mode: ChatPermissionMode) => PERMISSION_MODES[mode]?.label ?? mode

/** What a schedule's runs need to name their model: profiles (for their own default) and the cached model lists. */
type AgentChoices = { profiles: ClaudeProfile[]; catalogs: ModelCatalogs | null; error?: string }
const NO_CHOICES: AgentChoices = { profiles: [], catalogs: null }

/** A model value as its picker calls it ("sonnet" → "Sonnet 5.5"), else the value itself. */
function modelName(choices: AgentChoices, provider: ChatLaunchProvider, configDir: string | undefined, value: string): string {
  return modelCatalogFor(choices.catalogs, provider, configDir)?.models.find((model) => model.value === value)?.displayName ?? value
}

/** The profile a Claude run starts on: its own, else the default one (as the launcher picks). */
const runProfile = (profiles: ClaudeProfile[], configDir: string | undefined) =>
  configDir ? profiles.find((candidate) => candidate.configDir === configDir) : defaultClaudeProfile(profiles)

/** The model an unpinned run gets: the Claude profile's own setting, or the provider's default. */
function inheritedModel(choices: AgentChoices, provider: ChatLaunchProvider, configDir: string | undefined): string | undefined {
  if (provider !== 'claude-chat') return undefined
  const profile = runProfile(choices.profiles, configDir)
  return profile?.defaultModel ? modelName(choices, provider, profile.configDir, profile.defaultModel) : undefined
}

/** "Sonnet 5.5" for a pinned model; "Profile default (Fable 5.2)" when it is inherited. */
export function scheduleModelText(schedule: Pick<Schedule, 'agent'>, choices: AgentChoices): string {
  const { provider, configDir, model } = schedule.agent
  if (model) return modelName(choices, provider, configDir, model)
  const inherited = inheritedModel(choices, provider, configDir)
  return provider === 'claude-chat' ? `Profile default${inherited ? ` (${inherited})` : ''}` : 'Default model'
}

/** Loads profiles and model lists once for the whole section; a failure leaves the defaults unnamed. */
function useAgentChoices(loadClaudeProfiles: () => Promise<ClaudeProfile[]>, loadModels: () => Promise<ModelCatalogs>): AgentChoices {
  const [choices, setChoices] = useState<AgentChoices>(NO_CHOICES)
  useEffect(() => {
    let active = true
    void Promise.allSettled([loadClaudeProfiles(), loadModels()]).then(([profiles, catalogs]) => {
      if (!active) return
      setChoices({
        profiles: profiles.status === 'fulfilled' ? profiles.value : [],
        catalogs: catalogs.status === 'fulfilled' ? catalogs.value : null,
        ...(profiles.status === 'rejected' ? { error: "Couldn't load Claude profiles, so the schedule will use the default profile" } : {}),
      })
    })
    return () => { active = false }
  }, [loadClaudeProfiles, loadModels])
  return choices
}
/** The card's state chip. */
function cardState(schedule: Schedule, runs: ScheduleRun[]): { state: string; label: string } {
  const live = runs.find(isLiveRun)
  if (!schedule.enabled) return { state: 'paused', label: schedule.trigger.kind === 'once' && runs.length ? 'done' : 'paused' }
  if (live?.status === 'needs_you') return { state: 'needs', label: 'needs you' }
  if (live) return { state: 'running', label: 'running' }
  return { state: 'on', label: 'on' }
}

const when = (at: number) => new Date(at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
function dayLabel(at: number, now: number): string {
  const day = new Date(at).setHours(0, 0, 0, 0), today = new Date(now).setHours(0, 0, 0, 0)
  if (day === today) return 'Today'
  if (day === today - 86_400_000) return 'Yesterday'
  return new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
}
const runTime = (run: ScheduleRun) => run.startedAt ?? run.dueAt
const runStatus = (run: ScheduleRun) => run.verdict === 'flagged' ? { glyph: '⚑', label: 'Flagged' } : STATUS[run.status]
const runText = (run: ScheduleRun) => [run.summary, run.detail].filter(Boolean).join(' · ')
  || (run.status === 'running' ? 'Working…' : run.status === 'needs_you' ? 'Waiting for you in the chat' : run.status === 'starting' ? 'Starting…' : '')
/** The run to show first: one that wants you, then one you haven't read, then the newest. */
const firstRun = (runs: ScheduleRun[]) => runs.find((run) => run.status === 'needs_you') ?? runs.find(isUnreadRun) ?? runs[0]

/** Rail, runs and chat side by side when wide; the rail folds into a switcher, then list and chat stack. */
type Size = 'wide' | 'medium' | 'narrow'
const sizeFor = (width: number): Size => width >= 1040 ? 'wide' : width >= 700 ? 'medium' : 'narrow'
/** Undefined until measured; without ResizeObserver (tests) it is wide. */
function useSize(ref: RefObject<HTMLElement | null>): Size | undefined {
  const [size, setSize] = useState<Size | undefined>(() => typeof ResizeObserver === 'undefined' ? 'wide' : undefined)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const update = () => setSize(sizeFor(element.getBoundingClientRect().width))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return size
}

type Props = {
  api: SchedulesApi
  data: ScheduleData
  /** The pane currently showing a run's chat, if it is still open. */
  runPane: (run: ScheduleRun) => string | undefined
  /** The run's chat, for the right-hand pane; undefined when the pane isn't a Commando chat. */
  renderChat?: (paneId: string, targetId: string) => ReactNode
  onOpenChat: (paneId: string) => void
  loadClaudeProfiles: () => Promise<ClaudeProfile[]>
  /** Each provider's model list, for the picker and for naming a schedule's model. */
  loadModels: () => Promise<ModelCatalogs>
  selectedId: string | null
  onSelect: (id: string | null) => void
}

export function SchedulesSection({ api, data, runPane, renderChat, onOpenChat, loadClaudeProfiles, loadModels, selectedId, onSelect }: Props) {
  const choices = useAgentChoices(loadClaudeProfiles, loadModels)
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer) }, [])
  const root = useRef<HTMLElement>(null)
  const measured = useSize(root)
  const size = measured ?? 'wide'
  const selected = data.schedules.find((schedule) => schedule.id === selectedId) ?? data.schedules[0]
  const runsBySchedule = useMemo(() => {
    const map = new Map<string, ScheduleRun[]>()
    for (const run of data.runs) map.set(run.scheduleId, [...map.get(run.scheduleId) ?? [], run])
    return map
  }, [data.runs])
  // One request per finished run; the daemon's schedules_changed refreshes the list.
  const marked = useRef(new Set<string>())
  const markSeen = (run: ScheduleRun) => {
    const key = `${run.id}:${run.endedAt ?? ''}`
    if (marked.current.has(key)) return
    marked.current.add(key)
    // Not retried on failure, which would repeat on every render; it is tried again after a reload.
    api.markSeen(run.id).catch((cause: unknown) => { console.warn('[commando] Could not mark a schedule run read', cause) })
  }

  const act = async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true); setError('')
    try { const result = await action(); await data.refresh(); return result } catch (cause) { setError(cause instanceof Error ? cause.message : 'Something went wrong'); return undefined } finally { setBusy(false) }
  }
  const newButton = <button type="button" className="cloud-primary" onClick={() => setEditing('new')}>+ New schedule</button>

  return <section ref={root} className="cloud-tasks cloud-section schedules" data-size={size} aria-label="Schedules">
    {data.error && <p className="cloud-notice" role="alert">{data.error}</p>}
    {error && <p className="cloud-notice" role="alert">{error}</p>}
    {data.loaded && !data.schedules.length ? <div className="schedules-empty">
      <h2>No schedules yet</h2>
      <p>A schedule opens a new chat on a profile at set times, with your prompt. Create one here, or ask an agent: <code>/cron every weekday at 9, check my merged PRs are healthy in production</code>.</p>
      {newButton}
    </div> : <div className="schedules-layout">
      {size === 'wide' ? <nav className="schedules-rail" aria-label="Schedules list">
        <header><h1>Schedules</h1>{newButton}</header>
        <div className="schedules-rail-list">{data.schedules.map((schedule) => {
          const runs = runsBySchedule.get(schedule.id) ?? []
          const { state, label } = cardState(schedule, runs)
          const unread = runs.filter(isUnreadRun).length
          return <button type="button" key={schedule.id} className="schedule-card" aria-current={schedule.id === selected?.id} onClick={() => onSelect(schedule.id)}>
            <span className="schedule-card-title"><strong>{schedule.name}</strong>
              {unread ? <span className="schedule-unread-count" title={`${unread} unread`}>{unread} new</span> : null}
              <em data-state={state}>{label}</em></span>
            <small>{describeSchedule(schedule)} · {providerLabel(schedule.agent.provider)} · {scheduleModelText(schedule, choices)}</small>
            {schedule.nextRunAt ? <small>Next {relativeTime(schedule.nextRunAt, now)}</small> : null}
          </button>
        })}</div>
      </nav> : null}
      {selected ? <ScheduleView key={selected.id} schedule={selected} choices={choices} schedules={size === 'wide' ? undefined : data.schedules}
        runs={runsBySchedule.get(selected.id) ?? []} now={now} busy={busy} size={size} measured={measured !== undefined} newButton={size === 'wide' ? undefined : newButton}
        runPane={runPane} renderChat={renderChat} onOpenChat={onOpenChat} onSeen={markSeen} onSelect={onSelect}
        onRestore={async (run) => { await act(() => api.restoreRun(run.id)) }}
        onRun={() => act(() => api.run(selected.id))}
        onToggle={() => void act(() => api.update(selected.id, { enabled: !selected.enabled }))}
        onEdit={() => setEditing(selected)}
        onDelete={() => { if (window.confirm(`Delete “${selected.name}”? Its run chats stay open.`)) void act(async () => { await api.remove(selected.id); onSelect(null) }) }} /> : null}
    </div>}
    {editing ? <ScheduleDialog schedule={editing === 'new' ? undefined : editing} choices={choices}
      onCancel={() => setEditing(null)}
      onSave={async (input) => {
        const saved = editing === 'new' ? await api.create(input) : await api.update(editing.id, input)
        setEditing(null); onSelect(saved.id); await data.refresh()
      }} /> : null}
  </section>
}

function ScheduleView({ schedule, choices, schedules, runs, now, busy, size, measured, newButton, runPane, renderChat, onOpenChat, onSeen, onSelect, onRestore, onRun, onToggle, onEdit, onDelete }: {
  schedule: Schedule
  choices: AgentChoices
  /** Every schedule, for the header switcher when the rail is folded away. */
  schedules?: Schedule[]
  runs: ScheduleRun[]; now: number; busy: boolean; size: Size
  /** Whether size is the measured one; until then nothing is marked read, as the chat may not be showing. */
  measured: boolean; newButton?: ReactNode
  runPane: (run: ScheduleRun) => string | undefined; renderChat?: (paneId: string, targetId: string) => ReactNode
  onOpenChat: (paneId: string) => void; onSeen: (run: ScheduleRun) => void; onSelect: (id: string) => void
  onRestore: (run: ScheduleRun) => Promise<void>
  /** Starts a run now; resolves to it, which is then shown. */
  onRun: () => Promise<ScheduleRun | undefined>; onToggle: () => void; onEdit: () => void; onDelete: () => void
}) {
  const [runId, setRunId] = useState<string>()
  const [view, setView] = useState<'run' | 'details'>(runs.length ? 'run' : 'details')
  // Narrow: the list, or one run's chat with a way back.
  const [opened, setOpened] = useState(false)
  const run = runs.find((candidate) => candidate.id === runId) ?? firstRun(runs)
  // Pin the opening choice, so reading it doesn't move the selection on to the next unread run.
  useEffect(() => { if (!runId && run) setRunId(run.id) }, [runId, run])
  const live = runs.some(isLiveRun)
  const runNow = () => { void onRun().then((started) => { if (started) { setRunId(started.id); setView('run'); setOpened(true) } }) }
  const paneOpen = size !== 'narrow' || opened
  const showing = measured && view === 'run' && paneOpen ? run : undefined
  useEffect(() => { if (showing && isUnreadRun(showing)) onSeen(showing) }, [showing, onSeen])

  const days: { label: string; runs: ScheduleRun[] }[] = []
  for (const entry of runs) {
    const label = dayLabel(runTime(entry), now)
    if (days.at(-1)?.label === label) days.at(-1)!.runs.push(entry)
    else days.push({ label, runs: [entry] })
  }
  const meta = <span className="schedule-head-meta"><ScheduleWhen schedule={schedule} />
    {' · '}{schedule.nextRunAt ? `next ${relativeTime(schedule.nextRunAt, now)}` : schedule.enabled ? 'no next run' : 'paused'}</span>

  const list = <section className="schedule-runlist" aria-label="Runs">
    <div className="schedule-next"><span>◷ Next run</span><span>{schedule.nextRunAt ? `${when(schedule.nextRunAt)} · ${relativeTime(schedule.nextRunAt, now)}` : schedule.enabled ? '—' : 'Paused'}</span></div>
    {size === 'narrow' ? <button type="button" className="schedule-narrow-details" onClick={() => { setView('details'); setOpened(true) }}>Prompt and settings</button> : null}
    {runs.length ? days.map((day) => <div key={day.label} className="schedule-day">
      <h3>{day.label}</h3>
      {day.runs.map((entry) => {
        const status = runStatus(entry)
        const unread = isUnreadRun(entry)
        return <button type="button" key={entry.id} className="schedule-run" data-status={entry.status} data-verdict={entry.verdict} data-unread={unread || undefined}
          aria-current={paneOpen && view === 'run' && entry.id === run?.id}
          onClick={() => { setRunId(entry.id); setView('run'); setOpened(true) }}>
          <span className="schedule-run-glyph" aria-hidden="true">{status.glyph}</span>
          <span className="schedule-run-line"><strong>{status.label}{entry.missedCount ? ` ×${entry.missedCount}` : ''}</strong>
            {unread ? <span className="schedule-unread-dot" role="img" aria-label="Unread" title="Unread" /> : null}
            <span className="schedule-run-when">#{entry.number} · {clock(runTime(entry))}{entry.reason === 'manual' ? ' · manual' : entry.reason === 'catch_up' ? ' · catch-up' : ''}</span></span>
          {runText(entry) ? <span className="schedule-run-text">{runText(entry)}</span> : null}
        </button>
      })}
    </div>) : <p className="cloud-hint">No runs yet. Run now to try the prompt.</p>}
  </section>

  const paneId = run ? runPane(run) : undefined
  const pane = <section className="schedule-pane" aria-label={view === 'details' ? 'Schedule details' : run ? `Run ${run.number}` : 'Run'}>
    <header className="schedule-pane-head">
      {size === 'narrow' ? <button type="button" className="schedule-back" aria-label="Back to runs" onClick={() => setOpened(false)}>‹</button> : null}
      <div className="schedule-tabs" role="tablist">
        {run ? <button type="button" role="tab" aria-selected={view === 'run'} onClick={() => setView('run')}>Run #{run.number}</button> : null}
        <button type="button" role="tab" aria-selected={view === 'details'} onClick={() => setView('details')}>Details</button>
      </div>
      {view === 'run' && run ? <span className="schedule-pane-when">{when(runTime(run))}</span> : null}
      {view === 'run' && paneId ? <button type="button" className="schedule-open" onClick={() => onOpenChat(paneId)}>Open in tab</button> : null}
    </header>
    {view === 'details' || !run ? <ScheduleDetails schedule={schedule} choices={choices} now={now} />
      : <RunBody key={run.id} run={run} paneId={paneId} renderChat={renderChat} busy={busy || live}
        onOpenChat={onOpenChat} onRestore={onRestore} onRun={runNow} />}
  </section>

  return <article className="schedule-view" aria-label={schedule.name}>
    <header className="schedule-head">
      {schedules ? <select className="schedule-switcher" aria-label="Schedule" value={schedule.id} onChange={(event) => onSelect(event.target.value)}>
        {schedules.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select> : <h2>{schedule.name}</h2>}
      {meta}
      <div className="cloud-actions schedule-head-actions">
        <button type="button" className="cloud-primary" disabled={busy || live} title={live ? 'A run is still going' : undefined} onClick={runNow}>Run now</button>
        <button type="button" disabled={busy} onClick={onToggle}>{schedule.enabled ? 'Pause' : 'Resume'}</button>
        <button type="button" disabled={busy} onClick={onEdit}>Edit</button>
        <button type="button" disabled={busy} onClick={onDelete}>Delete</button>
        {newButton}
      </div>
    </header>
    <div className="schedule-split">
      {size !== 'narrow' || !opened ? list : null}
      {paneOpen ? pane : null}
    </div>
  </article>
}

/** The schedule in words, plus its cron expression when the words don't already show it. */
function ScheduleWhen({ schedule }: { schedule: Schedule }) {
  const described = describeSchedule(schedule)
  return <>{described}{schedule.trigger.kind === 'cron' && !described.startsWith(schedule.trigger.expression) ? <code className="schedule-cron">{schedule.trigger.expression}</code> : null}</>
}

function ScheduleDetails({ schedule, choices, now }: { schedule: Schedule; choices: AgentChoices; now: number }) {
  return <div className="schedule-details">
    <dl className="cloud-data">
      <dt>When</dt><dd><ScheduleWhen schedule={schedule} /></dd>
      <dt>Next run</dt><dd>{schedule.nextRunAt ? `${when(schedule.nextRunAt)} (${relativeTime(schedule.nextRunAt, now)})` : schedule.enabled ? '—' : 'Paused'}</dd>
      <dt>Agent</dt><dd>{providerLabel(schedule.agent.provider)}{schedule.agent.configDir ?? schedule.agent.codexHome ? ` · ${(schedule.agent.configDir ?? schedule.agent.codexHome)!.replace(/^\/Users\/[^/]+/u, '~')}` : ''} · {modeLabel(schedule.agent.permissionMode)}</dd>
      <dt>Model</dt><dd>{scheduleModelText(schedule, choices)}</dd>
      <dt>Runs in</dt><dd>{schedule.cwd ?? 'Its own output folder'}{schedule.worktree ? ' · fresh worktree each run' : ''}</dd>
      <dt>Created by</dt><dd>{schedule.createdBy.kind === 'agent' ? `Agent (${schedule.createdBy.label})` : 'You'} · {new Date(schedule.createdAt).toLocaleDateString()}</dd>
    </dl>
    <div className="cloud-detail-block"><h3>Prompt</h3><p className="cloud-prompt schedule-prompt">{schedule.prompt}</p></div>
  </div>
}

/** The selected run: its live chat, or why there is none and what can be done. */
function RunBody({ run, paneId, renderChat, busy, onOpenChat, onRestore, onRun }: {
  run: ScheduleRun; paneId?: string; renderChat?: (paneId: string, targetId: string) => ReactNode; busy: boolean
  onOpenChat: (paneId: string) => void; onRestore: (run: ScheduleRun) => Promise<void>; onRun: () => void
}) {
  const [restoring, setRestoring] = useState(false)
  const chat = paneId && run.chat ? renderChat?.(paneId, run.chat.targetId) : undefined
  if (chat) return <div className="schedule-chat">{chat}</div>
  const status = runStatus(run)
  const report = runText(run) ? <div className="schedule-report" data-verdict={run.verdict} data-status={run.status}>
    <strong>{status.glyph} {status.label}{run.endedAt ? ` · ${when(run.endedAt)}` : ''}</strong><span>{runText(run)}</span>
  </div> : null
  let note: ReactNode
  if (paneId) note = <><p>This run's chat is open in a terminal pane.</p><button type="button" className="cloud-primary" onClick={() => onOpenChat(paneId)}>Open chat</button></>
  else if (run.chat && run.archivedAt) note = <><p>Run chats are archived {SCHEDULE_RETENTION_DAYS} days after they finish. Restore it to read or reply.</p>
    <button type="button" className="cloud-primary" disabled={restoring} onClick={() => { setRestoring(true); void onRestore(run).finally(() => setRestoring(false)) }}>{restoring ? 'Restoring…' : 'Restore chat'}</button></>
  else if (run.chat) note = <p>{run.status === 'starting' ? 'The chat is starting…' : 'This run’s chat was closed.'}</p>
  else note = <><p>{run.status === 'skipped' ? 'Skipped runs don’t open a chat.' : 'This run didn’t open a chat.'}</p>
    <button type="button" disabled={busy} onClick={onRun}>Run now</button></>
  return <div className="schedule-run-empty">
    <h3>Run #{run.number}{run.status === 'skipped' ? ' was skipped' : run.archivedAt ? ' · chat archived' : ''}</h3>
    {report}
    {note}
  </div>
}

function ScheduleDialog({ schedule, choices, onCancel, onSave }: {
  schedule?: Schedule; choices: AgentChoices
  onCancel: () => void; onSave: (input: ScheduleInput) => Promise<void>
}) {
  const id = useId()
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const [name, setName] = useState(schedule?.name ?? '')
  const [prompt, setPrompt] = useState(schedule?.prompt ?? '')
  const [kind, setKind] = useState<'cron' | 'once'>(schedule?.trigger.kind ?? 'cron')
  const [cron, setCron] = useState(schedule?.trigger.kind === 'cron' ? schedule.trigger.expression : '0 9 * * 1-5')
  const [timezone, setTimezone] = useState(schedule?.trigger.kind === 'cron' ? schedule.trigger.timezone : zone)
  const [initialAt] = useState(() => {
    const value = schedule?.trigger.kind === 'once' ? new Date(schedule.trigger.at) : new Date(Date.now() + 3_600_000)
    return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
  })
  const [at, setAt] = useState(initialAt)
  const [provider, setProvider] = useState<ChatLaunchProvider>(schedule?.agent.provider ?? 'claude-chat')
  const [chosenConfigDir, setConfigDir] = useState(schedule?.agent.configDir ?? '')
  /** '' runs on the profile's (or provider's) default model. */
  const [model, setModel] = useState(schedule?.agent.model ?? '')
  const [mode, setMode] = useState<ChatPermissionMode>(schedule?.agent.permissionMode ?? defaultSchedulePermissionMode('claude-chat'))
  const [cwd, setCwd] = useState(schedule?.cwd ?? '')
  const [worktree, setWorktree] = useState(schedule?.worktree ?? false)
  const profiles = choices.profiles
  // Without a chosen profile the run uses the default one (which may load after the dialog opens),
  // so show it; a new schedule saves it, while an existing one keeps following the default.
  const configDir = chosenConfigDir || defaultClaudeProfile(profiles)?.configDir || ''
  const savedConfigDir = chosenConfigDir || (schedule ? '' : configDir)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const modes = schedulePermissionModes(provider)
  const pickable = modelProvider(provider) !== null
  const inherited = inheritedModel(choices, provider, configDir || undefined)
  const models = modelChoices(modelCatalogFor(choices.catalogs, provider, configDir || undefined)).filter((option) => option.value !== 'default')
  // A model typed by an agent may not be in the cached list; keep it choosable.
  if (model && !models.some((option) => option.value === model)) models.unshift({ value: model, displayName: model })

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true); setError('')
    try {
      await onSave({
        name, prompt, provider, permissionMode: mode, worktree, cwd: cwd.trim() || null,
        model: pickable && model ? model : null,
        ...(chatUsesClaudeProfile(provider) && savedConfigDir ? { configDir: savedConfigDir } : {}),
        // An unchanged one-off time is left out, so a one-off that already ran can still be edited.
        ...(kind === 'cron' ? { cron, timezone } : schedule?.trigger.kind === 'once' && at === initialAt ? {} : { at: new Date(at).toISOString() }),
      })
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to save') } finally { setSaving(false) }
  }

  return <div className="cloud-dialog-backdrop" role="presentation" data-native-terminal-occluder=""
    onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel() }}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onCancel() } }}>
    <form className="cloud-dialog cloud-form cloud-tasks schedule-dialog" data-native-terminal-occluder="" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} onSubmit={(event) => void submit(event)}>
      <h2 id={`${id}-title`}>{schedule ? 'Edit schedule' : 'New schedule'}</h2>
      <label>Name<input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} placeholder="Daily brief" autoFocus /></label>
      <fieldset className="schedule-when">
        <legend>When</legend>
        <div className="schedule-kind" role="radiogroup">
          <label><input type="radio" name={`${id}-kind`} checked={kind === 'cron'} onChange={() => setKind('cron')} /> Repeat</label>
          <label><input type="radio" name={`${id}-kind`} checked={kind === 'once'} onChange={() => setKind('once')} /> Once</label>
        </div>
        {kind === 'cron' ? <>
          <div className="schedule-presets">{PRESETS.map((preset) => <button type="button" key={preset.cron} aria-pressed={cron === preset.cron} onClick={() => setCron(preset.cron)}>{preset.label}</button>)}</div>
          <label>Cron (minute hour day month weekday)<input required value={cron} onChange={(event) => setCron(event.target.value)} spellCheck={false} /></label>
          <label>Timezone<input required value={timezone} onChange={(event) => setTimezone(event.target.value)} spellCheck={false} /></label>
        </> : <label>Run at<input type="datetime-local" required value={at} onChange={(event) => setAt(event.target.value)} /></label>}
      </fieldset>
      <label>Prompt<textarea required rows={8} value={prompt} onChange={(event) => setPrompt(event.target.value)}
        placeholder="Look at the PRs I merged since the last run and check the features they shipped are healthy in production…" /></label>
      <div className="schedule-row">
        <label>Agent<select value={provider} onChange={(event) => {
          const next = event.target.value as ChatLaunchProvider
          setProvider(next); setMode(defaultSchedulePermissionMode(next)); setModel('')
        }}>{PROVIDERS.map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}</select></label>
        {chatUsesClaudeProfile(provider) && profiles.length ? <label>Profile<select value={configDir} onChange={(event) => setConfigDir(event.target.value)}>
          {profiles.map((profile) => <option key={profile.configDir} value={profile.configDir}>{claudeProfileLabel(profile)}</option>)}
        </select></label> : null}
        {pickable ? <label>Model<select value={model} onChange={(event) => setModel(event.target.value)}>
          <option value="">{provider === 'claude-chat' ? `Profile default${inherited ? ` (${inherited})` : ''}` : 'Default'}</option>
          {models.map((option) => <option key={option.value} value={option.value} title={option.description}>{option.displayName}</option>)}
        </select></label> : null}
        <label>Permissions<select value={mode} onChange={(event) => setMode(event.target.value as ChatPermissionMode)}>
          {modes.map((value) => <option key={value} value={value}>{modeLabel(value)}</option>)}
        </select></label>
      </div>
      <label>Folder (optional)<input value={cwd} onChange={(event) => setCwd(event.target.value)} placeholder="Leave empty to run in the run's own output folder" spellCheck={false} /></label>
      <label className="schedule-check"><input type="checkbox" checked={worktree} disabled={!cwd.trim()} onChange={(event) => setWorktree(event.target.checked)} /> Start each run on a fresh worktree (for runs that change code)</label>
      {(error || choices.error) && <p className="cloud-notice" role="alert">{error || choices.error}</p>}
      <div className="cloud-actions">
        <button type="submit" className="cloud-primary" disabled={saving}>{schedule ? 'Save' : 'Create schedule'}</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  </div>
}

/** Announces a schedule an agent just created; it is already live, so Pause is one tap away. */
export function ScheduleCreatedToast({ created, schedule, onOpen, onPause, onDismiss }: {
  created: Pick<Schedule, 'id' | 'name' | 'createdBy'>
  schedule?: Schedule
  onOpen: () => void
  onPause: () => Promise<void>
  onDismiss: () => void
}) {
  const [error, setError] = useState('')
  const creator = created.createdBy.kind === 'agent' ? created.createdBy.label : 'An agent'
  return <div className="schedule-created-toast" role="status">
    <span><strong>{creator}</strong> created the schedule <strong>“{created.name}”</strong>{schedule ? ` · ${describeSchedule(schedule)}` : ''}. It is live.
      {error ? <em role="alert"> {error}</em> : null}</span>
    <button type="button" onClick={onOpen}>Open</button>
    {schedule?.enabled ? <button type="button" onClick={() => { onPause().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'Could not pause')) }}>Pause</button> : null}
    <button type="button" aria-label="Dismiss" onClick={onDismiss}>✕</button>
  </div>
}
