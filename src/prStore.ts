import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'

import type { PanePrList, PanePrSummary, PrSummary, PrList, PrScope, PrsApiClient, PrStateFilter } from './prsApi'
import { PrEntities } from '../shared/pr-entities'

export const PR_FOREGROUND_INTERVAL_MS = 30_000
export const PR_BACKGROUND_INTERVAL_MS = 5 * 60_000
// The repo-wide list is the costliest query on busy repos.
export const PR_EVERYONE_INTERVAL_MS = 10 * 60_000

type StoreApi = Pick<PrsApiClient, 'pane' | 'list'> & Partial<Pick<PrsApiClient, 'storeKey'>>

export type PrStoreSnapshot<T> = {
  list: T | null
  loading: boolean
  polling: boolean
  error: string
  errorCode: string
}

type Entry<T> = {
  snapshot: PrStoreSnapshot<T>
  listeners: Set<() => void>
  foreground: number
  background: number
  interval: number
  lastFetchedAt: number
  retryAt: number
  inFlight: Promise<void> | null
  /** The in-flight or last load accepted the server's older background cache. */
  inFlightBackground: boolean
  inFlightJustStarted: boolean
  lastBackground: boolean
  /** Repo lists revalidate whenever shown (the server answers from its own cache). */
  revalidateOnSubscribe: boolean
  /** `background`: no foreground subscriber, so the server may answer from an older cache. */
  load: (refresh: boolean, background: boolean) => Promise<T>
  sourceList: T | null
  project: (list: T) => T
}

const EMPTY_PANE: PrStoreSnapshot<PanePrList> = { list: null, loading: false, polling: false, error: '', errorCode: '' }
const EMPTY_REPO: PrStoreSnapshot<PrList> = { list: null, loading: false, polling: false, error: '', errorCode: '' }
const stores = new WeakMap<object, PrStore>()

class PrStore {
  private readonly entities = new PrEntities()
  private readonly panes = new Map<string, Entry<PanePrList>>()
  private readonly repos = new Map<string, Entry<PrList>>()
  private timer: number | null = null
  private listeningForVisibility = false

  constructor(private readonly api: StoreApi) {}

  paneSnapshot(paneId: string): PrStoreSnapshot<PanePrList> {
    return this.panes.get(paneId)?.snapshot ?? EMPTY_PANE
  }

  repoSnapshot(repo: string, filter: PrStateFilter, scope: PrScope): PrStoreSnapshot<PrList> {
    return this.repos.get(this.repoKey(repo, filter, scope))?.snapshot ?? EMPTY_REPO
  }

  summary(repo: string, number: number): PrSummary | undefined {
    return [...this.repos.values()].flatMap((entry) => entry.snapshot.list?.repo.toLowerCase() === repo.toLowerCase()
      ? entry.snapshot.list.pullRequests.filter((pr) => pr.number === number) : [])
      .sort((a, b) => (b.statusFetchedAt ?? 0) - (a.statusFetchedAt ?? 0) || b.updatedAt.localeCompare(a.updatedAt))[0]
  }

  subscribePane(paneId: string, background: boolean, listener: () => void): () => void {
    const entry = this.paneEntry(paneId)
    return this.subscribe(entry, background, listener)
  }

  subscribeRepo(repo: string, filter: PrStateFilter, scope: PrScope, listener: () => void): () => void {
    const entry = this.repoEntry(repo, filter, scope)
    return this.subscribe(entry, false, listener)
  }

  refreshRepo(repo: string, filter: PrStateFilter, scope: PrScope): Promise<void> {
    return this.refresh(this.repoEntry(repo, filter, scope), true)
  }

  refreshPane(paneId: string): Promise<void> {
    return this.refresh(this.paneEntry(paneId), true)
  }

  markMerged(repo: string, number: number): void {
    this.entities.markMerged(repo, number, Date.now())
    this.publishEntities()
  }

  async refreshCommentStatus(repo: string): Promise<void> {
    const entries = this.activeEntries().filter((entry) => {
      const list = entry.snapshot.list
      return entry.foreground + entry.background > 0 && list && (
        'repo' in list ? list.repo.toLowerCase() === repo.toLowerCase()
          : [...list.pullRequests, ...list.impacted ?? []].some((pr) => pr.repo.toLowerCase() === repo.toLowerCase())
      )
    })
    await Promise.all(entries.map(async (entry) => {
      // A read started before the write may contain the old counts. Fetch again after it settles.
      if (entry.inFlight) await entry.inFlight
      await this.refresh(entry, true)
    }))
    const failed = entries.find((entry) => entry.snapshot.error)
    if (failed) throw new Error(failed.snapshot.error)
  }

  private paneEntry(paneId: string): Entry<PanePrList> {
    let entry = this.panes.get(paneId)
    if (!entry) {
      entry = this.createEntry((refresh, background) => refresh ? this.api.pane(paneId, { refresh: true })
        : background ? this.api.pane(paneId, { background: true }) : this.api.pane(paneId), EMPTY_PANE, PR_FOREGROUND_INTERVAL_MS, (list) => this.entities.pane(list))
      this.panes.set(paneId, entry)
    }
    return entry
  }

  private repoEntry(repo: string, filter: PrStateFilter, scope: PrScope): Entry<PrList> {
    const key = this.repoKey(repo, filter, scope)
    let entry = this.repos.get(key)
    if (!entry) {
      entry = this.createEntry(
        (refresh) => this.api.list(repo, filter, { scope, ...(refresh ? { refresh: true } : {}) }),
        EMPTY_REPO,
        scope === 'everyone' ? PR_EVERYONE_INTERVAL_MS : PR_FOREGROUND_INTERVAL_MS,
        (list) => this.entities.repo(list),
        true,
      )
      this.repos.set(key, entry)
    }
    return entry
  }

  private repoKey(repo: string, filter: PrStateFilter, scope: PrScope): string {
    return `${repo.toLowerCase()}\0${filter}\0${scope}`
  }

  private createEntry<T>(load: (refresh: boolean, background: boolean) => Promise<T>, empty: PrStoreSnapshot<T>, interval: number, project: (list: T) => T, revalidateOnSubscribe = false): Entry<T> {
    return { snapshot: empty, listeners: new Set(), foreground: 0, background: 0, interval, lastFetchedAt: 0, retryAt: 0, inFlight: null,
      inFlightBackground: false, inFlightJustStarted: false, lastBackground: false, revalidateOnSubscribe, load, sourceList: null, project }
  }

  private subscribe<T extends PanePrList | PrList>(entry: Entry<T>, background: boolean, listener: () => void): () => void {
    entry.listeners.add(listener)
    if (background) entry.background += 1
    else entry.foreground += 1
    this.startScheduler()
    // Remounts (window switches, a second view of the same pane) reuse fresh data.
    if (document.visibilityState !== 'hidden'
      && (entry.revalidateOnSubscribe || entry.snapshot.list === null || entry.snapshot.error || this.due(entry, Date.now()))) {
      void this.refresh(entry, false)
    }
    return () => {
      entry.listeners.delete(listener)
      if (background) entry.background -= 1
      else entry.foreground -= 1
      this.stopSchedulerIfIdle()
    }
  }

  private refresh<T extends PanePrList | PrList>(entry: Entry<T>, force: boolean): Promise<void> {
    if (entry.inFlight) {
      // A background read may answer from a cache minutes old: forced and foreground reads need their own.
      if (entry.inFlightBackground && (force || (entry.foreground > 0 && !entry.inFlightJustStarted))) {
        return entry.inFlight.then(() => this.refresh(entry, force))
      }
      return entry.inFlight
    }
    const hasList = entry.snapshot.list !== null
    entry.snapshot = { ...entry.snapshot, loading: !hasList, polling: hasList, error: '', errorCode: '' }
    this.emit(entry)
    const order = this.entities.beginRead()
    const background = !force && entry.foreground === 0
    entry.inFlightBackground = background
    // Views mounting in the same pass (a session count and its visible pane)
    // share this read; due() refreshes the visible one next tick if it was background.
    entry.inFlightJustStarted = true
    queueMicrotask(() => { entry.inFlightJustStarted = false })
    const operation = entry.load(force, background)
      .then((list) => {
        this.entities.ingest(list, order)
        entry.sourceList = list
        entry.snapshot = { list: entry.project(list), loading: false, polling: false, error: '', errorCode: '' }
        entry.retryAt = 0
        this.publishEntities()
      })
      .catch((cause: unknown) => {
        const retryAt = (cause as { retryAt?: unknown })?.retryAt
        entry.retryAt = typeof retryAt === 'number' ? retryAt : 0
        entry.snapshot = {
          ...entry.snapshot,
          loading: false,
          polling: false,
          error: cause instanceof Error ? cause.message : 'Unable to load pull requests',
          errorCode: (cause as { code?: string })?.code ?? '',
        }
      })
      .finally(() => {
        entry.lastFetchedAt = Date.now()
        entry.lastBackground = background
        entry.inFlight = null
        this.emit(entry)
      })
    entry.inFlight = operation
    return operation
  }

  private emit<T>(entry: Entry<T>): void {
    for (const listener of entry.listeners) listener()
  }

  private publishEntities(): void {
    for (const entry of this.activeEntries()) {
      if (!entry.sourceList) continue
      const list = entry.project(entry.sourceList)
      if (list === entry.snapshot.list) continue
      entry.snapshot = { ...entry.snapshot, list }
      this.emit(entry)
    }
  }

  private activeEntries(): Entry<PanePrList | PrList>[] {
    return [...this.panes.values(), ...this.repos.values()] as Entry<PanePrList | PrList>[]
  }

  private tick = (): void => {
    if (document.visibilityState === 'hidden') return
    const now = Date.now()
    for (const entry of this.activeEntries()) {
      if (entry.foreground + entry.background > 0 && this.due(entry, now) && now >= entry.retryAt) {
        void this.refresh(entry, false)
      }
    }
  }

  private due<T>(entry: Entry<T>, now: number): boolean {
    // Visible lists retry a failure on the next tick; background ones wait their interval.
    if (entry.foreground > 0 && (entry.lastBackground || entry.snapshot.list === null || entry.snapshot.error)) return true
    const interval = entry.foreground > 0 ? entry.interval : Math.max(entry.interval, PR_BACKGROUND_INTERVAL_MS)
    return now - entry.lastFetchedAt >= interval
  }

  private startScheduler(): void {
    if (this.timer === null) this.timer = window.setInterval(this.tick, PR_FOREGROUND_INTERVAL_MS)
    if (!this.listeningForVisibility) {
      document.addEventListener('visibilitychange', this.tick)
      this.listeningForVisibility = true
    }
  }

  private stopSchedulerIfIdle(): void {
    if (this.activeEntries().some((entry) => entry.foreground + entry.background > 0)) return
    if (this.timer !== null) window.clearInterval(this.timer)
    this.timer = null
    if (this.listeningForVisibility) document.removeEventListener('visibilitychange', this.tick)
    this.listeningForVisibility = false
  }
}

function storeFor(api: StoreApi): PrStore {
  const key = api.storeKey ?? api
  let store = stores.get(key)
  if (!store) {
    store = new PrStore(api)
    stores.set(key, store)
  }
  return store
}

export function refreshPrCommentStatus(api: StoreApi, repo: string): Promise<void> {
  return storeFor(api).refreshCommentStatus(repo)
}

export function cachedPanePrs(api: StoreApi, paneId: string): PanePrList | null {
  return storeFor(api).paneSnapshot(paneId).list
}

export function cachedPrSummary(api: StoreApi, repo: string, number: number): PrSummary | undefined {
  return storeFor(api).summary(repo, number)
}

export function refreshPanePrs(api: StoreApi, paneId: string): Promise<void> {
  return storeFor(api).refreshPane(paneId)
}

export function markPrMerged(api: StoreApi, repo: string, number: number): void {
  storeFor(api).markMerged(repo, number)
}

export function usePanePrs(
  paneId: string,
  api: Pick<PrsApiClient, 'pane'>,
  { background, enabled = true }: { background: boolean; enabled?: boolean },
): PanePrList | null {
  const store = useMemo(() => storeFor(api as StoreApi), [api])
  const subscribe = useCallback((listener: () => void) => (
    enabled ? store.subscribePane(paneId, background, listener) : () => undefined
  ), [background, enabled, paneId, store])
  const getSnapshot = useCallback(() => store.paneSnapshot(paneId), [enabled, paneId, store])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot).list
}

type SessionPrSnapshot = {
  pullRequests: PanePrSummary[]
  loading: boolean
  error: string
  truncated: boolean
}
const EMPTY_SESSION_PRS: SessionPrSnapshot = { pullRequests: [], loading: false, error: '', truncated: false }

/** Distinct open PRs across panes, newest first, sharing existing polling entries. */
export function useSessionPrs(
  paneIds: readonly string[],
  api: Pick<PrsApiClient, 'pane'>,
  { enabled = true, background = true }: { enabled?: boolean; background?: boolean } = {},
) {
  const store = useMemo(() => storeFor(api as StoreApi), [api])
  const paneKey = JSON.stringify([...new Set(paneIds)].sort())
  const ids = useMemo(() => JSON.parse(paneKey) as string[], [paneKey])
  const cache = useRef<{ sources: PrStoreSnapshot<PanePrList>[]; snapshot: SessionPrSnapshot } | null>(null)
  const subscribe = useCallback((listener: () => void) => {
    if (!enabled) return () => undefined
    const unsubscribe = ids.map((id) => store.subscribePane(id, background, listener))
    return () => unsubscribe.forEach((stop) => stop())
  }, [background, enabled, ids, store])
  const getSnapshot = useCallback(() => {
    if (!enabled || ids.length === 0) return EMPTY_SESSION_PRS
    const sources = ids.map((id) => store.paneSnapshot(id))
    if (cache.current?.sources.length === sources.length && sources.every((source, index) => source === cache.current!.sources[index])) return cache.current.snapshot
    const prs = new Map<string, { pr: PanePrSummary; at: number }>()
    for (const source of sources) {
      for (const pr of source.list?.pullRequests ?? []) {
        const key = `${pr.repo.toLowerCase()}#${pr.number}`
        const at = source.list?.fetchedAt ?? 0
        if (!prs.has(key) || at > prs.get(key)!.at) prs.set(key, { pr, at })
      }
    }
    const snapshot = {
      pullRequests: [...prs.values()].map(({ pr }) => pr).filter((pr) => pr.state === 'open')
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.number - a.number || a.repo.localeCompare(b.repo)),
      loading: sources.some((source) => source.loading || (!source.list && !source.error)),
      error: sources.find((source) => source.error)?.error ?? '',
      truncated: sources.some((source) => source.list?.truncated),
    }
    cache.current = { sources, snapshot }
    return snapshot
  }, [enabled, ids, store])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const refresh = useCallback(() => enabled ? Promise.all(ids.map((id) => store.refreshPane(id))).then(() => undefined) : Promise.resolve(), [enabled, ids, store])
  return useMemo(() => ({ ...snapshot, refresh }), [snapshot, refresh])
}

const NO_PANE_LISTS: Readonly<Record<string, PanePrList>> = {}

/** Each pane's PR list, sharing existing polling entries in the background. */
export function usePanePrLists(
  paneIds: readonly string[],
  api: Pick<PrsApiClient, 'pane'>,
  { enabled = true }: { enabled?: boolean } = {},
): Readonly<Record<string, PanePrList>> {
  const store = useMemo(() => storeFor(api as StoreApi), [api])
  const paneKey = JSON.stringify([...new Set(paneIds)].sort())
  const ids = useMemo(() => JSON.parse(paneKey) as string[], [paneKey])
  const cache = useRef<{ sources: PrStoreSnapshot<PanePrList>[]; lists: Readonly<Record<string, PanePrList>> } | null>(null)
  const subscribe = useCallback((listener: () => void) => {
    if (!enabled) return () => undefined
    const unsubscribe = ids.map((id) => store.subscribePane(id, true, listener))
    return () => unsubscribe.forEach((stop) => stop())
  }, [enabled, ids, store])
  const getSnapshot = useCallback(() => {
    if (!enabled || ids.length === 0) return NO_PANE_LISTS
    const sources = ids.map((id) => store.paneSnapshot(id))
    if (cache.current?.sources.length === sources.length && sources.every((source, index) => source === cache.current!.sources[index])) return cache.current.lists
    const lists = Object.fromEntries(ids.flatMap((id, index) => sources[index]!.list ? [[id, sources[index]!.list!] as const] : []))
    cache.current = { sources, lists }
    return lists
  }, [enabled, ids, store])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useSessionPrCount(
  paneIds: readonly string[],
  api: Pick<PrsApiClient, 'pane'>,
  options: { enabled?: boolean } = {},
): number {
  return useSessionPrs(paneIds, api, options).pullRequests.length
}

export function useRepoPrs(
  repo: string,
  filter: PrStateFilter,
  api: Pick<PrsApiClient, 'list'>,
  { enabled = true, scope = 'mine' }: { enabled?: boolean; scope?: PrScope } = {},
): PrStoreSnapshot<PrList> & { refresh: () => Promise<void> } {
  const store = useMemo(() => storeFor(api as StoreApi), [api])
  const active = enabled && Boolean(repo)
  const subscribe = useCallback((listener: () => void) => (
    active ? store.subscribeRepo(repo, filter, scope, listener) : () => undefined
  ), [active, filter, repo, scope, store])
  const getSnapshot = useCallback(() => repo ? store.repoSnapshot(repo, filter, scope) : EMPTY_REPO, [filter, repo, scope, store])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const refresh = useCallback(() => active ? store.refreshRepo(repo, filter, scope) : Promise.resolve(), [active, filter, repo, scope, store])
  return useMemo(() => ({ ...snapshot, refresh }), [refresh, snapshot])
}
