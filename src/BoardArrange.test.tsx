// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BoardCanvas } from './BoardCanvas'
import { createBoardsApi } from './boardsApi'
import type { BoardView } from '../shared/board'
const board: BoardView = {
  targetId: '00000000-0000-4000-8000-000000000001', rev: 1,
  groups: [{ id: 'g', title: 'Spec', x: 0, y: 0, w: 464, h: 222, by: 'agent' }, { id: 'h', title: 'Build', x: 600, y: 0, w: 464, h: 222, by: 'agent' }],
  items: ['a', 'b'].map((id) => ({ key: `clip:${id}`, title: id, kind: 'clip', ref: {}, source: 'agent', state: 'open', addedAt: 1, updatedAt: 1 })),
  placements: { 'clip:a': { group: 'g', x: 12, y: 40, fixed: true }, 'clip:b': { group: 'g', x: 232, y: 40 } }, links: [{ id: 'arrow', from: 'clip:a', to: 'h', label: 'supports' }],
}
function setup() {
  const fetcher = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })) as unknown as typeof fetch
  const api = createBoardsApi('', fetcher), onOpen = vi.fn(), onPlace = vi.fn()
  const onMutate = vi.fn(async (request: () => Promise<unknown>) => { await request(); return true })
  const props = { board, items: board.items, thumbUrl: () => '', prs: new Map(), pending: false, cameraKey: 'arrange', targetId: board.targetId, api, onOpen, onPlace, onMutate }
  const rendered = render(<BoardCanvas {...props} />)
  return { ...rendered, api, onOpen, onPlace, props, fetcher }
}
beforeEach(() => {
  sessionStorage.setItem('arrange', JSON.stringify({ x: 0, y: 0, scale: 1 }))
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON() {} })
  HTMLElement.prototype.setPointerCapture = vi.fn(); HTMLElement.prototype.hasPointerCapture = vi.fn(() => false); HTMLElement.prototype.releasePointerCapture = vi.fn()
  vi.stubGlobal('PointerEvent', MouseEvent); vi.stubGlobal('DragEvent', MouseEvent)
})
afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
describe('Board arrange gestures', () => {
  it('renames inline and confirms both group deletion options', async () => {
    const { api } = setup(), group = vi.spyOn(api, 'group'), remove = vi.spyOn(api, 'removeGroup')
    fireEvent.click(screen.getByRole('button', { name: 'Edit group Spec' })); fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('Group title'), { target: { value: 'Design' } }); fireEvent.keyDown(screen.getByLabelText('Group title'), { key: 'Enter' })
    await waitFor(() => expect(group).toHaveBeenCalledWith(board.targetId, { title: 'Design' }, 'g'))
    fireEvent.click(screen.getByRole('button', { name: 'Edit group Spec' })); fireEvent.click(screen.getByRole('menuitem', { name: 'Delete group' }))
    expect(screen.getByRole('button', { name: 'Delete group and its 2 items' })).toBeInTheDocument()
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete group, keep items' }))
    await waitFor(() => expect(remove).toHaveBeenCalledWith(board.targetId, 'g', 'keep'))
  })

  it.each(['Escape outside the canvas', 'backdrop click', 'outside pointer down'])('cancels group deletion on %s and restores focus', (action) => {
    const { api } = setup(), remove = vi.spyOn(api, 'removeGroup')
    const trigger = screen.getByRole('button', { name: 'Edit group Spec' })
    fireEvent.click(trigger); fireEvent.click(screen.getByRole('menuitem', { name: 'Delete group' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete group' })
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    fireEvent.click(screen.getByText('Delete Spec?'))
    expect(dialog).toBeInTheDocument()
    if (action === 'Escape outside the canvas') {
      document.body.focus()
      fireEvent.keyDown(document.body, { key: 'Escape' })
    } else if (action === 'backdrop click') fireEvent.click(dialog)
    else fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('alertdialog', { name: 'Delete group' })).toBeNull()
    expect(trigger).toHaveFocus()
    expect(remove).not.toHaveBeenCalled()
  })

  it.each([0, 1, 3])('uses the correct deletion label for %s items, keeping both choices', (count) => {
    const { props, rerender } = setup()
    const entries = Array.from({ length: count }, (_, i) => ({ ...board.items[0], key: `clip:${i}` }))
    const placements = Object.fromEntries(entries.map((item, i) => [item.key, { x: i * 220 + 12, y: 40, group: 'g' }]))
    rerender(<BoardCanvas {...props} board={{ ...board, items: entries, placements }} items={entries} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit group Spec' })); fireEvent.click(screen.getByRole('menuitem', { name: 'Delete group' }))
    expect(screen.getByRole('button', { name: `Delete group and its ${count} ${count === 1 ? 'item' : 'items'}` })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete group, keep items' })).toBeInTheDocument()
  })
  it('previews all members on header drag and snaps resize above the member bounds', async () => {
    const { api, container } = setup(), group = vi.spyOn(api, 'group')
    const stage = container.querySelector('.board-canvas')!, header = screen.getByLabelText('Group: Spec').querySelector('header')!
    fireEvent.pointerDown(header, { button: 0, clientX: 20, clientY: 20 }); fireEvent.pointerMove(stage, { clientX: 45, clientY: 53 })
    expect(container.querySelector('[data-board-key="clip:a"]')?.parentElement).toHaveStyle({ left: '42px', top: '70px' })
    fireEvent.pointerUp(stage, { clientX: 45, clientY: 53 })
    await waitFor(() => expect(group).toHaveBeenCalledWith(board.targetId, { x: 30, y: 30, w: 464, h: 222 }, 'g'))
    fireEvent.pointerDown(screen.getByLabelText('Resize Spec'), { button: 0, clientX: 464, clientY: 222 }); fireEvent.pointerMove(stage, { clientX: 200, clientY: 100 }); fireEvent.pointerUp(stage, { clientX: 200, clientY: 100 })
    await waitFor(() => expect(group).toHaveBeenLastCalledWith(board.targetId, { x: 0, y: 0, w: 460, h: 210 }, 'g'))
  })
  it('shift-selects and marquees items, sends one bulk action and clears with Esc', async () => {
    const { api, container, onOpen } = setup(), bulk = vi.spyOn(api, 'bulk'), stage = container.querySelector('.board-canvas')!
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Quick look: a' }), { button: 0, shiftKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Quick look: a' }))
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Quick look: b' }), { button: 0, shiftKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Quick look: b' }))
    expect(screen.getByText('2 selected')).toBeInTheDocument(); expect(onOpen).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    await waitFor(() => expect(bulk).toHaveBeenCalledWith(board.targetId, ['clip:a', 'clip:b'], { pinned: true }))
    fireEvent.pointerDown(screen.getByLabelText('Board canvas'), { button: 0, shiftKey: true, clientX: 0, clientY: 35 }); fireEvent.pointerMove(stage, { clientX: 450, clientY: 200 }); fireEvent.pointerUp(stage, { clientX: 450, clientY: 200 })
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    fireEvent.keyDown(stage, { key: 'Escape' }); expect(screen.queryByText('2 selected')).toBeNull()
  })
  it('drags item ports to groups, labels an arrow inline, then deletes the selected arrow', async () => {
    const { api, container } = setup(), link = vi.spyOn(api, 'link'), label = vi.spyOn(api, 'labelLink'), remove = vi.spyOn(api, 'removeLink'), stage = container.querySelector('.board-canvas')!
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Draw arrow from clip:a' }), { button: 0, clientX: 220, clientY: 100 }); fireEvent.pointerMove(stage, { clientX: 700, clientY: 100 }); fireEvent.pointerUp(stage, { clientX: 700, clientY: 100 })
    await waitFor(() => expect(link).toHaveBeenCalledWith(board.targetId, 'clip:a', 'h'))
    const arrow = screen.getByRole('button', { name: 'Arrow supports' })
    fireEvent.doubleClick(arrow); fireEvent.change(screen.getByLabelText('Arrow label'), { target: { value: 'evidence' } }); fireEvent.keyDown(screen.getByLabelText('Arrow label'), { key: 'Enter' })
    await waitFor(() => expect(label).toHaveBeenCalledWith(board.targetId, 'arrow', 'evidence'))
    fireEvent.click(arrow); fireEvent.keyDown(stage, { key: 'Backspace' })
    await waitFor(() => expect(remove).toHaveBeenCalledWith(board.targetId, 'arrow'))
  })
  it.each([
    ['group', false], ['path', false], ['text', false],
    ['group', true], ['path', true], ['text', true],
  ] as const)('selects and edits arrows with pointer events without starting canvas gestures (%s, shift=%s)', (part, shiftKey) => {
    const { container } = setup(), viewport = screen.getByLabelText('Board canvas')
    const capture = vi.fn(); viewport.setPointerCapture = capture
    const world = container.querySelector<HTMLElement>('.board-world')!, before = world.style.transform
    const arrow = screen.getByRole('button', { name: 'Arrow supports' })
    const target = part === 'group' ? arrow : arrow.querySelector(part)!
    // Do not depend on styling classes to keep SVG descendants out of pan/marquee.
    arrow.setAttribute('class', 'renamed-arrow-style')
    const click = (detail: number) => {
      fireEvent.pointerDown(target, { button: 0, pointerId: 7, clientX: 470, clientY: 110, shiftKey })
      fireEvent.pointerMove(viewport, { pointerId: 7, clientX: 478, clientY: 118, shiftKey })
      expect(capture).not.toHaveBeenCalled()
      expect(world.style.transform).toBe(before)
      expect(container.querySelector('.board-marquee')).toBeNull()
      fireEvent.pointerUp(target, { button: 0, pointerId: 7, clientX: 478, clientY: 118, shiftKey })
      fireEvent.click(target, { detail, shiftKey })
    }
    click(1)
    expect(arrow).toHaveClass('is-selected')
    click(2); fireEvent.doubleClick(target, { shiftKey })
    expect(screen.getByRole('textbox', { name: 'Arrow label' })).toHaveValue('supports')
    expect(screen.getByRole('textbox', { name: 'Arrow label' })).toHaveFocus()
    expect(capture).not.toHaveBeenCalled()
    expect(world.style.transform).toBe(before)
  })

  it('keeps arrow label editing and port dragging out of viewport pointer capture', async () => {
    const { api, container } = setup(), link = vi.spyOn(api, 'link'), viewport = screen.getByLabelText('Board canvas')
    const capture = vi.fn(); viewport.setPointerCapture = capture
    const world = container.querySelector<HTMLElement>('.board-world')!, before = world.style.transform
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Arrow supports' }))
    const editor = screen.getByRole('textbox', { name: 'Arrow label' })
    fireEvent.pointerDown(editor, { button: 0, clientX: 470, clientY: 110, shiftKey: true })
    fireEvent.pointerMove(viewport, { clientX: 478, clientY: 118, shiftKey: true })
    fireEvent.pointerUp(editor, { button: 0, clientX: 478, clientY: 118 })
    fireEvent.click(editor)
    expect(editor).toHaveFocus(); expect(capture).not.toHaveBeenCalled()
    expect(container.querySelector('.board-marquee')).toBeNull()
    fireEvent.keyDown(editor, { key: 'Escape' })
    const port = screen.getByRole('button', { name: 'Draw arrow from clip:a' })
    fireEvent.pointerDown(port, { button: 0, clientX: 220, clientY: 100 })
    fireEvent.pointerMove(viewport, { clientX: 700, clientY: 100 })
    fireEvent.pointerUp(viewport, { button: 0, clientX: 700, clientY: 100 })
    await waitFor(() => expect(link).toHaveBeenCalledWith(board.targetId, 'clip:a', 'h'))
    expect(capture).not.toHaveBeenCalled()
    expect(world.style.transform).toBe(before)
  })

  it('creates a non-overlapping group near the view centre and starts inline rename', async () => {
    const { api, rerender, props } = setup(), group = vi.spyOn(api, 'group')
    rerender(<BoardCanvas {...props} newGroupRequest={1} />)
    await waitFor(() => expect(group).toHaveBeenCalledOnce())
    const created = group.mock.calls[0][1]
    expect(created).toMatchObject({ title: 'New group', w: 464, h: 222 })
    rerender(<BoardCanvas {...props} newGroupRequest={1} board={{ ...board, groups: [...board.groups, { ...created, by: 'user' } as BoardView['groups'][number]] }} />)
    expect(await screen.findByLabelText('Group title')).toHaveValue('New group')
  })
  it('shows the drop overlay and files uploaded bytes or a URL into the hit group', async () => {
    const { api, container } = setup(), upload = vi.spyOn(api, 'upload'), add = vi.spyOn(api, 'add'), stage = container.querySelector('.board-canvas')!
    const file = new File(['bytes'], 'notes.txt', { type: 'text/plain' })
    const dataTransfer = { files: [file], items: [], getData: () => '', dropEffect: '' }
    fireEvent.dragOver(stage, { dataTransfer }); expect(screen.getByText('Drop to add to the Board')).toBeInTheDocument()
    fireEvent.drop(stage, { clientX: 30, clientY: 70, dataTransfer })
    await waitFor(() => expect(upload).toHaveBeenCalledWith(board.targetId, file, 'g'))
    fireEvent.drop(stage, { clientX: 700, clientY: 80, dataTransfer: { files: [], items: [], getData: () => 'https://example.com/docs' } })
    await waitFor(() => expect(add).toHaveBeenCalledWith(board.targetId, { url: 'https://example.com/docs', group: 'h' }))
  })
})

it('marquee-selects and removes only displayed search results, dropping a previously selected hidden key', async () => {
  const { api, props, rerender, container } = setup(), bulk = vi.spyOn(api, 'bulk'), stage = container.querySelector('.board-canvas')!
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Quick look: b' }), { button: 0, shiftKey: true })
  fireEvent.click(screen.getByRole('button', { name: 'Quick look: b' }))
  rerender(<BoardCanvas {...props} items={[board.items[0]]} />)
  expect(screen.queryByRole('button', { name: 'Quick look: b' })).toBeNull()
  fireEvent.pointerDown(screen.getByLabelText('Board canvas'), { button: 0, shiftKey: true, clientX: 0, clientY: 35 })
  fireEvent.pointerMove(stage, { clientX: 450, clientY: 200 }); fireEvent.pointerUp(stage, { clientX: 450, clientY: 200 })
  expect(screen.getByText('1 selected')).toBeInTheDocument()
  fireEvent.click(screen.getByLabelText('Board canvas')) // consume the drag's synthetic click
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(bulk).toHaveBeenCalledExactlyOnceWith(board.targetId, ['clip:a'], { remove: true }))
})
