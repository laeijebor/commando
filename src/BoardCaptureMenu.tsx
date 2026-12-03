import { isBuiltinTab, type PanelTab } from './sidePanelState'
import { boundedBoardClip } from './BoardClipPopover'
import { createPortal } from 'react-dom'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createBoardsApi, publishBoardRefresh } from './boardsApi'
import { useHost } from './HostContext'
import './board-capture.css'

export function BoardCaptureMenu({ pane, title, token = '' }: { pane: PanelTab; title?: string; token?: string }) {
  const { daemonFetch, activeHost } = useHost(), [open, setOpen] = useState(false), [error, setError] = useState(''), [pending, setPending] = useState(false)
  const label = title || (isBuiltinTab(pane) ? pane.label : pane.title || pane.url)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => { if (!(event.target as Element).closest('.board-capture-menu, .board-capture-actions')) setOpen(false) }
    document.addEventListener('pointerdown', close); return () => document.removeEventListener('pointerdown', close)
  }, [open])
  const api = useMemo(() => createBoardsApi(token, daemonFetch), [token, daemonFetch])
  const capture = async (keep: boolean) => {
    setPending(true); setError('')
    try {
      if (isBuiltinTab(pane)) await api.keepPanel(pane.anchorPaneId, pane.key, label, boundedBoardClip(document.getElementById(`panel-tab-${pane.id}`)?.textContent?.trim() || label))
      else if (keep) await api.keep(pane.anchorPaneId, pane.id)
      else await api.add(pane.anchorPaneId, { text: `${label}\n${pane.url}`, ref: { url: pane.url }, origin: { pageTitle: (label).slice(0, 500) } })
      publishBoardRefresh(activeHost); setOpen(false)
    } catch (cause) { setError((cause as Error).message) }
    finally { setPending(false) }
  }
  return <div className="board-capture-menu" onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false) }}>
    <button ref={trigger} type="button" aria-label={`Tile menu: ${label}`} aria-expanded={open} onClick={() => setOpen(!open)}>⋯</button>
    {open && createPortal(<div className="board-capture-actions" role="menu" data-native-terminal-occluder="" style={{ left: Math.min(trigger.current?.getBoundingClientRect().left ?? 0, Math.max(0, window.innerWidth - 240)), top: trigger.current?.getBoundingClientRect().bottom ?? 0 }} onKeyDown={(event) => { if (event.key === 'Escape') { setOpen(false); trigger.current?.focus() } }}><button role="menuitem" disabled={pending} onClick={() => void capture(true)}>Keep on Board <small>⌘⇧B</small></button>{!isBuiltinTab(pane) && <button role="menuitem" disabled={pending} title="Clip the current page URL and title" onClick={() => void capture(false)}>Clip to Board <small>page URL + title</small></button>}<button role="menuitem" onClick={() => setOpen(false)}>Cancel</button>{error && <small role="alert">{error}</small>}</div>, document.body)}
  </div>
}
