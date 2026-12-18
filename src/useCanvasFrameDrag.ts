import { useEffect, useRef, type PointerEvent } from 'react'
import type { CanvasMove } from '../shared/canvas-manifest'
import { snapCanvasMove } from './canvasInteraction'

/** Drags a frame or note from where it is drawn. Cancelling previews `restore` (default: the start). */
export function useCanvasFrameDrag(preview: (move: CanvasMove | null) => void, persist: (move: CanvasMove) => Promise<unknown>, cancel: () => void) {
  const moved = useRef(false)
  const drag = useRef<{ pointerId: number; x: number; y: number; origin: CanvasMove; restore: CanvasMove; scale: number; move: CanvasMove | null } | null>(null)
  useEffect(() => () => { drag.current = null }, [])
  const finish = (event: PointerEvent<HTMLElement>, commit: boolean) => {
    const start = drag.current
    if (!start || start.pointerId !== event.pointerId) return
    drag.current = null
    if (commit && start.move) void persist(start.move)
    else if (start.move) { preview(start.restore); preview(null) }
  }
  return {
    wasDragged: () => moved.current,
    reset: () => { drag.current = null },
    start: (event: PointerEvent<HTMLElement>, origin: CanvasMove, scale: number, restore = origin) => {
      if (event.button !== 0) return
      moved.current = false
      event.stopPropagation(); event.preventDefault(); cancel()
      drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, origin: { id: origin.id, x: origin.x, y: origin.y }, restore, scale, move: null }
      event.currentTarget.setPointerCapture(event.pointerId)
    },
    move: (event: PointerEvent<HTMLElement>) => {
      const start = drag.current
      if (!start || start.pointerId !== event.pointerId) return
      const delta = { x: event.clientX - start.x, y: event.clientY - start.y }
      if (!start.move && Math.hypot(delta.x, delta.y) < 3) return
      moved.current = true
      start.move = { id: start.origin.id, ...snapCanvasMove(start.origin, delta, start.scale) }; preview(start.move)
    },
    end: (event: PointerEvent<HTMLElement>) => finish(event, true), cancel: (event: PointerEvent<HTMLElement>) => finish(event, false),
  }
}

/** Snap the translation once, preserving the exact spacing of every member. */
export function useCanvasSectionDrag(preview: (moves: CanvasMove[] | null) => void, persist: (moves: CanvasMove[]) => Promise<unknown>, cancel: () => void) {
  const originals = useRef<CanvasMove[]>([])
  const translate = (delta: CanvasMove) => originals.current.map(({ id, x, y }) => ({ id, x: x + delta.x, y: y + delta.y }))
  const drag = useCanvasFrameDrag((delta) => {
    preview(delta ? translate(delta) : null)
  }, (delta) => persist(translate(delta)), cancel)
  return {
    ...drag,
    start(event: PointerEvent<HTMLElement>, members: CanvasMove[], scale: number) {
      originals.current = members
      drag.start(event, { id: '', x: 0, y: 0 }, scale)
    },
  }
}
