# The same sources Package.swift builds, as one CocoaPods module: React Native apps link
# through CocoaPods and cannot depend on a Swift package from a pod. With both folders in one
# module there is no CommandoControlProtocol to import, hence `#if canImport` in the kit.
Pod::Spec.new do |s|
  s.name = 'CommandoControlKit'
  s.version = '1.0.0'
  s.summary = 'Remote control of a Mac from an iPhone or iPad, through the Commando daemon'
  s.homepage = 'https://github.com/laeijebor/commando'
  s.license = { type: 'UNLICENSED' }
  s.author = 'Commando'
  s.source = { path: '.' }
  s.platforms = { ios: '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.source_files = 'Sources/CommandoControlProtocol/**/*.swift', 'Sources/CommandoControlKit/**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
