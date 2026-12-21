import { mkdir, mkdtemp, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { commandoNodePath, ensureCommandoNode, hookNodeCommand } from './commando-node.js'

describe('Commando Node link', () => {
  let home: string
  let node: string
  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'commando-node-')))
    node = join(home, 'node')
    await writeFile(node, '')
  })
  afterEach(async () => { await rm(home, { recursive: true, force: true }) })

  it('lives beside the hooks folder', () => {
    expect(commandoNodePath('/Users/me')).toBe('/Users/me/.commando/bin/node')
  })

  it('makes the link, keeps a working one, and repoints a dangling one', async () => {
    const link = commandoNodePath(home)
    expect(await ensureCommandoNode(home, node)).toBe(link)
    expect(await readlink(link)).toBe(node)
    const other = join(home, 'other-node')
    await writeFile(other, '')
    expect(await ensureCommandoNode(home, other)).toBe(link)
    expect(await readlink(link)).toBe(node)
    await rm(node)
    expect(await ensureCommandoNode(home, other)).toBe(link)
    expect(await readlink(link)).toBe(other)
  })

  it('leaves alone anything at the link path that is not a symlink', async () => {
    await mkdir(join(home, '.commando', 'bin'), { recursive: true })
    await writeFile(commandoNodePath(home), 'mine')
    expect(await ensureCommandoNode(home, node)).toBeUndefined()
  })

  it('refuses a home whose link path would need quoting', async () => {
    const spaced = join(home, 'With Space')
    await mkdir(spaced)
    expect(await ensureCommandoNode(spaced, node)).toBeUndefined()
  })

  it('names the link only to Codex, and only once it exists', async () => {
    expect(hookNodeCommand('codex', home)).toBe('node')
    await ensureCommandoNode(home, node)
    expect(hookNodeCommand('codex', home)).toBe(commandoNodePath(home))
    expect(hookNodeCommand('codex-chat', home)).toBe(commandoNodePath(home))
    expect(hookNodeCommand('claude', home)).toBe('node')
    expect(hookNodeCommand('claude-chat', home)).toBe('node')
    expect(hookNodeCommand(undefined, home)).toBe('node')
  })

  it('names a dangling link only to a hosted Codex chat, whose host repoints it first', async () => {
    await ensureCommandoNode(home, node)
    await rm(node)
    expect(hookNodeCommand('codex-chat', home)).toBe(commandoNodePath(home))
    expect(hookNodeCommand('codex', home)).toBe('node')
  })
})
