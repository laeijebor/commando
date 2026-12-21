import { Keyboard } from 'react-native'
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import type { SessionAsk } from '@commando/protocol'

import { ThemeProvider } from '../theme'
import { AskTray } from './AskTray'

const layout: SessionAsk = { key: 'layout', question: 'Which reply layout?', options: ['Compact', 'Spacious'], askedAt: 1 }
const naming: SessionAsk = { key: 'name', question: 'What should it be called?', options: ['Tray', 'Inbox'], askedAt: 2 }

let handlers: Record<string, () => void>
beforeEach(() => {
  handlers = {}
  jest.spyOn(Keyboard, 'addListener').mockImplementation(((event: string, handler: () => void) => {
    handlers[event] = handler
    return { remove: () => undefined }
  }) as unknown as typeof Keyboard.addListener)
  jest.spyOn(Keyboard, 'isVisible').mockReturnValue(false)
})
afterEach(() => jest.restoreAllMocks())

const tray = (asks: SessionAsk[], openSignal = 0) => (
  <ThemeProvider>
    <AskTray host={{ id: 'h', name: 'studio', baseUrl: 'http://studio:4310', auth: { kind: 'session' } }} paneId="%14" anchored={new Set()} asks={asks} disabled={false} onAnswer={() => undefined} onJump={() => undefined} onReply={() => undefined} openSignal={openSignal} />
  </ThemeProvider>
)
const keyboard = (event: 'keyboardDidShow' | 'keyboardDidHide') => act(() => { handlers[event]!() })
const isOpen = () => screen.queryByText('Compact') !== null

describe('the asks tray and the keyboard', () => {
  it('folds while the keyboard is up, and a new question opens it only once the keyboard goes down', async () => {
    const view = render(tray([layout]))
    await act(async () => undefined)
    expect(isOpen()).toBe(true)
    keyboard('keyboardDidShow')
    expect(isOpen()).toBe(false)
    view.rerender(tray([layout, naming]))
    await act(async () => undefined)
    expect(isOpen()).toBe(false)
    expect(screen.getByLabelText('Waiting on you: 2 open')).toBeTruthy()
    keyboard('keyboardDidHide')
    expect(isOpen()).toBe(true)
  })

  it('opened from the reply\'s marker while typing, puts the keyboard away and opens when it is down', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined)
    const view = render(tray([layout]))
    await act(async () => undefined)
    keyboard('keyboardDidShow')
    view.rerender(tray([layout], 1))
    await act(async () => undefined)
    expect(dismiss).toHaveBeenCalled()
    expect(isOpen()).toBe(false)
    keyboard('keyboardDidHide')
    expect(isOpen()).toBe(true)
  })

  it('starts folded when its first question arrives while the keyboard is up', async () => {
    jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true)
    render(tray([layout]))
    await act(async () => undefined)
    expect(isOpen()).toBe(false)
    keyboard('keyboardDidHide')
    expect(isOpen()).toBe(true)
  })

  it('stays folded after the keyboard goes down when nothing asked it to open', async () => {
    render(tray([layout]))
    await act(async () => undefined)
    keyboard('keyboardDidShow')
    keyboard('keyboardDidHide')
    expect(isOpen()).toBe(false)
  })
  it('opens from its header only once the keyboard is down, putting the keyboard away first', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined)
    render(tray([layout]))
    await act(async () => undefined)
    keyboard('keyboardDidShow')
    expect(isOpen()).toBe(false)
    act(() => { fireEvent.press(screen.getByText('Waiting on you')) })
    expect(dismiss).toHaveBeenCalled()
    expect(isOpen()).toBe(false)
    keyboard('keyboardDidHide')
    expect(isOpen()).toBe(true)
    // Folding from the header is immediate and stays folded.
    act(() => { fireEvent.press(screen.getByText('Waiting on you')) })
    expect(isOpen()).toBe(false)
  })
})
