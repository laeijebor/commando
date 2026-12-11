import type { AskBrief } from '../../../../shared/ask-briefs'
import type { SessionAsk } from '@commando/protocol'

import { daemonFetch, DaemonHttpError } from '../hosts/api'
import type { Host } from '../hosts/types'

/** Block-derived questions aren't stored asks, so the daemon can't generate briefs for them. */
export function canWriteAskBrief(ask: Pick<SessionAsk, 'block' | 'key'>): boolean {
  return !ask.block && !ask.key.startsWith('ui:')
}

/** Only reading content counts; hashes, timestamps and model names don't. */
export function briefReadMinutes(brief: AskBrief): number {
  const text = [
    brief.lede, brief.why, brief.change, brief.recommendation,
    ...brief.options.flatMap(({ option, effect, undo }) => [option, effect, undo]),
    ...brief.checks, ...brief.gaps, ...brief.sources.map(({ label }) => label),
  ].filter(Boolean).join(' ').trim()
  return Math.max(1, Math.ceil(text.split(/\s+/).length / 200))
}

/** "gpt-6.2-sol" → "Sol 6.2", "claude-haiku-4-5" → "Haiku 4 5", matching the web tray. */
export function briefModelName(model: string): string {
  const codex = /^gpt-(\d+(?:\.\d+)?)-(sol|astra|terra|luna)$/u.exec(model)
  if (codex) return `${codex[2]![0]!.toUpperCase()}${codex[2]!.slice(1)} ${codex[1]}`
  return model.replace(/^claude-/u, '').split('-').map((part) => /^\d+$/u.test(part) ? part : part[0]?.toUpperCase() + part.slice(1)).join(' ')
}

/** POST ASK_BRIEF_ROUTES.write. The session_brief stream supplies progress and the result. */
export async function writeAskBrief(host: Host, paneId: string, key: string): Promise<void> {
  const response = await daemonFetch(host, '/api/ask-briefs/write', { method: 'POST', body: { paneId, key } })
  if (response.ok) return
  const body: unknown = await response.json().catch(() => null)
  const error = body && typeof body === 'object' && 'error' in body ? body.error : undefined
  throw new DaemonHttpError(response.status, typeof error === 'string' ? error : `Could not write brief (${response.status})`)
}
