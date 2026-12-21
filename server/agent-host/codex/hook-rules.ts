import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import {
  BOARD_CLI_FILENAME,
  CHAT_CLI_FILENAME,
  DEVICE_CLI_FILENAME,
  PR_MARKER_CLI_FILENAME,
  SESSION_BRIEF_CLI_FILENAME,
  SIM_CLI_FILENAME,
} from '../../agent-instructions.js'
import { CRON_CLI_FILENAME } from '../../commander-tools.js'
import { commandoNodePath, ensureCommandoNode, realNode } from '../../commando-node.js'

/** Commando's own file in `$CODEX_HOME/rules`; the user's rule files are never read or written. */
export const CODEX_HOOK_RULES_FILENAME = 'commando.rules'
const MARKER = '# Managed by Commando.'

/**
 * The pane CLIs an agent runs itself. Each one only talks to the local Commando daemon, which a
 * workspace-write sandbox blocks. The status bridges are left out: agents' harnesses run those.
 */
export const CODEX_HOOK_CLI_FILENAMES = [
  SESSION_BRIEF_CLI_FILENAME, BOARD_CLI_FILENAME, PR_MARKER_CLI_FILENAME, SIM_CLI_FILENAME,
  DEVICE_CLI_FILENAME, CHAT_CLI_FILENAME, CRON_CLI_FILENAME, 'commando-agents.mjs',
] as const

/**
 * Paths that go into a rule as a plain Starlark string. Anything else (quotes, backslashes, control
 * characters, `..`) gets no rule rather than an escaped one.
 */
const PLAIN_PATH = /^\/[A-Za-z0-9._@+ /-]*$/u
const plainPath = (path: string) => PLAIN_PATH.test(path) && normalize(path) === path && !path.split('/').includes('..')

const within = (parent: string, path: string) => {
  const rel = relative(parent, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Codex's execpolicy rules that run exactly `<nodePath> <hooksDir>/<script>.mjs …` outside the
 * sandbox, with no prompt. A rule matches the command's leading words literally, after Codex splits
 * a plain `zsh -lc` script into words: a bare `node`, `node -e`, another interpreter (any other
 * `.../node` too), another path, `..`, an env prefix, a redirect, a substitution, or a second command
 * in the same script all fall back to the sandbox.
 * `nodePath` is Commando's Node link (see `commandoNodePath`), never a bare `node`: that is whatever
 * PATH finds in the chat's cwd, where a version-manager shim (mise, asdf) reads `.tool-versions`,
 * which the sandbox can write, and could run the chat's own program unsandboxed.
 * Arguments after the script are the script's own, so they stay free.
 */
export function codexHookRules(hooksDir: string, scripts: readonly string[], nodePath: string): string {
  if (!plainPath(hooksDir)) throw new Error(`Hooks folder is not a plain path: ${hooksDir}`)
  if (!plainPath(nodePath)) throw new Error(`Node binary is not a plain path: ${nodePath}`)
  const rules = scripts.map((script) => {
    if (!/^[a-z0-9-]+\.mjs$/u.test(script)) throw new Error(`Not a plain hook script name: ${script}`)
    const path = `${hooksDir}/${script}`
    return `prefix_rule(pattern = [${JSON.stringify(nodePath)}, ${JSON.stringify(path)}], decision = "allow", justification = "Commando pane CLI; talks only to the local Commando daemon")`
  })
  return [
    `${MARKER} Lets Commando's pane CLIs reach the local Commando daemon from a sandboxed Codex chat.`,
    '# Commando rewrites this file whenever a Codex chat starts, so edits here are lost.',
    ...rules,
    // With host-executable resolution on, Codex would match any absolute program named `node`
    // against a bare `node` rule. There is none, and no paths keeps it that way.
    'host_executable(name = "node", paths = [])',
    '',
  ].join('\n')
}

export interface CodexHookRulesOptions {
  /** The Codex home the chat's app-server runs on. */
  codexHome: string
  /** The HOME whose `.commando/hooks` the chat's instructions name. */
  home: string
  /** The chat host's own Node binary: Commando's Node link is pointed at it when missing or dangling. */
  nodePath: string
  /** Directories the chat's sandbox can write: see `codexSandboxWritableDirs`. */
  writableDirs: readonly string[]
}

/**
 * Every directory a workspace-write sandbox can write: `/tmp`, `$TMPDIR` and the chat's cwd, its
 * workspace root. A hooks folder under any of them could have an allowed script swapped, say by a
 * chat started in `$HOME`. Plan mode is read-only, but a chat can switch modes between turns, so the
 * cwd always counts.
 */
export function codexSandboxWritableDirs(cwd: string, tmpdir: string): string[] {
  return ['/tmp', tmpdir, cwd]
}

export type CodexHookRulesResult =
  | { action: 'written' | 'unchanged' | 'removed'; path: string }
  | { action: 'skipped'; path: string; reason: string }

/**
 * Keep `$CODEX_HOME/rules/commando.rules` in step with the pane CLIs on disk, before Codex starts
 * and loads its rules. With no CLI, or a hooks folder a sandbox could write (so an allowed script
 * could be swapped), the file is removed instead. A file without Commando's marker is the user's
 * and is left alone.
 */
export async function syncCodexHookRules({ codexHome, home, nodePath, writableDirs }: CodexHookRulesOptions): Promise<CodexHookRulesResult> {
  const rulesDir = join(codexHome, 'rules')
  const path = join(rulesDir, CODEX_HOOK_RULES_FILENAME)
  const current = await readManaged(path)
  if (current === 'foreign') return { action: 'skipped', path, reason: `${path} is not Commando's; leaving it alone` }
  // No Codex home yet means no login either; Codex creates it.
  if (!(await isDirectory(codexHome))) return { action: 'skipped', path, reason: `${codexHome} does not exist` }

  const hooksDir = resolve(home, '.commando', 'hooks')
  const realHooksDir = await realpath(hooksDir).catch(() => undefined)
  const remove = async (reason?: string): Promise<CodexHookRulesResult> => {
    if (current === undefined) return reason ? { action: 'skipped', path, reason } : { action: 'unchanged', path }
    await rm(path, { force: true })
    return { action: 'removed', path }
  }
  if (!realHooksDir) return remove()
  const hostNode = await realNode(nodePath)
  if (!hostNode) return remove(`${nodePath} is not a file`)
  const writable = await Promise.all(writableDirs.map(async (dir) => ({ dir, real: await realpath(dir).catch(() => resolve(dir)) })))
  // A hooks folder, link or binary the sandbox could replace would run whatever the chat put there.
  const replaceable = (path: string, realPath = path) => writable.find(({ dir, real }) => within(real, realPath) || within(resolve(dir), path))?.dir
  const refuse = (path: string, dir: string) => remove(`${path} is inside the sandbox-writable ${dir}`)
  let dir = replaceable(hooksDir, realHooksDir)
  if (dir) return refuse(hooksDir, dir)
  // Checked before the link is pointed at it: the link is shared, and other chats keep a working one.
  if ((dir = replaceable(hostNode))) return refuse(hostNode, dir)
  const link = await ensureCommandoNode(home, hostNode).catch(() => undefined)
  const linkTarget = link && await realNode(link)
  if (!link || !linkTarget) return remove(`${commandoNodePath(home)} can't name a Node binary`)
  const linkDir = dirname(link)
  for (const [path, realPath] of [[link, link], [linkTarget, linkTarget], [linkDir, await realpath(linkDir).catch(() => linkDir)]]) {
    if ((dir = replaceable(path, realPath))) return refuse(path, dir)
  }
  if (!plainPath(hooksDir)) return remove(`${hooksDir} is not a plain path`)

  const scripts: string[] = []
  for (const script of CODEX_HOOK_CLI_FILENAMES) {
    const metadata = await lstat(join(hooksDir, script)).catch(() => undefined)
    if (metadata?.isFile()) scripts.push(script)
  }
  if (scripts.length === 0) return remove()
  const content = codexHookRules(hooksDir, scripts, link)
  if (current === content) return { action: 'unchanged', path }
  await mkdir(rulesDir, { recursive: true, mode: 0o700 })
  await writeAtomically(path, content)
  return { action: 'written', path }
}

/** The managed file's content, undefined when absent, or 'foreign' when it isn't Commando's. */
async function readManaged(path: string): Promise<string | 'foreign' | undefined> {
  const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!metadata) return undefined
  if (!metadata.isFile()) return 'foreign'
  const content = await readFile(path, 'utf8')
  return content.startsWith(MARKER) ? content : 'foreign'
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() ?? false
}

async function writeAtomically(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.close()
    await rename(temporary, path)
  } catch (error) {
    await handle.close().catch(() => undefined)
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}
