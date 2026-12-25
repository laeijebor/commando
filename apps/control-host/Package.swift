// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "CommandoControlHost",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "CommandoControlHost", targets: ["CommandoControlHost"])],
    dependencies: [.package(path: "../../packages/control-kit")],
    targets: [
        // Declarations for CGVirtualDisplay, which CoreGraphics exports without a public header.
        .target(name: "VirtualDisplayBridge", publicHeadersPath: "include"),
        .executableTarget(
            name: "CommandoControlHost",
            dependencies: [
                "VirtualDisplayBridge",
                .product(name: "CommandoControlProtocol", package: "control-kit"),
            ],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // Development only, never part of the app: see Tools/loopback.sh.
        .executableTarget(name: "ControlDemo", path: "Tools/ControlDemo", swiftSettings: [.swiftLanguageMode(.v5)]),
        .executableTarget(
            name: "ControlProbe",
            dependencies: [.product(name: "CommandoControlProtocol", package: "control-kit")],
            path: "Tools/ControlProbe",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "CommandoControlHostTests",
            dependencies: ["CommandoControlHost"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
