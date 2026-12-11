import type { IncomingMessage, ServerResponse } from 'node:http'
import { PrService, PrServiceError, validatePrNumber, validateRepo } from './prs.js'
import { autofixStatus, setAutofixEnabled, type PrAutofixWatcher } from './pr-autofix.js'
import { PrConflictError } from './pr-conflicts.js'
import { validateTmuxPaneId } from './tmux-pane-actions.js'
import { MAX_PR_PATCH_BYTES, renderPrDiff } from './pr-diff-render.js'

const ROOT = '/api/prs'
const MAX_BODY_BYTES = 64 * 1024

type PrsApiDependencies = {
  panePath: (paneId: string) => string | undefined
  paneTargetId: (paneId: string) => string | undefined
  autofix?: PrAutofixWatcher
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(body)
}

async function readBody(request: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';', 1)[0]?.trim() !== 'application/json') {
    throw new PrServiceError(415, 'invalid_request', 'Content-Type must be application/json')
  }
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > maxBytes) {
      throw new PrServiceError(413, 'invalid_request', 'Request body is too large')
    }
    chunks.push(buffer)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new PrServiceError(400, 'invalid_request', 'Request body is not valid JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PrServiceError(400, 'invalid_request', 'Request body must be an object')
  }
  return value as Record<string, unknown>
}

export async function handlePrsApi(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: PrService,
  dependencies: PrsApiDependencies,
): Promise<boolean> {
  if (url.pathname !== ROOT && !url.pathname.startsWith(`${ROOT}/`)) return false
  const path = url.pathname.slice(ROOT.length).split('/').filter(Boolean).map(decodeURIComponent)

  try {
    if (path.length === 1 && path[0] === 'autofix') {
      if (request.method !== 'GET' && request.method !== 'PUT') {
        response.setHeader('Allow', 'GET, PUT')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const watcher = dependencies.autofix
      if (!watcher) throw new PrServiceError(503, 'autofix_unavailable', 'CI monitoring is unavailable')
      if (request.method === 'GET') {
        const state = await watcher.store.get(validateRepo(url.searchParams.get('repo')), validatePrNumber(url.searchParams.get('number')))
        json(response, 200, { status: state ? autofixStatus(state) : null })
        return true
      }
      const body = await readBody(request)
      const repo = validateRepo(body.repo)
      const number = validatePrNumber(body.number)
      if (typeof body.enabled !== 'boolean') throw new PrServiceError(400, 'invalid_request', 'enabled must be a boolean')
      const enabled = body.enabled
      let targetId: string | undefined
      if (enabled) {
        let paneId: string
        try { paneId = validateTmuxPaneId(body.paneId) } catch { throw new PrServiceError(400, 'invalid_request', 'Invalid tmux pane id') }
        targetId = dependencies.paneTargetId(paneId)
        if (!targetId) throw new PrServiceError(404, 'pane_not_found', 'Pane no longer exists')
        if (!watcher.hasTarget(targetId)) throw new PrServiceError(409, 'agent_not_found', 'Pane has no agent chat')
        const list = await service.listPanePullRequests(targetId)
        const pr = list.pullRequests.find((pr) => pr.repo.toLowerCase() === repo.toLowerCase() && pr.number === number)
        if (!pr) throw new PrServiceError(404, 'pr_not_linked', 'PR is not linked to this pane')
        if (pr.state !== 'open') throw new PrServiceError(409, 'pr_not_open', 'PR is no longer open')
      }
      let state = await watcher.store.update(repo, number, (current) => targetId
        ? setAutofixEnabled(current, repo, number, targetId, enabled)
        : current ? setAutofixEnabled(current, repo, number, current.targetId, false) : null)
      await watcher.store.setDefaultChoice(enabled, Date.now())
      // Act on failures and comments already on the PR instead of waiting for the next poll.
      if (state?.enabled) {
        await watcher.check(repo, number)
        state = await watcher.store.get(repo, number)
      }
      json(response, 200, { status: state ? autofixStatus(state) : null })
      return true
    }
    if (path.length === 1 && path[0] === 'diff-render') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const body = await readBody(request, MAX_PR_PATCH_BYTES * 6 + 32 * 1024)
      json(response, 200, { ansi: await renderPrDiff(body.path, body.patch, body.width) })
      return true
    }
    if (path.length === 1 && path[0] === 'stack') {
      if (request.method === 'GET') {
        json(response, 200, { stack: await service.stacks.get(url.searchParams.get('repo'), url.searchParams.get('number')) })
      } else if (request.method === 'POST') {
        const body = await readBody(request)
        json(response, 200, { stack: await service.stacks.link(body.repo, body.numbers) })
      } else {
        response.setHeader('Allow', 'GET, POST')
        json(response, 405, { error: 'Method not allowed' })
      }
      return true
    }
    if (path.length === 1 && path[0] === 'stacked-pr') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const body = await readBody(request)
      let targetId: string | undefined
      if (body.paneId !== undefined) {
        let paneId: string
        try { paneId = validateTmuxPaneId(body.paneId) } catch { throw new PrServiceError(400, 'invalid_request', 'Invalid tmux pane id') }
        targetId = dependencies.paneTargetId(paneId)
        if (!targetId) throw new PrServiceError(404, 'pane_not_found', 'The creating pane no longer exists')
      }
      const created = await service.stacks.create(body.repo, body.parentNumber, body, targetId)
      if (targetId) await service.recordPanePullRequests(targetId, [{ repo: validateRepo(body.repo), number: created.pullRequest.number }])
      json(response, 201, created)
      return true
    }
    if (path.length === 0) {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const refresh = url.searchParams.get('refresh')
      if (refresh !== null && refresh !== '1') {
        throw new PrServiceError(400, 'invalid_request', 'Refresh must be 1')
      }
      json(response, 200, {
        list: await service.listPullRequests(
          url.searchParams.get('repo'),
          url.searchParams.get('state'),
          { refresh: refresh === '1', scope: (url.searchParams.get('scope') ?? 'mine') as import('./prs.js').PrScope },
        ),
      })
      return true
    }

    if (path.length === 1 && path[0] === 'thread-action') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const body = await readBody(request)
      json(response, 200, await service.actOnReviewThread(body.repo, body.number, body.threadId, body.action, body.body))
      return true
    }

    if (path.length === 1 && path[0] === 'token-scopes') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      json(response, 200, { missingScopes: await service.missingMergeScopes() })
      return true
    }

    if (path.length === 1 && path[0] === 'merge') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const body = await readBody(request)
      json(response, 200, body.baseRefName === undefined
        ? await service.mergePullRequest(body.repo, body.number, body.headRefOid)
        : await service.mergePullRequest(body.repo, body.number, body.headRefOid, body.baseRefName))
      return true
    }

    if (path.length === 1 && path[0] === 'asset') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const asset = await service.githubAsset(url.searchParams.get('url'))
      response.writeHead(200, {
        'Cache-Control': 'private, max-age=86400',
        'Content-Length': asset.bytes.length,
        'Content-Type': asset.contentType,
        // SVGs can carry script; opened directly, this keeps them inert on the daemon's origin.
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
        'X-Content-Type-Options': 'nosniff',
      })
      response.end(asset.bytes)
      return true
    }

    if (path.length === 1 && (path[0] === 'details' || path[0] === 'diff' || path[0] === 'conflicts')) {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const repo = url.searchParams.get('repo')
      const number = url.searchParams.get('number')
      json(response, 200, path[0] === 'details'
        ? { details: await service.pullRequestDetails(repo, number, { refresh: url.searchParams.get('refresh') === '1' }) }
        : path[0] === 'conflicts' ? { conflicts: await service.pullRequestConflicts(repo, number) }
        : { diff: await service.pullRequestDiff(repo, number, url.searchParams.get('base') === 'pr' ? 'pr' : 'main') })
      return true
    }

    if (path.length === 1 && (path[0] === 'details' || path[0] === 'diff')) {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      const repo = url.searchParams.get('repo')
      const number = url.searchParams.get('number')
      json(response, 200, path[0] === 'details'
        ? { details: await service.pullRequestDetails(repo, number, { refresh: url.searchParams.get('refresh') === '1' }) }
        : { diff: await service.pullRequestDiff(repo, number) })
      return true
    }

    if (path.length === 1 && path[0] === 'summary') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      json(response, 200, { summary: await service.pullRequestSummary(url.searchParams.get('repo'), url.searchParams.get('number')) })
      return true
    }

    if (path.length === 1 && path[0] === 'threads') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      json(response, 200, {
        threads: await service.listUnresolvedThreads(url.searchParams.get('repo'), url.searchParams.get('number')),
      })
      return true
    }

    if (path.length === 1 && path[0] === 'pane') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      let paneId: string
      try {
        paneId = validateTmuxPaneId(url.searchParams.get('paneId'))
      } catch {
        throw new PrServiceError(400, 'invalid_request', 'Invalid tmux pane id')
      }
      const targetId = dependencies.paneTargetId(paneId)
      if (!targetId) throw new PrServiceError(404, 'pane_not_found', 'Tmux pane does not exist')
      const refresh = url.searchParams.get('refresh')
      if (refresh !== null && refresh !== '1') throw new PrServiceError(400, 'invalid_request', 'Refresh must be 1')
      const background = url.searchParams.get('background')
      if (background !== null && background !== '1') throw new PrServiceError(400, 'invalid_request', 'Background must be 1')
      json(response, 200, { list: await service.listPanePullRequests(targetId, { refresh: refresh === '1', background: background === '1' }) })
      return true
    }

    if (path.length === 1 && path[0] === 'repos') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      json(response, 200, { repos: await service.listRepos() })
      return true
    }

    if (path.length === 1 && path[0] === 'repo') {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET')
        json(response, 405, { error: 'Method not allowed' })
        return true
      }
      let paneId: string
      try {
        paneId = validateTmuxPaneId(url.searchParams.get('paneId'))
      } catch {
        throw new PrServiceError(400, 'invalid_request', 'Invalid tmux pane id')
      }
      const panePath = dependencies.panePath(paneId)
      if (!panePath) throw new PrServiceError(404, 'pane_not_found', 'Tmux pane does not exist')
      json(response, 200, { repo: await service.repoForPath(panePath) })
      return true
    }

    if (path.length === 1 && path[0] === 'prefs') {
      if (request.method === 'GET') {
        json(response, 200, { prefs: await service.getPreferences() })
      } else if (request.method === 'PUT') {
        json(response, 200, { prefs: await service.updatePreferences(await readBody(request)) })
      } else {
        response.setHeader('Allow', 'GET, PUT')
        json(response, 405, { error: 'Method not allowed' })
      }
      return true
    }

    json(response, 404, { error: 'Not found' })
  } catch (error) {
    if (error instanceof PrServiceError) {
      if (error.retryAt) response.setHeader('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))))
      json(response, error.status, { error: error.message, code: error.code, ...(error.retryAt ? { retryAt: error.retryAt } : {}) })
    } else if (error instanceof PrConflictError) {
      json(response, error.status, { error: error.message, code: 'conflict_inspection_failed' })
    } else {
      console.error('[commando] PR request failed', error)
      json(response, 500, { error: 'PR request failed', code: 'internal_error' })
    }
  }
  return true
}
