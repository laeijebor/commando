import { useEffect, useRef, useState } from 'react'
import type { BoardView } from '../shared/board'
import type { BoardsApiClient } from './boardsApi'

type Props = {
  board: BoardView; agent: BoardView['tidyAgent']; api: BoardsApiClient; targetId: string; disabled: boolean
  onMutate: (request: () => Promise<unknown>) => Promise<boolean>
}
export function BoardTidyButton({ board, agent, api, targetId, disabled, onMutate }: Omit<Props, 'board'> & { board: BoardView | null }) {
  const [open, setOpen] = useState(false), [all, setAll] = useState(false)
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null)
  const running = board?.tidy?.status === 'queued' || board?.tidy?.status === 'running'
  const close = () => { setOpen(false); trigger.current?.focus() }
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false) }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape)
    root.current?.querySelector<HTMLButtonElement>('.board-tidy-popover button')?.focus()
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [open])
  return <div className="board-tidy-control" ref={root}>
    <span title={!agent ? 'This pane has no agent. Start an agent to tidy its board.' : undefined}><button type="button" ref={trigger} disabled={disabled || !board || running || !agent} aria-expanded={open} onClick={() => setOpen((v) => !v)}>{running ? '✦ Tidying…' : '✦ Tidy'}</button></span>
    {open && board && <div className="board-tidy-popover" role="dialog" aria-label="Tidy this board">
      <h4>✦ Tidy this board</h4>
      <p>Sorts {board.items.filter((i) => !board.placements[i.key]).length} unplaced items into groups, names groups, adds one-line captions to evidence and drops duplicate or noise links. Your fixed and user items never move. You can undo it.</p>
      <div className="board-tidy-agent">This pane's agent · {agent?.provider} · {agent?.working ? 'working — will run when its turn ends' : 'idle'}</div>
      <label><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Also tidy existing groups</label>
      <footer><button type="button" onClick={close}>Cancel</button><button type="button" disabled={disabled || running || !agent} onClick={() => { void onMutate(() => api.tidy(targetId, all ? 'all' : 'unplaced')).then((ok) => { if (ok) close() }) }}>Tidy</button></footer>
      <small>Agent busy? The request waits until its turn ends.</small>
    </div>}
  </div>
}

export function BoardTidyStatus({ board, agent: currentAgent, api, targetId, disabled, onMutate, storageKey }: Props & { storageKey: string }) {
  const tidy = board.tidy
  const [dismissed, setDismissed] = useState(() => { try { return sessionStorage.getItem(storageKey) } catch { return null } })
  const [now, setNow] = useState(Date.now), [confirm, setConfirm] = useState(false)
  const cancel = useRef<HTMLButtonElement>(null), undoButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!tidy?.finishedAt) return
    setNow(Date.now())
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, tidy.finishedAt + 10 * 60_000 - Date.now()))
    return () => clearTimeout(timer)
  }, [tidy?.id, tidy?.finishedAt])
  useEffect(() => {
    if (!confirm) return
    cancel.current?.focus()
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setConfirm(false); undoButton.current?.focus() } }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [confirm])
  if (!tidy) return null
  const agent = currentAgent?.provider ?? 'The agent'
  if (tidy.status === 'queued' || tidy.status === 'running') return <div className="board-tidy-banner" role="status"><i className="board-tidy-pulse" /><span>{tidy.status === 'queued' ? `Waiting for ${agent} to finish its turn…` : `${agent} is tidying — moves appear live; your items stay put`}</span><button type="button" disabled={disabled} onClick={() => { void onMutate(() => api.stopTidy(targetId, tidy.id)) }}>Stop</button></div>
  if (tidy.undone || dismissed === tidy.id || now >= (tidy.finishedAt ?? tidy.requestedAt) + 10 * 60_000) return null
  const undo = () => { void onMutate(() => api.undoTidy(targetId, tidy.id, tidy.userChangesSince)).then(() => setConfirm(false)) }
  return <>
    <div className="board-tidy-toast" role="status"><span>✦ {tidy.summary}</span>{tidy.undoAvailable && <button type="button" ref={undoButton} disabled={disabled} onClick={() => tidy.userChangesSince ? setConfirm(true) : undo()}>Undo</button>}<button type="button" onClick={() => { setDismissed(tidy.id); try { sessionStorage.setItem(storageKey, tidy.id) } catch { /* In-memory dismissal still works. */ } }}>Dismiss</button></div>
    {confirm && <div className="board-tidy-confirm" role="alertdialog" aria-modal="true" aria-label="Undo Tidy" onClick={(e) => { if (e.target === e.currentTarget) { setConfirm(false); undoButton.current?.focus() } }}><div><p>Undo also reverts {tidy.userChangesSince} {tidy.userChangesSince === 1 ? 'change' : 'changes'} you made since Tidy started.</p><button type="button" ref={cancel} onClick={() => { setConfirm(false); undoButton.current?.focus() }}>Cancel</button><button type="button" disabled={disabled} onClick={undo}>Undo Tidy</button></div></div>}
  </>
}
