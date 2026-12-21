import { existsSync, lstatSync } from 'node:fs'
import { mkdir, readlink, realpath, rename, rm, stat, symlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * Commando's own name for a Node binary: a symlink at `~/.commando/bin/node`, beside the hooks
 * folder. Codex's rules let `<this path> <hooks>/<cli>.mjs` leave the sandbox, matching the first
 * word exactly. A bare `node` would be whatever PATH finds in the chat's cwd, where a version
 * manager's shim reads `.tool-versions` that the sandbox can write. The link keeps one stable path
 * across Node upgrades: whoever finds it missing or dangling points it at their own binary.
 */
export function commandoNodePath(home = homedir()): string {
  return resolve(home, '.commando', 'bin', 'node')
}

/** Paths a prompt can name unquoted, so Codex reads the command's first word as a plain word. */
const BARE_PATH = /^\/[A-Za-z0-9._@+/-]+$/u

/**
 * Makes `commandoNodePath(home)` lead to a Node binary, pointing it at `target` (a real path) when
 * it is missing or dangling. A link that already leads to a file is left alone, so chat hosts on
 * different Node versions don't keep swapping it. Returns the link, or undefined when it can't be
 * used: a path that would need quoting, or something there that isn't Commando's link.
 */
export async function ensureCommandoNode(home: string, target: string): Promise<string | undefined> {
  const link = commandoNodePath(home)
  if (!BARE_PATH.test(link)) return undefined
  const current = await readlink(link).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : undefined)
  // Something other than a symlink (or unreadable) is not Commando's to replace.
  if (current === undefined) return undefined
  if (current !== null && (await stat(link).catch(() => undefined))?.isFile()) return link
  await mkdir(dirname(link), { recursive: true, mode: 0o700 })
  const temporary = `${link}.${process.pid}.${randomUUID()}.tmp`
  await symlink(target, temporary)
  try {
    await rename(temporary, link)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  return link
}

/** The real binary behind a Node path, or undefined when it leads nowhere. */
export async function realNode(path: string): Promise<string | undefined> {
  const real = await realpath(path).catch(() => undefined)
  return real && (await stat(real).catch(() => undefined))?.isFile() ? real : undefined
}

/**
 * The command a prompt to `provider`'s agent runs Commando's pane CLIs with. Codex gets Commando's
 * Node path, the one its rules let out of the sandbox, once that exists; everyone else, and Codex
 * before then, gets plain `node`, which other agents' allow-lists already name. A hosted Codex
 * chat also gets a dangling link (say, after a Node upgrade): its host repoints the link before
 * the first turn and names it in the rule.
 */
export function hookNodeCommand(provider: string | undefined, home = homedir()): string {
  const link = commandoNodePath(home)
  if (provider !== 'codex' && provider !== 'codex-chat' || !BARE_PATH.test(link)) return 'node'
  if (existsSync(link)) return link
  return provider === 'codex-chat' && isSymlink(link) ? link : 'node'
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}
