// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ToolrollMac",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(name: "ToolrollCore", targets: ["ToolrollCore"]),
        .executable(name: "ToolrollApp", targets: ["ToolrollApp"]),
    ],
    dependencies: [
        .package(path: "../swift/ToolrollShared"),
    ],
    targets: [
        .target(
            name: "ToolrollCore",
            dependencies: [
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Sources/ToolrollCore"
        ),
        .executableTarget(
            name: "ToolrollApp",
            dependencies: [
                "ToolrollCore",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
                .product(name: "ToolrollSharedUI", package: "ToolrollShared"),
            ],
            path: "Sources/ToolrollApp"
        ),
        .testTarget(
            name: "ToolrollCoreTests",
            dependencies: [
                "ToolrollCore",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Tests/ToolrollCoreTests"
        ),
    ]
)
