import type { DeviceLockClaim, PaneRepo, SessionAsk, SessionBrief, TmuxPane } from '../shared/protocol.js'
import { PLACEHOLDER_BRIEF_HEADLINE } from '../shared/session-brief-placeholder.js'
import type { SimLease } from './sim-leases.js'

/** Client-only projection: neither claims nor empty fallback briefs enter the store. */
export function withSimulatorClaim(
  brief: SessionBrief | null,
  pane: Pick<TmuxPane, 'id' | 'targetId' | 'sessionId'>,
  sessionName: string,
  lease?: SimLease & { idle: boolean },
  repo?: PaneRepo,
): SessionBrief {
  const base: SessionBrief = brief ?? {
    paneId: pane.id, targetId: pane.targetId, sessionId: pane.sessionId, sessionName,
    state: 'unknown', headline: PLACEHOLDER_BRIEF_HEADLINE, headlineSource: 'hook', updates: [], updatedAt: 0,
  }
  const { simulator: _previousClaim, ...content } = base
  if (!lease) return content
  const branch = lease.branchOverride ?? repo?.branch
  return { ...content, simulator: {
    udid: lease.udid, originalName: lease.originalName, label: lease.label, task: lease.task, sessionName: lease.sessionName,
    ...(branch !== undefined ? { branch } : {}), ports: lease.ports.map((port) => ({ ...port })), idle: lease.idle,
  } }
}

/** Resolve once for the whole client payload: parallel per-pane lookups prune each other's repo cache. */
export async function assembleClientSessionBriefs(
  storedBriefs: SessionBrief[],
  dependencies: {
    panes: TmuxPane[]
    leases: () => Array<SimLease & { idle: boolean }>
    resolveRepos: (paths: string[]) => Promise<Map<string, PaneRepo | undefined>>
    /** Device locks by pane; panes absent from the map have none. */
    devices?: () => Map<string, { sessionName: string; claims: DeviceLockClaim[] }>
    /** The commando-ui questions a pane's chat waits on, listed after the agent's own asks. */
    blockAsks?: (paneId: string) => readonly SessionAsk[]
    /** Panes with any, so a pane without a stored brief still shows them. */
    blockAskPanes?: () => { paneId: string; sessionName: string }[]
  },
  includeLeaseOnly = true,
): Promise<SessionBrief[]> {
  const { panes, resolveRepos } = dependencies
  const repos = await resolveRepos(panes.map((pane) => pane.path))
  const leases = dependencies.leases()
  const devices = dependencies.devices?.() ?? new Map<string, { sessionName: string; claims: DeviceLockClaim[] }>()
  const briefs = new Map(storedBriefs.map((brief) => [brief.paneId, brief]))
  if (includeLeaseOnly) {
    for (const lease of leases) {
      const pane = panes.find((candidate) => candidate.id === lease.paneId)
      if (pane && !briefs.has(pane.id)) briefs.set(pane.id, withSimulatorClaim(null, pane, lease.sessionName))
    }
    for (const [paneId, { sessionName }] of devices) {
      const pane = panes.find((candidate) => candidate.id === paneId)
      if (pane && !briefs.has(pane.id)) briefs.set(pane.id, withSimulatorClaim(null, pane, sessionName))
    }
    for (const { paneId, sessionName } of dependencies.blockAskPanes?.() ?? []) {
      const pane = panes.find((candidate) => candidate.id === paneId)
      if (pane && !briefs.has(pane.id)) briefs.set(pane.id, withSimulatorClaim(null, pane, sessionName))
    }
  }
  return [...briefs.values()].map((brief) => {
    const pane = panes.find((candidate) => candidate.id === brief.paneId)
    if (!pane) return brief
    const lease = leases.find((entry) => entry.paneId === pane.id)
    const { devices: _previous, ...withClaim } = withSimulatorClaim(brief, pane, brief.sessionName, lease, repos.get(pane.path) ?? pane.repo)
    const claims = devices.get(pane.id)?.claims
    const withDevices = claims?.length ? { ...withClaim, devices: claims } : withClaim
    return withBlockAsks(withDevices, dependencies.blockAsks?.(pane.id) ?? [])
  })
}

/** The brief with the chat's block asks after the agent's own; a key the agent raised itself wins. */
export function withBlockAsks(brief: SessionBrief, blockAsks: readonly SessionAsk[]): SessionBrief {
  if (!blockAsks.length) return brief
  const stored = brief.asks ?? []
  const keys = new Set(stored.map((ask) => ask.key))
  return { ...brief, asks: [...stored, ...blockAsks.filter((ask) => !keys.has(ask.key))] }
}
