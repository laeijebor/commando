import { fireEvent, screen } from '@testing-library/react-native'
import { Linking } from 'react-native'

import { prKey, type KnownPr } from './replyContext'
import { actionSheet, renderReply } from './replyTesting'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }))

const PR = 'https://github.com/leo/commando/pull/142'
const OTHER = 'https://github.com/leo/commando/pull/7/files'
const ISSUE = 'https://linear.app/acme/issue/eng-12/fix-login'
const prs = new Map<string, KnownPr>([[prKey('Leo/Commando', 142), { title: 'feat: owner-auth companion channel', state: 'merged' }]])

afterEach(() => jest.restoreAllMocks())

it('shows a PR link as a chip with the title and state the pane’s PR list holds', async () => {
  await renderReply(`Merged in [the PR](${PR}).`, {}, { prs })
  const chip = screen.getByTestId('chat-rich-link')
  expect(chip.props.accessibilityLabel).toBe('leo/commando#142, feat: owner-auth companion channel, Merged')
  expect(screen.getByText(' · Merged')).toBeTruthy()
})

it('falls back to the link text for a PR the pane doesn’t know, and never shows a bare address twice', async () => {
  await renderReply(`See [the retry fix](${OTHER}) and ${PR}.`)
  const [first, second] = screen.getAllByTestId('chat-rich-link')
  expect(first!.props.accessibilityLabel).toBe('leo/commando#7, the retry fix')
  expect(second!.props.accessibilityLabel).toBe('leo/commando#142')
})

it('offers the app’s PR screen, GitHub and Copy link for a PR', async () => {
  const sheet = actionSheet()
  const openPr = jest.fn()
  const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true)
  await renderReply(`[PR](${PR})`, {}, { openPr, prs })
  fireEvent.press(screen.getByTestId('chat-rich-link'))
  expect(sheet.title()).toBe('leo/commando#142')
  expect(sheet.options()).toEqual(['Open pull request', 'Open on GitHub', 'Copy link'])
  await sheet.pick('Open pull request')
  expect(openPr).toHaveBeenCalledWith('leo/commando', 142)
  fireEvent.press(screen.getByTestId('chat-rich-link'))
  await sheet.pick('Open on GitHub')
  expect(openURL).toHaveBeenCalledWith(PR)
})

it('shows a Linear issue as a chip that opens in Linear', async () => {
  const sheet = actionSheet()
  await renderReply(`Tracked in ${ISSUE}.`)
  expect(screen.getByTestId('chat-rich-link').props.accessibilityLabel).toBe('ENG-12')
  fireEvent.press(screen.getByTestId('chat-rich-link'))
  expect(sheet.options()).toEqual(['Open in Linear', 'Copy link'])
})

it('makes a list of PR and issue links a card list with their notes', async () => {
  await renderReply(`Open work:\n\n- [Owner auth](${PR}) — ready to merge\n- [Retry fix](${OTHER})\n- ${ISSUE}`, {}, { prs })
  expect(screen.getByTestId('chat-rich-link-cards')).toBeTruthy()
  expect(screen.getAllByTestId('chat-rich-link-card')).toHaveLength(3)
  expect(screen.getByText('feat: owner-auth companion channel')).toBeTruthy()
  expect(screen.getByText('Merged')).toBeTruthy()
  expect(screen.getByText('ready to merge')).toBeTruthy()
  expect(screen.getByText('Retry fix')).toBeTruthy()
  expect(screen.getByText('ENG-12')).toBeTruthy()
})

it('leaves ordinary links alone', async () => {
  const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true)
  await renderReply('Read [the docs](https://example.com/docs).')
  expect(screen.queryByTestId('chat-rich-link')).toBeNull()
  fireEvent.press(screen.getByText('the docs'))
  expect(openURL).toHaveBeenCalledWith('https://example.com/docs')
})
