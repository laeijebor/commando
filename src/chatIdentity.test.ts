import { describe, expect, it } from 'vitest'
import type { ChatState } from '../shared/agent-chat'
import { chatIdentity, cursorCloudPaneIds } from './chatIdentity'

const thisMac = { local: true, hostName: 'This Mac' }
const otherMac = { local: false, hostName: 'Studio' }
const profiles = [{ name: 'claudew', configDir: '/home/a/.claudew' }, { name: 'claudep', configDir: '/home/a/.claudep', label: 'Personal' }]

describe('chatIdentity', () => {
  it('names a Claude chat by its profile, preferring the Settings label', () => {
    expect(chatIdentity({ provider: 'claude', configDir: '/home/a/.claudew' }, thisMac, profiles))
      .toEqual({ agent: 'Claude', account: 'claudew', location: { kind: 'local', label: 'This Mac' } })
    expect(chatIdentity({ provider: 'claude', configDir: '/home/a/.claudep' }, thisMac, profiles).account).toBe('Personal')
  })

  it('falls back to the folder name, and names the default login', () => {
    expect(chatIdentity({ provider: 'claude', configDir: '/home/a/.claudex/' }, thisMac, []).account).toBe('claudex')
    expect(chatIdentity({ provider: 'claude' }, thisMac, profiles).account).toBe('default')
    expect(chatIdentity({ provider: 'claude' }, thisMac, [{ name: 'claude', configDir: '/home/a/.claude', label: 'Team' }]).account).toBe('Team')
    expect(chatIdentity({ provider: 'codex', configDir: '/home/a/.claudew' }, thisMac, profiles)).not.toHaveProperty('account')
  })

  it('names the other Mac while it is being viewed', () => {
    expect(chatIdentity({ provider: 'codex' }, otherMac, []).location).toEqual({ kind: 'host', label: 'Studio' })
  })

  it('puts a Cursor cloud agent in Cursor Cloud, whichever Mac hosts its pane', () => {
    for (const host of [thisMac, otherMac]) {
      expect(chatIdentity({ provider: 'cursor', sessionId: 'bc-123' }, host, []).location).toEqual({ kind: 'cloud', label: 'Cursor Cloud' })
    }
  })

  it('keeps local and not-yet-started Cursor chats on the Mac', () => {
    expect(chatIdentity({ provider: 'cursor', sessionId: 'agent-123' }, thisMac, []).location.kind).toBe('local')
    expect(chatIdentity({ provider: 'cursor' }, thisMac, []).location.kind).toBe('local')
    expect(chatIdentity({ provider: 'claude', sessionId: 'bc-123' }, thisMac, []).location.kind).toBe('local')
  })
})

it('lists only the panes whose chat runs in Cursor Cloud', () => {
  const chat = (paneId: string, provider: 'cursor' | 'claude', sessionId: string): ChatState => ({
    paneId, hostConnected: true, items: [], session: { paneId, provider, sessionId, hostPid: 1, hostVersion: 1, cwd: '/work', status: 'idle' },
  })
  expect([...cursorCloudPaneIds({ '%1': chat('%1', 'cursor', 'bc-1'), '%2': chat('%2', 'cursor', 'agent-2'), '%3': chat('%3', 'claude', 'c') })]).toEqual(['%1'])
})
