// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BoardTidyButton, BoardTidyStatus } from './BoardTidy'
import { createBoardsApi } from './boardsApi'
import type { BoardTidyView, BoardView } from '../shared/board'
const board: BoardView = { targetId: 'board', rev: 1, items: [], groups: [], placements: {}, links: [], tidyAgent: { provider: 'Codex', working: true } }
const session: BoardTidyView = { id: 'session', scope: 'unplaced', status: 'queued', requestedAt: Date.now(), undoAvailable: false, userChangesSince: 0 }
function setup(b = board) {
  const api = createBoardsApi('', vi.fn()), onMutate = vi.fn(async (request: () => Promise<unknown>) => { await request(); return true })
  vi.spyOn(api, 'tidy').mockResolvedValue(session)
  vi.spyOn(api, 'stopTidy').mockResolvedValue({ ...session, status: 'stopped' })
  vi.spyOn(api, 'undoTidy').mockResolvedValue({ ...session, undone: true })
  return { board: b, api, targetId: 'board', disabled: false, onMutate, storageKey: 'test.tidy' }
}
afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); vi.useRealTimers() })
describe('Board Tidy controls', () => {
  it('shows only this pane agent, defaults to Unplaced, cancels and supports all groups', async () => {
    const props = setup(), { rerender } = render(<BoardTidyButton {...props} />)
    fireEvent.click(screen.getByRole('button', { name: '✦ Tidy' }))
    expect(screen.getByRole('dialog')).toHaveTextContent("This pane's agent · Codex · working — will run when its turn ends")
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: '✦ Tidy' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: '✦ Tidy' })); fireEvent.click(screen.getByRole('button', { name: 'Tidy' }))
    await waitFor(() => expect(props.api.tidy).toHaveBeenCalledWith('board', 'unplaced'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<BoardTidyButton {...props} board={{ ...board, tidyAgent: { provider: 'Claude', working: false } }} />)
    fireEvent.click(screen.getByRole('button', { name: '✦ Tidy' })); expect(screen.getByRole('dialog')).toHaveTextContent('Claude · idle')
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(screen.getByRole('button', { name: 'Tidy' }))
    await waitFor(() => expect(props.api.tidy).toHaveBeenLastCalledWith('board', 'all'))
  })
  it('disables Tidy with an explanation when there is no agent', () => {
    render(<BoardTidyButton {...setup({ ...board, tidyAgent: undefined })} />)
    expect(screen.getByRole('button', { name: '✦ Tidy' })).toBeDisabled()
    expect(screen.getByTitle(/This pane has no agent/)).toBeInTheDocument()
  })
  it('shows queued/running banners, disables the toolbar button and stops', async () => {
    const props = setup({ ...board, tidy: session })
    const { rerender } = render(<><BoardTidyButton {...props} /><BoardTidyStatus {...props} /></>)
    expect(screen.getByText('Waiting for Codex to finish its turn…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '✦ Tidying…' })).toBeDisabled()
    rerender(<BoardTidyStatus {...props} board={{ ...props.board, tidy: { ...session, status: 'running' } }} />)
    expect(screen.getByRole('status')).toHaveTextContent('Codex is tidying — moves appear live; your items stay put')
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(props.api.stopTidy).toHaveBeenCalledWith('board', 'session'))
  })
  it.each(['done', 'expired', 'stopped'] as const)('shows the %s toast, undoes without needless confirmation and dismisses', async (status) => {
    const props = setup({ ...board, tidy: { ...session, status, summary: 'Sorted evidence', finishedAt: Date.now(), undoAvailable: true } })
    const { rerender } = render(<BoardTidyStatus {...props} />)
    expect(screen.getByRole('status')).toHaveTextContent('✦ Sorted evidence')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(props.api.undoTidy).toHaveBeenCalledWith('board', 'session', 0))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' })); expect(screen.queryByRole('status')).toBeNull()
    rerender(<BoardTidyStatus {...props} board={{ ...props.board, tidy: { ...props.board.tidy!, id: 'next' } }} />)
    expect(screen.getByRole('status')).toBeInTheDocument()
  })
  it.each([1, 2])('warns about %s owner edits since Tidy started before confirming Undo', async (count) => {
    const props = setup({ ...board, tidy: { ...session, status: 'done', summary: 'Done', finishedAt: Date.now(), undoAvailable: true, userChangesSince: count } })
    render(<BoardTidyStatus {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByRole('alertdialog')).toHaveTextContent(`Undo also reverts ${count} ${count === 1 ? 'change' : 'changes'} you made since Tidy started.`)
    expect(props.api.undoTidy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); expect(screen.queryByRole('alertdialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' })); fireEvent.click(screen.getByRole('button', { name: 'Undo Tidy' }))
    await waitFor(() => expect(props.api.undoTidy).toHaveBeenCalledWith('board', 'session', count))
  })
  it('expires the toast after ten minutes and hides already-undone sessions', () => {
    vi.useFakeTimers()
    const props = setup({ ...board, tidy: { ...session, status: 'done', summary: 'Done', finishedAt: Date.now(), undoAvailable: true } })
    const { rerender } = render(<BoardTidyStatus {...props} />)
    act(() => vi.advanceTimersByTime(10 * 60_000)); expect(screen.queryByRole('status')).toBeNull()
    rerender(<BoardTidyStatus {...props} board={{ ...props.board, tidy: { ...props.board.tidy!, id: 'next', finishedAt: Date.now(), undone: true } }} />)
    expect(screen.queryByRole('status')).toBeNull()
  })
})
