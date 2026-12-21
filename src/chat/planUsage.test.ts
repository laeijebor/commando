import { describe, expect, it } from 'vitest'
import type { ChatPlanUsage, ChatSessionInfo } from '../../shared/agent-chat'
import { formatDuration, formatReadingAge, isPlanUsageStale, newestPlanUsage, reachedLimit } from './planUsage'

const usage = (updatedAt: number, limits: ChatPlanUsage['limits'] = [{ kind: 'session', title: 'Current session', percent: 10, severity: 'normal' }]): ChatPlanUsage => ({ updatedAt, limits })
const session = (configDir: string | undefined, planUsage?: ChatPlanUsage) => ({ paneId: '%1', provider: 'claude', cwd: '/', status: 'idle', hostPid: 1, hostVersion: 1, ...(configDir ? { configDir } : {}), ...(planUsage ? { planUsage } : {}) }) as ChatSessionInfo

describe('plan usage helpers', () => {
  it('keeps the newest reading per Claude login and leaves Codex chats without a home to their own', () => {
    const codex = { ...session(undefined, usage(20)), provider: 'codex' } as ChatSessionInfo
    const map = newestPlanUsage([session('/a', usage(5)), session('/a', usage(9)), session('/b', usage(1)), session(undefined, usage(2)), session('/c'), codex])
    expect([...map].map(([key, value]) => [key, value.updatedAt])).toEqual([['claude:/a', 9], ['claude:/b', 1], ['claude:', 2]])
  })

  it('shares Codex readings per CODEX_HOME, apart from a Claude dir of the same path', () => {
    const codex = (codexHome: string, updatedAt: number) => ({ ...session(undefined, usage(updatedAt)), provider: 'codex', codexHome }) as ChatSessionInfo
    const map = newestPlanUsage([codex('/h/.codex', 3), codex('/h/.codex', 8), codex('/h/.codex-work', 4), session('/h/.codex', usage(1))])
    expect([...map].map(([key, value]) => [key, value.updatedAt])).toEqual([['codex:/h/.codex', 8], ['codex:/h/.codex-work', 4], ['claude:/h/.codex', 1]])
  })

  it('goes stale after ten minutes or once a shown window has reset', () => {
    expect(isPlanUsageStale(usage(0), 14 * 60_000)).toBe(false)
    expect(isPlanUsageStale(usage(0), 16 * 60_000)).toBe(true)
    expect(isPlanUsageStale(usage(0, [{ kind: 'session', title: 'Current session', percent: 90, severity: 'warning', resetsAt: 1_000 }]), 2_000)).toBe(true)
  })

  it('only counts a reached window until it resets', () => {
    const full = usage(0, [{ kind: 'session', title: 'Current session', percent: 100, severity: 'critical', reached: true, resetsAt: 5_000 }])
    expect(reachedLimit(full, 4_000)?.kind).toBe('session')
    expect(reachedLimit(full, 6_000)).toBeUndefined()
  })

  it('formats durations and reading ages', () => {
    expect(formatDuration(30_000)).toBe('<1m')
    expect(formatDuration(110 * 60_000)).toBe('1h 50m')
    expect(formatDuration(50 * 3_600_000)).toBe('2d 2h')
    expect(formatReadingAge(0, 30_000)).toBe('just now')
    expect(formatReadingAge(0, 4 * 60_000)).toBe('4m ago')
    expect(formatReadingAge(0, 2 * 3_600_000)).toMatch(/^as of /)
  })
})
