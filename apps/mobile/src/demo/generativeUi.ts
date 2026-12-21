import { Image } from 'react-native'

import type { ChatItem } from '@commando/agent-chat'
import { prDiagramHash } from '@commando/pr-diagram'
import { item } from '../chat/testing'

/** The stored SVG the demo's pr-diagram reply points at; the phone loads its PNG still. */
const DIAGRAM_ID = `${'d'.repeat(64)}.svg`

const DIAGRAM = JSON.stringify({
  type: 'sequence',
  title: 'Answers from the phone',
  caption: 'A commando-ui pick goes out as an ordinary chat message.',
  participants: [
    { id: 'phone', label: 'Phone', sub: 'commando-ui block', delta: 'added' },
    { id: 'daemon', label: 'Daemon', sub: 'chat channel' },
    { id: 'agent', label: 'Agent', sub: 'Claude Code' },
  ],
  messages: [
    { from: 'phone', to: 'daemon', label: 'chat_send, queued if busy', delta: 'added' },
    { from: 'daemon', to: 'agent', label: 'user message' },
    { from: 'agent', to: 'daemon', label: 'reply', kind: 'return' },
    { from: 'daemon', to: 'phone', label: 'chat_items: Sent', kind: 'return', delta: 'added' },
  ],
}, null, 2)

const UI = (block: unknown) => `\`\`\`commando-ui\n${JSON.stringify(block)}\n\`\`\``

/** The demo's stills: the diagram above, drawn ahead of time as the daemon would draw it. */
export function demoAssetUri(id: string): string | undefined {
  if (id !== `${DIAGRAM_ID}.png`) return undefined
  return Image.resolveAssetSource(require('../../assets/demo/answer-flow.png') as number).uri
}

/**
 * A finished review chat that shows every kind of generative UI a reply can
 * carry, as the daemon attaches it: path chips and cards, PR and Linear
 * chips, a rendered pr-diagram and Mermaid, embeds, and commando-ui blocks.
 */
export function demoGenerativeUiItems(now: number, cwd: string): ChatItem[] {
  const at = (offset: number) => ({ createdAt: now - offset, updatedAt: now - offset + 2_000, turnId: `demo-ui-${offset}` })
  const file = (ref: string, size: number) => ({ ref, path: `${cwd}/${ref}`, kind: 'file' as const, size, mtimeMs: now - 180_000 })
  return [
    item('user_message', { text: 'Where did the review pass land? Show me what to look at.', ...at(90_000) }),
    item('assistant_message', {
      ...at(88_000),
      text: 'The review pass touched three places. The panel follows `docs/review/mock.html`, and the walkthrough deck is in `talk`.\n\n- `src/chat/ReviewPanel.tsx` — the new **panel**, with keyboard support\n- `docs/review/mock.html` — the page the panel follows\n- `docs/review` — screenshots and notes',
      resources: [
        file('docs/review/mock.html', 6_380),
        file('src/chat/ReviewPanel.tsx', 4_210),
        { ref: 'docs/review', path: `${cwd}/docs/review`, kind: 'folder', entries: 6 },
        { ref: 'talk', path: `${cwd}/talk`, kind: 'folder', deck: { folder: `${cwd}/talk`, manifest: 'deck.html', title: 'Review walkthrough', slides: 8, first: 'What changed' } },
      ],
    }),
    item('assistant_message', {
      ...at(80_000),
      text: 'Open work:\n\n- [Bring remote chat to the companion](https://github.com/leo/commando/pull/257) — ready for review\n- [Retry boundary](https://github.com/leo/commando/pull/251)\n- https://linear.app/commando/issue/COM-142/review-panel\n\nMerging https://github.com/leo/commando/pull/257 also closes [the panel issue](https://linear.app/commando/issue/COM-142).',
    }),
    item('assistant_message', {
      ...at(70_000),
      text: `Here is how an answer travels:\n\n\`\`\`pr-diagram\n${DIAGRAM}\n\`\`\`\n\nAnd the review states:\n\n\`\`\`mermaid\nstateDiagram-v2\n  [*] --> Draft\n  Draft --> Review\n  Review --> Merged\n\`\`\``,
      diagrams: [{ hash: prDiagramHash(DIAGRAM), id: DIAGRAM_ID }],
    }),
    item('assistant_message', {
      ...at(60_000),
      text: 'The mock-up and the layout study:\n\n![Review panel mock-up](docs/review/mock.html)\n\n![Layout study](.canvas/review)',
      embeds: [
        { src: 'docs/review/mock.html', kind: 'html', path: `${cwd}/docs/review/mock.html`, url: '/redline/artifacts/0123456789abcdef/mock.html' },
        {
          src: '.canvas/review', kind: 'canvas', path: `${cwd}/.canvas/review`, url: '/redline/artifacts/fedcba9876543210/', title: 'Review layout study',
          frames: [{ id: 'phone', title: 'Phone', url: '/redline/artifacts/fedcba9876543210/phone.html' }, { id: 'tablet', title: 'Tablet', url: '/redline/artifacts/fedcba9876543210/tablet.html' }, { id: 'desk', title: 'Desktop', url: '/redline/artifacts/fedcba9876543210/desk.html' }],
        },
      ],
    }),
    item('assistant_message', {
      ...at(50_000),
      text: [
        'Before I merge, two decisions:',
        UI({ component: 'choice', prompt: 'Where should the panel open', options: ['Beside the chat', 'Full screen', 'As a sheet'] }),
        UI({ component: 'approve', prompt: 'Ship the review panel', approveLabel: 'Ship it', rejectLabel: 'Hold' }),
      ].join('\n\n'),
    }),
    item('assistant_message', {
      ...at(40_000),
      text: [
        'Where things stand:',
        UI({ component: 'checklist', title: 'Release', items: [{ label: 'Unit tests', done: true }, { label: 'Phone screenshots', done: true }, { label: 'Release notes', done: false }] }),
        UI({ component: 'stats', items: [{ label: 'Coverage', value: '92%', delta: '+3%', tone: 'good' }, { label: 'Bundle', value: '1.2 MB', delta: '+40 KB', tone: 'bad' }, { label: 'Tests', value: '792' }, { label: 'Open PRs', value: '2', tone: 'neutral' }] }),
        UI({ component: 'table', columns: ['File', 'Added', 'Removed'], rows: [['ReviewPanel.tsx', 148, 0], ['ChatView.tsx', 22, 4], ['mock.html', 61, 12]] }),
      ].join('\n\n'),
    }),
  ]
}
