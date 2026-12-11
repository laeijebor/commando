import { useEffect, useState } from 'react'
import { GH_WORKFLOW_SCOPE_FIX } from '../shared/pr-merge'
import './merge-scope-notice.css'

type ScopeApi = { missingMergeScopes?: () => Promise<string[]> }

// The daemon caches the check too; this keeps several open merge buttons to one request.
const SCOPE_CHECK_TTL_MS = 2 * 60_000
const checks = new WeakMap<ScopeApi, { at: number; promise: Promise<string[]> }>()

function missingMergeScopes(api: ScopeApi): Promise<string[]> {
  const cached = checks.get(api)
  if (cached && Date.now() - cached.at < SCOPE_CHECK_TTL_MS) return cached.promise
  const promise = api.missingMergeScopes ? api.missingMergeScopes().catch(() => []) : Promise.resolve([])
  checks.set(api, { at: Date.now(), promise })
  return promise
}

function CopyFix() {
  const [copied, setCopied] = useState(false)
  return <button type="button" className="merge-scope-copy" title={GH_WORKFLOW_SCOPE_FIX}
    onClick={() => { void navigator.clipboard?.writeText(GH_WORKFLOW_SCOPE_FIX).then(() => setCopied(true)).catch(() => undefined) }}>
    {copied ? 'Copied' : 'Copy fix'}
  </button>
}

/**
 * A merge error, or a warning that the gh token lacks the workflow scope, which
 * GitHub can demand on any merge. Both offer the `gh auth refresh` fix to copy.
 */
export function MergeScopeNotice({ api, error, as: Tag = 'p', errorClassName, warningClassName }: {
  api: ScopeApi
  error: string
  as?: 'p' | 'span'
  errorClassName: string
  warningClassName: string
}) {
  const [missing, setMissing] = useState<string[]>([])
  useEffect(() => {
    let active = true
    void missingMergeScopes(api).then((scopes) => { if (active) setMissing(scopes) })
    return () => { active = false }
  }, [api])
  if (error) {
    return <Tag className={errorClassName} role="alert">{error}{error.includes(GH_WORKFLOW_SCOPE_FIX) ? <> <CopyFix /></> : null}</Tag>
  }
  if (!missing.includes('workflow')) return null
  return <Tag className={warningClassName}>
    The gh token has no <code>workflow</code> scope, so GitHub may refuse this merge. <CopyFix />
  </Tag>
}
