// @vitest-environment jsdom
import { useRef } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BoardSelectionCapture } from './BoardSelectionCapture'
import { BoardCaptureMenu } from './BoardCaptureMenu'
import { boundedBoardClip } from './BoardClipPopover'
const requests: { url: string; body: Record<string, unknown> }[] = []
function ChatSelection() {
  const root = useRef<HTMLDivElement>(null)
  return <div ref={root}><div data-chat-item-id="42"><p>Compare identities case insensitively</p></div><textarea defaultValue="private draft" /><BoardSelectionCapture root={root} paneId="%1" conversation="chat-one" /></div>
}
afterEach(() => { cleanup(); window.getSelection()?.removeAllRanges(); vi.unstubAllGlobals(); vi.restoreAllMocks(); requests.length = 0 })
function mockFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url, options) => { requests.push({ url: String(url), body: JSON.parse(options.body) }); return { ok: true, status: 201, json: async () => ({}) } }))
}
describe('Board capture', () => {
  it('clips selected chat text with its exact conversation and message origin', async () => {
    mockFetch(); Range.prototype.getBoundingClientRect = vi.fn(() => ({ left: 30, bottom: 40 } as DOMRect))
    const { container } = render(<ChatSelection />), paragraph = screen.getByText('Compare identities case insensitively'), range = document.createRange()
    range.selectNodeContents(paragraph); window.getSelection()?.addRange(range)
    fireEvent.mouseUp(paragraph)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Clip as gotcha' }))
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0]).toEqual({ url: '/api/boards/by-pane/%251/items', body: { text: 'Compare identities case insensitively', tone: 'gotcha', origin: { messageId: '42', conversation: 'chat-one' } } })
    expect(container.querySelector('textarea')).toBeInTheDocument()
  })
  it('keeps a tile and offers a page URL/title clip fallback', async () => {
    mockFetch()
    render(<BoardCaptureMenu pane={{ id: 'w-11111111', anchorPaneId: '%1', url: 'https://example.com/docs', title: 'Identity docs' } as never} />)
    fireEvent.click(screen.getByRole('button', { name: 'Tile menu: Identity docs' })); fireEvent.click(screen.getByRole('menuitem', { name: /Keep on Board/ }))
    await waitFor(() => expect(requests[0]).toEqual({ url: '/api/boards/by-pane/%251/keep', body: { webPaneId: 'w-11111111' } }))
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: /Keep on Board/ })).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Tile menu: Identity docs' })); fireEvent.click(screen.getByRole('menuitem', { name: /Clip to Board/ }))
    await waitFor(() => expect(requests[1].body).toEqual({ text: 'Identity docs\nhttps://example.com/docs', ref: { url: 'https://example.com/docs' }, origin: { pageTitle: 'Identity docs' } }))
  })
  it('bounds Unicode selections to 4 KB without splitting a character', () => {
    const text = boundedBoardClip('€'.repeat(4096))
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(4096)
    expect(text).not.toContain('�')
  })
})

it('keeps a built-in panel text snapshot through the same tab menu', async () => {
  mockFetch()
  render(<><div id="panel-tab-panel:%1:changes">12 additions, 4 deletions</div><BoardCaptureMenu pane={{ id: 'panel:%1:changes', anchorPaneId: '%1', key: 'changes', label: 'Changes' }} /></>)
  fireEvent.click(screen.getByRole('button', { name: 'Tile menu: Changes' })); fireEvent.click(screen.getByRole('menuitem', { name: /Keep on Board/ }))
  await waitFor(() => expect(requests[0]).toEqual({ url: '/api/boards/by-pane/%251/keep', body: { tab: 'changes', title: 'Changes', text: '12 additions, 4 deletions' } }))
})
