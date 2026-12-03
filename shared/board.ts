import type { AgentSessionRef, WebPaneEngine } from './protocol.js'

export type BoardItemKind = 'pr' | 'canvas' | 'redline' | 'slides' | 'guide' | 'page' | 'diagram' | 'screenshot' | 'video' | 'link' | 'file' | 'clip'
export type BoardItemSource = 'auto' | 'agent' | 'user'
/** For non-tile kinds, 'open' means available: links, clips and PRs always are;
 * file-backed items are available while ref.path exists. Tile kinds retain tab/snapshot state. */
export type BoardItemState = 'open' | 'closed' | 'snapshot' | 'missing'
export type BoardItem = {
  key: string
  kind: BoardItemKind
  title: string
  source: BoardItemSource
  ref: { service?: WorkLink['service']; headRefName?: string; bodyExcerpt?: string; autoPlace?: false; engine?: WebPaneEngine; url?: string; path?: string; artifactId?: string; manifest?: string; file?: string; webPaneId?: string; snapshotId?: string; snapshotAt?: number; pr?: { repo: string; number: number } }
  origin?: { at: number; agentSession?: AgentSessionRef; prompt?: string; messageId?: string; conversation?: string; pageTitle?: string }
  caption?: string
  tone?: 'decision' | 'gotcha' | 'note'
  pinned?: boolean
  thumb?: { hash: string; w: number; h: number }
  /** image/favicon are local SHA-256 thumbnail hashes, served at /api/boards/thumbs/:hash/:width (320 or 960). */
  preview?: { title?: string; description?: string; siteName?: string; image?: string; favicon?: string }
  closedAt?: number
  addedAt: number
  updatedAt: number
}
export type BoardGroup = { id: string; title: string; tone?: 'accent' | 'blue' | 'green' | 'amber' | 'pink' | 'teal'; x: number; y: number; w: number; h: number; by: BoardItemSource }
export type BoardPlacement = { group?: string; x: number; y: number; fixed?: boolean; source?: BoardItemSource; caption?: string }
export type BoardLink = { id: string; from: string; to: string; label?: string; by?: BoardItemSource; fixed?: boolean }
export type Board = { targetId: string; rev: number; items: BoardItem[]; groups: BoardGroup[]; placements: Record<string, BoardPlacement>; links: BoardLink[] }
export type BoardTidyScope = 'unplaced' | 'all'
export type BoardTidySession = {
  id: string; scope: BoardTidyScope; status: 'queued' | 'running' | 'done' | 'stopped' | 'expired'
  requestedAt: number; startedAt?: number; finishedAt?: number; summary?: string; undone?: boolean
  userChangesSince: number
  before: Board
}
export type BoardTidyView = Omit<BoardTidySession, 'before'> & { undoAvailable: boolean }
export type BoardView = Omit<Board, 'items'> & { items: (BoardItem & { state: BoardItemState })[]; tidy?: BoardTidyView; tidyAgent?: { provider: string; working: boolean } }

export const BOARD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const BOARD_ARTIFACT_ID = /^[0-9a-f]{16}$/
export const BOARD_SNAPSHOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const BOARD_ITEM_KEY = /^(?:canvas|guide|redline|page|pr|url|file|clip):[^\u0000-\u001f\u007f]{1,8192}$/
export const BOARD_ITEM_KINDS: readonly BoardItemKind[] = ['pr', 'canvas', 'redline', 'slides', 'guide', 'page', 'diagram', 'screenshot', 'video', 'link', 'file', 'clip']

export function normalizeBoardUrl(value: string): string {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('URL must use http(s) without credentials')
  url.hostname = url.hostname.toLowerCase()
  for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key) || /^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key)
  url.searchParams.sort()
  if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '')
  if (!url.hash.startsWith('#/')) url.hash = ''
  return url.href
}

// Callers canonicalize filesystem paths with realpath before building identities.
export const boardItemKeyForCanvas = (realDir: string, manifest = 'canvas.json') => `canvas:${realDir}#${manifest}`
export const boardItemKeyForGuide = (realDir: string, file: string) => `guide:${realDir}#${file}`
export const boardItemKeyForRedline = (url: string) => `redline:${normalizeBoardUrl(url)}`
export const boardItemKeyForPage = (url: string) => `page:${normalizeBoardUrl(url)}`
export const boardItemKeyForUrl = (url: string) => `url:${normalizeBoardUrl(url)}`
export const boardItemKeyForFile = (realPath: string) => `file:${realPath}`
export const boardItemKeyForPr = (repo: string, number: number) => `pr:${repo.toLowerCase()}#${number}`
export const boardItemKeyForClip = (id: string) => `clip:${id}`

/** Shared identity for PR URLs captured by chat, hooks or the Board CLI. */
export function boardPrRefForUrl(value: string): { repo: string; number: number } | undefined {
  let url: URL
  try { url = new URL(normalizeBoardUrl(value)) } catch { return }
  if (url.hostname !== 'github.com') return
  const match = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(url.pathname)
  const number = match ? Number(match[3]) : 0
  if (match && Number.isSafeInteger(number) && number > 0) return { repo: `${match[1]}/${match[2]}`, number }
}

export type WorkLink = { service: 'linear' | 'figma' | 'jira' | 'github-issue'; id?: string; title?: string; node?: string }
function workName(value: string): string | undefined {
  try {
    const title = decodeURIComponent(value).replace(/-/g, ' ')
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
      .replace(/\s+/g, ' ').trim().slice(0, 400).trim()
    return title || undefined
  } catch { return undefined }
}
/** Recognize work references without contacting the service. */
export function parseWorkLink(value: string): WorkLink | null {
  try {
    const url = new URL(normalizeBoardUrl(value)), path = url.pathname
    if (url.hostname === 'linear.app') {
      const m = /^\/[^/]+\/issue\/([a-z][a-z0-9]*-\d+)(?:\/([^/]+))?$/i.exec(path)
      if (m) { const title = m[2] && workName(m[2]); return { service: 'linear', id: m[1].toUpperCase(), ...(title ? { title: title[0].toUpperCase() + title.slice(1) } : {}) } }
    }
    if (['figma.com', 'www.figma.com'].includes(url.hostname)) {
      const m = /^\/design\/[^/]+\/branch\/[^/]+(?:\/([^/]+))?$/.exec(path) ?? /^\/(?:file|design|proto|board|slides)\/[^/]+(?:\/([^/]+))?$/.exec(path)
      if (m) return { service: 'figma', title: (m[1] && workName(m[1])) || url.hostname, ...(url.searchParams.get('node-id') ? { node: url.searchParams.get('node-id')! } : {}) }
    }
    if (url.hostname.endsWith('.atlassian.net')) {
      const id = url.searchParams.get('selectedIssue') ?? /^\/browse\/([^/]+)$/.exec(path)?.[1] ?? /^\/jira\/(?:.*\/)?issues\/([^/]+)$/.exec(path)?.[1]
      if (id && /^[a-z][a-z0-9]*-\d+$/i.test(id)) return { service: 'jira', id: id.toUpperCase() }
    }
    if (url.hostname === 'github.com') {
      const m = /^\/[^/]+\/[^/]+\/issues\/([1-9]\d*)$/.exec(path)
      if (m) return { service: 'github-issue', id: `#${m[1]}` }
    }
  } catch { /* Invalid URL or malformed name encoding. */ }
  return null
}
export function workLinkTitle(link: WorkLink): string | undefined {
  return link.id && link.title ? `${link.id} · ${link.title}` : link.title || link.id
}
/** Login pages are never useful as previews, including non-ticket paths on work hosts. */
export function isBoardSignInUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase()
    return ['linear.app', 'figma.com', 'atlassian.net', 'notion.so', 'notion.site', 'slack.com', 'miro.com', 'asana.com', 'clickup.com', 'trello.com'].some((h) => host === h || host.endsWith(`.${h}`))
  } catch { return false }
}

/** Prompt harvesting allows work hosts, and only issue routes on GitHub. */
export function isBoardWorkUrl(value: string): boolean {
  try {
    const url = new URL(normalizeBoardUrl(value))
    return ['linear.app', 'figma.com', 'www.figma.com'].includes(url.hostname) || url.hostname.endsWith('.atlassian.net') || parseWorkLink(value)?.service === 'github-issue'
  } catch { return false }
}
