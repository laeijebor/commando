import { randomBytes, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isLiveRun, isScheduleId, isScheduleRunId, newestRunFirst, SCHEDULE_RUN_HISTORY, type ScheduleRun, type SchedulesResponse } from '../shared/schedules.js'
import { tmuxSocketStateSuffix } from './tmux-socket-scope.js'

/** Per tmux server, so a verification daemon on its own socket never fires the user's schedules. */
export function defaultSchedulesDirectory(): string {
  return process.env.COMMANDO_SCHEDULES_DIR ?? join(homedir(), '.commando', `schedules${tmuxSocketStateSuffix()}`)
}

export const newScheduleId = (): string => `sch-${randomBytes(6).toString('hex')}`
export const newScheduleRunId = (): string => `run-${randomBytes(6).toString('hex')}`

/** `readTracking`: runs carry `seenAt`. Files from before it have none, so their finished runs count as read. */
type StoreFile = { version: 1; readTracking?: true } & SchedulesResponse

export class ScheduleStoreError extends Error {}

/**
 * Schedules and their run history in one JSON file, written atomically and one change at a time,
 * so a tick and an API edit never undo each other.
 */
export class ScheduleStore {
  private operations: Promise<void> = Promise.resolve()
  private cache: StoreFile | undefined
  readonly path: string

  constructor(readonly directory = defaultSchedulesDirectory()) {
    this.path = join(directory, 'schedules.json')
  }

  /** A run's own folder for outputs; created on demand. */
  runDirectory(scheduleId: string, runId: string): string {
    if (!isScheduleId(scheduleId) || !isScheduleRunId(runId)) throw new ScheduleStoreError('Invalid schedule or run id')
    return join(this.directory, scheduleId, runId)
  }

  private async load(): Promise<StoreFile> {
    if (this.cache) return this.cache
    let text: string
    try { text = await readFile(this.path, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.cache = { version: 1, readTracking: true, schedules: [], runs: [] }
      return this.cache
    }
    let value: Partial<StoreFile>
    try { value = JSON.parse(text) as Partial<StoreFile> }
    catch (error) { throw new ScheduleStoreError(`Unreadable schedules file ${this.path}: ${error instanceof Error ? error.message : String(error)}`) }
    if (value.version !== 1 || !Array.isArray(value.schedules) || !Array.isArray(value.runs)) throw new ScheduleStoreError(`Unreadable schedules file ${this.path}: unknown format`)
    // Entries are written only by this class; anything malformed is dropped rather than trusted,
    // but the file is copied aside first so nothing is lost for good.
    const schedules = value.schedules.filter((schedule) => isScheduleId(schedule?.id) && typeof schedule.prompt === 'string' && schedule.trigger && schedule.agent)
    const ids = new Set(schedules.map((schedule) => schedule.id))
    const runs = value.runs.filter((run) => isScheduleRunId(run?.id) && ids.has(run.scheduleId))
    const dropped = value.schedules.length - schedules.length + value.runs.length - runs.length
    if (dropped) {
      const copy = `${this.path}.dropped-${Date.now()}`
      await copyFile(this.path, copy)
      console.warn(`[commando] dropped ${dropped} malformed schedule entries; the original file is at ${copy}`)
    }
    if (!value.readTracking) for (const run of runs) if (run.endedAt && run.seenAt === undefined) run.seenAt = run.endedAt
    this.cache = { version: 1, readTracking: true, schedules, runs }
    return this.cache
  }

  private async save(store: StoreFile): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = join(this.directory, `.${randomUUID()}.tmp`)
    await writeFile(temporary, `${JSON.stringify(store)}\n`, { mode: 0o600 })
    await rename(temporary, this.path)
    this.cache = store
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operations.then(operation)
    this.operations = next.then(() => undefined, () => undefined)
    return next
  }

  /** The last loaded runs, synchronously and without copying; undefined before the first load. Do not mutate. */
  peekRuns(): readonly ScheduleRun[] | undefined { return this.cache?.runs }

  read(): Promise<SchedulesResponse> {
    return this.serialize(async () => {
      const store = await this.load()
      return { schedules: structuredClone(store.schedules), runs: structuredClone(store.runs) }
    })
  }

  /**
   * Applies one change to a copy and persists it. `change` returns the value to hand back;
   * it may mutate `draft`. Throwing leaves the stored state untouched.
   */
  transact<T>(change: (draft: SchedulesResponse) => T | Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const current = await this.load()
      const draft = { schedules: structuredClone(current.schedules), runs: structuredClone(current.runs) }
      const result = await change(draft)
      const ids = new Set(draft.schedules.map((schedule) => schedule.id))
      const kept: ScheduleRun[] = []
      const perSchedule = new Map<string, number>()
      // Newest first, so trimming history drops the oldest runs. A live run, or one whose chat is
      // still open, stays: trimming it would allow an overlapping run and orphan its chat.
      for (const run of [...draft.runs].sort(newestRunFirst)) {
        if (!ids.has(run.scheduleId)) continue
        const count = perSchedule.get(run.scheduleId) ?? 0
        if (count >= SCHEDULE_RUN_HISTORY && !isLiveRun(run) && !(run.chat && !run.archivedAt)) continue
        perSchedule.set(run.scheduleId, count + 1)
        kept.push(run)
      }
      await this.save({ version: 1, readTracking: true, schedules: draft.schedules, runs: kept })
      return result
    })
  }
}
