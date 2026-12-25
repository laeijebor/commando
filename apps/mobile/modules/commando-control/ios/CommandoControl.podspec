Pod::Spec.new do |s|
  s.name = 'CommandoControl'
  s.version = '1.0.0'
  s.summary = 'Expo view around CommandoControlKit'
  s.homepage = 'https://github.com/laeijebor/commando'
  s.license = { type: 'UNLICENSED' }
  s.author = 'Commando'
  s.source = { path: '.' }
  s.platforms = { ios: '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.source_files = '**/*.swift'
  s.dependency 'ExpoModulesCore'
  # Linked from packages/control-kit by the second `podspecPath` in expo-module.config.json.
  s.dependency 'CommandoControlKit'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
