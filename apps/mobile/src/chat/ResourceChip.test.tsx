import { act, fireEvent, screen } from '@testing-library/react-native'
import { Alert } from 'react-native'
import * as Clipboard from 'expo-clipboard'

import type { ChatReplyResource } from '@commando/agent-chat'
import { resourceDirectory, resourceMeta, tileActionFor } from './ResourceChip'
import { actionSheet, renderReply } from './replyTesting'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }))

const PAGE: ChatReplyResource = { ref: 'docs/mock.html', path: '/Users/me/dev/app/docs/mock.html', kind: 'file', size: 2048, mtimeMs: 0 }
const CODE: ChatReplyResource = { ref: 'src/a.ts', path: '/Users/me/dev/app/src/a.ts', kind: 'file' }
const FOLDER: ChatReplyResource = { ref: 'src', path: '/Users/me/dev/app/src', kind: 'folder', entries: 4 }
const GONE: ChatReplyResource = { ref: 'old.md', path: '/Users/me/dev/app/old.md', missing: true }
const DECK: ChatReplyResource = { ref: 'talk', path: '/Users/me/dev/app/talk', kind: 'folder', deck: { folder: '/Users/me/dev/app/talk', manifest: 'deck.html', title: 'Launch talk', slides: 12, first: 'Why now' } }

afterEach(() => jest.restoreAllMocks())

it('turns backticked paths and path links the daemon resolved into chips, and leaves the rest as code', async () => {
  await renderReply('Edit `src/a.ts`, see [the mock](docs/mock.html) and `not/resolved.ts`, or ``src/a.ts``.', { resources: [CODE, PAGE] })
  const chips = screen.getAllByTestId('chat-resource-chip')
  expect(chips).toHaveLength(2)
  expect(screen.getByLabelText('/Users/me/dev/app/src/a.ts')).toBeTruthy()
  expect(screen.getByLabelText('/Users/me/dev/app/docs/mock.html')).toBeTruthy()
  expect(screen.getByText('not/resolved.ts')).toBeTruthy()
})

it('offers Open as tile on Mac for a page, reports what the Mac did, and copies the path', async () => {
  const sheet = actionSheet()
  const resourceAction = jest.fn(async () => ({ performed: 'tile' as const, webPaneId: 'w1' }))
  await renderReply('Open `docs/mock.html`.', { resources: [PAGE] }, { resourceAction })
  fireEvent.press(screen.getByTestId('chat-resource-chip'))
  expect(sheet.options()).toEqual(['Open as tile on Mac', 'Copy path'])
  await sheet.pick('Open as tile on Mac')
  expect(resourceAction).toHaveBeenCalledWith('/Users/me/dev/app/docs/mock.html', 'tile')
})

it('shows the outcome under the reply in the timeline line it is given', async () => {
  const sheet = actionSheet()
  const notify = jest.fn()
  const resourceAction = jest.fn(async () => ({ performed: 'open' as const }))
  await renderReply('Open `docs/mock.html`.', { resources: [PAGE], notify }, { resourceAction })
  fireEvent.press(screen.getByTestId('chat-resource-chip'))
  await sheet.pick('Open as tile on Mac')
  expect(notify).toHaveBeenCalledWith('Opened on your Mac instead')
  fireEvent.press(screen.getByTestId('chat-resource-chip'))
  await sheet.pick('Copy path')
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith('/Users/me/dev/app/docs/mock.html')
  expect(notify).toHaveBeenLastCalledWith('Path copied')
})

it('alerts with the daemon’s reason when the Mac refuses', async () => {
  const sheet = actionSheet()
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
  await renderReply('`docs/mock.html`', { resources: [PAGE] }, { resourceAction: async () => { throw new Error('Resource is outside the home, pane, and temporary directories') } })
  fireEvent.press(screen.getByTestId('chat-resource-chip'))
  await sheet.pick('Open as tile on Mac')
  expect(alert).toHaveBeenCalledWith("Couldn't open it on your Mac", 'Resource is outside the home, pane, and temporary directories')
})

it('only copies what the daemon cannot show as a tile, and everything when the chat has no Mac actions', async () => {
  const sheet = actionSheet()
  await renderReply('`src/a.ts` and `old.md`', { resources: [CODE, GONE] }, { resourceAction: jest.fn() })
  const [code, gone] = screen.getAllByTestId('chat-resource-chip')
  fireEvent.press(code!)
  expect(sheet.options()).toEqual(['Copy path'])
  fireEvent.press(gone!)
  expect(sheet.options()).toEqual(['Copy path'])
  expect(sheet.title()).toBe('/Users/me/dev/app/old.md — not found')
  expect(screen.getByLabelText('/Users/me/dev/app/old.md, not found')).toBeTruthy()
})

it('makes a list of resolved paths a card list, with each item’s note as the description', async () => {
  await renderReply('Changed:\n\n- `src/a.ts` — the **entry** point\n- [Mock](docs/mock.html): the page\n- `src`', { resources: [CODE, PAGE, FOLDER] }, { resourceAction: jest.fn() })
  expect(screen.getByTestId('chat-resource-cards')).toBeTruthy()
  expect(screen.getAllByTestId('chat-resource-card')).toHaveLength(3)
  expect(screen.getByText('a.ts')).toBeTruthy()
  expect(screen.getByText('entry')).toBeTruthy()
  expect(screen.getByText(/^the page/)).toBeTruthy()
  expect(screen.getByText('4 items')).toBeTruthy()
  // Only the page can open on the Mac.
  expect(screen.getAllByText('Open on Mac')).toHaveLength(1)
})

it('keeps a plain list when one item isn’t a resolved path', async () => {
  await renderReply('- `src/a.ts`\n- something else', { resources: [CODE] })
  expect(screen.queryByTestId('chat-resource-cards')).toBeNull()
  expect(screen.getByTestId('chat-resource-chip')).toBeTruthy()
})

it('presents a slides deck, even alone in a list', async () => {
  const sheet = actionSheet()
  const resourceAction = jest.fn(async () => ({ performed: 'slides' as const, webPaneId: 'w2' }))
  await renderReply('- `talk` — for Friday', { resources: [DECK] }, { resourceAction })
  expect(screen.getByText('Launch talk')).toBeTruthy()
  expect(screen.getByText('12 slides')).toBeTruthy()
  await act(async () => fireEvent.press(screen.getByText('Present on Mac')))
  expect(resourceAction).toHaveBeenCalledWith('/Users/me/dev/app/talk', 'slides')
  fireEvent.press(screen.getByTestId('chat-resource-card'))
  expect(sheet.options()).toEqual(['Present on Mac', 'Copy path'])
})

it('describes resources the way the desktop cards do', () => {
  expect(tileActionFor(PAGE)).toBe('tile')
  expect(tileActionFor(CODE)).toBeUndefined()
  expect(tileActionFor(FOLDER)).toBeUndefined()
  expect(tileActionFor(GONE)).toBeUndefined()
  expect(tileActionFor(DECK)).toBe('slides')
  expect(resourceDirectory('/Users/me/dev/app/src/a.ts', '/Users/me/dev/app')).toBe('src')
  expect(resourceDirectory('/Users/me/other/b.ts', '/Users/me/dev/app')).toBe('~/other')
  expect(resourceMeta(PAGE, 3_600_000)).toBe('2.0 KB · 1h ago')
  expect(resourceMeta(GONE)).toBe('Not found')
})

it('ignores a resource whose ref can’t be encoded, rather than failing the reply', async () => {
  const broken: ChatReplyResource = { ref: 'bad\uD800.html', path: '/Users/me/dev/app/bad.html', kind: 'file' }
  await renderReply('See [the page](docs/mock.html) and [odd](odd.html).', { resources: [broken, PAGE] })
  expect(screen.getAllByTestId('chat-resource-chip')).toHaveLength(1)
  expect(screen.getByText('odd')).toBeTruthy()
})
