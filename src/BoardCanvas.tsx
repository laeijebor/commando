import type { BoardsApiClient } from './boardsApi'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import type { BoardGroup, BoardPlacement, BoardView } from '../shared/board'
import type { PanePrSummary } from './prsApi'
import { canvasTransform, createCanvasCameraStore, unionCanvasBounds, zoomAt, type CanvasCamera } from './canvasCamera'
import { canvasGestureStep, snapCanvasMove } from './canvasInteraction'
import { canvasConnector } from './canvasGeometry'
import { BOARD_CARD_SIZE, boardNewGroup, boardRevealGroup, boardGroupSize, boardMarqueeKeys, boardGroupAt, boardInViewport, boardLod, boardWorldPoint, fitBoard, storedBoardCamera, type BoardEntry } from './BoardGeometry'
import { BoardCard, type BoardThumbUrl } from './BoardCards'

type Drag = { id: number; key?: string; start: { x: number; y: number }; origin: { x: number; y: number }; camera: CanvasCamera; moved: boolean }

export function BoardCanvas({ board, items, thumbUrl, prs, pending, onOpen, onPlace, cameraKey, api, targetId = '', onMutate, newGroupRequest = 0 }: {
  api?: BoardsApiClient; targetId?: string; onMutate?: (request: () => Promise<unknown>) => Promise<boolean>; newGroupRequest?: number
  board: BoardView; items: BoardEntry[]; thumbUrl: BoardThumbUrl; prs: ReadonlyMap<string, PanePrSummary>; pending: boolean; cameraKey: string
  onOpen: (item: BoardEntry, trigger: HTMLElement) => void; onPlace: (key: string, placement: Partial<BoardPlacement>) => void
}) {
  const [menu, setMenu] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null)
  const renameInput = useRef<HTMLInputElement>(null)
  const deletePanel = useRef<HTMLDivElement>(null)
  const cancelDeleteButton = useRef<HTMLButtonElement>(null)
  const groupMenuButtons = useRef(new Map<string, HTMLButtonElement>())
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [captioning, setCaptioning] = useState(false)
  const [caption, setCaption] = useState('')
  const [selectedLink, setSelectedLink] = useState<string | null>(null)
  const [editingLink, setEditingLink] = useState<string | null>(null)
  const [linkLabel, setLinkLabel] = useState('')
  const [arrowFrom, setArrowFrom] = useState<string | null>(null)
  const [arrowPoint, setArrowPoint] = useState<{ x: number; y: number } | null>(null)
  const arrowDrag = useRef(false)
  const groupDrag = useRef<{ group: BoardGroup; start: { x: number; y: number }; resize: boolean } | null>(null)
  const [groupPreview, setGroupPreview] = useState<BoardGroup | null>(null)
  const marquee = useRef<{ start: { x: number; y: number }; before: Set<string> } | null>(null)
  const [marqueeBox, setMarqueeBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const [dropping, setDropping] = useState(false)
  const mutate = (request: () => Promise<unknown>) => onMutate?.(request) ?? Promise.resolve(false)
  const rename = (group: BoardGroup) => { setMenu(null); setRenameText(group.title); setRenaming(group.id) }
  const saveRename = () => {
    const id = renaming; setRenaming(null)
    if (id && renameText.trim() && api) void mutate(() => api.group(targetId, { title: renameText.trim() }, id))
  }
  const bulk = (action: { group?: string; caption?: string; pinned?: boolean; remove?: boolean }) => {
    if (api) void mutate(() => api.bulk(targetId, [...selected], action)).then((ok) => { if (ok) setSelected(new Set()) })
  }
  const [savedCamera] = useState(() => storedBoardCamera(cameraKey))
  const cameraReady = useRef(savedCamera !== null)
  const [store] = useState(() => createCanvasCameraStore(savedCamera ?? { x: 24, y: 24, scale: 1 }))
  const stage = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const world = useRef<HTMLDivElement>(null)
  const zoomLabel = useRef<HTMLOutputElement>(null)
  const drag = useRef<Drag | null>(null)
  const suppressClick = useRef(false)
  const [preview, setPreview] = useState<{ key: string; x: number; y: number } | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [drawCamera, setDrawCamera] = useState(store.get)
  const arrowId = `board-arrow-${useId().replace(/:/g, '')}`
  const lod = boardLod(drawCamera.scale)
  const displayedKeys = useMemo(() => new Set(items.map((item) => item.key)), [items])
  const placed = useMemo(() => items.filter((item) => board.placements[item.key]), [board.placements, items])
  const unplaced = useMemo(() => items.filter((item) => !board.placements[item.key]).sort((a, b) => b.addedAt - a.addedAt), [board.placements, items])
  // Search affects cards, but fitting always includes the whole board.
  const boxes = useMemo(() => [...board.groups, ...board.items.filter((item) => board.placements[item.key]).map((item) => ({ ...board.placements[item.key], ...BOARD_CARD_SIZE }))], [board.groups, board.items, board.placements])
  const addGroup = async (keys?: string[]) => {
    if (!api || pending) return
    // Read the canvas itself now: its width excludes the Unplaced column and can
    // change before ResizeObserver publishes the next cached measurement.
    const rect = viewport.current?.getBoundingClientRect()
    const viewSize = rect?.width && rect.height ? { w: rect.width, h: rect.height } : size
    if (!viewSize.w || !viewSize.h) return
    const id = crypto.randomUUID(), patch = { id, title: 'New group', ...boardNewGroup(boxes, store.get(), viewSize) }
    if (await mutate(() => keys?.length ? api.bulk(targetId, keys, { newGroup: patch }) : api.group(targetId, patch))) {
      setRenaming(id); setRenameText('New group')
      if (keys?.length) setSelected(new Set())
    }
  }
  const lastGroupRequest = useRef(newGroupRequest)
  useEffect(() => {
    if (lastGroupRequest.current === newGroupRequest) return
    lastGroupRequest.current = newGroupRequest
    void addGroup()
  }, [newGroupRequest])

  useLayoutEffect(() => {
    const group = board.groups.find((g) => g.id === renaming), rect = viewport.current?.getBoundingClientRect()
    if (!group || !rect?.width || !rect.height) return
    const camera = boardRevealGroup(group, store.get(), { w: rect.width, h: rect.height })
    store.set(camera); setDrawCamera(camera)
    if (renameInput.current && document.activeElement !== renameInput.current) {
      renameInput.current.focus({ preventScroll: true })
      renameInput.current.select()
    }
  }, [renaming, board.groups, store])

  useLayoutEffect(() => {
    if (!deleting) return
    const trigger = groupMenuButtons.current.get(deleting)
    const cancel = () => setDeleting(null)
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel() }
    }
    const outside = (event: Event) => {
      if (event.target instanceof Node && !deletePanel.current?.contains(event.target)) cancel()
    }
    cancelDeleteButton.current?.focus({ preventScroll: true })
    window.addEventListener('keydown', keydown, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('click', outside, true)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('click', outside, true)
      if (trigger?.isConnected) trigger.focus({ preventScroll: true })
      else stage.current?.focus({ preventScroll: true })
    }
  }, [deleting])

  useLayoutEffect(() => {
    let settle = 0
    let previousLod = boardLod(store.get().scale)
    const update = (changed = false) => {
      const camera = store.get()
      if (changed) cameraReady.current = true
      if (world.current) world.current.style.transform = canvasTransform(camera)
      if (zoomLabel.current) zoomLabel.current.textContent = `${Math.round(camera.scale * 100)}%`
      if (cameraReady.current) {
        try { sessionStorage.setItem(cameraKey, JSON.stringify(camera)) } catch { /* Camera still works in memory. */ }
      }
      // Transform every frame; throttle React culling while the screen of overscan covers movement.
      if (previousLod !== boardLod(camera.scale)) setDrawCamera(camera)
      previousLod = boardLod(camera.scale)
      if (!settle) settle = window.setTimeout(() => { settle = 0; setDrawCamera(store.get()) }, 100)
    }
    update()
    const stop = store.subscribe(() => update(true))
    return () => { stop(); window.clearTimeout(settle) }
  }, [store, cameraKey])
  useLayoutEffect(() => {
    const node = viewport.current
    if (!node) return
    const update = () => {
      const rect = node.getBoundingClientRect()
      if (rect.width && rect.height) setSize({ w: rect.width, h: rect.height })
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update); observer.observe(node)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (cameraReady.current || !size.w || !size.h || !boxes.length) return
    cameraReady.current = true
    const camera = fitBoard(unionCanvasBounds(boxes), size)
    store.set(camera)
    try { sessionStorage.setItem(cameraKey, JSON.stringify(camera)) } catch { /* Camera still works in memory. */ }
    setDrawCamera(camera)
  }, [boxes, size, store, cameraKey])
  useEffect(() => {
    const node = viewport.current
    if (!node) return
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      if (event.ctrlKey || event.metaKey) {
        const rect = node.getBoundingClientRect()
        store.set((camera) => zoomAt(camera, Math.exp(-event.deltaY * 0.01), { x: event.clientX - rect.left, y: event.clientY - rect.top }))
      } else {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1
        store.set((camera) => ({ ...camera, x: camera.x - event.deltaX * unit, y: camera.y - event.deltaY * unit }))
      }
    }
    type GestureEvent = Event & { scale: number; clientX: number; clientY: number }
    let previousScale = 1
    const start = (event: Event) => { event.preventDefault(); previousScale = 1 }
    const pinch = (event: Event) => {
      event.preventDefault()
      const gesture = event as GestureEvent, factor = canvasGestureStep(previousScale, gesture.scale)
      if (!factor) return
      previousScale = gesture.scale
      const rect = node.getBoundingClientRect()
      store.set((camera) => zoomAt(camera, factor, { x: gesture.clientX - rect.left, y: gesture.clientY - rect.top }))
    }
    node.addEventListener('wheel', wheel, { passive: false })
    node.addEventListener('gesturestart', start, { passive: false }); node.addEventListener('gesturechange', pinch, { passive: false })
    return () => { node.removeEventListener('wheel', wheel); node.removeEventListener('gesturestart', start); node.removeEventListener('gesturechange', pinch) }
  }, [store])
  const pointAt = (event: { clientX: number; clientY: number }) => {
    const rect = viewport.current!.getBoundingClientRect()
    return boardWorldPoint({ x: event.clientX - rect.left, y: event.clientY - rect.top }, store.get())
  }
  const start = (event: ReactPointerEvent<HTMLElement>, item?: BoardEntry) => {
    if (event.button !== 0 || (item && pending)) return
    if (!item && (event.target as Element).closest('[data-board-arrow], button, input, select, .board-inbox, .board-group header, .board-edit-menu')) return
    if (arrowFrom) { completeArrow(item?.key ?? boardGroupAt(board.groups, pointAt(event))?.id); event.stopPropagation(); return }
    if (item && event.shiftKey) {
      event.stopPropagation(); stage.current?.focus({ preventScroll: true }); suppressClick.current = true
      setSelected((before) => { const next = new Set(before); if (next.has(item.key)) next.delete(item.key); else next.add(item.key); return next }); return
    }
    if (!item && event.shiftKey) {
      event.stopPropagation(); marquee.current = { start: pointAt(event), before: selected }; event.currentTarget.setPointerCapture(event.pointerId); return
    }
    event.stopPropagation(); stage.current?.focus({ preventScroll: true })
    const camera = store.get(), point = pointAt(event)
    drag.current = { id: event.pointerId, key: item?.key, start: { x: event.clientX, y: event.clientY }, origin: item ? board.placements[item.key] ?? point : point, camera, moved: false }
    suppressClick.current = false
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const completeArrow = (to?: string) => {
    if (to && arrowFrom && to !== arrowFrom && api) void mutate(() => api.link(targetId, arrowFrom, to))
    setArrowFrom(null); setArrowPoint(null); arrowDrag.current = false
  }
  const targetAt = (point: { x: number; y: number }) => [...Object.entries(board.placements)].reverse().find(([, p]) => point.x >= p.x && point.x <= p.x + BOARD_CARD_SIZE.w && point.y >= p.y && point.y <= p.y + BOARD_CARD_SIZE.h)?.[0] ?? boardGroupAt(board.groups, point)?.id
  const beginGroup = (event: ReactPointerEvent<HTMLElement>, group: BoardGroup, resize = false) => {
    if (event.button !== 0 || pending || (event.target as HTMLElement).closest('button, input')) return
    event.stopPropagation()
    if (arrowFrom) { completeArrow(group.id); return }
    groupDrag.current = { group, start: pointAt(event), resize }; event.currentTarget.setPointerCapture(event.pointerId)
  }
  const resizedGroup = (event: { clientX: number; clientY: number }) => {
    const current = groupDrag.current!, point = pointAt(event), dx = Math.round((point.x - current.start.x) / 10) * 10, dy = Math.round((point.y - current.start.y) / 10) * 10
    const min = boardGroupSize(current.group, board.placements)
    return current.resize ? { ...current.group, w: Math.max(Math.ceil(min.w / 10) * 10, Math.round((current.group.w + dx) / 10) * 10), h: Math.max(Math.ceil(min.h / 10) * 10, Math.round((current.group.h + dy) / 10) * 10) } : { ...current.group, x: current.group.x + dx, y: current.group.y + dy }
  }
  const port = (id: string) => <button type="button" className="board-arrow-port" data-board-arrow={id} aria-label={`Draw arrow from ${id}`} disabled={pending} onPointerDown={(event) => {
    event.stopPropagation(); event.preventDefault(); setArrowFrom(id); setArrowPoint(pointAt(event)); arrowDrag.current = true; event.currentTarget.setPointerCapture(event.pointerId)
  }} />
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (arrowFrom) { setArrowPoint(pointAt(event)); return }
    if (groupDrag.current) { setGroupPreview(resizedGroup(event)); return }
    if (marquee.current) {
      const a = marquee.current.start, b = pointAt(event)
      setMarqueeBox({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) })
      setSelected(new Set([...[...marquee.current.before].filter((key) => displayedKeys.has(key)), ...boardMarqueeKeys(board.placements, a, b).filter((key) => displayedKeys.has(key))])); suppressClick.current = true; return
    }
    const current = drag.current
    if (!current || current.id !== event.pointerId) return
    const delta = { x: event.clientX - current.start.x, y: event.clientY - current.start.y }
    if (!current.moved && Math.hypot(delta.x, delta.y) < 4) return
    current.moved = true; suppressClick.current = true
    if (current.key) {
      const position = board.placements[current.key] ? snapCanvasMove(current.origin, delta, store.get().scale) : snapCanvasMove(pointAt(event), { x: 0, y: 0 }, 1)
      setPreview({ key: current.key, ...position })
    } else store.set({ ...current.camera, x: current.camera.x + delta.x, y: current.camera.y + delta.y })
  }
  const finish = (event: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    if (arrowDrag.current) { if (commit) completeArrow(targetAt(pointAt(event))); else completeArrow(); return }
    if (marquee.current) { marquee.current = null; setMarqueeBox(null); return }
    if (groupDrag.current) {
      const g = resizedGroup(event); groupDrag.current = null; setGroupPreview(null)
      if (commit && api) void mutate(() => api.group(targetId, { x: g.x, y: g.y, w: g.w, h: g.h }, g.id))
      return
    }
    const current = drag.current
    if (!current || current.id !== event.pointerId) return
    drag.current = null
    if (stage.current?.hasPointerCapture(event.pointerId)) stage.current.releasePointerCapture(event.pointerId)
    if (commit && current.moved && current.key) {
      const rect = viewport.current!.getBoundingClientRect()
      if (event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom) {
        const point = pointAt(event), group = boardGroupAt(board.groups, point)
        const position = board.placements[current.key]
          ? snapCanvasMove(current.origin, { x: event.clientX - current.start.x, y: event.clientY - current.start.y }, store.get().scale)
          : snapCanvasMove(point, { x: 0, y: 0 }, 1)
        onPlace(current.key, group ? { group: group.id } : { ...position, fixed: true })
      }
    }
    setPreview(null)
  }
  const open = (item: BoardEntry, trigger: HTMLElement) => { if (!suppressClick.current) onOpen(item, trigger) }
  const card = (item: BoardEntry, compact = false) => <BoardCard item={item} thumbUrl={thumbUrl} onOpen={open} compact={compact}
    onPointerDown={(event, entry) => start(event, entry)} lod={lod === 'full' ? 'full' : 'thumbnail'} pr={prs.get(item.key)} />
  const shownPlacement = (key: string) => {
    const p = preview?.key === key ? preview : board.placements[key], original = board.groups.find((g) => g.id === board.placements[key]?.group)
    return p && groupPreview && original?.id === groupPreview.id ? { ...p, x: p.x + groupPreview.x - original.x, y: p.y + groupPreview.y - original.y } : p
  }
  const endpoint = (id: string) => (groupPreview?.id === id ? groupPreview : board.groups.find((group) => group.id === id)) ?? (shownPlacement(id) ? { ...shownPlacement(id), ...BOARD_CARD_SIZE } : undefined)
  const zoom = (factor: number) => store.set((camera) => zoomAt(camera, factor, { x: size.w / 2, y: size.h / 2 }))
  const deletingCount = Object.values(board.placements).filter((p) => p.group === deleting).length
  return <div className="board-canvas" ref={stage} tabIndex={0} onKeyDown={(event) => {
    if (event.key === 'Escape') { setSelected(new Set()); setSelectedLink(null); setMenu(null); setArrowFrom(null); setDeleting(null); setCaptioning(false); return }
    if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable=true]')) return
    if ((event.key === 'Delete' || event.key === 'Backspace') && selectedLink && api && !pending) { event.preventDefault(); void mutate(() => api.removeLink(targetId, selectedLink)); setSelectedLink(null) }
  }} onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDropping(true) }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropping(false) }} onDrop={(event) => {
    event.preventDefault(); setDropping(false);
    if (!api || pending) return
    const group = boardGroupAt(board.groups, pointAt(event))?.id, files = Array.from(event.dataTransfer.files)
    const entries = Array.from(event.dataTransfer.items ?? []).map((item) => item.webkitGetAsEntry?.())
    const raw = event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain')
    const urls = raw.split(/\r?\n/).map((url) => url.trim()).filter((url) => url && !url.startsWith('#'))
    void mutate(async () => {
      if (entries.some((entry) => entry?.isDirectory)) throw new Error('Directory drops need a real path; drop individual files instead')
      for (const file of files) {
        const path = (file as File & { path?: string }).path
        if (path) await api.add(targetId, { path, group })
        else { await api.upload(targetId, file, group) }
      }
      if (!files.length) for (const url of urls) { if (!/^https?:\/\//i.test(url)) throw new Error('Drop files or http(s) URLs'); await api.add(targetId, { url, group }) }
    })
  }} onPointerMove={move} onPointerUp={(event) => finish(event, true)} onPointerCancel={(event) => finish(event, false)}
    onClickCapture={(event) => { if (suppressClick.current) { event.preventDefault(); event.stopPropagation(); suppressClick.current = false } }}>
    <div className="board-viewport" ref={viewport} aria-label="Board canvas" onPointerDown={(event) => start(event)}>
      <div className={`board-world lod-${lod}`} ref={world}>
        {board.groups.filter((group) => group.id === renaming || boardInViewport(group, drawCamera, size)).map((original) => {
          const group = groupPreview?.id === original.id ? groupPreview : original
          return <section key={group.id} className="board-group" data-tone={group.tone ?? 'accent'} data-board-endpoint={group.id}
            style={{ left: group.x, top: group.y, width: group.w, height: group.h } as CSSProperties} aria-label={`Group: ${group.title}`}>
            <header onPointerDown={(event) => beginGroup(event, group)}>
              {renaming === group.id ? <input ref={renameInput} aria-label="Group title" value={renameText} onChange={(event) => setRenameText(event.target.value)} onBlur={saveRename} onKeyDown={(event) => { if (event.key === 'Enter') saveRename(); if (event.key === 'Escape') setRenaming(null) }} /> : <strong onDoubleClick={() => rename(group)}>{group.title}</strong>}
              <small>placed by {group.by === 'user' ? 'you' : group.by}</small>
              <button type="button" ref={(button) => { if (button) groupMenuButtons.current.set(group.id, button); else groupMenuButtons.current.delete(group.id) }} aria-label={`Edit group ${group.title}`} disabled={pending} onClick={() => setMenu(menu === group.id ? null : group.id)}>⋯</button>
            </header>
            {menu === group.id && <div className="board-edit-menu" role="menu" onPointerDown={(event) => event.stopPropagation()}>
              <button role="menuitem" onClick={() => rename(group)}>Rename</button>
              <div className="board-swatches">{(['accent', 'blue', 'green', 'amber', 'pink', 'teal'] as const).map((tone) => <button key={tone} aria-label={`Colour ${tone}`} data-tone={tone} onClick={() => { if (api) void mutate(() => api.group(targetId, { tone }, group.id)); setMenu(null) }} />)}</div>
              <button role="menuitem" onClick={() => { setArrowFrom(group.id); setMenu(null) }}>Draw arrow from here</button>
              <button role="menuitem" onClick={() => { if (api) void mutate(() => api.group(targetId, boardGroupSize(group, board.placements), group.id)); setMenu(null) }}>Fit to contents</button>
              <button role="menuitem" onClick={() => { setDeleting(group.id); setMenu(null) }}>Delete group</button>
            </div>}
            {port(group.id)}<span className="board-resize-handle" role="separator" aria-label={`Resize ${group.title}`} onPointerDown={(event) => beginGroup(event, group, true)} />
          </section>
        })}
        <svg className="board-links"><defs><marker id={arrowId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" /></marker></defs>
          {board.links.map((link) => {
            const from = endpoint(link.from), to = endpoint(link.to)
            if (!from || !to) return null
            const curve = canvasConnector(from, to)
            return <g key={link.id} data-board-arrow={link.id} className={selectedLink === link.id ? 'is-selected' : ''} role="button" tabIndex={0} aria-label={`Arrow ${link.label || `${link.from} to ${link.to}`}`} onClick={() => { stage.current?.focus({ preventScroll: true }); setSelectedLink(link.id) }} onFocus={() => setSelectedLink(link.id)} onDoubleClick={() => { setEditingLink(link.id); setLinkLabel(link.label ?? '') }}><path d={curve.path} markerEnd={`url(#${arrowId})`} />{link.label && <text x={(from.x + from.w / 2 + to.x + to.w / 2) / 2} y={(from.y + from.h / 2 + to.y + to.h / 2) / 2 - 8}>{link.label}</text>}</g>
          })}
          {arrowFrom && arrowPoint && endpoint(arrowFrom) && <path className="board-link-draft" d={canvasConnector(endpoint(arrowFrom)!, { ...arrowPoint, w: 1, h: 1 }).path} />}
        </svg>
        {editingLink && (() => { const link = board.links.find((l) => l.id === editingLink), from = link && endpoint(link.from), to = link && endpoint(link.to); if (!from || !to) return null; const save = () => { setEditingLink(null); if (api) void mutate(() => api.labelLink(targetId, editingLink, linkLabel)) }; return <input className="board-link-label" data-board-arrow={editingLink} autoFocus aria-label="Arrow label" value={linkLabel} style={{ left: (from.x + from.w / 2 + to.x + to.w / 2) / 2, top: (from.y + from.h / 2 + to.y + to.h / 2) / 2 }} onChange={(event) => setLinkLabel(event.target.value)} onBlur={save} onKeyDown={(event) => { if (event.key === 'Enter') save(); if (event.key === 'Escape') setEditingLink(null) }} /> })()}
        {marqueeBox && <div className="board-marquee" style={{ left: marqueeBox.x, top: marqueeBox.y, width: marqueeBox.w, height: marqueeBox.h }} />}
        {lod !== 'groups' && placed.filter((item) => boardInViewport({ ...board.placements[item.key], ...BOARD_CARD_SIZE }, drawCamera, size)).map((item) => {
          const p = shownPlacement(item.key)
          return <div className={`board-placed-item${selected.has(item.key) ? ' is-selected' : ''}`} key={item.key} style={{ left: p.x, top: p.y, width: BOARD_CARD_SIZE.w }}>{card(item)}{port(item.key)}</div>
        })}
        {lod !== 'groups' && preview && !board.placements[preview.key] && <div className="board-placed-item is-dragging" style={{ left: preview.x, top: preview.y, width: BOARD_CARD_SIZE.w }}>{card(items.find((item) => item.key === preview.key)!)}</div>}
      </div>
      {!board.items.length && <div className="board-empty"><strong>A space for what you make</strong><p>Canvases, links, files and other artifacts appear here as you work.</p></div>}
      {!!board.items.length && !placed.length && <p className="board-placement-hint">Drag an item from Unplaced to start your board.</p>}
      <div className="board-zoom" onPointerDown={(event) => event.stopPropagation()}>
        <button type="button" aria-label="Zoom out" onClick={() => zoom(1 / 1.2)}>−</button><output ref={zoomLabel} aria-label="Board zoom">100%</output>
        <button type="button" aria-label="Zoom in" onClick={() => zoom(1.2)}>+</button><button type="button" onClick={() => store.set(fitBoard(unionCanvasBounds(boxes), size))}>Fit</button>
      </div>
    </div>
    {arrowFrom && <div className="board-draw-hint" role="status">Drop on a group or item · Esc cancels</div>}
    {selected.size > 0 && <div className="board-selection-bar" onPointerDown={(event) => event.stopPropagation()}><strong>{selected.size} selected</strong>
      <select aria-label="Move to group" disabled={pending} value="" onChange={(event) => { if (event.target.value === '__new') void addGroup([...selected]); else bulk({ group: event.target.value }) }}><option value="" disabled>Move to group ▾</option>{board.groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}<option value="__new">New group</option></select>
      <button disabled={pending} onClick={() => { setCaptioning(true); setCaption('') }}>Caption…</button><button disabled={pending} onClick={() => bulk({ pinned: true })}>Pin</button><button disabled={pending} onClick={() => bulk({ remove: true })}>Remove</button>
    </div>}
    {captioning && <div className="board-confirm" role="dialog" aria-modal="true" aria-label="Caption selected items"><form onSubmit={(event) => { event.preventDefault(); bulk({ caption }); setCaptioning(false) }}><label>Caption<input autoFocus value={caption} maxLength={16000} onChange={(event) => setCaption(event.target.value)} /></label><button type="submit" disabled={pending}>Save</button><button type="button" onClick={() => setCaptioning(false)}>Cancel</button></form></div>}
    {deleting && <div className="board-confirm" role="alertdialog" aria-modal="true" aria-label="Delete group"><div ref={deletePanel}><strong>Delete {board.groups.find((g) => g.id === deleting)?.title}?</strong>
      <button disabled={pending} onClick={() => { if (api) void mutate(() => api.removeGroup(targetId, deleting, 'remove')).then((ok) => { if (ok) setDeleting(null) }) }}>Delete group and its {deletingCount} {deletingCount === 1 ? 'item' : 'items'}</button>
      <button disabled={pending} onClick={() => { if (api) void mutate(() => api.removeGroup(targetId, deleting, 'keep')).then((ok) => { if (ok) setDeleting(null) }) }}>Delete group, keep items</button><button ref={cancelDeleteButton} onClick={() => setDeleting(null)}>Cancel</button></div></div>}
    {dropping && <div className="board-drop-overlay"><strong>Drop to add to the Board</strong><small>Files stay where they are · from Downloads or /tmp they’re copied<br />Drop on a group to put them straight in it</small></div>}
    <aside className="board-inbox" aria-label="Unplaced inbox"><h3>Unplaced <b>{unplaced.length}</b></h3><p>Captured automatically. Drag onto the board or into a group.</p>
      {unplaced.map((item) => <div key={item.key} className={selected.has(item.key) ? 'is-selected' : undefined}>{card(item, true)}</div>)}
      {!unplaced.length && <small>Everything has a place.</small>}
    </aside>
  </div>
}
