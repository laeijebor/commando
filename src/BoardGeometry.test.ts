import { describe, expect, it } from 'vitest'
import type { BoardView } from '../shared/board'
import { boardGroupAt, boardInViewport, boardLod, boardMatches, boardPlaced, boardType, boardWorldPoint, fitBoard, boardMatchesClosed } from './BoardGeometry'

const board: BoardView = { targetId: 'target', rev: 1, groups: [{ id: 'spec', title: 'Spec', by: 'agent', x: 100, y: 100, w: 464, h: 180 }], items: [], placements: {}, links: [] }

describe('Board geometry and level of detail', () => {
  it('uses exact 20% and 60% boundaries', () => {
    expect([.1, .199, .2, .599, .6, 2].map(boardLod)).toEqual(['groups', 'groups', 'thumbnail', 'thumbnail', 'full', 'full'])
  })
  it('culls beyond one viewport margin, accounting for pan, scale, and card size', () => {
    const camera = { x: -100, y: -50, scale: .5 }, viewport = { w: 400, h: 300 }
    expect(boardInViewport({ x: 1700, y: 0, w: 200, h: 160 }, camera, viewport)).toBe(true)
    expect(boardInViewport({ x: 1801, y: 0, w: 200, h: 160 }, camera, viewport)).toBe(false)
    expect(boardInViewport({ x: -801, y: 0, w: 200, h: 160 }, camera, viewport)).toBe(false)
    expect(boardInViewport({ x: 0, y: 1301, w: 200, h: 160 }, camera, viewport)).toBe(false)
    expect(boardWorldPoint({ x: 50, y: 50 }, camera)).toEqual({ x: 300, y: 200 })
  })
  it('uses absolute placement coordinates and grows groups optimistically without overlaps', () => {
    const first = boardPlaced(board, 'a', { group: 'spec' })
    const second = boardPlaced(first, 'b', { group: 'spec' })
    const third = boardPlaced(second, 'c', { group: 'spec' })
    expect(first.placements.a).toEqual({ group: 'spec', x: 112, y: 140 })
    expect(second.placements.b).toEqual({ group: 'spec', x: 332, y: 140 })
    expect(third.placements.c).toEqual({ group: 'spec', x: 112, y: 310 })
    expect(third.groups[0].h).toBe(392)
    expect(board.placements).toEqual({})
    expect(boardPlaced(first, 'a', { x: 20, y: 30, fixed: true }).placements.a).toEqual({ x: 20, y: 30, fixed: true })
  })
  it('hit-tests overlapping groups in visual order and matches searchable metadata', () => {
    const overlapping = [...board.groups, { ...board.groups[0], id: 'front' }]
    expect(boardGroupAt(overlapping, { x: 120, y: 120 })?.id).toBe('front')
    expect(boardGroupAt(overlapping, { x: -1, y: 0 })).toBeUndefined()
    const item = { key: 'url:a', kind: 'page' as const, title: 'An artifact', caption: 'Design choice', ref: { url: 'https://example.com/docs' }, state: 'closed' as const, source: 'user' as const, addedAt: 1, updatedAt: 1 }
    expect(boardType(item)).toBe('link')
    expect(boardMatches(item, 'DESIGN')).toBe(true)
    expect(boardMatches(item, '/docs')).toBe(true)
    expect(boardMatches(item, 'unknown')).toBe(false)
  })
})


it('fits content without enlarging it beyond 100%', () => {
  expect(fitBoard({ x: 100, y: 200, w: 100, h: 100 }, { w: 800, h: 600 })).toEqual({ x: 250, y: 50, scale: 1 })
  expect(fitBoard({ x: 1000, y: 500, w: 1600, h: 800 }, { w: 800, h: 600 })).toEqual({ x: -446, y: -123, scale: .47 })
})
it('restricts Closed tiles to closed or snapshot tile kinds', () => {
  const item = { key: 'url:a', kind: 'canvas' as const, title: 'Canvas', ref: {}, state: 'open' as const, source: 'user' as const, addedAt: 1, updatedAt: 1 }
  for (const state of ['open', 'closed', 'snapshot', 'missing'] as const) {
    for (const kind of ['canvas', 'slides', 'guide', 'redline', 'page'] as const) {
      expect(boardMatchesClosed({ ...item, kind, state }, true)).toBe(state === 'closed' || state === 'snapshot')
      expect(boardMatchesClosed({ ...item, kind, state }, false)).toBe(true)
    }
    for (const kind of ['link', 'clip', 'pr', 'file', 'video', 'screenshot', 'diagram'] as const) {
      expect(boardMatchesClosed({ ...item, kind, state }, true)).toBe(false)
      expect(boardMatchesClosed({ ...item, kind, state }, false)).toBe(true)
    }
  }
})

it('finds nearby free group space, fits all members and intersects marquee selections', async () => {
  const { boardFreeGroup, boardGroupSize, boardMarqueeKeys } = await import('./BoardGeometry')
  const group = { id: 'g', title: 'G', by: 'user' as const, x: 100, y: 100, w: 464, h: 222 }
  const free = boardFreeGroup([group], { x: 332, y: 211 })
  expect(free.x + free.w + 20 <= group.x || free.x >= group.x + group.w + 20 || free.y + free.h + 20 <= group.y || free.y >= group.y + group.h + 20).toBe(true)
  const placements = { a: { x: 112, y: 140, group: 'g', fixed: true }, b: { x: 332, y: 310, group: 'g' }, c: { x: 2000, y: 1000 } }
  expect(boardGroupSize(group, placements)).toEqual({ w: 452, h: 380 })
  expect(boardMarqueeKeys(placements, { x: 400, y: 400 }, { x: 100, y: 100 })).toEqual(['a', 'b'])
})
