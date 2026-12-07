const { adoptSceneLifecycle } = require('./with-scene-lifecycle')

// The part of Expo 57's prebuild AppDelegate.swift that the plugin rewrites.
const TEMPLATE = `@main
class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?

  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory

#if os(iOS) || os(tvOS)
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions)
#endif

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
`

describe('adopting the scene life cycle in the AppDelegate', () => {
  it('hands the factory to the scene delegate instead of starting React Native itself', () => {
    const out = adoptSceneLifecycle(TEMPLATE)
    expect(out).toContain('class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {')
    expect(out).not.toContain('startReactNative')
    expect(out).not.toContain('UIWindow(frame:')
    expect(out).toContain('reactNativeFactory = factory')
  })

  it('leaves an already-adopted AppDelegate alone', () => {
    const once = adoptSceneLifecycle(TEMPLATE)
    expect(adoptSceneLifecycle(once)).toBe(once)
  })

  it('fails the prebuild when the template has changed', () => {
    expect(() => adoptSceneLifecycle(TEMPLATE.replace('in: window,', 'in: self.window,')))
      .toThrow(/no longer matches the Expo 57 template/)
  })
})
