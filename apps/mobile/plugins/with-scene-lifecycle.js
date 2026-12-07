// Adopts the UIScene life cycle, which apps built with the iOS 27 SDK must do:
// without it iOS 27 stops the app at launch
// (`_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`). Building
// with that SDK is also what lets the app fill the unfolded iPhone Duo's inner
// screen instead of running letterboxed at phone width.
//
// Expo 57 ships the scene delegate (`EXExpoAppSceneDelegate`) but its prebuild
// template still starts React Native from the app delegate, so this plugin
// does the two halves of the switch:
//   1. Info.plist names the scene delegate in a scene manifest.
//   2. The app delegate stops creating the window and instead hands its React
//      Native factory to the scene delegate through
//      `ExpoReactNativeFactoryProvider`, which creates the window per scene.
const { withAppDelegate, withInfoPlist } = require('expo/config-plugins')

const SCENE_DELEGATE = 'EXExpoAppSceneDelegate'

const SCENE_MANIFEST = {
  UIApplicationSupportsMultipleScenes: false,
  UISceneConfigurations: {
    UIWindowSceneSessionRoleApplication: [
      {
        UISceneConfigurationName: 'Default Configuration',
        UISceneDelegateClassName: SCENE_DELEGATE,
      },
    ],
  },
}

const CLASS_LINE = 'class AppDelegate: ExpoAppDelegate {'
const PROVIDER_CLASS_LINE = 'class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {'

// The template's window start-up, which the scene delegate now does.
const WINDOW_START = /\n#if os\(iOS\) \|\| os\(tvOS\)\n\s*window = UIWindow\(frame: UIScreen\.main\.bounds\)\n\s*factory\.startReactNative\(\n\s*withModuleName: "main",\n\s*in: window,\n\s*launchOptions: launchOptions\)\n#endif\n/

/** Pure, so the AppDelegate rewrite can be tested without a prebuild. */
function adoptSceneLifecycle(contents) {
  if (contents.includes(PROVIDER_CLASS_LINE)) return contents
  if (!contents.includes(CLASS_LINE) || !WINDOW_START.test(contents)) {
    // A template change would otherwise ship an app that starts React Native
    // twice, or never; fail the prebuild instead.
    throw new Error(
      'with-scene-lifecycle: AppDelegate.swift no longer matches the Expo 57 template. '
      + 'Update plugins/with-scene-lifecycle.js for the new template.',
    )
  }
  return contents
    .replace(CLASS_LINE, PROVIDER_CLASS_LINE)
    .replace(WINDOW_START, '\n    // The scene delegate (EXExpoAppSceneDelegate) creates the window and starts\n    // React Native into it, from the factory above.\n')
}

function withSceneLifecycle(config) {
  config = withInfoPlist(config, (mod) => {
    mod.modResults.UIApplicationSceneManifest = SCENE_MANIFEST
    return mod
  })
  return withAppDelegate(config, (mod) => {
    if (mod.modResults.language !== 'swift') {
      throw new Error('with-scene-lifecycle: expected a Swift AppDelegate')
    }
    mod.modResults.contents = adoptSceneLifecycle(mod.modResults.contents)
    return mod
  })
}

module.exports = withSceneLifecycle
module.exports.adoptSceneLifecycle = adoptSceneLifecycle
module.exports.SCENE_MANIFEST = SCENE_MANIFEST
