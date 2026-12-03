import { useHost } from './HostContext'
import { createBoardsApi, publishBoardRefresh } from './boardsApi'
import { useEffect, useState, type RefObject } from 'react'
import { BoardClipPopover, boundedBoardClip } from './BoardClipPopover'
import type { BoardItem } from '../shared/board'

/** Same-document selection only; never trusts arbitrary cross-origin postMessages. */
export function BoardSelectionCapture({ root, paneId, token, conversation, url, pageTitle, webPaneId, frames = false }: {
  root: RefObject<HTMLElement | null>; paneId: string; token?: string; conversation?: string; url?: string; pageTitle?: string; webPaneId?: string; frames?: boolean
}) {
  const { daemonFetch, activeHost } = useHost()
  const [error, setError] = useState('')
  const [clip, setClip] = useState<{ text: string; x: number; y: number; url?: string; origin: Pick<NonNullable<BoardItem['origin']>, 'messageId' | 'conversation' | 'pageTitle'> } | null>(null)
  useEffect(() => {
    const node = root.current
    if (!node) return
    const cleanups = new Map<HTMLIFrameElement, () => void>()
    const read = (doc: Document, frame?: HTMLIFrameElement) => {
      const selection = doc.getSelection(), anchor = selection?.anchorNode, end = selection?.focusNode
      const element = anchor?.nodeType === 1 ? anchor as Element : anchor?.parentElement
      if (!selection || selection.isCollapsed || !element || !end || (!frame && (!node.contains(element) || !node.contains(end)))) { setClip(null); return }
      if (element.closest('input, textarea, [contenteditable=true]')) return
      const message = element.closest<HTMLElement>('[data-chat-item-id]')
      if (!frame && conversation !== undefined && (!message || !message.contains(end))) return
      const text = boundedBoardClip(selection.toString()).trim()
      if (!text) { setClip(null); return }
      const rect = selection.getRangeAt(0).getBoundingClientRect(), offset = frame?.getBoundingClientRect(), scale = frame?.clientWidth ? offset!.width / frame.clientWidth : 1
      setClip({ text, x: rect.left * scale + (offset?.left ?? 0), y: rect.bottom * scale + (offset?.top ?? 0), url: frame ? doc.location.href : url, origin: { ...(message ? { messageId: message.dataset.chatItemId } : {}), ...(conversation ? { conversation } : {}), ...(frame || pageTitle ? { pageTitle: (frame ? doc.title || pageTitle || doc.location.hostname : pageTitle)!.slice(0, 500) } : {}) } })
    }
    const selected = () => read(document)
    node.addEventListener('mouseup', selected); node.addEventListener('keyup', selected)
    const attach = (frame: HTMLIFrameElement) => {
      cleanups.get(frame)?.()
      let detach = () => {}
      const loaded = () => {
        detach()
        try {
          const doc = frame.contentDocument
          if (!doc) return
          const listener = () => read(doc, frame)
          const keep = (event: KeyboardEvent) => {
            if (webPaneId && event.metaKey && event.shiftKey && event.key.toLowerCase() === 'b') {
              event.preventDefault(); setError('')
              void createBoardsApi(token ?? '', daemonFetch).keep(paneId, webPaneId).then(() => publishBoardRefresh(activeHost)).catch((cause: Error) => setError(cause.message))
            }
          }
          doc.addEventListener('keydown', keep)
          doc.addEventListener('mouseup', listener); doc.addEventListener('keyup', listener)
          detach = () => { doc.removeEventListener('keydown', keep); doc.removeEventListener('mouseup', listener); doc.removeEventListener('keyup', listener) }
        } catch { /* Cross-origin and native webviews use the URL/title menu fallback. */ }
      }
      loaded(); frame.addEventListener('load', loaded)
      cleanups.set(frame, () => { detach(); frame.removeEventListener('load', loaded) })
    }
    const scan = () => {
      if (!frames) return
      for (const [frame, cleanup] of cleanups) if (!node.contains(frame)) { cleanup(); cleanups.delete(frame) }
      node.querySelectorAll('iframe').forEach((frame) => { if (!cleanups.has(frame)) attach(frame) })
    }
    scan(); const observer = new MutationObserver(scan); if (frames) observer.observe(node, { childList: true, subtree: true })
    const outside = (event: PointerEvent) => { if (!(event.target as Element).closest('.board-clip-popover')) setClip(null) }
    document.addEventListener('pointerdown', outside)
    return () => { node.removeEventListener('mouseup', selected); node.removeEventListener('keyup', selected); observer.disconnect(); cleanups.forEach((cleanup) => cleanup()); document.removeEventListener('pointerdown', outside) }
  }, [root, paneId, conversation, url, pageTitle, frames, webPaneId, token, daemonFetch, activeHost])
  return <>{error && <small role="alert">{error}</small>}{clip ? <BoardClipPopover paneId={paneId} token={token} {...clip} onClose={() => setClip(null)} /> : null}</>
}
