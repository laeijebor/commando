import type { AskBrief } from '../../../../shared/ask-briefs'

import { daemonFetch, DaemonHttpError } from '../hosts/api'
import type { Host } from '../hosts/types'

/** Only reading content counts; hashes, timestamps and model names don't. */
export function briefReadMinutes(brief: AskBrief): number {
  const text = [
    brief.lede, brief.why, brief.change, brief.recommendation,
    ...brief.options.flatMap(({ option, effect, undo }) => [option, effect, undo]),
    ...brief.checks, ...brief.gaps, ...brief.sources.map(({ label }) => label),
  ].filter(Boolean).join(' ').trim()
  return Math.max(1, Math.ceil(text.split(/\s+/).length / 200))
}

/** POST ASK_BRIEF_ROUTES.write. The session_brief stream supplies progress and the result. */
export async function writeAskBrief(host: Host, paneId: string, key: string): Promise<void> {
  const response = await daemonFetch(host, '/api/ask-briefs/write', { method: 'POST', body: { paneId, key } })
  if (response.ok) return
  const body: unknown = await response.json().catch(() => null)
  const error = body && typeof body === 'object' && 'error' in body ? body.error : undefined
  throw new DaemonHttpError(response.status, typeof error === 'string' ? error : `Could not write brief (${response.status})`)
}
