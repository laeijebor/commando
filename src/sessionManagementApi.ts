import type { SessionIdentities } from '../shared/session-identity'

export type SessionPreferenceGroup = {
  id: string
  name: string
  sessionIds: string[]
}

export type SessionGroupingMode = 'repository' | 'manual'

export type RepositorySessionGroup = {
  id: string
  name: string
  repoRoot: string
  sessionIds: string[]
  collapsed?: boolean
}

export type SessionTreePreferences = {
  version: 1
  groups: SessionPreferenceGroup[]
  ungroupedSessionIds: string[]
  sessionNamesById?: Record<string, string>
  sessionIdentities?: SessionIdentities
  /** How the sidebar groups sessions; defaults to `repository` when absent. */
  groupingMode?: SessionGroupingMode
  /** Top-level repository order: loose session ids and `group:<groupId>` tokens, independent of manual grouping. */
  repositorySessionIds?: string[]
  repositoryGroups?: RepositorySessionGroup[]
  /** The tmux server whose session ids these are; sent back with saves. */
  serverId?: string
}

export interface SessionManagementApiClient {
  loadPreferences(): Promise<SessionTreePreferences>
  savePreferences(preferences: SessionTreePreferences): Promise<SessionTreePreferences>
  ensureIdentities(names: string[]): Promise<SessionTreePreferences>
  changeIdentity(sessionId: string, glyph: string | null): Promise<SessionTreePreferences>
  renameSession(sessionId: string, name: string): Promise<void>
  previewWorktreeDeletion(sessionId: string): Promise<{ auxiliarySessions: { id: string; name: string }[] }>
  /** `stopProcessKeys` are tracked processes to stop once the session is closed. */
  deleteSession(sessionId: string, deleteWorktree?: boolean, confirmAuxiliarySessionIds?: string[], stopProcessKeys?: string[]): Promise<{ processesNotStopped?: string }>
  listArchives(): Promise<SessionArchiveSummary[]>
  archiveSession(sessionId: string, stopProcessKeys?: string[]): Promise<SessionArchiveResult>
  pauseSession(sessionId: string, stopProcessKeys?: string[]): Promise<SessionArchiveResult>
  /** Archives a paused session, removing the worktree it kept. */
  archivePausedSession(archiveId: string): Promise<SessionArchiveResult>
  /** Restores an archived session, or resumes a paused one. */
  restoreSession(archiveId: string): Promise<string>
}

export type SessionArchiveSummary = {
  id: string
  name: string
  createdAt: number
  windowCount: number
  paneCount: number
  /** Its panes' target ids, which processes left running are tracked by. */
  targetIds?: string[]
  /** Paused sessions stay in the session tree with their worktree. */
  paused?: true
  repo?: { root: string; name: string; branch?: string; defaultBranch?: string }
  /** The worktree removed on archive, checked out again on restore. */
  worktree?: { path: string; mainRoot: string; branch: string; wipCommit?: string }
}

/** `worktreeKept` says why an archive left its worktree in place; `processesNotStopped` why chosen processes may still run. */
export type SessionArchiveResult = { archive: SessionArchiveSummary; worktreeKept?: string; processesNotStopped?: string }

type ApiErrorBody = { error?: unknown }

function apiError(status: number, body: unknown): Error {
  const message =
    typeof body === 'object' && body !== null && typeof (body as ApiErrorBody).error === 'string'
      ? (body as { error: string }).error
      : `Session management request failed (${status})`
  return new Error(message)
}

export function createSessionManagementApi(
  token: string,
  fetcher: typeof fetch = fetch,
): SessionManagementApiClient {
  const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await fetcher(`/api/session-management${path}`, {
      ...init,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init?.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...init?.headers,
      },
    })
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      // Preserve the status-based error when a proxy returns a non-JSON response.
    }
    if (!response.ok) throw apiError(response.status, body)
    return body as T
  }

  return {
    async loadPreferences() {
      const result = await request<{ preferences: SessionTreePreferences }>('/preferences')
      return result.preferences
    },
    async savePreferences(preferences) {
      // The server keeps its own identities (they change through dedicated calls), so leave the bulk out.
      const { sessionIdentities: _identities, ...grouping } = preferences
      const result = await request<{ preferences: SessionTreePreferences }>('/preferences', {
        method: 'PUT',
        body: JSON.stringify({ preferences: grouping }),
      })
      return result.preferences
    },
    async ensureIdentities(names) {
      const result = await request<{ preferences: SessionTreePreferences }>('/identities', { method: 'POST', body: JSON.stringify({ names }) })
      return result.preferences
    },
    async changeIdentity(sessionId, glyph) {
      const result = await request<{ preferences: SessionTreePreferences }>(`/sessions/${encodeURIComponent(sessionId)}/identity`, {
        method: 'POST', body: JSON.stringify(glyph === null ? { reset: true } : { glyph }),
      })
      return result.preferences
    },
    async renameSession(sessionId, name) {
      await request(`/sessions/${encodeURIComponent(sessionId)}/rename`, {
        method: 'POST',
        body: JSON.stringify({ name }),
      })
    },
    async previewWorktreeDeletion(sessionId) {
      return request<{ auxiliarySessions: { id: string; name: string }[] }>(`/sessions/${encodeURIComponent(sessionId)}/delete-preview`)
    },
    async deleteSession(sessionId, deleteWorktree = false, confirmAuxiliarySessionIds = [], stopProcessKeys = []) {
      const result = await request<{ processesNotStopped?: string }>(`/sessions/${encodeURIComponent(sessionId)}/delete`, {
        method: 'DELETE',
        body: JSON.stringify({
          confirmSessionId: sessionId, deleteWorktree, ...(deleteWorktree ? { confirmAuxiliarySessionIds } : {}),
          ...(stopProcessKeys.length ? { stopProcessKeys } : {}),
        }),
      })
      return result.processesNotStopped ? { processesNotStopped: result.processesNotStopped } : {}
    },
    async listArchives() {
      const result = await request<{ archives: SessionArchiveSummary[] }>('/archives')
      return result.archives
    },
    async archiveSession(sessionId, stopProcessKeys = []) {
      return request<SessionArchiveResult>(`/sessions/${encodeURIComponent(sessionId)}/archive`, {
        method: 'POST', body: JSON.stringify({ confirmSessionId: sessionId, ...(stopProcessKeys.length ? { stopProcessKeys } : {}) }),
      })
    },
    async pauseSession(sessionId, stopProcessKeys = []) {
      return request<SessionArchiveResult>(`/sessions/${encodeURIComponent(sessionId)}/pause`, {
        method: 'POST', body: JSON.stringify({ confirmSessionId: sessionId, ...(stopProcessKeys.length ? { stopProcessKeys } : {}) }),
      })
    },
    async archivePausedSession(archiveId) {
      return request<SessionArchiveResult>(`/archives/${encodeURIComponent(archiveId)}/archive`, { method: 'POST' })
    },
    async restoreSession(archiveId) {
      const result = await request<{ sessionId: string }>(`/archives/${encodeURIComponent(archiveId)}/restore`, { method: 'POST' })
      return result.sessionId
    },
  }
}
