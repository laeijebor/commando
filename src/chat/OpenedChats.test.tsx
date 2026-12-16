// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatAsideRecord, ChatItem, ChatSessionInfo, ChatState } from '../../shared/agent-chat'
import type { OpenedChat } from '../openedChats'
import { ChatPane, type ChatFlowServices } from './ChatPane'

afterEach(() => { cleanup(); localStorage.clear() })

const base = { turnId: 't1', status: 'completed' as const, createdAt: 1, updatedAt: 1 }
const say = (id: string, text: string): ChatItem => ({ ...base, id, kind: 'assistant_message', text })
const chatState = (paneId: string, items: ChatItem[], overrides: Partial<ChatSessionInfo> = {}): ChatState => ({
  paneId, hostConnected: true, items,
  session: { paneId, sessionId: `session-${paneId}`, provider: 'codex', cwd: '/work', status: 'idle', hostPid: 1, hostVersion: 4, ...overrides },
})
const flow: ChatFlowServices = { queue: vi.fn(), task: vi.fn(), subagentTranscript: vi.fn(async () => ({ items: [] })), savePlan: vi.fn() }
const opened = (paneId: string, title: string, overrides: Partial<OpenedChat['row']> = {}, group: OpenedChat['group'] = 'working'): OpenedChat => ({
  group, row: { paneId, targetId: `target-${paneId}`, title, sessionName: `session ${title}`, status: 'working', attention: 'idle', briefTone: 'normal', unread: false, time: Date.now() - 65_000, toolCount: 12, ...overrides } as OpenedChat['row'],
})
const review: ChatItem = { ...base, id: 'a1', kind: 'subagent', toolUseId: 'a1', description: 'review35492', state: 'running', status: 'running', background: true, agentId: 'thread-1' }

function Harness({ chats, items = [say('m1', 'Main says hello')], childItems = [say('c1', 'Timers look fine')], childStatus = 'running', mainSession, asides, ...handlers }: {
  chats: OpenedChat[]; items?: ChatItem[]; childItems?: ChatItem[]; childStatus?: ChatSessionInfo['status']; mainSession?: Partial<ChatSessionInfo>; asides?: ChatAsideRecord[]
  onSend?: (text: string) => void; onChildSend?: (text: string) => void; openSession?: (chat: OpenedChat) => void
}) {
  const [selected, select] = useState<string>()
  const [aside, selectAside] = useState<string>()
  const shared = { connected: true, onInterrupt: vi.fn(), onAnswer: vi.fn(), onConfigure: vi.fn(), onFocus: vi.fn(), flow }
  return <ChatPane {...shared} focused paneId="%95" chat={{ ...chatState('%95', items, { hostVersion: 99, ...mainSession }), ...(asides ? { asides } : {}) }}
    {...(asides ? { asides: { chats: { '%95~as1': chatState('%95~as1', [say('x', 'Aside text')]) }, selected: aside, select: selectAside, request: vi.fn(async () => ({ ok: true })), bindings: () => ({ onSend: vi.fn(), onInterrupt: vi.fn(), onAnswer: vi.fn(), onConfigure: vi.fn() }) } } : {})}
    onSend={(text) => handlers.onSend?.(text)} opened={{
    chats, selected, select, openSession: (chat) => handlers.openSession?.(chat),
    render: ({ row }, { aboveComposer, focused }) => <ChatPane key={row.targetId} {...shared} paneId={row.paneId} focused={focused} aboveComposer={aboveComposer}
      chat={chatState(row.paneId, childItems, { status: childStatus })} onSend={(text) => handlers.onChildSend?.(text)} />,
  }} />
}
const switcher = () => screen.getByTestId('agent-switcher')
const option = (name: RegExp) => within(switcher()).getByRole('option', { name })
const composer = () => screen.getByRole('textbox', { name: 'Message Codex' })

describe('chats a chat opened', () => {
  it('lists them after its subagents with live state', () => {
    render(<Harness items={[say('m1', 'Main says hello'), review]} chats={[
      opened('%113', 'Engine timers'),
      opened('%112', 'React reuse', { brief: 'Keep the old renderer?' }, 'needs_you'),
      opened('%111', 'MobX rewrite', { unread: true, time: Date.now() - 5 * 60_000 }, 'finished'),
    ]} />)
    expect(within(switcher()).getAllByRole('option').map((row) => row.textContent)).toEqual([
      'Main', expect.stringContaining('review35492'), expect.stringMatching(/^Engine timerschatrunning · 12 tools · 1m 0\ds$/),
      'React reusechatKeep the old renderer?', 'MobX rewritechatdone · 5m ago',
    ])
    expect(switcher()).toHaveTextContent('viewing Main · 2 running · 1 needs you')
  })

  it('shows one in place of main, sends to it, and goes back with the main draft intact', () => {
    const onSend = vi.fn(), onChildSend = vi.fn(), openSession = vi.fn()
    render(<Harness chats={[opened('%113', 'Engine timers')]} {...{ onSend, onChildSend, openSession }} />)
    fireEvent.change(composer(), { target: { value: 'half-written for main' } })
    fireEvent.click(option(/Engine timers/))

    expect(screen.getByText('Timers look fine')).toBeInTheDocument()
    expect(screen.queryByText('Main says hello')).not.toBeInTheDocument()
    expect(screen.getByTestId('opened-chat-header')).toHaveTextContent('Engine timerssession Engine timers · running · 12 tools')
    expect(option(/Engine timers/)).toHaveAttribute('aria-selected', 'true')
    // One composer, the opened chat's, with the caret in it.
    expect(composer()).toHaveValue('')
    expect(composer()).toHaveFocus()
    fireEvent.change(composer(), { target: { value: 'Try the Moto too' } })
    fireEvent.keyDown(composer(), { key: 'Enter' })
    expect(onChildSend).toHaveBeenCalledWith('Try the Moto too')
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Open in session' }))
    expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ row: expect.objectContaining({ paneId: '%113' }) }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to main' }))
    expect(screen.getByText('Main says hello')).toBeInTheDocument()
    expect(composer()).toHaveValue('half-written for main')
    expect(composer()).toHaveFocus()
  })

  it('goes straight from an opened chat to a subagent and back to main', () => {
    render(<Harness items={[say('m1', 'Main says hello'), review, { ...say('s1', 'Reviewing the diff'), parentToolUseId: 'a1' }]} chats={[opened('%113', 'Engine timers')]} />)
    fireEvent.click(option(/Engine timers/))
    fireEvent.click(option(/review35492/))
    expect(screen.getByTestId('subagent-header')).toBeInTheDocument()
    expect(screen.getByText('Reviewing the diff')).toBeInTheDocument()
    expect(screen.queryByTestId('opened-chat-header')).not.toBeInTheDocument()
    fireEvent.click(option(/Engine timers/))
    expect(screen.queryByTestId('subagent-header')).not.toBeInTheDocument()
    fireEvent.click(option(/^Main/))
    expect(screen.getByText('Main says hello')).toBeInTheDocument()
  })

  it('opens with the keyboard, and Esc goes back unless the chat could use it', () => {
    const { rerender } = render(<Harness chats={[opened('%113', 'Engine timers')]} />)
    fireEvent.keyDown(option(/^Main/), { key: 'ArrowDown' })
    fireEvent.keyDown(option(/Engine timers/), { key: 'Enter' })
    // Its turn runs, so Esc in its composer is Stop's.
    fireEvent.keyDown(composer(), { key: 'Escape' })
    expect(screen.getByTestId('opened-chat-header')).toBeInTheDocument()
    rerender(<Harness chats={[opened('%113', 'Engine timers', {}, 'idle')]} childStatus="idle" />)
    fireEvent.keyDown(composer(), { key: 'Escape' })
    expect(screen.queryByTestId('opened-chat-header')).not.toBeInTheDocument()
  })

  it('marks main as waiting on you while its approval is off screen', () => {
    const request: ChatItem = { ...base, id: 'r1', kind: 'request', status: 'running', requestId: 'r1', requestKind: 'approval', toolName: 'Bash', title: 'Run tests' }
    render(<Harness items={[say('m1', 'Main says hello'), request]} mainSession={{ status: 'waiting' }} chats={[opened('%113', 'Engine timers')]} />)
    expect(option(/^Main/)).toHaveTextContent(/^Main$/)
    fireEvent.click(option(/Engine timers/))
    expect(option(/Main/)).toHaveTextContent('MainNeeds you')
  })

  it('returns to main for good when the opened chat closes, without moving the caret into main', () => {
    const { rerender } = render(<Harness chats={[opened('%113', 'Engine timers')]} />)
    fireEvent.click(option(/Engine timers/))
    act(() => rerender(<Harness chats={[]} />))
    expect(screen.getByText('Main says hello')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-switcher')).not.toBeInTheDocument()
    expect(composer()).not.toHaveFocus()
    act(() => rerender(<Harness chats={[opened('%113', 'Engine timers')]} />))
    expect(screen.getByText('Main says hello')).toBeInTheDocument()
  })

  it("keeps main's half-answered question while an opened chat is on screen", () => {
    const question: ChatItem = { ...base, id: 'r1', kind: 'request', status: 'running', requestId: 'r1', requestKind: 'question', toolName: 'AskUserQuestion', title: 'Question', questions: [
      { question: 'Which phone?', header: 'Phone', multiSelect: false, options: [{ label: 'Moto', description: '' }, { label: 'Pixel', description: '' }] },
      { question: 'How many runs?', header: 'Runs', multiSelect: false, options: [{ label: 'Four', description: '' }, { label: 'Eight', description: '' }] },
    ] }
    render(<Harness items={[say('m1', 'Main says hello'), question]} mainSession={{ status: 'waiting' }} chats={[opened('%113', 'Engine timers')]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Moto' }))
    fireEvent.change(screen.getAllByPlaceholderText('Or type an answer')[1]!, { target: { value: 'twelve' } })
    fireEvent.click(option(/Engine timers/))
    expect(screen.queryByRole('button', { name: 'Moto' })).not.toBeInTheDocument()
    fireEvent.click(option(/Main/))
    expect(screen.getByRole('button', { name: 'Moto' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByPlaceholderText('Or type an answer')[1]).toHaveValue('twelve')
  })

  it("leaves the opened chat from the aside strip's Main tab, and when an aside opens", () => {
    const aside = { id: 'as1', title: 'Side question', status: 'open', createdAt: 1, forkedFrom: {}, mode: 'inherit' } as unknown as ChatAsideRecord
    render(<Harness asides={[aside]} chats={[opened('%113', 'Engine timers')]} />)
    const tab = (name: RegExp) => screen.getByRole('tab', { name })
    fireEvent.click(option(/Engine timers/))
    expect(tab(/Main/)).toHaveAttribute('aria-selected', 'false')
    fireEvent.click(tab(/Main/))
    expect(screen.getByText('Main says hello')).toBeInTheDocument()
    expect(composer()).toHaveFocus()
    fireEvent.click(option(/Engine timers/))
    fireEvent.click(tab(/Side question/))
    fireEvent.click(tab(/Main/))
    expect(screen.getByText('Main says hello')).toBeInTheDocument()
    expect(screen.queryByTestId('opened-chat-header')).not.toBeInTheDocument()
  })
})
