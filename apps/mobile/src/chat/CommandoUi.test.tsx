import { act, fireEvent, screen } from '@testing-library/react-native'

import { item } from './testing'
import { NO_POSITIONS, stableAnswerPositions } from './replyContext'
import { renderReply } from './replyTesting'

const ui = (json: unknown) => `Pick one:\n\n\`\`\`commando-ui\n${JSON.stringify(json)}\n\`\`\``
const CHOICE = { component: 'choice', prompt: 'Archive storage', options: ['SQLite in ~/.commando', 'JSON files'] }

it('sends a choice as the message the desktop sends, and shows it as sent', async () => {
  const onAnswer = jest.fn(() => 'req-1')
  await renderReply(ui(CHOICE), {}, { onAnswer })
  await act(async () => fireEvent.press(screen.getByText('JSON files')))
  expect(onAnswer).toHaveBeenCalledWith('Archive storage: JSON files')
  expect(screen.getByText('Sent · JSON files')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'SQLite in ~/.commando' })).toBeDisabled()
})

it('sends several picks of a multiple choice together, in option order', async () => {
  const onAnswer = jest.fn(() => undefined)
  await renderReply(ui({ component: 'choice', prompt: 'Ship to', options: ['iOS', 'Android', 'Web'], multiple: true }), {}, { onAnswer })
  fireEvent.press(screen.getByText('Web'))
  fireEvent.press(screen.getByText('iOS'))
  await act(async () => fireEvent.press(screen.getByText('Send')))
  expect(onAnswer).toHaveBeenCalledWith('Ship to: iOS, Web')
})

it('finds the answer already given in a later user message', async () => {
  const reply = item('assistant_message', { id: 'reply', text: ui(CHOICE) })
  const positions = stableAnswerPositions(NO_POSITIONS, [reply, item('user_message', { text: 'Archive storage: SQLite in ~/.commando' })])
  await renderReply(ui(CHOICE), {}, { onAnswer: jest.fn() }, positions)
  expect(screen.getByText('Sent · SQLite in ~/.commando')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'JSON files' })).toBeDisabled()
})

it('counts an answer waiting in the queue as given', async () => {
  await renderReply(ui(CHOICE), {}, { onAnswer: jest.fn(), queued: ['Archive storage: JSON files'] })
  expect(screen.getByText('Sent · JSON files')).toBeTruthy()
})

it('takes the optimistic answer back when the host refuses the send', async () => {
  const onAnswer = jest.fn(() => 'req-9')
  const view = await renderReply(ui(CHOICE), {}, { onAnswer })
  await act(async () => fireEvent.press(screen.getByText('JSON files')))
  expect(screen.getByText('Sent · JSON files')).toBeTruthy()
  await view.update({ onAnswer, refused: ['req-9'] })
  expect(screen.queryByText('Sent · JSON files')).toBeNull()
  expect(screen.getByRole('button', { name: 'JSON files' })).toBeEnabled()
})

it('approves with a note, or rejects', async () => {
  const onAnswer = jest.fn(() => undefined)
  await renderReply(ui({ component: 'approve', prompt: 'Ship the migration', approveLabel: 'Ship it', rejectLabel: 'Hold' }), {}, { onAnswer })
  fireEvent.changeText(screen.getByLabelText('Note'), 'after the backup')
  await act(async () => fireEvent.press(screen.getByText('Ship it')))
  expect(onAnswer).toHaveBeenCalledWith('Approved: Ship the migration — note: after the backup')
  expect(screen.getByText('Sent · Ship it')).toBeTruthy()
  expect(screen.queryByLabelText('Note')).toBeNull()
})

it('shows questions read-only where nothing can answer them', async () => {
  await renderReply(ui(CHOICE), { answerable: false })
  expect(screen.getByText('• JSON files')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'JSON files' })).toBeNull()
})

it('disables answers while the chat can’t send', async () => {
  await renderReply(ui(CHOICE))
  expect(screen.getByRole('button', { name: 'JSON files' })).toBeDisabled()
})

it('draws a checklist, a table and stats', async () => {
  await renderReply([
    ui({ component: 'checklist', title: 'Release', items: [{ label: 'Tests', done: true }, { label: 'Notes', done: false }] }),
    ui({ component: 'table', columns: ['File', 'Lines'], rows: [['a.ts', 12], ['b.ts', 3]] }),
    ui({ component: 'stats', items: [{ label: 'Coverage', value: '92%', delta: '+3%', tone: 'good' }, { label: 'Bundle', value: '1.2 MB' }] }),
  ].join('\n\n'))
  expect(screen.getByText('Release')).toBeTruthy()
  expect(screen.getByText('1/2')).toBeTruthy()
  expect(screen.getByLabelText('Done')).toBeTruthy()
  expect(screen.getByText('a.ts')).toBeTruthy()
  expect(screen.getByText('12')).toBeTruthy()
  expect(screen.getByLabelText('Coverage: 92%, +3%')).toBeTruthy()
  expect(screen.getByText('1.2 MB')).toBeTruthy()
})

it('shows invalid JSON as code with the reason, but not while it is still streaming in', async () => {
  const broken = 'Pick:\n\n```commando-ui\n{"component":"choice","prompt":"x"}\n```'
  const view = await renderReply(broken)
  expect(screen.getByLabelText('commando-ui code')).toBeTruthy()
  expect(screen.getByText(/^Invalid commando-ui block: /)).toBeTruthy()
  view.unmount()
  await renderReply('Pick:\n\n```commando-ui\n{"component":"choice","prom', { running: true })
  expect(screen.getByLabelText('commando-ui code')).toBeTruthy()
  expect(screen.queryByText(/^Invalid commando-ui block/)).toBeNull()
})

it('survives a block it doesn’t know', async () => {
  await renderReply(ui({ component: 'chart', series: [1, 2] }))
  expect(screen.getByText(/^Invalid commando-ui block: /)).toBeTruthy()
})
