import Foundation
import XCTest

@testable import TabgangerCore

/// Runs the engine from this repository in an empty data folder. No browser is downloaded.
@MainActor
final class RealEngineTests: XCTestCase {
    override class func setUp() { ignoreBrokenPipes() }

    /// The engine refuses a folder that holds other files, such as the one the fake engine reads.
    private func emptyDataFolder() throws -> URL {
        try makeDataFolder().appendingPathComponent("data")
    }

    private func supervisor(_ folder: URL) throws -> EngineSupervisor {
        let node = try requireNode()
        var options = EngineSupervisor.Options(scriptPath: Paths.realEngine, dataFolder: folder.path)
        options.downloadsMissingBrowser = false
        let supervisor = EngineSupervisor(
            options: options, settings: InMemorySettingsStore(nodePath: node), tokens: InMemoryTokenStore())
        addTeardownBlock { await supervisor.quit() }
        return supervisor
    }

    func testAProfileFromItsCreationToItsRemoval() async throws {
        let folder = try emptyDataFolder()
        let events = Recorder<EngineProcess.Event>()
        let engine = EngineProcess(nodePath: try requireNode(), scriptPath: Paths.realEngine) { events.add($0) }
        addTeardownBlock { await engine.stop() }
        let states = {
            events.all.compactMap { event -> EngineState? in
                if case .state(let state) = event { return state } else { return nil }
            }
        }
        let owner = folder.appendingPathComponent("engine.pid").path

        let token = APIToken.generate()
        XCTAssertEqual(token.value.count, 43)
        let result = try await engine.start(EngineSettings(token: token, dataDir: folder.path))
        XCTAssertEqual(result.dataDir, folder.path)
        XCTAssertEqual(result.protocol, AppInfo.protocolVersion)
        try await waitUntil("the first state") { !states().isEmpty }
        XCTAssertEqual(states().first?.browser.status, .missing)
        XCTAssertEqual(states().first?.profiles, [])
        XCTAssertTrue(FileManager.default.fileExists(atPath: owner))

        let created = try await engine.send(.createProfile(name: "work")).profile
        let profile = try XCTUnwrap(created)
        XCTAssertEqual(profile.name, "work")
        try await waitUntil("the new profile") { states().last?.profiles == [profile] }

        let renamed = try await engine.send(.renameProfile(id: profile.id, name: "lab-a")).profile
        XCTAssertEqual(renamed?.name, "lab-a")
        let listed = try await engine.send(.listProfiles).profiles
        XCTAssertEqual(listed?.map(\.name), ["lab-a"])

        try await engine.send(.deleteProfile(id: profile.id))
        try await waitUntil("the empty list") { states().last?.profiles == [] }
        do {
            try await engine.send(.openProfile(id: profile.id))
            XCTFail("The profile is gone.")
        } catch EngineError.refused(let code, _) {
            XCTAssertEqual(code, .profileNotFound)
        }

        let exit = await engine.stop()
        XCTAssertEqual(exit.status, .code(0))
        XCTAssertEqual(engine.unreadableLines, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: owner), "Nobody owns the data folder.")
    }

    func testSettingsOfTheRealEngine() async throws {
        let folder = try emptyDataFolder()
        let settings = InMemorySettingsStore(nodePath: try requireNode())
        settings.defaultProfile = "p_aaaaaaaaaaaa"
        // A free port below the range of the ones the system hands out.
        settings.port = Int.random(in: 20_000..<30_000)
        var options = EngineSupervisor.Options(scriptPath: Paths.realEngine, dataFolder: folder.path)
        options.downloadsMissingBrowser = false
        let supervisor = EngineSupervisor(options: options, settings: settings, tokens: InMemoryTokenStore())
        addTeardownBlock { await supervisor.quit() }

        supervisor.start()
        try await waitUntil("running without the profile that is gone") { supervisor.status == .running }
        try await waitUntil("the cleared setting") { settings.defaultProfile == nil }
        XCTAssertEqual(supervisor.lastState?.api.listening, true)

        let made = try await supervisor.send(.createProfile(name: "work")).profile
        let profile = try XCTUnwrap(made)
        try await supervisor.setDefaultProfile(profile.id)
        try await supervisor.changePort(settings.port + 1)
        try await waitUntil("the new port") { supervisor.lastState?.api.port == settings.port }
        try await supervisor.regenerateToken()
        try await supervisor.setAskBeforeSubmit(profileId: profile.id, to: false)
        try await waitUntil("the changed profile") { supervisor.lastState?.profiles.first?.askBeforeSubmit == false }
        do {
            try await supervisor.setCaptureDir(folder.appendingPathComponent("captures").path)
            XCTFail("A capture folder inside the data folder is refused.")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("inside the data folder"), error.localizedDescription)
        }
        XCTAssertNil(settings.captureDir)

        try await supervisor.send(.deleteProfile(id: profile.id))
        try await waitUntil("the cleared default") { settings.defaultProfile == nil && settings.lastProfiles.isEmpty }
    }

    /// SLOW: the engine waits 15 seconds for the other one before it gives up.
    func testASecondEngineOnTheSameDataFolderIsRefusedSlow() async throws {
        let folder = try emptyDataFolder()
        let first = try supervisor(folder)
        first.start()
        try await waitUntil("the first engine") { first.status == .running }

        let second = try supervisor(folder)
        second.start()
        try await waitUntil("the refusal", timeout: 40) {
            if case .failed = second.status { return true } else { return false }
        }
        guard case .failed(.engineRefused(let code, let message)) = second.status else {
            return XCTFail("The status is \(second.status).")
        }
        XCTAssertEqual(code, .dataDirInUse)
        XCTAssertTrue(message.contains("is using the data folder \(folder.path)"), message)
        XCTAssertEqual(second.model.menu.first?.title, message)
        XCTAssertEqual(first.status, .running)
    }
}
