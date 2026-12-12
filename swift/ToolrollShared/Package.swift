// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ToolrollShared",
    platforms: [
        .macOS(.v14),
        .iOS(.v17),
    ],
    products: [
        .library(name: "ToolrollShared", targets: ["ToolrollShared"]),
        .library(name: "ToolrollSharedUI", targets: ["ToolrollSharedUI"]),
    ],
    targets: [
        .target(
            name: "ToolrollShared",
            path: "Sources/ToolrollShared",
            resources: [.copy("Resources/DemoFixtures")]
        ),
        .target(
            name: "ToolrollSharedUI",
            dependencies: ["ToolrollShared"],
            path: "Sources/ToolrollSharedUI",
            resources: [.process("Colors.xcassets")]
        ),
        .testTarget(
            name: "ToolrollSharedTests",
            dependencies: ["ToolrollShared", "ToolrollSharedUI"],
            path: "Tests/ToolrollSharedTests"
        ),
    ]
)
