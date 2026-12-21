import type { SessionAsk, SessionBrief, SessionBriefUpdate } from '@commando/protocol'
import type { TurnRecord } from '@commando/turn-recap'

/**
 * The native-preview chat's finished turns and open questions, so the demo
 * shows the Waiting on you tray, the chat's turn cards and the worklog Recap.
 * Its turns are the `demo-layout-N` exchanges seed.ts adds to that chat.
 */
export const DEMO_TURNS_PANE = '%demo5'
/** The pane-tabs session's agent is working: its Recap leads with the running turn. */
export const DEMO_RUNNING_PANE = '%demo1'

/** When the seed's `demo-layout-N` turn starts. */
const layoutTurnAt = (now: number, index: number) => now - 120_000 + index * 20_000

export function demoAsks(now: number): SessionAsk[] {
  const askedAt = layoutTurnAt(now, 3) + 6_000
  return [
    {
      key: 'reply-density', question: 'How dense should replies read on the phone?', context: 'The chat timeline on iPhone',
      why: 'Denser replies fit more turns on screen but make code blocks harder to read one-handed.',
      options: ['Quiet and spacious', 'Compact'], recommend: 0, askedAt,
    },
    { key: 'card-files', question: 'Should turn cards list files when tapped?', options: ['Yes, list them', 'No, open Changes'], askedAt },
  ]
}

export function demoTurnRecords(now: number): TurnRecord[] {
  const base = { targetId: DEMO_TURNS_PANE, paneId: DEMO_TURNS_PANE, outcomeSource: 'model' as const, kind: 'done' as const }
  const end = (index: number) => layoutTurnAt(now, index) + 6_000
  return [
    {
      ...base, turnKey: 'demo-turn-base', turnId: 't1', outcome: 'Phone chat now follows the desktop rhythm', prompt: 'Bring the desktop chat experience to my phone.',
      startedAt: now - 260_000, endedAt: now - 200_000, tools: 6,
      files: { count: 3, additions: 42, deletions: 9, paths: [
        { path: '/demo/atlas/ChatView.tsx', additions: 18, deletions: 4 },
        { path: '/demo/atlas/ChatTimeline.tsx', additions: 21, deletions: 5 },
        { path: '/demo/atlas/theme.ts', additions: 3, deletions: 0 },
      ] },
      checks: [{ label: 'typecheck', status: 'passed' }],
    },
    {
      ...base, turnKey: 'demo-turn-0', turnId: 'demo-layout-0', outcome: 'Composer stays above the keyboard', prompt: 'Check the phone layout while the keyboard is open.',
      startedAt: layoutTurnAt(now, 0), endedAt: end(0), tools: 4,
      files: { count: 2, additions: 14, deletions: 6, paths: [{ path: '/demo/atlas/ChatComposer.tsx', additions: 11, deletions: 6 }, { path: '/demo/atlas/ChatView.tsx', additions: 3, deletions: 0 }] },
      checks: [{ label: 'tests', status: 'passed' }],
    },
    {
      ...base, turnKey: 'demo-turn-1', turnId: 'demo-layout-1', outcome: 'New replies keep the view pinned to the bottom', prompt: 'How does the conversation follow a new reply?',
      startedAt: layoutTurnAt(now, 1), endedAt: end(1), tools: 2,
      prs: [{ repo: 'leo/commando', number: 257, relation: 'pushed' }],
    },
    // The agent finished, then picked the turn up again: the card merges both parts.
    {
      ...base, turnKey: 'demo-turn-2a', turnId: 'demo-layout-2', outcome: 'Reading position survives streaming', startedAt: layoutTurnAt(now, 2), endedAt: end(2) - 3_000, tools: 3,
      files: { count: 1, additions: 6, deletions: 2, paths: [{ path: '/demo/atlas/timelineScroll.ts', additions: 6, deletions: 2 }] },
    },
    {
      ...base, turnKey: 'demo-turn-2b', turnId: 'demo-layout-2', outcome: 'Reading position survives streaming; jump button added', endedAt: end(2), tools: 2,
      files: { count: 2, additions: 9, deletions: 0, paths: [{ path: '/demo/atlas/timelineScroll.ts', additions: 2, deletions: 0 }, { path: '/demo/atlas/JumpButton.tsx', additions: 7, deletions: 0 }] },
      screenshots: [{ folderId: '0123456789abcdef', topic: 'scroll-states', imageCount: 3 }],
      checks: [{ label: 'tests', status: 'failed' }, { label: 'lint', status: 'passed' }],
    },
    {
      ...base, kind: 'needs_you', turnKey: 'demo-turn-3', turnId: 'demo-layout-3', outcome: 'Simulator checklist ready; two layout calls need you', prompt: 'Summarise what I should verify on the simulator.',
      startedAt: layoutTurnAt(now, 3), endedAt: end(3), tools: 1,
      asks: demoAsks(now).map(({ key, question }) => ({ key, question })),
    },
    {
      targetId: DEMO_RUNNING_PANE, paneId: DEMO_RUNNING_PANE, outcomeSource: 'model', kind: 'done', turnKey: 'demo-running-0', turnId: 't0',
      outcome: 'Pane tabs read the worklog', prompt: 'Put the worklog in a pane tab.', startedAt: now - 900_000, endedAt: now - 600_000, tools: 9,
      files: { count: 4, additions: 61, deletions: 12 }, checks: [{ label: 'typecheck', status: 'passed' }],
    },
  ]
}

/** The native-preview brief: its open asks, and what the agent posted along the way. */
export function withDemoTurns(brief: SessionBrief, now: number): SessionBrief {
  if (brief.paneId !== DEMO_TURNS_PANE) return brief
  const update = (id: string, kind: SessionBriefUpdate['kind'], text: string, at: number, source: SessionBriefUpdate['source'] = 'agent'): SessionBriefUpdate => ({ id, paneId: brief.paneId, kind, text, source, createdAt: at })
  return {
    ...brief,
    state: 'done',
    recapSource: 'hook',
    asks: demoAsks(now),
    updates: [
      update('demo-turns-decision', 'decision', 'Keep the composer pinned to the keyboard, not the screen', layoutTurnAt(now, 0) + 3_000),
      update('demo-turns-check', 'check', 'tests: passed', layoutTurnAt(now, 0) + 4_000, 'hook'),
      update('demo-turns-note', 'note', 'Jump button only shows once you scroll up', layoutTurnAt(now, 2) + 4_000),
    ],
  }
}
