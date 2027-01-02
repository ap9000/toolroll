// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "ToolrollMac",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(name: "ToolrollCore", targets: ["ToolrollCore"]),
        .library(name: "ToolrollRoadmapUI", targets: ["ToolrollRoadmapUI"]),
        .executable(name: "ToolrollApp", targets: ["ToolrollApp"]),
    ],
    dependencies: [
        .package(url: "https://github.com/openclaw/AXorcist.git", revision: "192906f44700948e29c3568d32c685c19516d190"),
        .package(path: "../swift/ToolrollShared"),
        .package(path: "../ios/Packages/ToolrollCompanionCore"),
        .package(url: "https://github.com/Lakr233/libghostty-spm.git", exact: "2.2.2026120701"),
        .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", exact: "1.21.0"),
    ],
    targets: [
        .binaryTarget(
            name: "Sparkle",
            url: "https://github.com/sparkle-project/Sparkle/releases/download/2.10.1/Sparkle-for-Swift-Package-Manager.zip",
            checksum: "4c2e48a3e50ebcc2c88a58a4c7264a1a99c3c31857ce754357afb9cdb323022a"
        ),
        .target(
            name: "ToolrollCore",
            dependencies: [
                .product(name: "GhosttyTheme", package: "libghostty-spm"),
                .product(name: "GhosttyTerminal", package: "libghostty-spm"),
                .product(name: "ToolrollSharedUI", package: "ToolrollShared"),
                .product(name: "AXorcist", package: "AXorcist"),
                .product(name: "ToolrollShared", package: "ToolrollShared"),
                .product(name: "SwiftTerm", package: "SwiftTerm"),
            ],
            path: "Sources/ToolrollCore"
        ),
        .target(
            name: "ToolrollRoadmapUI",
            dependencies: [
                "ToolrollCore",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
                .product(name: "ToolrollSharedUI", package: "ToolrollShared"),
            ],
            path: "Sources/ToolrollRoadmapUI"
        ),
        .executableTarget(
            name: "ToolrollApp",
            dependencies: [
                .product(name: "ToolrollCompanionTransport", package: "ToolrollCompanionCore"),
                .product(name: "ToolrollCompanionChat", package: "ToolrollCompanionCore"),
                "ToolrollCore",
                "ToolrollRoadmapUI",
                "Sparkle",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
                .product(name: "ToolrollSharedUI", package: "ToolrollShared"),
                .product(name: "SwiftTerm", package: "SwiftTerm"),
            ],
            path: "Sources/ToolrollApp"
        ),
        .executableTarget(
            name: "ToolrollTerminalProof",
            dependencies: [
                "ToolrollCore",
                .product(name: "GhosttyTerminal", package: "libghostty-spm"),
                .product(name: "SwiftTerm", package: "SwiftTerm"),
            ],
            path: "Sources/ToolrollTerminalProof"
        ),
        .testTarget(
            name: "ToolrollCoreTests",
            dependencies: [
                "ToolrollCore",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Tests/ToolrollCoreTests"
        ),
        .testTarget(
            name: "ToolrollMacUITests",
            dependencies: [
                "ToolrollApp",
                "ToolrollRoadmapUI",
                "ToolrollCore",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Tests/ToolrollMacUITests"
        ),
    ]
)
