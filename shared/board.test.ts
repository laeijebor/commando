import { describe, expect, it } from 'vitest'
import { BOARD_ID, BOARD_ITEM_KEY, boardItemKeyForCanvas, boardItemKeyForClip, boardItemKeyForFile, boardItemKeyForGuide, boardItemKeyForPage, boardItemKeyForPr, boardItemKeyForRedline, boardItemKeyForUrl, normalizeBoardUrl } from './board.js'

describe('Board identities', () => {
  it('normalizes hosts, tracking, query order, slashes and non-route fragments', () => {
    expect(normalizeBoardUrl('https://EXAMPLE.com/a/?z=2&utm_source=x&FBCLID=y&gclid=z&a=1#section')).toBe('https://example.com/a?a=1&z=2')
    expect(normalizeBoardUrl('https://example.com/')).toBe('https://example.com/')
    expect(normalizeBoardUrl('https://EXAMPLE.com/a/#/route')).toBe('https://example.com/a#/route')
  })
  it.each(['file:///tmp/a', 'javascript:alert(1)', 'https://user:pass@example.com', 'not a url'] )('rejects unsafe/invalid URL %s', (url) => expect(() => normalizeBoardUrl(url)).toThrow())
  it('builds stable content keys from canonical inputs', () => {
    expect(boardItemKeyForCanvas('/real/dir', 'deck.html')).toBe('canvas:/real/dir#deck.html')
    expect(boardItemKeyForGuide('/real/dir', 'guide.md')).toBe('guide:/real/dir#guide.md')
    expect(boardItemKeyForPr('Owner/Repo', 42)).toBe('pr:owner/repo#42')
    expect(boardItemKeyForFile('/real/file')).toBe('file:/real/file')
    expect(boardItemKeyForClip('one')).toBe('clip:one')
    for (const key of [boardItemKeyForUrl('https://A.com/x/'), boardItemKeyForPage('https://A.com/x/'), boardItemKeyForRedline('http://localhost/redline/artifacts/abc/a.html')]) expect(BOARD_ITEM_KEY.test(key)).toBe(true)
    expect(BOARD_ITEM_KEY.test('file:/tmp/a\n')).toBe(false)
    expect(BOARD_ID.test('../../escape')).toBe(false)
  })
})

import { parseWorkLink, isBoardSignInUrl } from './board.js'
describe('work link parsing', () => {
  it('parses Linear slug titles and ticket ids', () => {
    expect(parseWorkLink('https://linear.app/acme/issue/key-123/duplicate-profiles-after-relogin')).toEqual({ service: 'linear', id: 'KEY-123', title: 'Duplicate profiles after relogin' })
  })
  it.each(['file', 'design', 'proto', 'board', 'slides'])('parses Figma %s names and node ids', (kind) => {
    expect(parseWorkLink(`https://www.figma.com/${kind}/key/Account-%26-Settings?node-id=1%3A2`)).toEqual({ service: 'figma', title: 'Account & Settings', node: '1:2' })
  })
  it.each(['https://acme.atlassian.net/browse/KEY-123', 'https://acme.atlassian.net/jira/software/projects/KEY/issues/KEY-123', 'https://acme.atlassian.net/jira/software/projects/KEY/boards/1?selectedIssue=KEY-123'])('parses Jira %s', (url) => {
    expect(parseWorkLink(url)).toEqual({ service: 'jira', id: 'KEY-123' })
  })
  it('recognizes GitHub issues without recognizing PRs', () => {
    expect(parseWorkLink('https://github.com/a/b/issues/231')).toEqual({ service: 'github-issue', id: '#231' })
    expect(parseWorkLink('https://github.com/a/b/pull/231')).toBeNull()
  })
  it.each(['bad', 'javascript:alert(1)', 'https://evil-linear.app/a/issue/KEY-1/name', 'https://figma.com.evil/design/a/b', 'https://a.atlassian.net.evil/browse/KEY-1', 'https://user:secret@linear.app/a/issue/KEY-1', 'https://linear.app/a/issue/not-a-ticket'])('rejects %s', (url) => expect(parseWorkLink(url)).toBeNull())
  it('blocks login-walled host families while allowing public articles and GitHub', () => {
    for (const url of ['https://linear.app/team', 'https://www.figma.com/login', 'https://acme.atlassian.net/wiki', 'https://acme.slack.com', 'https://notion.so/doc']) expect(isBoardSignInUrl(url)).toBe(true)
    for (const url of ['https://linear.app.evil/', 'https://github.com/a/b/issues/1', 'https://example.com']) expect(isBoardSignInUrl(url)).toBe(false)
  })
})


describe('safe work link titles', () => {
  it('removes controls, bidi formatting and invisible characters and collapses whitespace', () => {
    const name = encodeURIComponent('Account\u0000-\n\r\tSettings\u202e\u202a\u202b\u202c\u202d\u2066\u2067\u2068\u2069\u200b\u200c\u200d\ufeff')
    expect(parseWorkLink(`https://figma.com/design/key/${name}`)?.title).toBe('Account Settings')
    expect(parseWorkLink(`https://linear.app/team/issue/KEY-123/${name}`)?.title).toBe('Account Settings')
  })
  it.each(['%ZZ', '%00', '%0A%0D%09', '%E2%80%AE%E2%81%A6%E2%80%8B'])('falls back safely for malformed or empty decoded names: %s', (name) => {
    expect(parseWorkLink(`https://figma.com/file/key/${name}`)).toMatchObject({ service: 'figma', title: 'figma.com' })
    expect(parseWorkLink(`https://linear.app/team/issue/KEY-123/${name}`)).toEqual({ service: 'linear', id: 'KEY-123' })
  })
  it('bounds decoded titles', () => {
    expect(parseWorkLink('https://figma.com/design/key/' + 'A'.repeat(1000))?.title).toHaveLength(400)
  })
  it('parses Figma branch names and node ids', () => {
    expect(parseWorkLink('https://figma.com/design/KEY/branch/BRANCH_KEY/Account-Settings?node-id=1%3A2')).toEqual({ service: 'figma', title: 'Account Settings', node: '1:2' })
  })
})
