import type { PaneScreenshotFile, PaneScreenshotFolder } from '@commando/protocol'
import type {
  ClaudeProfile,
  CreateTmuxPaneRequest,
  CreateTmuxSessionRequest,
  CreateTmuxWindowRequest,
  GitRepoInfo,
  ModelCatalogs,
  SessionCreation,
  StartSessionCreationRequest,
  TmuxCreateResponse,
} from '@commando/tmux-create'
import { CURSOR_CLOUD_ENVIRONMENTS_ROUTE, type CursorCloudEnvironmentsResponse } from '@commando/cursor-cloud-agents'
import { MAX_NAMING_TIMEOUT_SECONDS, SESSION_NAMING_ROUTES, type SuggestSessionNameRequest, type SuggestSessionNameResponse } from '@commando/session-naming'
import { TMUX_CREATE_ROUTES, parseSessionCreation, parseTmuxCreateResponse, requireSessionAgentLaunch } from '@commando/tmux-create'

import type { PrDetail } from '../pane/prs'
import type { PrPreview } from '../pr/api'
import { authHeaders, daemonFetch, DaemonHttpError } from '../hosts/api'
import type { Host } from '../hosts/types'

/**
 * The owner-authenticated HTTP surfaces the Info sheet and the create flows
 * use. Shapes are copied from the daemon's own clients (`src/gitApi.ts`,
 * `src/prsApi.ts`, `src/paneScreenshotsApi.ts`) but trimmed to the fields the
 * phone renders, so a richer daemon response never breaks the app.
 */

export type GitChangedFile = {
  path: string
  status: string
  additions: number | null
  deletions: number | null
  binary: boolean
}

export type GitDiffSummary = {
  isRepo: boolean
  root?: string
  branch?: string
  pullRequest?: { number: number; title: string; url: string; isDraft: boolean }
  target?: string | null
  targetMode?: 'auto' | 'ref'
  baseCommit?: string
  additions?: number
  deletions?: number
  files?: GitChangedFile[]
}

export type GitFileDiff = { file: string; diff: string }

export type PanePrSummary = {
  repo: string
  number: number
  title: string
  url: string
  state: 'open' | 'merged' | 'closed'
  isDraft: boolean
  createdAt: string
  updatedAt: string
  /** The PR's full summary; daemons since pane PR previews send it. */
  preview?: PrPreview
}

export type PanePrList = {
  targetId: string
  totalCount: number
  pullRequests: PanePrSummary[]
  truncated: boolean
  fetchedAt: number
}

export type PaneScreenshotListing = PaneScreenshotFolder & { files: PaneScreenshotFile[] }

/** The fields of `GET /api/prs` the Info sheet joins onto a pane's PRs. */
export type PrListEntry = PrDetail & { title: string; url: string }

export type PrRepoList = { repo: string; pullRequests: PrListEntry[] }

async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const parsed: unknown = await response.json()
    const record = (parsed ?? {}) as { error?: unknown; message?: unknown }
    if (typeof record.error === 'string' && record.error) return record.error
    if (typeof record.message === 'string' && record.message) return record.message
  } catch {
    // Fall through: the daemon answered with something that is not JSON.
  }
  return fallback
}

async function json<T>(host: Host, path: string, fallback: string, timeoutMs?: number): Promise<T> {
  const response = await daemonFetch(host, path, timeoutMs === undefined ? {} : { timeoutMs })
  if (!response.ok) {
    throw new DaemonHttpError(response.status, await errorMessage(response, `${fallback} (${response.status})`))
  }
  return await response.json() as T
}

function query(params: Record<string, string | undefined>): string {
  const search = Object.entries(params)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
  return search.length ? `?${search.join('&')}` : ''
}

/** `GET /api/git/summary?paneId=…` — the diff the pane's checkout has against its target. */
export function fetchGitSummary(host: Host, paneId: string): Promise<GitDiffSummary> {
  return json<GitDiffSummary>(host, `/api/git/summary${query({ paneId })}`, 'Git summary failed', 15_000)
}

/** `GET /api/git/file-diff?paneId=…&file=…` — plain text, whatever engine the daemon picked. */
export function fetchFileDiff(host: Host, paneId: string, file: string): Promise<GitFileDiff> {
  return json<GitFileDiff>(
    host,
    `/api/git/file-diff${query({ paneId, file, display: 'inline', width: '120' })}`,
    'File diff failed',
    20_000,
  )
}

/** `GET /api/tmux/claude-profiles` — the Claude profiles (config folders) a chat can start with. */
export async function fetchClaudeProfiles(host: Host): Promise<ClaudeProfile[]> {
  const body = await json<{ profiles: ClaudeProfile[] }>(host, TMUX_CREATE_ROUTES.claudeProfiles, 'Profile lookup failed')
  return body.profiles
}

/** `GET /api/tmux/models` — each provider's model list, as the daemon last saw it in a chat. */
export async function fetchModelCatalogs(host: Host): Promise<ModelCatalogs> {
  const body = await json<{ catalogs?: ModelCatalogs }>(host, TMUX_CREATE_ROUTES.models, 'Model lookup failed')
  return body.catalogs ?? {}
}

/** `GET /api/cursor-cloud-environments` — the named environments a Cursor cloud chat can start in. */
export async function fetchCursorCloudEnvironments(host: Host, refresh: boolean): Promise<CursorCloudEnvironmentsResponse> {
  const body = await json<CursorCloudEnvironmentsResponse>(host, `${CURSOR_CLOUD_ENVIRONMENTS_ROUTE}${query({ refresh: refresh ? '1' : undefined })}`, 'Environment lookup failed', 20_000)
  if (!Array.isArray(body.environments)) throw new Error('Invalid environment response')
  return body
}

/** `GET /api/git/repo?path=…` — whether a directory is a checkout, and which one. */
export function fetchRepoInfo(host: Host, directory: string): Promise<GitRepoInfo> {
  return json<GitRepoInfo>(host, `/api/git/repo${query({ path: directory })}`, 'Repository probe failed')
}

/** `GET /api/prs/pane?paneId=…` — pull requests linked to the pane's target. */
export async function fetchPanePrs(host: Host, paneId: string, options: { background?: boolean } = {}): Promise<PanePrList> {
  const body = await json<{ list: PanePrList }>(host, `/api/prs/pane${query({ paneId, background: options.background ? '1' : undefined })}`, 'PR lookup failed', 20_000)
  return body.list
}

/**
 * `GET /api/prs?repo=…&state=open` — the fuller list, asked for only so the
 * checks, review decision and unresolved threads can be shown for a PR the
 * pane is already linked to.
 */
export async function fetchRepoPrs(host: Host, repo: string): Promise<PrRepoList> {
  const body = await json<{ list: PrRepoList }>(
    host,
    `/api/prs${query({ repo, state: 'open' })}`,
    'PR list failed',
    20_000,
  )
  return body.list
}

/** `GET /api/screenshots/:folderId` — every image in a registered folder. */
export async function fetchScreenshotFolder(host: Host, folderId: string): Promise<PaneScreenshotListing> {
  const body = await json<{ folder: PaneScreenshotListing }>(
    host,
    `/api/screenshots/${encodeURIComponent(folderId)}`,
    'Screenshot listing failed',
  )
  return body.folder
}

/**
 * Screenshot images are owner-authenticated like everything else, so a token
 * host has to send the bearer header with the image request. RN's `Image`
 * takes `headers` on its source for exactly this; cookie hosts send nothing
 * and rely on the native cookie jar.
 */
export function screenshotImageSource(
  host: Host,
  folderId: string,
  file: PaneScreenshotFile,
): { uri: string; headers?: Record<string, string> } {
  const uri = `${host.baseUrl}/screenshots/${encodeURIComponent(folderId)}/${encodeURIComponent(file.name)}?v=${encodeURIComponent(String(file.modifiedAt))}`
  const headers = authHeaders(host)
  return Object.keys(headers).length ? { uri, headers } : { uri }
}

async function post<T>(host: Host, path: string, body: unknown, fallback: string, timeoutMs = 20_000, signal?: AbortSignal): Promise<T> {
  const response = await daemonFetch(host, path, { method: 'POST', body, timeoutMs, ...(signal ? { signal } : {}) })
  if (!response.ok) {
    throw new DaemonHttpError(response.status, await errorMessage(response, `${fallback} (${response.status})`))
  }
  return await response.json().catch(() => ({})) as T
}

/** `POST /api/pane-management/panes/:paneId/run` — runs a command in the pane's directory. */
export function runInPane(host: Host, paneId: string, command: string): Promise<{ ok?: boolean }> {
  return post(
    host,
    `/api/pane-management/panes/${encodeURIComponent(paneId)}/run`,
    { command },
    'Launching the agent failed',
  )
}

/** `POST /api/session-names` — a name for the session from its opening prompt; null when no model gave one in time. */
export async function suggestSessionName(host: Host, input: SuggestSessionNameRequest, signal: AbortSignal): Promise<string | null> {
  // The daemon gives up first, after the wait chosen in Settings.
  const { name } = await post<Partial<SuggestSessionNameResponse>>(host, SESSION_NAMING_ROUTES.suggest, input, 'Naming the session failed', (MAX_NAMING_TIMEOUT_SECONDS + 5) * 1000, signal)
  return typeof name === 'string' && name ? name : null
}

/** A synchronous create waits for the whole worktree checkout, which takes minutes on a large repository. */
const SYNC_CREATE_TIMEOUT_MS = 10 * 60_000
/** The daemon answers once the slow part starts, but probing the repository and fetching come first. */
const START_CREATION_TIMEOUT_MS = 90_000

export async function createTmuxSession(host: Host, input: CreateTmuxSessionRequest): Promise<TmuxCreateResponse> {
  return requireSessionAgentLaunch(input, parseTmuxCreateResponse(await post(host, TMUX_CREATE_ROUTES.session, input, 'Creating the session failed', SYNC_CREATE_TIMEOUT_MS)))
}

/**
 * `POST /api/tmux/session-creations` — done when the daemon finished quickly, else still running
 * and reported over the socket's `session_creations`. A daemon without the route creates the
 * session synchronously instead, answered as an already-done creation.
 */
export async function startSessionCreation(host: Host, input: StartSessionCreationRequest): Promise<SessionCreation> {
  const startedAt = Date.now()
  try {
    const body = await post<{ creation?: unknown }>(host, TMUX_CREATE_ROUTES.sessionCreations, input, 'Creating the session failed', START_CREATION_TIMEOUT_MS)
    return parseSessionCreation(body.creation)
  } catch (error) {
    if (!(error instanceof DaemonHttpError && error.status === 404)) throw error
  }
  const result = await createTmuxSession(host, input)
  return { id: `sync-${startedAt}`, name: result.created.sessionName, cwd: input.cwd ?? '', stage: 'done', startedAt, result }
}

/** `POST /api/tmux/session-creations/:id/retry` — runs a failed creation again. */
export async function retrySessionCreation(host: Host, id: string): Promise<SessionCreation> {
  const body = await post<{ creation?: unknown }>(host, `${TMUX_CREATE_ROUTES.sessionCreations}/${encodeURIComponent(id)}/retry`, {}, 'Retrying the session failed')
  return parseSessionCreation(body.creation)
}

/** `DELETE /api/tmux/session-creations/:id` — forgets a failed or finished creation. */
export async function dismissSessionCreation(host: Host, id: string): Promise<void> {
  const response = await daemonFetch(host, `${TMUX_CREATE_ROUTES.sessionCreations}/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!response.ok) {
    throw new DaemonHttpError(response.status, await errorMessage(response, `Dismissing the session failed (${response.status})`))
  }
}

export function createTmuxWindow(host: Host, input: CreateTmuxWindowRequest): Promise<TmuxCreateResponse> {
  return post(host, TMUX_CREATE_ROUTES.window, input, 'Creating the window failed')
}

export function createTmuxPane(host: Host, input: CreateTmuxPaneRequest): Promise<TmuxCreateResponse> {
  return post(host, TMUX_CREATE_ROUTES.pane, input, 'Splitting the pane failed')
}
