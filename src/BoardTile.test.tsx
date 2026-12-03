// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BoardGroup, BoardView } from '../shared/board'
import type { SessionBrief } from '../shared/protocol'
import { BoardTile } from './BoardTile'
import { createBoardsApi, boardThumbPath, publishBoardChange, publishBoardRefresh, type BoardsApiClient } from './boardsApi'
import { boardPlaced, storedBoardCamera } from './BoardGeometry'
import { HostProvider } from './HostContext'

const brief: SessionBrief = {
  targetId: 'b7b81000-1111-4111-8111-00c04fd430c8', paneId: '%12', sessionId: '$1', sessionName: 'work', headline: 'Build the board', headlineSource: 'agent', state: 'working', updates: [], updatedAt: 1,
  tasks: [{ id: 'a', content: 'Map artifacts', status: 'completed', priority: 'high' }, { id: 'b', content: 'Build UI', status: 'in_progress', priority: 'high' }],
  references: [{ kind: 'feature_flag', value: 'board' }],
}
const fixture: BoardView = {
  targetId: brief.targetId!, rev: 1,
  items: [
    { key: 'canvas:/spec', title: 'Design canvas', kind: 'canvas', source: 'agent', ref: { path: '/spec', manifest: 'canvas.json' }, state: 'closed', addedAt: 10, updatedAt: 10, origin: { at: 10, agentSession: { provider: 'claude', id: 'conversation-1' } }, caption: 'Layout choices' },
    { key: 'url:https://example.com', title: 'Reference docs', kind: 'link', source: 'auto', ref: { url: 'https://example.com' }, state: 'open', addedAt: 30, updatedAt: 30 },
    { key: 'file:/tmp/proof.png', title: 'Proof screenshot', kind: 'screenshot', source: 'user', ref: { path: '/tmp/proof.png' }, state: 'open', addedAt: 20, updatedAt: 20 },
  ], groups: [{ id: 'spec', title: 'Spec', by: 'agent', tone: 'accent', x: 0, y: 0, w: 480, h: 250 }], placements: { 'canvas:/spec': { group: 'spec', x: 12, y: 40 } }, links: [],
}
function setup(initial = fixture) {
  let server = structuredClone(initial)
  const api: BoardsApiClient = {
    ...createBoardsApi('', vi.fn()),
    get: vi.fn(async () => structuredClone(server)),
    group: vi.fn(async (_target, patch, id) => {
      const group: BoardGroup = { title: 'New group', x: 0, y: 0, w: 464, h: 222, ...server.groups.find((g) => g.id === id), ...patch, id: id ?? patch.id!, by: 'user' }
      server = { ...server, rev: server.rev + 1, groups: [...server.groups.filter((g) => g.id !== group.id), group] }
      return structuredClone(group)
    }),
    place: vi.fn(async (_target, key, placement) => { server = { ...boardPlaced(server, key, placement), rev: server.rev + 1 }; return structuredClone(server) }),
    patch: vi.fn(async (_target, key, patch) => { server = { ...server, rev: server.rev + 1, items: server.items.map((item) => item.key === key ? { ...item, ...patch } : item) } }),
    remove: vi.fn(async (_target, key) => { server = { ...server, rev: server.rev + 1, items: server.items.filter((item) => item.key !== key) } }),
    revive: vi.fn(async () => ({ webPaneId: 'w-revived' })), reveal: vi.fn(async () => {}),
  }
  return { api, props: { brief, paneLabel: 'api', boardApi: api, revealInFinder: true }, update: (next: BoardView) => { server = next } }
}
const showByType = () => fireEvent.click(screen.getByRole('button', { name: 'By type' }))
const openItem = (title: string) => fireEvent.click(screen.getByRole('button', { name: `Quick look: ${title}` }))

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 800, height: 600, left: 0, right: 800, top: 0, bottom: 600, x: 0, y: 0, toJSON() {} })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => window.setTimeout(() => cb(0), 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  HTMLElement.prototype.scrollIntoView = vi.fn()
  HTMLElement.prototype.setPointerCapture = vi.fn()
  HTMLElement.prototype.hasPointerCapture = vi.fn(() => false)
  HTMLElement.prototype.releasePointerCapture = vi.fn()
  vi.stubGlobal('PointerEvent', MouseEvent)
})
afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('BoardTile', () => {
  it.each([
    { label: 'no agent', agentStatus: undefined, chatSession: undefined, available: false },
    { label: 'a terminal agent', agentStatus: { provider: 'codex' as const, status: 'done' as const }, chatSession: undefined, available: true },
    { label: 'a chat owner', agentStatus: undefined, chatSession: { provider: 'claude' as const, status: 'idle' as const }, available: true },
  ])('keeps the same Tidy name/title before a brief and after it is dropped with $label', async ({ agentStatus, chatSession, available }) => {
    // Neither a stale board response nor a historical brief establishes current ownership.
    const { props, api } = setup({ ...fixture, tidyAgent: { provider: 'opencode', working: true } })
    const fallback: SessionBrief = { ...brief, headline: 'Board', state: 'unknown', updatedAt: 0, tasks: [], references: [] }
    const view = render(<BoardTile {...props} brief={fallback} empty hookConnected={false} agentStatus={agentStatus} chatSession={chatSession} />)
    await screen.findByLabelText('Board canvas')
    const control = () => screen.getByRole('button', { name: '✦ Tidy' })
    const appearance = () => ({ name: control().textContent, title: control().parentElement?.getAttribute('title'), disabled: control().hasAttribute('disabled') })
    const before = appearance()
    expect(control()).toHaveAccessibleName('✦ Tidy')
    expect(control().hasAttribute('disabled')).toBe(!available)
    view.rerender(<BoardTile {...props} brief={{ ...brief, agentSession: { provider: 'opencode', id: 'historical-session' } }} agentStatus={agentStatus} chatSession={chatSession} />)
    expect(appearance()).toEqual(before)
    // Dropping a brief can leave a different fallback object with old conversation fields.
    view.rerender(<BoardTile {...props} brief={{ ...fallback, agentSession: { provider: 'opencode', id: 'historical-session' }, agentSessionEnded: true }} empty hookConnected={false} agentStatus={agentStatus} chatSession={chatSession} />)
    expect(appearance()).toEqual(before)
    expect(control()).toHaveAccessibleName('✦ Tidy')
    expect(api.get).toHaveBeenCalledOnce()
  })
  it('shows the same no-agent Tidy name/title while loading and after a brief is dropped', async () => {
    const { props, api } = setup()
    let resolve!: (value: BoardView) => void
    vi.mocked(api.get).mockImplementationOnce(() => new Promise<BoardView>((done) => { resolve = done }))
    const fallback = { ...brief, state: 'unknown' as const, headline: 'Board', updatedAt: 0 }
    const view = render(<BoardTile {...props} brief={fallback} empty hookConnected={false} />)
    const before = screen.getByRole('button', { name: '✦ Tidy' })
    const title = before.parentElement?.getAttribute('title')
    expect(title).toBe('This pane has no agent. Start an agent to tidy its board.')
    expect(before).toBeDisabled()
    view.rerender(<BoardTile {...props} brief={brief} />)
    await act(async () => resolve(fixture))
    view.rerender(<BoardTile {...props} brief={fallback} empty hookConnected={false} />)
    const after = screen.getByRole('button', { name: '✦ Tidy' })
    expect(after).toHaveAccessibleName('✦ Tidy')
    expect(after.parentElement?.getAttribute('title')).toBe(title)
    expect(after).toBeDisabled()
    expect(api.get).toHaveBeenCalledOnce()
  })
  it('refreshes agent availability without a board mutation, then streams Tidy banner and completion toast', async () => {
    const { props, api, update } = setup()
    const rendered = render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas')
    expect(screen.getByRole('button', { name: '✦ Tidy' })).toBeDisabled()
    update({ ...fixture, tidyAgent: { provider: 'codex', working: false } })
    rendered.rerender(<BoardTile {...props} agentStatus={{ provider: 'codex', status: 'done' }} />)
    await waitFor(() => expect(screen.getByRole('button', { name: '✦ Tidy' })).toBeEnabled())
    expect(api.get).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '✦ Tidy' }))
    expect(screen.getByRole('dialog', { name: 'Tidy this board' })).toHaveTextContent('codex · idle')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    const tidy = { id: 'tidy-session', scope: 'unplaced' as const, status: 'queued' as const, requestedAt: Date.now(), userChangesSince: 0, undoAvailable: false }
    update({ ...fixture, rev: 2, tidy, tidyAgent: { provider: 'codex', working: true } })
    act(() => publishBoardChange({ host: 'local', targetId: fixture.targetId, rev: 2 }))
    expect(await screen.findByText('Waiting for codex to finish its turn…')).toBeInTheDocument()
    update({ ...fixture, rev: 3, tidy: { ...tidy, status: 'done', summary: 'Sorted evidence', finishedAt: Date.now(), undoAvailable: true } })
    act(() => publishBoardChange({ host: 'local', targetId: fixture.targetId, rev: 3 }))
    expect(await screen.findByText('✦ Sorted evidence')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
  })
  it('shows the newest six closed tiles above the type rows and opens them through Board quick look', async () => {
    const { props, api } = setup({ ...fixture, items: [...fixture.items.slice(1), ...Array.from({ length: 8 }, (_, i) => ({ ...fixture.items[0], key: `canvas:${i}`, title: `Closed ${i}`, closedAt: i, updatedAt: 100 - i }))] })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); showByType()
    const recent = screen.getByRole('region', { name: 'Recently closed' })
    expect(within(recent).getAllByRole('button').map((node) => node.textContent)).toEqual(['Closed 7', 'Closed 6', 'Closed 5', 'Closed 4', 'Closed 3', 'Closed 2'])
    expect(recent.parentElement?.firstElementChild).toBe(recent)
    fireEvent.click(within(recent).getByRole('button', { name: 'Open recently closed: Closed 7' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reopen in a tile' }))
    await waitFor(() => expect(api.revive).toHaveBeenCalledWith(brief.targetId, 'canvas:7', brief.paneId))
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(document.querySelector('.pane-worklog-closed-tabs')).toBeNull()
  })
  it('omits Recently closed when there are no closed tiles', async () => {
    const { props } = setup({ ...fixture, items: fixture.items.slice(1) })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); showByType()
    expect(screen.queryByLabelText('Recently closed')).toBeNull()
  })
  it('shows the brief, tasks, default Board view and groups without embedding live frames', async () => {
    const { props, api } = setup()
    const { container } = render(<BoardTile {...props} />)
    expect(screen.getByLabelText('Brief strip')).toHaveTextContent('Build the board')
    expect(screen.getByLabelText('Brief strip')).toHaveTextContent('1/2 tasks')
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1')
    expect(screen.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true')
    expect(await screen.findByLabelText('Group: Spec')).toHaveTextContent('placed by agent')
    expect(api.get).toHaveBeenCalledOnce()
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.querySelector('.board-details')).toHaveAttribute('hidden')
  })
  it('persists view choice by target and host, tolerating unavailable storage', async () => {
    const { props } = setup()
    const first = render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas')
    showByType()
    expect(localStorage.getItem(`commando.board.local:${brief.targetId}.view`)).toBe('type')
    first.unmount()
    render(<BoardTile {...props} />)
    expect(screen.getByRole('button', { name: 'By type' })).toHaveAttribute('aria-pressed', 'true')
    await screen.findByLabelText('Canvases & redlines & guides')
  })
  it('lists only unplaced items newest first and searches titles, captions and URLs', async () => {
    const { props } = setup()
    render(<BoardTile {...props} />)
    const inbox = await screen.findByLabelText('Unplaced inbox')
    expect(within(inbox).getAllByRole('button').map((node) => node.getAttribute('aria-label'))).toEqual(['Quick look: Reference docs', 'Quick look: Proof screenshot'])
    fireEvent.change(screen.getByRole('textbox', { name: 'Search board' }), { target: { value: 'layout' } })
    expect(screen.getByRole('button', { name: 'Quick look: Design canvas' })).toBeInTheDocument()
    expect(within(inbox).queryByRole('button')).toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search board' }), { target: { value: 'example.com' } })
    expect(within(inbox).getAllByRole('button')).toHaveLength(1)
  })
  it('shows type counts and state chips and applies type and closed filters', async () => {
    const { props } = setup()
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); showByType()
    const filters = screen.getByRole('group', { name: 'Filter by type' })
    expect(within(filters).getByRole('button', { name: 'All 3' })).toBeInTheDocument()
    expect(within(filters).getByRole('button', { name: 'Canvases & redlines & guides 1' })).toBeInTheDocument()
    expect(within(filters).getByRole('button', { name: 'Pull requests 0' })).toBeInTheDocument()
    expect(screen.getByText('Closed (revive)')).toBeInTheDocument()
    fireEvent.click(within(filters).getByRole('button', { name: 'Links 1' }))
    expect(screen.queryByRole('button', { name: 'Quick look: Design canvas' })).toBeNull()
    fireEvent.click(within(filters).getByRole('button', { name: 'Closed tiles' }))
    expect(screen.queryByRole('button', { name: 'Quick look: Reference docs' })).toBeNull()
    expect(screen.getByText('No matching items.')).toBeInTheDocument()
    fireEvent.click(within(filters).getByRole('button', { name: 'All 1' }))
    expect(screen.getByRole('button', { name: 'Quick look: Design canvas' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Quick look: Proof screenshot' })).toBeNull()
  })
  it('includes snapshots in Closed tiles and updates the type counts', async () => {
    const { props } = setup({ ...fixture, items: [...fixture.items,
      { ...fixture.items[0], key: 'page:snapshot', kind: 'page', title: 'Saved page', state: 'snapshot' },
      { ...fixture.items[0], key: 'canvas:open', title: 'Open canvas', state: 'open' },
      { ...fixture.items[0], key: 'canvas:missing', title: 'Gone canvas', state: 'missing' },
    ] })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); showByType()
    fireEvent.click(screen.getByRole('button', { name: 'Closed tiles' }))
    const filters = screen.getByRole('group', { name: 'Filter by type' })
    expect(within(filters).getByRole('button', { name: 'All 2' })).toBeInTheDocument()
    expect(within(filters).getByRole('button', { name: 'Links 1' })).toBeInTheDocument()
    expect(within(filters).getByRole('button', { name: 'Screenshots & video 0' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^Quick look:/ }).map((node) => node.getAttribute('aria-label'))).toEqual(['Quick look: Design canvas', 'Quick look: Saved page'])
  })
  it('opens the unchanged worklog, edits the original note store and preserves hidden attention', async () => {
    const { props } = setup(), attention = vi.fn()
    const { rerender, container } = render(<BoardTile {...props} onAttentionChange={attention} />)
    await screen.findByLabelText('Board canvas')
    rerender(<BoardTile {...props} onAttentionChange={attention} brief={{ ...brief, updates: [{ id: 'new', paneId: '%12', kind: 'check', text: 'Verified', source: 'agent', createdAt: 2 }] }} />)
    await waitFor(() => expect(attention).toHaveBeenLastCalledWith('%12', true, false))
    fireEvent.click(screen.getByRole('button', { name: 'My notes' }))
    const note = screen.getByRole('textbox', { name: 'Note for api' })
    fireEvent.change(note, { target: { value: 'Remember this decision' } })
    expect(JSON.parse(localStorage.getItem(`commando.pane-worklog.${brief.targetId}`)!)).toMatchObject({ note: 'Remember this decision' })
    expect(container.querySelectorAll('.pane-worklog')).toHaveLength(1)
    expect(screen.getByLabelText('Worklog for api')).toHaveTextContent('Verified')
    expect(screen.getByLabelText('Worklog for api')).toHaveTextContent('Map artifacts')
    await waitFor(() => expect(attention).toHaveBeenLastCalledWith('%12', false, false))
    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))
    expect(container.querySelector('.board-details')).toHaveAttribute('hidden')
    fireEvent.click(screen.getByRole('button', { name: 'Terms · 1' }))
    expect(screen.getByLabelText('Important terms for api')).toHaveTextContent('board')
  })
  it('refetches only newer revisions for this target/host and defers hidden changes until show', async () => {
    const { props, api, update } = setup()
    const tile = render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas')
    act(() => { publishBoardChange({ targetId: brief.targetId!, rev: 1, host: 'local' }); publishBoardChange({ targetId: 'other', rev: 10, host: 'local' }); publishBoardChange({ targetId: brief.targetId!, rev: 10, host: 'remote' }) })
    expect(api.get).toHaveBeenCalledTimes(1)
    update({ ...fixture, rev: 2 })
    act(() => publishBoardChange({ targetId: brief.targetId!, rev: 2, host: 'local' }))
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    tile.rerender(<BoardTile {...props} visible={false} />)
    update({ ...fixture, rev: 3 })
    act(() => publishBoardChange({ targetId: brief.targetId!, rev: 3, host: 'local' }))
    expect(api.get).toHaveBeenCalledTimes(2)
    tile.rerender(<BoardTile {...props} visible />)
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(3))
    act(() => publishBoardRefresh('local'))
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(4))
    tile.unmount()
    act(() => publishBoardChange({ targetId: brief.targetId!, rev: 4, host: 'local' }))
    expect(api.get).toHaveBeenCalledTimes(4)
  })
  it('does not fetch before the mounted tab becomes visible', async () => {
    const { props, api } = setup()
    const tile = render(<BoardTile {...props} visible={false} />)
    expect(api.get).not.toHaveBeenCalled()
    tile.rerender(<BoardTile {...props} visible />)
    await screen.findByLabelText('Board canvas')
    expect(api.get).toHaveBeenCalledOnce()
  })
  it('places an inbox item into a group with an optimistic update', async () => {
    sessionStorage.setItem(`commando.board.local:${brief.targetId}.camera`, JSON.stringify({ x: 24, y: 24, scale: 1 }))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 800, height: 600, left: 0, right: 800, top: 0, bottom: 600, x: 0, y: 0, toJSON() {} })
    const { props, api } = setup()
    const { container } = render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas')
    let finish!: (board: BoardView) => void
    vi.mocked(api.place).mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const stage = container.querySelector('.board-canvas')!
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Quick look: Reference docs' }), { button: 0, clientX: 850, clientY: 100 })
    fireEvent.pointerMove(stage, { clientX: 150, clientY: 120 })
    fireEvent.pointerUp(stage, { clientX: 150, clientY: 120 })
    expect(api.place).toHaveBeenCalledWith(brief.targetId, 'url:https://example.com', { group: 'spec' })
    expect(within(screen.getByLabelText('Unplaced inbox')).queryByRole('button', { name: 'Quick look: Reference docs' })).toBeNull()
    act(() => finish(boardPlaced(fixture, 'url:https://example.com', { group: 'spec' })))
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
  })
  it('snaps free placement to 10px and rolls back failed drops', async () => {
    sessionStorage.setItem(`commando.board.local:${brief.targetId}.camera`, JSON.stringify({ x: 24, y: 24, scale: 1 }))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 800, height: 600, left: 0, right: 800, top: 0, bottom: 600, x: 0, y: 0, toJSON() {} })
    const { props, api } = setup()
    vi.mocked(api.place).mockRejectedValue(new Error('Placement failed'))
    const { container } = render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas')
    const stage = container.querySelector('.board-canvas')!
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Quick look: Reference docs' }), { button: 0, clientX: 850, clientY: 100 })
    fireEvent.pointerMove(stage, { clientX: 650, clientY: 350 })
    fireEvent.pointerUp(stage, { clientX: 650, clientY: 350 })
    expect(api.place).toHaveBeenCalledWith(brief.targetId, 'url:https://example.com', { x: 630, y: 330, fixed: true })
    expect(await screen.findByRole('alert')).toHaveTextContent('Placement failed')
    expect(within(screen.getByLabelText('Unplaced inbox')).getByRole('button', { name: 'Quick look: Reference docs' })).toBeInTheDocument()
  })
  it('renders cached PR titles and status using existing PR badges', async () => {
    const item = { ...fixture.items[0], key: 'pr:acme/app#42', title: 'Fallback PR', kind: 'pr' as const, ref: { pr: { repo: 'acme/app', number: 42 } } }
    const { props } = setup({ ...fixture, items: [item], placements: {} })
    render(<BoardTile {...props} panePrs={{ targetId: brief.targetId!, totalCount: 1, fetchedAt: 1, truncated: false, pullRequests: [{ repo: 'acme/app', number: 42, title: 'Fresh PR title', url: 'https://github.com/acme/app/pull/42', state: 'open', isDraft: false, createdAt: '', updatedAt: '', additions: 12, deletions: 2, checks: null, conflicting: false, unresolvedThreads: 0, threadsTruncated: false, reviewDecision: 'approved' }] }} />)
    await screen.findByLabelText('Board canvas'); showByType()
    expect(screen.getByRole('button', { name: 'Quick look: Fresh PR title' })).toHaveTextContent('+12')
    expect(screen.getByText('approved')).toBeInTheDocument()
  })
  it('uses lazy 320/960 host-aware thumbnails and replaces broken images with kind placeholders', async () => {
    localStorage.setItem('commando.active-host', 'build-host')
    const item = { ...fixture.items[0], thumb: { hash: 'a'.repeat(64), w: 960, h: 600 } }
    const { props } = setup({ ...fixture, items: [item] })
    const { container } = render(<HostProvider><BoardTile {...props} token="owner" /></HostProvider>)
    await screen.findByLabelText('Board canvas')
    const img = container.querySelector('img')!
    expect(img).toHaveAttribute('loading', 'lazy'); expect(img).toHaveAttribute('decoding', 'async')
    expect(img.getAttribute('srcset')).toContain(`/h/build-host${boardThumbPath(item.thumb.hash, 960)}?token=owner 960w`)
    fireEvent.error(img)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('.board-placeholder')).toHaveTextContent('Canvas')
  })
  it('culls distant cards and changes detail at zoom thresholds using one world transform', async () => {
    sessionStorage.setItem(`commando.board.local:${brief.targetId}.camera`, JSON.stringify({ x: 24, y: 24, scale: 1 }))
    const near = { ...fixture.items[0], thumb: { hash: 'b'.repeat(64), w: 960, h: 600 } }
    const far = { ...near, key: 'canvas:/far', title: 'Distant artifact' }
    const { props } = setup({ ...fixture, items: [near, far], placements: { ...fixture.placements, [far.key]: { x: 20000, y: 20000 } } })
    const { container } = render(<BoardTile {...props} />)
    const viewport = await screen.findByLabelText('Board canvas')
    const world = container.querySelector<HTMLElement>('.board-world')!
    expect(screen.queryByRole('button', { name: 'Quick look: Distant artifact' })).toBeNull()
    fireEvent.wheel(viewport, { ctrlKey: true, deltaY: 80, clientX: 100, clientY: 100 })
    expect(world).toHaveClass('lod-thumbnail')
    expect(world.querySelector('img')).not.toHaveAttribute('srcset')
    expect(world.querySelector('.board-state')).toBeNull()
    expect(world.style.transform).toContain('scale(0.449')
    fireEvent.wheel(viewport, { ctrlKey: true, deltaY: 100, clientX: 100, clientY: 100 })
    expect(world).toHaveClass('lod-groups')
    expect(world.querySelector('img')).toBeNull()
    expect(world.querySelector('.board-group')).toHaveTextContent('Spec')
  })
  it('shows a centered host-aware favicon and site name when a link has no preview image', async () => {
    localStorage.setItem('commando.active-host', 'build-host')
    const favicon = 'f'.repeat(64)
    const link = { ...fixture.items[1], preview: { favicon, siteName: 'Reference site' } }
    const { props } = setup({ ...fixture, items: [link], placements: {} })
    const { container } = render(<HostProvider><BoardTile {...props} token="owner" /></HostProvider>)
    await screen.findByLabelText('Board canvas')
    expect(container.querySelector('.board-favicon img')).toHaveAttribute('src', `/h/build-host${boardThumbPath(favicon, 320)}?token=owner`)
    expect(container.querySelector('.board-favicon')).toHaveTextContent('Reference site')
    expect(container.querySelector('.board-placeholder')).toBeNull()
    fireEvent.error(container.querySelector('.board-favicon img')!)
    expect(container.querySelector('.board-placeholder')).toHaveTextContent('Link')
  })
  it('fits the full content on first load and keeps camera changes across views and revisits', async () => {
    const key = `commando.board.local:${brief.targetId}.camera`
    const { props } = setup()
    const tile = render(<BoardTile {...props} />)
    const viewport = await screen.findByLabelText('Board canvas')
    expect(storedBoardCamera(key)).toEqual({ x: 160, y: 175, scale: 1 })
    fireEvent.wheel(viewport, { deltaX: 40, deltaY: 70 })
    const moved = storedBoardCamera(key)!
    expect(moved).toEqual({ x: 120, y: 105, scale: 1 })
    showByType()
    fireEvent.click(screen.getByRole('button', { name: 'Board' }))
    expect(document.querySelector<HTMLElement>('.board-world')!.style.transform).toBe('translate(120px, 105px) scale(1)')
    tile.unmount()
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas')
    expect(document.querySelector<HTMLElement>('.board-world')!.style.transform).toBe('translate(120px, 105px) scale(1)')
  })
  it('fits when returning to Board without a saved camera, and ignores search and later board refreshes', async () => {
    const key = `commando.board.local:${brief.targetId}.camera`
    const { props, update } = setup()
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); showByType()
    sessionStorage.removeItem(key)
    const large = { ...fixture, rev: 2, groups: [{ ...fixture.groups[0], x: 1000, y: 500, w: 1600, h: 800 }] }
    update(large)
    await act(async () => publishBoardChange({ targetId: brief.targetId!, rev: 2, host: 'local' }))
    fireEvent.click(screen.getByRole('button', { name: 'Board' }))
    await waitFor(() => expect(storedBoardCamera(key)?.scale).toBeLessThan(1))
    const fitted = storedBoardCamera(key)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search board' }), { target: { value: 'not found' } })
    expect(storedBoardCamera(key)).toEqual(fitted)
    fireEvent.click(screen.getByRole('button', { name: 'Fit' }))
    expect(storedBoardCamera(key)).toEqual(fitted)
  })
  it('remembers camera movement on an empty board', async () => {
    const key = `commando.board.local:${brief.targetId}.camera`
    const { props } = setup({ ...fixture, items: [], groups: [], placements: {} })
    render(<BoardTile {...props} />)
    const viewport = await screen.findByLabelText('Board canvas')
    fireEvent.wheel(viewport, { deltaX: 10, deltaY: 20 })
    expect(storedBoardCamera(key)).toEqual({ x: 14, y: 4, scale: 1 })
    showByType(); fireEvent.click(screen.getByRole('button', { name: 'Board' }))
    expect(document.querySelector<HTMLElement>('.board-world')!.style.transform).toBe('translate(14px, 4px) scale(1)')
  })
  it.each(['null', '{bad', '{"x":0,"y":0,"scale":0}', '{"x":0,"y":0,"scale":3}', '{"x":0,"y":"0","scale":1}'])('ignores invalid saved camera %s', (value) => {
    sessionStorage.setItem('camera', value)
    expect(storedBoardCamera('camera')).toBeNull()
  })
  it('makes every narrow closed tile reachable, including snapshots beyond the six recent cards', async () => {
    vi.stubGlobal('ResizeObserver', class { constructor(private cb: ResizeObserverCallback) {} observe() { this.cb([], this as unknown as ResizeObserver) } disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 350, height: 600, left: 0, right: 350, top: 0, bottom: 600, x: 0, y: 0, toJSON() {} })
    const closed = Array.from({ length: 9 }, (_, i) => ({ ...fixture.items[0], key: `page:closed-${i}`, title: `Closed ${i}`, kind: 'page' as const, state: i === 0 ? 'snapshot' as const : 'closed' as const, addedAt: i, closedAt: i, ref: { url: `http://localhost/${i}`, engine: i === 0 ? 'chromium' as const : 'webkit' as const } }))
    const { props, api } = setup({ ...fixture, items: closed })
    render(<BoardTile {...props} />)
    const toggle = await screen.findByRole('button', { name: 'Recently closed (9)' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    const list = within(screen.getByRole('region', { name: 'Recently closed' }))
    expect(list.getAllByRole('button', { name: /^Reopen / })).toHaveLength(9)
    expect(list.getAllByRole('button', { name: /^Forget / })).toHaveLength(9)
    expect(list.getByText('Page · Chromium')).toBeInTheDocument()
    fireEvent.click(list.getByRole('button', { name: 'Reopen Closed 0' }))
    await waitFor(() => expect(api.revive).toHaveBeenCalledWith(brief.targetId, 'page:closed-0', brief.paneId))
    await waitFor(() => expect(list.getByRole('button', { name: 'Forget Closed 0' })).toBeEnabled())
    fireEvent.click(list.getByRole('button', { name: 'Forget Closed 0' }))
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith(brief.targetId, 'page:closed-0'))
    await waitFor(() => expect(list.queryByRole('button', { name: 'Reopen Closed 0' })).toBeNull())
    expect(list.getAllByRole('button', { name: /^Reopen / })).toHaveLength(8)
  })
  it('renders compact Recent, counts and tasks when the tile is narrower than 420px', async () => {
    vi.stubGlobal('ResizeObserver', class { constructor(private cb: ResizeObserverCallback) {} observe() { this.cb([], this as unknown as ResizeObserver) } disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 400, height: 600, left: 0, right: 400, top: 0, bottom: 600, x: 0, y: 0, toJSON() {} })
    const { props } = setup()
    const { container } = render(<BoardTile {...props} />)
    expect(await screen.findByText('Recent')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open board ↗' })).toBeDisabled()
    expect(screen.getByText('Widen this tile to open the board.')).toBeInTheDocument()
    expect(container.querySelector('.board-filmstrip')?.children).toHaveLength(3)
    expect(container.querySelector('.board-compact-tasks')).toHaveTextContent('Build UI')
    expect(screen.queryByLabelText('Board canvas')).toBeNull()
  })
})

describe('Board quick look', () => {
  it('revives, reveals, copies and pins from quick look; removal requires confirmation', async () => {
    const { props, api } = setup()
    const copy = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas')
    openItem('Design canvas')
    let dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('conversation-1')
    expect(dialog).toHaveTextContent('Layout choices')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reveal in Finder' }))
    await waitFor(() => expect(api.reveal).toHaveBeenCalledWith(brief.targetId, 'canvas:/spec'))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Copy path' })).toBeEnabled())
    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy path' }))
    await waitFor(() => expect(copy).toHaveBeenCalledWith('/spec'))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Pin' })).toBeEnabled())
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pin' }))
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(brief.targetId, 'canvas:/spec', { pinned: true }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Unpin' })).toBeEnabled())
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reopen in a tile' }))
    await waitFor(() => expect(api.revive).toHaveBeenCalledWith(brief.targetId, 'canvas:/spec', '%12'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    openItem('Design canvas'); dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove from board' }))
    expect(api.remove).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm removal' }))
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith(brief.targetId, 'canvas:/spec'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
  it('reveals a returned file path through the item route after revive', async () => {
    const { props, api } = setup()
    vi.mocked(api.revive).mockResolvedValue({ path: '/tmp/proof.png' })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); openItem('Proof screenshot')
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(api.reveal).toHaveBeenCalledWith(brief.targetId, 'file:/tmp/proof.png'))
  })
  it('hides Reveal when the host lacks the capability, and Escape restores focus', async () => {
    const { props, api } = setup()
    render(<BoardTile {...props} revealInFinder={false} />)
    await screen.findByLabelText('Board canvas'); openItem('Proof screenshot')
    expect(screen.queryByRole('button', { name: 'Reveal in Finder' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open' })).toBeDisabled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Quick look: Proof screenshot' })).toHaveFocus()
    expect(api.reveal).not.toHaveBeenCalled()
  })
  it.each([
    ['canvas', 'open', 'Reopen in a tile'], ['slides', 'closed', 'Reopen in a tile'], ['guide', 'snapshot', 'Open snapshot'],
    ['redline', 'missing', 'Gone'], ['page', 'open', 'Open link'], ['link', 'open', 'Open link'], ['page', 'snapshot', 'Open snapshot'],
  ] as const)('uses the %s / %s primary action %s', async (kind, state, label) => {
    const item = { ...fixture.items[0], kind, state }
    const { props, api } = setup({ ...fixture, items: [item], placements: {} })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); openItem(item.title)
    if (kind === 'link') expect(screen.getByRole('dialog').querySelector('.board-state')).toBeNull()
    const action = screen.getByRole('button', { name: label })
    if (state === 'missing') expect(action).toBeDisabled()
    else {
      fireEvent.click(action)
      await waitFor(() => expect(api.revive).toHaveBeenCalledWith(brief.targetId, item.key, brief.paneId))
    }
  })
  it('opens PRs through the existing App callback without reviving a web tile', async () => {
    const item = { ...fixture.items[0], key: 'pr:acme/app#42', kind: 'pr' as const, ref: { pr: { repo: 'acme/app', number: 42 } }, state: 'open' as const }
    const { props, api } = setup({ ...fixture, items: [item], placements: {} }), onOpenPr = vi.fn()
    render(<BoardTile {...props} onOpenPr={onOpenPr} />)
    await screen.findByLabelText('Board canvas'); openItem(item.title)
    expect(screen.getByRole('dialog').querySelector('.board-state')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open PR' }))
    expect(onOpenPr).toHaveBeenCalledWith('acme/app', 42)
    expect(api.revive).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
  it.each(['screenshot', 'video', 'file'] as const)('opens %s files and reveals the returned path', async (kind) => {
    const item = { ...fixture.items[2], kind, state: 'open' as const }
    const { props, api } = setup({ ...fixture, items: [item], placements: {} })
    vi.mocked(api.revive).mockResolvedValue({ path: item.ref.path })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); openItem(item.title)
    expect(screen.getByRole('dialog').querySelector('.board-state')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(api.reveal).toHaveBeenCalledWith(brief.targetId, item.key))
  })
  it('shows missing files as Missing and disables Open', async () => {
    const item = { ...fixture.items[2], state: 'missing' as const }
    const { props } = setup({ ...fixture, items: [item], placements: {} })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); openItem(item.title)
    expect(within(screen.getByRole('dialog')).getByText('Missing')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open' })).toBeDisabled()
  })
  it('shows clipping text large without an image, duplicated caption or primary action', async () => {
    const item = { ...fixture.items[0], kind: 'clip' as const, title: 'Keep the oldest id', caption: 'Keep the oldest id', tone: 'decision' as const, state: 'open' as const }
    const { props } = setup({ ...fixture, items: [item], placements: {} })
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); openItem(item.title)
    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('.board-clip-text.is-large blockquote')).toHaveTextContent(item.caption)
    expect(within(dialog).getAllByText(item.caption)).toHaveLength(1)
    expect(dialog.querySelector('.board-primary, .board-preview, .board-state')).toBeNull()
  })
  it('reverts a failed pin and shows the error inside quick look', async () => {
    const { props, api } = setup()
    vi.mocked(api.patch).mockRejectedValue(new Error('Unable to save pin'))
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); openItem('Design canvas')
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('Unable to save pin')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pin' })).toBeEnabled())
    expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull()
  })
  it('reports reveal errors and keeps quick look available', async () => {
    const { props, api } = setup()
    vi.mocked(api.reveal).mockRejectedValue(new Error('This host cannot reveal files'))
    render(<BoardTile {...props} />)
    await screen.findByLabelText('Board canvas'); openItem('Design canvas')
    fireEvent.click(screen.getByRole('button', { name: 'Reveal in Finder' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This host cannot reveal files')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

it.each([
  ['https://linear.app/team/issue/KEY-123/fix-profiles', 'KEY-123 · Fix profiles', 'Linear'],
  ['https://figma.com/design/key/Profile-Settings', 'Profile Settings', 'Figma'],
  ['https://acme.atlassian.net/browse/KEY-123', 'KEY-123', 'Jira'],
])('shows %s as a service card in Board, Links and Quick look, opening through the link flow', async (url, title, service) => {
  const key = `url:${url}`
  const { props, api } = setup({ ...fixture, items: [{ ...fixture.items[1], key, title: title!, ref: { url }, thumb: { hash: 'a'.repeat(64), w: 960, h: 600 } }], placements: { [key]: { group: 'spec', x: 12, y: 40 } } })
  render(<BoardTile {...props} />)
  await screen.findByLabelText('Board canvas')
  const card = screen.getByRole('button', { name: `Quick look: ${title}` })
  expect(card.querySelector('.board-work-service')).toHaveTextContent(service!)
  expect(card.querySelector('img')).toBeNull()
  showByType()
  expect(screen.getByRole('heading', { name: /Links/ })).toBeInTheDocument()
  openItem(title!)
  const dialog = screen.getByRole('dialog', { name: `Quick look: ${title}` })
  expect(dialog.querySelector('.board-work-card.is-large')).toHaveTextContent(new URL(url!).hostname)
  fireEvent.click(within(dialog).getByRole('button', { name: `Open in ${service}` }))
  await waitFor(() => expect(api.revive).toHaveBeenCalledWith(brief.targetId, key, brief.paneId))
})

it.each([false, true])('creates a fully visible group and saves a focused rename at 55%% (viewport occupied=%s)', async (occupied) => {
  const cameraKey = `commando.board.local:${brief.targetId}.camera`
  const initialCamera = { x: 0, y: 0, scale: .55 }
  sessionStorage.setItem(cameraKey, JSON.stringify(initialCamera))
  // A 760px Board tile has only 580px of canvas after the Unplaced column.
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
    const width = this.classList.contains('board-viewport') ? 580 : 760
    return { width, height: 500, left: 1015, right: 1015 + width, top: 150, bottom: 650, x: 1015, y: 150, toJSON() {} }
  })
  const obstacle = occupied ? { x: -1000, y: -1000, w: 4000, h: 4000 } : { x: 0, y: 0, w: 400, h: 1000 }
  const initial: BoardView = { ...fixture, groups: [{ ...fixture.groups[0], ...obstacle }] }
  const { api, props } = setup(initial)
  render(<BoardTile {...props} />)
  await screen.findByLabelText('Board canvas')
  fireEvent.click(screen.getByRole('button', { name: '＋ Group' }))
  const input = await screen.findByRole('textbox', { name: 'Group title' }) as HTMLInputElement
  await waitFor(() => expect(input).toHaveFocus())
  expect(input.selectionStart).toBe(0)
  expect(input.selectionEnd).toBe('New group'.length)
  const created = vi.mocked(api.group).mock.calls[0][1] as BoardGroup
  const camera = storedBoardCamera(cameraKey)!
  // Assert transformed screen bounds, rather than merely checking DOM visibility in jsdom.
  expect(1015 + camera.x + created.x * camera.scale).toBeGreaterThanOrEqual(1015 + 16 - 1e-8)
  expect(1015 + camera.x + (created.x + created.w) * camera.scale).toBeLessThanOrEqual(1595 - 16 + 1e-8)
  expect(150 + camera.y + created.y * camera.scale).toBeGreaterThanOrEqual(150 + 16 - 1e-8)
  expect(150 + camera.y + (created.y + created.h) * camera.scale).toBeLessThanOrEqual(650 - 16 + 1e-8)
  expect(created.x + created.w + 20 <= obstacle.x || created.x >= obstacle.x + obstacle.w + 20
    || created.y + created.h + 20 <= obstacle.y || created.y >= obstacle.y + obstacle.h + 20).toBe(true)
  if (occupied) expect(camera).not.toEqual(initialCamera)
  else expect(camera).toEqual(initialCamera)
  expect(camera.scale).toBe(.55)
  fireEvent.change(document.activeElement!, { target: { value: 'Ship' } })
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
  await waitFor(() => expect(api.group).toHaveBeenLastCalledWith(brief.targetId, { title: 'Ship' }, created.id))
  expect(await screen.findByLabelText('Group: Ship')).toHaveTextContent('Ship')
  expect(screen.queryByRole('textbox', { name: 'Group title' })).toBeNull()
})
