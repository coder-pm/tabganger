import XCTest

@testable import TabgangerCore

final class AppModelTests: XCTestCase {
    private let approval = """
        {"requestId":"r_1","kind":"submit","profileId":"p_work","profileName":"work","url":null,\
        "expiresAt":"2026-12-23T21:01:00.000Z","summary":{}}
        """
    private let challenge = """
        {"kind":"challenge","profileId":"p_work","tabId":"t_1","url":"https://example.com/",\
        "since":"2026-12-23T21:00:00.000Z"}
        """
    private let oldNode = EngineFailure.nodeTooOld(
        path: "/usr/local/bin/node", version: NodeVersion(major: 22, minor: 1, patch: 0))

    private let end = ["-", "(Copy API URL)", "(Copy API Token)", "Show Activity Log", "Settings…", "-", "Quit"]

    private func notices(_ model: AppModel) -> [MenuItem] { model.menu.filter { $0.kind == .notice } }

    /// The menu as text. `-` is a separator, `(…)` is disabled, `*` is the running mark
    /// and `[x]` is a switch.
    private func outline(_ items: [MenuItem]) -> [String] {
        items.flatMap { item -> [String] in
            if item.kind == .separator { return ["-"] }
            let title = item.isEnabled ? item.title : "(\(item.title))"
            let check = item.isChecked.map { $0 ? "[x] " : "[ ] " } ?? ""
            return [check + title + (item.isRunning ? " *" : "")] + outline(item.children).map { "  " + $0 }
        }
    }

    // Icon

    func testTheIconFollowsTheEngine() throws {
        let state = try makeState()
        XCTAssertEqual(AppModel(status: .stopped, state: nil).icon, .stopped)
        XCTAssertEqual(AppModel(status: .starting, state: nil).icon, .stopped)
        XCTAssertEqual(AppModel(status: .running, state: state).icon, .running)
        XCTAssertEqual(AppModel(status: .stopping, state: state).icon, .running)
    }

    func testEachProblemOfARunningEngineNeedsAttention() throws {
        let problems: [(EngineState, String, MenuAction?)] = [
            (try makeState(profiles: [("work", "running")], attention: challenge),
             "A site in “work” is waiting for you.", .showBrowser(profileId: "p_work")),
            (try makeState(approvals: approval), "An agent is asking for your permission in “work”.",
             .showApproval(requestId: "r_1")),
            (try makeState(apiError: #""port_in_use""#),
             "Port 7717 is taken by another app. Choose another port in Settings.", .showSettings),
            (try makeState(apiError: #""other""#),
             "The API could not start on port 7717 (other). Choose another port in Settings.", .showSettings),
            (try makeState(browser: "failed"), "The browser could not be downloaded.",
             AppModel(status: .running, state: try makeState(browser: "failed")).window.map { .showWindow($0) }),
        ]
        for (state, reason, action) in problems {
            let model = AppModel(status: .running, state: state)
            XCTAssertEqual(model.icon, .needsAttention, reason)
            XCTAssertEqual(notices(model).map(\.title), [reason])
            XCTAssertEqual(notices(model).map(\.action), [action])
            XCTAssertEqual(notices(model).map(\.isEnabled), [true], reason)
            XCTAssertEqual(model.menu.first?.kind, .notice, "The reason is at the top.")
            // What an engine said before it ended is no longer true.
            XCTAssertEqual(AppModel(status: .stopped, state: state).icon, .stopped, reason)
        }
    }

    func testEachFailureNeedsAttention() {
        let failures: [EngineFailure] = [
            .engineMissing, .nodeMissing, oldNode, .crashedTooOften, .tokenUnavailable,
            .engineRefused(code: .profilesCorrupt, message: "The list is damaged."),
        ]
        for failure in failures {
            let model = AppModel(status: .failed(failure), state: nil)
            XCTAssertEqual(model.icon, .needsAttention)
            XCTAssertEqual(notices(model).map(\.title), [failure.localizedDescription])
        }
        XCTAssertEqual(failures.last?.localizedDescription, "The list is damaged.")
        XCTAssertTrue(oldNode.localizedDescription.contains("/usr/local/bin/node is version 22.1.0"))
    }

    // Menu

    func testTheMenuWhileStoppedKeepsTheProfiles() throws {
        let state = try makeState(browser: "missing", profiles: [("work", "running")])
        XCTAssertEqual(
            outline(AppModel(status: .stopped, state: state).menu),
            [
                "Start", "-", "work", "  Open Browser", "  [x] (Ask before submitting)", "  (Rename…)", "  (Delete…)",
                "(New Profile…)",
            ] + end)
        XCTAssertEqual(outline(AppModel(status: .stopped, state: nil).menu), ["Start", "-", "(New Profile…)"] + end)
    }

    func testTheProfilesOfTheLastLaunchAreShownUntilThereIsAState() throws {
        let known = [KnownProfile(id: "p_work", name: "work")]
        for status in [EngineStatus.stopped, .starting, .failed(.nodeMissing)] {
            let menu = AppModel(status: status, state: nil, lastProfiles: known).menu
            let profile = try XCTUnwrap(menu.first { $0.kind == .profile })
            XCTAssertEqual(outline([profile]), ["work", "  Open Browser", "  (Rename…)", "  (Delete…)"])
            XCTAssertEqual(profile.children.first?.action, .openBrowser(profileId: "p_work"))
        }
        let state = try makeState(profiles: [("lab-a", "stopped")])
        let menu = AppModel(status: .running, state: state, lastProfiles: known).menu
        XCTAssertEqual(menu.filter { $0.kind == .profile }.map(\.title), ["lab-a"])
    }

    func testTheSwitchForAskingFollowsTheProfile() throws {
        let json = """
            {"id":"p_a","name":"a","askBeforeSubmit":false,"createdAt":"2026-12-23T21:00:00.000Z",\
            "status":"stopped","pid":null}
            """
        let off = try JSONDecoder().decode(Profile.self, from: Data(json.utf8))
        let base = try makeState(profiles: [("work", "stopped")])
        let state = EngineState(
            engine: base.engine, browser: base.browser, api: base.api, profiles: base.profiles + [off],
            attention: [], approvals: [])
        let switches = AppModel(status: .running, state: state).menu.flatMap(\.children)
            .filter { $0.isChecked != nil }
        XCTAssertEqual(switches.map(\.isChecked), [true, false])
        XCTAssertEqual(
            switches.map(\.action),
            [.setAskBeforeSubmit(profileId: "p_work", to: false), .setAskBeforeSubmit(profileId: "p_a", to: true)])
    }

    func testTheAPIItemsNeedAnAPIThatListens() throws {
        let copies = { (model: AppModel) in model.menu.filter { ["url", "token"].contains($0.id) } }
        let state = try makeState(listening: true)
        let items = copies(AppModel(status: .running, state: state))
        XCTAssertEqual(items.map(\.action), [.copyAPIURL("http://127.0.0.1:7717/v1"), .copyAPIToken])
        XCTAssertEqual(items.map(\.isEnabled), [true, true])
        XCTAssertEqual(
            copies(AppModel(status: .stopped, state: state)).map(\.isEnabled), [false, false],
            "Nothing listens once the engine has stopped.")
        XCTAssertEqual(
            copies(AppModel(status: .running, state: try makeState())).map(\.isEnabled), [false, false])
    }

    func testTheMenuWhileRunning() throws {
        let menu = AppModel(
            status: .running, state: try makeState(profiles: [("work", "running"), ("lab-a", "stopped")])
        ).menu
        XCTAssertEqual(
            outline(menu),
            [
                "Stop", "-",
                "work *", "  Open Browser", "  [x] Ask before submitting", "  Rename…", "  Delete…",
                "lab-a", "  Open Browser", "  [x] Ask before submitting", "  Rename…", "  Delete…",
                "New Profile…",
            ] + end)
        XCTAssertEqual(
            menu.flatMap { [$0] + $0.children }.compactMap(\.action),
            [
                .stop,
                .openBrowser(profileId: "p_work"), .setAskBeforeSubmit(profileId: "p_work", to: false),
                .renameProfile(id: "p_work"), .deleteProfile(id: "p_work"),
                .openBrowser(profileId: "p_lab-a"), .setAskBeforeSubmit(profileId: "p_lab-a", to: false),
                .renameProfile(id: "p_lab-a"), .deleteProfile(id: "p_lab-a"),
                .createProfile, .copyAPIURL("http://127.0.0.1:7717/v1"), .copyAPIToken, .showActivityLog,
                .showSettings, .quit,
            ])
        let ids = menu.flatMap { [$0] + $0.children }.map(\.id)
        XCTAssertEqual(Set(ids).count, ids.count, "Every item has its own id.")
    }

    func testTheMenuWhenAttentionIsNeeded() throws {
        let state = try makeState(profiles: [("work", "running")], attention: challenge, approvals: approval)
        let menu = AppModel(status: .running, state: state).menu
        XCTAssertEqual(
            outline(menu).prefix(4),
            [
                "An agent is asking for your permission in “work”.",
                "A site in “work” is waiting for you.",
                "-", "Stop",
            ])

        let failed = AppModel(status: .failed(.crashedTooOften), state: state).menu
        XCTAssertEqual(outline(failed)[2], "Start")
        XCTAssertFalse(failed.contains { $0.isRunning })
    }

    func testStopIsNotOfferedTwice() throws {
        let menu = AppModel(status: .stopping, state: try makeState(profiles: [("work", "running")])).menu
        XCTAssertEqual(outline(menu).prefix(4), ["(Stop)", "-", "work", "  (Open Browser)"])
        XCTAssertEqual(AppModel(status: .starting, state: nil).menu.first?.action, .stop)
    }

    func testAProfileThatIsBeingDeletedCanNotBeUsed() throws {
        let menu = AppModel(status: .running, state: try makeState(profiles: [("work", "deleting")])).menu
        XCTAssertEqual(
            outline(menu)[2...6],
            ["(work)", "  (Open Browser)", "  [x] (Ask before submitting)", "  (Rename…)", "  (Delete…)"])
    }

    func testOpenBrowserWaitsForTheDownload() throws {
        for browser in ["missing", "installing", "failed"] {
            let state = try makeState(browser: browser, profiles: [("work", "stopped")])
            XCTAssertTrue(outline(AppModel(status: .running, state: state).menu).contains("  (Open Browser)"), browser)
        }
    }

    // Windows

    func testTheNodeSetupWindowIsDueWithItsReason() {
        for failure in [EngineFailure.nodeMissing, oldNode] {
            let model = AppModel(status: .failed(failure), state: nil)
            let window = DueWindow.nodeSetup(reason: failure.localizedDescription)
            XCTAssertEqual(model.window, window)
            XCTAssertEqual(notices(model).first?.action, .showWindow(window))
        }
    }

    func testTheDownloadWindowIsDueUntilTheBrowserIsReady() throws {
        let window = { (state: EngineState) in AppModel(status: .running, state: state).window }
        XCTAssertEqual(window(try makeState(browser: "missing")), .download(.running(progress: nil)))
        XCTAssertEqual(window(try makeState(browser: "installing")), .download(.running(progress: nil)))
        XCTAssertEqual(
            window(try makeState(browser: "installing", progress: "0.4")), .download(.running(progress: 0.4)))
        XCTAssertEqual(
            window(try makeState(browser: "installing", progress: "1.2")), .download(.running(progress: 1)))
        XCTAssertNil(window(try makeState(browser: "ready")))
        XCTAssertNil(window(try makeState(browser: "updating")))

        let failed = AppModel(status: .running, state: try makeState(browser: "failed"))
        guard case .download(.failed) = failed.window else { return XCTFail("no window for the failed download") }
        XCTAssertEqual(notices(failed).first?.action, failed.window.map { .showWindow($0) })
    }

    func testAWindowComesBackOnlyForANewReason() {
        let occasion = { (window: DueWindow) in window.occasion }
        XCTAssertEqual(
            occasion(.download(.running(progress: nil))), occasion(.download(.running(progress: 0.5))))
        XCTAssertNotEqual(
            occasion(.download(.running(progress: 0.5))), occasion(.download(.failed(message: "m"))))
        XCTAssertEqual(occasion(.nodeSetup(reason: "a")), occasion(.nodeSetup(reason: "b")))
    }

    func testNoWindowIsDueOtherwise() throws {
        XCTAssertNil(AppModel(status: .stopped, state: try makeState(browser: "missing")).window)
        XCTAssertNil(AppModel(status: .starting, state: nil).window)
        XCTAssertNil(AppModel(status: .failed(.crashedTooOften), state: nil).window)
    }

    func testTheDeleteConfirmationNamesTheProfileAndTheLoss() {
        let confirmation = DeleteConfirmation(profileName: "work")
        XCTAssertEqual(confirmation.title, "Delete “work”?")
        XCTAssertEqual(
            confirmation.message,
            "This removes the logins and all other browser data of “work” from this Mac. It can't be undone.")
    }
}
