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
  return { list: vi.fn(), create: vi.fn(async () => schedule), update: vi.fn(async () => schedule), remove: vi.fn(), run: vi.fn() } as never
}

afterEach(() => { cleanup() })

describe('SchedulesSection', () => {
  it('shows the schedule, its runs and opens a live run chat', () => {
    const onOpenChat = vi.fn()
    render(<SchedulesSection api={api()} data={{ schedules: [schedule], runs, error: '', loaded: true, refresh: vi.fn(async () => {}) }}
      runPane={(run) => run.chat?.targetId === 'live' ? '%5' : undefined} onOpenChat={onOpenChat}
      loadClaudeProfiles={async () => []} selectedId={null} onSelect={vi.fn()} />)
    expect(screen.getByRole('button', { name: /Release health.*needs you/s })).toBeInTheDocument()
    const detail = screen.getByRole('article', { name: 'Release health' })
    expect(within(detail).getByText(/Weekdays at 09:00/)).toBeInTheDocument()
    expect(within(detail).getByText(/Agent \(claude · Schedules\)/)).toBeInTheDocument()
    expect(within(detail).getByText(/Checkout errors tripled/)).toBeInTheDocument()
    expect(within(detail).getByText('Archived')).toBeInTheDocument()
    expect(within(detail).getByRole('button', { name: 'Run now' })).toBeDisabled()
    fireEvent.click(within(detail).getByRole('button', { name: 'Open chat' }))
    expect(onOpenChat).toHaveBeenCalledWith('%5')
  })

  it('creates a schedule from the dialog', async () => {
    const client = api()
    const refresh = vi.fn(async () => {})
    render(<SchedulesSection api={client} data={{ schedules: [], runs: [], error: '', loaded: true, refresh }}
      runPane={() => undefined} onOpenChat={vi.fn()} selectedId={null} onSelect={vi.fn()}
      loadClaudeProfiles={async () => [{ name: '.claude', configDir: '/Users/me/.claude', isDefault: true }]} />)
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
      runPane={() => undefined} onOpenChat={vi.fn()} selectedId={fired.id} onSelect={vi.fn()} loadClaudeProfiles={async () => []} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Deploy check' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(client.update).toHaveBeenCalled())
    expect(client.update.mock.calls[0][1]).toMatchObject({ name: 'Deploy check' })
    expect(client.update.mock.calls[0][1]).not.toHaveProperty('at')
  })

  it('closes the dialog on Escape', () => {
    render(<SchedulesSection api={api()} data={{ schedules: [], runs: [], error: '', loaded: true, refresh: vi.fn(async () => {}) }}
      runPane={() => undefined} onOpenChat={vi.fn()} selectedId={null} onSelect={vi.fn()} loadClaudeProfiles={async () => []} />)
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
