/**
 * Minimal app-server subset checked against codex-cli 0.159.3 bindings.
 * Regenerate reference bindings: codex app-server generate-ts --out /tmp/codex-ts
 * Incoming payloads remain unknown until checked: the experimental protocol can grow.
 */
import { record } from '../rpc-client.js'
import type { CodexMcpMethods } from './mcp.js'
export { record, requestKey, rpcId, type RpcId, type RpcNotification, type RpcRequest } from '../rpc-client.js'
export type ApprovalPolicy = 'on-request' | 'never'
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
/** Who reviews approval requests: the user, or Codex's auto-review subagent. */
export type ApprovalsReviewer = 'user' | 'auto_review'
/** Codex's (experimental) collaboration mode; null instructions take the mode's built-in ones. */
export interface CollaborationMode { mode: 'plan' | 'default'; settings: { model: string; reasoning_effort: string | null; developer_instructions: null } }
export type SandboxPolicy =
  | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'dangerFullAccess' }
  | { type: 'workspaceWrite'; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean }
/** Context Codex keeps per thread under each key; it records a fragment again only when it changes. */
export type AdditionalContext = Record<string, { value: string; kind: 'application' | 'untrusted' }>
export type UserInput = { type: 'text'; text: string; text_elements: [] } | { type: 'localImage'; path: string } | { type: 'skill'; name: string; path: string }
export interface ThreadSettings {
  cwd: string
  approvalPolicy: ApprovalPolicy
  approvalsReviewer: ApprovalsReviewer
  sandbox: SandboxMode
  model?: string
}
export interface ClientMethods extends CodexMcpMethods {
  initialize: { clientInfo: { name: string; title: string; version: string }; capabilities: { experimentalApi: boolean; requestAttestation: boolean } }
  'model/list': { cursor?: string; limit?: number }
  'thread/start': ThreadSettings
  'thread/fork': ThreadSettings & { threadId: string; lastTurnId?: string }
  'thread/resume': ThreadSettings & { threadId: string }
  'thread/read': { threadId: string; includeTurns: boolean }
  'thread/turns/list': { threadId: string; cursor?: string; limit: number; sortDirection: 'asc' | 'desc'; itemsView: 'full' }
  'turn/start': { threadId: string; input: UserInput[]; model?: string; effort?: string | null; serviceTier?: string | null; approvalPolicy: ApprovalPolicy; approvalsReviewer: ApprovalsReviewer; sandboxPolicy: SandboxPolicy; additionalContext?: AdditionalContext; collaborationMode?: CollaborationMode }
  'turn/steer': { threadId: string; expectedTurnId: string; input: UserInput[] }
  'turn/interrupt': { threadId: string; turnId: string }
  'account/rateLimits/read': Record<string, never>
  'skills/list': { cwds?: string[]; forceReload?: boolean }
  'thread/compact/start': { threadId: string }
  'thread/name/set': { threadId: string; name: string }
  'thread/unsubscribe': { threadId: string }
  'thread/backgroundTerminals/terminate': { threadId: string; processId: string }
}
export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'
export interface InputQuestion {
  id: string; header: string; question: string; isOther: boolean; isSecret: boolean
  options: { label: string; description: string }[] | null
}
export interface PermissionProfile {
  network?: { enabled: boolean | null } | null
  fileSystem?: { read: string[] | null; write: string[] | null; entries?: unknown[]; globScanMaxDepth?: number } | null
}
export interface ServerResults {
  'item/commandExecution/requestApproval': { decision: ApprovalDecision }
  'item/fileChange/requestApproval': { decision: ApprovalDecision }
  'item/permissions/requestApproval': { permissions: PermissionProfile; scope: 'turn' | 'session' }
  'item/tool/requestUserInput': { answers: Record<string, { answers: string[] }> }
}
export interface CodexModel {
  id: string; model: string; displayName: string; description: string; hidden: boolean; isDefault: boolean
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[]
  defaultReasoningEffort: string
  serviceTiers: { id: string; name: string; description: string }[]
}
export interface FileChange { path: string; kind: { type: 'add' | 'delete' | 'update'; move_path?: string | null }; diff: string }
export interface CodexTurn {
  id: string; status: string; items: unknown[]; error?: { message: string } | null
  /** Unix seconds. */
  completedAt?: number
}
export interface CodexThread { id: string; name?: string | null; preview?: string; historyMode?: string; turns: CodexTurn[] }

export function string(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined }
export function list(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }

export function parseThread(value: unknown): CodexThread {
  const thread = record(value)
  if (!string(thread.id)) throw new Error('Codex returned a thread without an id')
  return { id: thread.id as string, name: string(thread.name), preview: string(thread.preview), historyMode: string(thread.historyMode), turns: list(thread.turns).flatMap((value) => {
    const turn = record(value)
    return string(turn.id) ? [{ id: turn.id as string, status: string(turn.status) ?? 'completed', items: list(turn.items), error: string(record(turn.error).message) ? { message: record(turn.error).message as string } : null,
      ...(typeof turn.completedAt === 'number' && Number.isFinite(turn.completedAt) ? { completedAt: turn.completedAt } : {}) }] : []
  }) }
}

/** Validate permission profiles before reflecting them back as a grant. */
export function parsePermissions(value: unknown): PermissionProfile | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const profile = record(value)
  const granted: PermissionProfile = {}
  if (profile.network != null) {
    const network = record(profile.network)
    if (network.enabled !== null && typeof network.enabled !== 'boolean') return undefined
    granted.network = { enabled: network.enabled as boolean | null }
  }
  if (profile.fileSystem != null) {
    const files = record(profile.fileSystem)
    const paths = (value: unknown): value is string[] | null => value === null || Array.isArray(value) && value.every((path) => typeof path === 'string')
    if (!paths(files.read) || !paths(files.write)) return undefined
    if (files.entries !== undefined && (!Array.isArray(files.entries) || files.entries.some((value) => {
      const entry = record(value)
      const path = record(entry.path)
      return !['read', 'write', 'deny'].includes(String(entry.access)) || !['path', 'glob_pattern', 'special'].includes(String(path.type))
        || path.type === 'path' && !string(path.path) || path.type === 'glob_pattern' && !string(path.pattern)
        || path.type === 'special' && !string(record(path.value).kind)
    }))) return undefined
    if (files.globScanMaxDepth !== undefined && (typeof files.globScanMaxDepth !== 'number' || !Number.isFinite(files.globScanMaxDepth) || files.globScanMaxDepth < 0)) return undefined
    granted.fileSystem = { read: files.read, write: files.write, ...(Array.isArray(files.entries) ? { entries: files.entries } : {}), ...(typeof files.globScanMaxDepth === 'number' ? { globScanMaxDepth: files.globScanMaxDepth } : {}) }
  }
  return granted
}
