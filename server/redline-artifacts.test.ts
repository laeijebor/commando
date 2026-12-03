import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  defaultRedlineArtifactStatePath,
  MAX_ARTIFACT_DIRS,
  REDLINE_ARTIFACT_TTL_MS,
  RedlineArtifactError,
  RedlineArtifactRegistry,
} from './redline-artifacts.js'

function artifactDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'redline-artifacts-'))
  writeFileSync(join(dir, 'index.html'), '<h1>hi</h1>')
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets', 'app.css'), 'body{}')
  return dir
}

describe('RedlineArtifactRegistry', () => {
  it('namespaces the default state file by daemon port', () => {
    expect(defaultRedlineArtifactStatePath(3911)).toBe(join(homedir(), '.commando', 'redline-artifacts-3911.json'))
  })

  it('registers a directory and serves files under it', () => {
    const registry = new RedlineArtifactRegistry()
    const dir = realpathSync(artifactDir())
    const { id } = registry.register(dir)
    expect(id).toMatch(/^[0-9a-f]{16}$/)
    expect(registry.resolve(id, 'index.html')).toBe(join(dir, 'index.html'))
    expect(registry.resolve(id, 'assets/app.css')).toBe(join(dir, 'assets', 'app.css'))
  })

  it('finds only non-expired directory registrations by realpath', () => {
    let now = 1_000
    const registry = new RedlineArtifactRegistry({ now: () => now })
    const dir = artifactDir()
    try {
      const alias = join(dir, 'alias')
      symlinkSync(realpathSync(dir), alias)
      expect(registry.hasDirectory(dir)).toBe(false)
      registry.register(dir)
      expect(registry.hasDirectory(realpathSync(dir))).toBe(true)
      expect(registry.hasDirectory(alias)).toBe(true)
      expect(registry.hasDirectory(join(dir, 'assets'))).toBe(false)
      expect(registry.hasDirectory(join(dir, 'missing'))).toBe(false)
      now += REDLINE_ARTIFACT_TTL_MS
      expect(registry.hasDirectory(dir)).toBe(true)
      now++
      expect(registry.hasDirectory(alias)).toBe(false)
      const fresh = registry.register(dir)
      expect(registry.hasDirectory(dir)).toBe(true)
      registry.unregister(fresh.id)
      expect(registry.hasDirectory(dir)).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('finds a retained directory past its original registration ttl without changing its mtime', () => {
    let now = 1_000
    const registry = new RedlineArtifactRegistry({ now: () => now })
    const dir = artifactDir()
    try {
      const { id } = registry.register(dir)
      const mtime = statSync(dir).mtimeMs
      now += REDLINE_ARTIFACT_TTL_MS - 1
      registry.retain([id])
      now += 2
      expect(registry.hasDirectory(dir)).toBe(true)
      expect(statSync(dir).mtimeMs).toBe(mtime)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('serves index.html for the empty path and trailing slash', () => {
    const registry = new RedlineArtifactRegistry()
    const { id } = registry.register(realpathSync(artifactDir()))
    expect(registry.resolve(id, '')).toMatch(/index\.html$/)
    expect(registry.resolve(id, 'assets/')).toBeNull() // no assets/index.html
  })

  it('refuses traversal and absolute paths', () => {
    const registry = new RedlineArtifactRegistry()
    const { id } = registry.register(realpathSync(artifactDir()))
    expect(registry.resolve(id, '../etc/passwd')).toBeNull()
    expect(registry.resolve(id, 'assets/../../etc/passwd')).toBeNull()
    expect(registry.resolve(id, '/etc/passwd')).toBeNull()
    expect(registry.resolve(id, 'a%2F..%2F..')).toBeNull()
  })

  it('refuses symlinks that escape the registered directory', () => {
    const registry = new RedlineArtifactRegistry()
    const dir = realpathSync(artifactDir())
    symlinkSync('/etc', join(dir, 'escape'))
    const { id } = registry.register(dir)
    expect(registry.resolve(id, 'escape/passwd')).toBeNull()
  })

  it('returns null for unknown ids and missing files', () => {
    const registry = new RedlineArtifactRegistry()
    const { id } = registry.register(realpathSync(artifactDir()))
    expect(registry.resolve('0123456789abcdef', 'index.html')).toBeNull()
    expect(registry.resolve(id, 'nope.html')).toBeNull()
  })

  it('rejects bad registrations', () => {
    const registry = new RedlineArtifactRegistry()
    expect(() => registry.register('relative/path')).toThrow(RedlineArtifactError)
    expect(() => registry.register('/definitely/not/a/real/dir-xyz')).toThrow(RedlineArtifactError)
    const filePath = join(artifactDir(), 'index.html')
    expect(() => registry.register(filePath)).toThrow(RedlineArtifactError)
  })

  it('releases the oldest registration when full, counting a re-registration as fresh', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    let clock = 1_000
    const registry = new RedlineArtifactRegistry({ statePath, now: () => clock++ })
    const dirs = Array.from({ length: MAX_ARTIFACT_DIRS }, () => realpathSync(artifactDir()))
    const ids = dirs.map((dir) => registry.register(dir).id)
    expect(registry.register(dirs[0]).id).toBe(ids[0])
    const dir = realpathSync(artifactDir())
    const { id } = registry.register(dir)
    expect(registry.resolve(id, 'index.html')).toBe(join(dir, 'index.html'))
    expect(registry.resolve(ids[0], 'index.html')).toBe(join(dirs[0], 'index.html'))
    expect(registry.resolve(ids[1], 'index.html')).toBeNull()
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { artifacts: Array<{ id: string }> }
    expect(persisted.artifacts).toHaveLength(MAX_ARTIFACT_DIRS)
    expect(persisted.artifacts.map((artifact) => artifact.id)).not.toContain(ids[1])
  })

  it('never releases a registration a tab still shows, however many others are registered', () => {
    let clock = 1_000
    const registry = new RedlineArtifactRegistry({ now: () => clock++ })
    const dirs = Array.from({ length: MAX_ARTIFACT_DIRS }, () => realpathSync(artifactDir()))
    const ids = dirs.map((dir) => registry.register(dir).id)
    registry.retain([ids[0]])
    for (let i = 0; i < MAX_ARTIFACT_DIRS; i++) registry.register(realpathSync(artifactDir()))
    expect(registry.directory(ids[0])).toBe(dirs[0])
    expect(registry.directory(ids[1])).toBeNull()
  })

  it('ensure with retain keeps the registration through the capacity trim until a retain call drops it', () => {
    let clock = 1_000
    const registry = new RedlineArtifactRegistry({ now: () => clock++ })
    const dir = realpathSync(artifactDir())
    const { id } = registry.ensure(dir, { retain: true })
    for (let index = 0; index < MAX_ARTIFACT_DIRS + 2; index++) registry.register(realpathSync(artifactDir()))
    expect(registry.directory(id)).toBe(dir)
    // An existing registration joins the retained set too.
    const other = realpathSync(artifactDir())
    const existing = registry.register(other).id
    expect(registry.ensure(other, { retain: true }).id).toBe(existing)
    registry.retain([id, existing])
    for (let index = 0; index < MAX_ARTIFACT_DIRS + 2; index++) registry.register(realpathSync(artifactDir()))
    expect(registry.directory(existing)).toBe(other)
    // Once the owner stops passing it, the capacity applies again.
    registry.retain([])
    registry.register(realpathSync(artifactDir()))
    expect(registry.directory(id)).toBeNull()
  })

  it('ensure reuses a live registration without refreshing it, and registers a missing one', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    let clock = 1_000
    const registry = new RedlineArtifactRegistry({ statePath, now: () => clock })
    const dir = realpathSync(artifactDir())
    const { id } = registry.register(dir)
    const written = readFileSync(statePath, 'utf8')
    clock += 60_000
    expect(registry.ensure(dir)).toEqual({ id })
    expect(readFileSync(statePath, 'utf8')).toBe(written)
    // Still the original age: it lapses a TTL after its registration, then ensure registers it again.
    clock = 1_000 + REDLINE_ARTIFACT_TTL_MS + 1
    expect(registry.directory(id)).toBeNull()
    const fresh = registry.ensure(dir)
    expect(registry.directory(fresh.id)).toBe(dir)
    const other = realpathSync(artifactDir())
    expect(registry.directory(registry.ensure(other).id)).toBe(other)
    expect(() => registry.ensure('relative/dir')).toThrow(RedlineArtifactError)
  })

  it('unregister frees the id', () => {
    const registry = new RedlineArtifactRegistry()
    const { id } = registry.register(realpathSync(artifactDir()))
    expect(registry.unregister(id)).toBe(true)
    expect(registry.unregister(id)).toBe(false)
    expect(registry.resolve(id, 'index.html')).toBeNull()
  })

  it('persists registrations: a new instance over the same state file serves the same id', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const dir = realpathSync(artifactDir())
    const { id } = new RedlineArtifactRegistry({ statePath }).register(dir)
    const reborn = new RedlineArtifactRegistry({ statePath })
    expect(reborn.resolve(id, 'index.html')).toBe(join(dir, 'index.html'))
  })

  it.each(['null', '{"artifacts":"nope"}'])('ignores an invalid state container: %s', (contents) => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    writeFileSync(statePath, contents)
    const registry = new RedlineArtifactRegistry({ statePath })
    const dir = realpathSync(artifactDir())
    const { id } = registry.register(dir)
    expect(registry.resolve(id, 'index.html')).toBe(join(dir, 'index.html'))
  })

  it('persists the state file with owner-only permissions', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    new RedlineArtifactRegistry({ statePath }).register(realpathSync(artifactDir()))
    expect(statSync(statePath).mode & 0o777).toBe(0o600)
  })

  it('re-registering the same directory returns the existing id', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const registry = new RedlineArtifactRegistry({ statePath })
    const dir = realpathSync(artifactDir())
    const first = registry.register(dir)
    expect(registry.register(dir).id).toBe(first.id)
    // Idempotent hits must not burn the cap.
    for (let index = 0; index < 15; index += 1) registry.register(artifactDir())
    expect(registry.register(dir).id).toBe(first.id)
  })

  it('drops persisted entries whose directory has vanished', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const dir = realpathSync(artifactDir())
    const { id } = new RedlineArtifactRegistry({ statePath }).register(dir)
    rmSync(dir, { recursive: true, force: true })
    const reborn = new RedlineArtifactRegistry({ statePath })
    expect(reborn.resolve(id, 'index.html')).toBeNull()
  })

  it('expires persisted entries older than the ttl', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const dir = realpathSync(artifactDir())
    let clock = 1_000
    const { id } = new RedlineArtifactRegistry({ statePath, now: () => clock }).register(dir)
    clock += REDLINE_ARTIFACT_TTL_MS + 1
    const reborn = new RedlineArtifactRegistry({ statePath, now: () => clock })
    expect(reborn.resolve(id, 'index.html')).toBeNull()
  })

  it('expires entries while the registry is running', () => {
    let clock = 1_000
    const registry = new RedlineArtifactRegistry({ now: () => clock })
    const { id } = registry.register(realpathSync(artifactDir()))
    clock += REDLINE_ARTIFACT_TTL_MS + 1
    expect(registry.resolve(id, 'index.html')).toBeNull()
  })

  it('retain keeps a shown registration alive past the ttl, refreshing at most daily', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    let clock = 1_000
    const registry = new RedlineArtifactRegistry({ statePath, now: () => clock })
    const { id } = registry.register(realpathSync(artifactDir()))
    const other = registry.register(realpathSync(artifactDir())).id
    const written = () => readFileSync(statePath, 'utf8')
    const before = written()
    clock += 60_000
    registry.retain([id])
    expect(written()).toBe(before)
    clock += REDLINE_ARTIFACT_TTL_MS - 120_000
    registry.retain([id, 'unknown'])
    clock += 120_000
    expect(registry.resolve(id, 'index.html')).not.toBeNull()
    expect(registry.resolve(other, 'index.html')).toBeNull()
    expect(new RedlineArtifactRegistry({ statePath, now: () => clock }).resolve(id, 'index.html')).not.toBeNull()
  })

  it('retain does not revive an expired registration', () => {
    let clock = 1_000
    const registry = new RedlineArtifactRegistry({ now: () => clock })
    const { id } = registry.register(realpathSync(artifactDir()))
    clock += REDLINE_ARTIFACT_TTL_MS + 1
    registry.retain([id])
    expect(registry.resolve(id, 'index.html')).toBeNull()
  })

  it('prunes expired entries before enforcing the registration cap', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    let clock = 1_000
    const registry = new RedlineArtifactRegistry({ statePath, now: () => clock })
    const expiredIds = Array.from({ length: MAX_ARTIFACT_DIRS }, () => registry.register(realpathSync(artifactDir())).id)
    clock += REDLINE_ARTIFACT_TTL_MS + 1
    const dir = realpathSync(artifactDir())
    const { id } = registry.register(dir)
    expect(registry.resolve(id, 'index.html')).toBe(join(dir, 'index.html'))
    expect(registry.resolve(expiredIds[0], 'index.html')).toBeNull()
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { artifacts: unknown[] }
    expect(persisted.artifacts).toHaveLength(1)
  })

  it('drops an entry when its persisted directory path has been rebound to a symlink', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const dir = realpathSync(artifactDir())
    const replacement = realpathSync(artifactDir())
    const { id } = new RedlineArtifactRegistry({ statePath }).register(dir)
    rmSync(dir, { recursive: true, force: true })
    symlinkSync(replacement, dir)
    const reborn = new RedlineArtifactRegistry({ statePath })
    expect(reborn.resolve(id, 'index.html')).toBeNull()
  })

  it('keeps the MAX_ARTIFACT_DIRS newest valid persisted entries', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const artifacts = Array.from({ length: MAX_ARTIFACT_DIRS + 1 }, (_, index) => ({
      id: index.toString(16).padStart(16, '0'),
      dir: realpathSync(artifactDir()),
      registeredAt: index + 1,
    }))
    writeFileSync(statePath, JSON.stringify({ artifacts }))
    const registry = new RedlineArtifactRegistry({ statePath, now: () => 20 })
    expect(registry.resolve(artifacts[0].id, 'index.html')).toBeNull()
    for (const artifact of artifacts.slice(1)) {
      expect(registry.resolve(artifact.id, 'index.html')).toBe(join(artifact.dir, 'index.html'))
    }
  })

  it('deduplicates persisted directories by keeping the newest id', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const dir = realpathSync(artifactDir())
    const olderId = '0000000000000001'
    const newerId = '0000000000000002'
    writeFileSync(
      statePath,
      JSON.stringify({
        artifacts: [
          { id: olderId, dir, registeredAt: 10 },
          { id: newerId, dir, registeredAt: 20 },
        ],
      }),
    )
    const registry = new RedlineArtifactRegistry({ statePath, now: () => 20 })
    expect(registry.resolve(olderId, 'index.html')).toBeNull()
    expect(registry.resolve(newerId, 'index.html')).toBe(join(dir, 'index.html'))
  })

  it('rejects non-finite timestamps and clamps future timestamps on load', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const invalidDir = realpathSync(artifactDir())
    const futureDir = realpathSync(artifactDir())
    writeFileSync(
      statePath,
      `{"artifacts":[{"id":"0000000000000001","dir":${JSON.stringify(invalidDir)},"registeredAt":1e999},{"id":"0000000000000002","dir":${JSON.stringify(futureDir)},"registeredAt":200}]}`,
    )
    const registry = new RedlineArtifactRegistry({ statePath, now: () => 100 })
    expect(registry.resolve('0000000000000001', 'index.html')).toBeNull()
    expect(registry.resolve('0000000000000002', 'index.html')).toBe(join(futureDir, 'index.html'))
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as {
      artifacts: Array<{ id: string; registeredAt: number }>
    }
    expect(persisted.artifacts).toEqual([{ id: '0000000000000002', dir: futureDir, registeredAt: 100 }])
  })

  it('does not retain a registration when persisting it fails', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const registry = new RedlineArtifactRegistry({ statePath })
    for (let index = 0; index < 15; index += 1) registry.register(realpathSync(artifactDir()))
    rmSync(statePath)
    mkdirSync(statePath)
    expect(() => registry.register(realpathSync(artifactDir()))).toThrow()
    rmSync(statePath, { recursive: true })
    expect(() => registry.register(realpathSync(artifactDir()))).not.toThrow()
  })

  it('does not remove a registration when persisting the removal fails', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const registry = new RedlineArtifactRegistry({ statePath })
    const dir = realpathSync(artifactDir())
    const { id } = registry.register(dir)
    rmSync(statePath)
    mkdirSync(statePath)
    expect(() => registry.unregister(id)).toThrow()
    expect(registry.resolve(id, 'index.html')).toBe(join(dir, 'index.html'))
  })

  it('trims all released overflow registrations and keeps the bound during further insertions', () => {
    let now = 1000
    const registry = new RedlineArtifactRegistry({ now: () => now++ }), ids: string[] = []
    for (let i = 0; i < MAX_ARTIFACT_DIRS + 10; i++) {
      ids.push(registry.register(realpathSync(artifactDir())).id)
      registry.retain(ids)
    }
    registry.retain([])
    expect(ids.filter((id) => registry.directory(id))).toHaveLength(MAX_ARTIFACT_DIRS)
    expect(registry.directory(ids[0])).toBeNull()
    const newest = registry.register(realpathSync(artifactDir())).id
    expect(ids.filter((id) => registry.directory(id))).toHaveLength(MAX_ARTIFACT_DIRS - 1)
    expect(registry.directory(newest)).not.toBeNull()
  })
  it('unregister removes the entry from the state file too', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const registry = new RedlineArtifactRegistry({ statePath })
    const { id } = registry.register(realpathSync(artifactDir()))
    registry.unregister(id)
    const reborn = new RedlineArtifactRegistry({ statePath })
    expect(reborn.resolve(id, 'index.html')).toBeNull()
  })
})

it('persists read-only registrations and protects snapshot subdirectories registered through aliases', () => {
  const root = realpathSync(artifactDir()), statePath = join(root, 'registry.json')
  try {
    const source = join(root, 'assets')
    const registry = new RedlineArtifactRegistry({ statePath })
    const id = registry.register(source, true).id
    expect(registry.register(source).id).toBe(id)
    expect(registry.isReadOnly(id)).toBe(true)
    expect(new RedlineArtifactRegistry({ statePath }).isReadOnly(id)).toBe(true)
    const snapshotRegistry = new RedlineArtifactRegistry({ readOnlyRoot: source })
    mkdirSync(join(source, 'nested'))
    symlinkSync(join(source, 'nested'), join(root, 'alias'))
    expect(snapshotRegistry.isReadOnly(snapshotRegistry.register(join(root, 'alias')).id)).toBe(true)
    expect(snapshotRegistry.isReadOnly(snapshotRegistry.register(root).id)).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

describe('folders that vanish', () => {
  it('remembers a folder gone after a restart, says why, and revives its id when it is rebuilt there', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const dir = realpathSync(artifactDir())
    const { id } = new RedlineArtifactRegistry({ statePath }).register(dir)
    rmSync(dir, { recursive: true, force: true })

    const restarted = new RedlineArtifactRegistry({ statePath })
    expect(restarted.resolve(id, 'index.html')).toBeNull()
    expect(restarted.unavailableReason(id)).toContain(`This folder no longer exists: ${dir}.`)
    expect(restarted.unavailableReason(id)).toContain('macOS empties when the Mac restarts')
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { artifacts: unknown[]; gone: Array<{ id: string; dir: string }> }
    expect(persisted.artifacts).toEqual([])
    expect(persisted.gone).toEqual([expect.objectContaining({ id, dir })])

    // A second restart still knows; the rebuilt folder gets the same id, so the old tab works again.
    const again = new RedlineArtifactRegistry({ statePath })
    expect(again.unavailableReason(id)).toContain(dir)
    mkdirSync(dir)
    writeFileSync(join(dir, 'index.html'), '<h1>back</h1>')
    expect(again.register(dir)).toEqual({ id })
    expect(again.resolve(id, 'index.html')).toBe(join(dir, 'index.html'))
    expect(again.unavailableReason(id)).toBeNull()
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({ artifacts: [expect.objectContaining({ id, dir })] })
  })

  it('keeps serving a vanished folder\'s backup across a restart, and the rebuilt folder once it is back', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    const dir = realpathSync(artifactDir()), backup = realpathSync(artifactDir())
    writeFileSync(join(backup, 'index.html'), '<h1>backup</h1>')
    const registry = new RedlineArtifactRegistry({ statePath })
    const { id } = registry.register(dir)
    registry.setBackup(id, backup)
    expect(registry.servedFolders()).toEqual(new Set([dir, backup]))
    rmSync(dir, { recursive: true, force: true })

    const restarted = new RedlineArtifactRegistry({ statePath })
    expect(restarted.resolve(id, 'index.html')).toBe(join(backup, 'index.html'))
    expect(restarted.registeredDirectory(id)).toBe(dir)
    expect(restarted.unavailableReason(id)).toBeNull()
    // Registering the vanished folder again (a board reopening it) keeps the registration and its backup.
    expect(restarted.register(dir)).toEqual({ id })

    mkdirSync(dir)
    writeFileSync(join(dir, 'index.html'), '<h1>rebuilt</h1>')
    expect(restarted.register(dir)).toEqual({ id })
    expect(restarted.resolve(id, 'index.html')).toBe(join(dir, 'index.html'))
    expect(restarted.backupDirectory(id)).toBe(backup)

    // Both gone: nothing to serve, and the reason names the folder.
    rmSync(dir, { recursive: true, force: true })
    rmSync(backup, { recursive: true, force: true })
    expect(restarted.unavailableReason(id)).toContain(dir)
    expect(new RedlineArtifactRegistry({ statePath }).unavailableReason(id)).toContain(dir)
  })

  it('says why while the daemon runs, and knows nothing of an id it never had', () => {
    const registry = new RedlineArtifactRegistry()
    const dir = realpathSync(artifactDir())
    const { id } = registry.register(dir)
    expect(registry.unavailableReason(id)).toBeNull()
    rmSync(dir, { recursive: true, force: true })
    expect(registry.unavailableReason(id)).toContain(dir)
    expect(registry.unavailableReason('0123456789abcdef')).toBeNull()
  })

  it('forgets a vanished folder after a week', () => {
    const statePath = join(mkdtempSync(join(tmpdir(), 'redline-state-')), 'artifacts.json')
    let clock = 1_000_000
    const dir = realpathSync(artifactDir())
    const { id } = new RedlineArtifactRegistry({ statePath, now: () => clock }).register(dir)
    rmSync(dir, { recursive: true, force: true })
    new RedlineArtifactRegistry({ statePath, now: () => clock })
    clock += REDLINE_ARTIFACT_TTL_MS + 1
    const later = new RedlineArtifactRegistry({ statePath, now: () => clock })
    expect(later.unavailableReason(id)).toBeNull()
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({ artifacts: [] })
  })
})
