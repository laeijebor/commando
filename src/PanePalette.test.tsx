// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatState } from '../shared/agent-chat'
import type { ChatConversation } from '../shared/chat-conversations'
import { PanePaletteMenu, panePaletteEntries, type InlineConversations } from './PanePalette'

afterEach(cleanup)

describe('pane palette entries', () => {
  it('offers MCP servers only on chat panes, and explains when they cannot open', () => {
    expect(panePaletteEntries(undefined).map((entry) => entry.screen)).toEqual(['conversations'])
    const claude = { provider: 'claude', providerLabel: 'Claude', hostConnected: true, takesMcp: true }
    expect(panePaletteEntries(claude)[1]).toMatchObject({ screen: 'mcp' })
    expect(panePaletteEntries(claude)[1]!.unavailable).toBeUndefined()
    expect(panePaletteEntries({ ...claude, provider: 'cursor', providerLabel: 'Cursor' })[1]!.unavailable).toBeUndefined()
    expect(panePaletteEntries({ ...claude, provider: 'codex', providerLabel: 'Codex' })[1]!.unavailable).toBeUndefined()
    expect(panePaletteEntries({ ...claude, provider: 'muse', providerLabel: 'Muse' })[1]!.unavailable).toBe('Not available for Muse chats yet')
    expect(panePaletteEntries({ ...claude, hostConnected: false })[1]!.unavailable).toMatch(/disconnected/)
    expect(panePaletteEntries({ ...claude, takesMcp: false })[1]!.unavailable).toMatch(/Restart this chat/)
  })
})

describe('PanePaletteMenu', () => {
  const claude = panePaletteEntries({ provider: 'claude', providerLabel: 'Claude', hostConnected: true, takesMcp: true })

  it('filters by typing and opens the match with Enter', () => {
    const onOpen = vi.fn()
    render(<PanePaletteMenu entries={claude} onOpen={onOpen} onClose={() => {}} />)
    const input = screen.getByRole('textbox', { name: 'Search pane actions' })
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'mcp' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpen).toHaveBeenCalledWith('mcp')
  })

  it('moves with the arrows and will not open an unavailable entry', () => {
    const onOpen = vi.fn()
    const entries = panePaletteEntries({ provider: 'muse', providerLabel: 'Muse', hostConnected: true, takesMcp: true })
    render(<PanePaletteMenu entries={entries} onOpen={onOpen} onClose={() => {}} />)
    const input = screen.getByRole('textbox', { name: 'Search pane actions' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: /MCP servers/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Not available for Muse chats yet')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: /MCP servers/ }))
    expect(onOpen).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onOpen).toHaveBeenCalledWith('conversations')
  })

  it('closes on Escape', () => {
    const onClose = vi.fn()
    render(<PanePaletteMenu entries={claude} onOpen={() => {}} onClose={onClose} />)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Search pane actions' }), { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  describe('with conversations', () => {
    const NOW = Date.UTC(2026, 11, 1, 12)
    const chat = (sessionId: string, title: string, minutesAgo: number, extra: Partial<ChatConversation> = {}): ChatConversation => ({
      provider: 'claude', sessionId, title, cwd: '/work/app', updatedAt: NOW - minutesAgo * 60_000, ...extra,
    })
    const list = [
      chat('aaaaaaaa-0001', 'Vercel preview builds', 30, { session: { id: '$2', name: 'deploys' } }),
      chat('aaaaaaaa-0002', 'Vercel env vars', 5, { openPaneId: '%4' }),
      chat('aaaaaaaa-0003', 'Unrelated', 1),
      ...Array.from({ length: 6 }, (_, index) => chat(`bbbbbbbb-000${index}`, `Old vercel thing ${index}`, 600 + index)),
    ]
    const renderMenu = (overrides: Partial<InlineConversations> = {}) => {
      const conversations: InlineConversations = {
        list, sessionName: 'current', chats: {} as Record<string, ChatState>, paneLabel: () => 'Review', now: NOW,
        onPick: vi.fn(async () => {}), onJump: vi.fn(), onSearchAll: vi.fn(), ...overrides,
      }
      const onOpen = vi.fn()
      render(<PanePaletteMenu entries={claude} conversations={conversations} onOpen={onOpen} onClose={() => {}} />)
      return { ...conversations, onOpen, input: screen.getByRole('textbox', { name: 'Search pane actions' }) }
    }

    it('lists matching conversations, newest first, from the second character', () => {
      const { input } = renderMenu()
      fireEvent.change(input, { target: { value: 'v' } })
      expect(screen.queryByRole('option', { name: /Vercel/ })).not.toBeInTheDocument()
      fireEvent.change(input, { target: { value: 've' } })
      const options = screen.getAllByRole('option')
      // Six conversations at most, then a way into the full picker.
      expect(options.map((option) => option.querySelector('strong')?.textContent)).toEqual([
        'Vercel env vars', 'Vercel preview builds', 'Old vercel thing 0', 'Old vercel thing 1', 'Old vercel thing 2', 'Old vercel thing 3',
        'Search all conversations for "ve"',
      ])
      expect(options[1]).toHaveTextContent('deploys · 30m ago')
      expect(options[6]).toHaveTextContent('8 matches')
      expect(options[0]).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByRole('contentinfo')).toHaveTextContent('Enter Jump to it')
    })

    it('puts conversations named by the search before ones matching only by folder', () => {
      const { input } = renderMenu({ list: [
        chat('aaaaaaaa-0011', 'Recent but elsewhere', 1, { cwd: '/work/vercel-migration' }),
        chat('aaaaaaaa-0012', 'Vercel exit plan', 90),
      ] })
      fireEvent.change(input, { target: { value: 'vercel' } })
      expect(screen.getAllByRole('option').map((option) => option.querySelector('strong')?.textContent).slice(0, 2))
        .toEqual(['Vercel exit plan', 'Recent but elsewhere'])
    })

    it('keeps pane actions first when they match too', () => {
      const { input } = renderMenu({ list: [chat('aaaaaaaa-0009', 'Fix the MCP server', 1)] })
      fireEvent.change(input, { target: { value: 'mcp' } })
      expect(screen.getAllByRole('option').map((option) => option.querySelector('strong')?.textContent))
        .toEqual(['MCP servers', 'Fix the MCP server', 'Search all conversations for "mcp"'])
    })

    it('jumps to an open conversation, opens others in their session, and beside with ⌘Enter', async () => {
      const { input, onJump, onPick } = renderMenu()
      fireEvent.change(input, { target: { value: 'vercel' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(onJump).toHaveBeenCalledWith('%4', expect.anything(), expect.anything())
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      expect(screen.getByRole('contentinfo')).toHaveTextContent('Enter Open in its session')
      expect(screen.getByRole('contentinfo')).not.toHaveTextContent('⌥Enter')
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter', altKey: true }) })
      expect(onPick).toHaveBeenLastCalledWith(list[0], 'session')
      cleanup()
      const second = renderMenu({ canReplace: true })
      fireEvent.change(second.input, { target: { value: 'preview' } })
      expect(screen.getByRole('contentinfo')).toHaveTextContent('⌥Enter Switch this pane')
      await act(async () => { fireEvent.keyDown(second.input, { key: 'Enter', metaKey: true }) })
      expect(second.onPick).toHaveBeenLastCalledWith(list[0], 'split')
    })

    it('opens the full picker on the search, even before the list has loaded', () => {
      const { input, onSearchAll } = renderMenu({ list: null })
      fireEvent.change(input, { target: { value: 'vercel' } })
      expect(screen.getByRole('option', { name: /Search all conversations/ })).toHaveTextContent('Loading conversations…')
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(onSearchAll).toHaveBeenCalledWith('vercel')
    })

    it('keeps a failed resume in view', async () => {
      const { input } = renderMenu({ onPick: async () => { throw new Error('Its folder no longer exists') } })
      fireEvent.change(input, { target: { value: 'preview' } })
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }) })
      expect(screen.getByRole('alert')).toHaveTextContent('Its folder no longer exists')
    })
  })
})
