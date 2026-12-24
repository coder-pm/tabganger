// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "Tabganger",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "TabgangerCore", targets: ["TabgangerCore"]),
    ],
    targets: [
        .target(name: "TabgangerCore"),
        .testTarget(
            name: "TabgangerCoreTests",
            dependencies: ["TabgangerCore"],
            // The tests read this folder through its path in the source tree.
            exclude: ["Fixtures"]
        ),
    ]
)

#if os(macOS)
// SwiftUI exists only on a Mac. The core builds and runs its tests on Linux too.
package.targets.append(.executableTarget(name: "Tabganger", dependencies: ["TabgangerCore"]))
#endif
