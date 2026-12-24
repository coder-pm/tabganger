import AppKit
import SwiftUI
import TabgangerCore

/// Connects the engine, the menu and the windows.
@MainActor
final class AppController: ObservableObject {
    static let shared = AppController()

    private enum WindowID {
        static let node = "node"
        static let download = "download"
        static let settings = "settings"
        static func approval(_ requestId: String) -> String { "approval.\(requestId)" }
    }

    @Published private(set) var model: AppModel

    let settings: DefaultsSettingsStore
    let supervisor: EngineSupervisor
    private let tokens: KeychainTokenStore
    private let windows = WindowManager()
    private let notifications = Notifications()
    private let log = EngineLog(file: AppInfo.engineLog)
    private var logFailed = false
    private var shownOccasion: DueWindow.Occasion?
    private var shownApprovals: Set<String> = []
    private var shownAttention: Set<String> = []
    private var isExcludedFromBackup = false

    private init() {
        ignoreBrokenPipes()
        let settings = DefaultsSettingsStore()
        let tokens = KeychainTokenStore()
        let script = EngineLocator.scriptPath(
            environment: ProcessInfo.processInfo.environment, resourceFolder: Bundle.main.resourceURL)
        let supervisor = EngineSupervisor(
            options: EngineSupervisor.Options(scriptPath: script), settings: settings, tokens: tokens)
        self.settings = settings
        self.tokens = tokens
        self.supervisor = supervisor
        model = supervisor.model
    }

    func launch() {
        supervisor.onChange = { [weak self] in self?.refresh() }
        supervisor.onLog = { [weak self] line in self?.writeLog(line) }
        notifications.onClick = { [weak self] action in self?.perform(action) }
        supervisor.appDidLaunch()
    }

    func quit() async {
        await supervisor.quit()
    }

    /// Why agents can't reach the API, or nil.
    var apiProblem: String? {
        guard supervisor.status == .running, let api = supervisor.lastState?.api else { return nil }
        return AppModel.apiProblem(api)
    }

    // What the user can choose

    func perform(_ action: MenuAction) {
        switch action {
        case .start: supervisor.start()
        case .stop: Task { @MainActor in await supervisor.stop() }
        case .openBrowser(let profileId): openBrowser(profileId)
        case .showBrowser(let profileId):
            if !activateBrowser(profileId) { openBrowser(profileId) }
        case .setAskBeforeSubmit(let profileId, let asks):
            attempt("The setting was not changed") {
                try await self.supervisor.setAskBeforeSubmit(profileId: profileId, to: asks)
            }
        case .createProfile:
            askForName("New profile", button: "Create", text: "") { name in
                _ = try await self.supervisor.send(.createProfile(name: name))
            }
        case .renameProfile(let id):
            askForName("Rename “\(profileName(id))”", button: "Rename", text: profileName(id)) { name in
                _ = try await self.supervisor.send(.renameProfile(id: id, name: name))
            }
        case .deleteProfile(let id): deleteProfile(id)
        case .showWindow(let window): show(window)
        case .showApproval(let requestId): windows.bringForward(WindowID.approval(requestId))
        case .showSettings:
            windows.show(
                WindowID.settings, title: "\(AppInfo.name) settings",
                content: AnyView(SettingsView(controller: self)))
        case .copyAPIURL(let url): copy(url)
        case .copyAPIToken: copyToken()
        case .showActivityLog: showActivityLog()
        // From the run loop: on the main queue, the work that `applicationShouldTerminate` starts could
        // not run before `terminate` returns.
        case .quit: RunLoop.main.perform { MainActor.assumeIsolated { NSApp.terminate(nil) } }
        }
    }

    func downloadBrowser() {
        attempt("The download did not start") { _ = try await self.supervisor.send(.installBrowser) }
    }

    func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    private func copyToken() {
        do {
            guard let token = try tokens.read() else {
                return Alerts.show("There is no API token yet", "Start \(AppInfo.name), then copy the token.")
            }
            copy(token.value)
        } catch {
            Alerts.show("The API token was not copied", error.localizedDescription)
        }
    }

    private func showActivityLog() {
        let file = AppInfo.activityLog
        guard FileManager.default.fileExists(atPath: file.path) else {
            return Alerts.show("The activity log is empty", "Nothing has been logged yet.")
        }
        if !NSWorkspace.shared.open(file) {
            Alerts.show("The activity log could not be opened", "Open this file in a text editor: \(file.path)")
        }
    }

    private func openBrowser(_ profileId: String) {
        Task { @MainActor in
            do {
                try await supervisor.openBrowser(profileId: profileId)
                activateBrowser(profileId)
            } catch {
                // The setup and the download window say more than the error.
                if let window = model.window {
                    show(window)
                } else {
                    Alerts.show("The browser did not open", error.localizedDescription)
                }
            }
        }
    }

    /// Brings the browser of a profile to the front. Returns false when it does not run.
    @discardableResult
    private func activateBrowser(_ profileId: String) -> Bool {
        guard supervisor.status == .running,
            let pid = supervisor.lastState?.profiles.first(where: { $0.id == profileId })?.pid,
            let browser = NSRunningApplication(processIdentifier: pid)
        else { return false }
        return browser.activate(options: [.activateAllWindows])
    }

    private func deleteProfile(_ id: String) {
        let text = DeleteConfirmation(profileName: profileName(id))
        Alerts.present {
            let isConfirmed = Alerts.confirm(
                title: text.title, message: text.message, confirmButton: text.confirmButton,
                cancelButton: text.cancelButton)
            guard isConfirmed else { return }
            self.attempt("The profile was not deleted completely") {
                _ = try await self.supervisor.send(.deleteProfile(id: id))
            }
        }
    }

    /// Asks again with the reason when the engine refuses the name.
    private func askForName(
        _ title: String, button: String, text: String, problem: String? = nil,
        send: @escaping @MainActor (String) async throws -> Void
    ) {
        Alerts.present {
            guard let name = Alerts.askForName(title: title, button: button, text: text, problem: problem)
            else { return }
            Task { @MainActor in
                do {
                    try await send(name)
                } catch {
                    self.askForName(
                        title, button: button, text: name, problem: error.localizedDescription, send: send)
                }
            }
        }
    }

    private func attempt(_ failure: String, _ work: @escaping @MainActor () async throws -> Void) {
        Task { @MainActor in
            do {
                try await work()
            } catch {
                Alerts.show(failure, error.localizedDescription)
            }
        }
    }

    private func profileName(_ id: String) -> String {
        supervisor.profiles.first { $0.id == id }?.name ?? ""
    }

    // What follows from a change in the engine

    private func refresh() {
        // Set each time, because the settings window also shows values that are not in the model.
        model = supervisor.model
        updateDueWindow()
        updateApprovals()
        updateAttention()
        excludeProfilesFromBackup()
    }

    private func updateDueWindow() {
        guard let due = model.window else {
            if supervisor.status == .starting {
                // An open window stays while the engine starts. One that the user has closed comes back
                // if its reason is still there after the start.
                if !windows.isOpen(WindowID.node), !windows.isOpen(WindowID.download) { shownOccasion = nil }
            } else {
                shownOccasion = nil
                windows.close(WindowID.node)
                windows.close(WindowID.download)
            }
            return
        }
        guard due.occasion != shownOccasion else { return }
        shownOccasion = due.occasion
        show(due)
    }

    private func show(_ window: DueWindow) {
        switch window {
        case .nodeSetup:
            windows.close(WindowID.download)
            windows.show(
                WindowID.node, title: "\(AppInfo.name) needs Node.js",
                content: AnyView(NodeSetupView(controller: self)))
        case .download:
            windows.close(WindowID.node)
            windows.show(
                WindowID.download, title: "\(AppInfo.name) browser",
                content: AnyView(DownloadView(controller: self)))
        }
    }

    private func updateApprovals() {
        let open = supervisor.approvals
        let ids = Set(open.map { $0.requestId })
        let shown = shownApprovals
        shownApprovals = ids
        for id in shown.subtracting(ids) {
            windows.close(WindowID.approval(id))
            notifications.withdraw(Notice.id(approval: id))
        }
        for request in open where !shown.contains(request.requestId) {
            let id = request.requestId
            let window = ApprovalWindow.make(request) { [weak self] isAllowed in
                self?.answer(id, allow: isAllowed)
            }
            // Closing the window means Deny. After an answer the question is gone and this does nothing.
            windows.add(WindowID.approval(id), window) { [weak self] in self?.answer(id, allow: false) }
            notifications.post(Notice(approval: request))
        }
    }

    private func answer(_ requestId: String, allow: Bool) {
        attempt("Your answer did not arrive") {
            try await self.supervisor.answerApproval(requestId, allow: allow)
        }
    }

    private func updateAttention() {
        let notices = Notice.attention(in: supervisor.status == .running ? supervisor.lastState : nil)
        let ids = Set(notices.map { $0.id })
        let shown = shownAttention
        shownAttention = ids
        for id in shown.subtracting(ids) { notifications.withdraw(id) }
        for notice in notices where !shown.contains(notice.id) { notifications.post(notice) }
    }

    /// A backup of the profiles would be as good as the logins in them.
    private func excludeProfilesFromBackup() {
        guard !isExcludedFromBackup, supervisor.status == .running else { return }
        var folder = AppInfo.dataFolder.appendingPathComponent("profiles", isDirectory: true)
        // The engine makes the folder with the first profile.
        guard FileManager.default.fileExists(atPath: folder.path) else { return }
        isExcludedFromBackup = true
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        do {
            try folder.setResourceValues(values)
        } catch {
            writeLog("The profiles could not be left out of backups. \(error.localizedDescription)")
        }
    }

    private func writeLog(_ line: String) {
        do {
            try log.append(line)
        } catch {
            guard !logFailed else { return }
            logFailed = true
            NSLog("The engine log can't be written: %@", error.localizedDescription)
        }
    }
}
