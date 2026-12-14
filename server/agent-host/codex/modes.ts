import type { ChatSessionPermissionMode } from '../../../shared/agent-chat.js'
import { list, record, string, type ApprovalPolicy, type ApprovalsReviewer, type CollaborationMode, type SandboxMode, type SandboxPolicy } from './protocol.js'

export interface CodexPermissions {
  approvalPolicy: ApprovalPolicy
  approvalsReviewer: ApprovalsReviewer
  sandbox: SandboxMode
  sandboxPolicy: SandboxPolicy
}

const workspaceWrite = (cwd: string): SandboxPolicy => ({
  type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false,
  excludeTmpdirEnvVar: false, excludeSlashTmp: false,
})

/**
 * What each permission mode asks of Codex. Codex has no separate "ask before edits" policy: both
 * default and acceptEdits mean on-request/workspace-write, so workspace edits and sandboxed commands
 * run and escalation asks. Only default is offered in the Codex picker.
 * - plan runs Codex's native plan mode (see `codexCollaborationMode`) and keeps a read-only sandbox
 *   as a safety net, so nothing changes even if Codex strays from planning.
 * - auto sends escalation requests to Codex's auto-review subagent instead of the user, as Claude's
 *   auto mode lets a classifier approve. It weighs each request's risk and refuses the dangerous ones.
 */
export function codexPermissions(mode: ChatSessionPermissionMode, cwd: string): CodexPermissions {
  if (mode === 'bypassPermissions') return { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } }
  if (mode === 'plan') return { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
  if (mode === 'auto') return { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write', sandboxPolicy: workspaceWrite(cwd) }
  if (mode !== 'default' && mode !== 'acceptEdits') throw new Error(`Codex does not support permission mode ${mode}`)
  return { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write', sandboxPolicy: workspaceWrite(cwd) }
}

/**
 * The collaboration mode a turn runs in. In plan mode Codex researches, then ends its turn with a
 * plan item, which the chat shows as a plan card to implement or refine. Codex keeps a thread's last
 * mode, so every turn names one: leaving plan mode must switch the thread back. Null instructions
 * take the mode's built-in ones.
 */
export function codexCollaborationMode(plan: boolean, model: string, effort: string | null | undefined): CollaborationMode {
  return { mode: plan ? 'plan' : 'default', settings: { model, reasoning_effort: effort ?? null, developer_instructions: null } }
}

/**
 * The Codex TUI's flags for a mode. `--approve-for-me` is the TUI's auto-review switch; it implies
 * workspace-write and can't be combined with `--ask-for-approval` or `--sandbox`. The TUI has no flag
 * for plan mode, so a plan-mode chat opens it read-only.
 */
export function codexTuiPermissionFlags(mode: ChatSessionPermissionMode, cwd: string): string[] {
  const permissions = codexPermissions(mode, cwd)
  return permissions.approvalsReviewer === 'auto_review'
    ? ['--approve-for-me']
    : ['--ask-for-approval', permissions.approvalPolicy, '--sandbox', permissions.sandbox]
}

const MAX_ACTION = 300
const clip = (value: string) => value.length > MAX_ACTION ? `${value.slice(0, MAX_ACTION - 1)}…` : value
/** `/bin/zsh -lc 'git status'` reads as `git status`, as the command it wraps. */
function unwrapShell(command: string): string {
  return /^\/bin\/(?:ba|z)?sh -lc '([^']*)'$/s.exec(command)?.[1] ?? command
}

/** What an auto-review weighs, in a few words. */
export function autoReviewAction(value: unknown): string {
  const action = record(value)
  switch (action.type) {
    case 'command': return clip(unwrapShell(string(action.command) ?? 'a command'))
    case 'execve': return clip([string(action.program), ...list(action.argv).slice(1).flatMap((arg) => string(arg) ?? [])].filter(Boolean).join(' ') || 'a command')
    case 'writeStdin': return 'input to a running command'
    case 'applyPatch': {
      const files = list(action.files).flatMap((file) => string(file) ?? [])
      return files.length === 1 ? `an edit to ${clip(files[0]!)}` : `edits to ${files.length} files`
    }
    case 'networkAccess': return `network access to ${clip(string(action.host) ?? string(action.target) ?? 'a host')}`
    case 'mcpToolCall': return clip(`${string(action.server) ?? 'MCP'} · ${string(action.toolTitle) ?? string(action.toolName) ?? 'tool'}`)
    case 'requestPermissions': return string(action.reason) ? `extra permissions: ${clip(action.reason as string)}` : 'extra permissions'
    default: return 'an action'
  }
}

export interface CodexAutoReviewNotice {
  id: string
  level: 'info' | 'error'
  text: string
  /** The review is still deciding; its completion replaces this notice. */
  running: boolean
}

const OUTCOMES: Record<string, { verb: string; level: 'info' | 'error' }> = {
  approved: { verb: 'approved', level: 'info' },
  denied: { verb: 'blocked', level: 'error' },
  timedOut: { verb: 'timed out on', level: 'error' },
  aborted: { verb: 'stopped reviewing', level: 'info' },
}

/**
 * Auto-review progress as a compact notice: Claude's auto mode shows no decisions of its own, and
 * Codex's reviewer can take seconds, so the chat says what it is checking and what it decided.
 */
export function codexAutoReviewNotice(method: string, raw: unknown): CodexAutoReviewNotice | undefined {
  const params = record(raw)
  if (method === 'autoApprovalReview/strictReviewRequired') {
    return { id: `codex-review-strict-${string(params.turnId) ?? ''}-${typeof params.startedAtMs === 'number' ? params.startedAtMs : ''}`, level: 'info', text: 'Auto-review switched to strict review.', running: false }
  }
  if (method !== 'item/autoApprovalReview/started' && method !== 'item/autoApprovalReview/completed') return undefined
  const reviewId = string(params.reviewId)
  if (!reviewId) return undefined
  const review = record(params.review)
  const action = autoReviewAction(params.action)
  const outcome = method === 'item/autoApprovalReview/completed' ? OUTCOMES[string(review.status) ?? ''] : undefined
  if (!outcome) return { id: `codex-review-${reviewId}`, level: 'info', text: `Auto-review is checking ${action}`, running: true }
  const risk = string(review.riskLevel)
  const rationale = string(review.rationale)?.trim()
  return {
    id: `codex-review-${reviewId}`,
    level: outcome.level,
    text: `Auto-review ${outcome.verb} ${action}${risk ? ` (${risk} risk)` : ''}${rationale ? `: ${clip(rationale)}` : ''}`,
    running: false,
  }
}
