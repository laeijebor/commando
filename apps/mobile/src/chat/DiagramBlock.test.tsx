import { act, fireEvent, screen } from '@testing-library/react-native'

import { prDiagramHash, sha256Hex } from '@commando/pr-diagram'
import { mermaidKind } from './DiagramBlock'
import { BASE, renderReply } from './replyTesting'

const SOURCE = '{"type":"sequence","title":"Answer flow"}'
const SVG = `${'c'.repeat(64)}.svg`
const fence = (source = SOURCE) => `Here is the flow:\n\n\`\`\`pr-diagram\n${source}\n\`\`\`\n`

it('hashes as the daemon does, so a fence finds its diagram', () => {
  // The SHA-256 test vector, and the trim the daemon hashes after.
  expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  expect(prDiagramHash(`  ${SOURCE}\n`)).toBe(prDiagramHash(SOURCE))
})

it('draws a rendered pr-diagram as the PNG the daemon draws of its SVG, captioned, with a Source toggle', async () => {
  await renderReply(fence(), { diagrams: [{ hash: prDiagramHash(SOURCE), id: SVG }] })
  expect(screen.getByTestId('chat-diagram-image').props.source).toEqual({ uri: `${BASE}/chat-images/${SVG}.png` })
  expect(screen.getByText('Answer flow')).toBeTruthy()
  expect(screen.getByText(/pr-diagram sequence/)).toBeTruthy()
  fireEvent.press(screen.getByLabelText('Show source'))
  expect(screen.getByText(SOURCE)).toBeTruthy()
  expect(screen.queryByLabelText('Open Answer flow')).toBeNull()
})

it('opens the diagram full screen to zoom', async () => {
  await renderReply(fence(), { diagrams: [{ hash: prDiagramHash(SOURCE), id: SVG }] })
  await act(async () => fireEvent.press(screen.getByLabelText('Open Answer flow')))
  expect(screen.getAllByLabelText('Close image').length).toBeGreaterThan(0)
})

it('says it is rendering while the reply streams, and shows the source once it has finished without one', async () => {
  const view = await renderReply(fence(), { running: true })
  expect(screen.getByText('Rendering diagram…')).toBeTruthy()
  view.unmount()
  await renderReply(fence(), { running: false })
  expect(screen.getByText(SOURCE)).toBeTruthy()
  expect(screen.getByLabelText('pr-diagram code')).toBeTruthy()
})

it('shows the renderer’s error above the source', async () => {
  await renderReply(fence(), { diagrams: [{ hash: prDiagramHash(SOURCE), error: 'invalid', message: 'nodes[0] needs an id' }] })
  expect(screen.getByText("This pr-diagram document isn't valid:\nnodes[0] needs an id")).toBeTruthy()
  expect(screen.getByText(SOURCE)).toBeTruthy()
})

it('keeps a fence as code outside a reply', async () => {
  await renderReply(fence(), { baseUrl: undefined, diagrams: [{ hash: prDiagramHash(SOURCE), id: SVG }] })
  expect(screen.queryByTestId('chat-diagram')).toBeNull()
  expect(screen.getByText(SOURCE)).toBeTruthy()
})

it('shows Mermaid as labelled source the Mac draws', async () => {
  await renderReply('```mermaid\nflowchart LR\n  A --> B\n```')
  expect(screen.getByLabelText('mermaid code')).toBeTruthy()
  expect(screen.getByText('flowchart LR\n  A --> B')).toBeTruthy()
  expect(screen.getByText('flowchart · Mermaid diagrams draw on your Mac')).toBeTruthy()
  expect(mermaidKind('%% note\nsequenceDiagram\n  A->>B: hi')).toBe('sequenceDiagram')
  expect(mermaidKind('')).toBe('Diagram')
})
