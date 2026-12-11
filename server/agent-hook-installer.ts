import { boardPromptLinks } from './board-prompt-links.js'
import { CURSOR_HOOK_EVENTS, generatedCursorBridge, isCursorInvocation } from './cursor-hooks.js'
export { CURSOR_HOOK_EVENTS } from './cursor-hooks.js'
import { randomUUID } from 'node:crypto'
import { access, chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { AGENT_HOOK_TOKEN_PATH_ENV, AgentHookTokenStore } from './agent-hook-token.js'
import { generatedDeviceCli } from './device-lock-cli.js'
import { pullRequestImpactsFor } from './pr-impact-hook.js'
import { CRON_CLI_FILENAME } from './commander-tools.js'

export const CLAUDE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'PermissionDenied',
  'ElicitationResult',
  'Notification',
  'Stop',
  'StopFailure',
  'TaskCreated',
  'TaskCompleted',
  'SubagentStart',
  'SubagentStop',
  'SessionEnd',
] as const

/** Muse rejects Claude's task, denial and elicitation events. */
export const MUSE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'StopFailure',
  'SessionEnd',
] as const

export const OPENCODE_HOOK_EVENTS = [
  'session.status',
  'session.idle',
  'session.error',
  'session.deleted',
  'permission.asked',
  'permission.replied',
  'question.asked',
  'question.replied',
  'question.rejected',
  'todo.updated',
  'file.edited',
  'session.diff',
] as const

const CLAUDE_HOOK_MARKER = '--commando-agent-status-hook'
const CURSOR_BRIDGE_FILENAME = 'commando-cursor-agent-status.mjs'
const CURSOR_HOOK_MARKER = '--commando-cursor-status-hook'
const CLAUDE_BRIDGE_FILENAME = 'commando-claude-agent-status.mjs'
const MUSE_BRIDGE_FILENAME = 'commando-muse-agent-status.mjs'
const OPENCODE_PLUGIN_FILENAME = 'commando-agent-status.js'
const CODEX_BRIDGE_FILENAME = 'commando-codex-notify.mjs'
const SESSION_BRIEF_CLI_FILENAME = 'commando-session-update.mjs'
const BOARD_CLI_FILENAME = 'commando-board.mjs'
const SIM_CLI_FILENAME = 'commando-sim.mjs'
const DEVICE_CLI_FILENAME = 'commando-device.mjs'
const CHAT_CLI_FILENAME = 'commando-chat.mjs'
const AGENTS_CLI_FILENAME = 'commando-agents.mjs'
const PR_MARKER_CLI_FILENAME = 'commando-pr-marker.mjs'

type JsonObject = Record<string, unknown>

export type AgentHookInstallerOptions = {
  cursorBridgePath?: string
  cursorHooksPath?: string
  claudeBridgePath?: string
  claudeSettingsPath?: string
  codexBridgePath?: string
  codexConfigPath?: string
  home?: string
  museBridgePath?: string
  museSettingsPath?: string
  openCodePluginPath?: string
  prMarkerCliPath?: string
  simCliPath?: string
  deviceCliPath?: string
  agentsCliPath?: string
  chatCliPath?: string
  cronCliPath?: string
  sessionBriefCliPath?: string
  boardCliPath?: string
  tokenPath?: string
}

export type AgentHookRepairResult = {
  warnings?: string[]
  repaired: boolean
  /** Every stale bridge path found, across Claude hooks and the Codex notify. */
  staleBridgePaths: string[]
}

export type AgentHookInstallResult = {
  cursorBridgePath: string
  cursorHooksPath: string
  claudeBridgePath: string
  claudeSettingsPath: string
  codexBridgePath: string
  codexConfigPath: string
  codexNotifyWarning?: string
  museBridgePath: string
  museSettingsPath: string
  /** False when Muse has no config folder yet, so its hooks were not installed. */
  museHooksInstalled?: boolean
  /** Why Muse's hooks were skipped although Muse is installed. */
  museHooksWarning?: string
  openCodePluginPath: string
  prMarkerCliPath: string
  simCliPath: string
  deviceCliPath: string
  agentsCliPath: string
  chatCliPath: string
  cronCliPath: string
  sessionBriefCliPath: string
  boardCliPath: string
  tokenPath: string
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function existingFileMode(path: string, fallback: number): Promise<number> {
  try {
    const metadata = await lstat(path)
    if (metadata.isSymbolicLink()) {
      throw new Error(`${path} must not be a symbolic link`)
    }
    if (!metadata.isFile()) throw new Error(`${path} must be a regular file`)
    return metadata.mode & 0o777
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}

async function writeAtomically(path: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  try {
    const metadata = await lstat(path)
    if (!metadata.isSymbolicLink() && metadata.isFile()) {
      if ((await readFile(path, 'utf8')) === content) {
        await chmod(path, mode)
        return
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(temporaryPath, 'wx', mode)
    await handle.writeFile(content, 'utf8')
    await handle.chmod(mode)
    await handle.sync()
    await handle.close()
    handle = null
    await rename(temporaryPath, path)
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

function agentIntegrationInstructions(prMarkerCliPath: string, sessionBriefCliPath: string, simCliPath: string, chatCliPath: string, deviceCliPath: string, boardCliPath: string): string {
  return [
    'Commando pane integration (this agent runs inside a tmux pane):',
    `When the user asks you to create a pull request, first run node ${JSON.stringify(prMarkerCliPath)} in this pane. Append its exact HTML comment to the PR body before creating the PR, including when using gh pr create or a GitHub MCP tool.`,
    'Preserve existing Commando markers when editing PR bodies. Never invent a target UUID or claim a PR created in another pane. If marker lookup fails, report that linkage is unavailable instead of silently omitting it.',
    `Add otherwise unseen artifacts, clip decisions, and group related Board items with node ${JSON.stringify(boardCliPath)} (--help); use groups, never pixel positions, and add the relevant Figma file and Linear/Jira ticket with --beside the PR they belong to.`,
    `Keep your task list current. Publish meaningful handoffs and screenshot folders with node ${JSON.stringify(sessionBriefCliPath)} (use --headline, --update, or --screenshots /absolute/path). Pin feature flags when adding or editing flagged behavior with --feature-flag NAME; useful routes with --url URL; issue/ticket links with --issue URL; deployment previews with --deployment URL; build or release identifiers with --build ID or --release ID. Pin the command that resumes this conversation with --session \"COMMAND\" using the resume command given below (it replaces the previous one). Link URL/issue/deployment entries using --url-label LABEL, or link a build/release ID using --link URL. Remove stale entries with --remove-<kind> VALUE.`,
    'After the first substantive exchange, set a 3–6 word title naming the conversation topic with --title, and change it only if the topic genuinely changes.',
    'When everything the user asked for in this conversation is finished (work committed, and PRs opened or merged where requested) so the conversation may be ready to close, make the last line of your final message start with 🟢 followed by a short summary. Commando shows the session as finished. Do not use 🟢 while anything is left to do or verify.',
    `When you end a turn needing the user's decision or input, also raise each question with node ${JSON.stringify(sessionBriefCliPath)} --ask "question?" --key short-id --context "what it refers to, readable on its own" [--option "choice"]... [--multiple (the user may pick several options)] [--recommend N (0-based option index)] [--why "reasoning"] [--link URL], not only in prose. Add --brief-file <json> with a one-page brief when the question depends on a long thread. Commando pins it as "Waiting on you" until the user answers (you then get "Re: <question> → <answer>", with several picks joined by ", ", and the ask closes). Raise the same --key again to update it, and run --resolve-ask KEY once you no longer need the answer. The user may dismiss an ask without answering; you are told on your next turn or in this command's output, and --asks lists open and dismissed asks. Don't ask a dismissed question again unless it becomes necessary: raising its --key with the same question keeps it dismissed.`,
    `Lease iOS simulators through node ${JSON.stringify(simCliPath)} lease --task "your task" --metro <port> --backend <port> so they are slim and labelled with the session and task, with declared ports. If the user asks to use an already-running simulator, use node ${JSON.stringify(simCliPath)} adopt <udid> instead; it does not reboot or slim the device, and release leaves it running. Otherwise always lease. Run node ${JSON.stringify(simCliPath)} update when purpose, ports, or branch change. Release them with node ${JSON.stringify(simCliPath)} release when done. Commando shows a leased simulator in this pane's tabs, so keep it headless: never open Simulator.app, and pass headless: true if you call Argent boot-device. expo run:ios always opens Simulator.app; install builds with xcrun simctl install instead.`,
    `Before using a physical phone, the Android emulator, or running a heavy Mac build or export that a device lock covers, take its lock with node ${JSON.stringify(deviceCliPath)} lock <device|any-android|any-ios> --task "what you are doing" [--as YOUR-NAME] [--estimate 15m] (list shows the locks). If you are queued, do other work or end your turn: Commando messages this pane when it is your turn, and you then run claim within 5 minutes. Never touch a device you do not hold. Follow its release steps, then run release when done. In scripts use lock --wait --pid $$ and release on exit.`,
    `When the user asks you to open or start another chat or agent (for example to fix something you found), run node ${JSON.stringify(chatCliPath)} open --title "<short title>" --prompt-file <brief.md> [--location pane] — default location is a new session on its own worktree; use --location pane only when the user asks for it beside you. Write a self-contained brief (goal, context, files, repo rules). Never open chats the user did not ask for. Use list to check chats you opened.`,
    'These instructions do not authorize creating or editing a PR unless requested by the user.',
  ].join('\n')
}

/** Told to agents in a Commando chat, which renders these Markdown conventions; a terminal pane would not. Keep it short: skills/commando-ui carries the detail. */
export const CHAT_IMAGE_INSTRUCTIONS = [
  'This is a Commando chat, which renders Markdown richly.',
  'Show an image the user should see (a screenshot, a render, a chart; PNG, JPEG, GIF, WebP or SVG) as a Markdown image with its file path, for example ![Slide preview](/absolute/path/slide.png).',
  'A backticked path that exists, or a [label](path) link, becomes a clickable file or folder card (add :line to open code at a line), and a list whose items all start with a path becomes a card list; URLs, including GitHub PR and Linear issue links, are clickable too, whether written bare, as [Preview](http://127.0.0.1:4330/page), or in backticks.',
  'A ```mermaid or ```pr-diagram fence renders a diagram.',
  'A ```commando-ui block gives a choice, approve, checklist, table or stats; use at most one interactive block per reply and never repeat its question in prose or as an --ask (an unanswered choice or approve already shows in Waiting on you).',
  'Load the commando-ui skill for details.',
].join(' ')

/** Muse runs Claude Code-style hooks, so it shares the Claude bridge with a few differences. */
type ClaudeBridgeProvider = 'claude' | 'muse'

function generatedClaudeBridge(tokenPath: string, instructions: string, provider: ClaudeBridgeProvider = 'claude'): string {
  return `import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

${boardPromptLinks.toString()}
const PROVIDER = ${JSON.stringify(provider)}

// Muse runs hooks with a minimal environment, so TMUX_PANE and COMMANDO_PORT are
// read from the nearest ancestor that has them: the Muse process itself.
async function inheritedPaneEnv() {
  const { execFile } = await import('node:child_process')
  const run = (args) => new Promise((resolve) => {
    execFile('ps', args, { timeout: 1000 }, (error, stdout) => resolve(error ? '' : String(stdout)))
  })
  const environment = async (pid) => {
    try {
      return (await readFile('/proc/' + pid + '/environ', 'utf8')).split('\\0')
    } catch {
      // macOS: ps -E appends the environment to the command line.
      return (await run(['-E', '-ww', '-o', 'command=', '-p', String(pid)])).trim().split(/\\s+/)
    }
  }
  let pid = process.ppid
  for (let depth = 0; depth < 4 && pid > 1; depth += 1) {
    const words = await environment(pid)
    if (words.some((word) => /^COMMANDO_ASIDE=.+/.test(word))) return { aside: true }
    const pane = words.find((word) => /^TMUX_PANE=%\\d+$/.test(word))
    if (pane) {
      const port = words.find((word) => /^COMMANDO_PORT=\\d{1,5}$/.test(word))
      // A Muse chat's resume command; base64 because ps splits values on spaces.
      const chat = words.find((word) => /^COMMANDO_CHAT_RESUME_B64=[A-Za-z0-9+/]+={0,2}$/.test(word))
      return {
        pane: pane.slice('TMUX_PANE='.length),
        port: port?.slice('COMMANDO_PORT='.length),
        chatResume: chat ? Buffer.from(chat.slice('COMMANDO_CHAT_RESUME_B64='.length), 'base64').toString('utf8') : undefined,
      }
    }
    pid = Number((await run(['-o', 'ppid=', '-p', String(pid)])).trim())
  }
  return {}
}

const __name = (target, name) => Object.defineProperty(target, 'name', { value: name, configurable: true })
${isCursorInvocation.toString()}
${pullRequestImpactsFor.toString()}

function asObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
}

function boundedSource(value, maximum) {
  const limit = Math.max(1024, maximum * 4)
  if (value.length <= limit) return value
  const half = Math.floor(limit / 2)
  return value.slice(0, half) + '\\n' + value.slice(-half)
}

function boundedText(value, maximum) {
  if (typeof value !== 'string') return undefined
  const text = boundedSource(value, maximum)
    .replace(/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\\s\\S]*?(?:-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----|$)/gi, '[REDACTED PRIVATE KEY]')
    .replace(/(\\b[a-z][a-z0-9+.-]*:\\/\\/[^:\\s/@]+:)[^@\\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\\b(?:Bearer|Basic)\\s+[^\\s,;]+/gi, (match) => match.split(/\\s/, 1)[0] + ' [REDACTED]')
    .replace(/\\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})\\b/g, '[REDACTED]')
    .replace(/\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b/g, '[REDACTED JWT]')
    .replace(/((?:"|')?(?:[A-Za-z0-9]+[_ -])*(?:api[_ -]?(?:key|token|secret)|access[_ -]?(?:key|token)|auth[_ -]?token|secret[_ -]?access[_ -]?key|private[_ -]?key|client[_ -]?secret|token|secret|password|credential)(?:"|')?\\s*[:=]\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\r\\n,;]+)/gi, '$1[REDACTED]')
    .replace(/[\\r\\n]+/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim()
  return text ? text.slice(0, maximum) : undefined
}

function boundedMessage(value, maximum) {
  if (typeof value !== 'string') return undefined
  const lines = boundedSource(value, maximum)
    .split(/\\r?\\n/)
    .map((line) => boundedText(line, 240))
    .filter(Boolean)
  if (!lines.length) return undefined
  const text = lines.join('\\n')
  if (text.length <= maximum) return text
  const last = lines.at(-1)
  const headLength = Math.max(0, maximum - last.length - 1)
  return (text.slice(0, headLength) + '\\n' + last).slice(0, maximum)
}

function isTaskNotification(value) {
  return typeof value === 'string' && /^\s*<task-notification(?:\s[^>]*)?>/i.test(value)
}

function basename(path) {
  return path.split(/[\\\\/]/).filter(Boolean).pop() || path
}

function filePathFrom(args) {
  return boundedText(args.file_path ?? args.filePath ?? args.path, 240)
}

function commandCheck(command, state) {
  if (typeof command !== 'string') return undefined
  const source = command.slice(0, 4000)
  const checks = [
    { pattern: /\\b(?:typecheck|type-check|tsc)\\b/i, label: 'typecheck' },
    { pattern: /\\b(?:test|tests|vitest|jest|pytest|rspec)\\b|\\bgo\\s+test\\b|\\bcargo\\s+test\\b|\\bdotnet\\s+test\\b/i, label: 'tests' },
    { pattern: /\\b(?:build|vite\\s+build|next\\s+build|cargo\\s+build)\\b/i, label: 'build' },
    { pattern: /\\b(?:lint|eslint|stylelint|ruff|clippy)\\b/i, label: 'lint' },
  ]
  const match = checks.find(({ pattern }) => pattern.test(source))
  if (!match) return undefined
  const status = state === 'running' ? 'running' : state === 'failed' ? 'failed' : 'passed'
  return { label: match.label, status }
}

function toolMetadata(toolValue, inputValue, state) {
  const tool = boundedText(toolValue, 80) || 'Tool'
  const lower = tool.toLowerCase()
  const args = asObject(inputValue)
  const filePath = filePathFrom(args)
  let label = tool
  let kind = 'other'
  let check

  if (lower === 'read' || lower.includes('read_file')) {
    label = filePath ? 'Reading ' + basename(filePath) : 'Reading'
    kind = 'inspect'
  } else if (lower === 'grep' || lower === 'glob' || lower.includes('search')) {
    label = 'Searching'
    kind = 'inspect'
  } else if (lower === 'inspect' || lower === 'list' || lower === 'ls' || lower.includes('webfetch')) {
    label = 'Inspecting'
    kind = 'inspect'
  } else if (lower === 'edit' || lower === 'write' || lower.includes('edit_file') || lower.includes('write_file')) {
    label = filePath ? 'Editing ' + basename(filePath) : 'Editing'
    kind = 'edit'
  } else if (lower === 'bash' || lower === 'shell' || lower === 'command') {
    kind = 'command'
    check = commandCheck(args.command, state)
    if (check) {
      label = 'Running ' + check.label
      kind = 'check'
    }
  } else if (lower === 'agent' || lower === 'task' || lower.includes('delegate') || lower.includes('subagent')) {
    const description = boundedText(args.description, 180)
    label = description ? 'Delegating ' + description : 'Delegating'
    kind = 'delegate'
  }

  return {
    activity: { label: boundedText(label, 240) || tool, kind, state },
    check,
    filePath: kind === 'edit' ? filePath : undefined,
  }
}

function questionFrom(args) {
  if (!Array.isArray(args.questions)) return undefined
  const first = asObject(args.questions[0])
  return boundedText(first.question, 200)
}

function attentionFor(input) {
  const event = input.hook_event_name
  const args = asObject(input.tool_input)
  if (event === 'Notification') return boundedText(input.message, 200)
  if (event === 'PermissionRequest') {
    return boundedText(input.message, 200)
      ?? questionFrom(args)
      ?? boundedText(args.description, 200)
  }
  if (event === 'PermissionDenied') return boundedText(input.reason, 200)
  if (event === 'ElicitationResult') return boundedText(input.message ?? input.action, 200)
  if (event === 'PreToolUse' && input.tool_name === 'AskUserQuestion') return questionFrom(args)
  return undefined
}

function sanitizedQuestions(value) {
  if (!Array.isArray(value)) return undefined
  const questions = value.slice(0, 8).map((candidate) => {
    const question = asObject(candidate)
    const text = boundedText(question.question, 300)
    if (!text) return undefined
    const options = Array.isArray(question.options)
      ? question.options.slice(0, 12).map((candidateOption) => {
          const option = asObject(candidateOption)
          const label = boundedText(option.label, 80)
          if (!label) return undefined
          return {
            label,
            description: boundedText(option.description, 200),
          }
        }).filter(Boolean)
      : []
    return {
      header: boundedText(question.header, 30) || 'Question',
      question: text,
      options,
      multiple: question.multiSelect === true || question.multiple === true,
      custom: question.custom !== false,
    }
  }).filter(Boolean)
  return questions.length ? questions : undefined
}

function interactionFor(input) {
  if (input.hook_event_name !== 'PermissionRequest') return undefined
  const args = asObject(input.tool_input)
  const questions = input.tool_name === 'AskUserQuestion'
    ? sanitizedQuestions(args.questions)
    : undefined
  const kind = questions ? 'question' : 'permission'
  return {
    id: randomUUID(),
    kind,
    prompt: attentionFor(input) || (kind === 'question' ? questions[0].question : 'Approve this agent action?'),
    toolName: boundedText(input.tool_name, 80),
    questions,
  }
}

function hookOutput(input, request, answer) {
  if (!request || !answer || typeof answer !== 'object') return undefined
  if (request.kind === 'permission') {
    if (answer.action === 'deny') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'deny', message: 'Denied from Commando Island' },
        },
      }
    }
    if (answer.action !== 'allow_once' && answer.action !== 'allow_always') return undefined
    const decision = { behavior: 'allow' }
    if (answer.action === 'allow_always' && Array.isArray(input.permission_suggestions)) {
      decision.updatedPermissions = input.permission_suggestions
    }
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }
  }
  if (answer.action === 'reject') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Question dismissed from Commando Island' },
      },
    }
  }
  if (answer.action !== 'answer' || !Array.isArray(answer.answers)) return undefined
  const args = asObject(input.tool_input)
  const originalQuestions = Array.isArray(args.questions) ? args.questions : []
  if (answer.answers.length !== originalQuestions.length) return undefined
  const answers = {}
  for (const [index, candidate] of originalQuestions.entries()) {
    const question = asObject(candidate)
    if (typeof question.question !== 'string' || !Array.isArray(answer.answers[index])) return undefined
    answers[question.question] = answer.answers[index].join(', ')
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: {
        behavior: 'allow',
        updatedInput: { ...args, answers },
      },
    },
  }
}

function taskFor(input) {
  if (input.hook_event_name !== 'TaskCreated' && input.hook_event_name !== 'TaskCompleted') {
    return undefined
  }
  const id = boundedText(input.task_id, 120)
  const subject = boundedText(input.task_subject, 240)
  if (!id || !subject) return undefined
  return {
    id,
    subject,
    state: input.hook_event_name === 'TaskCreated' ? 'created' : 'completed',
  }
}

function taskStatus(value) {
  if (value === 'deleted') return 'cancelled'
  return value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'cancelled'
    ? value
    : undefined
}

function sanitizedTask(value) {
  const task = asObject(value)
  const content = boundedText(task.subject ?? task.content, 240)
  const status = taskStatus(task.status)
  if (!content || !status) return undefined
  return {
    id: boundedText(task.id ?? task.taskId, 120),
    content,
    status,
    priority: task.priority === 'high' || task.priority === 'low' ? task.priority : 'medium',
    createdAt: Number.isSafeInteger(task.createdAt) && task.createdAt >= 0 ? task.createdAt : undefined,
    updatedAt: Number.isSafeInteger(task.updatedAt) && task.updatedAt >= 0 ? task.updatedAt : undefined,
  }
}

function sanitizeTaskList(value) {
  if (!Array.isArray(value)) return undefined
  const tasks = value.map(sanitizedTask).filter(Boolean)
  return tasks.length || value.length === 0 ? tasks : undefined
}

function planUpdateFor(input) {
  if (input.hook_event_name !== 'PostToolUse') return {}
  const tool = boundedText(input.tool_name, 80)?.toLowerCase()
  const args = asObject(input.tool_input)
  const response = asObject(input.tool_response ?? input.tool_result)
  const data = asObject(response.data)
  if (tool === 'todowrite') {
    const tasks = sanitizeTaskList(args.todos)
    return tasks ? { taskSnapshot: tasks } : {}
  }
  if (tool === 'tasklist') {
    const source = Array.isArray(response.tasks) ? response.tasks : Array.isArray(data.tasks) ? data.tasks : undefined
    const tasks = sanitizeTaskList(source)
    return tasks ? { taskSnapshot: tasks } : {}
  }
  if (tool === 'taskcreate') {
    const task = asObject(response.task ?? data.task)
    const id = boundedText(task.id ?? response.taskId ?? data.taskId, 120)
    const content = boundedText(task.subject ?? args.subject, 240)
    return id && content ? { taskPatch: { id, content, status: 'pending' } } : {}
  }
  if (tool === 'taskupdate') {
    const id = boundedText(args.taskId ?? response.taskId ?? data.taskId, 120)
    const status = taskStatus(args.status)
    const content = boundedText(args.subject, 240)
    return id && (status || content) ? { taskPatch: { id, content, status } } : {}
  }
  return {}
}

// A PR the agent just created, read from the tool's own output, so Commando
// lists it before GitHub's search indexes its marker. The daemon checks the
// marker before showing it, so an unrelated URL in the output costs one lookup.
function createdPullRequestsFor(input) {
  if (input.hook_event_name !== 'PostToolUse') return undefined
  const tool = typeof input.tool_name === 'string' ? input.tool_name : ''
  const command = asObject(input.tool_input).command
  const creates = tool === 'Bash'
    ? typeof command === 'string' && /\\bgh\\s+(?:pr\\s+create|stack)\\b/.test(command)
    : /create_pull_request$/i.test(tool)
  if (!creates) return undefined
  const response = input.tool_response ?? input.tool_result
  const output = (typeof response === 'string' ? response : JSON.stringify(response ?? '')).slice(0, 200000)
  const created = []
  for (const match of output.matchAll(/https:\\/\\/github\\.com\\/([A-Za-z0-9][A-Za-z0-9-]{0,38}\\/[A-Za-z0-9._-]{1,100})\\/pull\\/(\\d{1,9})\\b/g)) {
    const pr = { repo: match[1], number: Number(match[2]) }
    if (!created.some((known) => known.repo === pr.repo && known.number === pr.number)) created.push(pr)
    if (created.length === 10) break
  }
  return created.length ? created : undefined
}

// The profile launcher matches the config dir in use: ~/.claudew -> claudew, ~/.claudep -> claudep.
// A Commando chat pane passes its own resume command, so following it reopens the chat.
// Only a Commando chat draws Markdown images; in a terminal they would stay text.
const CHAT_IMAGES = ${JSON.stringify(CHAT_IMAGE_INSTRUCTIONS)}
function chatContext(inheritedChat) {
  return process.env.COMMANDO_CHAT_RESUME || inheritedChat ? '\\n' + CHAT_IMAGES : ''
}

function resumeContext(sessionId, inheritedChat) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(sessionId)) return ''
  const chat = process.env.COMMANDO_CHAT_RESUME ?? inheritedChat
  if (typeof chat === 'string' && chat.length > 0 && chat.length < 2000 && !/[\\x00-\\x1f]/.test(chat)) {
    return '\\nResume command for this conversation: ' + chat + ' --resume ' + sessionId + ' (pin it once with the --session flag)'
  }
  // Like OpenCode's 'opencode --yolo -s', the pinned command reopens Muse without prompts or sandbox.
  if (PROVIDER === 'muse') return '\\nResume command for this conversation: muse --yolo resume ' + sessionId + ' (pin it once with the --session flag)'
  const profile = /^\\.(claude[wp])$/.exec((process.env.CLAUDE_CONFIG_DIR ?? '').split('/').filter(Boolean).pop() ?? '')?.[1] ?? 'claude'
  return '\\nResume command for this conversation: ' + profile + ' --resume ' + sessionId + ' (pin it once with the --session flag)'
}

// Asks the user dismissed without answering since the agent last heard; the daemon tells each once.
async function dismissedAskNotices(port, token, pane) {
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/api/session-brief/asks', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Commando-Pane': pane },
      body: '{}',
      signal: AbortSignal.timeout(1000),
    })
    if (!response.ok) return ''
    const notices = asObject(await response.json()).notices
    return Array.isArray(notices) ? notices.filter((notice) => typeof notice === 'string').map((notice) => '\\n' + notice).join('') : ''
  } catch {
    return ''
  }
}

async function main() {
  if (process.env.COMMANDO_ASIDE) return
  try {
    let raw = ''
    for await (const chunk of process.stdin) {
      raw += chunk
      if (raw.length > 2_000_000) return
    }
    const input = JSON.parse(raw)
    // Muse also runs hooks for its own background threads (reminders, subagents),
    // each under its own session id. Only the main conversation is reported.
    if (PROVIDER === 'muse' && process.env.MUSE_THREAD_ID && process.env.MUSE_THREAD_ID !== process.env.MUSE_SESSION_ID) return
    // Cursor imports Claude hooks by default. Native hooks own context, resume,
    // status, and interactions; this guard uses invocation payload evidence.
    if (isCursorInvocation(input)) {
      const event = input.hook_event_name
      const output = event === 'preToolUse' || event === 'subagentStart' || event === 'PreToolUse' || event === 'SubagentStart' ? { permission: 'allow' }
        : event === 'beforeSubmitPrompt' || event === 'UserPromptSubmit' ? { continue: true } : {}
      process.stdout.write(JSON.stringify(output) + '\\n')
      return
    }
    const inherited = PROVIDER === 'muse' && !process.env.TMUX_PANE ? await inheritedPaneEnv() : {}
    if (inherited.aside) return
    const pane = process.env.TMUX_PANE ?? inherited.pane
    if (!pane || !/^%\\d+$/.test(pane)) return
    const token = (await readFile(${JSON.stringify(tokenPath)}, 'utf8')).trim()
    if (token.length < 32) return
    const port = process.env.COMMANDO_PORT || inherited.port || '4310'
    if (!/^\\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return
    const event = input.hook_event_name
    if (event === 'UserPromptSubmit' && isTaskNotification(input.prompt)) return
    if (event === 'SessionStart' || event === 'UserPromptSubmit') {
      const dismissed = event === 'UserPromptSubmit' ? await dismissedAskNotices(port, token, pane) : ''
      process.stdout.write(JSON.stringify({ hookSpecificOutput: {
        hookEventName: event,
        additionalContext: ${JSON.stringify(instructions)} + chatContext(inherited.chatResume) + (event === 'SessionStart' ? resumeContext(input.session_id, inherited.chatResume) : '') + dismissed,
      } }) + '\\n')
    }
    const toolState = event === 'PreToolUse'
      ? 'running'
      : event === 'PostToolUseFailure' ? 'failed' : 'completed'
    const tool = event === 'PreToolUse' || event === 'PostToolUse' || event === 'PostToolUseFailure'
      ? toolMetadata(input.tool_name, input.tool_input, toolState)
      : {}
    const subagentActivity = event === 'SubagentStart' || event === 'SubagentStop'
      ? {
          label: 'Subagent ' + (boundedText(input.agent_type, 120) || 'agent'),
          kind: 'delegate',
          state: event === 'SubagentStart' ? 'running' : 'completed',
        }
      : undefined
    const finalMessage = event === 'Stop' || event === 'StopFailure' || event === 'SubagentStop'
      ? boundedMessage(input.last_assistant_message, 2000)
      : undefined
    const error = event === 'PostToolUseFailure' || event === 'StopFailure'
      ? boundedText(input.error_details ?? input.error, 200)
      : undefined
    // Muse's permission hook output is not Claude's, so its prompts stay in the TUI.
    const request = PROVIDER === 'muse' ? undefined : interactionFor(input)
    const planUpdate = planUpdateFor(input)
    // PRs the agent pushed to or commented on, named as the command named them.
    const impacts = pullRequestImpactsFor(input)
    const promptLinks = event === 'UserPromptSubmit' ? boardPromptLinks(input.prompt) : []
    const body = JSON.stringify({
      hook_event_name: boundedText(event, 80),
      session_id: boundedText(input.session_id, 200),
      session_title: boundedText(input.session_title, 120),
      tool_name: boundedText(input.tool_name, 80),
      notification_type: boundedText(input.notification_type, 80),
      prompt_id: boundedText(input.prompt_id, 200),
      source: boundedText(input.source, 80),
      intent: event === 'UserPromptSubmit' ? boundedText(input.prompt, 240) : undefined,
      ...(promptLinks.length ? { boardPromptLinks: promptLinks } : {}),
      activity: tool.activity ?? subagentActivity,
      activityId: boundedText(input.tool_use_id ?? input.agent_id, 200),
      attention: attentionFor(input),
      request,
      task: taskFor(input),
      taskPatch: planUpdate.taskPatch,
      taskSnapshot: planUpdate.taskSnapshot,
      createdPullRequests: createdPullRequestsFor(input),
      impactedPullRequests: impacts,
      // The daemon resolves an impact's branch here when the command's own cd led nowhere.
      cwd: impacts && typeof input.cwd === 'string' && input.cwd.startsWith('/') ? input.cwd.slice(0, 4096) : undefined,
      filePath: tool.filePath,
      check: tool.check,
      finalMessage,
      backgroundTasks: Array.isArray(input.background_tasks) ? input.background_tasks.length : undefined,
      error,
    })
    const response = await fetch(\`http://127.0.0.1:\${port}/api/agent-status/hooks/\${PROVIDER}\`, {
      method: 'POST',
      headers: {
        'Authorization': \`Bearer \${token}\`,
        'Content-Type': 'application/json',
        'X-Commando-Pane': pane,
      },
      body,
      signal: AbortSignal.timeout(request ? 590000 : 1000),
    })
    if (!request || !response.ok) return
    const result = await response.json()
    const output = hookOutput(input, request, asObject(result).answer)
    if (output) process.stdout.write(JSON.stringify(output))
  } catch {
    // Agent hooks must never interrupt the agent when Commando is unavailable.
  }
}

await main()
`
}

function generatedCodexBridge(tokenPath: string, forwardTo: readonly string[] | null): string {
  return `import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'

// Codex CLI spawns this program once per turn with a single JSON argument.
// Anything the user configured before Commando is chained with the same
// argument so installing the bridge never silences an existing notifier.
${boardPromptLinks.toString()}
const forwardTo = ${JSON.stringify(forwardTo ?? null)}

function boundedSource(value, maximum) {
  const limit = Math.max(1024, maximum * 4)
  if (value.length <= limit) return value
  const half = Math.floor(limit / 2)
  return value.slice(0, half) + '\\n' + value.slice(-half)
}

function boundedText(value, maximum) {
  if (typeof value !== 'string') return undefined
  const text = boundedSource(value, maximum)
    .replace(/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\\s\\S]*?(?:-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----|$)/gi, '[REDACTED PRIVATE KEY]')
    .replace(/(\\b[a-z][a-z0-9+.-]*:\\/\\/[^:\\s/@]+:)[^@\\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\\b(?:Bearer|Basic)\\s+[^\\s,;]+/gi, (match) => match.split(/\\s/, 1)[0] + ' [REDACTED]')
    .replace(/\\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})\\b/g, '[REDACTED]')
    .replace(/\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b/g, '[REDACTED JWT]')
    .replace(/((?:"|')?(?:[A-Za-z0-9]+[_ -])*(?:api[_ -]?(?:key|token|secret)|access[_ -]?(?:key|token)|auth[_ -]?token|secret[_ -]?access[_ -]?key|private[_ -]?key|client[_ -]?secret|token|secret|password|credential)(?:"|')?\\s*[:=]\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\r\\n,;]+)/gi, '$1[REDACTED]')
    .replace(/[\\r\\n]+/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim()
  return text ? text.slice(0, maximum) : undefined
}

function boundedMessage(value, maximum) {
  if (typeof value !== 'string') return undefined
  const lines = boundedSource(value, maximum)
    .split(/\\r?\\n/)
    .map((line) => boundedText(line, 240))
    .filter(Boolean)
  if (!lines.length) return undefined
  const text = lines.join('\\n')
  if (text.length <= maximum) return text
  const last = lines.at(-1)
  const headLength = Math.max(0, maximum - last.length - 1)
  return (text.slice(0, headLength) + '\\n' + last).slice(0, maximum)
}

function firstText(payload, names, maximum) {
  for (const name of names) {
    const text = boundedText(payload[name], maximum)
    if (text) return text
  }
  return undefined
}

function inputMessages(value) {
  if (!Array.isArray(value)) return undefined
  const messages = value.slice(0, 8).map((entry) => boundedText(entry, 240)).filter(Boolean)
  return messages.length ? messages : undefined
}

function forwardPreviousNotifier(argument) {
  if (!Array.isArray(forwardTo) || forwardTo.length === 0) return
  try {
    const child = spawn(
      forwardTo[0],
      [...forwardTo.slice(1), ...(typeof argument === 'string' ? [argument] : [])],
      { detached: true, stdio: 'ignore' },
    )
    child.on('error', () => undefined)
    child.unref()
  } catch {
    // A broken previous notifier must not break Codex either.
  }
}

async function main() {
  if (process.env.COMMANDO_ASIDE) return
  const argument = process.argv[2]
  forwardPreviousNotifier(argument)
  try {
    if (typeof argument !== 'string' || argument.length > 1_000_000) return
    let payload
    try {
      payload = JSON.parse(argument)
    } catch {
      return
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return
    const type = boundedText(payload.type, 80)
    if (!type) return
    const pane = process.env.TMUX_PANE
    if (!pane || !/^%\\d+$/.test(pane)) return
    const token = (await readFile(${JSON.stringify(tokenPath)}, 'utf8')).trim()
    if (token.length < 32) return
    const port = process.env.COMMANDO_PORT || '4310'
    if (!/^\\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return
    const promptLinks = boardPromptLinks(Array.isArray(payload['input-messages'] ?? payload.input_messages) ? (payload['input-messages'] ?? payload.input_messages).filter((v) => typeof v === 'string').join('\\n') : '')
    const event = {
      type,
      'turn-id': firstText(payload, ['turn-id', 'turn_id', 'turnId'], 200),
      'thread-id': firstText(payload, ['thread-id', 'thread_id', 'threadId', 'session-id', 'session_id', 'sessionId'], 200),
      cwd: boundedText(payload.cwd, 240),
      client: boundedText(payload.client, 80),
      'input-messages': inputMessages(payload['input-messages'] ?? payload.input_messages),
      ...(promptLinks.length ? { boardPromptLinks: promptLinks } : {}),
      'last-assistant-message': boundedMessage(
        payload['last-assistant-message'] ?? payload.last_assistant_message,
        2000,
      ),
    }
    await fetch(\`http://127.0.0.1:\${port}/api/agent-status/hooks/codex\`, {
      method: 'POST',
      headers: {
        'Authorization': \`Bearer \${token}\`,
        'Content-Type': 'application/json',
        'X-Commando-Pane': pane,
      },
      body: JSON.stringify({ event, receivedAt: Date.now() }),
      signal: AbortSignal.timeout(1000),
    })
  } catch {
    // Lifecycle callbacks must never interrupt Codex when Commando is unavailable.
  }
}

await main()
`
}

export function generatedSessionBriefCli(tokenPath: string): string {
  return `#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const tokenPath = ${JSON.stringify(tokenPath)}
const args = process.argv.slice(2)

function usage() {
  console.error('Usage: commando-session-update [--title text] [--headline text] [--update kind text] [--state complete] [--screenshots dir [--board-group id]] [--feature-flag NAME|--url URL|--issue URL|--deployment URL|--build ID|--release ID|--session COMMAND|--remove-<kind> VALUE] [--url-label LABEL|--link URL] [--ask QUESTION --key KEY [--context text] [--why text] [--option text]... [--multiple] [--recommend N] [--link URL] [--brief-file path]] [--resolve-ask KEY] [--stdin] | --asks')
  console.error('Add --brief-file <json> with a one-page brief when the question depends on a long thread.')
}

// Lists the pane's open asks and the ones the user dismissed without answering.
function asksText(result) {
  const line = (ask) => '  ' + ask.key + ': ' + ask.question
  const open = Array.isArray(result.asks) ? result.asks : []
  const dismissed = Array.isArray(result.dismissed) ? result.dismissed : []
  return [
    open.length ? 'Waiting on the user:' : 'No open asks.',
    ...open.map(line),
    ...(dismissed.length ? ['Dismissed by the user without an answer (do not ask again unless it becomes necessary):', ...dismissed.map(line)] : []),
  ].join('\\n')
}

async function stdinJson() {
  let content = ''
  for await (const chunk of process.stdin) {
    content += chunk
    if (content.length > 16 * 1024) throw new Error('stdin payload is too large')
  }
  const parsed = JSON.parse(content)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('stdin payload must be a JSON object')
  }
  return parsed
}

function valueAfter(index, flag) {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(flag + ' requires a value')
  return value
}

async function bodyFromArgs() {
  if (args.includes('--stdin')) return stdinJson()
  const body = {}
  let boardGroup
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]
    if (flag === '--title') body.title = valueAfter(index++, flag)
    else if (flag === '--headline') body.headline = valueAfter(index++, flag)
    else if (flag === '--recap-markdown') body.recapMarkdown = valueAfter(index++, flag)
    else if (flag === '--next') body.next = valueAfter(index++, flag)
    else if (flag === '--clear-next') body.next = null
    else if (flag === '--state') body.state = valueAfter(index++, flag)
    else if (flag === '--board-group') boardGroup = valueAfter(index++, flag)
    else if (flag === '--screenshots') body.screenshots = { dir: resolve(valueAfter(index++, flag)) }
    else if (['--feature-flag', '--url', '--issue', '--deployment', '--build', '--release', '--session',
      '--remove-feature-flag', '--remove-url', '--remove-issue', '--remove-deployment', '--remove-build', '--remove-release', '--remove-session'].includes(flag)) {
      if (body.reference) throw new Error('Only one reference action is allowed per call')
      const kind = flag.replace(/^--(?:remove-)?/, '')
      body.reference = {
        action: flag.startsWith('--remove-') ? 'remove' : 'upsert',
        kind: kind === 'feature-flag' ? 'feature_flag' : kind,
        value: valueAfter(index++, flag),
      }
    } else if (flag === '--url-label') {
      if (!['url', 'issue', 'deployment'].includes(body.reference?.kind) || body.reference.action !== 'upsert') throw new Error('--url-label requires --url, --issue or --deployment first')
      body.reference.label = valueAfter(index++, flag)
    } else if (flag === '--link' && body.ask && !['build', 'release'].includes(body.reference?.kind)) {
      body.ask.link = valueAfter(index++, flag)
    } else if (flag === '--link') {
      if (!['build', 'release'].includes(body.reference?.kind) || body.reference.action !== 'upsert') throw new Error('--link requires --build, --release or --ask first')
      body.reference.url = valueAfter(index++, flag)
    } else if (flag === '--update') {
      const kind = valueAfter(index, flag)
      const text = args[index + 2]
      if (!text || text.startsWith('--')) throw new Error('--update requires a kind and text')
      body.update = { kind, text }
      index += 2
    } else if (flag === '--detail') {
      if (!body.update) throw new Error('--detail requires --update')
      body.update.detail = valueAfter(index++, flag)
    } else if (flag === '--ask') {
      body.ask = { ...body.ask, question: valueAfter(index++, flag), options: body.ask?.options ?? [] }
    } else if (['--key', '--context', '--why', '--option', '--recommend'].includes(flag)) {
      if (!body.ask) throw new Error(flag + ' requires --ask first')
      const value = valueAfter(index++, flag)
      if (flag === '--option') body.ask.options.push(value)
      else if (flag === '--recommend') body.ask.recommend = Number(value)
      else body.ask[flag.slice(2)] = value
    } else if (flag === '--brief-file') {
      if (!body.ask) throw new Error('--brief-file requires --ask in the same call first')
      try {
        body.ask.brief = JSON.parse(await readFile(resolve(valueAfter(index++, flag)), 'utf8'))
        if (!body.ask.brief || typeof body.ask.brief !== 'object' || Array.isArray(body.ask.brief)) throw new Error('expected a JSON object')
      } catch (error) { throw new Error('Invalid --brief-file: ' + error.message) }
    } else if (flag === '--multiple') {
      if (!body.ask) throw new Error('--multiple requires --ask first')
      body.ask.multiple = true
    } else if (flag === '--resolve-ask') {
      body.resolveAsk = valueAfter(index++, flag)
    } else {
      throw new Error('Unknown argument: ' + flag)
    }
  }
  if (boardGroup !== undefined) {
    if (!body.screenshots) throw new Error('--board-group requires --screenshots')
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(boardGroup) || ['__proto__', 'constructor', 'prototype'].includes(boardGroup)) throw new Error('Invalid --board-group')
    body.screenshots.boardGroup = boardGroup
  }
  return body
}

try {
  if (args.includes('--help')) { usage(); process.exit(0) }
  if (process.env.COMMANDO_ASIDE) throw new Error('Asides have no pane integration')
  const paneId = process.env.TMUX_PANE
  if (!/^%\\d+$/.test(paneId ?? '')) throw new Error('TMUX_PANE must identify the current pane')
  const port = Number.parseInt(process.env.COMMANDO_PORT ?? '4310', 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('COMMANDO_PORT is invalid')
  const asks = args[0] === '--asks'
  if (asks && args.length > 1) throw new Error('--asks takes no other arguments')
  const body = asks ? {} : await bodyFromArgs()
  if (asks) {
    const token = (await readFile(tokenPath, 'utf8')).trim()
    const response = await fetch('http://127.0.0.1:' + port + '/api/session-brief/asks', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Commando-Pane': paneId },
      body: '{}',
      signal: AbortSignal.timeout(3_000),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(result.error ?? ('Commando returned ' + response.status))
    console.log(asksText(result))
  } else if (Object.keys(body).length === 0) {
    usage()
    process.exitCode = 2
  } else {
    const token = (await readFile(tokenPath, 'utf8')).trim()
    const response = await fetch('http://127.0.0.1:' + port + '/api/session-brief', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'X-Commando-Pane': paneId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3_000),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(result.error ?? ('Commando returned ' + response.status))
    // Dismissed asks the agent hasn't heard about, and an ask that stayed dismissed. The daemon
    // counts these as told, so print them before anything below can fail.
    for (const notice of Array.isArray(result.notices) ? result.notices : []) console.error(notice)
    if (body.screenshots?.boardGroup) {
      const grouped = await fetch('http://127.0.0.1:' + port + '/api/boards/by-pane/' + encodeURIComponent(paneId) + '/folders', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Commando-Pane': paneId },
        body: JSON.stringify({ dir: body.screenshots.dir, group: body.screenshots.boardGroup }),
        signal: AbortSignal.timeout(3_000),
      })
      const capture = await grouped.json()
      if (!grouped.ok || (capture.captured === 0 && capture.errors?.length)) throw new Error('Screenshots published; Board grouping failed: ' + (capture.error ?? capture.errors?.join('; ') ?? grouped.status))
      console.log(JSON.stringify({ captured: capture.captured, errors: capture.errors }))
    }
    console.log(JSON.stringify(result.brief))
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  usage()
  process.exitCode = 1
}
`
}

export function generatedAgentsCli(tokenPath: string): string {
  return `#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
const defaultTokenPath = ${JSON.stringify(tokenPath)}
` + String.raw`
export function parseAgentsArgs(args) {
  const [command, ...parameters] = args
  const invalid = () => { throw new Error('Usage: commando-agents list [--json] [--all] | read %N [--turns 1-10] | relay %N "message" [--steer] | nudge %N "message" | relays | cancel <id>') }
  if (command === 'list') {
    if (parameters.some((flag) => !['--json', '--all'].includes(flag)) || new Set(parameters).size !== parameters.length) return invalid()
    return { method: 'GET', path: parameters.includes('--all') ? '/list?all=1' : '/list', human: !parameters.includes('--json') }
  }
  const asJson = parameters.at(-1) === '--json' && ['relay', 'nudge'].includes(command) && parameters.length >= 3
  const rest = asJson ? parameters.slice(0, -1) : parameters
  if (command === 'relays' && !rest.length) return { method: 'GET', path: '/relays' }
  if (command === 'cancel' && rest.length === 1 && /^[a-f0-9-]+$/.test(rest[0])) return { method: 'POST', path: '/relays/' + rest[0] + '/cancel' }
  const pane = rest[0]
  if (!/^%\d+$/.test(pane ?? '')) return invalid()
  if (command === 'read' && (rest.length === 1 || rest.length === 3 && rest[1] === '--turns' && /^(?:[1-9]|10)$/.test(rest[2]))) {
    return { method: 'GET', path: '/read?pane=' + encodeURIComponent(pane) + '&turns=' + (rest[2] ?? '3') }
  }
  if (['relay', 'nudge'].includes(command) && (rest.length === 2 || command === 'relay' && rest.length === 3 && rest[2] === '--steer')) {
    if (!rest[1].trim() || rest[1].length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(rest[1])) return invalid()
    return { method: 'POST', path: '/' + command, ...(asJson ? { json: true } : {}), body: { pane, text: rest[1], ...(rest[2] ? { steer: true } : {}) } }
  }
  return invalid()
}
export async function runAgentsCli(args, request, { out = (value) => console.log(typeof value === 'string' ? value : JSON.stringify(value)), err = (text) => console.error(text) } = {}) {
  const input = parseAgentsArgs(args)
  const response = await request(input.method, input.path, input.body)
  if (response.status >= 400 || response.result?.ok === false) { err(response.result?.error ?? ('Commando returned ' + response.status)); return 1 }
  if (response.result?.relay?.status === 'failed') { err(response.result.relay.error ?? 'Relay failed'); return 1 }
  if (response.result?.relay && !input.json) { out(response.result.relay.status + ' ' + response.result.relay.id) }
  else if (input.human && Array.isArray(response.result)) {
    out([...response.result].sort((a, b) => Number(!!b.needsYou) - Number(!!a.needsYou)).map((a) =>
      a.paneId + ' ' + (a.needsYou ? 'NEEDS YOU' : a.stalled ? 'STALLED' : a.status) + ' · ' + a.title.replace(/[\r\n]/g, ' ') + (a.sessionName && a.sessionName !== a.title ? ' (session: ' + a.sessionName.replace(/[\r\n]/g, ' ') + ')' : '') + ' · ' + (a.brief?.text ?? a.headline).replace(/[\r\n]/g, ' ')).join('\n'))
  } else out(response.result)
  return 0
}
export async function agentsRequest(env = process.env, fetchRequest = fetch, read = readFile) {
  if (env.COMMANDO_ASIDE) throw new Error('Asides have no pane integration')
  const paneId = env.TMUX_PANE
  if (!/^%\d+$/.test(paneId ?? '')) throw new Error('TMUX_PANE must identify the current pane')
  const port = Number(env.COMMANDO_PORT ?? '4310')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('COMMANDO_PORT is invalid')
  const token = (await read(env.COMMANDO_AGENT_HOOK_TOKEN_PATH ?? defaultTokenPath, 'utf8')).trim()
  return async (method, path, body) => {
    const response = await fetchRequest('http://127.0.0.1:' + port + '/api/commander/agent' + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'X-Commando-Pane': paneId, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    })
    const result = await response.json().catch(() => ({ ok: false, error: 'Commando returned invalid JSON' }))
    return { status: response.status, result }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await runAgentsCli(process.argv.slice(2), await agentsRequest()) }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
`
}

export function generatedChatCli(tokenPath: string): string {
  return `#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
const defaultTokenPath = ${JSON.stringify(tokenPath)}
` + String.raw`
export async function parseChatArgs(args, read = readFile) {
  const [command, ...rest] = args
  if (command === 'list' && !rest.length) return { method: 'GET', path: '', body: undefined }
  if (command === 'report' && rest.length === 1 && rest[0].trim()) return { method: 'POST', path: '/report', body: { message: rest[0] } }
  if (command !== 'open') throw new Error('Usage: commando-chat open --title T (--prompt TEXT | --prompt-file PATH) [--location pane|session] | list | report "message"')
  const body = {}, seen = new Set()
  let promptFile
  const fields = { '--title': 'title', '--prompt': 'prompt', '--location': 'location', '--split': 'split', '--branch': 'branch', '--agent': 'agent', '--permission-mode': 'permissionMode' }
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index]
    if (seen.has(flag)) throw new Error('Duplicate argument: ' + flag)
    seen.add(flag)
    if (flag === '--no-worktree') { body.worktree = false; continue }
    if (flag !== '--prompt-file' && !fields[flag]) throw new Error('Unknown argument: ' + flag)
    const value = rest[++index]
    if (value === undefined || value.startsWith('--') && !['--prompt', '--title'].includes(flag)) throw new Error(flag + ' requires a value')
    if (flag === '--prompt-file') promptFile = value
    else body[fields[flag]] = value
  }
  if (!body.title?.trim()) throw new Error('--title is required')
  if (seen.has('--prompt') === seen.has('--prompt-file')) throw new Error('Use exactly one of --prompt or --prompt-file')
  if (promptFile !== undefined) body.prompt = await read(promptFile, 'utf8')
  if (!body.prompt?.trim()) throw new Error('The prompt must not be empty')
  return { method: 'POST', path: '', body }
}

export async function runChatCli(args, request, { out = (value) => console.log(JSON.stringify(value)), err = (text) => console.error(text), now = Date.now, read = readFile } = {}) {
  const input = await parseChatArgs(args, read)
  const deadline = now() + 10 * 60_000
  let response = await request(input.method, input.path, input.body)
  if (response.status === 202 && response.result.decision === 'pending') {
    err('Waiting for the user to approve (limit reached)…')
    const id = response.result.requestId
    if (!/^cr-[0-9a-f]+$/.test(id ?? '')) throw new Error('Commando returned an invalid approval request id')
    while (response.result.decision === 'pending' && now() < deadline) {
      const wait = Math.max(0, Math.min(60, (deadline - now()) / 1000))
      response = await request('GET', '/requests/' + id + '?wait=' + wait)
    }
    if (response.result.decision === 'pending') response = { status: 200, result: { ok: true, decision: 'expired', requestId: id } }
  }
  out(response.result)
  if (response.status >= 400 || response.result.ok === false) {
    err(response.result.error ?? ('Commando returned ' + response.status))
    return 1
  }
  return ['dismissed', 'expired', 'superseded'].includes(response.result.decision) ? 3 : 0
}

export async function chatRequest(env = process.env, fetchRequest = fetch, read = readFile) {
  if (env.COMMANDO_ASIDE) throw new Error('Asides have no pane integration')
  const paneId = env.TMUX_PANE
  if (!/^%\d+$/.test(paneId ?? '')) throw new Error('TMUX_PANE must identify the current pane')
  const port = Number(env.COMMANDO_PORT ?? '4310')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('COMMANDO_PORT is invalid')
  const token = (await read(env.COMMANDO_AGENT_HOOK_TOKEN_PATH ?? defaultTokenPath, 'utf8')).trim()
  return async (method, path, body) => {
    const response = await fetchRequest('http://127.0.0.1:' + port + '/api/agent-chats' + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'X-Commando-Pane': paneId, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(path.includes('?wait=') ? 65_000 : 30_000),
    })
    const result = await response.json().catch(() => ({ ok: false, error: 'Commando returned invalid JSON' }))
    return { status: response.status, result }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await runChatCli(process.argv.slice(2), await chatRequest()) }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
`
}

// Export the generated script's injectable functions so tests exercise the exact installed logic.
export function generatedSimCli(tokenPath: string): string {
  return `#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { constants, realpathSync } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
const tokenPath = ${JSON.stringify(tokenPath)}
` + String.raw`
const cleanText = (text) => text.replace(/\s+/gu, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/gu, '').replace(/\s+/gu, ' ').trim()

export function formatLabel(sessionName, task = '') {
  const session = cleanText(sessionName)
  const description = cleanText(task)
  return Array.from(description ? session + ' · ' + description : session).slice(0, 60).join('')
}

const poolNumber = (name) => Number(/^Commando Pool ([1-9][0-9]*)$/.exec(name ?? '')?.[1] ?? Infinity)
const iosDevices = (listing) => Object.entries(listing.devices ?? {}).filter(([runtime]) => /\.iOS-\d/.test(runtime)).flatMap(([, devices]) => devices)

function comparePoolMembers(a, b, repoRoot) {
  const projectsA = a.projects ?? [], projectsB = b.projects ?? []
  const affinityA = repoRoot && projectsA.find((entry) => entry.root === repoRoot)
  const affinityB = repoRoot && projectsB.find((entry) => entry.root === repoRoot)
  const tierA = affinityA ? 0 : projectsA.length ? 2 : 1
  const tierB = affinityB ? 0 : projectsB.length ? 2 : 1
  if (tierA !== tierB) return tierA - tierB
  const recency = tierA === 0 ? affinityB.lastUsedAt - affinityA.lastUsedAt : tierA === 2
    ? Math.max(...projectsA.map((entry) => entry.lastUsedAt)) - Math.max(...projectsB.map((entry) => entry.lastUsedAt)) : 0
  return recency || poolNumber(a.name) - poolNumber(b.name)
}

export function chooseDevice(listing, heldUdids, requested, members = [], repoRoot) {
  const held = new Set(heldUdids.map((id) => id.toUpperCase()))
  const devices = iosDevices(listing)
  const candidates = requested ? devices : [...members].sort((a, b) => comparePoolMembers(a, b, repoRoot))
    .map((member) => devices.find((entry) => entry.udid.toUpperCase() === member.udid.toUpperCase())).filter(Boolean)
  const device = candidates.find((entry) => entry.isAvailable === true && entry.state === 'Shutdown' &&
    (!requested || entry.udid.toUpperCase() === requested.toUpperCase()) && !held.has(entry.udid.toUpperCase()))
  if (!device && requested) throw new Error('Requested iOS simulator is unavailable, not Shutdown, or held by another pane')
  return device ? { ...device, udid: device.udid.toUpperCase() } : null
}

async function poolMembers(request, run) {
  const { members } = await request('GET', '/pool')
  const listing = JSON.parse(await run('xcrun', ['simctl', 'list', 'devices', '--json']))
  const live = new Set(Object.values(listing.devices ?? {}).flat().map((entry) => entry.udid.toUpperCase()))
  const kept = []
  for (const member of members) {
    if (live.has(member.udid.toUpperCase())) kept.push(member)
    else await request('DELETE', '/pool', { udid: member.udid })
  }
  return { members: kept, listing }
}

function nextPoolName(members) {
  const used = new Set(members.map((entry) => poolNumber(entry.name)))
  let number = 1
  while (used.has(number)) number++
  return 'Commando Pool ' + number
}

async function createPoolDevice(request, run, requestedType, projects = []) {
  const { members } = await poolMembers(request, run)
  const runtimes = JSON.parse(await run('xcrun', ['simctl', 'list', 'runtimes', '--json'])).runtimes ?? []
  const runtime = runtimes.filter((entry) => entry.isAvailable === true && /\.iOS-\d/.test(entry.identifier))
    .sort((a, b) => b.identifier.localeCompare(a.identifier, undefined, { numeric: true }))[0]
  if (!runtime) throw new Error('No available iOS runtime to create a pool simulator')
  const types = JSON.parse(await run('xcrun', ['simctl', 'list', 'devicetypes', '--json'])).devicetypes ?? []
  const iphones = types.filter((entry) => entry.name.startsWith('iPhone'))
  const type = iphones.find((entry) => entry.name === (requestedType ?? 'iPhone 17 Pro')) ??
    (!requestedType ? iphones.filter((entry) => /\bPro\b/.test(entry.name)).sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))[0] : undefined)
  if (!type) throw new Error('Requested iPhone device type is unavailable')
  const name = nextPoolName(members)
  const udid = (await run('xcrun', ['simctl', 'create', name, type.name, runtime.identifier])).trim().toUpperCase()
  if (!/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(udid)) throw new Error('simctl create did not return a simulator UUID')
  try {
    await run('simslim', ['on', udid, ...slimKeepArgs, '--preserve-boot-state'])
    await request('POST', '/pool', { udid, name, created: true, projects })
  } catch (error) { throw new Error('Pool create failed for ' + udid + ': ' + String(error?.message ?? error)) }
  return { udid, name, state: 'Shutdown', isAvailable: true }
}

async function runPoolCommand(args, request, run) {
  const [action, ...input] = args
  const rest = [], roots = []
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== '--project') { rest.push(input[i]); continue }
    const root = input[++i]
    if (!['add', 'create'].includes(action) || !root || !isAbsolute(root) || /[\u0000-\u001f\u007f-\u009f]/u.test(root)) {
      throw new Error('--project requires an absolute repository root without control characters (pool add/create only)')
    }
    roots.push(resolve(root))
    if (roots.length > 8) throw new Error('At most 8 --project roots are allowed')
  }
  const lastUsedAt = Date.now()
  const projects = [...new Set(roots)].map((root) => ({ root, name: basename(root) || root, lastUsedAt }))
  if (action === 'create') {
    let count = 1, type
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i], value = rest[++i]
      if (flag === '--count' && /^[1-8]$/.test(value ?? '')) count = Number(value)
      else if (flag === '--device-type' && value && !value.startsWith('--')) type = value
      else throw new Error('Usage: commando-sim.mjs pool create [--count 1-8] [--device-type "iPhone name"] [--project /repo]...')
    }
    const members = []
    for (let i = 0; i < count; i++) members.push(await createPoolDevice(request, run, type, projects))
    return { members }
  }
  if (!['list', 'add', 'remove'].includes(action) || (action === 'list' ? rest.length : action === 'remove' ? rest.length !== 1 : !rest.length)) {
    throw new Error('Usage: commando-sim.mjs pool list | add <udid>... | create | remove <udid>')
  }
  if (rest.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) throw new Error('pool requires simulator UUIDs')
  const { members, listing } = await poolMembers(request, run)
  const { leases } = await request('GET', '')
  const { heldUdids } = await request('GET', '/context')
  const held = new Set([...leases.map((entry) => entry.udid), ...heldUdids].map((id) => id.toUpperCase()))
  if (action === 'list') return { members: members.map((member) => {
    const device = Object.values(listing.devices ?? {}).flat().find((entry) => entry.udid.toUpperCase() === member.udid.toUpperCase())
    return { ...member, projects: member.projects ?? [], name: device.name, poolName: member.name, state: device.state, leased: held.has(member.udid.toUpperCase()) }
  }) }
  if (action === 'remove') {
    const udid = rest[0].toUpperCase()
    if (held.has(udid)) throw new Error('Simulator is leased or reserved')
    return request('DELETE', '/pool', { udid })
  }
  const added = [], failures = []
  for (const id of rest) {
    const udid = id.toUpperCase()
    try {
      const device = iosDevices(listing).find((entry) => entry.udid.toUpperCase() === udid)
      if (!device || !(device.deviceTypeIdentifier ? /\.iPhone-/.test(device.deviceTypeIdentifier) : device.name.startsWith('iPhone'))) throw new Error('Device must exist and be an iPhone simulator')
      if (device.state !== 'Shutdown' || held.has(udid)) throw new Error('Device must be Shutdown and not leased')
      if (members.some((entry) => entry.udid.toUpperCase() === udid)) continue
      await run('simslim', ['on', udid, ...slimKeepArgs, '--preserve-boot-state'])
      const name = nextPoolName((await request('GET', '/pool')).members)
      await run('xcrun', ['simctl', 'rename', udid, name])
      const { member } = await request('POST', '/pool', { udid, name, created: false, projects })
      members.push(member)
      added.push(member)
    } catch (error) { failures.push(udid + ': ' + String(error?.message ?? error)) }
  }
  if (failures.length) throw new Error('Pool add failed: ' + failures.join('; ') + '. Added: ' + added.map((entry) => entry.udid).join(', '))
  return { members: added }
}

// Slim boots disable Siri's speech services, so UIKit's dictation-availability checks loop on the main thread once an app uses the keyboard.
const disableDictation = (run, udid) =>
  run('xcrun', ['simctl', 'spawn', udid, 'defaults', 'write', 'com.apple.assistant.support', 'Dictation Enabled', '-bool', 'false'])

// Slim boots keep liveactivitiesd: without it every ActivityKit call fails, and concurrent failures corrupt the heap in
// SessionFoundation, crashing apps that observe Live Activities at launch. It costs about 11 MB per simulator.
// They also keep assistantd, which saves the Siri session language on first boot. On a device created slim it is never
// saved and Spotlight logs "No language code saved" in a loop; one such Spotlight was found using 129 GB. It costs about 21 MB.
const slimKeptDaemons = ['com.apple.liveactivitiesd', 'com.apple.assistantd']
const slimKeepArgs = ['--keep', slimKeptDaemons.join(',')]

export function verifySlim(output, udid) {
  const line = output.split(/\r?\n/).find((entry) => entry.trim().split(/\s+/)[0]?.toUpperCase() === udid.toUpperCase())
  const match = line && /\bbooted\s*·\s*(\d+)\/(\d+)\s+slim\s*$/.exec(line)
  const [disabled, managed] = match ? [Number(match[1]), Number(match[2])] : [0, 0]
  // Devices slimmed with an older, shorter keep list stay that way until a later lease re-slims them.
  if (disabled === 0 || disabled > managed || disabled + slimKeptDaemons.length < managed) {
    throw new Error('Simulator ' + udid + ' is not booted and fully slim; no new lease recorded. Check simslim list --booted.')
  }
}

export async function runSimCommand(args, { request, run, exists, onPath }) {
  const [command, ...rest] = args
  if (command === 'pool') return runPoolCommand(rest, request, run)
  let task, requested, branchOverride, clearPorts = false
  const declaredPorts = []
  if (command === 'lease' || command === 'update' || command === 'adopt') {
    if (command === 'adopt') {
      requested = rest.shift()
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requested ?? '')) throw new Error('adopt requires a simulator UUID')
    }
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]
      if (flag === '--clear-ports' && command !== 'adopt') { clearPorts = true; continue }
      const value = rest[++i]
      if (!['--task', '--metro', '--backend', '--port', '--branch', ...(command === 'lease' ? ['--device'] : [])].includes(flag) ||
          value === undefined || value.startsWith('--')) {
        throw new Error('Usage: commando-sim.mjs ' + (command === 'adopt' ? 'adopt <udid>' : 'lease|update') +
          ' [--task text] [--metro port] [--backend port] [--port name=port] [--branch name]' +
          (command === 'adopt' ? '' : ' [--clear-ports] (lease: --device udid)'))
      }
      if (flag === '--task') task = value
      else if (flag === '--branch') {
        if (value.length > 200 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) throw new Error('Branch must be at most 200 characters without controls')
        branchOverride = value
      } else if (flag === '--device') {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new Error('--device must be a simulator UUID')
        requested = value
      } else {
        const pair = flag === '--port' ? value : flag.slice(2) + '=' + value
        const match = /^([a-z0-9-]{1,24})=([0-9]+)$/.exec(pair)
        const port = match ? Number(match[2]) : 0
        if (!match || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Ports require a lowercase name and a port from 1 to 65535')
        if (declaredPorts.some((entry) => entry.name === match[1])) throw new Error('Port names must be unique')
        declaredPorts.push({ name: match[1], port })
      }
    }
  } else if (command === 'label' && rest.length === 1) task = rest[0]
  else if (!['release', 'list'].includes(command) || rest.length) {
    throw new Error('Usage: commando-sim.mjs lease | adopt <udid> | update | label "task" | release | list | pool')
  }
  if (task !== undefined && task.length > 4096) throw new Error('Task must be at most 4096 characters')
  if (command === 'list') return request('GET', '')
  const context = await request('GET', '/context')
  const existing = context.lease
  if (command === 'adopt' && existing) throw new Error('Release this pane’s existing lease before adopting a simulator')
  if (!existing && command !== 'lease' && command !== 'adopt') {
    if (command === 'release') return { ok: true }
    throw new Error('This pane has no simulator lease; run lease first')
  }
  const metadata = { ...(branchOverride !== undefined ? { branchOverride } : {}) }
  if (clearPorts || declaredPorts.length) {
    const ports = clearPorts ? [] : [...(existing?.ports ?? [])]
    for (const entry of declaredPorts) {
      const index = ports.findIndex((port) => port.name === entry.name)
      if (index < 0) ports.push(entry)
      else ports[index] = entry
    }
    if (ports.length > 6) throw new Error('At most 6 named ports are allowed; use --clear-ports to replace them')
    metadata.ports = ports
  }
  const description = task ?? existing?.task ?? ''
  const taskChanged = task !== undefined && cleanText(task) !== cleanText(existing?.task ?? '')
  if (command === 'update' && !taskChanged) {
    const { operation } = await request('POST', '/reservation', { udid: existing.udid })
    let primaryError
    try {
      const result = await request('PATCH', '', { operation, ...metadata, ...(task !== undefined ? { task } : {}) })
      return { udid: result.lease.udid, label: result.lease.label, originalName: result.lease.originalName }
    } catch (error) { primaryError = error; throw error }
    finally {
      try { await request('DELETE', '/reservation', { operation }) }
      catch (error) { if (!primaryError) throw error }
    }
  }
  let adoptedDevice
  if (command === 'adopt') {
    const listing = JSON.parse(await run('xcrun', ['simctl', 'list', 'devices', '--json']))
    adoptedDevice = Object.entries(listing.devices ?? {}).filter(([runtime]) => /\.iOS-\d/.test(runtime))
      .flatMap(([, devices]) => devices).find((device) => device.udid.toUpperCase() === requested.toUpperCase())
    if (!adoptedDevice || adoptedDevice.state !== 'Booted') throw new Error('Requested iOS simulator must exist and be Booted to adopt it')
    if (context.heldUdids.some((id) => id.toUpperCase() === requested.toUpperCase())) throw new Error('Simulator is held by another pane')
    adoptedDevice = { ...adoptedDevice, udid: adoptedDevice.udid.toUpperCase() }
  }
  let device = existing ?? adoptedDevice
  let poolName
  if (!device) {
    const { members, listing } = requested
      ? { members: (await request('GET', '/pool')).members, listing: JSON.parse(await run('xcrun', ['simctl', 'list', 'devices', '--json'])) }
      : await poolMembers(request, run)
    device = chooseDevice(listing, context.heldUdids, requested, members, context.repo?.root)
    if (!device) device = await createPoolDevice(request, run)
    poolName = members.find((entry) => entry.udid.toUpperCase() === device.udid)?.name ?? (!requested ? device.name : undefined)
  }
  const { udid } = device
  const { operation } = await request('POST', '/reservation', { udid, ...(command === 'adopt' ? { requireUnleased: true } : {}) })
  let primaryError
  try {
    const current = existing || command === 'adopt'
      ? Object.values(JSON.parse(await run('xcrun', ['simctl', 'list', 'devices', '--json'])).devices ?? {})
        .flat().find((entry) => entry.udid.toUpperCase() === udid.toUpperCase())
      : device
    if (command === 'release') {
      if (current) {
        await run('xcrun', ['simctl', 'rename', udid, existing.originalName])
        if (!existing.adopted && existing.via !== 'adopted' && current.state !== 'Shutdown') await run('xcrun', ['simctl', 'shutdown', udid])
      }
      if (existing.via === 'simfleet') {
        try { await run('simfleet', ['release', udid], existing.repo?.root) }
        catch (error) {
          const message = String(error?.message ?? error) + '\n' + String(error?.stderr ?? '')
          if (!/\b(?:not (?:currently )?claimed|unclaimed|nothing (?:is )?claimed|no (?:active )?claims?|already released)\b/i.test(message)) throw error
        }
      }
      await request('DELETE', '', { operation })
      return { ok: true }
    }
    if ((existing?.adopted || existing?.via === 'adopted') && current?.state !== 'Booted') {
      throw new Error('Adopted simulator is no longer Booted; run release, then lease again')
    }
    if (command === 'adopt' && current?.state !== 'Booted') throw new Error('Requested iOS simulator must exist and be Booted to adopt it')
    if ((command === 'label' || command === 'update') && current?.state !== 'Booted') {
      throw new Error('Leased simulator is not Booted; run commando-sim.mjs lease again before labelling it')
    }
    if (existing && !current) throw new Error('Leased simulator no longer exists; run release, then lease again')
    const label = formatLabel(context.sessionName, description)
    let via = existing?.via
    if (!existing) {
      via = command === 'adopt' ? 'adopted' : context.repo?.root && await exists(join(context.repo.root, '.sim-fleet', 'project.json')) && await onPath('simfleet') ? 'simfleet' : 'simslim'
    }
    if (via !== 'adopted' && (!existing || current.state !== 'Booted')) {
      if (via === 'simfleet') {
        const root = existing?.repo?.root ?? context.repo?.root
        await run('simfleet', ['sim', 'boot', udid], root)
        await run('simfleet', ['claim', udid, label], root)
      } else await run('simslim', ['on', udid, ...slimKeepArgs])
    }
    try {
      if (via !== 'adopted') {
        await disableDictation(run, udid)
        verifySlim(await run('simslim', ['list', '--booted']), udid)
      }
      await run('xcrun', ['simctl', 'rename', udid, label])
      const body = { operation, task: description, ...metadata }
      const result = existing ? await request('PATCH', '', body) : await request('PUT', '', {
        ...body, udid, originalName: poolName ?? (context.ended ?? []).find((entry) => entry.udid === udid)?.originalName ?? current.name, via,
        ...(via === 'adopted' ? { adopted: true } : {}),
      })
      return { udid: result.lease.udid, label: result.lease.label, originalName: result.lease.originalName }
    } catch (error) {
      // Roll back an unrecorded claim; adopted devices keep running.
      if (!existing) {
        for (const undo of [
          () => run('xcrun', ['simctl', 'rename', udid, current.name]),
          ...(via !== 'adopted' ? [() => run('xcrun', ['simctl', 'shutdown', udid])] : []),
          ...(via === 'simfleet' ? [() => run('simfleet', ['release', udid], context.repo?.root)] : []),
        ]) { try { await undo() } catch { /* Best effort; the original error is reported. */ } }
      }
      throw error
    }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    try { await request('DELETE', '/reservation', { operation }) }
    catch (error) { if (!primaryError) throw error }
  }
}

async function main() {
  if (process.env.COMMANDO_ASIDE) return
  try {
    const paneId = process.env.TMUX_PANE
    if (!/^%\d+$/.test(paneId ?? '')) throw new Error('TMUX_PANE must identify the current pane')
    const port = Number.parseInt(process.env.COMMANDO_PORT ?? '4310', 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('COMMANDO_PORT is invalid')
    const token = (await readFile(tokenPath, 'utf8')).trim()
    const request = async (method, suffix, body) => {
      const response = await fetch('http://127.0.0.1:' + port + '/api/sim-leases' + suffix, {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Commando-Pane': paneId },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(3_000),
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(result.error ?? ('Commando returned ' + response.status))
      return result
    }
    const execute = promisify(execFile)
    const deadline = Date.now() + 20 * 60 * 1000
    const run = async (file, args, cwd) => {
      const timeout = Math.min(11 * 60 * 1000, deadline - Date.now())
      if (timeout <= 0) throw new Error('Simulator operation timed out; retry the command')
      const { stdout } = await execute(file, args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024 })
      return stdout
    }
    const exists = async (path, mode) => { try { await access(path, mode); return true } catch { return false } }
    const onPath = async (name) => {
      for (const directory of (process.env.PATH ?? '').split(delimiter)) {
        if (await exists(join(directory, name), constants.X_OK)) return true
      }
      return false
    }
    console.log(JSON.stringify(await runSimCommand(process.argv.slice(2), { request, run, exists, onPath })))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url.startsWith('file:') &&
    import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main()
`
}

function generatedPrMarkerCli(tokenPath: string): string {
  return `#!/usr/bin/env node
import { readFile } from 'node:fs/promises'

const tokenPath = ${JSON.stringify(tokenPath)}

try {
  // An aside's PRs belong to the chat it hangs off, so it asks for that pane's marker.
  const aside = Boolean(process.env.COMMANDO_ASIDE)
  const paneId = aside ? process.env.COMMANDO_ASIDE_PANE : process.env.TMUX_PANE
  if (!/^%\\d+$/.test(paneId ?? '')) throw new Error(aside ? 'This aside does not know its main pane; reopen it to link PRs' : 'TMUX_PANE must identify the current pane')
  const port = Number.parseInt(process.env.COMMANDO_PORT ?? '4310', 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('COMMANDO_PORT is invalid')
  const token = (await readFile(tokenPath, 'utf8')).trim()
  const response = await fetch('http://127.0.0.1:' + port + '/api/pane-target-marker', {
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Commando-Pane': paneId,
    },
    signal: AbortSignal.timeout(3_000),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.error ?? ('Commando returned ' + response.status))
  if (typeof result.marker !== 'string' || !/^<!-- commando:v1 target=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12} relation=created -->$/.test(result.marker)) {
    throw new Error('Commando returned an invalid PR marker')
  }
  process.stdout.write(result.marker + '\\n')
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
`
}

function generatedOpenCodePlugin(tokenPath: string, instructions: string): string {
  return `import { readFile } from 'node:fs/promises'

const trackedEvents = new Set(${JSON.stringify(OPENCODE_HOOK_EVENTS)})
let activeSessionId = null
let activeSessionIdle = true
let delivery = Promise.resolve()
const childSessionIds = new Set()
const finalMessages = new Map()
const latestTodos = new Map()
const latestDiffs = new Map()
const sessionNames = new Map()

function asObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
}

function boundedSource(value, maximum) {
  const limit = Math.max(1024, maximum * 4)
  if (value.length <= limit) return value
  const half = Math.floor(limit / 2)
  return value.slice(0, half) + '\\n' + value.slice(-half)
}

function boundedText(value, maximum) {
  if (typeof value !== 'string') return undefined
  const text = boundedSource(value, maximum)
    .replace(/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\\s\\S]*?(?:-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----|$)/gi, '[REDACTED PRIVATE KEY]')
    .replace(/(\\b[a-z][a-z0-9+.-]*:\\/\\/[^:\\s/@]+:)[^@\\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\\b(?:Bearer|Basic)\\s+[^\\s,;]+/gi, (match) => match.split(/\\s/, 1)[0] + ' [REDACTED]')
    .replace(/\\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})\\b/g, '[REDACTED]')
    .replace(/\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b/g, '[REDACTED JWT]')
    .replace(/((?:"|')?(?:[A-Za-z0-9]+[_ -])*(?:api[_ -]?(?:key|token|secret)|access[_ -]?(?:key|token)|auth[_ -]?token|secret[_ -]?access[_ -]?key|private[_ -]?key|client[_ -]?secret|token|secret|password|credential)(?:"|')?\\s*[:=]\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\r\\n,;]+)/gi, '$1[REDACTED]')
    .replace(/[\\r\\n]+/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim()
  return text ? text.slice(0, maximum) : undefined
}

function boundedMessage(value, maximum) {
  if (typeof value !== 'string') return undefined
  const lines = boundedSource(value, maximum)
    .split(/\\r?\\n/)
    .map((line) => boundedText(line, 240))
    .filter(Boolean)
  if (!lines.length) return undefined
  const text = lines.join('\\n')
  if (text.length <= maximum) return text
  const last = lines.at(-1)
  const headLength = Math.max(0, maximum - last.length - 1)
  return (text.slice(0, headLength) + '\\n' + last).slice(0, maximum)
}

function basename(path) {
  return path.split(/[\\\\/]/).filter(Boolean).pop() || path
}

function filePathFrom(args) {
  return boundedText(args.file_path ?? args.filePath ?? args.path, 240)
}

function commandCheck(command, state) {
  if (typeof command !== 'string') return undefined
  const source = command.slice(0, 4000)
  const checks = [
    { pattern: /\\b(?:typecheck|type-check|tsc)\\b/i, label: 'typecheck' },
    { pattern: /\\b(?:test|tests|vitest|jest|pytest|rspec)\\b|\\bgo\\s+test\\b|\\bcargo\\s+test\\b|\\bdotnet\\s+test\\b/i, label: 'tests' },
    { pattern: /\\b(?:build|vite\\s+build|next\\s+build|cargo\\s+build)\\b/i, label: 'build' },
    { pattern: /\\b(?:lint|eslint|stylelint|ruff|clippy)\\b/i, label: 'lint' },
  ]
  const match = checks.find(({ pattern }) => pattern.test(source))
  if (!match) return undefined
  const status = state === 'running' ? 'running' : state === 'failed' ? 'failed' : 'passed'
  return { label: match.label, status }
}

function toolMetadata(toolValue, inputValue, state) {
  const tool = boundedText(toolValue, 80) || 'Tool'
  const lower = tool.toLowerCase()
  const args = asObject(inputValue)
  const filePath = filePathFrom(args)
  let label = tool
  let kind = 'other'
  let check

  if (lower === 'read' || lower.includes('read_file')) {
    label = filePath ? 'Reading ' + basename(filePath) : 'Reading'
    kind = 'inspect'
  } else if (lower === 'grep' || lower === 'glob' || lower.includes('search')) {
    label = 'Searching'
    kind = 'inspect'
  } else if (lower === 'inspect' || lower === 'list' || lower === 'ls' || lower.includes('webfetch')) {
    label = 'Inspecting'
    kind = 'inspect'
  } else if (lower === 'edit' || lower === 'write' || lower.includes('edit_file') || lower.includes('write_file')) {
    label = filePath ? 'Editing ' + basename(filePath) : 'Editing'
    kind = 'edit'
  } else if (lower === 'bash' || lower === 'shell' || lower === 'command') {
    kind = 'command'
    check = commandCheck(args.command, state)
    if (check) {
      label = 'Running ' + check.label
      kind = 'check'
    }
  } else if (lower === 'agent' || lower === 'task' || lower.includes('delegate') || lower.includes('subagent')) {
    const description = boundedText(args.description, 180)
    label = description ? 'Delegating ' + description : 'Delegating'
    kind = 'delegate'
  }

  return {
    activity: { label: boundedText(label, 240) || tool, kind, state },
    check,
    filePath: kind === 'edit' ? filePath : undefined,
  }
}

function remember(map, sessionId, value) {
  map.delete(sessionId)
  map.set(sessionId, value)
  if (map.size > 8) map.delete(map.keys().next().value)
}

function observeSession(event) {
  const properties = asObject(event.properties)
  const info = asObject(properties.info)
  const sessionId = boundedText(properties.sessionID ?? info.id, 200)
  if (!sessionId) return false
  if (event.type === 'session.created' || event.type === 'session.updated') {
    const sessionName = boundedText(info.title, 120)
    if (sessionName) remember(sessionNames, sessionId, sessionName)
    if (typeof info.parentID === 'string' && info.parentID) {
      childSessionIds.add(sessionId)
      if (childSessionIds.size > 100) childSessionIds.delete(childSessionIds.values().next().value)
    } else {
      childSessionIds.delete(sessionId)
    }
  }
  const isChild = childSessionIds.has(sessionId)
  if (event.type === 'session.deleted') childSessionIds.delete(sessionId)
  if (event.type === 'session.deleted') sessionNames.delete(sessionId)
  return isChild
}

function tracksActiveSession(event, isChild) {
  const properties = asObject(event.properties)
  const info = asObject(properties.info)
  const sessionId = boundedText(properties.sessionID ?? info.id, 200)
    ?? (event.type === 'file.edited' ? activeSessionId : undefined)
  if (!sessionId || isChild || childSessionIds.has(sessionId)) return undefined
  if (activeSessionId === null || (activeSessionId !== sessionId && activeSessionIdle)) {
    activeSessionId = sessionId
  }
  if (activeSessionId !== sessionId) return undefined

  const statusType = asObject(properties.status).type
  if (event.type === 'session.status' && (statusType === 'busy' || statusType === 'retry')) {
    activeSessionIdle = false
  } else if (event.type === 'session.idle' || statusType === 'idle') {
    activeSessionIdle = true
  } else if (event.type === 'session.deleted') {
    activeSessionId = null
    activeSessionIdle = true
    finalMessages.delete(sessionId)
    latestTodos.delete(sessionId)
    latestDiffs.delete(sessionId)
  }
  return sessionId
}

function acceptsSyntheticSession(sessionIdValue) {
  const sessionId = boundedText(sessionIdValue, 200)
  if (!sessionId || childSessionIds.has(sessionId)) return undefined
  if (activeSessionId === null || (activeSessionId !== sessionId && activeSessionIdle)) {
    activeSessionId = sessionId
  }
  return activeSessionId === sessionId ? sessionId : undefined
}

function sanitizeStatus(value) {
  const status = asObject(value)
  if (status.type !== 'busy' && status.type !== 'idle' && status.type !== 'retry') return undefined
  const result = { type: status.type }
  if (status.type === 'retry') {
    if (Number.isFinite(status.attempt)) result.attempt = status.attempt
    if (Number.isFinite(status.next)) result.next = status.next
    result.message = boundedText(status.message, 200)
  }
  return result
}

function sanitizeTodos(value) {
  if (!Array.isArray(value)) return undefined
  return value.slice(0, 20).map((candidate) => {
    const todo = asObject(candidate)
    return {
      id: boundedText(todo.id, 120),
      content: boundedText(todo.content, 240),
      status: boundedText(todo.status, 40),
      priority: boundedText(todo.priority, 40),
      createdAt: Number.isSafeInteger(todo.createdAt) && todo.createdAt >= 0 ? todo.createdAt : undefined,
      updatedAt: Number.isSafeInteger(todo.updatedAt) && todo.updatedAt >= 0 ? todo.updatedAt : undefined,
    }
  })
}

function sanitizeDiff(value) {
  if (!Array.isArray(value)) return undefined
  return value.slice(0, 20).map((candidate) => {
    const change = asObject(candidate)
    return {
      file: boundedText(change.file, 240),
      additions: Number.isFinite(change.additions) ? Math.max(0, Math.trunc(change.additions)) : 0,
      deletions: Number.isFinite(change.deletions) ? Math.max(0, Math.trunc(change.deletions)) : 0,
    }
  })
}

function errorMessage(value) {
  if (typeof value === 'string') return boundedText(value, 200)
  const error = asObject(value)
  const data = asObject(error.data)
  return boundedText(error.message ?? data.message, 200)
}

function attentionFor(eventType, source) {
  if (eventType === 'permission.asked') {
    return boundedText(source.message ?? source.permission, 200)
  }
  if (eventType === 'question.asked' && Array.isArray(source.questions)) {
    const question = asObject(source.questions[0])
    return boundedText(question.question ?? question.header, 200)
  }
  return undefined
}

function sanitizeQuestions(value) {
  if (!Array.isArray(value)) return undefined
  const questions = value.slice(0, 8).map((candidate) => {
    const question = asObject(candidate)
    const text = boundedText(question.question, 300)
    if (!text) return undefined
    const options = Array.isArray(question.options)
      ? question.options.slice(0, 12).map((candidateOption) => {
          const option = asObject(candidateOption)
          const label = boundedText(option.label, 80)
          if (!label) return undefined
          return {
            label,
            description: boundedText(option.description, 200),
          }
        }).filter(Boolean)
      : []
    return {
      header: boundedText(question.header, 30) || 'Question',
      question: text,
      options,
      multiple: question.multiple === true || question.multiSelect === true,
      custom: question.custom !== false,
    }
  }).filter(Boolean)
  return questions.length ? questions : undefined
}

function interactionFor(eventType, source) {
  const id = boundedText(source.id, 200)
  if (!id) return undefined
  if (eventType === 'permission.asked') {
    const prompt = attentionFor(eventType, source) || 'Approve this agent action?'
    return {
      id,
      kind: 'permission',
      prompt,
      toolName: boundedText(source.permission, 80),
    }
  }
  if (eventType === 'question.asked') {
    const questions = sanitizeQuestions(source.questions)
    if (!questions) return undefined
    return {
      id,
      kind: 'question',
      prompt: questions[0].question,
      questions,
    }
  }
  return undefined
}

function sanitizeProviderEvent(event, sessionId) {
  const source = asObject(event.properties)
  const sourceInfo = asObject(source.info)
  const infoId = boundedText(sourceInfo.id, 200)
  const properties = {
    sessionID: sessionId,
    sessionName: sessionNames.get(sessionId),
    status: sanitizeStatus(source.status),
    id: boundedText(source.id, 200),
    requestID: boundedText(source.requestID, 200),
    info: infoId ? { id: infoId } : undefined,
    attention: attentionFor(event.type, source),
    request: interactionFor(event.type, source),
  }

  if (event.type === 'todo.updated') {
    properties.todos = sanitizeTodos(source.todos)
    if (properties.todos) remember(latestTodos, sessionId, properties.todos)
  } else if (event.type === 'session.diff') {
    properties.diff = sanitizeDiff(source.diff)
    if (properties.diff) remember(latestDiffs, sessionId, properties.diff)
  } else if (event.type === 'file.edited') {
    properties.filePath = boundedText(source.file, 240)
  } else if (event.type === 'session.error') {
    properties.error = errorMessage(source.error)
  }

  const statusType = properties.status?.type
  if (event.type === 'session.idle' || (event.type === 'session.status' && statusType === 'idle')) {
    properties.finalMessage = finalMessages.get(sessionId)
    properties.todos = latestTodos.get(sessionId)
    properties.diff = latestDiffs.get(sessionId)
  }
  return { type: event.type, properties }
}

${boardPromptLinks.toString()}

function intentFromParts(value) {
  if (!Array.isArray(value)) return undefined
  let text = ''
  for (const candidate of value) {
    const part = asObject(candidate)
    if (part.type !== 'text' || typeof part.text !== 'string') continue
    const separator = text ? ' ' : ''
    const remaining = Math.max(0, 480 - text.length - separator.length)
    text += separator + part.text.slice(0, remaining)
    if (text.length >= 480) break
  }
  return boundedText(text, 240)
}

function toolFailed(output) {
  const result = asObject(output)
  const metadata = asObject(result.metadata)
  const hasExit = Object.prototype.hasOwnProperty.call(metadata, 'exit') ||
    Object.prototype.hasOwnProperty.call(metadata, 'exitCode')
  const exit = Object.prototype.hasOwnProperty.call(metadata, 'exit')
    ? metadata.exit
    : metadata.exitCode
  return (hasExit && exit !== 0) ||
    metadata.timedOut === true ||
    metadata.aborted === true ||
    result.error !== undefined
}

async function report(directory, event, onStarted) {
  let started = false
  const markStarted = () => {
    if (started) return
    started = true
    onStarted?.()
  }
  try {
    if (process.env.COMMANDO_ASIDE) return
    const pane = process.env.TMUX_PANE
    if (!pane || !/^%\\d+$/.test(pane)) return
    const token = (await readFile(${JSON.stringify(tokenPath)}, 'utf8')).trim()
    if (token.length < 32) return
    const port = process.env.COMMANDO_PORT || '4310'
    if (!/^\\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return
    const interactive = event.type === 'permission.asked' || event.type === 'question.asked'
    const responsePending = fetch(\`http://127.0.0.1:\${port}/api/agent-status/hooks/opencode\`, {
      method: 'POST',
      headers: {
        'Authorization': \`Bearer \${token}\`,
        'Content-Type': 'application/json',
        'X-Commando-Pane': pane,
      },
      body: JSON.stringify({ directory, event }),
      signal: AbortSignal.timeout(interactive ? 590000 : 1000),
    })
    markStarted()
    const response = await responsePending
    if (!interactive || !response.ok) return undefined
    return asObject(await response.json()).answer
  } catch {
    // Status reporting is best-effort and must not block OpenCode.
  } finally {
    markStarted()
  }
}

function enqueue(directory, event) {
  delivery = delivery.catch(() => undefined).then(() => report(directory, event))
  return delivery
}

async function answerInteraction(directory, event, client, onStarted) {
  const answer = asObject(await report(directory, event, onStarted))
  const properties = asObject(event.properties)
  const requestID = boundedText(properties.id, 200)
  if (!requestID || !client) return
  if (event.type === 'permission.asked') {
    const replies = { allow_once: 'once', allow_always: 'always', deny: 'reject' }
    const reply = replies[answer.action]
    if (!reply || typeof client.permission?.reply !== 'function') return
    await client.permission.reply({ requestID, directory, reply })
    return
  }
  if (event.type !== 'question.asked') return
  if (answer.action === 'reject') {
    if (typeof client.question?.reject === 'function') {
      await client.question.reject({ requestID, directory })
    }
    return
  }
  if (
    answer.action === 'answer' &&
    Array.isArray(answer.answers) &&
    typeof client.question?.reply === 'function'
  ) {
    await client.question.reply({ requestID, directory, answers: answer.answers })
  }
}

function enqueueInteraction(directory, event, client) {
  let interaction
  const started = delivery.catch(() => undefined).then(() => new Promise((resolve) => {
    interaction = answerInteraction(directory, event, client, resolve)
  }))
  delivery = started
  return started.then(() => interaction)
}

export const CommandoAgentStatusPlugin = async ({ directory, client }) => ({
  'experimental.chat.system.transform': async (input, output) => {
    if (process.env.COMMANDO_ASIDE) return
    if (!/^%\\d+$/.test(process.env.TMUX_PANE ?? '')) return
    const sessionId = typeof input?.sessionID === 'string' && /^ses_[A-Za-z0-9]{8,80}$/.test(input.sessionID) ? input.sessionID : ''
    const instructions = ${JSON.stringify(instructions)}
      + (sessionId ? '\\nResume command for this conversation: opencode --yolo -s ' + sessionId + ' (pin it once with the --session flag)' : '')
    if (!output.system.includes(instructions)) output.system.push(instructions)
  },
  event: ({ event }) => {
    try {
      const isChild = observeSession(event)
      if (!trackedEvents.has(event.type)) return
      const sessionId = tracksActiveSession(event, isChild)
      if (!sessionId) return
      const sanitized = sanitizeProviderEvent(event, sessionId)
      if (event.type === 'permission.asked' || event.type === 'question.asked') {
        return enqueueInteraction(directory, sanitized, client)
      }
      return enqueue(directory, sanitized)
    } catch {
      // Status reporting must never interrupt OpenCode.
    }
  },
  'chat.message': (input, output) => {
    try {
      const sessionId = acceptsSyntheticSession(input.sessionID)
      if (!sessionId) return
      finalMessages.delete(sessionId)
      latestTodos.delete(sessionId)
      latestDiffs.delete(sessionId)
      const promptLinks = boardPromptLinks(Array.isArray(output.parts) ? output.parts.filter((p) => p.type === 'text').map((p) => p.text).join('\\n') : '')
      return enqueue(directory, {
        type: 'commando.turn.started',
        properties: { sessionID: sessionId, intent: intentFromParts(output.parts), ...(promptLinks.length ? { boardPromptLinks: promptLinks } : {}) },
      })
    } catch {
      // Status reporting must never interrupt OpenCode.
    }
  },
  'tool.execute.before': (input, output) => {
    try {
      const sessionId = acceptsSyntheticSession(input.sessionID)
      if (!sessionId) return
      const metadata = toolMetadata(input.tool, output.args, 'running')
      return enqueue(directory, {
        type: 'commando.activity.started',
        properties: { sessionID: sessionId, activityId: boundedText(input.callID, 200), ...metadata },
      })
    } catch {
      // Status reporting must never interrupt OpenCode.
    }
  },
  'tool.execute.after': (input, output) => {
    try {
      const sessionId = acceptsSyntheticSession(input.sessionID)
      if (!sessionId) return
      const metadata = toolMetadata(input.tool, input.args, toolFailed(output) ? 'failed' : 'completed')
      return enqueue(directory, {
        type: 'commando.activity.completed',
        properties: { sessionID: sessionId, activityId: boundedText(input.callID, 200), ...metadata },
      })
    } catch {
      // Status reporting must never interrupt OpenCode.
    }
  },
  'experimental.text.complete': (input, output) => {
    try {
      const sessionId = boundedText(input.sessionID, 200)
      if (!sessionId || activeSessionId !== sessionId || childSessionIds.has(sessionId)) return
      const finalMessage = boundedMessage(output.text, 2000)
      if (finalMessage) remember(finalMessages, sessionId, finalMessage)
    } catch {
      // Status reporting must never interrupt OpenCode.
    }
  },
})
`
}

// Codex has no JSON config and Commando ships no TOML parser, so the `notify`
// key is merged by line surgery: only the managed block is ever rewritten, every
// other line keeps its exact text and position, and the block records any
// notifier it wrapped so reruns stay idempotent.
const CODEX_NOTIFY_MARKER = '# commando:codex-notify v1'
const CODEX_NOTIFY_MARKER_LINE = /^[ \t]*# commando:codex-notify v1(?:[ \t]+wrapped=(.*?))?[ \t]*$/
const CODEX_NOTIFY_KEY = /^[ \t]*(?:notify|"notify"|'notify')[ \t]*=/

type TomlScanState = { multiline: string | null; depth: number }

type CodexNotifySpan = {
  start: number
  end: number
  value: string
}

export type CodexNotifyMerge = {
  content: string
  changed: boolean
  forwardTo: string[] | null
  warning: string | null
}

function skipTomlString(line: string, index: number, quote: string): number {
  let cursor = index + 1
  while (cursor < line.length) {
    if (quote === '"' && line[cursor] === '\\') {
      cursor += 2
      continue
    }
    if (line[cursor] === quote) return cursor + 1
    cursor += 1
  }
  return line.length
}

function consumeTomlLine(line: string, state: TomlScanState): TomlScanState {
  let { multiline, depth } = state
  let cursor = 0
  while (cursor < line.length) {
    if (multiline !== null) {
      const close = line.indexOf(multiline, cursor)
      if (close === -1) return { multiline, depth }
      cursor = close + multiline.length
      multiline = null
      continue
    }
    if (line.startsWith('"""', cursor) || line.startsWith("'''", cursor)) {
      multiline = line.slice(cursor, cursor + 3)
      cursor += 3
      continue
    }
    const character = line[cursor]
    if (character === '#') return { multiline, depth }
    if (character === '"' || character === "'") {
      cursor = skipTomlString(line, cursor, character)
      continue
    }
    if (character === '[') depth += 1
    else if (character === ']') depth = Math.max(0, depth - 1)
    cursor += 1
  }
  return { multiline, depth }
}

// Scans the document's top-level region (everything before the first table
// header) for a `notify` assignment, following its value across continuation
// lines. A `notify` inside a table is deliberately invisible here.
function scanTopLevelNotify(lines: string[]): {
  end: number
  notify: CodexNotifySpan | null
  unterminated: boolean
} {
  let state: TomlScanState = { multiline: null, depth: 0 }
  let notify: CodexNotifySpan | null = null
  let start: number | null = null
  let end = lines.length
  for (const [index, line] of lines.entries()) {
    if (state.multiline === null && state.depth === 0) {
      if (line.trim().startsWith('[')) {
        end = index
        break
      }
      if (notify === null && start === null && CODEX_NOTIFY_KEY.test(line)) start = index
    }
    state = consumeTomlLine(line, state)
    if (start !== null && state.multiline === null && state.depth === 0) {
      const text = lines.slice(start, index + 1).join('\n')
      notify = { start, end: index, value: text.slice(text.indexOf('=') + 1) }
      start = null
    }
  }
  return { end, notify, unterminated: start !== null }
}

function unescapeTomlBasicString(value: string): string | null {
  let text = ''
  let cursor = 0
  while (cursor < value.length) {
    const character = value[cursor]
    if (character !== '\\') {
      text += character
      cursor += 1
      continue
    }
    const escape = value[cursor + 1]
    const replacements: Record<string, string> = {
      '"': '"',
      '\\': '\\',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
    }
    if (escape === undefined || replacements[escape] === undefined) return null
    text += replacements[escape]
    cursor += 2
  }
  return text
}

// Reads a plain array of quoted strings. Anything richer (nested arrays, inline
// tables, numbers) yields null so the caller leaves the user's line alone.
function parseNotifyArgv(value: string): string[] | null {
  const open = value.indexOf('[')
  if (open === -1) return null
  const argv: string[] = []
  let cursor = open + 1
  let expectsValue = true
  while (cursor < value.length) {
    const character = value[cursor]
    if (character === ']') {
      return /^\s*(?:#[^\n]*)?\s*$/.test(value.slice(cursor + 1)) ? argv : null
    }
    if (/\s/.test(character)) {
      cursor += 1
      continue
    }
    if (character === '#') {
      const newline = value.indexOf('\n', cursor)
      if (newline === -1) return null
      cursor = newline + 1
      continue
    }
    if (character === ',') {
      if (expectsValue) return null
      expectsValue = true
      cursor += 1
      continue
    }
    if (!expectsValue || (character !== '"' && character !== "'")) return null
    if (value.startsWith('"""', cursor) || value.startsWith("'''", cursor)) return null
    const end = skipTomlString(value, cursor, character)
    if (end > value.length || value[end - 1] !== character) return null
    const raw = value.slice(cursor + 1, end - 1)
    const entry = character === '"' ? unescapeTomlBasicString(raw) : raw
    if (entry === null) return null
    argv.push(entry)
    expectsValue = false
    cursor = end
  }
  return null
}

function codexNotifyBlock(bridgePath: string, forwardTo: readonly string[] | null): string[] {
  return [
    forwardTo ? `${CODEX_NOTIFY_MARKER} wrapped=${JSON.stringify(forwardTo)}` : CODEX_NOTIFY_MARKER,
    `notify = ["node", ${JSON.stringify(bridgePath)}]`,
  ]
}

function wrappedFromMarker(line: string | undefined): {
  managed: boolean
  forwardTo: string[] | null
} {
  const match = line === undefined ? null : CODEX_NOTIFY_MARKER_LINE.exec(line)
  if (!match) return { managed: false, forwardTo: null }
  if (match[1] === undefined) return { managed: true, forwardTo: null }
  try {
    const parsed: unknown = JSON.parse(match[1])
    const valid = Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((entry) => typeof entry === 'string')
    return { managed: true, forwardTo: valid ? (parsed as string[]) : null }
  } catch {
    return { managed: true, forwardTo: null }
  }
}

export function mergeCodexNotify(content: string, bridgePath: string): CodexNotifyMerge {
  const body = content.endsWith('\n') ? content.slice(0, -1) : content
  const lines = body.length ? body.split('\n') : []
  const { end, notify, unterminated } = scanTopLevelNotify(lines)
  const untouched = (warning: string): CodexNotifyMerge => ({
    content,
    changed: false,
    forwardTo: null,
    warning,
  })

  if (unterminated) {
    return untouched('its top-level notify value could not be read, so Commando left the file alone')
  }

  let next: string[]
  let forwardTo: string[] | null = null
  if (notify === null) {
    const block = codexNotifyBlock(bridgePath, null)
    if (end > 0 && lines[end - 1].trim().length > 0) block.unshift('')
    if (end < lines.length && lines[end].trim().length > 0) block.push('')
    next = [...lines.slice(0, end), ...block, ...lines.slice(end)]
  } else {
    const marker = wrappedFromMarker(lines[notify.start - 1])
    const argv = parseNotifyArgv(notify.value)
    const ownsArgv = argv !== null &&
      argv.some((entry) => entry === bridgePath || entry.endsWith(`/${CODEX_BRIDGE_FILENAME}`))
    if (!marker.managed && !ownsArgv) {
      if (argv === null) {
        return untouched(
          'it already sets a top-level notify that Commando cannot safely rewrite, so the file was left alone',
        )
      }
      forwardTo = argv.length ? argv : null
    } else {
      // A hand-edited notify that no longer points at the bridge is the newer
      // intent, so wrap that instead of whatever the marker remembered.
      forwardTo = argv !== null && argv.length > 0 && !ownsArgv ? argv : marker.forwardTo
    }
    const start = marker.managed ? notify.start - 1 : notify.start
    next = [
      ...lines.slice(0, start),
      ...codexNotifyBlock(bridgePath, forwardTo),
      ...lines.slice(notify.end + 1),
    ]
  }

  const merged = next.length ? `${next.join('\n')}\n` : ''
  return { content: merged, changed: merged !== content, forwardTo, warning: null }
}

function isInstalledClaudeHook(value: unknown, bridgePath: string): boolean {
  if (!isObject(value) || value.type !== 'command' || value.command !== 'node') return false
  if (!Array.isArray(value.args)) return false
  return value.args.includes(CLAUDE_HOOK_MARKER) || value.args[0] === bridgePath
}

function removeInstalledClaudeHooks(entry: unknown, bridgePath: string): unknown | null {
  if (!isObject(entry) || !Array.isArray(entry.hooks)) return entry
  const hooks = entry.hooks.filter((hook) => !isInstalledClaudeHook(hook, bridgePath))
  if (hooks.length === entry.hooks.length) return entry
  if (hooks.length === 0 && Object.keys(entry).every((key) => key === 'hooks' || key === 'matcher')) {
    return null
  }
  return { ...entry, hooks }
}

function installedClaudeBridgePaths(settings: JsonObject): Set<string> {
  const paths = new Set<string>()
  if (!isObject(settings.hooks)) return paths
  for (const configured of Object.values(settings.hooks)) {
    if (!Array.isArray(configured)) continue
    for (const entry of configured) {
      if (!isObject(entry) || !Array.isArray(entry.hooks)) continue
      for (const hook of entry.hooks) {
        if (!isObject(hook) || hook.command !== 'node' || !Array.isArray(hook.args)) continue
        if (!hook.args.includes(CLAUDE_HOOK_MARKER)) continue
        const [path] = hook.args
        if (typeof path === 'string') paths.add(resolve(path))
      }
    }
  }
  return paths
}

function installedCodexBridgePaths(content: string): Set<string> {
  const body = content.endsWith('\n') ? content.slice(0, -1) : content
  const lines = body.length ? body.split('\n') : []
  const { notify, unterminated } = scanTopLevelNotify(lines)
  if (unterminated || notify === null) return new Set()
  const argv = parseNotifyArgv(notify.value)
  if (argv === null) return new Set()
  // Only an argument that names the generated bridge is ours to repair. A notify the operator
  // wrote themselves stays theirs, even under a marker they left behind.
  return new Set(
    argv
      .filter((entry) => entry.endsWith(`/${CODEX_BRIDGE_FILENAME}`))
      .map((entry) => resolve(entry)),
  )
}

// Muse runs a hook's command through the shell; it does not support Claude's argv form.
function museHookCommand(bridgePath: string): string {
  return `node '${bridgePath.replaceAll("'", `'"'"'`)}' ${CLAUDE_HOOK_MARKER}`
}

function museHookBridgePath(command: unknown): string | null {
  if (typeof command !== 'string') return null
  const match = /^node '((?:[^']|'"'"')*)' --commando-agent-status-hook$/.exec(command)
  return match ? match[1]!.replaceAll(`'"'"'`, "'") : null
}

function isInstalledMuseHook(value: unknown): boolean {
  return isObject(value) && value.type === 'command' && museHookBridgePath(value.command) !== null
}

function installedMuseBridgePaths(settings: JsonObject): Set<string> {
  const paths = new Set<string>()
  if (!isObject(settings.hooks)) return paths
  for (const configured of Object.values(settings.hooks)) {
    if (!Array.isArray(configured)) continue
    for (const entry of configured) {
      if (!isObject(entry) || !Array.isArray(entry.hooks)) continue
      for (const hook of entry.hooks) {
        const path = isObject(hook) && hook.type === 'command' ? museHookBridgePath(hook.command) : null
        if (path) paths.add(resolve(path))
      }
    }
  }
  return paths
}

function mergeMuseHooks(settings: JsonObject, bridgePath: string): JsonObject {
  if (settings.hooks !== undefined && !isObject(settings.hooks)) {
    throw new Error('Muse settings "hooks" must be an object')
  }
  const hooks: JsonObject = settings.hooks ?? {}
  for (const event of MUSE_HOOK_EVENTS) {
    const configured = hooks[event]
    if (configured !== undefined && !Array.isArray(configured)) {
      throw new Error(`Muse settings hook "${event}" must be an array`)
    }
    const entries = (configured ?? []).map((entry: unknown) => {
      if (!isObject(entry) || !Array.isArray(entry.hooks)) return entry
      const kept = entry.hooks.filter((hook) => !isInstalledMuseHook(hook))
      if (kept.length === entry.hooks.length) return entry
      if (kept.length === 0 && Object.keys(entry).every((key) => key === 'hooks' || key === 'matcher')) return null
      return { ...entry, hooks: kept }
    }).filter((entry: unknown) => entry !== null)
    entries.push({ matcher: '', hooks: [{ type: 'command', command: museHookCommand(bridgePath) }] })
    hooks[event] = entries
  }
  // Muse refuses a settings file without its schema version.
  return { schema_version: 1, ...settings, hooks }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function isReadableFile(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function mergeClaudeHooks(settings: JsonObject, bridgePath: string): JsonObject {
  if (settings.hooks !== undefined && !isObject(settings.hooks)) {
    throw new Error('Claude settings "hooks" must be an object')
  }
  const hooks: JsonObject = settings.hooks ?? {}

  for (const event of CLAUDE_HOOK_EVENTS) {
    const configured = hooks[event]
    if (configured !== undefined && !Array.isArray(configured)) {
      throw new Error(`Claude settings hook "${event}" must be an array`)
    }
    const entries = (configured ?? [])
      .map((entry) => removeInstalledClaudeHooks(entry, bridgePath))
      .filter((entry) => entry !== null)
    entries.push({
      matcher: '',
      hooks: [{
        type: 'command',
        command: 'node',
        args: [bridgePath, CLAUDE_HOOK_MARKER],
      }],
    })
    hooks[event] = entries
  }

  settings.hooks = hooks
  return settings
}

async function readClaudeSettings(path: string): Promise<{ mode: number; settings: JsonObject }> {
  const mode = await existingFileMode(path, 0o600)
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown
    if (!isObject(parsed)) throw new Error(`${path} must contain a JSON object`)
    return { mode, settings: parsed }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { mode, settings: {} }
    }
    if (error instanceof SyntaxError) {
      throw new Error(`${path} contains invalid JSON`, { cause: error })
    }
    throw error
  }
}

function isWithin(directory: string, path: string): boolean {
  const offset = relative(directory, path)
  return offset !== '' && !offset.startsWith('..') && !isAbsolute(offset)
}

async function readCodexConfig(path: string): Promise<{ mode: number; content: string }> {
  const mode = await existingFileMode(path, 0o600)
  try {
    return { mode, content: await readFile(path, 'utf8') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { mode, content: '' }
    throw error
  }
}

function cursorCommand(bridgePath: string, event?: string): string {
  const quote = (value: string): string => "'" + value.replace(/'/g, "'\\''") + "'"
  return `node ${quote(bridgePath)} ${CURSOR_HOOK_MARKER}${event ? ` ${event}` : ''}`
}

function installedCursorBridgePaths(settings: JsonObject): Set<string> {
  const paths = new Set<string>()
  if (!isObject(settings.hooks)) return paths
  for (const entries of Object.values(settings.hooks)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (!isObject(entry) || typeof entry.command !== 'string') continue
      // Only the exact managed shell shape is ours, including paths with quotes.
      const match = /^node '((?:[^']|'\\'')+)' --commando-cursor-status-hook(?: [A-Za-z]+)?$/.exec(entry.command)
      if (match) paths.add(resolve(match[1].replace(/'\\''/g, "'")))
    }
  }
  return paths
}

function mergeCursorHooks(settings: JsonObject, bridgePath: string, repair = false): JsonObject {
  if (settings.version !== undefined && settings.version !== 1) throw new Error('Cursor hooks version must be 1')
  if (settings.hooks !== undefined && !isObject(settings.hooks)) throw new Error('Cursor hooks must be an object')
  const hooks: JsonObject = { ...(settings.hooks as JsonObject | undefined) }
  for (const event of CURSOR_HOOK_EVENTS) {
    const existing = hooks[event]
    if (existing !== undefined && !Array.isArray(existing)) throw new Error(`Cursor hook "${event}" must be an array`)
    const entries = (existing as unknown[] | undefined) ?? []
    const managedEntry = (entry: unknown): entry is JsonObject => isObject(entry) && installedCursorBridgePaths({ hooks: { [event]: [entry] } }).size > 0
    const command = cursorCommand(bridgePath, event)
    const managed = entries.find(managedEntry)
    if (repair && !managed) continue
    hooks[event] = [...entries.filter((entry) => !managedEntry(entry)),
      { ...(isObject(managed) ? managed : {}), command }]
  }
  return { ...settings, version: 1, hooks }
}

async function assertBoundedPath(home: string, path: string): Promise<void> {
  if (!isWithin(home, path)) throw new Error(`${path} must be inside the installer home`)
  let current = path
  while (true) {
    try {
      const metadata = await lstat(current)
      if (metadata.isSymbolicLink()) throw new Error(`${current} must not be a symbolic link`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (current === home) break
    current = dirname(current)
  }
}

export class AgentHookInstaller {
  readonly paths: Omit<AgentHookInstallResult, 'codexNotifyWarning' | 'museHooksInstalled' | 'museHooksWarning'>
  private readonly home: string

  constructor(options: AgentHookInstallerOptions = {}) {
    const home = options.home ?? process.env.HOME
    if (!home) throw new Error('HOME is required to install agent hooks')
    const resolvedHome = resolve(home)
    // Profile variables inherited from another HOME (an isolated test daemon, a
    // sandboxed install) must not redirect writes into that other home's config.
    const inherited = (value: string | undefined): string | undefined =>
      options.home === undefined && value !== undefined
        && (value.trim().length === 0 || isWithin(resolvedHome, resolve(value)))
        ? value
        : undefined
    const configuredClaudeDirectory = inherited(process.env.CLAUDE_CONFIG_DIR)
    if (configuredClaudeDirectory !== undefined && configuredClaudeDirectory.trim().length === 0) {
      throw new Error('CLAUDE_CONFIG_DIR must not be empty')
    }
    this.home = resolvedHome
    const configuredXdgConfig = inherited(process.env.XDG_CONFIG_HOME)?.trim() || undefined
    const configuredCodexHome = inherited(process.env.CODEX_HOME)
    if (configuredCodexHome !== undefined && configuredCodexHome.trim().length === 0) {
      throw new Error('CODEX_HOME must not be empty')
    }
    const configuredTokenPath = options.tokenPath ?? inherited(process.env[AGENT_HOOK_TOKEN_PATH_ENV])
    this.paths = {
      cursorBridgePath: resolve(options.cursorBridgePath ?? resolve(resolvedHome, '.commando', 'hooks', CURSOR_BRIDGE_FILENAME)),
      // Verified native hook loader uses homedir/.cursor, not the CLI config overrides.
      cursorHooksPath: resolve(options.cursorHooksPath ?? resolve(resolvedHome, '.cursor', 'hooks.json')),
      tokenPath: resolve(
        configuredTokenPath
          ?? resolve(resolvedHome, '.commando', 'agent-hook-token'),
      ),
      claudeBridgePath: resolve(
        options.claudeBridgePath
          ?? resolve(resolvedHome, '.commando', 'hooks', CLAUDE_BRIDGE_FILENAME),
      ),
      claudeSettingsPath: resolve(
        options.claudeSettingsPath
          ?? (configuredClaudeDirectory
            ? resolve(configuredClaudeDirectory, 'settings.json')
            : resolve(resolvedHome, '.claude', 'settings.json')),
      ),
      codexBridgePath: resolve(
        options.codexBridgePath
          ?? resolve(resolvedHome, '.commando', 'hooks', CODEX_BRIDGE_FILENAME),
      ),
      codexConfigPath: resolve(
        options.codexConfigPath
          ?? (configuredCodexHome
            ? resolve(configuredCodexHome, 'config.toml')
            : resolve(resolvedHome, '.codex', 'config.toml')),
      ),
      museBridgePath: resolve(options.museBridgePath ?? resolve(resolvedHome, '.commando', 'hooks', MUSE_BRIDGE_FILENAME)),
      // Muse keeps settings in $XDG_CONFIG_HOME/muse, else ~/.config/muse.
      museSettingsPath: resolve(options.museSettingsPath ?? resolve(configuredXdgConfig ?? resolve(resolvedHome, '.config'), 'muse', 'settings.json')),
      openCodePluginPath: resolve(
        options.openCodePluginPath
          ?? resolve(resolvedHome, '.config', 'opencode', 'plugins', OPENCODE_PLUGIN_FILENAME),
      ),
      prMarkerCliPath: resolve(
        options.prMarkerCliPath
          ?? resolve(resolvedHome, '.commando', 'hooks', PR_MARKER_CLI_FILENAME),
      ),
      agentsCliPath: resolve(options.agentsCliPath ?? resolve(resolvedHome, '.commando', 'hooks', AGENTS_CLI_FILENAME)),
      chatCliPath: resolve(options.chatCliPath ?? resolve(resolvedHome, '.commando', 'hooks', CHAT_CLI_FILENAME)),
      simCliPath: resolve(
        options.simCliPath ?? resolve(resolvedHome, '.commando', 'hooks', SIM_CLI_FILENAME),
      ),
      deviceCliPath: resolve(options.deviceCliPath ?? resolve(resolvedHome, '.commando', 'hooks', DEVICE_CLI_FILENAME)),
      boardCliPath: resolve(options.boardCliPath ?? resolve(resolvedHome, '.commando', 'hooks', BOARD_CLI_FILENAME)),
      cronCliPath: resolve(options.cronCliPath ?? resolve(resolvedHome, '.commando', 'hooks', CRON_CLI_FILENAME)),
      sessionBriefCliPath: resolve(
        options.sessionBriefCliPath
          ?? resolve(resolvedHome, '.commando', 'hooks', SESSION_BRIEF_CLI_FILENAME),
      ),
    }
  }

  /**
   * Bridge paths already written into the Claude settings by a previous install that no
   * longer resolve to a usable bridge. A settings file with no Commando hooks yields an
   * empty list: staleness is only about repairing our own entries, never about opting a
   * profile in.
   */
  async staleClaudeBridgePaths(): Promise<string[]> {
    // A profile outside this home belongs to someone else: a daemon running with an overridden
    // HOME (tests, sandboxes) must never rewrite the developer's real settings to point at its
    // own bridge. Such a profile is repaired by installing from its own home instead.
    if (!isWithin(this.home, this.paths.claudeSettingsPath)) return []
    const { settings } = await readClaudeSettings(this.paths.claudeSettingsPath)
    const installed = installedClaudeBridgePaths(settings)
    if (installed.size === 0) return []
    const stale: string[] = []
    for (const path of installed) {
      if (path !== this.paths.claudeBridgePath || !(await isReadableFile(path))) stale.push(path)
    }
    return stale.sort()
  }

  /**
   * The Codex `notify` bridge recorded in config.toml when it no longer resolves to a usable
   * bridge. A config without a Commando notify yields an empty list.
   */
  async staleCodexBridgePaths(): Promise<string[]> {
    if (!isWithin(this.home, this.paths.codexConfigPath)) return []
    const { content } = await readCodexConfig(this.paths.codexConfigPath)
    const stale: string[] = []
    for (const path of installedCodexBridgePaths(content)) {
      if (path !== this.paths.codexBridgePath || !(await isReadableFile(path))) stale.push(path)
    }
    return stale.sort()
  }

  /** Bridge paths in the Muse settings that no longer resolve to the usable bridge. */
  async staleMuseBridgePaths(): Promise<string[]> {
    if (!isWithin(this.home, this.paths.museSettingsPath)) return []
    const { settings } = await readClaudeSettings(this.paths.museSettingsPath)
    const stale: string[] = []
    for (const path of installedMuseBridgePaths(settings)) {
      if (path !== this.paths.museBridgePath || !(await isReadableFile(path))) stale.push(path)
    }
    return stale.sort()
  }

  async install(): Promise<AgentHookInstallResult> {
    // Validate before changing any profile. Malformed Cursor configuration is left intact.
    await this.validateCursorInstall()
    const { museSettingsPath, ...required } = this.paths
    for (const path of Object.values(required)) await assertBoundedPath(this.home, path)
    // A Muse config Commando can't safely update (a symlink, invalid JSON) skips Muse, not every agent.
    let museInstalled = false
    let museHooksWarning: string | undefined
    try {
      if (await isDirectory(dirname(museSettingsPath))) {
        await assertBoundedPath(this.home, museSettingsPath)
        mergeMuseHooks((await readClaudeSettings(museSettingsPath)).settings, this.paths.museBridgePath)
        museInstalled = true
      }
    } catch (error) {
      museHooksWarning = `${museSettingsPath}: ${error instanceof Error ? error.message : String(error)}`
    }
    await this.installGeneratedScripts({ claude: true, openCode: true, muse: museInstalled })
    await this.installCursorHooks()
    const codexNotifyWarning = await this.installCodexNotify()
    await this.installClaudeHooks()
    if (museInstalled) await this.installMuseHooks()
    return {
      ...this.paths,
      museHooksInstalled: museInstalled,
      ...(museHooksWarning ? { museHooksWarning } : {}),
      ...(codexNotifyWarning ? { codexNotifyWarning } : {}),
    }
  }

  /**
   * Rewrite hooks that point at a bridge which has moved or disappeared. Each provider is
   * repaired only when its own recorded bridge is stale, so a broken Claude profile never
   * makes Commando take over a Codex notify it does not already manage.
   */
  async repair(): Promise<AgentHookRepairResult> {
    const warnings: string[] = []
    const discover = async (provider: string, find: () => Promise<string[]>, paths: string[]): Promise<string[]> => {
      try {
        const stale = await find()
        if (stale.length > 0) for (const path of paths) await assertBoundedPath(this.home, path)
        return stale
      } catch (error) {
        warnings.push(`${provider}: ${error instanceof SyntaxError ? 'Invalid JSON configuration' : error instanceof Error ? error.message : 'Unable to inspect hook configuration'}`)
        return []
      }
    }
    const staleClaude = await discover('Claude', () => this.staleClaudeBridgePaths(), [this.paths.claudeBridgePath, this.paths.claudeSettingsPath])
    const staleCodex = await discover('Codex', () => this.staleCodexBridgePaths(), [this.paths.codexBridgePath, this.paths.codexConfigPath])
    const staleMuse = await discover('Muse', () => this.staleMuseBridgePaths(), [this.paths.museBridgePath, this.paths.museSettingsPath])
    const staleCursor = await discover('Cursor', async () => {
      const stale = await this.staleCursorBridgePaths()
      if (stale.length > 0) await this.validateCursorInstall()
      return stale
    }, [this.paths.cursorBridgePath, this.paths.cursorHooksPath])
    const staleBridgePaths = [...new Set([...staleClaude, ...staleCodex, ...staleCursor, ...staleMuse])].sort()
    if (staleBridgePaths.length === 0) return { repaired: false, staleBridgePaths, ...(warnings.length ? { warnings } : {}) }
    for (const path of [this.paths.tokenPath, this.paths.boardCliPath, this.paths.sessionBriefCliPath, this.paths.simCliPath, this.paths.deviceCliPath, this.paths.chatCliPath, this.paths.cronCliPath, this.paths.agentsCliPath, this.paths.prMarkerCliPath]) await assertBoundedPath(this.home, path)
    await this.installGeneratedScripts({ claude: staleClaude.length > 0, openCode: false, muse: staleMuse.length > 0 })
    if (staleCursor.length > 0) await this.installCursorHooks(true)
    if (staleCodex.length > 0) await this.installCodexNotify()
    if (staleClaude.length > 0) await this.installClaudeHooks()
    if (staleMuse.length > 0) await this.installMuseHooks()
    return { repaired: true, staleBridgePaths, ...(warnings.length ? { warnings } : {}) }
  }

  async staleCursorBridgePaths(): Promise<string[]> {
    if (!isWithin(this.home, this.paths.cursorHooksPath)) return []
    await assertBoundedPath(this.home, this.paths.cursorHooksPath)
    const { settings } = await readClaudeSettings(this.paths.cursorHooksPath)
    const stale: string[] = []
    for (const path of installedCursorBridgePaths(settings)) {
      if (path !== this.paths.cursorBridgePath || !(await isReadableFile(path))) stale.push(path)
    }
    return stale.sort()
  }

  private async validateCursorInstall(): Promise<void> {
    for (const path of [this.paths.cursorHooksPath, this.paths.cursorBridgePath, this.paths.tokenPath]) await assertBoundedPath(this.home, path)
    const { settings } = await readClaudeSettings(this.paths.cursorHooksPath)
    mergeCursorHooks(settings, this.paths.cursorBridgePath)
  }

  private async installCursorHooks(repair = false): Promise<void> {
    const { settings, mode } = await readClaudeSettings(this.paths.cursorHooksPath)
    const instructions = agentIntegrationInstructions(this.paths.prMarkerCliPath, this.paths.sessionBriefCliPath, this.paths.simCliPath, this.paths.chatCliPath, this.paths.deviceCliPath, this.paths.boardCliPath)
    await writeAtomically(this.paths.cursorBridgePath, generatedCursorBridge(this.paths.tokenPath, instructions, CHAT_IMAGE_INSTRUCTIONS), 0o600)
    await writeAtomically(this.paths.cursorHooksPath, `${JSON.stringify(mergeCursorHooks(settings, this.paths.cursorBridgePath, repair), null, 2)}\n`, mode)
    // Explicit install upgrades the healthy managed Claude bridge as well. Repair
    // of unrelated provider paths never enables native Cursor hooks.
  }

  private async installGeneratedScripts(
    providers = { claude: true, openCode: true, muse: true },
  ): Promise<void> {
    const instructions = agentIntegrationInstructions(this.paths.prMarkerCliPath, this.paths.sessionBriefCliPath, this.paths.simCliPath, this.paths.chatCliPath, this.paths.deviceCliPath, this.paths.boardCliPath)
    await new AgentHookTokenStore({ path: this.paths.tokenPath }).loadOrCreate()
    if (providers.claude) {
      await mkdir(dirname(this.paths.claudeBridgePath), { recursive: true, mode: 0o700 })
      await chmod(dirname(this.paths.claudeBridgePath), 0o700)
      await writeAtomically(
        this.paths.claudeBridgePath,
        generatedClaudeBridge(this.paths.tokenPath, instructions),
        0o600,
      )
    }
    if (providers.muse) {
      await mkdir(dirname(this.paths.museBridgePath), { recursive: true, mode: 0o700 })
      await chmod(dirname(this.paths.museBridgePath), 0o700)
      await writeAtomically(this.paths.museBridgePath, generatedClaudeBridge(this.paths.tokenPath, instructions, 'muse'), 0o600)
    }
    if (providers.openCode) {
      await writeAtomically(
        this.paths.openCodePluginPath,
        generatedOpenCodePlugin(this.paths.tokenPath, instructions),
        0o600,
      )
    }
    await writeAtomically(
      this.paths.sessionBriefCliPath,
      generatedSessionBriefCli(this.paths.tokenPath),
      0o700,
    )
    const boardCli = (await readFile(new URL('../scripts/commando-board', import.meta.url), 'utf8'))
      .replace('`${homedir()}/.commando/agent-hook-token`', JSON.stringify(this.paths.tokenPath))
    await writeAtomically(this.paths.boardCliPath, boardCli, 0o700)
    await writeAtomically(this.paths.chatCliPath, generatedChatCli(this.paths.tokenPath), 0o700)
    const cronCli = (await readFile(new URL('../scripts/commando-cron.mjs', import.meta.url), 'utf8'))
      .replace('`${homedir()}/.commando/agent-hook-token`', JSON.stringify(this.paths.tokenPath))
    await writeAtomically(this.paths.cronCliPath, cronCli, 0o700)
    await writeAtomically(this.paths.agentsCliPath, generatedAgentsCli(this.paths.tokenPath), 0o700)
    await writeAtomically(this.paths.simCliPath, generatedSimCli(this.paths.tokenPath), 0o700)
    await writeAtomically(this.paths.deviceCliPath, generatedDeviceCli(this.paths.tokenPath), 0o700)
    await writeAtomically(
      this.paths.prMarkerCliPath,
      generatedPrMarkerCli(this.paths.tokenPath),
      0o700,
    )
  }

  private async installClaudeHooks(): Promise<void> {
    const { mode, settings } = await readClaudeSettings(this.paths.claudeSettingsPath)
    const merged = mergeClaudeHooks(settings, this.paths.claudeBridgePath)
    await writeAtomically(
      this.paths.claudeSettingsPath,
      `${JSON.stringify(merged, null, 2)}\n`,
      mode,
    )
  }

  private async installMuseHooks(): Promise<void> {
    const { mode, settings } = await readClaudeSettings(this.paths.museSettingsPath)
    const merged = mergeMuseHooks(settings, this.paths.museBridgePath)
    await writeAtomically(this.paths.museSettingsPath, `${JSON.stringify(merged, null, 2)}\n`, mode)
  }

  // Codex only learns about the bridge through `notify`, so the script is
  // written after the merge decided which notifier (if any) it must chain to.
  private async installCodexNotify(): Promise<string | null> {
    const existing = await readCodexConfig(this.paths.codexConfigPath)
    const merged = mergeCodexNotify(existing.content, this.paths.codexBridgePath)
    await writeAtomically(
      this.paths.codexBridgePath,
      generatedCodexBridge(this.paths.tokenPath, merged.forwardTo),
      0o600,
    )
    if (merged.changed) {
      await writeAtomically(this.paths.codexConfigPath, merged.content, existing.mode)
    }
    return merged.warning === null ? null : `${this.paths.codexConfigPath}: ${merged.warning}`
  }
}

export async function installAgentStatusHooks(
  options: AgentHookInstallerOptions = {},
): Promise<AgentHookInstallResult> {
  return new AgentHookInstaller(options).install()
}

/**
 * Repair the Claude hooks and the Codex notify when they point at a bridge which has moved or
 * disappeared — a test run or a stale profile can leave every hook throwing MODULE_NOT_FOUND in
 * each new session. Only profiles inside this home that already carry Commando hooks are
 * touched, and an unchanged profile is left alone.
 */
export async function repairAgentStatusHooks(
  options: AgentHookInstallerOptions = {},
): Promise<AgentHookRepairResult> {
  return new AgentHookInstaller(options).repair()
}
