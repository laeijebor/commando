import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { markDevStartupListening, stopDevStackOnStartupFailure } from './dev-startup.js'

function statusFile(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'commando-dev-startup-')), 'status')
  writeFileSync(file, '')
  return file
}

describe('dev startup status', () => {
  it('stops the dev stack and records the reason when the first boot fails', () => {
    const file = statusFile()
    const stopWatcher = vi.fn()

    expect(stopDevStackOnStartupFailure(new Error('no Tailscale interface'), { statusFile: file, stopWatcher })).toBe(true)

    expect(stopWatcher).toHaveBeenCalledOnce()
    expect(readFileSync(file, 'utf8')).toBe('no Tailscale interface')
  })

  it('leaves the stack running when a restart fails after the daemon has listened', () => {
    const file = statusFile()
    const stopWatcher = vi.fn()
    markDevStartupListening({ statusFile: file })

    expect(stopDevStackOnStartupFailure(new Error('port in use'), { statusFile: file, stopWatcher })).toBe(false)

    expect(stopWatcher).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe('listening')
  })

  it('does nothing once the dev script has removed its status file', () => {
    const stopWatcher = vi.fn()

    expect(stopDevStackOnStartupFailure(new Error('boom'), { statusFile: join(tmpdir(), 'commando-dev-startup-gone'), stopWatcher })).toBe(false)

    expect(stopWatcher).not.toHaveBeenCalled()
  })

  it('does nothing outside the desktop dev script', () => {
    const stopWatcher = vi.fn()

    expect(stopDevStackOnStartupFailure(new Error('boom'), { stopWatcher })).toBe(false)

    expect(stopWatcher).not.toHaveBeenCalled()
  })
})
