import { File, GitPullRequest, Images, LayoutDashboard, Link, ListChecks, MonitorPlay, NotebookPen, Presentation, Shapes, StickyNote, Video } from 'lucide-react'
import { memo, useState, type PointerEvent } from 'react'
import { parseWorkLink, type BoardItemKind, type WorkLink } from '../shared/board'
import type { PanePrSummary } from './prsApi'
import { PrBadges } from './PrBadges'
import { isBoardFile, isBoardTile, type BoardEntry } from './BoardGeometry'

export const BOARD_STATE_LABELS = { open: 'Open', closed: 'Closed (revive)', snapshot: 'Snapshot', missing: 'Gone' }
const ICONS = { pr: GitPullRequest, canvas: LayoutDashboard, redline: NotebookPen, guide: ListChecks, slides: Presentation, diagram: Shapes, screenshot: Images, video: Video, link: Link, file: File, clip: StickyNote, page: MonitorPlay }
const KIND_LABELS: Record<BoardItemKind, string> = { pr: 'Pull request', canvas: 'Canvas', redline: 'Redline', guide: 'Guide', slides: 'Slides', diagram: 'Diagram', screenshot: 'Screenshot', video: 'Video', link: 'Link', file: 'File', clip: 'Clipping', page: 'Page' }
export const WORK_SERVICE_NAMES = { linear: 'Linear', figma: 'Figma', jira: 'Jira', 'github-issue': 'GitHub' }
export const boardWorkLink = (item: BoardEntry) => item.ref.url && ['link', 'page'].includes(item.kind) ? parseWorkLink(item.ref.url) : null
export const boardKindLabel = (item: BoardEntry) => `${WORK_SERVICE_NAMES[boardWorkLink(item)?.service as WorkLink['service']] || KIND_LABELS[item.kind]}${item.ref.engine ? ` · ${item.ref.engine === 'chromium' ? 'Chromium' : 'WebKit'}` : ''}`
export type BoardThumbUrl = (item: BoardEntry, size: 320 | 960, hash?: string) => string

export function BoardStateChip({ item }: { item: BoardEntry }) {
  const label = isBoardTile(item) ? BOARD_STATE_LABELS[item.state] : isBoardFile(item) && item.state === 'missing' ? 'Missing' : null
  return label ? <span className={`board-state state-${item.state}`}>{label}</span> : null
}

export function BoardClipText({ item, large = false }: { item: BoardEntry; large?: boolean }) {
  return <div className={`board-clip-text${large ? ' is-large' : ''}`} data-tone={item.tone ?? 'note'}>
    <blockquote>{item.caption?.trim() || item.title}</blockquote>
    <cite>{item.tone ?? 'note'} · {item.source === 'user' ? 'you' : item.source === 'agent' ? 'agent' : 'auto'} · {new Date(item.origin?.at ?? item.addedAt).toLocaleDateString()}{item.origin?.pageTitle && ` · from ${item.origin.pageTitle}`}</cite>
  </div>
}

export function BoardPreview({ item, thumbUrl, large = false, lowDetail = false }: { item: BoardEntry; thumbUrl: BoardThumbUrl; large?: boolean; lowDetail?: boolean }) {
  const [failed, setFailed] = useState('')
  const work = boardWorkLink(item)
  if (work) return <BoardWorkCard item={item} work={work} large={large} />
  const hasImage = Boolean(item.thumb || item.preview?.image)
  const src = hasImage ? thumbUrl(item, large ? 960 : 320) : undefined
  const favicon = !hasImage && ['link', 'page'].includes(item.kind) && item.preview?.favicon ? thumbUrl(item, 320, item.preview.favicon) : undefined
  const Icon = ICONS[item.kind]
  return <div className={`board-preview kind-${item.kind}${large ? ' is-large' : ''}`}>
    {src && src !== failed ? <img src={src} srcSet={hasImage && !lowDetail ? `${thumbUrl(item, 320)} 320w, ${thumbUrl(item, 960)} 960w` : undefined}
      sizes={large ? '960px' : '208px'} loading="lazy" decoding="async" alt="" onError={() => setFailed(src)} />
      : favicon && favicon !== failed ? <div className="board-favicon"><img src={favicon} loading="lazy" decoding="async" alt="" onError={() => setFailed(favicon)} /><span>{item.preview?.siteName || item.title}</span></div>
      : <div className="board-placeholder"><Icon aria-hidden="true" /><span>{KIND_LABELS[item.kind]}</span>
        {['canvas', 'diagram', 'guide', 'slides', 'redline'].includes(item.kind) && <div className="board-placeholder-shapes"><i /><i /><i /></div>}
      </div>}
    {item.kind === 'video' && <span className="board-video-play" aria-hidden="true">▶</span>}
  </div>
}

function BoardWorkCard({ item, work, large }: { item: BoardEntry; work: WorkLink; large: boolean }) {
  return <div className={`board-preview board-work-card service-${work.service}${large ? ' is-large' : ''}`}>
    <span className="board-work-service"><svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
      {work.service === 'linear' ? <><circle cx="12" cy="12" r="10" fill="currentColor" /><path d="m4 7 13 13M3 12l9 9M7 3l14 14" stroke="var(--board-work-cutout, #fff)" strokeWidth="2" /></>
        : work.service === 'figma' ? <><path d="M7 2h5v7H7a3.5 3.5 0 0 1 0-7" fill="#f24e1e"/><path d="M12 2h5a3.5 3.5 0 0 1 0 7h-5" fill="#ff7262"/><path d="M7 9h5v7H7a3.5 3.5 0 0 1 0-7" fill="#a259ff"/><circle cx="15.5" cy="12.5" r="3.5" fill="#1abcfe"/><path d="M7 16h5v3.5A3.5 3.5 0 1 1 7 16" fill="#0acf83"/></>
        : work.service === 'jira' ? <path d="M12 2 22 12 12 22 2 12Zm0 6-4 4 4 4 4-4Z" fill="currentColor" fillRule="evenodd"/>
        : <><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2"/><circle cx="12" cy="12" r="3" fill="currentColor"/></>}
    </svg><span>{WORK_SERVICE_NAMES[work.service]}</span></span>
    {work.id && <span className="board-work-id">{work.id}</span>}
    {large && <><strong>{work.title || item.title}</strong><small>{new URL(item.ref.url!).hostname}</small></>}
  </div>
}

export const BoardCard = memo(function BoardCard({ item, thumbUrl, onOpen, onPointerDown, lod = 'full', pr, compact = false }: {
  item: BoardEntry; thumbUrl: BoardThumbUrl; onOpen: (item: BoardEntry, trigger: HTMLElement) => void
  onPointerDown?: (event: PointerEvent<HTMLButtonElement>, item: BoardEntry) => void
  lod?: 'full' | 'thumbnail'; pr?: PanePrSummary; compact?: boolean
}) {
  const work = boardWorkLink(item)
  const title = pr?.title || item.title || item.preview?.title
  return <button type="button" className={`board-card${compact ? ' is-compact' : ''} kind-${item.kind} lod-${lod}`} data-board-key={item.key}
    aria-label={`Quick look: ${title}`} onClick={(event) => onOpen(item, event.currentTarget)} onPointerDown={(event) => onPointerDown?.(event, item)}>
    {item.kind === 'clip' ? <BoardClipText item={item} /> : <><div className="board-card-cover">
      <BoardPreview item={item} thumbUrl={thumbUrl} lowDetail={lod === 'thumbnail'} />
      {lod === 'full' && !work && <><span className="board-kind">{boardKindLabel(item)}</span><BoardStateChip item={item} /></>}
    </div>
    <span className="board-card-meta"><strong title={title}>{item.pinned && <span aria-label="Pinned">⌖ </span>}{item.ref.pr && `#${item.ref.pr.number} · `}{title}</strong>
      {lod === 'full' && <small>{work ? new URL(item.ref.url!).hostname : pr ? `${pr.isDraft ? 'Draft' : pr.state} · ${pr.repo}` : item.preview?.siteName || item.caption || item.preview?.description || item.ref.url || item.ref.path || item.source}</small>}
      {pr && lod === 'full' && !compact && <span className="board-pr-badges"><PrBadges pr={pr} number={pr.number} /></span>}
    </span></>}
  </button>
})
