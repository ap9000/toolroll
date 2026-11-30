// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ToolrollCompanionCore",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "ToolrollCompanionCore",
            targets: ["ToolrollCompanionCore"]
        ),
    ],
    dependencies: [
        .package(path: "../../../swift/ToolrollShared"),
    ],
    targets: [
        .target(
            name: "ToolrollCompanionCore",
            dependencies: [
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Sources/ToolrollCompanionCore"
        ),
        .testTarget(
            name: "ToolrollCompanionCoreTests",
            dependencies: [
                "ToolrollCompanionCore",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Tests/ToolrollCompanionCoreTests"
        ),
    ]
)
