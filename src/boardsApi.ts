import type { BoardGroup, BoardItem, BoardPlacement, BoardTidyScope, BoardTidyView, BoardView } from '../shared/board'
import { createChannel } from './webPanesApi'

export type BoardChange = { targetId: string; rev: number; host: string }
const changes = createChannel<BoardChange>()
export const publishBoardChange = changes.publish
export const subscribeBoardChanges = changes.subscribe
const refresh = createChannel<string>()
export const publishBoardRefresh = refresh.publish
export const subscribeBoardRefresh = refresh.subscribe

export function boardThumbPath(hash: string, size: 320 | 960): string {
  return `/api/boards/thumbs/${encodeURIComponent(hash)}/${size}`
}

export type BoardsApiClient = ReturnType<typeof createBoardsApi>

/** Pass HostContext.daemonFetch so both reads and mutations belong to the owning host. */
export function createBoardsApi(token: string, fetcher: typeof fetch = fetch) {
  const request = async <T>(targetId: string, suffix = '', method = 'GET', value?: unknown, signal?: AbortSignal): Promise<T> => {
    const response = await fetcher(`/api/boards/${(/^%\d+$/.test(targetId) ? `by-pane/${encodeURIComponent(targetId)}` : encodeURIComponent(targetId))}${suffix}`, {
      method, credentials: 'same-origin', signal,
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    })
    if (response.status === 204) return undefined as T
    const body = await response.json().catch(() => null)
    if (!response.ok) throw new Error(body?.error ?? `Board request failed (${response.status})`)
    return body as T
  }
  const itemPath = (key: string) => `/items/${encodeURIComponent(key)}`
  return {
    tidy: (targetId: string, scope: BoardTidyScope) => request<BoardTidyView>(targetId, '/tidy', 'POST', { scope }),
    stopTidy: (targetId: string, id: string) => request<BoardTidyView>(targetId, `/tidy/${encodeURIComponent(id)}/stop`, 'POST'),
    undoTidy: (targetId: string, id: string, expectedUserChanges: number) => request<BoardTidyView>(targetId, `/tidy/${encodeURIComponent(id)}/undo`, 'POST', { expectedUserChanges }),
    get: async (targetId: string, signal?: AbortSignal) => {
      const board = await request<BoardView>(targetId, '', 'GET', undefined, signal)
      if (!board || !Array.isArray(board.items) || !Array.isArray(board.groups) || !Array.isArray(board.links) || !board.placements || typeof board.rev !== 'number') throw new Error('Board response unavailable. Try reconnecting to Commando.')
      return board
    },
    add: (targetId: string, value: { url?: string; path?: string; text?: string; title?: string; tone?: BoardItem['tone']; pinned?: boolean; group?: string; ref?: { url: string }; origin?: Pick<NonNullable<BoardItem['origin']>, 'messageId' | 'conversation' | 'pageTitle'> }) => request<BoardItem>(targetId, '/items', 'POST', value),
    keepPanel: (targetId: string, tab: string, title: string, text: string) => request<BoardItem>(targetId, '/keep', 'POST', { tab, title, text }),
    keep: (targetId: string, webPaneId: string) => request<BoardItem>(targetId, '/keep', 'POST', { webPaneId }),
    group: (targetId: string, patch: Partial<BoardGroup>, id?: string) => request<BoardGroup>(targetId, `/groups${id ? `/${encodeURIComponent(id)}` : ''}`, id ? 'PATCH' : 'POST', patch),
    removeGroup: (targetId: string, id: string, items: 'keep' | 'remove') => request(targetId, `/groups/${encodeURIComponent(id)}?items=${items}`, 'DELETE'),
    link: (targetId: string, from: string, to: string) => request(targetId, '/links', 'POST', { from, to }),
    labelLink: (targetId: string, id: string, label: string) => request(targetId, `/links/${encodeURIComponent(id)}`, 'PATCH', { label }),
    removeLink: (targetId: string, id: string) => request(targetId, `/links/${encodeURIComponent(id)}`, 'DELETE'),
    bulk: (targetId: string, keys: string[], action: { group?: string; newGroup?: Pick<BoardGroup, 'id' | 'title' | 'x' | 'y' | 'w' | 'h'>; caption?: string; pinned?: boolean; remove?: boolean }) => request(targetId, '/bulk', 'POST', { keys, ...action }),
    upload: async (targetId: string, file: File, group?: string) => {
      const query = new URLSearchParams({ name: file.name, ...(group ? { group } : {}) })
      const response = await fetcher(`/api/boards/${encodeURIComponent(targetId)}/upload?${query}`, { method: 'POST', credentials: 'same-origin', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/octet-stream' }, body: file })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? 'Unable to upload file')
      return result as BoardItem
    },
    place: (targetId: string, key: string, placement: Partial<BoardPlacement>) => request<BoardView>(targetId, '/place', 'POST', { key, ...placement }),
    patch: (targetId: string, key: string, patch: Pick<Partial<BoardItem>, 'pinned' | 'title' | 'caption'>) => request<unknown>(targetId, itemPath(key), 'PATCH', patch),
    remove: (targetId: string, key: string) => request<void>(targetId, itemPath(key), 'DELETE'),
    revive: (targetId: string, key: string, anchorPaneId: string) => request<{ path?: string; webPaneId?: string }>(targetId, `${itemPath(key)}/revive`, 'POST', { anchorPaneId }),
    reveal: (targetId: string, key: string) => request<void>(targetId, `${itemPath(key)}/reveal`, 'POST'),
  }
}
