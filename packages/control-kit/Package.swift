// swift-tools-version: 6.0

import PackageDescription

// Portable remote-control kit. `CommandoControlProtocol` (Foundation only) is the wire
// contract shared with the macOS helper in apps/control-host; `CommandoControlKit` is the
// whole iOS client. The Commando app embeds it through apps/mobile/modules/commando-control
// and the standalone Commando Control app (apps/control) links it directly.
let package = Package(
    name: "CommandoControlKit",
    platforms: [.iOS("16.4"), .macOS(.v14)],
    products: [
        .library(name: "CommandoControlProtocol", targets: ["CommandoControlProtocol"]),
        .library(name: "CommandoControlKit", targets: ["CommandoControlKit"]),
    ],
    targets: [
        .target(name: "CommandoControlProtocol", swiftSettings: [.swiftLanguageMode(.v5)]),
        .target(
            name: "CommandoControlKit",
            dependencies: ["CommandoControlProtocol"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "CommandoControlProtocolTests",
            dependencies: ["CommandoControlProtocol"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "CommandoControlKitTests",
            dependencies: ["CommandoControlKit"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
