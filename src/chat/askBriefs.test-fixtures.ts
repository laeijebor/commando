import type { AskBrief } from '../../shared/ask-briefs'

export const askBriefFixture: AskBrief = {
  lede: 'Can the school endpoint return a student count while the screen stays switched off?',
  why: 'The API contract needs your sign-off. Two later PRs depend on this change.',
  change: 'GET /data/schools/:id\n+ studentCount: 412\n+ institutionType: secondary',
  options: [
    { option: 'Approve', effect: 'The stack can merge behind an inactive flag.', undo: 'Flag off' },
    { option: 'Hold', effect: 'The stack waits.', undo: 'Nothing to undo' },
  ],
  checks: ['The student count comes from sign-ups, not a census.'],
  recommendation: 'Approve with the flag inactive.',
  gaps: ['Whether analytics jobs read this endpoint.'],
  sources: [{ kind: 'turns', label: 'Turns 61–94' }, { kind: 'pr', label: 'PR #34833 diff', ref: 'https://github.com/acme/app/pull/34833' }],
  timeline: [], author: { kind: 'model', provider: 'codex', model: 'gpt-6.2-sol' },
  questionHash: 'school', createdAt: Date.now() - 12 * 60_000,
}
