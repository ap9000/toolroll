// swift-tools-version: 6.0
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
        .package(path: "../swift/ToolrollShared"),
        .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", exact: "1.21.0"),
    ],
    targets: [
        .target(
            name: "ToolrollCore",
            dependencies: [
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
                "ToolrollCore",
                "ToolrollRoadmapUI",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
                .product(name: "ToolrollSharedUI", package: "ToolrollShared"),
                .product(name: "SwiftTerm", package: "SwiftTerm"),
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
                "ToolrollRoadmapUI",
                "ToolrollCore",
                .product(name: "ToolrollShared", package: "ToolrollShared"),
            ],
            path: "Tests/ToolrollMacUITests"
        ),
    ]
)
