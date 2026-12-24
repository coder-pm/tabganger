import Foundation
import XCTest

@testable import TabgangerCore

private final class FakeSystem: NodeLookupSystem, @unchecked Sendable {
    /// What each Node prints for `--version`. Nil stands for a program that fails or hangs.
    var nodes: [String: String?] = [:]
    var shellOutput: String?
    var calls: [String] = []
    var timeouts: Set<TimeInterval> = []

    func isExecutable(_ path: String) -> Bool { nodes.keys.contains(path) }

    func run(_ path: String, _ arguments: [String], timeout: TimeInterval) -> String? {
        calls.append(([path] + arguments).joined(separator: " "))
        timeouts.insert(timeout)
        return arguments == ["-ilc", "command -v node"] ? shellOutput : nodes[path] ?? nil
    }
}

final class NodeLocatorTests: XCTestCase {
    private let homebrew = "/opt/homebrew/bin/node"
    private let local = "/usr/local/bin/node"
    private let shellCall = "/bin/zsh -ilc command -v node"
    private let system = FakeSystem()

    private func locate(saved: String? = nil) -> NodeLookup {
        NodeLocator(system: system, shell: "/bin/zsh").locate(savedPath: saved)
    }

    private func found(_ path: String, _ major: Int = 24) -> NodeLookup {
        .found(path: path, version: NodeVersion(major: major, minor: 1, patch: 0))
    }

    func testThePlacesAreTriedInOrder() {
        system.nodes = ["/saved/node": "v24.1.0\n", homebrew: "v24.1.0\n", local: "v24.1.0\n", "/shell/node": "v24.1.0\n"]
        system.shellOutput = "/shell/node\n"

        XCTAssertEqual(locate(saved: "/saved/node"), found("/saved/node"))
        XCTAssertEqual(system.calls, ["/saved/node --version"], "The first match ends the lookup.")

        system.nodes["/saved/node"] = nil
        XCTAssertEqual(locate(saved: "/saved/node"), found(homebrew))
        system.nodes[homebrew] = nil
        XCTAssertEqual(locate(), found(local))
        system.nodes[local] = nil
        system.calls = []
        XCTAssertEqual(locate(), found("/shell/node"))
        XCTAssertEqual(system.calls, [shellCall, "/shell/node --version"])
        XCTAssertEqual(system.timeouts, [5])
    }

    func testANewerNodeFurtherDownWinsOverOneThatIsTooOld() {
        system.nodes = ["/saved/node": "v22.1.0", homebrew: "v26.1.0"]
        XCTAssertEqual(locate(saved: "/saved/node"), found(homebrew, 26))
    }

    func testTheFirstOneThatIsTooOldIsReported() {
        system.nodes = [homebrew: "v22.1.0", local: "v9.11.2"]
        XCTAssertEqual(
            locate(), .tooOld(path: homebrew, version: NodeVersion(major: 22, minor: 1, patch: 0)))
        XCTAssertTrue(system.calls.contains(shellCall), "The shell is asked before giving up.")
    }

    func testNothingIsFound() {
        XCTAssertEqual(locate(saved: "/gone/node"), .missing)
        system.shellOutput = "alias node='nodenv exec node'\n"
        XCTAssertEqual(locate(), .missing)
    }

    func testNoiseAroundTheShellAnswerIsSkipped() {
        system.nodes = ["/Users/a b/.nvm/bin/node": "v24.1.0"]
        system.shellOutput = "Welcome back\n/etc/motd was read\n  /Users/a b/.nvm/bin/node  \r\n/tmp/session saved\nBye\n"
        XCTAssertEqual(locate(), found("/Users/a b/.nvm/bin/node"))
    }

    func testAShellThatDoesNotExistIsReplacedByZsh() {
        system.nodes = ["/opt/homebrew/bin/fish": nil as String?, "/shell/node": "v24.1.0"]
        system.shellOutput = "/shell/node\n"
        let cases: [(String?, String)] = [
            ("/opt/homebrew/bin/fish", "/opt/homebrew/bin/fish"),
            (nil, "/bin/zsh"), ("", "/bin/zsh"), ("zsh", "/bin/zsh"), ("/gone/bash", "/bin/zsh"),
        ]
        for (shell, used) in cases {
            system.calls = []
            XCTAssertEqual(NodeLocator(system: system, shell: shell).locate(savedPath: nil), found("/shell/node"))
            XCTAssertEqual(system.calls.first, "\(used) -ilc command -v node", shell ?? "nil")
        }
    }

    func testOneProgramCanBeChecked() {
        system.nodes = [homebrew: "v24.1.0", local: "v22.1.0", "/bin/ls": nil as String?]
        let locator = NodeLocator(system: system, shell: nil)
        XCTAssertEqual(locator.check(homebrew), found(homebrew))
        XCTAssertEqual(
            locator.check(local), .tooOld(path: local, version: NodeVersion(major: 22, minor: 1, patch: 0)))
        XCTAssertEqual(locator.check("/bin/ls"), .missing)
        XCTAssertEqual(locator.check("/gone"), .missing)
    }

    func testANodeThatDoesNotAnswerIsSkipped() {
        system.nodes = [homebrew: nil as String?, local: "v24.1.0"]
        XCTAssertEqual(locate(), found(local))
    }

    func testVersionsAreRead() {
        let version = { (text: String) in NodeVersion(text).map { [$0.major, $0.minor, $0.patch] } }
        XCTAssertEqual(version("v24.17.0"), [24, 17, 0])
        XCTAssertEqual(version("v24.0.0-nightly20250101abc\n"), [24, 0, 0])
        XCTAssertEqual(version("v9.11.2"), [9, 11, 2])
        for text in ["", "\n", "24.17.0", "v24", "v24.x.0", "v24.1.", "node: command not found"] {
            XCTAssertNil(version(text), text)
        }
        XCTAssertLessThan(NodeVersion("v9.11.2")!, NodeVersion("v24.0.0")!)
    }

    // The real system

    func testAProgramThatRunsTooLongIsEnded() throws {
        let start = Date()
        XCTAssertNil(LocalSystem().run("/bin/sh", ["-c", "echo early; exec sleep 20"], timeout: 0.3))
        XCTAssertLessThan(Date().timeIntervalSince(start), 5)
    }

    func testAProgramLeftInTheBackgroundDoesNotHoldTheAnswerBack() {
        #if os(macOS)
        let start = Date()
        #endif
        XCTAssertEqual(LocalSystem().run("/bin/sh", ["-c", "sleep 3 & echo answer"], timeout: 10), "answer\n")
        #if os(macOS)
        // On Linux, Foundation itself notices the exit only when the background program has ended.
        XCTAssertLessThan(Date().timeIntervalSince(start), 2.5)
        #endif
    }

    func testAProgramThatFailsHasNoAnswer() {
        XCTAssertNil(LocalSystem().run("/bin/sh", ["-c", "echo text; exit 1"], timeout: 5))
        XCTAssertNil(LocalSystem().run("/no/such/program", [], timeout: 5))
        XCTAssertFalse(LocalSystem().isExecutable("/tmp"))
        XCTAssertTrue(LocalSystem().isExecutable("/bin/sh"))
    }
}
