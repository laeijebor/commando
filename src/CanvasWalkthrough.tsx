import { ChevronLeft, ChevronRight, Play, X } from 'lucide-react'
import { useState } from 'react'
import type { CanvasBounds } from './canvasCamera'
import type { CanvasFrame } from '../shared/canvas-manifest'
import type { CanvasSectionBox } from './CanvasArrows'

export type Stop = { id: string; title: string; bounds: CanvasBounds }

/** Walk sections in manifest order, then any ungrouped frames on this page.
 * Keep ids, not indices or old geometry, through live manifest edits. */
export function useCanvasWalkthrough(boxes: CanvasSectionBox[], frames: CanvasFrame[], visit: (bounds?: CanvasBounds) => void) {
  const [focus, setFocus] = useState<{ id: string; detail?: string } | null>(null)
  const grouped = new Set(boxes.flatMap(({ section }) => section.frames))
  const stops: Stop[] = [
    ...boxes.map(({ section, bounds }) => ({ id: section.id, title: section.title, bounds })),
    ...frames.filter((frame) => !grouped.has(frame.id)).map((frame) => ({ ...frame, bounds: frame })),
  ]
  const index = stops.findIndex((stop) => stop.id === focus?.id)
  const active = stops[index]
  const detail = frames.find((f) => f.id === focus?.detail)
  const go = (stop?: Stop, child?: CanvasFrame) => {
    setFocus(stop ? { id: stop.id, detail: child?.id } : null)
    visit(child ?? stop?.bounds)
  }
  const section = (id: string) => go(stops.find((stop) => stop.id === id))
  const frame = (f: CanvasFrame) => {
    const parent = boxes.find(({ section }) => section.frames.includes(f.id))
    const target = stops.find((stop) => stop.id === (parent?.section.id ?? f.id))
    go(target, parent && target === active && detail !== f ? f : undefined)
  }
  return {
    stops, index, active, detail, section, frame, clear: () => setFocus(null),
    back: () => go(detail ? active : undefined),
    step: (by: number) => go(stops[index + by]),
    finish: () => go(),
  }
}

export function CanvasWalkthrough({ tour }: { tour: ReturnType<typeof useCanvasWalkthrough> }) {
  if (!tour.stops.length) return null
  if (!tour.active) return <button type="button" className="canvas-walk" aria-label="Walk through" title="Walk through" onClick={() => tour.step(1)}>
    <Play size={15} /><span>Walk through</span>
  </button>
  return <>
    <button type="button" aria-label="Previous section" title="Previous (←)" onClick={() => tour.step(-1)}><ChevronLeft /></button>
    <span className="canvas-step" aria-live="polite">{tour.index + 1} / {tour.stops.length} <b>{tour.detail?.title ?? tour.active.title}</b></span>
    <button type="button" aria-label="Next section" title="Next (→)" onClick={() => tour.step(1)}><ChevronRight /></button>
    <button type="button" aria-label="End walkthrough" title="Back to board" onClick={tour.finish}><X /></button>
  </>
}
