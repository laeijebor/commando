import type { PrStackMembership } from './pr-stacks.js'

/** Grants the gh token the scope GitHub wants before it merges changes near workflow files. */
export const GH_WORKFLOW_SCOPE_FIX = 'gh auth refresh -h github.com -s workflow'

export const PR_MERGE_STILL_CHECKING = 'GitHub is still checking mergeability'

export type PrMergeability = {
  state: string
  isDraft: boolean
  mergeable?: string
  mergeStateStatus?: string
  conflicting?: boolean
}

export function prHasMergeConflicts(pr: PrMergeability): boolean {
  return Boolean(pr.conflicting) || pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY'
}

export function prMergeDisabledReason(pr: PrMergeability): string | null {
  if (pr.state.toLowerCase() !== 'open') return 'Only open pull requests can be merged'
  if (pr.isDraft) return 'Draft pull requests cannot be merged'
  if (prHasMergeConflicts(pr)) return 'Resolve merge conflicts on GitHub first'
  if (pr.mergeable !== 'MERGEABLE' || !pr.mergeStateStatus || pr.mergeStateStatus === 'UNKNOWN') return PR_MERGE_STILL_CHECKING
  if (pr.mergeStateStatus === 'BLOCKED') return 'GitHub reports unmet merge requirements'
  if (pr.mergeStateStatus === 'BEHIND') return 'Update this branch before merging'
  if (!['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(pr.mergeStateStatus)) return 'GitHub reports this pull request is not mergeable'
  return null
}

/** `numbers` lists every PR that merged when it was a stack: the one asked for and the open ones below it. */
export type PrMergeResult = { merged: true; numbers?: number[] }

/** The merge button's label and what it does. GitHub merges a stacked PR together with the open ones below it. */
export function prMergeAction(stack: Pick<PrStackMembership, 'number' | 'position'> | null | undefined): { label: string; title: string } {
  return stack && stack.position > 1
    ? { label: 'Merge PR & stack below', title: `Merge this pull request and the open ones below it in stack #${stack.number}` }
    : { label: 'Merge PR', title: 'Merge this pull request on GitHub' }
}
