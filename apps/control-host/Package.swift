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
        .testTarget(
            name: "CommandoControlHostTests",
            dependencies: ["CommandoControlHost"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
