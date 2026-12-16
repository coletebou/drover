// swift-tools-version: 6.0
// MenuBarCore: the menu bar app's pure logic (models, client, polling, SSE, preferences, hotkey
// parsing). The same sources are compiled straight into the DroverMenuBar app target by XcodeGen
// (see project.part.yml), so app files never `import MenuBarCore`. This package exists so the
// logic can be tested with `swift test` without Xcode.
import PackageDescription

let package = Package(
    name: "MenuBarCore",
    platforms: [.macOS(.v14)],
    products: [.library(name: "MenuBarCore", targets: ["MenuBarCore"])],
    // DroverKit: the freshness, reconnect, relative-time, attention and identity rules every client shares. The app
    // target gets it from the root project's package (project.part.yml); tools/*.sh build it as a static module.
    dependencies: [.package(path: "../../Packages/DroverKit")],
    targets: [
        .target(name: "MenuBarCore", dependencies: [.product(name: "DroverKit", package: "DroverKit")], path: "Sources/MenuBarCore"),
        .testTarget(
            name: "MenuBarCoreTests",
            dependencies: ["MenuBarCore", .product(name: "DroverKit", package: "DroverKit")],
            path: "Tests/MenuBarCoreTests",
            resources: [.copy("Fixtures")]
        ),
    ]
)
