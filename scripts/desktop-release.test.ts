import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const run = promisify(execFile)
const repository = fileURLToPath(new URL('../', import.meta.url))
const temporary: string[] = []
afterEach(async () => { for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true }) })

/**
 * A checkout with a real history and the real script, whose effects on the Mac (launchd, the desktop
 * app, notifications, npm) are replaced before it reaches its commands. `calls` lists them in order.
 */
async function checkout() {
  const directory = await mkdtemp(join(tmpdir(), 'commando-release-'))
  temporary.push(directory)
  const home = join(directory, 'home')
  const root = join(directory, 'checkout')
  const calls = join(directory, 'calls')
  const app = join(home, '.commando/apps/Commando Control Host.app')
  await mkdir(join(home, '.commando'), { recursive: true })
  await mkdir(join(root, 'scripts'), { recursive: true })
  await writeFile(calls, '')
  await writeFile(join(home, '.commando/desktop-release.env'), 'COMMANDO_PORT=4999\nCOMMANDO_TOKEN=release-token\n')

  const source = await readFile(join(repository, 'scripts/desktop-release.sh'), 'utf8')
  const dispatch = source.lastIndexOf('\ncase "${1:-}" in\n')
  expect(dispatch).toBeGreaterThan(0)
  await writeFile(join(root, 'scripts/desktop-release.sh'), `${source.slice(0, dispatch)}
call() { printf '%s\\n' "$*" >>"$TEST_CALLS"; }
notify() { call "notify $1"; }
require_main_checkout() { :; }
agent_loaded() { :; }
restart_daemon() { call "restart"; }
app_pid() { echo 1; }
build_app() { call "build desktop app"; }
install_app() { mkdir -p "$app"; printf '%s\\n' "$1" >"$app_commit_file"; }
install_dependencies() { mkdir -p "$1/node_modules/.bin" "$1/dist"; printf '{}' >"$1/dist/build.json"; printf '#!/bin/bash\\n' >"$1/node_modules/.bin/tsc"; cp "$1/node_modules/.bin/tsc" "$1/node_modules/.bin/vite"; chmod +x "$1/node_modules/.bin/"*; }
curl() { call "curl $* < $(cat)"; }
${source.slice(dispatch)}`)
  // Stands in for host-media's installer: records the folder it was run from and what it built.
  await writeFile(join(root, 'scripts/install-control-host.sh'), `#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd -P)"
printf 'install helper from %s\\n' "\${root##*/}" >>"$TEST_CALLS"
[[ ! -f "$root/apps/control-host/broken" ]] || { echo 'error: does not compile' >&2; exit 1; }
[[ ! -f "$root/apps/control-host/stuck" ]] || { echo $$ >"$HOME/stuck.pid"; sleep 300; }
mkdir -p "$HOME/.commando/apps/Commando Control Host.app" "$root/apps/control-host/.build" "$root/dist/Commando Control Host.app"
cp "$root/apps/control-host/main.swift" "$HOME/.commando/apps/Commando Control Host.app/"
`)
  const git = async (...args: string[]) => (await run('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args])).stdout.trim()
  await git('init', '-q', '-b', 'main')
  const commit = async (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(root, path, '..'), { recursive: true })
      await writeFile(join(root, path), content)
    }
    await git('add', '-A')
    await git('commit', '-q', '-m', 'change')
    return git('rev-parse', 'HEAD')
  }
  const rebuild = async (env: Record<string, string> = {}) => {
    await writeFile(calls, '')
    const { stdout } = await run('bash', [join(root, 'scripts/desktop-release.sh'), 'rebuild'], {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: directory, TEST_CALLS: calls, COMMANDO_DESKTOP_INSTALL_DIR: join(directory, 'Applications'), ...env },
    })
    return { stdout, calls: (await readFile(calls, 'utf8')).trim().split('\n') }
  }
  const stamp = () => readFile(join(home, '.commando/control-host.commit'), 'utf8').then((value) => value.trim(), () => undefined)
  return { home, root, app, commit, rebuild, stamp }
}
const exists = (path: string) => access(path).then(() => true, () => false)

describe('desktop-release.sh rebuild and the remote control app', () => {
  it('installs it from the release folder once the daemon is up, then only when its source changes', async () => {
    const { commit, rebuild, stamp, app, home } = await checkout()
    const first = await commit({ 'apps/desktop/a': '1', 'apps/control-host/main.swift': 'one', 'packages/control-kit/Package.swift': 'kit' })
    const installed = await rebuild()
    expect(installed.calls).toEqual([
      `notify Rebuilding ${first.slice(0, installed.calls[0].length - 'notify Rebuilding …'.length)}…`, 'build desktop app', 'restart',
      expect.stringMatching(/^notify Running /), `install helper from ${first}`,
      // The token goes to curl on its input, where other users' `ps` can't see it.
      'curl -s --max-time 5 -o /dev/null -H @- http://127.0.0.1:4999/api/control/status < Authorization: Bearer release-token',
    ])
    expect(await stamp()).toBe(first)
    expect(await readFile(join(app, 'main.swift'), 'utf8')).toBe('one')
    for (const leftover of ['apps/control-host/.build', 'dist/Commando Control Host.app']) expect(await exists(join(home, '.commando/releases', first, leftover)), leftover).toBe(false)

    await commit({ 'server/index.ts': 'unrelated' })
    expect((await rebuild()).calls.join('\n')).not.toContain('install helper')
    const kit = await commit({ 'packages/control-kit/Package.swift': 'kit 2' })
    expect((await rebuild()).calls).toContain(`install helper from ${kit}`)
    expect(await stamp()).toBe(kit)

    await rm(app, { recursive: true })
    expect((await rebuild()).calls).toContain(`install helper from ${kit}`)
  }, 60_000)

  it('finishes the release when the helper does not build, says so, and tries again next time', async () => {
    const { commit, rebuild, stamp, app, home } = await checkout()
    const broken = await commit({ 'apps/desktop/a': '1', 'apps/control-host/main.swift': 'one', 'apps/control-host/broken': '' })
    const failed = await rebuild()
    expect(failed.calls.at(-1)).toMatch(/^notify Commando is updated, but its remote control app is not\. Log: .*rebuild\.log$/)
    expect(failed.calls.join('\n')).not.toContain('update failed')
    expect(failed.stdout).toContain('error: does not compile')
    expect(failed.stdout.trim().split('\n').at(-1)).toBe('[desktop-release] Done')
    expect((await run('readlink', [join(home, '.commando/releases/current')])).stdout.trim()).toBe(broken)
    expect(await stamp()).toBeUndefined()
    expect(await exists(app)).toBe(false)
    expect((await rebuild()).calls).toContain(`install helper from ${broken}`)
  }, 60_000)

  it('gives up on a helper build that never ends, and leaves nothing of it running', async () => {
    const { commit, rebuild, stamp, home } = await checkout()
    await commit({ 'apps/desktop/a': '1', 'apps/control-host/main.swift': 'one', 'apps/control-host/stuck': '' })
    const stuck = await rebuild({ COMMANDO_CONTROL_HOST_BUILD_SECONDS: '3' })
    expect(stuck.calls.at(-1)).toMatch(/^notify Commando is updated, but its remote control app is not\./)
    expect(await stamp()).toBeUndefined()
    const group = (await readFile(join(home, 'stuck.pid'), 'utf8')).trim()
    expect((await run('ps', ['-A', '-o', 'pgid='])).stdout.split('\n').map((line) => line.trim())).not.toContain(group)
  }, 60_000)

  it('skips a release from before remote control existed', async () => {
    const { commit, rebuild, root, stamp } = await checkout()
    await rm(join(root, 'scripts/install-control-host.sh'))
    await commit({ 'apps/desktop/a': '1' })
    expect((await rebuild()).calls.at(-1)).toMatch(/^notify Running /)
    expect(await stamp()).toBeUndefined()
  }, 60_000)
})
