import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ControlHelperApp, defaultControlHelperPath } from './helper-app.js'
import { ControlSettingsStore } from './settings.js'

const directories: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
async function folder(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'commando-control-app-'))
  directories.push(directory)
  return directory
}
function child(event: 'exit' | 'spawn' | 'error', value?: unknown) {
  const process = Object.assign(new EventEmitter(), { unref: vi.fn() })
  setImmediate(() => process.emit(event, value))
  return process as unknown as ChildProcess
}

it('opens the app through macOS in the background with the port and the token file, never the token', async () => {
  const spawn = vi.fn(() => child('exit', 0))
  await new ControlHelperApp({ port: 4410, tokenFile: '/state/agent-hook-token', path: '/Apps/Commando Control Host.app', spawn }).launch()
  expect(spawn).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', ['-g', '-n', '/Apps/Commando Control Host.app', '--args', '--port', '4410', '--token-file', '/state/agent-hook-token'])
})

it('runs a bare executable directly', async () => {
  const spawn = vi.fn(() => child('spawn'))
  await new ControlHelperApp({ port: 4410, tokenFile: '/t', path: '/build/CommandoControlHost', spawn }).launch()
  expect(spawn).toHaveBeenCalledExactlyOnceWith('/build/CommandoControlHost', ['--port', '4410', '--token-file', '/t'])
})

it('explains a failed launch', async () => {
  const app = (process: () => ChildProcess) => new ControlHelperApp({ port: 1, tokenFile: '/t', path: '/x.app', spawn: process })
  await expect(app(() => child('exit', 1)).launch()).rejects.toThrow('macOS could not open the remote control app')
  await expect(app(() => child('error', new Error('ENOENT'))).launch()).rejects.toThrow('could not be started: ENOENT')
})

it('finds the installed app and its build number', async () => {
  vi.stubEnv('HOME', '/Users/someone')
  expect(defaultControlHelperPath()).toBe('/Users/someone/.commando/apps/Commando Control Host.app')
  const path = join(await folder(), 'Host.app')
  vi.stubEnv('COMMANDO_CONTROL_HOST_APP', path)
  const app = new ControlHelperApp({ port: 1, tokenFile: '/t' })
  expect(app.installed()).toBe(false)
  expect(app.installedVersion()).toBeNull()
  await mkdir(join(path, 'Contents'), { recursive: true })
  await writeFile(join(path, 'Contents', 'Info.plist'), '<plist><dict>\n<key>CFBundleShortVersionString</key>\n<string>1.0</string>\n\t<key>CFBundleVersion</key>\n\t<string>20261225.134501</string>\n</dict></plist>')
  expect(app.installed()).toBe(true)
  expect(app.installedVersion()).toBe('20261225.134501')
})

it('remembers the setting, off until it is turned on, and stays off when the file cannot be read', async () => {
  const path = join(await folder(), 'state', 'control-4410.json')
  expect(new ControlSettingsStore(path).enabled).toBe(false)
  new ControlSettingsStore(path).update({ enabled: true })
  expect(new ControlSettingsStore(path).enabled).toBe(true)
  new ControlSettingsStore(path).update({ enabled: false })
  expect(new ControlSettingsStore(path).enabled).toBe(false)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await writeFile(path, '{"enab')
  expect(new ControlSettingsStore(path).enabled).toBe(false)
})
