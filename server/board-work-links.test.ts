import { describe, expect, it } from 'vitest'
import { boardInput, BoardStore } from './boards.js'
import type { PanePrSummary, PrSummary } from '../shared/pr-types.js'
import { boardItemKeyForPr } from '../shared/board.js'
const target = '00000000-0000-4000-8000-000000000001'
const ticket = 'https://linear.app/team/issue/KEY-123/duplicate-profiles-after-relogin'
const prKey = boardItemKeyForPr('owner/repo', 231)
function add(s: BoardStore, url = ticket, group?: string, beside?: string) { return s.upsert(target, boardInput({ url }, 'agent'), group, beside) }
function pr(s: BoardStore, fields: { title?: string; headRefName?: string; bodyExcerpt?: string; number?: number; repo?: string } = {}) { s.capturePr(target, { repo: 'owner/repo', number: 231, title: 'Fix profiles', ...fields }) }

describe('Board work links and related placement', () => {
  it('enriches every capture path, preserves supplied titles, and stores service metadata', () => {
    const s = new BoardStore()
    const item = add(s)
    expect(item).toMatchObject({ title: 'KEY-123 · Duplicate profiles after relogin', ref: { service: 'linear' } })
    s.captureBrief({ targetId: target, references: [{ kind: 'issue', value: 'https://x.atlassian.net/browse/KEY-9' }] } as Parameters<BoardStore['captureBrief']>[0])
    expect(s.get(target).items[1]).toMatchObject({ title: 'KEY-9', ref: { service: 'jira' } })
    expect(s.upsert(target, boardInput({ url: 'https://figma.com/design/abc/Account-Settings', title: 'Custom' }, 'user')).title).toBe('Custom')
  })
  it('creates a PR group and appends beside an unplaced PR without pixels', () => {
    const s = new BoardStore(); pr(s)
    const item = add(s, ticket, undefined, '#231'), b = s.get(target)
    expect(b.groups).toHaveLength(1)
    expect(b.groups[0]).toMatchObject({ id: 'pr-231', title: 'Fix profiles' })
    expect(b.placements[prKey]).toMatchObject({ group: 'pr-231', x: 12, y: 40 })
    expect(b.placements[item.key]).toMatchObject({ group: 'pr-231', x: 232, y: 40 })
  })
  it('shifts later movable cards, skips fixed slots, grows groups, and leaves earlier cards alone', () => {
    const s = new BoardStore(); s.ensureGroup(target, 'g', 'agent'); pr(s)
    const before = add(s, 'https://example.com/before', 'g')
    s.place(target, prKey, { group: 'g' }, 'agent')
    const tail = add(s, 'https://example.com/tail', 'g')
    const fixed = add(s, 'https://example.com/fixed', 'g')
    s.place(target, fixed.key, { group: 'g', x: 232, y: 210 }, 'user')
    const old = s.get(target)
    const item = add(s, ticket, undefined, prKey), b = s.get(target)
    expect(b.placements[before.key]).toEqual(old.placements[before.key])
    expect(b.placements[fixed.key]).toEqual(old.placements[fixed.key])
    expect(b.placements[item.key]).toMatchObject({ x: 12, y: 210 })
    expect(b.placements[tail.key]).toMatchObject({ x: 12, y: 380 })
    expect(b.groups[0].h).toBeGreaterThan(old.groups[0].h)
    expect(() => s.placeBeside(target, fixed.key, '#231', 'user')).toThrow('fixed')
  })
  it('resolves explicit repo PR keys, rejects ambiguous numbers, and preserves a fixed target', () => {
    const s = new BoardStore(); pr(s); pr(s, { repo: 'other/repo' })
    expect(() => add(s, ticket, undefined, '#231')).toThrow('ambiguous')
    const item = add(s)
    s.place(target, prKey, { x: 900, y: 600 }, 'user')
    s.placeBeside(target, item.key, 'pr:OWNER/REPO#231', 'agent')
    expect(s.get(target).placements[prKey]).toMatchObject({ x: 900, y: 600, fixed: true })
    expect(() => s.placeBeside(target, item.key, item.key, 'agent')).toThrow('itself')
    expect(() => s.placeBeside(target, item.key, '#999', 'agent')).toThrow('does not exist')
  })
  it.each(['title', 'headRefName', 'bodyExcerpt'] as const)('associates by case-insensitive ticket id in %s, including PR data arriving later', (field) => {
    const s = new BoardStore(), item = add(s)
    expect(s.get(target).placements).toEqual({})
    pr(s, { [field]: field === 'headRefName' ? 'fix/key-123-profiles' : 'Fix key-123 profiles' })
    expect(s.get(target).placements[item.key]?.group).toBe('pr-231')
    expect(s.item(target, item.key).source).toBe('agent')
    expect(s.get(target).placements[item.key]).toMatchObject({ source: 'auto', caption: `linked from PR #231 ${field === 'headRefName' ? 'branch' : field === 'bodyExcerpt' ? 'description' : 'title'}` })
  })
  it('associates when links arrive after PRs and by exact Figma/issue URLs', () => {
    const s = new BoardStore(); pr(s, { headRefName: 'fix/KEY-123' })
    const linked = add(s)
    expect(s.get(target).placements[linked.key]?.group).toBe('pr-231')
    for (const url of ['https://figma.com/design/key/Profile?node-id=1-2', 'https://github.com/owner/repo/issues/777']) {
      const t = new BoardStore(); pr(t, { bodyExcerpt: `Design [reference](${url})` })
      const linked = add(t, url)
      expect(t.get(target).placements[linked.key]?.group).toBe('pr-231')
    }
  })
  it('keeps ambiguous matches, id prefixes, URL prefixes and manually placed or unplaced links untouched', () => {
    const s = new BoardStore(); pr(s, { title: 'KEY-1234' })
    const item = add(s); expect(s.get(target).placements[item.key]).toBeUndefined()
    pr(s, { title: 'KEY-123', number: 232 }); pr(s, { title: 'KEY-123' })
    const second = add(s, 'https://x.atlassian.net/browse/KEY-123')
    expect(s.get(target).placements[second.key]).toBeUndefined()
    const t = new BoardStore(), manual = add(t)
    t.ensureGroup(target, 'mine', 'user'); t.place(target, manual.key, { group: 'mine' }, 'user')
    pr(t, { title: 'KEY-123' }); expect(t.get(target).placements[manual.key]?.group).toBe('mine')
    t.place(target, manual.key, {}, 'user'); pr(t, { title: 'KEY-123 refreshed' })
    expect(t.get(target).placements[manual.key]).toBeUndefined()
    const u = new BoardStore(), figma = 'https://figma.com/design/key/File'
    pr(u, { bodyExcerpt: figma + '-Other' }); const unlinked = add(u, figma); expect(u.get(target).placements[unlinked.key]).toBeUndefined()
  })
})


describe('work link review regressions', () => {
  const issue = 'https://github.com/owner/repo/issues/777'
  it.each([
    { repo: 'owner/repo', title: 'Fix profiles (#777)' },
    { repo: 'owner/repo', headRefName: 'fix/#777' },
    { repo: 'other/repo', bodyExcerpt: 'Fix #777' },
    { repo: 'other/repo', bodyExcerpt: issue },
    { repo: 'other/repo', title: 'Fix owner/repo#777' },
    { repo: 'owner/repo', bodyExcerpt: 'Fix other/repo#777' },
    { repo: 'owner/repo', bodyExcerpt: 'Fix #7777' },
    { repo: 'owner/repo', title: 'Fix not-owner/repo#777' },
  ])('does not associate implicit or cross-repo GitHub issue references: %j', (fields) => {
    const s = new BoardStore(); pr(s, fields)
    const item = add(s, issue)
    expect(s.get(target).placements[item.key]).toBeUndefined()
  })
  it.each([
    { bodyExcerpt: 'Fixes #777' },
    { title: 'Fix OWNER/REPO#777' },
    { headRefName: 'owner/repo#777' },
    { bodyExcerpt: `Fixes [issue](${issue})` },
  ])('associates explicit references in the same GitHub repo: %j', (fields) => {
    const s = new BoardStore(); pr(s, fields)
    const item = add(s, issue)
    expect(s.get(target).placements[item.key]).toMatchObject({ group: 'pr-231', source: 'auto' })
  })
  it('leaves an ungrouped fixed PR unchanged and avoids occupied groups and item rectangles', () => {
    const s = new BoardStore(); pr(s)
    s.place(target, prKey, { x: 0, y: 0 }, 'user')
    s.group(target, 'occupied', { title: 'Occupied', x: 220, y: 0, w: 464, h: 222 }, 'user', true)
    const blocker = add(s, 'https://example.com/blocker')
    s.place(target, blocker.key, { x: 220, y: 234 }, 'user')
    const before = s.get(target)
    const item = add(s, ticket, undefined, '#231'), after = s.get(target)
    expect(after.placements[prKey]).toEqual(before.placements[prKey])
    expect(after.groups).toEqual(before.groups)
    expect(after.placements[blocker.key]).toEqual(before.placements[blocker.key])
    expect(after.placements[item.key]).toEqual({ x: 220, y: 404 })
  })
  it('allocates normal PR groups without overlapping existing groups', () => {
    const s = new BoardStore(); pr(s)
    s.group(target, 'occupied', { title: 'Occupied', x: 0, y: 0, w: 464, h: 222 }, 'user', true)
    add(s, ticket, undefined, '#231')
    expect(s.get(target).groups.find((g) => g.id === 'pr-231')).toMatchObject({ x: 0, y: 254 })
  })
  it.each(['%00', 'Name%00Here', '%ZZ'])('captures sanitized URL names without throwing: %s', (name) => {
    const s = new BoardStore()
    for (const url of [`https://figma.com/design/key/${name}`, `https://linear.app/t/issue/KEY-123/${name}`]) {
      s.capture(target, { key: `url:${url}`, kind: 'link', title: url, ref: { url } })
    }
    expect(s.get(target).items).toHaveLength(2)
    expect(s.get(target).items.every((i) => !/[\u0000-\u001f]/.test(i.title))).toBe(true)
  })
})


/** The exported production shape from parsePanePullRequest: matching fields live only in preview. */
function panePrWithPreview(metadata: Partial<Pick<PrSummary, 'headRefName' | 'bodyExcerpt'>>): PanePrSummary {
  const preview: PrSummary = {
    number: 231, title: 'Fix profiles', url: 'https://github.com/owner/repo/pull/231',
    state: 'open', isDraft: false, author: 'developer', bodyExcerpt: '',
    additions: 1, deletions: 0, changedFiles: 1, commitCount: 1,
    unresolvedThreads: 0, threadsTruncated: false, reviewDecision: null,
    reviews: [], requestedReviewers: [], conflicting: false, checks: null,
    createdAt: '2026-12-02T09:00:00Z', updatedAt: '2026-12-02T10:00:00Z',
    headRefName: 'fix/profiles', baseRefName: 'main', headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40),
    viewerIsAuthor: true, viewerReviewRequested: false, commandoMarker: null,
    ...metadata,
  }
  return {
    repo: 'owner/repo', preview,
    number: preview.number, title: preview.title, url: preview.url, state: preview.state, isDraft: preview.isDraft,
    createdAt: preview.createdAt, updatedAt: preview.updatedAt,
    additions: preview.additions, deletions: preview.deletions, checks: preview.checks,
    conflicting: preview.conflicting, unresolvedThreads: preview.unresolvedThreads,
    threadsTruncated: preview.threadsTruncated, reviewDecision: preview.reviewDecision,
  }
}

describe('production pane PR capture', () => {
  const figma = 'https://figma.com/design/key/Profile-Settings?node-id=1-2'
  it.each(['before', 'after'] as const)('associates links arriving %s nested PR preview metadata', (arrival) => {
    for (const [url, metadata, field] of [
      [ticket, { headRefName: 'fix/key-123-profiles' }, 'branch'],
      [figma, { bodyExcerpt: `Design reference: ${figma}` }, 'description'],
    ] as const) {
      const s = new BoardStore(), panePr = panePrWithPreview(metadata)
      expect(panePr).not.toHaveProperty('headRefName')
      expect(panePr).not.toHaveProperty('bodyExcerpt')
      if (arrival === 'after') s.capturePr(target, panePr)
      const item = add(s, url)
      if (arrival === 'before') s.capturePr(target, panePr)
      expect(s.get(target).placements[item.key]).toMatchObject({ group: 'pr-231', source: 'auto', caption: `linked from PR #231 ${field}` })
      expect(s.item(target, prKey).ref).toMatchObject(metadata)
    }
  })
  it('re-evaluates a changed preview even when list identity, title and timestamp are unchanged', () => {
    const s = new BoardStore(), panePr = panePrWithPreview({})
    s.capturePr(target, panePr)
    const item = add(s)
    expect(s.get(target).placements[item.key]).toBeUndefined()
    s.capturePr(target, { ...panePr, preview: { ...panePr.preview!, headRefName: 'fix/KEY-123' } })
    expect(s.get(target).placements[item.key]).toMatchObject({ group: 'pr-231', source: 'auto' })
  })
  it('prefers explicit top-level metadata and preserves an intentionally empty top-level value', () => {
    const s = new BoardStore(), panePr = panePrWithPreview({ headRefName: 'fix/KEY-123', bodyExcerpt: figma })
    s.capturePr(target, { ...panePr, headRefName: '', bodyExcerpt: 'Explicit body' })
    const item = add(s)
    expect(s.get(target).placements[item.key]).toBeUndefined()
    expect(s.item(target, prKey).ref).toMatchObject({ headRefName: '', bodyExcerpt: 'Explicit body' })
  })
})
