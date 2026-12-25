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
            // Adds --sandbox and --loopback, and lets the helper serve any daemon. The app that gets
            // installed must have none of it, because other programs could borrow its permissions.
            // For an optimized development build: swift build -c release -Xswiftc -DDEVELOPMENT
            swiftSettings: [.swiftLanguageMode(.v5), .define("DEVELOPMENT", .when(configuration: .debug))]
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
