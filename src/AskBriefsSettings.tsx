import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { AskBriefResponse, AskBriefSettings } from '../shared/ask-briefs'
import type { ClaudeProfile, ModelCatalogs } from '../shared/tmux-create'
import type { AskBriefsApi } from './askBriefsApi'
import { namingModelOptions } from './SessionNamingSettings'
import { relativeAge } from './newSessionAgents'

const modes: { value: AskBriefSettings['mode']; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'click', label: 'Only when I click ✦ Brief me' },
  { value: 'needs-context', label: 'Automatically when an ask needs context' },
  { value: 'all', label: 'Automatically for every ask' },
]
const sources: { key: keyof AskBriefSettings['sources']; label: string }[] = [
  { key: 'transcript', label: 'The conversation around the ask' },
  { key: 'prs', label: 'Linked PRs: description, diff summary, checks' },
  { key: 'files', label: 'Files the ask or conversation names' },
]

function statusText(info: AskBriefResponse): string {
  const { status } = info
  if (status.state === 'unavailable') return `Unavailable: ${status.reason}`
  if (status.state === 'resting') return `Resting until ${new Date(status.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}: ${status.reason}`
  return `Available${info.lastBriefAt ? ` · last brief ${relativeAge(info.lastBriefAt, Date.now())}` : ''} · ${info.briefsToday} today`
}

export function AskBriefsSection({ api, loadModels, profiles }: {
  api: AskBriefsApi
  loadModels: () => Promise<ModelCatalogs>
  profiles: readonly ClaudeProfile[]
}) {
  const [info, setInfo] = useState<AskBriefResponse>()
  const [catalogs, setCatalogs] = useState<ModelCatalogs>({})
  const [limit, setLimit] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let cancelled = false
    void api.describe().then((value) => {
      if (cancelled) return
      setInfo(value)
      setLimit(String(value.settings.maxAutoPerDay))
    }, (cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : 'Unable to load ask briefs') })
    void loadModels().then((value) => { if (!cancelled) setCatalogs(value) }, () => undefined)
    return () => { cancelled = true }
  }, [api, loadModels])
  const run = async (action: () => Promise<AskBriefResponse>) => {
    setBusy(true)
    setError('')
    try {
      const value = await action()
      setInfo(value)
      setLimit(String(value.settings.maxAutoPerDay))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to save ask briefs')
    } finally { setBusy(false) }
  }
  if (!info) return error ? <section className="settings-section"><p className="settings-error" role="alert">{error}</p></section> : null
  const { settings, status } = info
  const options = namingModelOptions(catalogs, profiles, settings.model)
  const selected = options.find((option) => option.model.provider === settings.model.provider && option.model.model === settings.model.model && option.model.configDir === settings.model.configDir)!
  const commitLimit = () => {
    if (busy) return
    const value = Number(limit)
    if (limit.trim() && Number.isInteger(value) && value >= 0 && value <= 10000) {
      if (value !== settings.maxAutoPerDay) void run(() => api.update({ maxAutoPerDay: value }))
    } else setLimit(String(settings.maxAutoPerDay))
  }
  return <section className="settings-section chat-ask-brief-settings" aria-labelledby="settings-ask-briefs">
    <h3 id="settings-ask-briefs">Ask briefs</h3>
    <p className="settings-hint">A one-page explanation of a question an agent is waiting on: why you're asked, what each answer does, and its sources.</p>
    {error ? <p className="settings-error" role="alert">{error}</p> : null}
    <fieldset disabled={busy}><legend>When to write a brief</legend>
      {modes.map(({ value, label }) => <div key={value}>
        <label className="settings-recent"><input type="radio" name="ask-brief-mode" value={value} checked={settings.mode === value} onChange={() => void run(() => api.update({ mode: value }))} />{label}
          {value === 'needs-context' && settings.mode === value ? <span className="chat-ask-brief-chip is-ready">Recommended</span> : null}
        </label>
        {value === 'needs-context' && settings.mode === value ? <p className="settings-hint chat-ask-brief-explainer">Commando writes a brief when the ask refers to things outside its text, such as PRs, “the ADR” or “as discussed”, or has no context line.</p> : null}
      </div>)}
    </fieldset>
    <fieldset disabled={busy}><legend>Model</legend>
      <select className="settings-naming-model" aria-label="Brief model" value={selected.key} onChange={(event) => {
        const option = options.find((candidate) => candidate.key === event.target.value)
        if (option) void run(() => api.update({ model: option.model }))
      }}>{options.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}</select>
      <p className="settings-profile-status" role="status">{statusText(info)}</p>
      {status.state === 'resting' || (status.state === 'unavailable' && status.canRetry) ? <button type="button" className="settings-button" onClick={() => void run(() => api.retry())}><RefreshCw aria-hidden="true" />Try again</button> : null}
    </fieldset>
    <fieldset disabled={busy}><legend>What the brief may read</legend>
      {sources.map(({ key, label }) => <label key={key} className="settings-recent"><input type="checkbox" checked={settings.sources[key]} onChange={(event) => void run(() => api.update({ sources: { ...settings.sources, [key]: event.target.checked } }))} />{label}</label>)}
    </fieldset>
    <fieldset disabled={busy}><legend>Limits</legend>
      <label className="settings-naming-wait">Automatic briefs per day
        <input type="number" aria-label="Automatic briefs per day" min={0} max={10000} step={1} value={limit} onChange={(event) => setLimit(event.target.value)} onBlur={commitLimit} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} />
      </label>
    </fieldset>
  </section>
}
