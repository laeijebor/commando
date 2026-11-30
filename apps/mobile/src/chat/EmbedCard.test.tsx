import { act, fireEvent, screen } from '@testing-library/react-native'

import type { ChatReplyEmbed } from '@commando/agent-chat'
import { renderReply } from './replyTesting'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }))

const HTML: ChatReplyEmbed = { src: '.canvas/settings/Accounts.html', kind: 'html', path: '/Users/me/dev/app/.canvas/settings/Accounts.html', url: '/redline/artifacts/0123456789abcdef/Accounts.html' }
const CANVAS: ChatReplyEmbed = {
  src: '.canvas/settings', kind: 'canvas', path: '/Users/me/dev/app/.canvas/settings', url: '/redline/artifacts/0123456789abcdef/', title: 'Settings study',
  frames: [{ id: 'a', title: 'Accounts', url: '/redline/artifacts/0123456789abcdef/a.html' }, { id: 'b', title: 'Billing', url: '/redline/artifacts/0123456789abcdef/b.html' }],
}

it('shows an HTML mock-up as a card that opens as a tile on the Mac, never an unavailable image', async () => {
  const resourceAction = jest.fn(async () => ({ performed: 'tile' as const, webPaneId: 'w1' }))
  const notify = jest.fn()
  await renderReply('The page:\n\n![Accounts mock-up](.canvas/settings/Accounts.html)', { embeds: [HTML], notify }, { resourceAction })
  expect(screen.queryByText(/Image isn't available/)).toBeNull()
  expect(screen.getByText('Accounts mock-up')).toBeTruthy()
  expect(screen.getByText('HTML mock-up · .canvas/settings')).toBeTruthy()
  await act(async () => fireEvent.press(screen.getByText('Open on Mac')))
  expect(resourceAction).toHaveBeenCalledWith('/Users/me/dev/app/.canvas/settings/Accounts.html', 'tile')
  expect(notify).toHaveBeenCalledWith('Opened as a tile on your Mac')
})

it('names a canvas by its title and frame count', async () => {
  await renderReply('![Board](.canvas/settings)', { embeds: [CANVAS] }, { resourceAction: jest.fn() })
  expect(screen.getByText('Settings study')).toBeTruthy()
  expect(screen.getByText('Canvas · 2 frames · .canvas/settings')).toBeTruthy()
})

it('says why an embed can’t show, and offers no Open for a missing file', async () => {
  await renderReply('![Gone](gone.html)', { embeds: [{ src: 'gone.html', kind: 'html', path: '/Users/me/dev/app/gone.html', error: 'missing' }] }, { resourceAction: jest.fn() })
  expect(screen.getByText('File not found')).toBeTruthy()
  expect(screen.queryByText('Open on Mac')).toBeNull()
  expect(screen.getByLabelText('Copy path')).toBeTruthy()
})

it('has no Mac action where the chat can’t reach the Mac', async () => {
  await renderReply('![Accounts](.canvas/settings/Accounts.html)', { embeds: [HTML] })
  expect(screen.getByText('Accounts')).toBeTruthy()
  expect(screen.queryByText('Open on Mac')).toBeNull()
})
