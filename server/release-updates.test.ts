import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ReleaseStatus } from '../shared/protocol.js'
import { readBuildInfo, ReleaseUpdates, releaseUpdatesFromEnv, type UpdateProcess } from './release-updates.js'

let repo: string
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()

function commit(file: string, subject: string): string {
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), subject)
  git('add', '-A')
  git('commit', '-q', '-m', subject)
  return git('rev-parse', 'HEAD')
}

function updates(build: string, options: { updateLog?: string; runUpdate?: () => UpdateProcess } = {}) {
  const statuses: ReleaseStatus[] = []
  const release = new ReleaseUpdates({
    build: { commit: build },
    repo,
    releaseScript: '/unused/desktop-release.sh',
    updateLog: options.updateLog ?? join(repo, 'missing.log'),
    changed: (status) => statuses.push(status),
    runUpdate: options.runUpdate,
    now: () => 1_000,
  })
  return { release, statuses }
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'commando-release-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
})

afterEach(() => rmSync(repo, { recursive: true, force: true }))

describe('ReleaseUpdates', () => {
  it('offers nothing while main is the built commit', async () => {
    const built = commit('a.txt', 'first')
    const { release, statuses } = updates(built)
    await release.check()
    expect(release.status()).toEqual({ builtCommit: built, available: null, update: null })
    expect(statuses).toEqual([])
  })

  it('lists the commits main gained since the build, newest first', async () => {
    const built = commit('a.txt', 'first')
    commit('server/x.ts', 'feat: second')
    const head = commit('package-lock.json', 'chore: bump deps')
    const { release, statuses } = updates(built)
    await release.check()
    expect(release.status().available).toEqual({
      mainCommit: head,
      count: 2,
      commits: [
        { hash: head, subject: 'chore: bump deps' },
        { hash: git('rev-parse', 'HEAD~1'), subject: 'feat: second' },
      ],
      rebuildsApp: false,
      changesDependencies: true,
    })
    expect(statuses).toHaveLength(1)
  })

  it('reports only when main moves', async () => {
    const built = commit('a.txt', 'first')
    commit('b.txt', 'second')
    const { release, statuses } = updates(built)
    await release.check()
    await release.check()
    expect(statuses).toHaveLength(1)
    commit('c.txt', 'third')
    await release.check()
    expect(statuses).toHaveLength(2)
    expect(statuses[1]?.available?.count).toBe(2)
    expect(statuses[1]?.available?.changesDependencies).toBe(false)
    commit('apps/desktop/Sources/App.swift', 'feat(desktop): fourth')
    await release.check()
    expect(statuses[2]?.available?.rebuildsApp).toBe(true)
  })

  it('offers nothing when main is behind the build', async () => {
    commit('a.txt', 'first')
    const built = commit('b.txt', 'second')
    git('reset', '-q', '--hard', 'HEAD~1')
    const { release } = updates(built)
    await release.check()
    expect(release.status().available).toBeNull()
  })

  it('offers nothing when the build commit is not in the repository', async () => {
    commit('a.txt', 'first')
    const { release } = updates('0'.repeat(40))
    await release.check()
    expect(release.status().available).toBeNull()
  })

  it('reports a failed update with the tail of the rebuild log', async () => {
    const built = commit('a.txt', 'first')
    const log = join(repo, 'release-update.log')
    const child = new EventEmitter()
    const { release, statuses } = updates(built, { updateLog: log, runUpdate: () => child })
    expect(release.startUpdate()).toEqual({ ok: true })
    expect(release.status().update).toEqual({ state: 'running', startedAt: 1_000 })
    expect(release.startUpdate()).toMatchObject({ ok: false, status: 409 })

    writeFileSync(log, '[desktop-release] Building the web UI\nerror TS2304: Cannot find name\n')
    child.emit('exit', 1)
    await expect.poll(() => release.status().update?.state).toBe('failed')
    expect(release.status().update).toEqual({
      state: 'failed',
      finishedAt: 1_000,
      logTail: '[desktop-release] Building the web UI\nerror TS2304: Cannot find name',
      logPath: log,
    })
    expect(statuses.map((status) => status.update?.state)).toEqual(['running', 'failed'])
    // A failed update can be retried.
    expect(release.startUpdate()).toEqual({ ok: true })
  })

  it('clears the update when the rebuild succeeds without restarting the daemon', async () => {
    const built = commit('a.txt', 'first')
    const child = new EventEmitter()
    const { release } = updates(built, { runUpdate: () => child })
    release.startUpdate()
    child.emit('exit', 0)
    await expect.poll(() => release.status().update).toBeNull()
  })
})

describe('releaseUpdatesFromEnv', () => {
  it('stays off outside release mode', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'commando-dist-'))
    try {
      writeFileSync(join(dist, 'build.json'), JSON.stringify({ commit: 'a'.repeat(40) }))
      const changed = () => {}
      expect(await releaseUpdatesFromEnv({ NODE_ENV: 'development', COMMANDO_RELEASE_SCRIPT: '/x/scripts/desktop-release.sh' }, dist, changed)).toBeUndefined()
      expect(await releaseUpdatesFromEnv({ NODE_ENV: 'production' }, dist, changed)).toBeUndefined()
      expect(await releaseUpdatesFromEnv({ NODE_ENV: 'production', COMMANDO_RELEASE_SCRIPT: '/x/scripts/desktop-release.sh' }, dist, changed)).toBeInstanceOf(ReleaseUpdates)
      const env: NodeJS.ProcessEnv = { NODE_ENV: 'production', COMMANDO_RELEASE_SCRIPT: '/x/s.sh', COMMANDO_RELEASE_REPO: '/x', COMMANDO_RELEASE_LOG_DIR: '/l' }
      await releaseUpdatesFromEnv(env, dist, changed)
      // Panes of a tmux server this daemon starts must not inherit release mode.
      expect(env).toEqual({ NODE_ENV: 'production' })
      rmSync(join(dist, 'build.json'))
      expect(await releaseUpdatesFromEnv({ NODE_ENV: 'production', COMMANDO_RELEASE_SCRIPT: '/x/scripts/desktop-release.sh' }, dist, changed)).toBeUndefined()
    } finally {
      rmSync(dist, { recursive: true, force: true })
    }
  })

  it('accepts only a full commit hash in build.json', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'commando-dist-'))
    try {
      const path = join(dist, 'build.json')
      writeFileSync(path, JSON.stringify({ commit: 'dev' }))
      expect(await readBuildInfo(path)).toBeUndefined()
      writeFileSync(path, '{ nope')
      expect(await readBuildInfo(path)).toBeUndefined()
      writeFileSync(path, JSON.stringify({ commit: 'b'.repeat(40), appCommit: 'c'.repeat(40), builtAt: 'now' }))
      expect(await readBuildInfo(path)).toEqual({ commit: 'b'.repeat(40), appCommit: 'c'.repeat(40), builtAt: 'now' })
    } finally {
      rmSync(dist, { recursive: true, force: true })
    }
  })
})
