import { hasHudColumn, isCockpitMode, layoutModeFor, splitSessionsWidth } from './useLayoutMode'

const phone = (width: number, height: number) => layoutModeFor({ width, height, isPad: false })
const pad = (width: number, height: number) => layoutModeFor({ width, height, isPad: true })

describe('the layout breakpoints', () => {
  it('keeps every iPhone on the phone layout, in both orientations', () => {
    // iPhone 15 Pro, iPhone 16 Pro Max, and the Max in landscape — 956pt wide
    // but only 440pt tall, which is why height is part of the rule.
    expect(phone(393, 852)).toBe('phone')
    expect(phone(440, 956)).toBe('phone')
    expect(phone(852, 393)).toBe('phone')
    expect(phone(956, 440)).toBe('phone')
  })

  it('gives landscape iPads three columns', () => {
    expect(pad(1_024, 768)).toBe('wide')
    expect(pad(1_366, 1_024)).toBe('wide')
  })

  it('gives the big iPads three columns in portrait too', () => {
    expect(pad(1_024, 1_366)).toBe('wide')
  })

  it('falls back to two columns between 700 and 900pt', () => {
    // An 11" iPad in portrait, and a 2/3 Split View column on a 12.9".
    expect(pad(834, 1_194)).toBe('tablet')
    expect(pad(704, 1_366)).toBe('tablet')
  })

  it('treats a narrow Split View column as a phone', () => {
    expect(pad(375, 1_024)).toBe('phone')
    expect(pad(699, 1_024)).toBe('phone')
  })

  it('switches exactly on the breakpoints', () => {
    expect(pad(899, 1_024)).toBe('tablet')
    expect(pad(900, 1_024)).toBe('wide')
    expect(pad(700, 1_024)).toBe('tablet')
    expect(pad(1_024, 599)).toBe('phone')
    expect(pad(1_024, 600)).toBe('wide')
  })

  it('puts the sessions list beside the chat on the unfolded iPhone Duo, in both orientations', () => {
    expect(phone(669, 951)).toBe('split')
    expect(phone(951, 669)).toBe('split')
  })

  it('keeps the folded Duo’s cover screen, and a short or narrow window, on the phone layout', () => {
    expect(phone(466, 678)).toBe('phone')
    expect(phone(599, 951)).toBe('phone')
    expect(phone(951, 599)).toBe('phone')
    expect(phone(600, 951)).toBe('split')
  })

  it('never gives an iPad the split layout', () => {
    expect(pad(669, 951)).toBe('phone')
    expect(pad(744, 1_133)).toBe('tablet')
  })

  it('knows which modes show the pane in a column, and which answer questions in a HUD', () => {
    expect(isCockpitMode('phone')).toBe(false)
    expect(isCockpitMode('split')).toBe(true)
    expect(isCockpitMode('tablet')).toBe(true)
    expect(isCockpitMode('wide')).toBe(true)
    expect(hasHudColumn('phone')).toBe(false)
    expect(hasHudColumn('split')).toBe(false)
    expect(hasHudColumn('tablet')).toBe(true)
    expect(hasHudColumn('wide')).toBe(true)
  })

  it('sizes the split layout’s sessions column to the screen, within bounds', () => {
    expect(splitSessionsWidth(669)).toBe(268)
    expect(splitSessionsWidth(951)).toBe(320)
    expect(splitSessionsWidth(600)).toBe(260)
  })
})
