import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  delete process.env.COMMANDO_RELEASE_ROOT
  vi.resetModules()
})

describe('COMMANDO_ROOT', () => {
  it('is this checkout outside release mode', async () => {
    const { COMMANDO_ROOT } = await import('./commando-root.js')
    expect(COMMANDO_ROOT).toBe(fileURLToPath(new URL('../', import.meta.url)))
  })

  it('is the stable release link in release mode, and keeps it out of child processes', async () => {
    process.env.COMMANDO_RELEASE_ROOT = '/Users/me/.commando/releases/current'
    const { COMMANDO_ROOT } = await import('./commando-root.js')
    expect(COMMANDO_ROOT).toBe('/Users/me/.commando/releases/current')
    expect(process.env.COMMANDO_RELEASE_ROOT).toBeUndefined()
  })
})
