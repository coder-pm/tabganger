import Foundation
import XCTest

@testable import TabgangerCore

enum Paths {
    static let tests = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    static let engine = tests.appendingPathComponent("../../../engine").standardizedFileURL
    static let fakeEngine = tests.appendingPathComponent("Fixtures/fake-engine.mjs").path
    static let realEngine = engine.appendingPathComponent("src/main.ts").path
    static let messages = engine.appendingPathComponent("test/fixtures/protocol")
}

let exampleToken = APIToken("example-token-0000000000000000000000000000")

/// The Node on the PATH, or a skipped test.
func requireNode() throws -> String {
    let folders = (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":")
    for folder in folders {
        let path = "\(folder)/node"
        if case .found(path, _) = NodeLocator(shell: "/none").locate(savedPath: path) { return path }
    }
    throw XCTSkip("This test needs Node.js 24 or later on the PATH.")
}

/// Polls until the condition holds. Fails the test when it does not hold in time.
@MainActor
func waitUntil(
    _ what: String, timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line,
    _ condition: @MainActor () -> Bool
) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
        if Date() > deadline {
            XCTFail("Waited \(timeout) s for: \(what)", file: file, line: line)
            throw CancellationError()
        }
        try await Task.sleep(nanoseconds: 10_000_000)
    }
}

/// A temporary data folder that is removed after the test.
extension XCTestCase {
    func makeDataFolder(behaviour: [String: Any] = [:]) throws -> URL {
        let folder = FileManager.default.temporaryDirectory
            .appendingPathComponent("tabganger-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        try JSONSerialization.data(withJSONObject: behaviour)
            .write(to: folder.appendingPathComponent("behaviour.json"))
        return folder
    }

    func assertThrows<T>(
        _ expected: EngineError, file: StaticString = #filePath, line: UInt = #line,
        _ work: () async throws -> T
    ) async {
        do {
            _ = try await work()
            XCTFail("Nothing was thrown.", file: file, line: line)
        } catch {
            XCTAssertEqual(error as? EngineError, expected, file: file, line: line)
        }
    }
}

func isAlive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 }

/// Collects what a callback delivers. Safe to use from any thread.
final class Recorder<Element>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Element] = []

    var all: [Element] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }

    func add(_ item: Element) {
        lock.lock()
        defer { lock.unlock() }
        items.append(item)
    }
}

/// Reads an engine message written as JSON in a test.
func event(_ json: String, file: StaticString = #filePath, line: UInt = #line) throws -> EngineEvent {
    try XCTUnwrap(EngineEvent(line: json), "This is not a message.", file: file, line: line)
}

func makeState(
    browser: String = "ready", progress: String = "null", listening: Bool = false, apiError: String = "null",
    profiles: [(name: String, status: String)] = [], attention: String = "", approvals: String = ""
) throws -> EngineState {
    let list = profiles.map {
        """
        {"id":"p_\($0.name)","name":"\($0.name)","askBeforeSubmit":true,\
        "createdAt":"2026-12-23T21:00:00.000Z","status":"\($0.status)","pid":null}
        """
    }
    let message = try event(
        """
        {"type":"state","engine":{"version":"0.1.0","protocol":1},\
        "browser":{"status":"\(browser)","progress":\(progress),"error":null},\
        "api":{"listening":\(listening),"port":7717,"error":\(apiError)},\
        "profiles":[\(list.joined(separator: ","))],"attention":[\(attention)],"approvals":[\(approvals)]}
        """)
    guard case .state(let state) = message else { throw CancellationError() }
    return state
}
