import { useEffect, useId, useMemo, useState, type FormEvent } from 'react'
import {
  defaultSchedulePermissionMode, isLiveRun, schedulePermissionModes,
  type Schedule, type ScheduleInput, type ScheduleRun,
} from '../shared/schedules'
import { PERMISSION_MODES } from '../shared/chat-composer'
import { claudeProfileLabel, defaultClaudeProfile, type ChatLaunchProvider, type ChatPermissionMode, type ClaudeProfile } from '../shared/tmux-create'
import { describeSchedule, relativeTime, type ScheduleData, type SchedulesApi } from './schedulesApi'
import './cloud-tasks.css'
import './schedules.css'

const PROVIDERS: { value: ChatLaunchProvider; label: string }[] = [
  { value: 'claude-chat', label: 'Claude' }, { value: 'codex-chat', label: 'Codex' }, { value: 'cursor-chat', label: 'Cursor' },
  { value: 'muse-chat', label: 'Muse' }, { value: 'deepseek-chat', label: 'DeepSeek' },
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
/** The card's state chip. */
function cardState(schedule: Schedule, runs: ScheduleRun[]): { state: string; label: string } {
  const live = runs.find(isLiveRun)
  if (!schedule.enabled) return { state: 'paused', label: schedule.trigger.kind === 'once' && runs.length ? 'done' : 'paused' }
  if (live?.status === 'needs_you') return { state: 'needs', label: 'needs you' }
  if (live) return { state: 'running', label: 'running' }
  return { state: 'on', label: 'on' }
}

const when = (at: number) => new Date(at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

type Props = {
  api: SchedulesApi
  data: ScheduleData
  /** The pane currently showing a run's chat, if it is still open. */
  runPane: (run: ScheduleRun) => string | undefined
  onOpenChat: (paneId: string) => void
  loadClaudeProfiles: () => Promise<ClaudeProfile[]>
  selectedId: string | null
  onSelect: (id: string | null) => void
}

export function SchedulesSection({ api, data, runPane, onOpenChat, loadClaudeProfiles, selectedId, onSelect }: Props) {
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer) }, [])
  const selected = data.schedules.find((schedule) => schedule.id === selectedId) ?? data.schedules[0]
  const runsBySchedule = useMemo(() => {
    const map = new Map<string, ScheduleRun[]>()
    for (const run of data.runs) map.set(run.scheduleId, [...map.get(run.scheduleId) ?? [], run])
    return map
  }, [data.runs])

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await action(); await data.refresh() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Something went wrong') } finally { setBusy(false) }
  }

  return <section className="cloud-tasks cloud-section schedules" aria-label="Schedules">
    <header className="cloud-toolbar"><h1>Schedules</h1>
      <button type="button" className="cloud-primary" onClick={() => setEditing('new')}>+ New schedule</button>
      <button type="button" onClick={() => void data.refresh()}>Refresh</button>
    </header>
    {data.error && <p className="cloud-notice" role="alert">{data.error}</p>}
    {error && <p className="cloud-notice" role="alert">{error}</p>}
    {data.loaded && !data.schedules.length ? <div className="schedules-empty">
      <h2>No schedules yet</h2>
      <p>A schedule opens a new chat on a profile at set times, with your prompt. Create one here, or ask an agent: <code>/cron every weekday at 9, check my merged PRs are healthy in production</code>.</p>
    </div> : <div className="cloud-content">
      <nav className="cloud-list" aria-label="Schedules list">
        {data.schedules.map((schedule) => {
          const { state, label } = cardState(schedule, runsBySchedule.get(schedule.id) ?? [])
          return <button type="button" key={schedule.id} className="schedule-card" aria-current={schedule.id === selected?.id} onClick={() => onSelect(schedule.id)}>
            <span className="schedule-card-title"><strong>{schedule.name}</strong>
              <em data-state={state}>{label}</em></span>
            <small>{describeSchedule(schedule)} · {providerLabel(schedule.agent.provider)}</small>
            {schedule.nextRunAt ? <small>Next {relativeTime(schedule.nextRunAt, now)}</small> : null}
          </button>
        })}
      </nav>
      {selected ? <ScheduleDetail key={selected.id} schedule={selected} runs={runsBySchedule.get(selected.id) ?? []} now={now} busy={busy}
        runPane={runPane} onOpenChat={onOpenChat}
        onRun={() => void act(() => api.run(selected.id))}
        onToggle={() => void act(() => api.update(selected.id, { enabled: !selected.enabled }))}
        onEdit={() => setEditing(selected)}
        onDelete={() => { if (window.confirm(`Delete “${selected.name}”? Its run chats stay open.`)) void act(async () => { await api.remove(selected.id); onSelect(null) }) }} /> : <div className="cloud-detail" />}
    </div>}
    {editing ? <ScheduleDialog schedule={editing === 'new' ? undefined : editing} loadClaudeProfiles={loadClaudeProfiles}
      onCancel={() => setEditing(null)}
      onSave={async (input) => {
        const saved = editing === 'new' ? await api.create(input) : await api.update(editing.id, input)
        setEditing(null); onSelect(saved.id); await data.refresh()
      }} /> : null}
  </section>
}

function ScheduleDetail({ schedule, runs, now, busy, runPane, onOpenChat, onRun, onToggle, onEdit, onDelete }: {
  schedule: Schedule; runs: ScheduleRun[]; now: number; busy: boolean
  runPane: (run: ScheduleRun) => string | undefined; onOpenChat: (paneId: string) => void
  onRun: () => void; onToggle: () => void; onEdit: () => void; onDelete: () => void
}) {
  const live = runs.some(isLiveRun)
  return <article className="cloud-detail schedule-detail" aria-label={schedule.name}>
    <h2>{schedule.name}</h2>
    <div className="cloud-actions">
      <button type="button" className="cloud-primary" disabled={busy || live} title={live ? 'A run is still going' : undefined} onClick={onRun}>Run now</button>
      <button type="button" disabled={busy} onClick={onToggle}>{schedule.enabled ? 'Pause' : 'Resume'}</button>
      <button type="button" disabled={busy} onClick={onEdit}>Edit</button>
      <button type="button" disabled={busy} onClick={onDelete}>Delete</button>
    </div>
    <dl className="cloud-data">
      <dt>When</dt><dd>{describeSchedule(schedule)}{schedule.trigger.kind === 'cron' ? <code className="schedule-cron">{schedule.trigger.expression}</code> : null}</dd>
      <dt>Next run</dt><dd>{schedule.nextRunAt ? `${when(schedule.nextRunAt)} (${relativeTime(schedule.nextRunAt, now)})` : schedule.enabled ? '—' : 'Paused'}</dd>
      <dt>Agent</dt><dd>{providerLabel(schedule.agent.provider)}{schedule.agent.configDir ? ` · ${schedule.agent.configDir.replace(/^\/Users\/[^/]+/u, '~')}` : ''}{schedule.agent.model ? ` · ${schedule.agent.model}` : ''} · {modeLabel(schedule.agent.permissionMode)}</dd>
      <dt>Runs in</dt><dd>{schedule.cwd ?? 'Its own output folder'}{schedule.worktree ? ' · fresh worktree each run' : ''}</dd>
      <dt>Created by</dt><dd>{schedule.createdBy.kind === 'agent' ? `Agent (${schedule.createdBy.label})` : 'You'} · {new Date(schedule.createdAt).toLocaleDateString()}</dd>
    </dl>
    <div className="cloud-detail-block"><h3>Prompt</h3><p className="cloud-prompt schedule-prompt">{schedule.prompt}</p></div>
    <div className="cloud-detail-block"><h3>Runs</h3>
      {runs.length ? <ol className="schedule-runs">
        {runs.map((run) => {
          const paneId = runPane(run)
          const status = STATUS[run.status]
          const text = [run.summary, run.detail].filter(Boolean).join(' · ') || (run.status === 'running' ? 'Working…' : run.status === 'needs_you' ? 'Waiting for you in the chat' : '')
          return <li key={run.id} data-status={run.status} data-verdict={run.verdict}>
            <span className="schedule-run-glyph" aria-hidden="true">{run.verdict === 'flagged' ? '⚑' : status.glyph}</span>
            <span className="schedule-run-when">#{run.number} · {when(run.startedAt ?? run.dueAt)}{run.reason === 'manual' ? ' · manual' : run.reason === 'catch_up' ? ' · catch-up' : ''}</span>
            <span className="schedule-run-text"><span className="schedule-run-status">{run.verdict === 'flagged' ? 'Flagged' : status.label}{run.missedCount ? ` ×${run.missedCount}` : ''}</span>{text ? ` · ${text}` : ''}</span>
            {paneId ? <button type="button" onClick={() => onOpenChat(paneId)}>Open chat</button>
              : run.chat ? <span className="schedule-run-gone">{run.archivedAt ? 'Archived' : 'Closed'}</span> : null}
          </li>
        })}
      </ol> : <p className="cloud-hint">No runs yet.</p>}
    </div>
  </article>
}

function ScheduleDialog({ schedule, loadClaudeProfiles, onCancel, onSave }: {
  schedule?: Schedule; loadClaudeProfiles: () => Promise<ClaudeProfile[]>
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
  const [configDir, setConfigDir] = useState(schedule?.agent.configDir ?? '')
  const [mode, setMode] = useState<ChatPermissionMode>(schedule?.agent.permissionMode ?? defaultSchedulePermissionMode('claude-chat'))
  const [cwd, setCwd] = useState(schedule?.cwd ?? '')
  const [worktree, setWorktree] = useState(schedule?.worktree ?? false)
  const [profiles, setProfiles] = useState<ClaudeProfile[]>([])
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    void loadClaudeProfiles().then((found) => {
      if (!active) return
      setProfiles(found)
      if (!schedule) setConfigDir((current) => current || defaultClaudeProfile(found)?.configDir || '')
    }).catch(() => { if (active) setError("Couldn't load Claude profiles, so the schedule will use the default profile") })
    return () => { active = false }
  }, [loadClaudeProfiles, schedule])
  const modes = schedulePermissionModes(provider)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true); setError('')
    try {
      await onSave({
        name, prompt, provider, permissionMode: mode, worktree, cwd: cwd.trim() || null,
        ...(provider === 'claude-chat' && configDir ? { configDir } : {}),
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
          setProvider(next); setMode(defaultSchedulePermissionMode(next))
        }}>{PROVIDERS.map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}</select></label>
        {provider === 'claude-chat' && profiles.length ? <label>Profile<select value={configDir} onChange={(event) => setConfigDir(event.target.value)}>
          {profiles.map((profile) => <option key={profile.configDir} value={profile.configDir}>{claudeProfileLabel(profile)}</option>)}
        </select></label> : null}
        <label>Permissions<select value={mode} onChange={(event) => setMode(event.target.value as ChatPermissionMode)}>
          {modes.map((value) => <option key={value} value={value}>{modeLabel(value)}</option>)}
        </select></label>
      </div>
      <label>Folder (optional)<input value={cwd} onChange={(event) => setCwd(event.target.value)} placeholder="Leave empty to run in the run's own output folder" spellCheck={false} /></label>
      <label className="schedule-check"><input type="checkbox" checked={worktree} disabled={!cwd.trim()} onChange={(event) => setWorktree(event.target.checked)} /> Start each run on a fresh worktree (for runs that change code)</label>
      {error && <p className="cloud-notice" role="alert">{error}</p>}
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
