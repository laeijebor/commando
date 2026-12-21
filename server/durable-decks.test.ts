import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { backupName, deckBackupsRoot, FolderBackups, isTemporaryPath, replaceWithCopy } from './durable-decks.js'
import { RedlineArtifactRegistry } from './redline-artifacts.js'

const made: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'durable-decks-')))
  made.push(dir)
  return dir
}

function deck(root: string, name = 'impact-slide'): string {
  const dir = join(root, 'do-cost', name)
  mkdirSync(join(dir, 'png'), { recursive: true })
  mkdirSync(join(dir, '.slides', 'check'), { recursive: true })
  mkdirSync(join(dir, 'node_modules'))
  writeFileSync(join(dir, 'deck.html'), '<section id="one">One</section>')
  writeFileSync(join(dir, 'png', '01.png'), 'png')
  writeFileSync(join(dir, '.slides', 'check', '01.png'), 'check')
  writeFileSync(join(dir, 'node_modules', 'x.js'), 'x')
  symlinkSync('/etc/hosts', join(dir, 'hosts'))
  return dir
}

describe('isTemporaryPath', () => {
  it('counts folders inside the system temporary folders, not the roots themselves', () => {
    expect(isTemporaryPath('/private/tmp/do-cost/impact-slide')).toBe(true)
    expect(isTemporaryPath(realpathSync(tmpdir()) + '/deck')).toBe(true)
    expect(isTemporaryPath('/private/tmp')).toBe(false)
    expect(isTemporaryPath('/Users/someone/decks/q4')).toBe(false)
  })
})

describe('backupName', () => {
  it('names the backup after the last two segments plus a hash of the path', () => {
    expect(backupName('/private/tmp/exp-decks/116278')).toMatch(/^exp-decks-116278-[0-9a-f]{8}$/)
    expect(backupName('/a/x/deck')).not.toBe(backupName('/b/x/deck'))
  })
})

describe('replaceWithCopy', () => {
  it('copies without hidden entries, node_modules or symlinks, and gives up over the limits', async () => {
    const source = deck(scratch()), root = scratch()
    const { dir: copy, files } = (await replaceWithCopy(source, root, 'deck', { files: 10, bytes: 1024 }))!
    expect(files).toBe(2)
    expect(readFileSync(join(copy, 'deck.html'), 'utf8')).toContain('One')
    expect(readFileSync(join(copy, 'png', '01.png'), 'utf8')).toBe('png')
    for (const skipped of ['.slides', 'node_modules', 'hosts']) expect(existsSync(join(copy, skipped))).toBe(false)
    expect(await replaceWithCopy(source, root, 'deck', { files: 1, bytes: 1024 })).toBeUndefined()
    // Too few files (a folder being deleted) leaves the earlier copy too.
    rmSync(join(source, 'png'), { recursive: true })
    expect(await replaceWithCopy(source, root, 'deck', { files: 10, bytes: 1024 }, 2)).toBeUndefined()
    expect(readFileSync(join(copy, 'png', '01.png'), 'utf8')).toBe('png')
  })
})

describe('FolderBackups', () => {
  function setup() {
    const temp = scratch(), home = scratch()
    const registry = new RedlineArtifactRegistry()
    const backups = new FolderBackups(registry, { home, tempRoots: [temp], delayMs: 10 })
    return { temp, home, registry, backups }
  }

  it('backs up a temporary folder, and its registration serves the backup once the folder is gone', async () => {
    const { temp, home, registry, backups } = setup()
    const dir = deck(temp)
    const { id } = registry.register(dir)
    const { backup } = await backups.keep(id)
    expect(backup!.startsWith(realpathSync(deckBackupsRoot(home)) + '/')).toBe(true)
    expect(registry.directory(id)).toBe(dir)
    expect(registry.resolve(id, 'deck.html')).toBe(join(dir, 'deck.html'))
    rmSync(dir, { recursive: true, force: true })
    expect(registry.directory(id)).toBe(backup)
    expect(registry.resolve(id, 'deck.html')).toBe(join(backup!, 'deck.html'))
    expect(registry.unavailableReason(id)).toBeNull()
  })

  it('leaves folders outside the temporary folders alone', async () => {
    const { home, registry, backups } = setup()
    const { id } = registry.register(deck(scratch()))
    expect(await backups.keep(id)).toEqual({})
    expect(existsSync(deckBackupsRoot(home))).toBe(false)
  })

  it('refreshes the backup after the folder changes', async () => {
    const { temp, registry, backups } = setup()
    const dir = deck(temp)
    const { id } = registry.register(dir)
    const { backup } = await backups.keep(id)
    writeFileSync(join(dir, 'deck.html'), '<section id="two">Two</section>')
    backups.changed(id)
    await vi.waitFor(() => expect(readFileSync(join(backup!, 'deck.html'), 'utf8')).toContain('Two'))
  })

  it('refreshes only folders that have a backup, and never from a half-deleted folder', async () => {
    const { temp, registry, backups } = setup()
    const dir = deck(temp)
    const { id } = registry.register(dir)
    backups.changed(id)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(registry.backupDirectory(id)).toBeNull()

    const { backup } = await backups.keep(id)
    writeFileSync(join(dir, 'png', '02.png'), 'png')
    writeFileSync(join(dir, 'deck.html'), '<section id="two">Two</section>')
    backups.changed(id)
    await vi.waitFor(() => expect(readFileSync(join(backup!, 'deck.html'), 'utf8')).toContain('Two'))
    rmSync(join(dir, 'png'), { recursive: true })
    backups.changed(id)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readFileSync(join(backup!, 'png', '01.png'), 'utf8')).toBe('png')
  })

  it('keeps the deletion guard after a restart, counting the files already in the backup', async () => {
    const { temp, home, registry } = setup()
    const dir = deck(temp)
    const { id } = registry.register(dir)
    const { backup } = await new FolderBackups(registry, { home, tempRoots: [temp], delayMs: 10 }).keep(id)
    const restarted = new FolderBackups(registry, { home, tempRoots: [temp], delayMs: 10 })
    rmSync(join(dir, 'png'), { recursive: true })
    rmSync(join(dir, 'deck.html'))
    restarted.changed(id)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readFileSync(join(backup!, 'deck.html'), 'utf8')).toContain('One')
  })

  it('does not leave a failed copy as an unhandled rejection', async () => {
    const { temp, home, registry } = setup()
    const { id } = registry.register(deck(temp))
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    // A file where ~/.commando should be makes every copy fail.
    writeFileSync(join(home, '.commando'), '')
    await expect(new FolderBackups(registry, { home, tempRoots: [temp] }).keep(id)).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 20))
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('does not retry a folder too large to back up until it is kept again', async () => {
    const temp = scratch(), home = scratch()
    const registry = new RedlineArtifactRegistry()
    const backups = new FolderBackups(registry, { home, tempRoots: [temp], limits: { files: 1, bytes: 1024 }, delayMs: 10 })
    const { id } = registry.register(deck(temp))
    registry.setBackup(id, scratch())
    expect((await backups.keep(id)).warning).toMatch(/too large/)
    backups.changed(id)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(existsSync(deckBackupsRoot(home))).toBe(true)
    expect((await import('node:fs')).readdirSync(deckBackupsRoot(home)).filter((name) => !name.startsWith('.'))).toEqual([])
  })

  it('warns instead of backing up a folder over the limits', async () => {
    const temp = scratch(), home = scratch()
    const registry = new RedlineArtifactRegistry()
    const backups = new FolderBackups(registry, { home, tempRoots: [temp], limits: { files: 1, bytes: 1024 } })
    const { id } = registry.register(deck(temp))
    expect((await backups.keep(id)).warning).toMatch(/too large to back up/)
  })

  it('prunes old backups no registration uses', async () => {
    const { temp, home, registry, backups } = setup()
    const { id } = registry.register(deck(temp))
    const { backup } = await backups.keep(id)
    const stale = join(deckBackupsRoot(home), 'stale-deck-00000000')
    mkdirSync(stale)
    utimesSync(stale, new Date(0), new Date(0))
    utimesSync(backup!, new Date(0), new Date(0))
    // A board reopening a tab registers the backup folder itself; that registration protects it too.
    const reopened = join(deckBackupsRoot(home), 'reopened-deck-00000000')
    mkdirSync(reopened)
    utimesSync(reopened, new Date(0), new Date(0))
    registry.register(reopened)
    await backups.prune()
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(backup!)).toBe(true)
    expect(existsSync(reopened)).toBe(true)
  })
})
