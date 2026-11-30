import { daemonFetch, DaemonHttpError } from '../hosts/api'
import type { Host } from '../hosts/types'
import type { ResourceActionResult, ResourceTileAction } from './replyContext'

const PERFORMED = ['open', 'reveal', 'editor', 'tile', 'slides'] as const

/**
 * `POST /api/pane-management/panes/:paneId/resource` — the route the
 * desktop's resource chips use. The daemon checks the path is under the home,
 * pane or temporary folders and may open the file on the Mac instead of as a
 * tile; `performed` says which it did.
 */
export async function requestResourceAction(host: Host, paneId: string, path: string, action: ResourceTileAction): Promise<ResourceActionResult> {
  const response = await daemonFetch(host, `/api/pane-management/panes/${encodeURIComponent(paneId)}/resource`, {
    method: 'POST',
    body: { path, action },
    timeoutMs: 20_000,
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error = typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : ''
    throw new DaemonHttpError(response.status, error || `The Mac couldn't open this (${response.status})`)
  }
  const result = (body ?? {}) as { ok?: unknown; performed?: unknown; webPaneId?: unknown }
  const performed = PERFORMED.find((entry) => entry === result.performed)
  if (result.ok !== true || !performed) throw new Error('The daemon did not report what it opened')
  return { performed, ...(typeof result.webPaneId === 'string' ? { webPaneId: result.webPaneId } : {}) }
}

/** What to tell the user once the Mac has acted. */
export function resourceActionNotice(requested: ResourceTileAction, result: ResourceActionResult): string {
  if (result.performed === requested) return requested === 'slides' ? 'Presenting on your Mac' : 'Opened as a tile on your Mac'
  return result.performed === 'open' ? 'Opened on your Mac instead' : 'Done on your Mac'
}
