import { useCallback, useEffect, useRef, useState } from 'react'
import { ShieldCheck, Unplug } from 'lucide-react'
import type { ControlPermissionKind, ControlStatus } from '../shared/control'
import type { RemoteControlApi } from './remoteControlApi'

const PERMISSIONS: { kind: ControlPermissionKind; label: string; purpose: string }[] = [
  { kind: 'screenRecording', label: 'Screen Recording', purpose: 'to show the Mac on the phone' },
  { kind: 'accessibility', label: 'Accessibility', purpose: 'to type, click and move windows from the phone' },
]

function helperText({ installed, running, version }: ControlStatus['helper']): string {
  if (running) return `Running${version ? ` · version ${version}` : ''}`
  if (installed) return 'Installed. It starts when a phone connects.'
  return 'Not installed. Update Commando on this Mac to install it.'
}

function permissionText(granted: boolean | undefined, purpose: string): string {
  if (granted) return 'Allowed'
  return `${granted === false ? 'Not allowed yet' : 'Not checked yet'}. Needed ${purpose}.`
}

/** Settings > Remote control: using this Mac from a phone. */
export function RemoteControlSection({ api }: { api: RemoteControlApi }) {
  const [status, setStatus] = useState<ControlStatus>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** Bumped by every action, so a poll that started before it can't put the old state back. */
  const actions = useRef(0)

  const load = useCallback(async () => {
    const started = actions.current
    try {
      const next = await api.status()
      if (started !== actions.current) return
      setStatus(next)
      setError('')
    } catch (cause) { if (started === actions.current) setError(cause instanceof Error ? cause.message : 'Unable to load remote control') }
  }, [api])
  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, 5_000)
    return () => clearInterval(timer)
  }, [load])

  const act = async (action: () => Promise<ControlStatus>) => {
    actions.current += 1
    setBusy(true)
    try { setStatus(await action()); setError('') } catch (cause) { setError(cause instanceof Error ? cause.message : 'Something went wrong') }
    finally { actions.current += 1; setBusy(false) }
  }

  return <section className="settings-section" aria-labelledby="settings-remote-control">
    <h3 id="settings-remote-control">Remote control</h3>
    <p className="settings-hint">Use this Mac from your iPhone or iPad. To connect, open Commando on the phone and tap <strong>Control this Mac</strong>.</p>
    {error ? <p className="settings-error" role="alert">{error}</p> : null}
    {!status ? (error ? null : <p className="settings-hint" role="status">Loading…</p>) : !status.supported
      ? <p className="settings-hint" role="status">Commando has to run on a Mac for this.</p>
      : <>
        <label className="settings-recent"><input type="checkbox" checked={status.enabled} disabled={busy}
          onChange={(event) => { const { checked } = event.target; void act(() => api.setEnabled(checked)) }} /> Allow remote control of this Mac</label>
        {status.enabled ? <ul className="settings-profiles">
          <li className="settings-profile" data-state={status.session ? 'logged-in' : 'unknown'}>
            <div className="settings-profile-main">
              <strong>Connected device</strong>
              <span className="settings-profile-status" role="status">{status.session
                ? `${status.session.deviceName}, since ${new Date(status.session.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                : 'No phone connected'}</span>
            </div>
            {status.session ? <div className="settings-profile-controls">
              <button type="button" className="settings-button" disabled={busy} onClick={() => void act(api.disconnect)}><Unplug aria-hidden="true" />Disconnect</button>
            </div> : null}
          </li>
          <li className="settings-profile" data-state={status.helper.running ? 'logged-in' : status.helper.installed ? 'unknown' : 'logged-out'}>
            <div className="settings-profile-main">
              <strong>Helper app</strong>
              <span className="settings-profile-status" role="status">{helperText(status.helper)}</span>
            </div>
          </li>
          {PERMISSIONS.map(({ kind, label, purpose }) => {
            const granted = status.permissions?.[kind]
            return <li key={kind} className="settings-profile" data-state={granted ? 'logged-in' : granted === false ? 'logged-out' : 'unknown'}>
              <div className="settings-profile-main">
                <strong>{label}</strong>
                <span className="settings-profile-status" role="status">{permissionText(granted, purpose)}</span>
              </div>
              {granted ? null : <div className="settings-profile-controls">
                <button type="button" className="settings-button" aria-label={`Allow ${label}`} title="macOS asks on this Mac's screen"
                  disabled={busy || !(status.helper.installed || status.helper.running)} onClick={() => void act(() => api.requestPermission(kind))}>
                  <ShieldCheck aria-hidden="true" />Allow…
                </button>
              </div>}
            </li>
          })}
        </ul> : null}
      </>}
  </section>
}
