import { useCallback, useEffect, useRef, useState } from 'react'
import { SCHEDULE_ROUTES, type Schedule, type ScheduleInput, type ScheduleRun, type SchedulesResponse } from '../shared/schedules'

export type SchedulesApi = {
  list: () => Promise<SchedulesResponse>
  create: (input: ScheduleInput) => Promise<Schedule>
  update: (id: string, input: ScheduleInput) => Promise<Schedule>
  remove: (id: string) => Promise<void>
  run: (id: string) => Promise<ScheduleRun>
  markSeen: (runId: string) => Promise<ScheduleRun>
  restoreRun: (runId: string) => Promise<ScheduleRun>
}

export function createSchedulesApi(token: string, fetcher: typeof fetch = fetch): SchedulesApi {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetcher(`${SCHEDULE_ROUTES.root}${path}`, {
      ...init,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    })
    const body = await response.json().catch(() => null) as ({ error?: unknown } & T) | null
    if (!response.ok || !body) throw new Error(typeof body?.error === 'string' ? body.error : `Schedules request failed (${response.status})`)
    return body
  }
  const send = (method: string, value?: unknown): RequestInit => ({ method, ...(value === undefined ? {} : { body: JSON.stringify(value) }) })
  const path = (id: string) => `/${encodeURIComponent(id)}`
  return {
    list: async () => {
      const body = await request<Partial<SchedulesResponse>>('')
      // An older daemon (or anything else answering) must not break the UI.
      if (!Array.isArray(body.schedules) || !Array.isArray(body.runs)) throw new Error('Schedules are not available from this daemon')
      return { schedules: body.schedules, runs: body.runs }
    },
    create: async (input) => (await request<{ schedule: Schedule }>('', send('POST', input))).schedule,
    update: async (id, input) => (await request<{ schedule: Schedule }>(path(id), send('PATCH', input))).schedule,
    remove: async (id) => { await request(path(id), send('DELETE')) },
    run: async (id) => (await request<{ run: ScheduleRun }>(`${path(id)}/run`, send('POST'))).run,
    markSeen: async (runId) => (await request<{ run: ScheduleRun }>(`/runs${path(runId)}/seen`, send('POST'))).run,
    restoreRun: async (runId) => (await request<{ run: ScheduleRun }>(`/runs${path(runId)}/restore`, send('POST'))).run,
  }
}

const EMPTY: SchedulesResponse = { schedules: [], runs: [] }

export type ScheduleData = SchedulesResponse & { error: string; loaded: boolean; refresh: () => Promise<void> }

/** Schedules and runs, refetched whenever `version` changes (the daemon's `schedules_changed`). */
export function useSchedules(api: SchedulesApi, version: number, enabled: boolean): ScheduleData {
  const [data, setData] = useState<SchedulesResponse>(EMPTY)
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const latest = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++latest.current
    try {
      const next = await api.list()
      if (request !== latest.current) return
      setData(next); setError(''); setLoaded(true)
    } catch (cause) {
      if (request === latest.current) setError(cause instanceof Error ? cause.message : 'Unable to load schedules')
    }
  }, [api])
  useEffect(() => { if (enabled) void refresh() }, [refresh, version, enabled])
  return { ...data, error, loaded, refresh }
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const pad = (value: string) => value.padStart(2, '0')

const NICKNAMES: Record<string, string> = { '@hourly': 'Hourly', '@daily': 'Daily at 00:00', '@weekly': 'Sundays at 00:00', '@monthly': 'Monthly on the 1st', '@yearly': 'Yearly on 1 January', '@annually': 'Yearly on 1 January' }

/** Common cron shapes in words; anything else is shown as written. */
export function describeCron(expression: string): string {
  if (NICKNAMES[expression]) return NICKNAMES[expression]
  const [minute, hour, dom, month, dow] = expression.split(' ')
  if (!/^\d+$/.test(minute ?? '')) {
    return minute?.startsWith('*/') && hour === '*' && dom === '*' && month === '*' && dow === '*' ? `Every ${minute.slice(2)} minutes` : expression
  }
  if (hour === '*' && dom === '*' && month === '*' && dow === '*') return minute === '0' ? 'Hourly' : `Hourly at :${pad(minute)}`
  if (!/^\d+$/.test(hour ?? '') || month !== '*') return expression
  const time = `${pad(hour)}:${pad(minute)}`
  if (dom === '*' && dow === '*') return `Daily at ${time}`
  if (dom === '*' && (dow === '1-5' || dow === 'MON-FRI')) return `Weekdays at ${time}`
  if (dom === '*' && /^[0-6]$/.test(dow ?? '')) return `${DAYS[Number(dow)]}s at ${time}`
  if (/^\d+$/.test(dom ?? '') && dow === '*') return `Monthly on day ${dom} at ${time}`
  return expression
}

export function describeSchedule(schedule: Pick<Schedule, 'trigger'>): string {
  const { trigger } = schedule
  if (trigger.kind === 'once') return `Once, ${new Date(trigger.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone
  return `${describeCron(trigger.expression)}${trigger.timezone !== local ? ` (${trigger.timezone})` : ''}`
}

export function relativeTime(at: number, now = Date.now()): string {
  const delta = at - now
  const abs = Math.abs(delta)
  const [count, suffix] = abs < 3_600_000 ? [Math.max(1, Math.round(abs / 60_000)), ' min']
    : abs < 172_800_000 ? [Math.round(abs / 3_600_000), 'h'] : [Math.round(abs / 86_400_000), 'd']
  return delta >= 0 ? `in ${count}${suffix}` : `${count}${suffix} ago`
}
