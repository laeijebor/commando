// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Schedule, ScheduleRun } from '../shared/schedules'
import { SchedulesSection } from './SchedulesSection'
import { createSchedulesApi, describeCron, relativeTime, type SchedulesApi } from './schedulesApi'

const schedule: Schedule = {
  id: 'sch-0123456789ab', name: 'Release health', prompt: 'Check my merged PRs.',
  trigger: { kind: 'cron', expression: '0 9 * * 1-5', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  agent: { provider: 'claude-chat', configDir: '/Users/me/.claudep', permissionMode: 'acceptEdits' },
  worktree: false, enabled: true, nextRunAt: Date.now() + 3_600_000, createdAt: 0, updatedAt: 0,
  createdBy: { kind: 'agent', targetId: 't', label: 'claude · Schedules' },
}
const runs: ScheduleRun[] = [
  { id: 'run-000000000002', scheduleId: schedule.id, number: 2, reason: 'schedule', dueAt: 2, startedAt: 2, status: 'needs_you',
    chat: { targetId: 'live', paneId: '%5', sessionName: 'release-health-run-2', cwd: '/repo' } },
  { id: 'run-000000000001', scheduleId: schedule.id, number: 1, reason: 'manual', dueAt: 1, startedAt: 1, status: 'done', verdict: 'flagged',
    summary: 'Checkout errors tripled', chat: { targetId: 'gone', paneId: '%4', sessionName: 'release-health-run-1', cwd: '/repo' }, archivedAt: 5 },
]

function api(): SchedulesApi & { [K in keyof SchedulesApi]: ReturnType<typeof vi.fn> } {
  return { list: vi.fn(), create: vi.fn(async () => schedule), update: vi.fn(async () => schedule), remove: vi.fn(), run: vi.fn(),
    markSeen: vi.fn(async () => runs[1]), restoreRun: vi.fn(async () => runs[1]) } as never
}

afterEach(() => { cleanup() })

describe('SchedulesSection', () => {
  const data = { schedules: [schedule], runs, error: '', loaded: true, refresh: vi.fn(async () => {}) }
  const runPane = (run: ScheduleRun) => run.chat?.targetId === 'live' ? '%5' : undefined

  it('lists runs beside the chat of the one that needs you, with details a tab away', () => {
    const onOpenChat = vi.fn()
    const client = api()
    render(<SchedulesSection api={client} data={data} runPane={runPane} onOpenChat={onOpenChat}
      renderChat={(paneId, targetId) => <p>Chat {paneId} {targetId}</p>}
      loadModels={async () => ({})} loadClaudeProfiles={async () => []} selectedId={null} onSelect={vi.fn()} />)
    expect(screen.getByRole('button', { name: /Release health.*1 new.*needs you/s })).toBeInTheDocument()
    const view = screen.getByRole('article', { name: 'Release health' })
    expect(within(view).getByText(/Weekdays at 09:00/)).toBeInTheDocument()
    expect(within(view).getByRole('button', { name: 'Run now' })).toBeDisabled()
    // The run that needs you opens first, in its live chat.
    expect(within(view).getByText('Chat %5 live')).toBeInTheDocument()
    expect(within(view).getByRole('button', { name: /Needs you.*#2/s })).toHaveAttribute('aria-current', 'true')
    fireEvent.click(within(view).getByRole('button', { name: 'Open in tab' }))
    expect(onOpenChat).toHaveBeenCalledWith('%5')
    expect(client.markSeen).not.toHaveBeenCalled()

    fireEvent.click(within(view).getByRole('tab', { name: 'Details' }))
    expect(within(view).getByText(/Agent \(claude · Schedules\)/)).toBeInTheDocument()
    expect(within(view).getByText('Check my merged PRs.')).toBeInTheDocument()
  })

  it('marks an unread run read when opened and restores its archived chat', async () => {
    const client = api()
    render(<SchedulesSection api={client} data={data} runPane={runPane} onOpenChat={vi.fn()} renderChat={() => <p>chat</p>}
      loadModels={async () => ({})} loadClaudeProfiles={async () => []} selectedId={null} onSelect={vi.fn()} />)
    const row = screen.getByRole('button', { name: /Flagged.*Unread.*#1.*Checkout errors tripled/s })
    fireEvent.click(row)
    expect(client.markSeen).toHaveBeenCalledWith('run-000000000001')
    const pane = screen.getByRole('region', { name: 'Run 1' })
    expect(within(pane).getByText(/archived 7 days after they finish/)).toBeInTheDocument()
    fireEvent.click(within(pane).getByRole('button', { name: 'Restore chat' }))
    await waitFor(() => expect(client.restoreRun).toHaveBeenCalledWith('run-000000000001'))
    expect(data.refresh).toHaveBeenCalled()
  })

  it('keeps the opening run selected once it has been read', () => {
    const client = api()
    const done = (number: number, seenAt?: number): ScheduleRun => ({ id: `run-00000000000${number}`, scheduleId: schedule.id, number, reason: 'schedule', dueAt: number, startedAt: number,
      endedAt: number + 1, status: 'done', ...(seenAt ? { seenAt } : {}) })
    const props = { api: client, runPane: () => undefined, onOpenChat: vi.fn(), loadClaudeProfiles: async () => [], loadModels: async () => ({}), selectedId: null, onSelect: vi.fn() }
    const { rerender } = render(<SchedulesSection {...props} data={{ ...data, runs: [done(2), done(1)] }} />)
    expect(client.markSeen).toHaveBeenCalledWith('run-000000000002')
    rerender(<SchedulesSection {...props} data={{ ...data, runs: [done(2, 10), done(1)] }} />)
    expect(client.markSeen).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: /Done.*#2/s })).toHaveAttribute('aria-current', 'true')
  })

  it('does not mark a run read when a narrow screen shows only the list', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 600 } as DOMRect))
    try {
      const client = api()
      const unread: ScheduleRun = { ...runs[1], archivedAt: undefined, endedAt: 3 }
      render(<SchedulesSection api={client} data={{ ...data, runs: [unread] }} runPane={() => undefined} onOpenChat={vi.fn()}
        loadModels={async () => ({})} loadClaudeProfiles={async () => []} selectedId={null} onSelect={vi.fn()} />)
      expect(screen.getByRole('region', { name: 'Runs' })).toBeInTheDocument()
      expect(client.markSeen).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: /Flagged.*#1/s }))
      expect(client.markSeen).toHaveBeenCalledWith(unread.id)
    } finally { vi.unstubAllGlobals(); vi.restoreAllMocks() }
  })

  it('stacks the list and the chat when narrow, and folds the rail into a switcher', () => {
    const width = { value: 600 }
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: width.value } as DOMRect))
    try {
      const onSelect = vi.fn()
      const other = { ...schedule, id: 'sch-ba9876543210', name: 'Daily brief' }
      render(<SchedulesSection api={api()} data={{ ...data, schedules: [schedule, other] }} runPane={runPane} onOpenChat={vi.fn()}
        renderChat={() => <p>the chat</p>} loadModels={async () => ({})} loadClaudeProfiles={async () => []} selectedId={null} onSelect={onSelect} />)
      expect(screen.queryByRole('navigation', { name: 'Schedules list' })).not.toBeInTheDocument()
      fireEvent.change(screen.getByRole('combobox', { name: 'Schedule' }), { target: { value: other.id } })
      expect(onSelect).toHaveBeenCalledWith(other.id)
      expect(screen.queryByText('the chat')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /Needs you.*#2/s }))
      expect(screen.getByText('the chat')).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: 'Runs' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Back to runs' }))
      expect(screen.getByRole('region', { name: 'Runs' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Prompt and settings' }))
      expect(screen.getByText('Check my merged PRs.')).toBeInTheDocument()
    } finally { vi.unstubAllGlobals(); vi.restoreAllMocks() }
  })

  it('creates a schedule from the dialog', async () => {
    const client = api()
    const refresh = vi.fn(async () => {})
    render(<SchedulesSection api={client} data={{ schedules: [], runs: [], error: '', loaded: true, refresh }}
      runPane={() => undefined} onOpenChat={vi.fn()} selectedId={null} onSelect={vi.fn()}
      loadModels={async () => ({})} loadClaudeProfiles={async () => [{ name: '.claude', configDir: '/Users/me/.claude', isDefault: true }]} />)
    fireEvent.click(screen.getByRole('button', { name: '+ New schedule' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Daily brief' } })
    fireEvent.click(screen.getByRole('button', { name: 'Daily 07:30' }))
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'What is in flight?' } })
    await screen.findByRole('option', { name: '.claude' })
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }))
    await waitFor(() => expect(client.create).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Daily brief', prompt: 'What is in flight?', cron: '30 7 * * *', provider: 'claude-chat', configDir: '/Users/me/.claude', permissionMode: 'acceptEdits', cwd: null, worktree: false,
    })))
    expect(refresh).toHaveBeenCalled()
  })

  it('edits a one-off that already ran without resending its time', async () => {
    const client = api()
    const fired: Schedule = { ...schedule, trigger: { kind: 'once', at: Date.now() - 3_600_000 }, enabled: false, nextRunAt: null }
    render(<SchedulesSection api={client} data={{ schedules: [fired], runs: [], error: '', loaded: true, refresh: vi.fn(async () => {}) }}
      runPane={() => undefined} onOpenChat={vi.fn()} selectedId={fired.id} onSelect={vi.fn()} loadModels={async () => ({})} loadClaudeProfiles={async () => []} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Deploy check' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(client.update).toHaveBeenCalled())
    expect(client.update.mock.calls[0][1]).toMatchObject({ name: 'Deploy check' })
    expect(client.update.mock.calls[0][1]).not.toHaveProperty('at')
  })

  it('names the profile default a schedule inherits, and lets you pin a cheaper model or go back', async () => {
    const client = api()
    const catalogs = { 'claude:/Users/me/.claudep': { updatedAt: 1, models: [
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5' },
      { value: 'fable', displayName: 'Fable 5.2' }, { value: 'sonnet', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
    ] } }
    const profiles = [{ name: 'claudep', configDir: '/Users/me/.claudep', defaultModel: 'fable', isDefault: true }]
    const pinned: Schedule = { ...schedule, agent: { ...schedule.agent, model: 'sonnet' } }
    const props = { api: client, runPane: () => undefined, onOpenChat: vi.fn(), selectedId: schedule.id, onSelect: vi.fn(),
      loadClaudeProfiles: async () => profiles, loadModels: async () => catalogs }
    const { rerender } = render(<SchedulesSection {...props} data={{ schedules: [schedule], runs: [], error: '', loaded: true, refresh: vi.fn(async () => {}) }} />)
    // The card and Details say what an unpinned schedule really runs on: the profile's settings, not the catalog's "Default".
    expect(await screen.findByText(/Claude · Profile default \(Fable 5\.2\)/)).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Schedule details' })).getByText('Profile default (Fable 5.2)')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const picker = screen.getByLabelText('Model')
    expect(within(picker).getAllByRole('option').map((option) => option.textContent))
      .toEqual(['Profile default (Fable 5.2)', 'Fable 5.2', 'Sonnet 5.5'])
    fireEvent.change(picker, { target: { value: 'sonnet' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(client.update).toHaveBeenCalledWith(schedule.id, expect.objectContaining({ model: 'sonnet' })))

    rerender(<SchedulesSection {...props} data={{ schedules: [pinned], runs: [], error: '', loaded: true, refresh: vi.fn(async () => {}) }} />)
    expect(within(screen.getByRole('region', { name: 'Schedule details' })).getByText('Sonnet 5.5')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(client.update).toHaveBeenLastCalledWith(schedule.id, expect.objectContaining({ model: null })))
  })

  it('names the default profile\'s model for a schedule saved without a profile, and keeps it unpinned on save', async () => {
    const client = api()
    const unprofiled: Schedule = { ...schedule, agent: { provider: 'claude-chat', permissionMode: 'acceptEdits' } }
    render(<SchedulesSection api={client} data={{ schedules: [unprofiled], runs: [], error: '', loaded: true, refresh: vi.fn(async () => {}) }}
      runPane={() => undefined} onOpenChat={vi.fn()} selectedId={unprofiled.id} onSelect={vi.fn()} loadModels={async () => ({})}
      loadClaudeProfiles={async () => [{ name: 'claudep', configDir: '/Users/me/.claudep' }, { name: 'claudew', configDir: '/Users/me/.claudew', defaultModel: 'fable', isDefault: true }]} />)
    expect(await screen.findByText(/Claude · Profile default \(fable\)/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText('Profile')).toHaveValue('/Users/me/.claudew')
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(client.update).toHaveBeenCalled())
    expect(client.update.mock.calls[0][1]).not.toHaveProperty('configDir')
  })

  it('closes the dialog on Escape', () => {
    render(<SchedulesSection api={api()} data={{ schedules: [], runs: [], error: '', loaded: true, refresh: vi.fn(async () => {}) }}
      runPane={() => undefined} onOpenChat={vi.fn()} selectedId={null} onSelect={vi.fn()} loadModels={async () => ({})} loadClaudeProfiles={async () => []} />)
    fireEvent.click(screen.getByRole('button', { name: '+ New schedule' }))
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('schedule wording', () => {
  it('describes common cron shapes', () => {
    expect(describeCron('0 9 * * 1-5')).toBe('Weekdays at 09:00')
    expect(describeCron('30 7 * * *')).toBe('Daily at 07:30')
    expect(describeCron('0 16 * * 5')).toBe('Fridays at 16:00')
    expect(describeCron('0 * * * *')).toBe('Hourly')
    expect(describeCron('*/15 * * * *')).toBe('Every 15 minutes')
    expect(describeCron('0 9 1,15 * *')).toBe('0 9 1,15 * *')
    expect(relativeTime(10 * 3_600_000, 0)).toBe('in 10h')
    expect(relativeTime(0, 5 * 60_000)).toBe('5 min ago')
  })

  it('rejects a list response without schedules', async () => {
    const client = createSchedulesApi('', (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch)
    await expect(client.list()).rejects.toThrow(/not available/)
  })
})
