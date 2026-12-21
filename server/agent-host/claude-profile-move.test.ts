import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatAsideRecord } from '../../shared/agent-chat.js'
import { claudeConfigDirOf, findClaudeConversationDir, movingAsideIds, prepareClaudeMove } from './claude-profile-move.js'

const PROJECT = '-Users-me-work'
let root: string
let from: string
let to: string

async function put(path: string, text = 'x'): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, text)
}

async function exists(path: string): Promise<boolean> {
  return readFile(path).then(() => true, () => readdir(path).then(() => true, () => false))
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'profile-move-'))
  from = join(root, '.claudew')
  to = join(root, '.claudep')
  await mkdir(join(to, 'projects'), { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('prepareClaudeMove', () => {
  it('moves a conversation, its subagent folder, its checkpoints and its asides', async () => {
    await put(join(from, 'projects', PROJECT, 'main-1.jsonl'), 'main')
    await put(join(from, 'projects', PROJECT, 'main-1', 'subagents', 'agent-a.jsonl'), 'sub')
    await put(join(from, 'file-history', 'main-1', 'snap'), 'snap')
    await put(join(from, 'projects', PROJECT, 'aside-1.jsonl'), 'aside')
    await put(join(from, 'projects', PROJECT, 'other.jsonl'), 'other')

    const move = await prepareClaudeMove(from, to, ['main-1', 'aside-1', 'aside-gone'])
    await move.run()

    expect(await readFile(join(to, 'projects', PROJECT, 'main-1.jsonl'), 'utf8')).toBe('main')
    expect(await readFile(join(to, 'projects', PROJECT, 'main-1', 'subagents', 'agent-a.jsonl'), 'utf8')).toBe('sub')
    expect(await readFile(join(to, 'file-history', 'main-1', 'snap'), 'utf8')).toBe('snap')
    expect(await readFile(join(to, 'projects', PROJECT, 'aside-1.jsonl'), 'utf8')).toBe('aside')
    expect(await exists(join(from, 'projects', PROJECT, 'main-1.jsonl'))).toBe(false)
    expect(await exists(join(from, 'projects', PROJECT, 'main-1'))).toBe(false)
    // Other conversations stay where they are.
    expect(await readFile(join(from, 'projects', PROJECT, 'other.jsonl'), 'utf8')).toBe('other')
  })

  it('undoes the move', async () => {
    await put(join(from, 'projects', PROJECT, 'main-1.jsonl'), 'main')
    await put(join(from, 'projects', PROJECT, 'main-1', 'tool-results', 'r.txt'))

    const undo = await (await prepareClaudeMove(from, to, ['main-1'])).run()
    await undo()

    expect(await readFile(join(from, 'projects', PROJECT, 'main-1.jsonl'), 'utf8')).toBe('main')
    expect(await exists(join(from, 'projects', PROJECT, 'main-1', 'tool-results', 'r.txt'))).toBe(true)
    expect(await exists(join(to, 'projects', PROJECT, 'main-1.jsonl'))).toBe(false)
  })

  it('refuses when the conversation is missing', async () => {
    await expect(prepareClaudeMove(from, to, ['main-1'])).rejects.toThrow(/Couldn't find this conversation/)
  })

  it('refuses, moving nothing, when the target already holds a file', async () => {
    await put(join(from, 'projects', PROJECT, 'main-1.jsonl'), 'main')
    await put(join(from, 'projects', PROJECT, 'aside-1.jsonl'), 'aside')
    await put(join(to, 'projects', PROJECT, 'aside-1.jsonl'), 'older')

    await expect(prepareClaudeMove(from, to, ['main-1', 'aside-1'])).rejects.toThrow(/already exists/)
    expect(await exists(join(from, 'projects', PROJECT, 'main-1.jsonl'))).toBe(true)
  })

  it('checks again when it runs, and picks up files written since', async () => {
    await put(join(from, 'projects', PROJECT, 'main-1.jsonl'), 'main')
    const move = await prepareClaudeMove(from, to, ['main-1'])
    await put(join(from, 'projects', PROJECT, 'main-1', 'subagents', 'late.jsonl'), 'late')
    await move.run()
    expect(await readFile(join(to, 'projects', PROJECT, 'main-1', 'subagents', 'late.jsonl'), 'utf8')).toBe('late')

    await put(join(from, 'projects', PROJECT, 'main-2.jsonl'), 'two')
    const second = await prepareClaudeMove(from, to, ['main-2'])
    await put(join(to, 'projects', PROJECT, 'main-2.jsonl'), 'raced')
    await expect(second.run()).rejects.toThrow(/already exists/)
    expect(await readFile(join(from, 'projects', PROJECT, 'main-2.jsonl'), 'utf8')).toBe('two')
  })

  it('rejects ids that could leave the folder', async () => {
    await expect(prepareClaudeMove(from, to, ['../escape'])).rejects.toThrow(/Invalid conversation id/)
  })
})

describe('claudeConfigDirOf', () => {
  it("falls back to Claude's default folder", () => {
    expect(claudeConfigDirOf('/home/me/.claudep', '/home/me')).toBe('/home/me/.claudep')
    expect(claudeConfigDirOf(undefined, '/home/me')).toBe('/home/me/.claude')
  })
})

describe('movingAsideIds', () => {
  it('leaves promoted asides, which run as chats of their own, and asides without a conversation', () => {
    const record = (id: string, status: ChatAsideRecord['status'], sessionId?: string) => ({ id, status, ...(sessionId ? { sessionId } : {}) }) as ChatAsideRecord
    expect(movingAsideIds([
      record('a', 'open', 'open-1'),
      record('b', 'closed', 'closed-1'),
      record('c', 'promoted', 'promoted-1'),
      record('d', 'open'),
    ])).toEqual(['open-1', 'closed-1'])
  })
})

describe('findClaudeConversationDir', () => {
  it('finds the folder holding a conversation, checking the given one first', async () => {
    await put(join(to, 'projects', PROJECT, 'moved.jsonl'))
    expect(await findClaudeConversationDir('moved', from, [from, to])).toBe(to)
    expect(await findClaudeConversationDir('missing', from, [from, to])).toBeUndefined()
    expect(await findClaudeConversationDir('../x', from, [to])).toBeUndefined()
  })
})
