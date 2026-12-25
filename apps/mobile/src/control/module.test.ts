const mockNative = jest.fn()
const mockRequireView = jest.fn((name: string) => name)
jest.mock('expo', () => ({
  requireOptionalNativeModule: (name: string) => mockNative(name),
  requireNativeView: (name: string) => mockRequireView(name),
}))

const load = (): typeof import('../../modules/commando-control') => {
  let loaded: typeof import('../../modules/commando-control') | undefined
  jest.isolateModules(() => { loaded = require('../../modules/commando-control') })
  return loaded!
}

it('never asks React Native for the view in a build that lacks it', () => {
  mockNative.mockReturnValue(null)
  expect(load()).toMatchObject({ isControlAvailable: false, ControlView: null })
  expect(mockRequireView).not.toHaveBeenCalled()
})

it('offers the view once the build has the module', () => {
  mockNative.mockReturnValue({})
  expect(load()).toMatchObject({ isControlAvailable: true, ControlView: 'CommandoControl' })
})
