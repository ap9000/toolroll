// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ToolrollCompanionCore",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(name: "ToolrollCompanionTransport", targets: ["ToolrollCompanionTransport"]),
        .library(name: "ToolrollCompanionChat", targets: ["ToolrollCompanionChat"]),
        .library(
            name: "ToolrollCompanionCore",
            targets: ["ToolrollCompanionCore"]
        ),
    ],
    dependencies: [
        .package(path: "../../../swift/ToolrollShared"),
    ],
    targets: [
        .target(name: "ToolrollCompanionTransport"),
        .target(
            name: "ToolrollCompanionChat",
            dependencies: [
                "ToolrollCompanionTransport",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ]
        ),
        .target(
            name: "ToolrollCompanionCore",
            dependencies: [
                "ToolrollCompanionTransport",
                "ToolrollCompanionChat",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Sources/ToolrollCompanionCore"
        ),
        .testTarget(
            name: "ToolrollCompanionCoreTests",
            dependencies: [
                "ToolrollCompanionCore",
                "ToolrollCompanionTransport",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Tests/ToolrollCompanionCoreTests"
        ),
    ]
)
