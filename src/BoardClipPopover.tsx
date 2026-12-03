import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { BoardItem } from '../shared/board'
import { useHost } from './HostContext'
import { createBoardsApi, publishBoardRefresh } from './boardsApi'
import './board-capture.css'

export const boundedBoardClip = (text: string) => new TextDecoder().decode(new TextEncoder().encode(text).slice(0, 4096)).replace(/\uFFFD$/, '')
export function BoardClipPopover({ paneId, token = '', text, x, y, url, origin, onClose }: {
  paneId: string; token?: string; text: string; x: number; y: number; url?: string
  origin?: Pick<NonNullable<BoardItem['origin']>, 'messageId' | 'conversation' | 'pageTitle'>; onClose: () => void
}) {
  const { daemonFetch, activeHost } = useHost()
  const api = useMemo(() => createBoardsApi(token, daemonFetch), [token, daemonFetch])
  const [error, setError] = useState(''), [pending, setPending] = useState(false)
  const clip = async (tone: 'note' | 'gotcha') => {
    setPending(true); setError('')
    try { await api.add(paneId, { text: boundedBoardClip(text), tone, ...(url ? { ref: { url } } : {}), origin }); publishBoardRefresh(activeHost); onClose() }
    catch (cause) { setError((cause as Error).message) }
    finally { setPending(false) }
  }
  return createPortal(<div className="board-clip-popover" role="menu" data-native-terminal-occluder="" aria-label="Clip selection" style={{ left: Math.min(x, Math.max(0, window.innerWidth - 220)), top: Math.min(y + 8, Math.max(0, window.innerHeight - 130)) }} onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.preventDefault()} onKeyDown={(event) => { if (event.key === 'Escape') onClose() }}>
    <button role="menuitem" disabled={pending} onClick={() => void clip('note')}>Clip to Board</button><button role="menuitem" disabled={pending} onClick={() => void clip('gotcha')}>Clip as gotcha</button><button role="menuitem" onClick={onClose}>Cancel</button>{error && <small role="alert">{error}</small>}
  </div>, document.body)
}
