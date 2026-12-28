import Foundation
import XCTest

@testable import TabgangerCore

private final class LockedTokenStore: TokenStore {
    func read() throws -> APIToken? { throw CocoaError(.fileReadNoPermission) }
    func write(_ token: APIToken) throws {}
}

private final class ReadOnlyTokenStore: TokenStore {
    func read() throws -> APIToken? { exampleToken }
    func write(_ token: APIToken) throws { throw CocoaError(.fileWriteNoPermission) }
}

@MainActor
final class EngineSupervisorTests: XCTestCase {
    private let settings = InMemorySettingsStore()
    private let tokens = InMemoryTokenStore()
    private let waits = Recorder<TimeInterval>()

    override class func setUp() { ignoreBrokenPipes() }

    private func supervisor(
        _ folder: URL, node: NodeLookup? = nil, tokens: TokenStore? = nil, commandTimeout: TimeInterval? = nil
    ) throws -> EngineSupervisor {
        var options = EngineSupervisor.Options(scriptPath: Paths.fakeEngine, dataFolder: folder.path)
        options.timing.command = commandTimeout
        let found = NodeLookup.found(path: try requireNode(), version: NodeVersion(major: 24, minor: 0, patch: 0))
        let supervisor = EngineSupervisor(
            options: options, settings: settings, tokens: tokens ?? self.tokens,
            policy: RestartPolicy(now: { 0 }),
            locateNode: { _ in node ?? found },
            checkNode: { path in
                switch path {
                case "/new/node": return found
                case "/old/node":
                    return .tooOld(path: path, version: NodeVersion(major: 22, minor: 1, patch: 0))
                default: return .missing
                }
            },
            sleep: { [waits] in waits.add($0) })
        addTeardownBlock { await supervisor.quit() }
        return supervisor
    }

    private func starts(_ folder: URL) -> Int {
        (try? Data(contentsOf: folder.appendingPathComponent("starts")).count) ?? 0
    }

    private func commands(_ folder: URL) -> [Substring] {
        let text = try? String(contentsOf: folder.appendingPathComponent("commands"), encoding: .utf8)
        return (text ?? "").split(separator: "\n")
    }

    func testStartAndStop() async throws {
        let supervisor = try supervisor(makeDataFolder())
        var seen: [EngineStatus] = []
        supervisor.onChange = { [unowned supervisor] in if seen.last != supervisor.status { seen.append(supervisor.status) } }

        supervisor.appDidLaunch()
        try await waitUntil("running") { supervisor.status == .running }
        XCTAssertNotNil(settings.nodePath, "The path that works is saved.")
        XCTAssertEqual(try tokens.read()?.value.count, 43)
        XCTAssertEqual(supervisor.model.icon, .running)

        await supervisor.stop()
        XCTAssertEqual(seen, [.starting, .running, .stopping, .stopped])
        XCTAssertTrue(settings.stoppedByUser)
        XCTAssertEqual(supervisor.lastState?.profiles.map(\.name), ["work"])
        await assertThrows(.notRunning) { try await supervisor.send(.listProfiles) }
    }

    func testTheChoiceToStopIsKeptAndQuitDoesNotChangeIt() async throws {
        settings.stoppedByUser = true
        let supervisor = try supervisor(makeDataFolder())
        supervisor.appDidLaunch()
        XCTAssertEqual(supervisor.status, .stopped)

        supervisor.start()
        XCTAssertFalse(settings.stoppedByUser)
        try await waitUntil("running") { supervisor.status == .running }
        await supervisor.quit()
        XCTAssertEqual(supervisor.status, .stopped)
        XCTAssertFalse(settings.stoppedByUser)
    }

    func testAStoredTokenIsKept() async throws {
        try tokens.write(exampleToken)
        let supervisor = try supervisor(makeDataFolder())
        supervisor.start()
        try await waitUntil("running") { supervisor.status == .running }
        XCTAssertEqual(try tokens.read(), exampleToken)
    }

    func testStopDuringTheStart() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        supervisor.start()
        await supervisor.stop()
        XCTAssertEqual(supervisor.status, .stopped)
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(supervisor.status, .stopped)
        XCTAssertEqual(starts(folder), 0)
    }

    func testOpenBrowserStartsAStoppedEngine() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        try await supervisor.openBrowser(profileId: "p_aaaaaaaaaaaa")
        XCTAssertEqual(supervisor.status, .running)
        XCTAssertEqual(commands(folder), ["profile.open"])
    }

    func testOpenBrowserFailsWithTheReasonWhenTheEngineCanNotStart() async throws {
        let supervisor = try supervisor(makeDataFolder(), node: .missing)
        do {
            try await supervisor.openBrowser(profileId: "p_aaaaaaaaaaaa")
            XCTFail("Nothing was thrown.")
        } catch {
            XCTAssertEqual(error as? EngineFailure, .nodeMissing)
        }
    }

    func testAProblemWithNodeIsReported() async throws {
        let version = NodeVersion(major: 22, minor: 1, patch: 0)
        let cases: [(NodeLookup, EngineFailure)] = [
            (.missing, .nodeMissing),
            (.tooOld(path: "/old/node", version: version), .nodeTooOld(path: "/old/node", version: version)),
        ]
        for (lookup, failure) in cases {
            let supervisor = try supervisor(makeDataFolder(), node: lookup)
            supervisor.start()
            try await waitUntil("the failure") { supervisor.status == .failed(failure) }
            XCTAssertNil(settings.nodePath)
        }
    }

    func testATokenStoreThatFailsIsReported() async throws {
        let supervisor = try supervisor(makeDataFolder(), tokens: LockedTokenStore())
        supervisor.start()
        try await waitUntil("the failure") { supervisor.status == .failed(.tokenUnavailable) }
    }

    func testAnAppWithoutItsEngineIsReported() async throws {
        let supervisor = EngineSupervisor(
            options: EngineSupervisor.Options(scriptPath: nil), settings: settings, tokens: tokens,
            locateNode: { _ in .missing })
        supervisor.start()
        try await waitUntil("the failure") { supervisor.status == .failed(.engineMissing) }
        XCTAssertEqual(
            supervisor.model.menu.first?.title,
            "This copy of Tabganger is incomplete, because its engine is missing. Build it again with scripts/make-app.sh.")
    }

    func testACrashedEngineIsStartedAgain() async throws {
        let folder = try makeDataFolder(behaviour: ["crashes": 2])
        let supervisor = try supervisor(folder)
        supervisor.start()
        try await waitUntil("running after two crashes") { supervisor.status == .running }
        XCTAssertEqual(waits.all, [1, 2])
        XCTAssertEqual(starts(folder), 3)
    }

    func testACrashWhileRunningIsFollowedByARestart() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        supervisor.start()
        try await waitUntil("running") { supervisor.status == .running }
        await assertThrows(.notRunning) { try await supervisor.send(.createProfile(name: "signal:SIGKILL")) }
        try await waitUntil("the second start") { starts(folder) == 2 && supervisor.status == .running }
    }

    func testFiveCrashesInARowAreTheEnd() async throws {
        let folder = try makeDataFolder(behaviour: ["crashes": 5])
        let supervisor = try supervisor(folder)
        supervisor.start()
        try await waitUntil("the failure") { supervisor.status == .failed(.crashedTooOften) }
        XCTAssertEqual(waits.all, [1, 2, 4, 8])
        XCTAssertEqual(starts(folder), 5)
        XCTAssertEqual(supervisor.model.icon, .needsAttention)

        supervisor.start()
        try await waitUntil("running after a new start") { supervisor.status == .running }
    }

    func testAnEngineThatGivesUpIsNotStartedAgain() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        supervisor.start()
        try await waitUntil("running") { supervisor.status == .running }
        await assertThrows(.notRunning) { try await supervisor.send(.createProfile(name: "exit:2")) }
        try await waitUntil("the failure") {
            supervisor.status
                == .failed(.engineRefused(code: .profilesCorrupt, message: "The list is damaged."))
        }
        XCTAssertEqual(starts(folder), 1)
    }

    func testRefusedSettingsAreReported() async throws {
        let folder = try makeDataFolder(behaviour: ["configure": "refuse"])
        let supervisor = try supervisor(folder)
        supervisor.start()
        try await waitUntil("the failure") {
            supervisor.status
                == .failed(.engineRefused(code: nil, message: #"The field "token" must be longer."#))
        }
        XCTAssertEqual(starts(folder), 1)
    }

    func testAnEngineThatNeverAnswersIsReplaced() async throws {
        let folder = try makeDataFolder(behaviour: ["configure": "silent"])
        let supervisor = try supervisor(folder, commandTimeout: 1)
        supervisor.start()
        try await waitUntil("a second start") { starts(folder) >= 2 }
        XCTAssertEqual(waits.all.first, 1)
    }

    func testAMissingBrowserIsDownloadedOnce() async throws {
        let folder = try makeDataFolder(behaviour: ["browser": "missing"])
        let supervisor = try supervisor(folder)
        supervisor.start()
        try await waitUntil("the download") { commands(folder) == ["browser.install"] }
        XCTAssertEqual(supervisor.model.window, .download(.running(progress: nil)))
    }

    // Profiles of the last launch

    func testTheProfilesAreRememberedForTheNextLaunch() async throws {
        let folder = try makeDataFolder()
        let first = try supervisor(folder)
        try await run(first)
        XCTAssertEqual(settings.lastProfiles, [work])
        try await first.send(.createProfile(name: "deleting"))
        try await waitUntil("the end of the profile") { self.settings.lastProfiles.isEmpty }
        await first.quit()
    }

    func testOpenBrowserInTheMenuOfAStoppedAppStartsTheEngine() async throws {
        settings.lastProfiles = [work]
        settings.stoppedByUser = true
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        supervisor.appDidLaunch()
        XCTAssertNil(supervisor.lastState)
        let open = try XCTUnwrap(supervisor.model.menu.first { $0.title == "work" }?.children.first)
        XCTAssertTrue(open.isEnabled)
        guard case .openBrowser(let profileId) = open.action else { return XCTFail("not Open Browser") }
        try await supervisor.openBrowser(profileId: profileId)
        XCTAssertEqual(commands(folder), ["profile.open"])
        XCTAssertEqual(try messages(folder).last?["profileId"] as? String, work.id)
    }

    // Settings

    func testTheSettingsGoIntoTheFirstMessage() async throws {
        settings.port = 7800
        settings.defaultProfile = work.id
        settings.captureDir = "/captures"
        let folder = try makeDataFolder()
        try await run(try supervisor(folder))
        let first = try XCTUnwrap(try messages(folder).first)
        XCTAssertEqual(first["type"] as? String, "configure")
        XCTAssertEqual(first["port"] as? Int, 7800)
        XCTAssertEqual(first["defaultProfile"] as? String, work.id)
        XCTAssertEqual(first["captureDir"] as? String, "/captures")
    }

    func testChangesReachARunningEngineAndAreSaved() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        try await run(supervisor)
        var changes = 0
        supervisor.onChange = { changes += 1 }

        try await supervisor.changePort(7801)
        try await supervisor.setDefaultProfile(work.id)
        try await supervisor.setCaptureDir("/captures")
        XCTAssertEqual(settings.port, 7801)
        XCTAssertEqual(settings.defaultProfile, work.id)
        XCTAssertEqual(settings.captureDir, "/captures")
        XCTAssertEqual(changes, 3)

        try await supervisor.setDefaultProfile(nil)
        try await supervisor.setCaptureDir(nil)
        try await supervisor.setAskBeforeSubmit(profileId: work.id, to: false)
        XCTAssertNil(settings.defaultProfile)
        XCTAssertNil(settings.captureDir)

        let sent = try messages(folder).dropFirst().map { message -> [String: Any] in
            message.filter { $0.key != "id" }
        }
        XCTAssertEqual(
            sent.map { $0 as NSDictionary },
            [
                ["type": "settings.update", "port": 7801],
                ["type": "settings.update", "defaultProfile": work.id],
                ["type": "settings.update", "captureDir": "/captures"],
                ["type": "settings.update", "defaultProfile": NSNull()],
                ["type": "settings.update", "captureDir": AppInfo.defaultCaptureFolder.path],
                ["type": "profiles.update", "profileId": work.id, "askBeforeSubmit": false],
            ])
    }

    func testChangesWhileStoppedAreSaved() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        try await supervisor.changePort(1024)
        try await supervisor.setDefaultProfile(work.id)
        try await supervisor.setCaptureDir("/captures")
        XCTAssertEqual(settings.port, 1024)
        XCTAssertEqual(settings.defaultProfile, work.id)
        XCTAssertEqual(settings.captureDir, "/captures")
        XCTAssertEqual(starts(folder), 0)
        await assertThrows(.notRunning) {
            try await supervisor.setAskBeforeSubmit(profileId: self.work.id, to: false)
        }
    }

    func testAChangeDuringTheStartReachesTheEngine() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        supervisor.start()
        try await supervisor.changePort(7802)
        XCTAssertEqual(supervisor.status, .running)
        XCTAssertEqual(try messages(folder).last?["port"] as? Int, 7802)
        XCTAssertEqual(settings.port, 7802)
    }

    func testARefusedChangeIsNotSaved() async throws {
        let supervisor = try supervisor(makeDataFolder())
        try await run(supervisor)
        for port in [0, 80, 1023, 65536, -1] {
            await assertFails(SettingError.portInvalid) { try await supervisor.changePort(port) }
        }
        XCTAssertEqual(settings.port, AppInfo.defaultPort)
        XCTAssertEqual(
            SettingError.portInvalid.localizedDescription,
            "The port must be a whole number from 1024 to 65535. Enter another one.")

        await assertFails(
            EngineError.refused(code: .badRequest, message: "The capture folder is inside the data folder.")
        ) { try await supervisor.setCaptureDir("/x/refused") }
        XCTAssertNil(settings.captureDir)
        await assertFails(
            EngineError.refused(code: .badRequest, message: "The default profile does not exist.")
        ) { try await supervisor.setDefaultProfile("p_gone") }
        XCTAssertNil(settings.defaultProfile)
    }

    func testAChangeThatALaterOneReplacedIsNotSaved() async throws {
        settings.captureDir = "/before"
        let folder = try makeDataFolder(behaviour: ["replaced": ["captureDir"]])
        let supervisor = try supervisor(folder)
        try await run(supervisor)
        try await supervisor.setCaptureDir("/captures")
        XCTAssertEqual(try messages(folder).last?["captureDir"] as? String, "/captures")
        XCTAssertEqual(settings.captureDir, "/before")
    }

    func testAChangeIsSavedWhenOnlyAnotherSettingWasReplaced() async throws {
        let supervisor = try supervisor(makeDataFolder(behaviour: ["replaced": ["port"]]))
        try await run(supervisor)
        try await supervisor.setCaptureDir("/captures")
        XCTAssertEqual(settings.captureDir, "/captures")
    }

    func testANewTokenIsStoredAndSent() async throws {
        try tokens.write(exampleToken)
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        try await run(supervisor)
        try await supervisor.regenerateToken()
        let token = try XCTUnwrap(tokens.read())
        XCTAssertNotEqual(token, exampleToken)
        XCTAssertEqual(try messages(folder).last?["type"] as? String, "settings.update")
        // The fake engine now looks for the new token.
        let logs = Recorder<String>()
        supervisor.onLog = { logs.add($0) }
        try await supervisor.send(.createProfile(name: "leaks"))
        try await waitUntil("the log line") { logs.all.contains("arguments=0 leaked=false") }
    }

    func testATokenThatCanNotBeStoredChangesNothing() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder, tokens: ReadOnlyTokenStore())
        try await run(supervisor)
        do {
            try await supervisor.regenerateToken()
            XCTFail("Nothing was thrown.")
        } catch {
            XCTAssertEqual((error as? CocoaError)?.code, .fileWriteNoPermission)
        }
        XCTAssertEqual(try messages(folder).count, 1, "The engine keeps the old token.")
    }

    func testATokenTheEngineDoesNotTakeIsReported() async throws {
        let silent = try supervisor(makeDataFolder(behaviour: ["settings": "silent"]), commandTimeout: 1)
        try await run(silent)
        await assertFails(SettingError.tokenNotApplied) { try await silent.regenerateToken() }

        // This engine ends. The next one gets the new token at its start.
        let folder = try makeDataFolder(behaviour: ["settings": "exit"])
        let ending = try supervisor(folder)
        try await run(ending)
        try await ending.regenerateToken()
        try await waitUntil("the second start") { self.starts(folder) == 2 && ending.status == .running }
    }

    func testADefaultProfileThatDisappearsIsCleared() async throws {
        settings.defaultProfile = work.id
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        try await run(supervisor)
        try await supervisor.send(.createProfile(name: "deleting"))
        XCTAssertEqual(settings.defaultProfile, work.id, "The delete can still fail.")
        try await supervisor.send(.createProfile(name: "gone"))
        try await waitUntil("the message") { (try? self.messages(folder).last?["type"] as? String) == "settings.update" }
        XCTAssertNil(settings.defaultProfile)
        XCTAssertEqual(try messages(folder).last?["defaultProfile"] as? NSNull, NSNull())
    }

    func testADefaultProfileThatIsGoneDoesNotKeepTheEngineFromStarting() async throws {
        settings.defaultProfile = "p_gone"
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        try await run(supervisor)
        try await waitUntil("the cleared setting") { self.settings.defaultProfile == nil }
        XCTAssertEqual(starts(folder), 2, "Two messages to one process.")
        XCTAssertEqual(waits.all, [])
    }

    func testAnotherRefusedSettingKeepsTheDefaultProfile() async throws {
        settings.defaultProfile = work.id
        settings.captureDir = "/x/refused"
        let supervisor = try supervisor(makeDataFolder())
        supervisor.start()
        try await waitUntil("the failure") {
            supervisor.status
                == .failed(.engineRefused(code: nil, message: "The capture folder is inside the data folder."))
        }
        XCTAssertEqual(settings.defaultProfile, work.id)
    }

    func testOnlyANodeThatWorksIsChosen() async throws {
        let supervisor = try supervisor(makeDataFolder())
        await assertFails(SettingError.notNode(path: "/bin/ls")) { try await supervisor.chooseNode(at: "/bin/ls") }
        await assertFails(SettingError.nodeTooOld(NodeVersion(major: 22, minor: 1, patch: 0))) {
            try await supervisor.chooseNode(at: "/old/node")
        }
        XCTAssertNil(settings.nodePath)
        try await supervisor.chooseNode(at: "/new/node")
        XCTAssertEqual(settings.nodePath, "/new/node")
        XCTAssertEqual(supervisor.status, .stopped)
    }

    // Questions

    func testAQuestionIsOpenUntilItsAnswer() async throws {
        let folder = try makeDataFolder()
        let supervisor = try supervisor(folder)
        try await run(supervisor)
        try await supervisor.send(.createProfile(name: "ask"))
        try await waitUntil("the state with the question") { supervisor.lastState?.approvals.count == 1 }
        XCTAssertEqual(supervisor.approvals.map(\.requestId), ["r_1"])
        XCTAssertEqual(
            supervisor.approvals.first?.summary["method"], .string("POST"),
            "The state has no details. They must not replace the ones that are there.")

        var openAfterTheAnswer = 0
        supervisor.onChange = { openAfterTheAnswer = max(openAfterTheAnswer, supervisor.approvals.count) }
        try await supervisor.answerApproval("r_1", allow: true)
        let answer = try XCTUnwrap(try messages(folder).last)
        XCTAssertEqual(answer["requestId"] as? String, "r_1")
        XCTAssertEqual(answer["allow"] as? Bool, true)
        try await waitUntil("the state without it") { supervisor.lastState?.approvals.isEmpty == true }
        XCTAssertEqual(openAfterTheAnswer, 0, "An older state does not open the question again.")

        let count = try messages(folder).count
        try await supervisor.answerApproval("r_1", allow: false)
        XCTAssertEqual(try messages(folder).count, count, "A second answer is not sent.")
    }

    func testAQuestionThatEndsIsRemoved() async throws {
        let supervisor = try supervisor(makeDataFolder())
        try await run(supervisor)
        try await supervisor.send(.createProfile(name: "ask"))
        try await waitUntil("the question") { supervisor.approvals.count == 1 }
        try await supervisor.send(.createProfile(name: "withdraw"))
        try await waitUntil("its end") { supervisor.approvals.isEmpty }

        try await supervisor.send(.createProfile(name: "ask"))
        try await waitUntil("the next question") { supervisor.approvals.count == 1 }
        await supervisor.stop()
        XCTAssertEqual(supervisor.approvals, [])
    }

    func testTheMessageAboutTheEndIsEnough() async throws {
        let supervisor = try supervisor(makeDataFolder())
        try await run(supervisor)
        var counts: [Int] = []
        supervisor.onChange = { counts.append(supervisor.approvals.count) }
        // The request and its end, with no state after them.
        try await supervisor.send(.createProfile(name: "approval"))
        try await waitUntil("the request and its end") { counts == [1, 0] }
    }

    func testAQuestionThatOnlyTheStateHasIsShown() async throws {
        let supervisor = try supervisor(makeDataFolder())
        try await run(supervisor)
        try await supervisor.send(.createProfile(name: "ask:lost"))
        try await waitUntil("the question") { supervisor.approvals.map(\.summary) == [[:]] }
    }

    func testALateAnswer() async throws {
        let supervisor = try supervisor(makeDataFolder(behaviour: ["answers": "late"]))
        try await run(supervisor)
        try await supervisor.send(.createProfile(name: "ask"))
        try await waitUntil("the question") { supervisor.approvals.count == 1 }
        await assertThrows(.refused(code: .approvalNotFound, message: "This question is no longer open.")) {
            try await supervisor.answerApproval("r_1", allow: true)
        }
        try await waitUntil("its end") { supervisor.lastState?.approvals.isEmpty == true }
        try await supervisor.send(.createProfile(name: "ask"))
        try await waitUntil("the next question") { supervisor.approvals.count == 1 }
        try await supervisor.answerApproval("r_1", allow: false)
    }

    // Helpers

    private let work = KnownProfile(id: "p_aaaaaaaaaaaa", name: "work")

    private func run(_ supervisor: EngineSupervisor) async throws {
        supervisor.start()
        try await waitUntil("running") { supervisor.status == .running }
    }

    /// Everything the fake engine got, without the token.
    private func messages(_ folder: URL) throws -> [[String: Any]] {
        try String(contentsOf: folder.appendingPathComponent("messages"), encoding: .utf8)
            .split(separator: "\n")
            .compactMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
    }

    private func assertFails<E: Error & Equatable>(
        _ expected: E, file: StaticString = #filePath, line: UInt = #line, _ work: () async throws -> Void
    ) async {
        do {
            try await work()
            XCTFail("Nothing was thrown.", file: file, line: line)
        } catch {
            XCTAssertEqual(error as? E, expected, file: file, line: line)
        }
    }
}
