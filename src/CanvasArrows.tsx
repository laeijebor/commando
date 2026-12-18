import type { CanvasSection } from '../shared/canvas-manifest'
import type { CanvasBounds } from './canvasCamera'

export type CanvasSectionBox = { section: CanvasSection; bounds: CanvasBounds }

// Connect facing edges. Offset the endpoints towards one another so that two
// inputs above and below the destination don't converge on the same point.
export function sectionArrow(from: CanvasBounds, to: CanvasBounds) {
  const dx = to.x + to.w / 2 - from.x - from.w / 2
  const dy = to.y + to.h / 2 - from.y - from.h / 2
  const gapX = Math.abs(dx) - (from.w + to.w) / 2
  const gapY = Math.abs(dy) - (from.h + to.h) / 2
  const gap = Math.max(gapX, gapY)
  if (gap <= 0) return null
  const horizontal = gapX >= gapY
  const dir = Math.sign(horizontal ? dx : dy)
  const shift = (length: number, offset: number) => Math.max(-length / 4, Math.min(length / 4, offset / 3))
  const pad = Math.min(24, gap / 8)
  const port = (box: CanvasBounds, side: number) => {
    const x = box.x + box.w / 2, y = box.y + box.h / 2
    return horizontal
      ? [x + side * dir * (box.w / 2 + pad), y + shift(box.h, side * dy)]
      : [y + side * dir * (box.h / 2 + pad), x + shift(box.w, side * dx)]
  }
  const [a, b] = port(from, 1), [c, d] = port(to, -1)
  const point = (u: number, v: number) => horizontal ? u + ' ' + v : v + ' ' + u
  const mid = (a + c) / 2, head = Math.min(gap / 4, 72), tip = c - head * dir
  return 'M' + point(a, b) + ' C' + point(mid, b) + ' ' + point(mid, d) + ' ' + point(c, d)
    + ' M' + point(tip, d - head * .66) + ' L' + point(c, d) + ' ' + point(tip, d + head * .66)
}

export function CanvasArrows({ boxes }: { boxes: CanvasSectionBox[] }) {
  const targets = new Map(boxes.map(({ section, bounds }) => [section.id, bounds]))
  return <svg className="canvas-arrows" aria-hidden="true">
    {boxes.map(({ section, bounds }) => section.linksTo?.map((id) => {
      const target = targets.get(id)
      const path = target && sectionArrow(bounds, target)
      return path ? <path key={id} d={path} /> : null
    }))}
  </svg>
}
