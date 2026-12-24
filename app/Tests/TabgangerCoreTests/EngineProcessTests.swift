import Foundation
import XCTest

@testable import TabgangerCore

/// Runs a small Node script in place of the engine.
final class EngineProcessTests: XCTestCase {
    override class func setUp() { ignoreBrokenPipes() }

    private struct Run {
        let engine: EngineProcess
        let events: Recorder<EngineProcess.Event>

        var logs: [String] {
            events.all.compactMap { if case .log(let line) = $0 { return line } else { return nil } }
        }
        var exits: [EngineExit] {
            events.all.compactMap { if case .exited(let exit) = $0 { return exit } else { return nil } }
        }
    }

    private func launch(command: TimeInterval? = nil, beforeTerminate: TimeInterval = 10) throws -> Run {
        var timing = EngineProcess.Timing()
        timing.command = command
        timing.beforeTerminate = beforeTerminate
        timing.beforeKill = 0.3
        let events = Recorder<EngineProcess.Event>()
        let engine = EngineProcess(nodePath: try requireNode(), scriptPath: Paths.fakeEngine, timing: timing) {
            events.add($0)
        }
        addTeardownBlock { await engine.stop() }
        return Run(engine: engine, events: events)
    }

    private func start(
        _ behaviour: [String: Any] = [:], command: TimeInterval? = nil, beforeTerminate: TimeInterval = 10
    ) async throws -> Run {
        let run = try launch(command: command, beforeTerminate: beforeTerminate)
        let folder = try makeDataFolder(behaviour: behaviour)
        try await run.engine.start(EngineSettings(token: exampleToken, dataDir: folder.path))
        return run
    }

    func testTheFirstStateFollowsConfigure() async throws {
        let run = try launch()
        let folder = try makeDataFolder()
        let result = try await run.engine.start(EngineSettings(token: exampleToken, dataDir: folder.path))
        XCTAssertEqual(result.dataDir, folder.path)
        try await waitUntil("the first state") {
            run.events.all.contains { if case .state(let state) = $0 { return state.profiles.count == 1 } else { return false } }
        }
    }

    func testRepliesReachTheirCommands() async throws {
        let run = try await start()
        async let silent = run.engine.send(.createProfile(name: "silent"))
        try await run.engine.send(.createProfile(name: "work"))
        await assertThrows(.refused(code: .nameTaken, message: "Another profile already has this name.")) {
            try await run.engine.send(.createProfile(name: "refuse"))
        }
        await run.engine.stop()
        do {
            _ = try await silent
            XCTFail("A command without a reply can't succeed.")
        } catch {
            XCTAssertEqual(error as? EngineError, .notRunning)
        }
    }

    func testTheTokenIsNotInTheArgumentsOrTheEnvironment() async throws {
        let run = try await start()
        try await run.engine.send(.createProfile(name: "leaks"))
        try await waitUntil("the log line") { run.logs.contains("arguments=0 leaked=false") }
    }

    func testTheEngineGetsAShortEnvironment() async throws {
        setenv("NODE_DEBUG", "fs", 1)
        setenv("TABGANGER_TEST_VARIABLE", "x", 1)
        defer {
            unsetenv("NODE_DEBUG")
            unsetenv("TABGANGER_TEST_VARIABLE")
        }
        let run = try await start()
        try await run.engine.send(.createProfile(name: "environment"))
        try await waitUntil("the log line") { !run.logs.isEmpty }
        let line = try XCTUnwrap(run.logs.first)
        let environment = try JSONDecoder().decode([String: String].self, from: Data(line.utf8))
        XCTAssertNil(environment["NODE_DEBUG"])
        XCTAssertNil(environment["TABGANGER_TEST_VARIABLE"])
        XCTAssertEqual(environment["HOME"], ProcessInfo.processInfo.environment["HOME"])
        XCTAssertTrue(environment["PATH"]?.hasSuffix(":/usr/bin:/bin:/usr/sbin:/sbin") ?? false)
    }

    func testUnreadableAndUnknownMessagesAreSkipped() async throws {
        let run = try await start()
        try await run.engine.send(.createProfile(name: "garbage"))
        XCTAssertEqual(run.engine.unreadableLines, 1)
        try await run.engine.send(.createProfile(name: "unknown-message"))
        XCTAssertEqual(run.engine.unreadableLines, 1)
        try await waitUntil("one log line for each") { run.logs.count == 2 }
    }

    func testLogLinesAndApprovalsAreDelivered() async throws {
        let run = try await start()
        try await run.engine.send(.createProfile(name: "log"))
        try await waitUntil("the log") { run.logs == ["first line", "second line"] }
        try await run.engine.send(.createProfile(name: "approval"))
        try await waitUntil("the request and its end") {
            let types = run.events.all.suffix(2)
            guard case .approvalRequest(let request)? = types.first, case .approvalClosed(let closed)? = types.last
            else { return false }
            return request.requestId == closed.requestId
        }
    }

    func testEachExitHasItsMeaning() async throws {
        let damaged = FatalMessage(code: .profilesCorrupt, message: "The list is damaged.")
        let refused = EngineExit.Outcome.refused(code: .profilesCorrupt, message: damaged.message)
        let cases: [(String, EngineExit.Status, EngineExit.Outcome)] = [
            ("exit:0", .code(0), .stopped),
            ("exit:1", .code(1), .crashed),
            ("exit:2", .code(2), refused),
            ("exit:3", .code(3), refused),
            ("exit-silently:2", .code(2),
             .refused(code: nil, message: "The engine could not start. Its log has the reason.")),
            ("exit:7", .code(7), .crashed),
            ("signal:SIGKILL", .signal(SIGKILL), .crashed),
        ]
        for (name, status, outcome) in cases {
            let run = try await start()
            await assertThrows(.notRunning) { try await run.engine.send(.createProfile(name: name)) }
            try await waitUntil("the exit after \(name)") { !run.exits.isEmpty }
            let exit = try XCTUnwrap(run.exits.first)
            XCTAssertEqual(exit.status, status, name)
            XCTAssertEqual(exit.outcome, outcome, name)
            XCTAssertEqual(run.events.all.last, .exited(exit), "Nothing follows the exit.")
            XCTAssertEqual(run.events.all.contains(.fatal(damaged)), exit.fatal != nil)
            if name.hasPrefix("exit:") { XCTAssertEqual(run.logs, ["no line ending at the end"]) }
            // A stop that comes later does not turn a crash into a clean end.
            let late = await run.engine.stop()
            XCTAssertEqual(late, exit)
        }
    }

    func testStopEndsTheEngineCleanly() async throws {
        let run = try await start()
        async let first = run.engine.stop()
        async let second = run.engine.stop()
        let exits = await [first, second]
        XCTAssertEqual(exits[0], EngineExit(status: .code(0), requested: true, fatal: nil))
        XCTAssertEqual(exits[0], exits[1])
        try await waitUntil("one exit") { run.exits.count == 1 }
    }

    func testAnEngineThatIgnoresShutdownGetsSIGTERM() async throws {
        let run = try await start(["ignoreShutdown": true], beforeTerminate: 0.3)
        let exit = await run.engine.stop()
        XCTAssertEqual(exit.status, .signal(SIGTERM))
        XCTAssertEqual(exit.outcome, .stopped)
    }

    func testAnEngineThatIgnoresSIGTERMGetsSIGKILL() async throws {
        let run = try await start(["ignoreShutdown": true, "ignoreSigterm": true], beforeTerminate: 0.3)
        let exit = await run.engine.stop()
        XCTAssertEqual(exit.status, .signal(SIGKILL))
        XCTAssertEqual(exit.outcome, .stopped)
        try await waitUntil("the log") { run.logs == ["got SIGTERM"] }
    }

    func testACommandAfterTheExitFails() async throws {
        let run = try await start()
        await assertThrows(.notRunning) { try await run.engine.send(.createProfile(name: "exit:1")) }
        await assertThrows(.notRunning) { try await run.engine.send(.listProfiles) }
    }

    /// The write itself fails here, because the process is alive and has closed its end of the pipe.
    /// Without `ignoreBrokenPipes` this ends the test process.
    func testAWriteToABrokenPipeCountsAsTheEndOfTheEngine() async throws {
        let run = try await start(beforeTerminate: 0.3)
        try await run.engine.send(.createProfile(name: "close-stdin"))
        let sent = Date()
        await assertThrows(.notRunning) { try await run.engine.send(.createProfile(name: "silent")) }
        XCTAssertLessThan(Date().timeIntervalSince(sent), 5, "The command does not wait for its limit.")
        try await waitUntil("the exit") { run.exits.first?.outcome == .crashed }
    }

    func testACommandWithoutAReplyTimesOut() async throws {
        let run = try await start(command: 2)
        await assertThrows(.timedOut) { try await run.engine.send(.createProfile(name: "silent")) }
        try await run.engine.send(.createProfile(name: "work"))
    }

    func testAProgramThatDoesNotExistFails() async throws {
        let engine = EngineProcess(nodePath: "/no/such/node", scriptPath: Paths.fakeEngine) { _ in }
        await assertThrows(.launchFailed) { try await engine.start(EngineSettings(token: exampleToken)) }
        await assertThrows(.notRunning) { try await engine.send(.listProfiles) }
        await engine.stop()
    }

    func testAnEngineStoppedBeforeItsStartDoesNotStart() async throws {
        let run = try launch()
        await run.engine.stop()
        await assertThrows(.notRunning) { try await run.engine.start(EngineSettings(token: exampleToken)) }
    }
}
