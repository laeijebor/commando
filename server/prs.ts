import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import type { PrAutofixSnapshot } from './pr-autofix.js'
import { GH_WORKFLOW_SCOPE_FIX, PR_MERGE_STILL_CHECKING, prMergeDisabledReason, type PrMergeResult } from '../shared/pr-merge.js'
import { PrConflictInspector } from './pr-conflicts.js'
import { PrStackService } from './pr-stacks.js'
import { PrReadCache } from './pr-read-cache.js'
import { fetchGithubAsset, githubAssetUrl, type GithubAsset } from './github-assets.js'
import { PanePrRecords, isPanePrRef, recordRecency, recordRelation, type PanePrRecord, type PanePrRef, type PanePrRelation } from './pane-pr-records.js'
import { resolvePrImpact, type PrImpactReport } from './pane-pr-impacts.js'
import type { PrDetails, PrReviewThread } from '../shared/pr-quick-look.js'
import { PrEntities } from '../shared/pr-entities.js'
import { parsePrChipSummary, type PrChipSummary } from '../shared/rich-links.js'
import { stripHtmlComments } from '../shared/chat-tile-events.js'
import type { PrStateFilter, PrScope, PrCheckState, PrCheckRun, PrChecks, PrReview, PrSummary, PrList, PrStatus, PanePrSummary, PanePrList } from '../shared/pr-types.js'
export type { PrStateFilter, PrScope, PrCheckState, PrCheckRun, PrChecks, PrReview, PrSummary, PrList, PrStatus, PanePrSummary, PanePrList } from '../shared/pr-types.js'
import {
  isCommandoTargetId,
  parseCommandoPrMarker,
  stripCommandoPrMarkers,
} from '../shared/pane-target.js'

const COMMAND_TIMEOUT_MS = 20_000
// A merge on a large repo can take longer than a read; a timed-out merge may still land.
const MERGE_TIMEOUT_MS = 60_000
// Waits before re-reading the PR after a failed merge write; one per attempt.
const MERGE_RETRY_DELAYS_MS = [2_000, 5_000, 5_000]
const TOKEN_SCOPES_TTL_MS = 2 * 60_000
const COMMAND_BUFFER_BYTES = 4 * 1024 * 1024
const GIT_COMMAND_TIMEOUT_MS = 5_000
const GIT_COMMAND_BUFFER_BYTES = 64 * 1024
const LIST_CACHE_TTL_MS = 20_000
const REPOS_CACHE_TTL_MS = 5 * 60_000
const REPO_CONTEXT_CACHE_TTL_MS = 5_000
const GITHUB_TOKEN_TTL_MS = 10 * 60_000
/** Attachments never change, so a small cache saves refetching them on every tab switch. */
const GITHUB_ASSET_CACHE_SIZE = 32
const PULL_REQUEST_PAGE_SIZE = 30
// GitHub gives up on a query after ~10s, and full status for 30 PRs takes
// about that long on a busy repo. A list longer than one batch is discovered
// by id (cheap) and hydrated in parallel batches of 15 (~4s, 1 point each).
const PULL_REQUEST_DETAIL_BATCH_SIZE = 15
const BODY_EXCERPT_CHARS = 280
const THREAD_PAGE_SIZE = 50
const THREAD_EXCERPT_CHARS = 140
// GraphQL cost scales with page size × nested connections: 100 costs 5 points
// per pane poll, 20 costs 1. Panes rarely link more; extras are flagged truncated.
const PANE_PULL_REQUEST_PAGE_SIZE = 20
// Pane reads that arrive together (page loads, the 5-minute background poll)
// share one search: GitHub allows 5 ORs per query, and 5 UUIDs keep it under
// the 256-character limit. 40 results cost 2 points instead of 5 × 1.
const PANE_BATCH_TARGETS = 5
const PANE_BATCH_PAGE_SIZE = 40
const PANE_BATCH_WINDOW_MS = 15
// Browsers send 6 requests at a time, so a page load's background reads arrive
// in waves about one gh round trip apart. Background reads can wait for the
// next wave instead of searching alone.
const PANE_BACKGROUND_BATCH_WINDOW_MS = 1_500
// Polling shares the gh user's GraphQL budget with agents and scripts, so it
// stops early to leave them headroom and backs off when GitHub pushes back.
const LOW_RATE_LIMIT_POINTS = 500
const RATE_LIMIT_BACKOFF_MS = 60_000
const MAX_RATE_LIMIT_BACKOFF_MS = 15 * 60_000
const RATE_LIMIT_FIELD = 'rateLimit { remaining resetAt cost limit }'
const PR_METADATA_TTL_MS = 5 * 60_000
/** Chat PR chips each read one PR; a long chat must not start dozens of `gh` processes at once. */
const MAX_CONCURRENT_SUMMARIES = 4
// Background pane reads (session tree counts) poll every 5 minutes, so a page
// load can reuse any pane list fetched within that window instead of
// searching GitHub once per pane.
const PANE_BACKGROUND_TTL_MS = 5 * 60_000
// A recorded PR whose marker is missing keeps its record this long, for tools
// that add the marker after creating the PR.
const RECORD_GRACE_MS = 10 * 60_000
// Full status for 15 PRs keeps a lookup well inside GitHub's ~10s query limit.
const RECORDED_LOOKUP_BATCH_SIZE = 15

// A branch's PR rarely changes, and review-fix loops push to it again and again.
const BRANCH_PR_CACHE_TTL_MS = 30 * 60_000
const MAX_BRANCH_PR_CACHE_ENTRIES = 200
// Search never finds a PR a pane only impacted, so each pane read would look it
// up again. Reuse a lookup for as long as a background read would; a closed or
// merged PR rarely changes, so for longer. A new impact on it forces a fresh one.
const IMPACTED_OPEN_TTL_MS = 5 * 60_000
const IMPACTED_DONE_TTL_MS = 30 * 60_000
const MAX_IMPACTED_SUMMARIES = 500

type RecordedRef = PanePrRecord & { targetId: string }
/**
 * Recorded PRs found by number, per pane, with how the pane relates to each,
 * and the panes with a PR that couldn't be checked.
 */
type RecordedLookup = { byTarget: Map<string, PanePrSummary[]>; links: Map<string, RecordedLink[]>; incomplete: Set<string> }
/** `at` is a created PR's creation time, or when the pane last touched an impacted one. */
type RecordedLink = PanePrRef & { relation: PanePrRelation; at: number }
const PR_CONVERSATION_TTL_MS = 60_000
const PR_CHECKS_TTL_MS = 30_000

const PR_STATUS_FIELDS = `
  stackEntry { position stack { number size baseRefName } }
  additions deletions reviewDecision mergeable
  reviewThreads(first: 50) { totalCount nodes { isResolved comments { totalCount } } }
  commits(last: 1) { totalCount nodes { commit { statusCheckRollup {
    state
    contexts(first: 50) {
      totalCount
      nodes { __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } }
    }
  } } } }
`

const THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  ${RATE_LIMIT_FIELD}
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: ${THREAD_PAGE_SIZE}) {
        totalCount
        nodes { isResolved path comments(first: 1) { nodes { author { login } body } } }
      }
    }
  }
}`.trim()
const DIFF_HUNK_CONTEXT_LINES = 8
const REVIEW_THREAD_FIELDS = 'id isResolved isOutdated viewerCanReply viewerCanResolve viewerCanUnresolve comments(first: 1) { nodes { databaseId } }'
const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  ${RATE_LIMIT_FIELD}
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { ${REVIEW_THREAD_FIELDS} }
      }
    }
  }
}`
const PANE_PR_FIELDS = `
  number title url state isDraft body createdAt updatedAt
  author { login }
  changedFiles headRefName baseRefName headRefOid baseRefOid mergeStateStatus
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } } } }
  latestReviews(first: 10) { nodes { author { login } state } }
  ${PR_STATUS_FIELDS}
  repository { nameWithOwner }
`
const PANE_PULL_REQUESTS_QUERY = `
query($targetQuery: String!, $first: Int!) {
  viewer { login }
  ${RATE_LIMIT_FIELD}
  linked: search(query: $targetQuery, type: ISSUE, first: $first) {
    issueCount
    nodes { ... on PullRequest { ${PANE_PR_FIELDS} } }
  }
}`.trim()

const BRANCH_PULL_REQUESTS_QUERY = `
query($owner: String!, $name: String!, $head: String!) {
  ${RATE_LIMIT_FIELD}
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $head, first: 10, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes { number state headRepository { nameWithOwner } headRepositoryOwner { login } }
    }
  }
}`.trim()

/** Looks recorded PRs up by number, which unlike search never misses one. Repos are validated before use. */
function recordedPullRequestsQuery(refs: readonly PanePrRef[]): string {
  const lookups = refs.map((ref, index) => {
    const [owner, name] = ref.repo.split('/', 2)
    return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${ref.number}) { ${PANE_PR_FIELDS} } }`
  })
  return `query { viewer { login } ${RATE_LIMIT_FIELD} ${lookups.join(' ')} }`
}
const MAX_PINNED_REPOS = 30
const MAX_RECENT_REPOS = 20
const MAX_LIST_CACHE_ENTRIES = 100
const MAX_PANE_LIST_CACHE_ENTRIES = 100
const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})?\/[A-Za-z0-9._-]{1,100}$/

type JsonRecord = Record<string, unknown>

export type PrRepoOption = { nameWithOwner: string; pinned: boolean }

export type PrThreadExcerpt = { path: string | null; author: string | null; excerpt: string }

export type PrThreads = {
  repo: string
  number: number
  threads: PrThreadExcerpt[]
  truncated: boolean
  fetchedAt: number
}

export type PrPreferences = {
  version: 1
  pinnedRepos: string[]
  recentRepos: string[]
  lastRepo: string | null
  lastFilter: PrStateFilter
  lastScope: PrScope
}

export type GhRunner = (args: string[], options?: { timeoutMs?: number }) => Promise<string>
export type GitRunner = (args: string[], cwd: string) => Promise<string>

export class PrServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAt?: number,
    readonly throttleScope?: 'primary' | 'secondary',
  ) {
    super(message)
    this.name = 'PrServiceError'
  }

  /** What gh printed before failing; GraphQL partial errors still carry the other results. */
  declare readonly output?: string
}

const defaultRunner: GhRunner = (args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      'gh',
      args,
      {
        timeout: options?.timeoutMs ?? COMMAND_TIMEOUT_MS,
        maxBuffer: COMMAND_BUFFER_BYTES,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
      },
      (error, stdout, stderr) => {
        if (error) {
          const failure = classifyGhFailure(error, stderr ?? '')
          // Not enumerable, so logging the error doesn't print megabytes of JSON.
          if (stdout) Object.defineProperty(failure, 'output', { value: stdout, enumerable: false })
          reject(failure)
          return
        }
        resolve(stdout)
      },
    )
  })

const defaultGitRunner: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: GIT_COMMAND_TIMEOUT_MS,
        maxBuffer: GIT_COMMAND_BUFFER_BYTES,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(stdout)
      },
    )
  })

/**
 * Every daemon shares the gh user's API budget, so test daemons on other ports
 * stay off GitHub unless COMMANDO_GITHUB=on. Returns why reads are disabled.
 */
export function githubDisabledReason(env: NodeJS.ProcessEnv, port: number, defaultPort: number): string | undefined {
  const setting = env.COMMANDO_GITHUB?.trim().toLowerCase()
  if (setting === 'on') return undefined
  if (setting === 'off') return 'GitHub is disabled on this daemon (COMMANDO_GITHUB=off)'
  return port === defaultPort ? undefined : `GitHub is disabled on test daemons (port ${port}) — set COMMANDO_GITHUB=on to enable it`
}

/** Whether gh's stderr reports GitHub throttling, and which kind. */
export function githubThrottle(stderr: string): 'primary' | 'secondary' | 'unknown' | null {
  if (!/rate limit|abuse detection|HTTP 429/i.test(stderr)) return null
  return /secondary|abuse detection/i.test(stderr) ? 'secondary' : /API rate limit exceeded/i.test(stderr) ? 'primary' : 'unknown'
}

/** Lets gh calls made outside PrService honour and feed its throttle. */
export type GithubGate = {
  pausedUntil(resource: 'rest' | 'graphql'): number
  rateLimited(resource: 'rest' | 'graphql', stderr: string): void
}

export function classifyGhFailure(error: import('node:child_process').ExecFileException, stderr: string): PrServiceError {
  if (error.code === 'ENOENT') {
    return new PrServiceError(503, 'gh_unavailable', 'The gh CLI is not installed on the daemon host')
  }
  if (error.killed) {
    return new PrServiceError(504, 'github_timeout', 'GitHub request timed out')
  }
  if (/gh auth login|not logged in|authentication required|HTTP 401|Bad credentials/i.test(stderr)) {
    return new PrServiceError(401, 'auth_required', 'gh is not authenticated — run `gh auth login` on the daemon host')
  }
  // GitHub checks whether a merge touches .github/workflows, which a token needs the
  // workflow scope for. On a large repo that check can time out, and GitHub then refuses.
  if (/workflows?`?\s+scope/i.test(stderr)) {
    return /due to timeout/i.test(stderr)
      ? new PrServiceError(403, 'workflow_check_timeout', `GitHub timed out checking whether this merge changes workflow files, and the gh token has no \`workflow\` scope to skip that check. Run \`${GH_WORKFLOW_SCOPE_FIX}\` on the daemon host, then merge again.`)
      : new PrServiceError(403, 'workflow_scope_required', `This merge changes GitHub Actions workflow files, which needs the \`workflow\` scope on the gh token. Run \`${GH_WORKFLOW_SCOPE_FIX}\` on the daemon host, then merge again.`)
  }
  const throttle = githubThrottle(stderr)
  if (throttle) {
    return new PrServiceError(429, 'rate_limited', 'GitHub rate limit reached', undefined, throttle === 'unknown' ? undefined : throttle)
  }
  if (/Could not resolve to a Repository/i.test(stderr)) {
    return new PrServiceError(404, 'repo_not_found', 'Repository was not found')
  }
  const detail = stderr.trim().split(/\r?\n/, 1)[0]?.slice(0, 200)
  return new PrServiceError(502, 'github_failed', detail ? `GitHub request failed: ${detail}` : 'GitHub request failed')
}

/** Merge write failures that can pass on a second try, and may hide a merge that landed. */
export function isRetryableMergeFailure(error: unknown): boolean {
  if (!(error instanceof PrServiceError)) return false
  if (error.code === 'github_timeout' || error.code === 'workflow_check_timeout') return true
  return error.code === 'github_failed' && /HTTP 50[0234]|Base branch was modified/i.test(error.message)
}

/** Reads `gh auth status --json hosts`; the active github.com account's missing merge scopes. */
export function missingMergeScopes(output: string): string[] {
  let parsed: unknown
  try { parsed = JSON.parse(output) } catch { return [] }
  const hosts = isRecord(parsed) && isRecord(parsed.hosts) ? parsed.hosts : null
  const accounts = hosts && Array.isArray(hosts['github.com']) ? hosts['github.com'] : []
  const active = accounts.find((account) => isRecord(account) && account.active === true)
  // Fine-grained and app tokens list no scopes, so nothing is known to be missing.
  if (!isRecord(active) || typeof active.scopes !== 'string' || !active.scopes.trim()) return []
  const scopes = new Set(active.scopes.split(',').map((scope) => scope.trim()))
  return scopes.has('workflow') ? [] : ['workflow']
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rateLimited(retryAt: number, lowBudget = false): PrServiceError {
  const time = new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return new PrServiceError(429, 'rate_limited', `${lowBudget ? 'GitHub GraphQL budget is low — PR sync paused until' : 'GitHub reads paused — retrying at'} ${time}`, retryAt)
}

function invalidUpstream(): PrServiceError {
  return new PrServiceError(502, 'github_invalid_response', 'GitHub returned an invalid response')
}

function parseGhObject(output: string): JsonRecord {
  let value: unknown
  try { value = JSON.parse(output) } catch { throw invalidUpstream() }
  if (!isRecord(value)) throw invalidUpstream()
  return value
}

function requiredString(record: JsonRecord, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw invalidUpstream()
  return value
}

function requiredNumber(record: JsonRecord, key: string): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalidUpstream()
  return value
}

/** GitHub lists at most this many files for a pull request. */
const PR_FILES_LIMIT = 3_000

function remoteDiffFile(file: unknown): import('../shared/pr-quick-look.js').PrRemoteDiff['files'][number] {
  if (!isRecord(file)) throw invalidUpstream()
  return {
    path: requiredString(file, 'filename'),
    status: requiredString(file, 'status'),
    additions: typeof file.additions === 'number' ? file.additions : 0,
    deletions: typeof file.deletions === 'number' ? file.deletions : 0,
    patch: typeof file.patch === 'string' ? file.patch : null,
  }
}

/**
 * GitHub's review-comment hunk runs from the hunk header to the commented line;
 * the last few lines are the context. The header stays on top so a reader can
 * still tell added from removed lines and see the enclosing function.
 */
export function diffHunkTail(hunk: string, lines = DIFF_HUNK_CONTEXT_LINES): string {
  const rows = hunk.split('\n')
  if (rows.length <= lines + 1) return hunk
  const tail = rows.slice(-lines)
  return (rows[0]?.startsWith('@@') ? [rows[0], ...tail] : tail).join('\n')
}

function requiredBoolean(record: JsonRecord, key: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') throw invalidUpstream()
  return value
}

function objectField(record: JsonRecord, key: string): JsonRecord {
  const value = record[key]
  if (!isRecord(value)) throw invalidUpstream()
  return value
}

function optionalObject(record: JsonRecord, key: string): JsonRecord | null {
  const value = record[key]
  if (value === null || value === undefined) return null
  if (!isRecord(value)) throw invalidUpstream()
  return value
}

function nodes(record: JsonRecord, key: string): JsonRecord[] {
  const connection = objectField(record, key)
  const value = connection.nodes
  if (!Array.isArray(value)) throw invalidUpstream()
  return value.filter(isRecord)
}

function searchConnection(data: JsonRecord, key: string): { nodes: JsonRecord[]; totalCount: number; truncated: boolean } {
  const connection = objectField(data, key)
  const value = connection.nodes
  if (!Array.isArray(value)) throw invalidUpstream()
  // Non-PR search hits surface as empty objects from the inline fragment.
  const prNodes = value.filter(isRecord).filter((node) => typeof node.number === 'number')
  const issueCount = typeof connection.issueCount === 'number' ? connection.issueCount : value.length
  return { nodes: prNodes, totalCount: issueCount, truncated: issueCount > value.length }
}

export function validateRepo(value: unknown): string {
  if (typeof value !== 'string' || !REPO_PATTERN.test(value)) {
    throw new PrServiceError(400, 'invalid_request', 'repo must look like owner/name')
  }
  return value
}

function repoFromGithubPath(path: string): string | null {
  const repo = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  return REPO_PATTERN.test(repo) ? repo : null
}

export function repoFromGithubRemote(remoteInput: string): string | null {
  const remote = remoteInput.trim()
  const scp = remote.match(/^(?:[^@/\s]+@)?github\.com:(.+)$/i)
  if (scp) return repoFromGithubPath(scp[1])
  try {
    const url = new URL(remote)
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return null
    if (url.hostname.toLowerCase() !== 'github.com') return null
    return repoFromGithubPath(url.pathname)
  } catch {
    return null
  }
}

export function validatePrNumber(value: unknown): number {
  const number = typeof value === 'string' && value !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    throw new PrServiceError(400, 'invalid_request', 'number must be a positive integer')
  }
  return number
}

export function validateStateFilter(value: unknown): PrStateFilter {
  if (value === undefined || value === null || value === '') return 'open'
  if (value === 'open' || value === 'closed' || value === 'all') return value
  throw new PrServiceError(400, 'invalid_request', 'state must be "open", "closed", or "all"')
}

export function validatePaneTargetId(value: unknown): string {
  if (!isCommandoTargetId(value)) {
    throw new PrServiceError(400, 'invalid_request', 'targetId must be a Commando pane target id')
  }
  return value
}

function statesArgument(filter: PrStateFilter): string {
  if (filter === 'open') return 'states: [OPEN], '
  if (filter === 'closed') return 'states: [CLOSED, MERGED], '
  return ''
}

// The repo-wide page only holds the ${PULL_REQUEST_PAGE_SIZE} most recently
// updated PRs, so on a busy repo the viewer's own PRs fall out of it. The two
// aliased searches fetch those directly and get merged into the list.
function pullRequestQuery(filter: PrStateFilter, scope: PrScope): string {
  return `
query($owner: String!, $name: String!, $authoredQuery: String!, $reviewRequestedQuery: String!) {
  ${RATE_LIMIT_FIELD}
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequests(first: ${PULL_REQUEST_PAGE_SIZE}, ${statesArgument(filter)}orderBy: {field: UPDATED_AT, direction: DESC}) {
      totalCount
      ${scope === 'everyone' ? 'nodes { ...PrFields }' : ''}
    }
  }
  authored: search(query: $authoredQuery, type: ISSUE, first: ${PULL_REQUEST_PAGE_SIZE}) {
    issueCount
    nodes { ... on PullRequest { ...PrFields } }
  }
  reviewRequested: search(query: $reviewRequestedQuery, type: ISSUE, first: ${PULL_REQUEST_PAGE_SIZE}) {
    issueCount
    nodes { ... on PullRequest { ...PrFields } }
  }
}
${PR_DETAIL_FRAGMENT}`.trim()
}

const PR_DETAIL_FRAGMENT = `fragment PrFields on PullRequest {
  number title url state isDraft body
  author { login }
  changedFiles
  createdAt updatedAt headRefName baseRefName headRefOid baseRefOid mergeStateStatus
  ${PR_STATUS_FIELDS}
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } } } }
  latestReviews(first: 10) { nodes { author { login } state } }
}`.trim()

function searchStateQualifier(filter: PrStateFilter): string {
  if (filter === 'open') return ' is:open'
  if (filter === 'closed') return ' is:closed'
  return ''
}

function scopedSearchQuery(repo: string, qualifier: 'author' | 'review-requested', filter: PrStateFilter): string {
  return `repo:${repo} is:pr ${qualifier}:@me${searchStateQualifier(filter)}`
}

function prKey(ref: PanePrRef): string {
  return `${ref.repo.toLowerCase()}#${ref.number}`
}

function addRecorded(lookup: RecordedLookup, targetId: string, pr: PanePrSummary, link: RecordedLink): void {
  const prs = lookup.byTarget.get(targetId) ?? []
  if (prs.some((known) => prKey(known) === prKey(pr))) return
  lookup.byTarget.set(targetId, [...prs, pr])
  lookup.links.set(targetId, [...lookup.links.get(targetId) ?? [], link])
}

function paneTargetSearchQuery(targetIds: readonly string[], openOnly = false): string {
  return `is:pr${openOnly ? ' is:open' : ''} in:body ${targetIds.join(' OR ')} sort:created-desc`
}

/** `targetId` null reads a PR without checking it carries a pane's marker. */
function parsePanePullRequest(node: JsonRecord, targetId: string | null, viewer: string): PanePrSummary | null {
  const body = typeof node.body === 'string' ? node.body : ''
  if (targetId !== null && parseCommandoPrMarker(body)?.targetId !== targetId) return null
  const repository = optionalObject(node, 'repository')
  const repo = repository && typeof repository.nameWithOwner === 'string'
    ? repository.nameWithOwner
    : null
  if (!repo || !REPO_PATTERN.test(repo)) return null
  const stateValue = requiredString(node, 'state')
  return {
    repo,
    ...(typeof node.headRefOid === 'string' ? { preview: parsePullRequest(node, viewer) } : {}),
    ...parsePrStatus(node),
    number: requiredNumber(node, 'number'),
    title: requiredString(node, 'title'),
    url: requiredString(node, 'url'),
    state: stateValue === 'OPEN' ? 'open' : stateValue === 'MERGED' ? 'merged' : 'closed',
    isDraft: requiredBoolean(node, 'isDraft'),
    createdAt: requiredString(node, 'createdAt'),
    updatedAt: requiredString(node, 'updatedAt'),
  }
}

function checkRunState(node: JsonRecord): PrCheckRun | null {
  if (node.__typename === 'CheckRun') {
    const name = typeof node.name === 'string' ? node.name : 'check'
    if (node.status !== 'COMPLETED') return { name, state: 'pending' }
    const conclusion = node.conclusion
    if (conclusion === 'SUCCESS') return { name, state: 'pass' }
    if (conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') return { name, state: 'pass', skipped: true }
    return { name, state: 'fail' }
  }
  if (node.__typename === 'StatusContext') {
    const name = typeof node.context === 'string' ? node.context : 'status'
    if (node.state === 'SUCCESS') return { name, state: 'pass' }
    if (node.state === 'PENDING' || node.state === 'EXPECTED') return { name, state: 'pending' }
    return { name, state: 'fail' }
  }
  return null
}

function parseChecks(commit: JsonRecord | null): PrChecks {
  if (!commit) return null
  const rollup = optionalObject(commit, 'statusCheckRollup')
  if (!rollup) return null
  const contexts = objectField(rollup, 'contexts')
  const contextNodes = nodes(rollup, 'contexts')
  const totalCount = typeof contexts.totalCount === 'number' ? contexts.totalCount : contextNodes.length

  // Duplicate context names are rerun attempts; a passing attempt wins, then pending.
  const byName = new Map<string, PrCheckRun>()
  for (const node of contextNodes) {
    const run = checkRunState(node)
    if (!run) continue
    const existing = byName.get(run.name)
    if (existing?.state === 'pass') continue
    if (existing?.state === 'pending' && run.state === 'fail') continue
    byName.set(run.name, run)
  }
  const runs = [...byName.values()]
  const skipped = runs.filter((run) => run.skipped).length
  const failed = runs.filter((run) => run.state === 'fail').length
  const pending = runs.filter((run) => run.state === 'pending').length
  const truncated = totalCount > contextNodes.length

  const state: PrCheckState = failed > 0 ? 'fail' : pending > 0 ? 'pending' : 'pass'

  return { state, runs, failed, pending, ...(skipped ? { skipped } : {}), total: runs.length, truncated }
}

function parseReviewDecision(value: unknown): PrSummary['reviewDecision'] {
  if (value === 'APPROVED') return 'approved'
  if (value === 'CHANGES_REQUESTED') return 'changes_requested'
  if (value === 'REVIEW_REQUIRED') return 'review_required'
  return null
}

function parsePrStatus(node: JsonRecord): PrStatus {
  const entry = optionalObject(node, 'stackEntry')
  const stack = entry && optionalObject(entry, 'stack')
  const threads = objectField(node, 'reviewThreads')
  const threadNodes = nodes(node, 'reviewThreads')
  const threadTotal = typeof threads.totalCount === 'number' ? threads.totalCount : threadNodes.length
  const unresolved = threadNodes.filter((thread) => thread.isResolved === false)
  const commitNodes = nodes(node, 'commits')
  const commit = commitNodes[0] ? optionalObject(commitNodes[0], 'commit') : null
  return {
    stack: stack && entry ? { number: requiredNumber(stack, 'number'), size: requiredNumber(stack, 'size'),
      position: requiredNumber(entry, 'position'), baseRefName: requiredString(stack, 'baseRefName') } : null,
    additions: requiredNumber(node, 'additions'),
    deletions: requiredNumber(node, 'deletions'),
    unresolvedThreads: unresolved.length,
    unansweredThreads: unresolved.filter((thread) => {
      const comments = optionalObject(thread, 'comments')
      // The original comment is included; any subsequent comment is a reply.
      return typeof comments?.totalCount !== 'number' || comments.totalCount <= 1
    }).length,
    threadsTruncated: threadTotal > threadNodes.length,
    reviewDecision: parseReviewDecision(node.reviewDecision),
    conflicting: node.mergeable === 'CONFLICTING',
    checks: parseChecks(commit),
  }
}

function parsePullRequest(node: JsonRecord, viewer: string): PrSummary {
  const stateValue = requiredString(node, 'state')
  const state = stateValue === 'OPEN' ? 'open' : stateValue === 'MERGED' ? 'merged' : 'closed'
  const author = optionalObject(node, 'author')
  const authorLogin = author && typeof author.login === 'string' ? author.login : null

  const reviewRequestNodes = nodes(node, 'reviewRequests')
  const viewerReviewRequested = reviewRequestNodes.some((request) => {
    const reviewer = optionalObject(request, 'requestedReviewer')
    return reviewer?.__typename === 'User' && reviewer.login === viewer
  })

  const reviews: PrReview[] = []
  for (const review of nodes(node, 'latestReviews')) {
    const reviewAuthor = optionalObject(review, 'author')
    const login = reviewAuthor && typeof reviewAuthor.login === 'string' ? reviewAuthor.login : null
    if (!login) continue
    if (review.state === 'APPROVED') reviews.push({ login, state: 'approved' })
    else if (review.state === 'CHANGES_REQUESTED') reviews.push({ login, state: 'changes_requested' })
  }
  const requestedReviewers = reviewRequestNodes.flatMap((request) => {
    const reviewer = optionalObject(request, 'requestedReviewer')
    return reviewer?.__typename === 'User' && typeof reviewer.login === 'string' ? [reviewer.login] : []
  })

  const commitsConnection = objectField(node, 'commits')
  const body = typeof node.body === 'string' ? node.body : ''

  return {
    number: requiredNumber(node, 'number'),
    title: requiredString(node, 'title'),
    url: requiredString(node, 'url'),
    state,
    isDraft: requiredBoolean(node, 'isDraft'),
    author: authorLogin,
    bodyExcerpt: stripCommandoPrMarkers(body).trim().slice(0, BODY_EXCERPT_CHARS),
    ...parsePrStatus(node),
    changedFiles: requiredNumber(node, 'changedFiles'),
    commitCount: typeof commitsConnection.totalCount === 'number' ? commitsConnection.totalCount : 0,
    reviews,
    requestedReviewers,
    mergeable: typeof node.mergeable === 'string' ? node.mergeable : 'UNKNOWN',
    mergeStateStatus: typeof node.mergeStateStatus === 'string' ? node.mergeStateStatus : 'UNKNOWN',
    createdAt: typeof node.createdAt === 'string' ? node.createdAt : '',
    updatedAt: requiredString(node, 'updatedAt'),
    headRefName: requiredString(node, 'headRefName'),
    baseRefName: typeof node.baseRefName === 'string' ? node.baseRefName : '',
    headRefOid: requiredString(node, 'headRefOid'),
    baseRefOid: requiredString(node, 'baseRefOid'),
    viewerIsAuthor: authorLogin !== null && authorLogin === viewer,
    viewerReviewRequested,
    commandoMarker: parseCommandoPrMarker(body),
  }
}

function parsePreferences(value: unknown): PrPreferences {
  if (!isRecord(value) || value.version !== 1) throw new Error('PR preferences file has an invalid structure')
  const pinned = value.pinnedRepos
  if (!Array.isArray(pinned) || pinned.length > MAX_PINNED_REPOS || !pinned.every((repo) => typeof repo === 'string' && REPO_PATTERN.test(repo))) {
    throw new Error('PR preferences file has an invalid pinned repo list')
  }
  const lastRepo = value.lastRepo
  if (lastRepo !== null && (typeof lastRepo !== 'string' || !REPO_PATTERN.test(lastRepo))) {
    throw new Error('PR preferences file has an invalid last repo')
  }
  const recent = value.recentRepos ?? []
  if (!Array.isArray(recent) || recent.length > MAX_RECENT_REPOS || !recent.every((repo) => typeof repo === 'string' && REPO_PATTERN.test(repo))) {
    throw new Error('PR preferences file has an invalid recent repo list')
  }
  const lastFilter = value.lastFilter
  if (lastFilter !== 'open' && lastFilter !== 'closed' && lastFilter !== 'all') {
    throw new Error('PR preferences file has an invalid last filter')
  }
  const lastScope = value.lastScope
  if (lastScope !== 'mine' && lastScope !== 'everyone') {
    throw new Error('PR preferences file has an invalid last scope')
  }
  return {
    version: 1,
    pinnedRepos: [...pinned] as string[],
    recentRepos: [...recent] as string[],
    lastRepo,
    lastFilter,
    lastScope,
  }
}

function defaultPreferences(): PrPreferences {
  return { version: 1, pinnedRepos: [], recentRepos: [], lastRepo: null, lastFilter: 'open', lastScope: 'mine' }
}

export function defaultPrPreferencesPath(): string {
  return process.env.COMMANDO_PRS_PREFS_PATH ?? join(homedir(), '.commando', 'prs.json')
}

export class PrPreferencesStore {
  readonly path: string
  private writes: Promise<void> = Promise.resolve()

  constructor(path = defaultPrPreferencesPath()) {
    this.path = path
  }

  async read(): Promise<PrPreferences> {
    await this.writes
    return this.load()
  }

  update(input: unknown): Promise<PrPreferences> {
    let result: PrPreferences | undefined
    const operation = this.writes.then(async () => {
      const patch = this.validatePatch(input)
      const current = await this.load()
      result = { ...current, ...patch }
      if (patch.lastRepo) {
        const selectedKey = patch.lastRepo.toLowerCase()
        result.recentRepos = [
          patch.lastRepo,
          ...current.recentRepos.filter((repo) => repo.toLowerCase() !== selectedKey),
        ].slice(0, MAX_RECENT_REPOS)
      }
      await this.write(result)
    })
    this.writes = operation.then(() => undefined, () => undefined)
    return operation.then(() => result as PrPreferences)
  }

  private validatePatch(input: unknown): Partial<PrPreferences> {
    if (!isRecord(input)) throw new PrServiceError(400, 'invalid_request', 'Preferences must be an object')
    const patch: Partial<PrPreferences> = {}
    if ('pinnedRepos' in input) {
      const pinned = input.pinnedRepos
      if (!Array.isArray(pinned) || pinned.length > MAX_PINNED_REPOS) {
        throw new PrServiceError(400, 'invalid_request', `pinnedRepos must be a list of at most ${MAX_PINNED_REPOS} repos`)
      }
      patch.pinnedRepos = [...new Set(pinned.map((repo) => validateRepo(repo)))]
    }
    if ('lastRepo' in input) {
      patch.lastRepo = input.lastRepo === null ? null : validateRepo(input.lastRepo)
    }
    if ('lastFilter' in input) patch.lastFilter = validateStateFilter(input.lastFilter)
    if ('lastScope' in input) {
      if (input.lastScope !== 'mine' && input.lastScope !== 'everyone') {
        throw new PrServiceError(400, 'invalid_request', 'lastScope must be "mine" or "everyone"')
      }
      patch.lastScope = input.lastScope
    }
    return patch
  }

  private async load(): Promise<PrPreferences> {
    try {
      const metadata = await lstat(this.path)
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new Error('PR preferences path must be a regular file')
      }
      return parsePreferences(JSON.parse(await readFile(this.path, 'utf8')) as unknown)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultPreferences()
      throw error
    }
  }

  private async write(preferences: PrPreferences): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(preferences, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, this.path)
  }
}

type CacheEntry<T> = { at: number; promise: Promise<T> }
type SwrCacheEntry<T> = { at: number; value: T | null; refresh: Promise<T> | null }

export class PrService {
  readonly stacks: PrStackService
  private readonly entities = new PrEntities()
  private readonly conflictInspector = new PrConflictInspector()
  private readonly merging = new Set<string>()
  private summaryReads = 0
  private readonly summaryWaiters: Array<() => void> = []
  private readonly runner: GhRunner
  private readonly gitRunner: GitRunner
  private readonly preferences: PrPreferencesStore
  private readonly listTtlMs: number
  private readonly reposTtlMs: number
  private readonly repoContextTtlMs: number
  private readonly now: () => number
  private readonly listCache = new Map<string, SwrCacheEntry<PrList>>()
  /** PR count of each repo list's last fetch, to pick single or batched reads. */
  private readonly listSizes = new Map<string, number>()
  private readonly paneListCache = new Map<string, SwrCacheEntry<PanePrList>>()
  private readonly panePrRecords: PanePrRecords
  private readonly branchPrCache = new Map<string, { at: number; number: number }>()
  private readonly impactedSummaries = new Map<string, { at: number; pr: PanePrSummary }>()
  private readonly metadataCache: PrReadCache<JsonRecord>
  private readonly commentPagesCache: PrReadCache<JsonRecord[]>
  private readonly reviewThreadsCache: PrReadCache<Map<number, PrReviewThread>>
  private readonly checksCache: PrReadCache<PrDetails['checks']>
  private readonly threadsCache = new Map<string, CacheEntry<PrThreads>>()
  private readonly repoContextCache = new Map<string, CacheEntry<string | null>>()
  private suggestionsCache: CacheEntry<string[]> | null = null
  private githubTokenCache: CacheEntry<string> | null = null
  private readonly assetCache = new Map<string, Promise<GithubAsset>>()
  private readonly assetFetcher: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private tokenScopesCache: CacheEntry<string[]> | null = null
  private graphqlPausedUntil = 0
  private paneBatch: {
    waiters: Map<string, Array<{ resolve: (list: PanePrList) => void; reject: (cause: unknown) => void }>>
    deadline: number
    timer: ReturnType<typeof setTimeout>
  } | null = null
  private readonly paneBatchWindowMs: number
  private readonly backoffs = { rest: { until: 0, delay: 0 }, graphql: { until: 0, delay: 0 }, shared: { until: 0, delay: 0 } }

  constructor(options?: {
    runner?: GhRunner
    gitRunner?: GitRunner
    preferencesPath?: string
    listTtlMs?: number
    reposTtlMs?: number
    repoContextTtlMs?: number
    now?: () => number
    githubDisabledReason?: string
    /** 0 disables batching of concurrent pane reads. */
    paneBatchWindowMs?: number
    /** Where each pane's known PRs are kept across restarts; memory only when unset. */
    panePrRecordsPath?: string
    assetFetcher?: typeof fetch
    sleep?: (ms: number) => Promise<void>
  }) {
    this.paneBatchWindowMs = options?.paneBatchWindowMs ?? PANE_BATCH_WINDOW_MS
    const disabledReason = options?.githubDisabledReason
    this.runner = disabledReason
      ? () => Promise.reject(new PrServiceError(503, 'github_disabled', disabledReason))
      : options?.runner ?? defaultRunner
    this.stacks = new PrStackService(this.runner, (repo) => {
      this.invalidateDetailCaches(repo)
      this.entities.invalidate(repo)
      for (const key of this.listCache.keys()) if (key.toLowerCase().startsWith(`${repo.toLowerCase()}::`)) this.listCache.delete(key)
      for (const key of this.impactedSummaries.keys()) if (key.startsWith(`${repo.toLowerCase()}#`)) this.impactedSummaries.delete(key)
      this.paneListCache.clear()
    }, { now: () => this.now(), sleep: (ms) => this.sleep(ms) })
    this.gitRunner = options?.gitRunner ?? defaultGitRunner
    this.preferences = new PrPreferencesStore(options?.preferencesPath)
    this.listTtlMs = options?.listTtlMs ?? LIST_CACHE_TTL_MS
    this.reposTtlMs = options?.reposTtlMs ?? REPOS_CACHE_TTL_MS
    this.repoContextTtlMs = options?.repoContextTtlMs ?? REPO_CONTEXT_CACHE_TTL_MS
    this.now = options?.now ?? Date.now
    this.assetFetcher = options?.assetFetcher ?? fetch
    this.sleep = options?.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms) }))
    this.panePrRecords = new PanePrRecords(options?.panePrRecordsPath, this.now)
    this.metadataCache = new PrReadCache(PR_METADATA_TTL_MS, this.now)
    this.commentPagesCache = new PrReadCache(PR_CONVERSATION_TTL_MS, this.now, 300)
    this.reviewThreadsCache = new PrReadCache(PR_CONVERSATION_TTL_MS, this.now)
    this.checksCache = new PrReadCache(PR_CHECKS_TTL_MS, this.now)
  }

  async mergePullRequest(repoInput: unknown, numberInput: unknown, headInput: unknown, baseInput?: unknown, shownStack?: unknown): Promise<PrMergeResult> {
    const repo = validateRepo(repoInput)
    const number = validatePrNumber(numberInput)
    if (typeof headInput !== 'string' || !/^[a-f0-9]{40}$/i.test(headInput)) {
      throw new PrServiceError(400, 'invalid_request', 'A valid PR head commit is required')
    }
    if (baseInput !== undefined && (typeof baseInput !== 'string' || !baseInput || baseInput.length > 1024)) throw new PrServiceError(400, 'invalid_request', 'A valid merge target is required')
    const key = `${repo.toLowerCase()}::${number}`
    if (this.merging.has(key)) throw new PrServiceError(409, 'merge_in_progress', 'This pull request is already being merged')
    this.merging.add(key)
    let merged: number[] = []
    // After a failed write, a MERGED PR at the same head means that write landed.
    const readyToMerge = async (afterWrite: boolean): Promise<'ready' | 'merged'> => {
      const current = parseGhObject(await this.runner([
        'pr', 'view', String(number), '--repo', repo,
        '--json', `state,isDraft,mergeable,mergeStateStatus,headRefOid${baseInput !== undefined ? ',baseRefName' : ''}`,
      ]))
      if (afterWrite && current.state === 'MERGED' && current.headRefOid === headInput) return 'merged'
      const reason = prMergeDisabledReason({
        state: typeof current.state === 'string' ? current.state : '',
        isDraft: current.isDraft !== false,
        mergeable: typeof current.mergeable === 'string' ? current.mergeable : undefined,
        mergeStateStatus: typeof current.mergeStateStatus === 'string' ? current.mergeStateStatus : undefined,
      })
      // Right after a failed write GitHub often recomputes mergeability; the SHA-pinned
      // retry is still safe, as GitHub refuses it if the PR has stopped being mergeable.
      if (reason && !(afterWrite && reason === PR_MERGE_STILL_CHECKING)) throw new PrServiceError(409, 'not_mergeable', reason)
      if (current.headRefOid !== headInput) throw new PrServiceError(409, 'head_changed', 'The PR has new commits. Resync and try again.')
      if (baseInput !== undefined && current.baseRefName !== baseInput) throw new PrServiceError(409, 'target_changed', 'The PR merge target changed. Resync and review the new target before merging.')
      return 'ready'
    }
    try {
      await readyToMerge(false)
      const settings = parseGhObject(await this.runner(['api', `repos/${repo}`]))
      const method = settings.allow_merge_commit === true ? 'merge'
        : settings.allow_squash_merge === true ? 'squash'
        : settings.allow_rebase_merge === true ? 'rebase' : null
      if (!method) throw new PrServiceError(409, 'not_mergeable', 'No merge method is enabled for this repository')
      const { stack } = parseGhObject(await this.runner(['api', `repos/${repo}/pulls/${number}`]))
      if (isRecord(stack)) {
        merged = await this.stacks.merge(repo, stack.number, number, headInput, method, shownStack,
          async () => await readyToMerge(true).catch(() => null) === 'merged')
        return { merged: true, numbers: merged }
      }
      // The write is pinned to the head SHA, so a retry can only merge what was reviewed.
      const mergeArgs = [
        'api', '--method', 'PUT', `repos/${repo}/pulls/${number}/merge`,
        '-f', `sha=${headInput}`, '-f', `merge_method=${method}`,
      ]
      for (let attempt = 1; ; attempt++) {
        try {
          const result = parseGhObject(await this.runner(mergeArgs, { timeoutMs: MERGE_TIMEOUT_MS }))
          if (result.merged !== true) throw new PrServiceError(409, 'merge_failed', typeof result.message === 'string' ? result.message : 'GitHub did not merge this pull request')
          merged = [number]
          return { merged: true }
        } catch (error) {
          const retryable = isRetryableMergeFailure(error)
          // A refusal after a retry can mean an earlier, timed-out attempt has since merged.
          if (!retryable && attempt === 1) throw error
          if (retryable) await this.sleep(MERGE_RETRY_DELAYS_MS[attempt - 1] ?? 0)
          const state = await readyToMerge(true).catch(() => null)
          if (state === 'merged') {
            merged = [number]
            return { merged: true }
          }
          if (!retryable || state !== 'ready' || attempt >= MERGE_RETRY_DELAYS_MS.length) throw error
        }
      }
    } finally {
      this.merging.delete(key)
      this.entities.invalidate(repo)
      for (const changed of new Set([number, ...merged])) {
        this.impactedSummaries.delete(prKey({ repo, number: changed }))
        this.invalidateDetailCaches(repo, changed)
      }
      for (const landed of merged) this.entities.markMerged(repo, landed, this.now())
      // A failed/ambiguous write can still have changed GitHub state.
      for (const cacheKey of this.listCache.keys()) {
        if (cacheKey.toLowerCase().startsWith(`${repo.toLowerCase()}::`)) this.listCache.delete(cacheKey)
      }
      this.paneListCache.clear()
    }
  }

  readonly githubGate: GithubGate = {
    pausedUntil: (resource) => this.pausedUntil(resource),
    rateLimited: (resource, stderr) => { this.backOff(githubThrottle(stderr) === 'primary' ? resource : 'shared') },
  }

  // Low GraphQL budget must not block REST's separate primary budget.
  // Unclassified upstream throttling remains shared (secondary limits can span both).
  private pausedUntil(resource: 'rest' | 'graphql'): number {
    return Math.max(this.backoffs.shared.until, this.backoffs[resource].until, resource === 'graphql' ? this.graphqlPausedUntil : 0)
  }

  // Every polled GitHub read goes through here; user actions such as merge do not.
  private async ghRead(args: string[]): Promise<string> {
    const resource = args[1] === 'graphql' ? 'graphql' : 'rest'
    const throttledUntil = Math.max(this.backoffs.shared.until, this.backoffs[resource].until)
    const retryAt = this.pausedUntil(resource)
    if (this.now() < retryAt) throw rateLimited(retryAt, retryAt > throttledUntil)
    let output: string
    try {
      output = await this.runner(args)
    } catch (error) {
      if (error instanceof PrServiceError && error.code === 'rate_limited') throw this.backOff(error.throttleScope === 'primary' ? resource : 'shared')
      throw error
    }
    let payload: unknown
    try {
      payload = JSON.parse(output)
    } catch {
      return this.recovered(resource, output)
    }
    // Paginated REST reads return arrays; they still count as recovery.
    if (!isRecord(payload)) return this.recovered(resource, output)
    const rateLimit = isRecord(payload.data) && isRecord(payload.data.rateLimit) ? payload.data.rateLimit : null
    if (rateLimit && typeof rateLimit.remaining === 'number' && rateLimit.remaining < LOW_RATE_LIMIT_POINTS) {
      const resetAt = typeof rateLimit.resetAt === 'string' ? Date.parse(rateLimit.resetAt) : NaN
      if (Number.isFinite(resetAt)) this.graphqlPausedUntil = Math.max(this.graphqlPausedUntil, resetAt)
    }
    if (Array.isArray(payload.errors) && payload.errors.some((error) => isRecord(error) && error.type === 'RATE_LIMITED')) {
      const secondary = payload.errors.some((error) => isRecord(error) && typeof error.message === 'string' && /secondary|abuse/i.test(error.message))
      throw this.backOff(secondary ? 'shared' : resource)
    }
    return this.recovered(resource, output)
  }

  private recovered(resource: 'rest' | 'graphql', output: string): string {
    this.backoffs[resource].delay = 0
    this.backoffs.shared.delay = 0
    return output
  }

  private backOff(resource: 'rest' | 'graphql' | 'shared' = 'shared'): PrServiceError {
    const backoff = this.backoffs[resource]
    // Parallel failures belong to one attempt, not five successive retries.
    if (this.now() < backoff.until) return rateLimited(Math.max(backoff.until, resource === 'graphql' ? this.graphqlPausedUntil : 0))
    backoff.delay = Math.min(Math.max(backoff.delay * 2, RATE_LIMIT_BACKOFF_MS), MAX_RATE_LIMIT_BACKOFF_MS)
    backoff.until = this.now() + backoff.delay
    return rateLimited(Math.max(backoff.until, resource === 'graphql' ? this.graphqlPausedUntil : 0))
  }

  async listPullRequests(
    repoInput: unknown,
    filterInput: unknown,
    options?: { refresh?: boolean; scope?: PrScope },
  ): Promise<PrList> {
    const repo = validateRepo(repoInput)
    const filter = validateStateFilter(filterInput)
    const scope = options?.scope ?? 'everyone'
    if (scope !== 'mine' && scope !== 'everyone') throw new PrServiceError(400, 'invalid_request', 'scope must be "mine" or "everyone"')
    const key = `${repo.toLowerCase()}::${filter}::${scope}`
    const cached = this.listCache.get(key)
    if (cached?.value) {
      if (options?.refresh) {
        return this.entities.repo(await (cached.refresh ?? this.refreshPullRequests(key, repo, filter, scope, cached)))
      }
      if (this.now() - cached.at >= this.listTtlMs && !cached.refresh) {
        void this.refreshPullRequests(key, repo, filter, scope, cached).catch(() => undefined)
      }
      return this.entities.repo(cached.value)
    }
    if (cached?.refresh) return this.entities.repo(await cached.refresh)
    const entry: SwrCacheEntry<PrList> = { at: 0, value: null, refresh: null }
    this.listCache.set(key, entry)
    return this.entities.repo(await this.refreshPullRequests(key, repo, filter, scope, entry))
  }

  async listPanePullRequests(targetIdInput: unknown, options: { refresh?: boolean; background?: boolean } = {}): Promise<PanePrList> {
    const targetId = validatePaneTargetId(targetIdInput)
    const cached = this.paneListCache.get(targetId)
    if (cached?.refresh) {
      if (!options.background) this.expeditePaneBatch(targetId)
      return this.entities.pane(await cached.refresh)
    }
    const ttl = options.background ? Math.max(this.listTtlMs, PANE_BACKGROUND_TTL_MS) : this.listTtlMs
    if (!options.refresh && cached?.value && this.now() - cached.at < ttl) return this.entities.pane(cached.value)
    const promise = this.queuePaneFetch(targetId, options.background === true)
    const entry: SwrCacheEntry<PanePrList> = { at: this.now(), value: cached?.value ?? null, refresh: promise }
    this.paneListCache.set(targetId, entry)
    this.trimPaneListCache()
    try {
      const value = await promise
      entry.value = value
      entry.at = this.now()
      return this.entities.pane(value)
    } catch (error) {
      if (this.paneListCache.get(targetId) === entry && !entry.value) this.paneListCache.delete(targetId)
      // The kept value is as old as it was; a failure must not make it look fresh.
      else entry.at = cached?.at ?? 0
      throw error
    } finally {
      entry.refresh = null
      if (this.paneListCache.get(targetId) === entry) this.trimPaneListCache()
    }
  }

  private queuePaneFetch(targetId: string, background: boolean): Promise<PanePrList> {
    if (this.paneBatchWindowMs <= 0) return this.fetchPanePullRequests(targetId)
    return new Promise((resolve, reject) => {
      const window = background ? Math.max(this.paneBatchWindowMs, PANE_BACKGROUND_BATCH_WINDOW_MS) : this.paneBatchWindowMs
      const deadline = Date.now() + window
      if (!this.paneBatch) {
        this.paneBatch = { waiters: new Map(), deadline, timer: setTimeout(() => this.flushPaneBatch(), window) }
      } else if (deadline < this.paneBatch.deadline) {
        // A foreground read must not wait on a background batch's longer window.
        clearTimeout(this.paneBatch.timer)
        this.paneBatch.deadline = deadline
        this.paneBatch.timer = setTimeout(() => this.flushPaneBatch(), window)
      }
      const waiters = this.paneBatch.waiters.get(targetId) ?? []
      waiters.push({ resolve, reject })
      this.paneBatch.waiters.set(targetId, waiters)
      if (this.paneBatch.waiters.size >= PANE_BATCH_TARGETS) this.flushPaneBatch()
    })
  }

  /** A foreground read must not wait on a background batch that already holds its pane. */
  private expeditePaneBatch(targetId: string): void {
    const batch = this.paneBatch
    if (!batch?.waiters.has(targetId) || batch.deadline <= Date.now() + this.paneBatchWindowMs) return
    clearTimeout(batch.timer)
    batch.deadline = Date.now() + this.paneBatchWindowMs
    batch.timer = setTimeout(() => this.flushPaneBatch(), this.paneBatchWindowMs)
  }

  private flushPaneBatch(): void {
    const batch = this.paneBatch
    if (!batch) return
    this.paneBatch = null
    clearTimeout(batch.timer)
    const targets = [...batch.waiters.keys()]
    const lists = targets.length === 1 ? [this.fetchPanePullRequests(targets[0])] : this.fetchPaneGroup(targets)
    targets.forEach((targetId, index) => lists[index].then(
      (list) => { for (const waiter of batch.waiters.get(targetId)!) waiter.resolve(list) },
      (cause: unknown) => { for (const waiter of batch.waiters.get(targetId)!) waiter.reject(cause) },
    ))
  }

  /** One search for several panes; falls back to one search each if GitHub truncates it. */
  private fetchPaneGroup(targetIds: string[]): Promise<PanePrList>[] {
    const group = this.searchPanes(targetIds, PANE_BATCH_PAGE_SIZE).then(async (result) => result.linked.truncated ? null
      : { result, recorded: await this.recordedPullRequests(targetIds, result) })
    return targetIds.map((targetId) => group.then((found) => found
      ? this.paneListFrom(found.result, targetId, false, true, found.recorded)
      : this.fetchPanePullRequests(targetId)))
  }

  /** `openOnly` reads are partial, so they never replace the pane's shared entities. */
  private async fetchPanePullRequests(targetId: string, openOnly = false): Promise<PanePrList> {
    const result = await this.searchPanes([targetId], PANE_PULL_REQUEST_PAGE_SIZE, openOnly)
    // Open-only reads reach past the newest page for auto-fix, which checks its one PR directly.
    const recorded = openOnly ? undefined : await this.recordedPullRequests([targetId], result)
    return this.paneListFrom(result, targetId, openOnly, false, recorded)
  }

  /** The PRs a pane is recorded as having created or impacted, for its turn recap. */
  async paneRecords(targetIdInput: unknown): Promise<PanePrRecord[]> {
    return this.panePrRecords.list(validatePaneTargetId(targetIdInput))
  }

  /** Records a pane's new PRs (reported by its agent or created here) so they show before search indexes them. */
  async recordPanePullRequests(targetIdInput: unknown, refs: readonly PanePrRef[]): Promise<void> {
    const targetId = validatePaneTargetId(targetIdInput)
    if (await this.panePrRecords.add(targetId, refs)) this.paneListCache.delete(targetId)
  }

  /**
   * Records PRs a pane's agent pushed to, reviewed or commented on. Reports name
   * a branch or nothing at all as often as a PR, so each is resolved first;
   * one that can't be resolved is skipped.
   */
  async recordPaneImpacts(targetIdInput: unknown, reports: readonly PrImpactReport[]): Promise<void> {
    const targetId = validatePaneTargetId(targetIdInput)
    let changed = false
    for (const report of reports) {
      const ref = await resolvePrImpact(report, {
        git: this.gitRunner,
        repoFromRemote: repoFromGithubRemote,
        pullRequestForBranch: (repo, branch, headOwner) => this.pullRequestForBranch(repo, branch, headOwner),
      })
      if (!ref) continue
      // A merge, close or push changes what the PR shows.
      this.impactedSummaries.delete(prKey(ref))
      if (await this.panePrRecords.touch(targetId, [ref], report.relation)) changed = true
    }
    if (changed) this.paneListCache.delete(targetId)
  }

  /**
   * The newest open PR whose head is this branch of the repo itself (or of
   * `headOwner`'s fork), else the newest of any state. Forks often reuse names like `main`.
   */
  private async pullRequestForBranch(repo: string, branch: string, headOwner?: string): Promise<number | null> {
    const key = `${repo.toLowerCase()}#${headOwner?.toLowerCase() ?? ''}:${branch}`
    const cached = this.branchPrCache.get(key)
    if (cached && this.now() - cached.at < BRANCH_PR_CACHE_TTL_MS) return cached.number
    const [owner, name] = validateRepo(repo).split('/', 2)
    const payload = parseGhObject(await this.ghRead([
      'api', 'graphql', '-f', `query=${BRANCH_PULL_REQUESTS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `head=${branch}`,
    ]))
    const repository = optionalObject(objectField(payload, 'data'), 'repository')
    const nodes = repository && optionalObject(repository, 'pullRequests')?.nodes
    const prs = (Array.isArray(nodes) ? nodes.filter(isRecord) : []).filter((pr) => headOwner
      ? String(optionalObject(pr, 'headRepositoryOwner')?.login).toLowerCase() === headOwner.toLowerCase()
      : String(optionalObject(pr, 'headRepository')?.nameWithOwner).toLowerCase() === repo.toLowerCase())
    const number = (prs.find((pr) => pr.state === 'OPEN') ?? prs[0])?.number
    if (typeof number !== 'number') return null
    this.branchPrCache.delete(key)
    this.branchPrCache.set(key, { at: this.now(), number })
    if (this.branchPrCache.size > MAX_BRANCH_PR_CACHE_ENTRIES) this.branchPrCache.delete(this.branchPrCache.keys().next().value!)
    return number
  }

  /**
   * GitHub's search sometimes returns nothing for a marker it matched a moment
   * ago. Remember every PR it finds, then look up any it misses by number.
   */
  private async recordedPullRequests(targetIds: string[], result: Awaited<ReturnType<PrService['searchPanes']>>): Promise<RecordedLookup> {
    // What search found, per pane: a PR marked by one pane can be another's impacted PR.
    const found = new Set<string>()
    const hits = new Map<string, Array<PanePrRef & { createdAt: number }>>()
    for (const node of result.linked.nodes) {
      const targetId = parseCommandoPrMarker(typeof node.body === 'string' ? node.body : '')?.targetId
      const ref = { repo: optionalObject(node, 'repository')?.nameWithOwner, number: node.number }
      if (!isPanePrRef(ref)) continue
      if (targetId) found.add(`${targetId} ${prKey(ref)}`)
      const createdAt = Date.parse(typeof node.createdAt === 'string' ? node.createdAt : '')
      if (targetId && targetIds.includes(targetId)) hits.set(targetId, [...hits.get(targetId) ?? [], { repo: ref.repo, number: ref.number, createdAt }])
    }
    for (const [targetId, refs] of hits) await this.panePrRecords.add(targetId, refs)
    // A truncated page leaves older PRs out on purpose; only a PR newer than the
    // page's oldest one (or not yet seen by GitHub) can be missing from it.
    const oldest = result.linked.truncated
      ? Math.min(...result.linked.nodes.map((node) => Date.parse(typeof node.createdAt === 'string' ? node.createdAt : '')).filter(Number.isFinite))
      : -Infinity
    const missing: RecordedRef[] = []
    for (const targetId of targetIds) {
      for (const ref of await this.panePrRecords.list(targetId)) {
        // Search never finds a PR the pane only pushed to or commented on, however new.
        if (!found.has(`${targetId} ${prKey(ref)}`) && (ref.created === false || recordRecency(ref) > oldest)) missing.push({ ...ref, targetId })
      }
    }
    const reused = missing.flatMap((ref) => {
      const hit = ref.created === false ? this.impactedSummaries.get(prKey(ref)) : undefined
      const ttl = hit?.pr.state === 'open' ? IMPACTED_OPEN_TTL_MS : IMPACTED_DONE_TTL_MS
      return hit && this.now() - hit.at < ttl ? [{ ref, pr: hit.pr }] : []
    })
    const lookup = await this.lookUpRecordedPullRequests(missing.filter((ref) => !reused.some((hit) => hit.ref === ref)), result.viewer)
    for (const { ref, pr } of reused) addRecorded(lookup, ref.targetId, pr, { repo: pr.repo, number: pr.number, relation: recordRelation(ref), at: ref.impactedAt ?? ref.at })
    for (const [targetId, links] of lookup.links) {
      const kept = new Set(links.filter((link) => !found.has(`${targetId} ${prKey(link)}`) && (link.relation !== 'created' || !(link.at < oldest))).map(prKey))
      lookup.links.set(targetId, links.filter((link) => kept.has(prKey(link))))
      lookup.byTarget.set(targetId, (lookup.byTarget.get(targetId) ?? []).filter((pr) => kept.has(prKey(pr))))
    }
    return lookup
  }

  /**
   * Looks PRs up by number, checking each PR the pane created still carries its
   * marker. Keeps the records in step: a PR that is gone is dropped, and one that
   * lost its marker past the grace period too, unless the pane also pushed to or
   * commented on it; a renamed repo is recorded under its new name.
   * Throws when GitHub can't be read, like a failed search would.
   */
  private async lookUpRecordedPullRequests(refs: readonly RecordedRef[], viewer: string): Promise<RecordedLookup> {
    const lookup: RecordedLookup = { byTarget: new Map(), links: new Map(), incomplete: new Set() }
    const batches: RecordedRef[][] = []
    for (let start = 0; start < refs.length; start += RECORDED_LOOKUP_BATCH_SIZE) batches.push(refs.slice(start, start + RECORDED_LOOKUP_BATCH_SIZE))
    const payloads = await Promise.all(batches.map((batch) => this.ghRead(['api', 'graphql', '-f', `query=${recordedPullRequestsQuery(batch)}`])
      // gh exits non-zero when one lookup fails, but still prints the others.
      .catch((error: unknown) => {
        if (error instanceof PrServiceError && error.code !== 'rate_limited' && error.output) return error.output
        throw error
      })
      .then(parseGhObject)))
    const stale: RecordedRef[] = []
    const disowned: RecordedRef[] = []
    const claimed: RecordedRef[] = []
    const seen: RecordedRef[] = []
    batches.forEach((batch, batchIndex) => {
      const payload = payloads[batchIndex]
      const gone = new Set<unknown>()
      const failed = new Set<unknown>()
      for (const error of Array.isArray(payload.errors) ? payload.errors : []) {
        const alias = isRecord(error) && Array.isArray(error.path) ? error.path[0] : undefined
        if (alias === undefined) throw new PrServiceError(502, 'github_failed', 'GitHub returned errors for the recorded pull request query')
        if (error.type === 'NOT_FOUND' || error.type === 'FORBIDDEN') gone.add(alias)
        else failed.add(alias)
      }
      const data = objectField(payload, 'data')
      const login = optionalObject(data, 'viewer')?.login
      const reader = viewer || (typeof login === 'string' ? login : '')
      batch.forEach((ref, index) => {
        const alias = `r${index}`
        // Other errors on one lookup say nothing about the PR; skip it this time.
        if (failed.has(alias)) { lookup.incomplete.add(ref.targetId); return }
        const repository = gone.has(alias) ? null : optionalObject(data, alias)
        const node = repository && optionalObject(repository, 'pullRequest')
        const pullRequest = node ? parsePanePullRequest(node, null, reader) : null
        const expired = this.now() - ref.at > RECORD_GRACE_MS
        // An impacted PR was found on GitHub before it was recorded, so a missing one is gone.
        if (!pullRequest) {
          if (expired || ref.created === false) stale.push(ref)
          return
        }
        let relation = recordRelation(ref)
        const marked = parseCommandoPrMarker(typeof node?.body === 'string' ? node.body : '')?.targetId === ref.targetId
        if (marked && relation !== 'created') {
          claimed.push(ref)
          relation = 'created'
        } else if (!marked && relation === 'created') {
          // The PR body stays the source of truth for creation: a removed or moved marker
          // drops the claim, after a grace period for tools that add the marker later.
          if (!expired) return
          if (!ref.impact) { stale.push(ref); return }
          disowned.push(ref)
          relation = ref.impact
        }
        // GitHub follows renamed and transferred repos; keep the record under the current name.
        if (pullRequest.repo.toLowerCase() !== ref.repo.toLowerCase()) {
          stale.push(ref)
        }
        // Also learns when the PR was created, so an old one stops counting as new.
        const createdAt = Date.parse(pullRequest.createdAt)
        seen.push({ ...ref, repo: pullRequest.repo, number: pullRequest.number, createdAt })
        if (relation !== 'created') {
          this.impactedSummaries.delete(prKey(pullRequest))
          // Stamped, so a reused summary never overrides newer status from another read.
          this.impactedSummaries.set(prKey(pullRequest), { at: this.now(), pr: { ...pullRequest, statusFetchedAt: pullRequest.statusFetchedAt ?? this.now() } })
          if (this.impactedSummaries.size > MAX_IMPACTED_SUMMARIES) this.impactedSummaries.delete(this.impactedSummaries.keys().next().value!)
        }
        addRecorded(lookup, ref.targetId, pullRequest, { repo: pullRequest.repo, number: pullRequest.number, relation,
          at: relation === 'created' ? createdAt : ref.impactedAt ?? ref.at })
      })
    })
    const of = (refs: RecordedRef[], targetId: string) => refs.filter((ref) => ref.targetId === targetId)
    for (const targetId of new Set([...stale, ...seen].map((ref) => ref.targetId))) {
      await this.panePrRecords.remove(targetId, of(stale, targetId))
      await this.panePrRecords.disown(targetId, of(disowned, targetId))
      await this.panePrRecords.learn(targetId, of(seen, targetId).map(({ targetId: _targetId, ...record }) => record))
      await this.panePrRecords.add(targetId, of(claimed, targetId))
    }
    return lookup
  }

  private async searchPanes(targetIds: string[], first: number, openOnly = false) {
    const order = this.entities.beginRead()
    const fetchedAt = this.now()
    const output = await this.ghRead([
      'api', 'graphql',
      '-f', `query=${PANE_PULL_REQUESTS_QUERY}`,
      '-f', `targetQuery=${paneTargetSearchQuery(targetIds, openOnly)}`,
      '-F', `first=${first}`,
    ])
    let payload: unknown
    try {
      payload = JSON.parse(output)
    } catch {
      throw invalidUpstream()
    }
    if (!isRecord(payload)) throw invalidUpstream()
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      throw new PrServiceError(502, 'github_failed', 'GitHub returned errors for the pane pull request query')
    }
    const data = objectField(payload, 'data')
    const viewer = optionalObject(data, 'viewer')
    return { order, fetchedAt, viewer: typeof viewer?.login === 'string' ? viewer.login : '', linked: searchConnection(data, 'linked') }
  }

  private paneListFrom(result: Awaited<ReturnType<PrService['searchPanes']>>, targetId: string, openOnly: boolean, shared = false, lookup?: RecordedLookup): PanePrList {
    const links = new Map((lookup?.links.get(targetId) ?? []).map((link) => [prKey(link), link]))
    const impact = (pr: PanePrSummary) => {
      const link = links.get(prKey(pr))
      return link && link.relation !== 'created' ? { relation: link.relation, at: link.at } : null
    }
    const allRecorded = lookup?.byTarget.get(targetId) ?? []
    const recorded = allRecorded.filter((pr) => !impact(pr))
    const impacted = allRecorded.flatMap((pr) => {
      const touched = impact(pr)
      return touched ? [{ ...pr, relation: touched.relation, impactedAt: touched.at }] : []
    })
    const pullRequests = result.linked.nodes
      .map((node) => parsePanePullRequest(node, targetId, result.viewer))
      .filter((pullRequest): pullRequest is PanePrSummary => pullRequest !== null)
      .concat(recorded)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    const list: PanePrList = {
      targetId,
      viewer: result.viewer,
      // A shared search's count spans every pane in it, and is only used untruncated.
      // Recorded PRs are by definition ones the search did not count.
      totalCount: shared ? pullRequests.length : result.linked.totalCount + recorded.length,
      pullRequests,
      // A recorded PR that couldn't be checked may still belong here.
      truncated: result.linked.truncated || lookup?.incomplete.has(targetId) === true,
      fetchedAt: result.fetchedAt,
      ...(impacted.length ? { impacted } : {}),
    }
    this.invalidateChangedReferences(list)
    if (!openOnly) this.entities.ingest(list, result.order)
    return list
  }

  private refreshPullRequests(
    key: string,
    repo: string,
    filter: PrStateFilter,
    scope: PrScope,
    entry: SwrCacheEntry<PrList>,
  ): Promise<PrList> {
    const refresh = this.fetchPullRequests(repo, filter, scope)
    entry.refresh = refresh
    void refresh.then(
      (value) => {
        if (this.listCache.get(key) !== entry) return
        entry.value = value
        entry.at = this.now()
        entry.refresh = null
        this.trimListCache()
      },
      () => {
        if (this.listCache.get(key) !== entry) return
        entry.refresh = null
        if (!entry.value) this.listCache.delete(key)
      },
    )
    return refresh
  }

  private trimListCache(): void {
    const oldest = [...this.listCache.entries()]
      .filter(([, entry]) => !entry.refresh)
      .sort((left, right) => left[1].at - right[1].at)
    for (const [key] of oldest) {
      if (this.listCache.size <= MAX_LIST_CACHE_ENTRIES) break
      this.listCache.delete(key)
    }
    this.retainEntities()
  }

  private retainEntities(): void {
    const entries = [...this.listCache.values(), ...this.paneListCache.values()]
    if (entries.some((entry) => entry.refresh)) return
    this.entities.retain(entries
      .flatMap((entry) => entry.value ? [entry.value] : []))
  }

  private trimPaneListCache(): void {
    const oldest = [...this.paneListCache.entries()]
      .filter(([, entry]) => !entry.refresh)
      .sort((left, right) => left[1].at - right[1].at)
    for (const [key] of oldest) {
      if (this.paneListCache.size <= MAX_PANE_LIST_CACHE_ENTRIES) break
      this.paneListCache.delete(key)
    }
    this.retainEntities()
  }

  private async fetchPullRequests(repo: string, filter: PrStateFilter, scope: PrScope): Promise<PrList> {
    const order = this.entities.beginRead()
    const fetchedAt = this.now()
    const [owner, name] = repo.split('/', 2) as [string, string]
    const args = [
      'api', 'graphql',
      '-f', `query=${pullRequestQuery(filter, scope)}`,
      '-f', `owner=${owner}`,
      '-f', `name=${name}`,
      '-f', `authoredQuery=${scopedSearchQuery(repo, 'author', filter)}`,
      '-f', `reviewRequestedQuery=${scopedSearchQuery(repo, 'review-requested', filter)}`,
    ]
    let output: string
    const sizeKey = `${repo.toLowerCase()}::${filter}::${scope}`
    // Lists that last needed more than one batch skip the single query instead
    // of waiting for it to time out.
    if ((this.listSizes.get(sizeKey) ?? 0) > PULL_REQUEST_DETAIL_BATCH_SIZE) {
      output = await this.fetchBatchedPullRequests(args)
    } else {
      try {
        output = await this.ghRead(args)
      } catch (error) {
        if (!(error instanceof PrServiceError)
          || !(/HTTP 50[24]/.test(error.message) || error.code === 'github_timeout')) throw error
        output = await this.fetchBatchedPullRequests(args)
      }
    }
    let payload: unknown
    try {
      payload = JSON.parse(output)
    } catch {
      throw invalidUpstream()
    }
    if (!isRecord(payload)) throw invalidUpstream()
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const notFound = payload.errors.some((error) => isRecord(error) && error.type === 'NOT_FOUND')
      if (notFound) throw new PrServiceError(404, 'repo_not_found', `Repository ${repo} was not found`)
      throw new PrServiceError(502, 'github_failed', 'GitHub returned errors for the pull request query')
    }
    const data = objectField(payload, 'data')
    const viewer = requiredString(objectField(data, 'viewer'), 'login')
    const repository = optionalObject(data, 'repository')
    if (!repository) throw new PrServiceError(404, 'repo_not_found', `Repository ${repo} was not found`)
    const connection = objectField(repository, 'pullRequests')
    const totalCount = requiredNumber(connection, 'totalCount')
    const authored = searchConnection(data, 'authored')
    const reviewRequested = searchConnection(data, 'reviewRequested')
    const requestedNumbers = new Set(reviewRequested.nodes.map((node) => requiredNumber(node, 'number')))
    const byNumber = new Map<number, PrSummary>()
    for (const node of [...(scope === 'everyone' ? nodes(repository, 'pullRequests') : []), ...authored.nodes, ...reviewRequested.nodes]) {
      const pullRequest = parsePullRequest(node, viewer)
      // Search also includes team review requests, which the User-only
      // reviewRequests fragment cannot identify as belonging to the viewer.
      if (requestedNumbers.has(pullRequest.number)) pullRequest.viewerReviewRequested = true
      if (!byNumber.has(pullRequest.number)) byNumber.set(pullRequest.number, pullRequest)
    }
    const pullRequests = [...byNumber.values()].sort((a, b) => b.number - a.number)
    this.listSizes.delete(sizeKey)
    this.listSizes.set(sizeKey, pullRequests.length)
    if (this.listSizes.size > MAX_LIST_CACHE_ENTRIES) this.listSizes.delete(this.listSizes.keys().next().value!)
    const list: PrList = {
      repo,
      filter,
      viewer,
      totalCount,
      pullRequests,
      truncated: totalCount > pullRequests.length,
      mineTruncated: authored.truncated || reviewRequested.truncated,
      fetchedAt,
    }
    this.invalidateChangedReferences(list)
    this.entities.ingest(list, order)
    return list
  }

  private async fetchBatchedPullRequests(args: string[]): Promise<string> {
    const discoveryArgs = args.map((arg) => arg.startsWith('query=')
      ? arg.replace(PR_DETAIL_FRAGMENT, 'fragment PrFields on PullRequest { id }')
      : arg)
    const payload = parseGhObject(await this.ghRead(discoveryArgs))
    if (Array.isArray(payload.errors) && payload.errors.length > 0) return JSON.stringify(payload)
    const data = objectField(payload, 'data')
    const repository = optionalObject(data, 'repository')
    if (!repository) return JSON.stringify(payload)
    const connections = [objectField(repository, 'pullRequests'), objectField(data, 'authored'), objectField(data, 'reviewRequested')]
      .filter((connection) => connection.nodes !== undefined)
    const ids = [...new Set(connections.flatMap((connection) => {
      if (!Array.isArray(connection.nodes)) throw invalidUpstream()
      return connection.nodes.filter(isRecord).map((node) => requiredString(node, 'id'))
    }))]
    const details = new Map<string, JsonRecord>()
    // Bound concurrency as well as query size to avoid amplifying upstream load.
    let next = 0
    await Promise.all(Array.from({ length: Math.min(3, Math.ceil(ids.length / PULL_REQUEST_DETAIL_BATCH_SIZE)) }, async () => {
      while (next < ids.length) {
        const batch = ids.slice(next, next += PULL_REQUEST_DETAIL_BATCH_SIZE)
        const result = parseGhObject(await this.ghRead([
          'api', 'graphql',
          '-f', `query=query { ${RATE_LIMIT_FIELD} nodes(ids: ${JSON.stringify(batch)}) { ... on PullRequest { id ...PrFields } } }\n${PR_DETAIL_FRAGMENT}`,
        ]))
        if (Array.isArray(result.errors) && result.errors.length > 0) {
          throw new PrServiceError(502, 'github_failed', 'GitHub returned errors for the pull request detail query')
        }
        const records = objectField(result, 'data').nodes
        if (!Array.isArray(records)) throw invalidUpstream()
        for (const node of records) {
          if (!isRecord(node)) throw invalidUpstream()
          details.set(requiredString(node, 'id'), node)
        }
      }
    }))
    for (const connection of connections) {
      connection.nodes = (connection.nodes as JsonRecord[]).map((node) => {
        const detail = details.get(requiredString(node, 'id'))
        if (!detail) throw invalidUpstream()
        return detail
      })
    }
    return JSON.stringify(payload)
  }

  /** Shares pane membership/check reads with the UI; only opted-in PRs fetch comments. */
  async autofixSnapshot(repo: string, number: number, targetId: string): Promise<PrAutofixSnapshot> {
    let list = await this.listPanePullRequests(targetId)
    const find = () => list.pullRequests.find((pr) => pr.repo.toLowerCase() === repo.toLowerCase() && pr.number === number)
    let pr = find()
    // The pane page is newest-first across all states; an older open PR can
    // fall off it, so look among the pane's open PRs before giving up.
    if (!pr && list.truncated) {
      list = await this.fetchPanePullRequests(targetId, true)
      pr = find()
    }
    if (!pr) {
      // Search can miss a PR it found a moment ago; ask GitHub directly before calling it gone.
      const lookup = await this.lookUpRecordedPullRequests([{ repo, number, at: this.now(), targetId }], list.viewer ?? '')
      pr = lookup.byTarget.get(targetId)?.[0]
      if (lookup.incomplete.size) throw new PrServiceError(502, 'pr_list_truncated', 'Linked PR could not be checked')
    }
    if (!pr) {
      // The direct lookup above is authoritative, even when the search list was truncated.
      return { state: 'missing', url: `https://github.com/${repo}/pull/${number}`, headSha: '', failingChecks: [], conflicting: false, baseRefName: '', comments: [], viewer: list.viewer ?? '' }
    }
    if (pr.state !== 'open') return { state: pr.state, url: pr.url, headSha: '', failingChecks: [], conflicting: false, baseRefName: '', comments: [], viewer: list.viewer ?? '' }
    if (!pr.preview?.headRefOid || !list.viewer) throw invalidUpstream()
    const comments = await this.fetchAutofixComments(repo, number)
    return { state: pr.state, url: pr.url, headSha: pr.preview.headRefOid,
      failingChecks: pr.checks?.runs.filter((run) => run.state === 'fail').map((run) => run.name) ?? [],
      conflicting: pr.conflicting, baseRefName: pr.preview.baseRefName, comments, viewer: list.viewer }
  }

  private async commentPages(repo: string, number: number, kind: number, refresh = false) {
    const paths = [`issues/${number}/comments`, `pulls/${number}/reviews`, `pulls/${number}/comments`]
    return this.commentPagesCache.read(`${this.detailKey(repo, number)}${kind}`, async () => {
      const parsed: unknown = JSON.parse(await this.ghRead(['api', `repos/${repo}/${paths[kind]}?per_page=100`, '--paginate', '--slurp']))
      if (!Array.isArray(parsed) || !parsed.every(Array.isArray) || !parsed.flat().every(isRecord)) throw invalidUpstream()
      return parsed.flat() as JsonRecord[]
    }, refresh)
  }

  private async fetchAutofixComments(repo: string, number: number): Promise<PrAutofixSnapshot['comments']> {
    const comments: PrAutofixSnapshot['comments'] = []
    for (let kind = 0; kind < 3; kind++) {
      const snapshot = await this.commentPages(repo, number, kind)
      // Stale fallback is for display; automation must wait for fresh evidence.
      if (snapshot.stale) throw rateLimited(snapshot.retryAt ?? this.now() + RATE_LIMIT_BACKOFF_MS)
      for (const entry of snapshot.value) {
        if (typeof entry.id !== 'number') throw invalidUpstream()
        if (kind === 1 && entry.state !== 'CHANGES_REQUESTED') continue
        const author = optionalObject(entry, 'user')
        if (typeof author?.login !== 'string') continue
        // Hidden bot state (closed <!-- … --> blocks) goes before the cut, so the 500 characters kept are ones a reader sees.
        const body = typeof entry.body === 'string' ? stripHtmlComments(stripCommandoPrMarkers(entry.body)).trim() : ''
        // A comment with nothing visible left asks for nothing; an empty review still means changes requested.
        if (!body && kind !== 1) continue
        comments.push({ id: `${kind}:${entry.id}`, author: author.login, body: body.slice(0, 500),
          url: typeof entry.html_url === 'string' ? entry.html_url : '' })
      }
    }
    return comments
  }

  private detailKey(repo: string, number: number): string { return `${repo.toLowerCase()}#${number}/` }

  private invalidateDetailCaches(repo: string, number?: number): void {
    const prefix = number === undefined ? `${repo.toLowerCase()}#` : this.detailKey(repo, number)
    this.metadataCache.invalidate(prefix)
    this.commentPagesCache.invalidate(prefix)
    this.reviewThreadsCache.invalidate(prefix)
    this.checksCache.invalidate(prefix)
  }

  private invalidateChangedReferences(list: PrList | PanePrList): void {
    for (const item of [...list.pullRequests, ...'impacted' in list ? list.impacted ?? [] : []]) {
      const repo = 'repo' in list ? list.repo : (item as PanePrSummary).repo
      const summary = 'repo' in list ? item as PrSummary : (item as PanePrSummary).preview
      if (!summary) continue
      const key = this.detailKey(repo, item.number)
      const cached = this.metadataCache.peek(key)
      if (!cached) continue
      const head = optionalObject(cached, 'head')
      const base = optionalObject(cached, 'base')
      if ((summary.headRefOid && summary.headRefOid !== head?.sha)
        || (summary.baseRefOid && summary.baseRefOid !== base?.sha)
        || (summary.baseRefName && summary.baseRefName !== base?.ref)) this.invalidateDetailCaches(repo, item.number)
    }
  }

  private metadata(repo: string, number: number, refresh = false) {
    return this.metadataCache.read(this.detailKey(repo, number), async () => {
      const pr = parseGhObject(await this.ghRead(['api', `repos/${repo}/pulls/${number}`]))
      const head = requiredString(objectField(pr, 'head'), 'sha')
      if (!/^[a-f0-9]{40}$/i.test(head)) throw invalidUpstream()
      return pr
    }, refresh)
  }

  /** Title and state for a chat PR chip; shares PR Quick Look's cached metadata read. At most four run at once. */
  async pullRequestSummary(repoInput: unknown, numberInput: unknown): Promise<PrChipSummary> {
    const repo = validateRepo(repoInput)
    const number = validatePrNumber(numberInput)
    // A finished read hands its slot straight to the next waiter.
    if (this.summaryReads >= MAX_CONCURRENT_SUMMARIES) await new Promise<void>((resolve) => this.summaryWaiters.push(resolve))
    else this.summaryReads++
    let pr: JsonRecord
    try {
      pr = (await this.metadata(repo, number)).value
    } finally {
      const next = this.summaryWaiters.shift()
      if (next) next()
      else this.summaryReads--
    }
    const user = optionalObject(pr, 'user')
    const head = optionalObject(pr, 'head')
    const state = pr.merged === true || typeof pr.merged_at === 'string' ? 'merged'
      : pr.state === 'closed' ? 'closed' : pr.draft === true ? 'draft' : 'open'
    const summary = parsePrChipSummary({
      title: pr.title, state,
      author: typeof user?.login === 'string' ? user.login : undefined,
      branch: typeof head?.ref === 'string' ? head.ref : undefined,
    })
    if (!summary) throw invalidUpstream()
    return summary
  }

  async pullRequestDetails(repoInput: unknown, numberInput: unknown, options: { refresh?: boolean } = {}): Promise<PrDetails> {
    const repo = validateRepo(repoInput)
    const number = validatePrNumber(numberInput)
    const [threadSnapshot, metadata, ...pages] = await Promise.all([
      this.reviewThreadsCache.read(this.detailKey(repo, number), () => this.pullRequestReviewThreads(repo, number), options.refresh)
        .catch((cause: unknown) => {
          if (!(cause instanceof PrServiceError) || cause.code !== 'rate_limited') throw cause
          return { value: new Map<number, PrReviewThread>(), fetchedAt: 0, stale: true, retryAt: cause.retryAt, warning: cause.message }
        }),
      this.metadata(repo, number, options.refresh),
      ...[0, 1, 2].map((kind) => this.commentPages(repo, number, kind, options.refresh)),
    ])
    const pr = metadata.value
    const head = requiredString(objectField(pr, 'head'), 'sha')
    const checkSnapshot = await this.checksCache.read(`${this.detailKey(repo, number)}${head}`, () => this.fetchChecks(repo, head), options.refresh)
    const checks = checkSnapshot.value
    const reviewThreads = threadSnapshot.value
    const conversation: import('../shared/pr-quick-look.js').PrConversationEntry[] = []
    pages.forEach((snapshot, kind) => {
      for (const entry of snapshot.value) {
        if (!isRecord(entry)) throw invalidUpstream()
        const user = optionalObject(entry, 'user')
        conversation.push({
          id: `${kind}:${entry.id}`,
          author: typeof user?.login === 'string' ? user.login : 'someone',
          body: typeof entry.body === 'string' ? stripCommandoPrMarkers(entry.body) : '',
          url: typeof entry.html_url === 'string' ? entry.html_url : '',
          createdAt: typeof entry.submitted_at === 'string' ? entry.submitted_at : typeof entry.created_at === 'string' ? entry.created_at : '',
          kind: kind === 1 && typeof entry.state === 'string' ? entry.state.toLowerCase().replaceAll('_', ' ') : kind === 2 ? 'inline comment' : 'comment',
          ...(typeof entry.path === 'string' ? { path: entry.path } : {}),
          ...(typeof entry.line === 'number' ? { line: entry.line } : {}),
          // An outdated comment has no current line; keep where it was written.
          ...(kind === 2 && typeof entry.line !== 'number' && typeof entry.original_line === 'number' ? { originalLine: entry.original_line } : {}),
          // Only a thread's first comment carries code context; replies share it.
          ...(kind === 2 && typeof entry.in_reply_to_id !== 'number' && typeof entry.diff_hunk === 'string' ? { diffHunk: diffHunkTail(entry.diff_hunk) } : {}),
          ...(typeof entry.in_reply_to_id === 'number' ? { replyTo: entry.in_reply_to_id } : {}),
          ...(kind === 2 && typeof entry.id === 'number' ? { commentId: entry.id } : {}),
          ...(kind === 2 && reviewThreads.has(Number(entry.id)) ? { thread: reviewThreads.get(Number(entry.id)) } : {}),
          ...(kind === 1 && typeof entry.id === 'number' ? { reviewId: entry.id }
            : kind === 2 && typeof entry.pull_request_review_id === 'number' ? { reviewId: entry.pull_request_review_id } : {}),
        })
      }
    })
    conversation.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const base = optionalObject(pr, 'base')
    const snapshots = [metadata, threadSnapshot, checkSnapshot, ...pages]
    const stale = snapshots.filter((snapshot) => snapshot.stale)
    return { body: typeof pr.body === 'string' ? stripCommandoPrMarkers(pr.body) : '', conversation, checks, headOid: head,
      fetchedAt: { metadata: metadata.fetchedAt, conversation: Math.min(...(threadSnapshot.fetchedAt ? [threadSnapshot.fetchedAt] : []), ...pages.map((page) => page.fetchedAt)), checks: checkSnapshot.fetchedAt },
      ...(stale.length ? { stale: true, retryAt: Math.max(...stale.map((snapshot) => snapshot.retryAt ?? 0)), warning: stale[0].warning } : {}),
      ...(threadSnapshot.fetchedAt ? { unresolvedThreads: [...reviewThreads.values()].filter((thread) => !thread.isResolved).length } : {}),
      ...(base && typeof base.ref === 'string' && typeof base.sha === 'string' ? { mergeTarget: { branch: base.ref, oid: base.sha } } : {}) }
  }

  private async fetchChecks(repo: string, head: string): Promise<PrDetails['checks']> {
    const root = `repos/${repo}`
    const checkOutputs = await Promise.all([
      this.ghRead(['api', `${root}/commits/${head}/check-runs?per_page=100`, '--paginate', '--slurp']),
      this.ghRead(['api', `${root}/commits/${head}/statuses?per_page=100`, '--paginate', '--slurp']),
    ])
    const checkPages: unknown = JSON.parse(checkOutputs[0])
    const statusPages: unknown = JSON.parse(checkOutputs[1])
    if (!Array.isArray(checkPages) || !Array.isArray(statusPages) || !statusPages.every(Array.isArray)) throw invalidUpstream()
    const checks: import('../shared/pr-quick-look.js').PrDetails['checks'] = []
    const seen = new Set<string>()
    const runs = checkPages.flatMap((page: unknown) => {
      if (!isRecord(page) || !Array.isArray(page.check_runs)) throw invalidUpstream()
      return page.check_runs
    }).sort((a: JsonRecord, b: JsonRecord) => Number(b.id) - Number(a.id))
    for (const run of runs) {
      if (!isRecord(run)) throw invalidUpstream()
      const name = requiredString(run, 'name')
      const key = `${name}:${isRecord(run.app) ? run.app.id : ''}`
      if (seen.has(key)) continue
      seen.add(key)
      checks.push({ name, state: run.status !== 'completed' ? 'pending' : ['success', 'neutral', 'skipped'].includes(String(run.conclusion)) ? 'pass' : 'fail', url: typeof run.html_url === 'string' ? run.html_url : '' })
    }
    for (const status of statusPages.flat()) {
      if (!isRecord(status)) throw invalidUpstream()
      const name = requiredString(status, 'context')
      if (seen.has(`status:${name}`)) continue
      seen.add(`status:${name}`)
      checks.push({ name, state: status.state === 'pending' ? 'pending' : status.state === 'success' ? 'pass' : 'fail', url: typeof status.target_url === 'string' ? status.target_url : '' })
    }
    return checks
  }

  private async pullRequestReviewThreads(repo: string, number: number): Promise<Map<number, import('../shared/pr-quick-look.js').PrReviewThread>> {
    const [owner, name] = repo.split('/')
    const result = new Map<number, import('../shared/pr-quick-look.js').PrReviewThread>()
    let cursor: string | undefined
    const seen = new Set<string>()
    do {
      const payload = parseGhObject(await this.ghRead([
        'api', 'graphql', '-f', `query=${REVIEW_THREADS_QUERY}`,
        '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`,
        ...(cursor ? ['-f', `cursor=${cursor}`] : []),
      ]))
      const data = this.graphqlData(payload)
      const repository = optionalObject(data, 'repository')
      const pr = repository && optionalObject(repository, 'pullRequest')
      if (!pr) throw new PrServiceError(404, 'pr_not_found', 'Pull request was not found')
      const connection = objectField(pr, 'reviewThreads')
      for (const node of nodes(pr, 'reviewThreads')) {
        const root = nodes(node, 'comments')[0]
        if (!root) continue
        const thread = {
          id: requiredString(node, 'id'), commentId: requiredNumber(root, 'databaseId'),
          isResolved: requiredBoolean(node, 'isResolved'), viewerCanReply: requiredBoolean(node, 'viewerCanReply'),
          viewerCanResolve: requiredBoolean(node, 'viewerCanResolve'), viewerCanUnresolve: requiredBoolean(node, 'viewerCanUnresolve'),
          ...(typeof node.isOutdated === 'boolean' ? { isOutdated: node.isOutdated } : {}),
        }
        result.set(thread.commentId, thread)
      }
      const page = objectField(connection, 'pageInfo')
      if (!requiredBoolean(page, 'hasNextPage')) break
      cursor = requiredString(page, 'endCursor')
      if (!cursor || seen.has(cursor)) throw invalidUpstream()
      seen.add(cursor)
    } while (cursor)
    return result
  }

  private graphqlData(payload: JsonRecord): JsonRecord {
    if (Array.isArray(payload.errors) && payload.errors.length) {
      const message = payload.errors.find((error) => isRecord(error) && typeof error.message === 'string')
      throw new PrServiceError(502, 'github_failed', isRecord(message) ? String(message.message) : 'GitHub returned errors for the review thread request')
    }
    return objectField(payload, 'data')
  }

  async actOnReviewThread(repoInput: unknown, numberInput: unknown, threadInput: unknown, actionInput: unknown, bodyInput?: unknown): Promise<{ ok: true }> {
    const repo = validateRepo(repoInput)
    const number = validatePrNumber(numberInput)
    if (typeof threadInput !== 'string' || !/^[A-Za-z0-9_=-]{1,256}$/.test(threadInput)) {
      throw new PrServiceError(400, 'invalid_request', 'A valid review thread id is required')
    }
    if (actionInput !== 'reply' && actionInput !== 'resolve' && actionInput !== 'reopen') {
      throw new PrServiceError(400, 'invalid_request', 'action must be reply, resolve, or reopen')
    }
    if (actionInput === 'reply' && (typeof bodyInput !== 'string' || !bodyInput.trim() || bodyInput.length > 60_000)) {
      throw new PrServiceError(400, 'invalid_request', 'Reply must contain text and be at most 60,000 characters')
    }
    // Verify ownership and current permissions rather than trusting a client-supplied node id.
    const current = this.graphqlData(parseGhObject(await this.runner([
      'api', 'graphql', '-f', `query=query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread {
        id isResolved viewerCanReply viewerCanResolve viewerCanUnresolve
        pullRequest { number repository { nameWithOwner } }
      } } }`, '-f', `id=${threadInput}`,
    ])))
    const thread = optionalObject(current, 'node')
    const pr = thread && optionalObject(thread, 'pullRequest')
    if (!thread || !pr || pr.number !== number || requiredString(objectField(pr, 'repository'), 'nameWithOwner').toLowerCase() !== repo.toLowerCase()) {
      throw new PrServiceError(404, 'thread_not_found', 'Review thread was not found on this pull request')
    }
    // Concurrent resolution/reopening is already a successful outcome.
    if (actionInput !== 'reply' && thread.isResolved === (actionInput === 'resolve')) {
      this.invalidateReviewThreadCaches(repo, number)
      return { ok: true }
    }
    const permission = actionInput === 'reply' ? 'viewerCanReply' : actionInput === 'resolve' ? 'viewerCanResolve' : 'viewerCanUnresolve'
    if (thread[permission] !== true) throw new PrServiceError(403, 'thread_action_forbidden', 'GitHub does not allow you to perform this action on this thread')
    try {
      const field = actionInput === 'reply' ? 'addPullRequestReviewThreadReply' : actionInput === 'resolve' ? 'resolveReviewThread' : 'unresolveReviewThread'
      const query = actionInput === 'reply'
        ? 'mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) { comment { id } } }'
        : `mutation($id: ID!) { ${field}(input: {threadId: $id}) { thread { id isResolved } } }`
      const data = this.graphqlData(parseGhObject(await this.runner([
        'api', 'graphql', '-f', `query=${query}`, '-f', `id=${threadInput}`,
        ...(actionInput === 'reply' ? ['-f', `body=${bodyInput}`] : []),
      ])))
      const mutation = objectField(data, field)
      const written = objectField(mutation, actionInput === 'reply' ? 'comment' : 'thread')
      requiredString(written, 'id')
      if (actionInput !== 'reply' && written.isResolved !== (actionInput === 'resolve')) throw invalidUpstream()
      return { ok: true }
    } finally {
      // Even a failed/ambiguous write may have changed GitHub state.
      this.invalidateReviewThreadCaches(repo, number)
    }
  }

  private invalidateReviewThreadCaches(repo: string, number: number): void {
    this.invalidateDetailCaches(repo, number)
    this.entities.invalidate(repo)
    for (const key of this.listCache.keys()) {
      if (key.toLowerCase().startsWith(`${repo.toLowerCase()}::`)) this.listCache.delete(key)
    }
    this.paneListCache.clear()
    for (const key of this.threadsCache.keys()) {
      if (key.toLowerCase() === `${repo.toLowerCase()}#${number}`) this.threadsCache.delete(key)
    }
  }

  async pullRequestConflicts(repoInput: unknown, numberInput: unknown): Promise<import('../shared/pr-quick-look.js').PrConflicts> {
    const repo = validateRepo(repoInput)
    const number = validatePrNumber(numberInput)
    const pr = parseGhObject(await this.ghRead(['api', `repos/${repo}/pulls/${number}`]))
    const base = objectField(pr, 'base')
    const head = objectField(pr, 'head')
    const refs = { baseRefName: requiredString(base, 'ref'), baseOid: requiredString(base, 'sha'), headRefName: requiredString(head, 'ref'), headOid: requiredString(head, 'sha') }
    if (pr.state !== 'open') return { ...refs, state: 'not-open', files: [], messages: [], truncated: false, fetchedAt: this.now() }
    return this.conflictInspector.inspect({ ...refs, repo, number })
  }

  async pullRequestDiff(repoInput: unknown, numberInput: unknown, against: 'main' | 'pr' = 'main'): Promise<import('../shared/pr-quick-look.js').PrRemoteDiff> {
    const repo = validateRepo(repoInput)
    const number = validatePrNumber(numberInput)
    const pr = parseGhObject(await this.ghRead(['api', `repos/${repo}/pulls/${number}`]))
    const head = requiredString(objectField(pr, 'head'), 'sha')
    if (!/^[a-f0-9]{40}$/i.test(head)) throw invalidUpstream()
    if (against === 'pr') {
      // GitHub's "Files changed": the PR against its own base, which still means something once it has merged.
      const base = requiredString(objectField(pr, 'base'), 'sha')
      const pages: unknown = JSON.parse(await this.ghRead(['api', `repos/${repo}/pulls/${number}/files?per_page=100`, '--paginate', '--slurp']))
      if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw invalidUpstream()
      const files = pages.flat().map(remoteDiffFile)
      return { base, head, files, truncated: files.length >= PR_FILES_LIMIT }
    }
    // GitHub's main is the remote origin/main, independent of local worktree state.
    const main = parseGhObject(await this.ghRead(['api', `repos/${repo}/commits/main`]))
    const base = requiredString(main, 'sha')
    if (!/^[a-f0-9]{40}$/i.test(base)) throw invalidUpstream()
    const comparison = parseGhObject(await this.ghRead(['api', `repos/${repo}/compare/${base}...${head}`]))
    if (!Array.isArray(comparison.files)) throw invalidUpstream()
    const files = comparison.files.map(remoteDiffFile)
    return { base, head, files, truncated: files.length >= 300 }
  }

  async listUnresolvedThreads(repoInput: unknown, numberInput: unknown): Promise<PrThreads> {
    const repo = validateRepo(repoInput)
    const number = validatePrNumber(numberInput)
    const key = `${repo}#${number}`
    const cached = this.threadsCache.get(key)
    if (cached && this.now() - cached.at < this.listTtlMs) return cached.promise
    const promise = this.fetchUnresolvedThreads(repo, number)
    const entry = { at: this.now(), promise }
    this.threadsCache.set(key, entry)
    promise.catch(() => {
      if (this.threadsCache.get(key) === entry) this.threadsCache.delete(key)
    })
    return promise
  }

  private async fetchUnresolvedThreads(repo: string, number: number): Promise<PrThreads> {
    const [owner, name] = repo.split('/', 2) as [string, string]
    const output = await this.ghRead([
      'api', 'graphql',
      '-f', `query=${THREADS_QUERY}`,
      '-f', `owner=${owner}`,
      '-f', `name=${name}`,
      '-F', `number=${number}`,
    ])
    let payload: unknown
    try {
      payload = JSON.parse(output)
    } catch {
      throw invalidUpstream()
    }
    if (!isRecord(payload)) throw invalidUpstream()
    const data = objectField(payload, 'data')
    const repository = optionalObject(data, 'repository')
    const pullRequest = repository ? optionalObject(repository, 'pullRequest') : null
    if (!pullRequest) throw new PrServiceError(404, 'pr_not_found', `Pull request ${repo}#${number} was not found`)
    const connection = objectField(pullRequest, 'reviewThreads')
    const threadNodes = nodes(pullRequest, 'reviewThreads')
    const totalCount = typeof connection.totalCount === 'number' ? connection.totalCount : threadNodes.length
    const threads: PrThreadExcerpt[] = []
    for (const thread of threadNodes) {
      if (thread.isResolved !== false) continue
      const comment = nodes(thread, 'comments')[0] ?? null
      const commentAuthor = comment ? optionalObject(comment, 'author') : null
      const body = comment && typeof comment.body === 'string' ? comment.body : ''
      threads.push({
        path: typeof thread.path === 'string' ? thread.path : null,
        author: commentAuthor && typeof commentAuthor.login === 'string' ? commentAuthor.login : null,
        excerpt: body.replace(/\s+/g, ' ').trim().slice(0, THREAD_EXCERPT_CHARS),
      })
    }
    return {
      repo,
      number,
      threads,
      truncated: totalCount > threadNodes.length,
      fetchedAt: this.now(),
    }
  }

  /** An image attached to a PR body or comment, downloaded with the gh user's login so private repos work. */
  githubAsset(urlInput: unknown): Promise<GithubAsset> {
    const url = githubAssetUrl(urlInput)
    if (!url) return Promise.reject(new PrServiceError(400, 'invalid_request', 'Not a GitHub attachment URL'))
    const cached = this.assetCache.get(url)
    if (cached) return cached
    const asset = this.githubToken().then((token) => fetchGithubAsset(url, token, this.assetFetcher))
    this.assetCache.set(url, asset)
    asset.catch(() => { if (this.assetCache.get(url) === asset) this.assetCache.delete(url) })
    while (this.assetCache.size > GITHUB_ASSET_CACHE_SIZE) this.assetCache.delete(this.assetCache.keys().next().value!)
    return asset
  }

  /**
   * Merge scopes the gh token lacks, so the UI can warn before a merge fails.
   * Empty when gh can't say (older gh, fine-grained tokens), as that isn't known to be missing.
   */
  missingMergeScopes(): Promise<string[]> {
    const cached = this.tokenScopesCache
    if (cached && this.now() - cached.at < TOKEN_SCOPES_TTL_MS) return cached.promise
    const promise = this.runner(['auth', 'status', '--json', 'hosts'])
      .then((output) => missingMergeScopes(output))
      .catch(() => [])
    this.tokenScopesCache = { at: this.now(), promise }
    return promise
  }

  private githubToken(): Promise<string> {
    const cached = this.githubTokenCache
    if (cached && this.now() - cached.at < GITHUB_TOKEN_TTL_MS) return cached.promise
    const promise = this.runner(['auth', 'token']).then((output) => {
      const token = output.trim()
      if (!token) throw new PrServiceError(401, 'github_auth_required', 'gh is not logged in on the daemon host')
      return token
    })
    const entry = { at: this.now(), promise }
    this.githubTokenCache = entry
    promise.catch(() => { if (this.githubTokenCache === entry) this.githubTokenCache = null })
    return promise
  }

  async listRepos(): Promise<PrRepoOption[]> {
    const preferences = await this.preferences.read()
    const pinned = preferences.pinnedRepos
    const recent = preferences.lastRepo
      ? [preferences.lastRepo, ...preferences.recentRepos]
      : preferences.recentRepos
    let suggested: string[] = []
    try {
      suggested = await this.suggestedRepos()
    } catch {
      // Suggestions are best-effort; auth problems surface on the PR list call instead.
    }
    // GitHub repo names are case-insensitive; search returns canonical casing while
    // pins keep whatever the user typed, so dedupe on the lowercased name.
    const seen = new Set(pinned.map((nameWithOwner) => nameWithOwner.toLowerCase()))
    const options: PrRepoOption[] = pinned.map((nameWithOwner) => ({ nameWithOwner, pinned: true }))
    for (const nameWithOwner of [...recent, ...suggested]) {
      const key = nameWithOwner.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      options.push({ nameWithOwner, pinned: false })
    }
    return options
  }

  repoForPath(pathInput: unknown): Promise<string | null> {
    if (typeof pathInput !== 'string' || !pathInput.startsWith('/')) return Promise.resolve(null)
    const cached = this.repoContextCache.get(pathInput)
    if (cached && this.now() - cached.at < this.repoContextTtlMs) return cached.promise
    const promise = this.resolveRepoForPath(pathInput)
    const entry = { at: this.now(), promise }
    this.repoContextCache.set(pathInput, entry)
    promise.catch(() => {
      if (this.repoContextCache.get(pathInput) === entry) this.repoContextCache.delete(pathInput)
    })
    return promise
  }

  private async resolveRepoForPath(path: string): Promise<string | null> {
    try {
      const root = (await this.gitRunner(['rev-parse', '--show-toplevel'], path)).trim()
      if (!root.startsWith('/')) return null
      const branch = (await this.gitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], root)).trim()
      if (!branch || branch === 'HEAD') return null
      const remote = (await this.gitRunner([
        'for-each-ref',
        '--format=%(upstream:remotename)',
        `refs/heads/${branch}`,
      ], root)).trim()
      if (!remote || remote === '.') return null
      const remoteUrl = await this.gitRunner(['remote', 'get-url', remote], root)
      return repoFromGithubRemote(remoteUrl)
    } catch {
      return null
    }
  }

  private suggestedRepos(): Promise<string[]> {
    if (this.suggestionsCache && this.now() - this.suggestionsCache.at < this.reposTtlMs) {
      return this.suggestionsCache.promise
    }
    const promise = this.fetchSuggestedRepos()
    const entry = { at: this.now(), promise }
    this.suggestionsCache = entry
    promise.catch(() => {
      if (this.suggestionsCache === entry) this.suggestionsCache = null
    })
    return promise
  }

  private async fetchSuggestedRepos(): Promise<string[]> {
    const output = await this.runner([
      'search', 'prs', '--author=@me', '--sort=updated', '--order=desc', '--limit', '50', '--json', 'repository',
    ])
    let payload: unknown
    try {
      payload = JSON.parse(output)
    } catch {
      throw invalidUpstream()
    }
    if (!Array.isArray(payload)) throw invalidUpstream()
    const repos: string[] = []
    for (const entry of payload) {
      if (!isRecord(entry)) continue
      const repository = optionalObject(entry, 'repository')
      const nameWithOwner = repository && typeof repository.nameWithOwner === 'string' ? repository.nameWithOwner : null
      if (nameWithOwner && REPO_PATTERN.test(nameWithOwner) && !repos.includes(nameWithOwner)) {
        repos.push(nameWithOwner)
      }
    }
    return repos
  }

  getPreferences(): Promise<PrPreferences> {
    return this.preferences.read()
  }

  updatePreferences(input: unknown): Promise<PrPreferences> {
    return this.preferences.update(input)
  }
}
