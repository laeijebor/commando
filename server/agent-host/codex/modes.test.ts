import { describe, expect, it } from 'vitest'
import { autoReviewAction, codexAutoReviewNotice, codexCollaborationMode, codexPermissions, codexTuiPermissionFlags } from './modes.js'

describe('Codex permission modes', () => {
  it('maps each mode to an approval policy, reviewer and sandbox', () => {
    expect(codexPermissions('default', '/w')).toEqual({
      approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/w'], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    })
    expect(codexPermissions('acceptEdits', '/w')).toEqual(codexPermissions('default', '/w'))
    expect(codexPermissions('auto', '/w')).toEqual({ ...codexPermissions('default', '/w'), approvalsReviewer: 'auto_review' })
    expect(codexPermissions('plan', '/w')).toEqual({ approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false } })
    expect(codexPermissions('bypassPermissions', '/w')).toMatchObject({ approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'danger-full-access' })
    expect(() => codexPermissions('dontAsk', '/w')).toThrow('Codex does not support permission mode dontAsk')
  })

  it('names the collaboration mode on every turn, with Codex choosing the instructions', () => {
    expect(codexCollaborationMode(true, 'gpt', 'high')).toEqual({ mode: 'plan', settings: { model: 'gpt', reasoning_effort: 'high', developer_instructions: null } })
    expect(codexCollaborationMode(false, 'gpt', undefined)).toEqual({ mode: 'default', settings: { model: 'gpt', reasoning_effort: null, developer_instructions: null } })
  })

  it('gives the TUI --approve-for-me for auto, and approval and sandbox flags otherwise', () => {
    expect(codexTuiPermissionFlags('auto', '/w')).toEqual(['--approve-for-me'])
    expect(codexTuiPermissionFlags('plan', '/w')).toEqual(['--ask-for-approval', 'on-request', '--sandbox', 'read-only'])
    expect(codexTuiPermissionFlags('bypassPermissions', '/w')).toEqual(['--ask-for-approval', 'never', '--sandbox', 'danger-full-access'])
  })
})

describe('auto-review notices', () => {
  const started = (action: unknown) => ({ threadId: 't', turnId: 'turn', startedAtMs: 1, reviewId: 'r1', targetItemId: null, review: { status: 'inProgress', riskLevel: null, userAuthorization: null, rationale: null }, action })

  it('describes what each kind of review weighs', () => {
    expect(autoReviewAction({ type: 'command', command: "/bin/zsh -lc 'git push'" })).toBe('git push')
    expect(autoReviewAction({ type: 'command', command: 'ls -la' })).toBe('ls -la')
    expect(autoReviewAction({ type: 'execve', program: '/usr/bin/curl', argv: ['curl', '-sI', 'https://x'] })).toBe('/usr/bin/curl -sI https://x')
    expect(autoReviewAction({ type: 'applyPatch', files: ['/w/a.ts'] })).toBe('an edit to /w/a.ts')
    expect(autoReviewAction({ type: 'applyPatch', files: ['/w/a.ts', '/w/b.ts'] })).toBe('edits to 2 files')
    expect(autoReviewAction({ type: 'networkAccess', host: 'example.com', target: 'https://example.com' })).toBe('network access to example.com')
    expect(autoReviewAction({ type: 'mcpToolCall', server: 'linear', toolName: 'create_issue', toolTitle: null })).toBe('linear · create_issue')
    expect(autoReviewAction({ type: 'requestPermissions', reason: 'Push the branch' })).toBe('extra permissions: Push the branch')
    expect(autoReviewAction({ type: 'future' })).toBe('an action')
    expect(autoReviewAction({ type: 'command', command: 'x'.repeat(400) })).toHaveLength(300)
  })

  it('shows a running check, then the decision under the same id', () => {
    const action = { type: 'command', command: "/bin/zsh -lc 'curl -sI https://example.com'" }
    expect(codexAutoReviewNotice('item/autoApprovalReview/started', started(action))).toEqual({ id: 'codex-review-r1', level: 'info', text: 'Auto-review is checking curl -sI https://example.com', running: true })
    const completed = (status: string, riskLevel: string | null, rationale: string | null) => codexAutoReviewNotice('item/autoApprovalReview/completed', { ...started(action), completedAtMs: 2, decisionSource: 'agent', review: { status, riskLevel, userAuthorization: 'high', rationale } })
    expect(completed('approved', 'low', 'Read-only request.')).toEqual({ id: 'codex-review-r1', level: 'info', text: 'Auto-review approved curl -sI https://example.com (low risk): Read-only request.', running: false })
    expect(completed('denied', 'critical', null)).toMatchObject({ level: 'error', text: 'Auto-review blocked curl -sI https://example.com (critical risk)' })
    expect(completed('timedOut', null, null)).toMatchObject({ level: 'error', text: 'Auto-review timed out on curl -sI https://example.com' })
    expect(completed('aborted', null, null)).toMatchObject({ level: 'info', text: 'Auto-review stopped reviewing curl -sI https://example.com' })
  })

  it('notes a strict review, and ignores other notifications and reviews without an id', () => {
    expect(codexAutoReviewNotice('autoApprovalReview/strictReviewRequired', { threadId: 't', turnId: 'turn', startedAtMs: 5 })).toEqual({ id: 'codex-review-strict-turn-5', level: 'info', text: 'Auto-review switched to strict review.', running: false })
    expect(codexAutoReviewNotice('item/started', {})).toBeUndefined()
    expect(codexAutoReviewNotice('item/autoApprovalReview/started', { ...started({}), reviewId: undefined })).toBeUndefined()
  })
})
