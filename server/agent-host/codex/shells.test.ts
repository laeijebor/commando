import { describe, expect, it } from 'vitest'
import type { ChatItem } from '../../../shared/agent-chat.js'
import { findShell, lastOutputLine, runningShells, outlivedTurn, shellCommand, shellEndState, shellProcess } from './shells.js'

const exec = { type: 'commandExecution', id: 'exec-1', command: "/bin/zsh -lc 'npm run dev'", processId: '84128', source: 'unifiedExecStartup', status: 'inProgress', commandActions: [] }

describe('Codex background shells', () => {
  it('takes only unified-exec starts with a usable process id', () => {
    expect(shellProcess(exec)).toBe('84128')
    expect(shellProcess({ ...exec, source: 'agent' })).toBeUndefined()
    expect(shellProcess({ ...exec, source: 'unifiedExecInteraction' })).toBeUndefined()
    expect(shellProcess({ ...exec, processId: null })).toBeUndefined()
    expect(shellProcess({ ...exec, processId: '../1' })).toBeUndefined()
  })
  it('names the command as the model wrote it', () => {
    expect(shellCommand({ ...exec, commandActions: [{ type: 'unknown', command: 'for i in 1 2; do echo $i; done' }] })).toBe('for i in 1 2; do echo $i; done')
    expect(shellCommand(exec)).toBe('npm run dev')
    expect(shellCommand({ ...exec, command: `/bin/bash -lc 'echo '\\''hi'\\'''` })).toBe("echo 'hi'")
    expect(shellCommand({ ...exec, command: 'npm test', commandActions: [{ command: 'a' }, { command: 'b' }] })).toBe('npm test')
  })
  it('spots a replayed command that outlived its turn', () => {
    // The turn ended at second 100; Codex completed the item later, when the process ended.
    expect(outlivedTurn({ ...exec, status: 'failed', completedAtMs: 108_000 }, 100)).toBe(true)
    expect(outlivedTurn({ ...exec, status: 'completed', completedAtMs: 100_900 }, 100)).toBe(false)
    expect(outlivedTurn({ ...exec, status: 'inProgress', completedAtMs: null }, 100)).toBe(true)
    expect(outlivedTurn({ ...exec, status: 'inProgress' }, undefined)).toBe(false)
    expect(outlivedTurn({ ...exec, source: 'agent', status: 'failed', completedAtMs: 108_000 }, 100)).toBe(false)
  })
  it('reads how a process ended', () => {
    expect(shellEndState({ status: 'failed', exitCode: -1 })).toBe('stopped')
    expect(shellEndState({ status: 'inProgress', exitCode: null })).toBe('stopped')
    expect(shellEndState({ status: 'completed', exitCode: 0 })).toBe('completed')
    expect(shellEndState({ status: 'failed', exitCode: 1 })).toBe('failed')
    expect(shellEndState({ status: 'completed', exitCode: 2 })).toBe('failed')
  })
  it('keeps the last printed line, without terminal escapes', () => {
    expect(lastOutputLine('tick 1\r\ntick 2\r\n\r\n')).toBe('tick 2')
    expect(lastOutputLine('\u001b[32m  ready\u001b[0m in 300 ms\n')).toBe('ready in 300 ms')
    expect(lastOutputLine('progress 10%\rprogress 90%')).toBe('progress 90%')
    expect(lastOutputLine('x'.repeat(500))).toHaveLength(200)
    expect(lastOutputLine('\n \n')).toBeUndefined()
    expect(lastOutputLine(undefined)).toBeUndefined()
  })
  it('finds the shell a Stop names and the thread it runs in', () => {
    const base = { turnId: 't', status: 'running' as const, createdAt: 1, updatedAt: 1 }
    const items: ChatItem[] = [
      { ...base, id: 'agent', kind: 'subagent', toolUseId: 'spawn', description: 'worker', agentId: 'child-1', state: 'running' },
      { ...base, id: 'main-shell', kind: 'subagent', toolUseId: 'exec-1', description: 'npm run dev', agentId: '11', state: 'running', shell: true },
      { ...base, id: 'child-shell', parentToolUseId: 'agent', kind: 'subagent', toolUseId: 'exec-2', description: 'sleep 99', agentId: '22', state: 'running', shell: true },
    ]
    expect(findShell(items, '11', 'exec-1', 'main')).toMatchObject({ card: { id: 'main-shell' }, threadId: 'main' })
    expect(findShell(items, '22', 'exec-2', 'main')).toMatchObject({ card: { id: 'child-shell' }, threadId: 'child-1' })
    expect(findShell(items, 'child-1', 'spawn', 'main')).toBeUndefined()
    expect(findShell(items, '11', 'exec-2', 'main')).toBeUndefined()
    expect(runningShells(items, 'main').map(({ card, threadId }) => [card.id, threadId])).toEqual([['main-shell', 'main'], ['child-shell', 'child-1']])
    expect(runningShells(items.map((item) => item.id === 'child-shell' ? { ...item, state: 'stopped' } as ChatItem : item), 'main')).toHaveLength(1)
  })
})
