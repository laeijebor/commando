import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { codexHomeOf, launchCodexHome } from './codex-home.js'
import { codexTurnPolicy } from './external-agents/codex-rollout.js'

describe('codexHomeOf', () => {
  it('is CODEX_HOME, or ~/.codex when it is unset or empty, as Codex reads it', () => {
    expect(codexHomeOf({ CODEX_HOME: '/h/.codex-work' })).toBe('/h/.codex-work')
    expect(codexHomeOf({ CODEX_HOME: '/h/.codex-work/' })).toBe('/h/.codex-work')
    expect(codexHomeOf({ HOME: '/h' })).toBe('/h/.codex')
    expect(codexHomeOf({ HOME: '/h', CODEX_HOME: '' })).toBe('/h/.codex')
    expect(codexHomeOf({})).toBe(join(homedir(), '.codex'))
    // A path no launch would accept is not carried.
    expect(codexHomeOf({ CODEX_HOME: '/h/bad\nhome' })).toBeUndefined()
  })

  it("reads a terminal Codex's home from its process environment", () => {
    expect(launchCodexHome({ env: { CODEX_HOME: '/h/.codex-work' } })).toBe('/h/.codex-work')
    expect(launchCodexHome({ env: {} })).toBe(join(homedir(), '.codex'))
    expect(launchCodexHome(undefined)).toBeUndefined()
  })
})

describe('codexTurnPolicy', () => {
  const context = (sandbox: unknown, approval: unknown) => ({ type: 'turn_context', payload: { sandbox_policy: sandbox, approval_policy: approval } })

  it("takes the newest turn's sandbox and approval policy", () => {
    expect(codexTurnPolicy([
      context({ type: 'read-only' }, 'on-request'),
      { type: 'event_msg', payload: { type: 'item_completed' } },
      context({ type: 'danger-full-access' }, 'never'),
      { type: 'response_item', payload: {} },
    ])).toEqual({ sandbox: 'danger-full-access', approval: 'never' })
    // A per-kind approval policy is an object.
    expect(codexTurnPolicy([context({ type: 'workspace-write', writable_roots: [] }, { granular: {} })])).toEqual({ sandbox: 'workspace-write', approval: 'granular' })
  })

  it('has none before the first turn or for an unreadable context', () => {
    expect(codexTurnPolicy([{ type: 'session_meta', payload: {} }])).toBeUndefined()
    expect(codexTurnPolicy([context(null, 'never')])).toBeUndefined()
  })
})
