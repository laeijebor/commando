import { Cron } from 'croner'
import { ScheduleInputError, validTimezone, type ScheduleTrigger } from '../shared/schedules.js'

/** Standard five-field cron (minute hour day-of-month month day-of-week), plus croner's nicknames. */
const FIELDS = /^\S+(?:\s+\S+){4}$/
const NICKNAMES = new Set(['@yearly', '@annually', '@monthly', '@weekly', '@daily', '@hourly'])

function cron(expression: string, timezone: string): Cron {
  return new Cron(expression, { timezone, paused: true, mode: '5-part' })
}

export function validCronTrigger(expression: unknown, timezone: unknown): Extract<ScheduleTrigger, { kind: 'cron' }> {
  const text = typeof expression === 'string' ? expression.trim().replace(/\s+/gu, ' ') : ''
  if (!text || text.length > 120 || !(FIELDS.test(text) || NICKNAMES.has(text))) throw new ScheduleInputError('cron must have five fields: minute hour day-of-month month day-of-week')
  const zone = validTimezone(timezone)
  let parsed: Cron
  try { parsed = cron(text, zone) } catch (error) { throw new ScheduleInputError(`Invalid cron expression: ${error instanceof Error ? error.message : String(error)}`) }
  if (!parsed.nextRun()) throw new ScheduleInputError('cron expression never runs')
  return { kind: 'cron', expression: text, timezone: zone }
}

/** The first occurrence strictly after `after`, or null when there is none. */
export function nextOccurrence(trigger: ScheduleTrigger, after: number): number | null {
  if (trigger.kind === 'once') return trigger.at > after ? trigger.at : null
  return cron(trigger.expression, trigger.timezone).nextRun(new Date(after))?.getTime() ?? null
}

/**
 * Occurrences in (from, to], counting at most `cap` of them: how many a sleeping Mac missed.
 * `last` is always the latest occurrence in the range, even past the cap.
 */
export function occurrencesBetween(trigger: ScheduleTrigger, from: number, to: number, cap = 1000): { count: number; last: number | null } {
  if (trigger.kind === 'once') return trigger.at > from && trigger.at <= to ? { count: 1, last: trigger.at } : { count: 0, last: null }
  const job = cron(trigger.expression, trigger.timezone)
  let count = 0, last: number | null = null, cursor = new Date(from)
  while (count < cap) {
    const next = job.nextRun(cursor)
    if (!next || next.getTime() > to) break
    count++
    last = next.getTime()
    cursor = next
  }
  if (count === cap) last = job.previousRuns(1, new Date(to + 1))[0]?.getTime() ?? last
  return { count, last }
}
