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
    ],
    targets: [
        .target(
            name: "ToolrollCore",
            dependencies: [
                .product(name: "AXorcist", package: "AXorcist"),
                .product(name: "ToolrollShared", package: "ToolrollShared"),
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
                "ToolrollCore",
                "ToolrollRoadmapUI",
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
