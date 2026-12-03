import type { BoardGroup, BoardPlacement, BoardView } from '../shared/board'
import { fitCanvas, type CanvasBounds, type CanvasCamera } from './canvasCamera'

export type BoardEntry = BoardView['items'][number]
export const isBoardTile = (item: BoardEntry): boolean => ['canvas', 'slides', 'guide', 'redline', 'page'].includes(item.kind)
export const isBoardFile = (item: BoardEntry): boolean => ['screenshot', 'video', 'file'].includes(item.kind)
export const boardMatchesClosed = (item: BoardEntry, closedOnly: boolean): boolean => !closedOnly || (isBoardTile(item) && (item.state === 'closed' || item.state === 'snapshot'))

export function fitBoard(bounds: CanvasBounds, viewport: { w: number; h: number }): CanvasCamera {
  const camera = fitCanvas(bounds, viewport)
  return camera.scale <= 1 ? camera : { scale: 1, x: (viewport.w - bounds.w) / 2 - bounds.x, y: (viewport.h - bounds.h) / 2 - bounds.y }
}
export function storedBoardCamera(key: string): CanvasCamera | null {
  try {
    const camera = JSON.parse(sessionStorage.getItem(key) ?? 'null') as CanvasCamera | null
    return camera && [camera.x, camera.y, camera.scale].every((value) => typeof value === 'number' && Number.isFinite(value)) && camera.scale >= .1 && camera.scale <= 2 ? camera : null
  } catch { return null }
}
export const BOARD_CARD_SIZE = { w: 208, h: 158 }
export const BOARD_TYPES = [
  { id: 'pr', label: 'Pull requests', kinds: ['pr'] },
  { id: 'canvas', label: 'Canvases & redlines & guides', kinds: ['canvas', 'redline', 'guide'] },
  { id: 'slides', label: 'Slides & diagrams', kinds: ['slides', 'diagram'] },
  { id: 'media', label: 'Screenshots & video', kinds: ['screenshot', 'video'] },
  { id: 'link', label: 'Links', kinds: ['link', 'page'] },
  { id: 'file', label: 'Exports & files', kinds: ['file'] },
  { id: 'clip', label: 'Clippings', kinds: ['clip'] },
] as const
export type BoardType = typeof BOARD_TYPES[number]['id']
export function boardType(item: BoardEntry): BoardType {
  return BOARD_TYPES.find((type) => (type.kinds as readonly string[]).includes(item.kind))!.id
}
export function boardLod(scale: number): 'full' | 'thumbnail' | 'groups' {
  return scale >= 0.6 ? 'full' : scale >= 0.2 ? 'thumbnail' : 'groups'
}
/** Cull in world coordinates, retaining one viewport of overscan on every side. */
export function boardInViewport(box: CanvasBounds, camera: CanvasCamera, viewport: { w: number; h: number }, margin = 1): boolean {
  const left = (-camera.x - viewport.w * margin) / camera.scale
  const top = (-camera.y - viewport.h * margin) / camera.scale
  const right = (-camera.x + viewport.w * (1 + margin)) / camera.scale
  const bottom = (-camera.y + viewport.h * (1 + margin)) / camera.scale
  return box.x + box.w >= left && box.x <= right && box.y + box.h >= top && box.y <= bottom
}
export function boardWorldPoint(point: { x: number; y: number }, camera: CanvasCamera) {
  return { x: (point.x - camera.x) / camera.scale, y: (point.y - camera.y) / camera.scale }
}
export function boardGroupAt(groups: readonly BoardGroup[], point: { x: number; y: number }): BoardGroup | undefined {
  return [...groups].reverse().find((group) => point.x >= group.x && point.x <= group.x + group.w && point.y >= group.y && point.y <= group.y + group.h)
}
/** Mirror the server's append packing for the optimistic group drop; response is authoritative. */
export function boardPlaced(board: BoardView, key: string, placement: Partial<BoardPlacement>): BoardView {
  if (!placement.group) return { ...board, placements: { ...board.placements, [key]: { x: placement.x ?? 0, y: placement.y ?? 0, fixed: true } } }
  const group = board.groups.find((g) => g.id === placement.group)
  if (!group) return board
  const columns = Math.max(1, Math.floor((group.w - 24) / 220))
  const occupied = Object.entries(board.placements).filter(([k, p]) => k !== key && p.group === group.id).map(([, p]) => p)
  const cell = occupied.reduce((last, p) => Math.max(last, Math.ceil(Math.max(0, p.y - group.y - 40) / 170) * columns + Math.ceil(Math.max(0, p.x - group.x - 12) / 220) + 1), 0)
  const next = { group: group.id, x: group.x + 12 + (cell % columns) * 220, y: group.y + 40 + Math.floor(cell / columns) * 170 }
  return { ...board, placements: { ...board.placements, [key]: next }, groups: board.groups.map((g) => g.id === group.id ? { ...g, h: Math.max(g.h, next.y - g.y + 182) } : g) }
}
export function boardMatches(item: BoardEntry, query: string): boolean {
  return `${item.title}\n${item.caption ?? ''}\n${item.ref.url ?? ''}\n${item.preview?.title ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())
}

export function boardGroupSize(group: BoardGroup, placements: Record<string, BoardPlacement>) {
  const members = Object.values(placements).filter((p) => p.group === group.id)
  return { w: Math.max(244, ...members.map((p) => p.x - group.x + BOARD_CARD_SIZE.w + 12)), h: Math.max(100, ...members.map((p) => p.y - group.y + BOARD_CARD_SIZE.h + 12)) }
}
export function boardFreeGroup(boxes: readonly CanvasBounds[], centre: { x: number; y: number }, w = 464, h = 222): CanvasBounds {
  const origin = { x: Math.round((centre.x - w / 2) / 10) * 10, y: Math.round((centre.y - h / 2) / 10) * 10, w, h }
  const free = (box: CanvasBounds) => !boxes.some((b) => box.x < b.x + b.w + 20 && box.x + box.w + 20 > b.x && box.y < b.y + b.h + 20 && box.y + box.h + 20 > b.y)
  if (free(origin)) return origin
  for (let radius = 1; ; radius++) for (let y = -radius; y <= radius; y++) for (let x = -radius; x <= radius; x++) {
    if (Math.abs(x) !== radius && Math.abs(y) !== radius) continue
    const box = { ...origin, x: origin.x + x * (w + 30), y: origin.y + y * (h + 30) }
    if (free(box)) return box
  }
}
export function boardMarqueeKeys(placements: Record<string, BoardPlacement>, a: { x: number; y: number }, b: { x: number; y: number }): string[] {
  const left = Math.min(a.x, b.x), right = Math.max(a.x, b.x), top = Math.min(a.y, b.y), bottom = Math.max(a.y, b.y)
  return Object.entries(placements).filter(([, p]) => p.x < right && p.x + BOARD_CARD_SIZE.w > left && p.y < bottom && p.y + BOARD_CARD_SIZE.h > top).map(([key]) => key)
}
