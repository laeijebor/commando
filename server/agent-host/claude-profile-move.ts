import { access, mkdir, readdir, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ChatAsideRecord } from '../../shared/agent-chat.js'

const SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/u

/** The folder Claude uses: the chat's profile, else Claude's own default. */
export function claudeConfigDirOf(configDir: string | undefined, home = homedir()): string {
  return configDir ?? join(home, '.claude')
}

/**
 * The aside conversations that move with their chat. A promoted aside runs as
 * a chat of its own, in another pane, so it stays where it is.
 */
export function movingAsideIds(records: readonly ChatAsideRecord[]): string[] {
  return records.flatMap((record) => record.sessionId && record.status !== 'promoted' ? [record.sessionId] : [])
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)

/**
 * A conversation's files inside a Claude config folder, relative to it: the
 * transcript, its folder of subagent transcripts and tool results, and its
 * file checkpoints. Null when the folder doesn't hold the conversation.
 */
async function conversationFiles(configDir: string, sessionId: string): Promise<string[] | null> {
  const projects = await readdir(join(configDir, 'projects'), { withFileTypes: true }).catch(() => [])
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const transcript = join('projects', project.name, `${sessionId}.jsonl`)
    if (!await exists(join(configDir, transcript))) continue
    const extras = [join('projects', project.name, sessionId), join('file-history', sessionId)]
    const present = await Promise.all(extras.map((path) => exists(join(configDir, path))))
    // The transcript moves last, so a failure part-way leaves the conversation where it was.
    return [...extras.filter((_, index) => present[index]), transcript]
  }
  return null
}

/**
 * The Claude config folder that holds a conversation, looking in `first`
 * before the others: a chat that switched profile took its files along.
 */
export async function findClaudeConversationDir(sessionId: string, first: string, others: readonly string[]): Promise<string | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined
  for (const configDir of [first, ...others.filter((dir) => dir !== first)]) {
    if (await conversationFiles(configDir, sessionId)) return configDir
  }
  return undefined
}

export interface ClaudeConversationMove {
  /** Moves the files; resolves to an undo. Refuses, moving nothing, if the target has gained any of them. */
  run(): Promise<() => Promise<void>>
}

/**
 * Plans moving conversations from one Claude config folder to another, so a
 * chat can resume them on the other login. The first id is the chat's own and
 * must be there; the others (its asides) move when they have a transcript.
 * Throws, before anything moves, if the target already holds any of them.
 */
export async function prepareClaudeMove(from: string, to: string, sessionIds: readonly string[]): Promise<ClaudeConversationMove> {
  const [main] = sessionIds
  if (!main) throw new Error('No conversation to move')
  const invalid = sessionIds.find((id) => !SESSION_ID.test(id))
  if (invalid !== undefined) throw new Error(`Invalid conversation id: ${invalid}`)
  /** The files to move now, refusing when any is already in the target. */
  const collect = async (): Promise<string[]> => {
    const paths: string[] = []
    for (const id of new Set(sessionIds)) {
      const files = await conversationFiles(from, id)
      if (!files && id === main) throw new Error(`Couldn't find this conversation in ${from}`)
      paths.push(...files ?? [])
    }
    for (const path of paths) {
      if (await exists(join(to, path))) throw new Error(`${join(to, path)} already exists`)
    }
    return paths
  }
  await collect()
  return {
    async run() {
      // Again: Claude may have written more (a subagent's transcript, say) since the check.
      const paths = await collect()
      const moved: string[] = []
      const undo = async () => {
        for (const path of [...moved].reverse()) await rename(join(to, path), join(from, path))
        moved.length = 0
      }
      try {
        for (const path of paths) {
          await mkdir(dirname(join(to, path)), { recursive: true })
          await rename(join(from, path), join(to, path))
          moved.push(path)
        }
      } catch (error) {
        await undo().catch(() => undefined)
        throw error
      }
      return undo
    },
  }
}
