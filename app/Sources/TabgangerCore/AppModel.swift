import Foundation

public enum IconState: Equatable, Sendable {
    case stopped, running, needsAttention
}

public enum MenuAction: Equatable, Sendable {
    case start
    case stop
    case openBrowser(profileId: String)
    /// Bring the browser that already runs to the front, with the tab it shows now.
    case showBrowser(profileId: String)
    case renameProfile(id: String)
    case deleteProfile(id: String)
    case setAskBeforeSubmit(profileId: String, to: Bool)
    case createProfile
    case showWindow(DueWindow)
    case showApproval(requestId: String)
    case showSettings
    case copyAPIURL(String)
    case copyAPIToken
    case showActivityLog
    case quit
}

public struct MenuItem: Equatable, Identifiable, Sendable {
    public enum Kind: Equatable, Sendable {
        /// A line that says why the user is needed.
        case notice
        case command
        /// A profile. Its commands are in `children`.
        case profile
        case separator
    }

    /// Stays the same while the menu changes around the item.
    public let id: String
    public let kind: Kind
    public var title = ""
    public var isEnabled = true
    /// The browser of this profile runs.
    public var isRunning = false
    /// Nil for an item that is no switch.
    public var isChecked: Bool?
    public var action: MenuAction?
    public var children: [MenuItem] = []
}

/// The window the app shows without being asked.
public enum DueWindow: Equatable, Sendable {
    /// Node is missing or too old. The text says which.
    case nodeSetup(reason: String)
    case download(Download)

    /// What makes the window appear. It appears once for each, so that a window the user closed does not
    /// come back with every step of the download.
    public enum Occasion: Equatable, Sendable {
        case nodeSetup, download, downloadFailed
    }

    public var occasion: Occasion {
        switch self {
        case .nodeSetup: return .nodeSetup
        case .download(.running): return .download
        case .download(.failed): return .downloadFailed
        }
    }

    public enum Download: Equatable, Sendable {
        /// From 0 to 1, or nil while the size is not known.
        case running(progress: Double?)
        /// Offer to try again with `EngineCommand.installBrowser`.
        case failed(message: String)
    }
}

public struct DeleteConfirmation: Equatable, Sendable {
    public let title: String
    public let message: String
    public let confirmButton: String
    public let cancelButton: String

    public init(profileName: String) {
        title = "Delete “\(profileName)”?"
        message = "This removes the logins and all other browser data of “\(profileName)” from this Mac. It can't be undone."
        confirmButton = "Delete"
        cancelButton = "Cancel"
    }
}

/// What the menu bar shows, computed from the status of the engine and the last state it sent.
public struct AppModel: Equatable, Sendable {
    public let icon: IconState
    public let menu: [MenuItem]
    public let window: DueWindow?

    /// `lastProfiles` are shown until the first state is there.
    public init(status: EngineStatus, state: EngineState?, lastProfiles: [KnownProfile] = []) {
        // The last state of an engine that has ended says nothing about now, except which profiles
        // there are.
        let live = status == .running ? state : nil
        let window = Self.window(status, live)
        let notices = Self.notices(status, live, window)

        self.window = window
        self.menu = Self.menu(status, state, lastProfiles, live, notices)
        if !notices.isEmpty {
            icon = .needsAttention
        } else {
            icon = status == .running || status == .stopping ? .running : .stopped
        }
    }

    private static func window(_ status: EngineStatus, _ live: EngineState?) -> DueWindow? {
        switch status {
        case .failed(let failure):
            switch failure {
            case .nodeMissing, .nodeTooOld: return .nodeSetup(reason: failure.localizedDescription)
            case .engineMissing, .engineRefused, .crashedTooOften, .tokenUnavailable: return nil
            }
        case .stopped, .starting, .running, .stopping: break
        }
        switch live?.browser.status {
        // The download starts by itself.
        case .missing: return .download(.running(progress: nil))
        case .installing:
            return .download(.running(progress: live?.browser.progress.map { min(max($0, 0), 1) }))
        case .failed:
            return .download(
                .failed(message: "The browser could not be downloaded. Check your internet connection and try again.")
            )
        case .ready, .unknown, nil: return nil
        }
    }

    private static func notices(
        _ status: EngineStatus, _ live: EngineState?, _ window: DueWindow?
    ) -> [MenuItem] {
        if case .failed(let failure) = status {
            return [notice("failure", failure.localizedDescription, window.map { .showWindow($0) })]
        }
        guard let live else { return [] }
        var notices: [MenuItem] = []
        if live.browser.status == .failed {
            notices.append(notice("browser", "The browser could not be downloaded.", window.map { .showWindow($0) }))
        }
        if let problem = apiProblem(live.api) {
            notices.append(notice("api", problem, .showSettings))
        }
        for approval in live.approvals {
            notices.append(
                notice(
                    "approval.\(approval.requestId)",
                    "An agent is asking for your permission in “\(approval.profileName)”.",
                    .showApproval(requestId: approval.requestId))
            )
        }
        for (index, entry) in live.attention.enumerated() {
            let name = live.profiles.first { $0.id == entry.profileId }?.name ?? "a profile"
            let text = entry.kind == .challenge
                ? "A site in “\(name)” is waiting for you."
                : "“\(name)” needs your attention."
            notices.append(notice("attention.\(index)", text, .showBrowser(profileId: entry.profileId)))
        }
        return notices
    }

    /// Why agents can't reach the API, or nil.
    public static func apiProblem(_ api: EngineState.API) -> String? {
        guard let error = api.error else { return nil }
        return error == "port_in_use"
            ? "Port \(api.port) is taken by another app. Choose another port in Settings."
            : "The API could not start on port \(api.port) (\(error)). Choose another port in Settings."
    }

    private static func notice(_ id: String, _ text: String, _ action: MenuAction?) -> MenuItem {
        MenuItem(id: "notice.\(id)", kind: .notice, title: text, isEnabled: action != nil, action: action)
    }

    private static func menu(
        _ status: EngineStatus, _ state: EngineState?, _ lastProfiles: [KnownProfile], _ live: EngineState?,
        _ notices: [MenuItem]
    ) -> [MenuItem] {
        var menu = notices
        if !notices.isEmpty { menu.append(separator("notices")) }

        switch status {
        case .stopped, .failed:
            menu.append(command("start", "Start", .start))
        case .starting, .running, .stopping:
            menu.append(command("stop", "Stop", .stop, isEnabled: status != .stopping))
        }
        menu.append(separator("engine"))

        // Open Browser starts the engine if needed. Changes to the list need a running one.
        let isRunning = status == .running
        let browserIsUsable: Bool
        switch live?.browser.status {
        case .missing, .installing, .failed: browserIsUsable = false
        case .ready, .unknown, nil: browserIsUsable = status != .stopping
        }
        if let state {
            for profile in state.profiles {
                let exists = live == nil || profile.status != .deleting
                var item = profileItem(
                    profile.id, profile.name, exists: exists, isRunning: isRunning,
                    canOpen: exists && browserIsUsable)
                item.isRunning = live != nil && profile.status == .running
                var asks = command(
                    "ask.\(profile.id)", "Ask before submitting",
                    .setAskBeforeSubmit(profileId: profile.id, to: !profile.askBeforeSubmit),
                    isEnabled: exists && isRunning)
                asks.isChecked = profile.askBeforeSubmit
                item.children.insert(asks, at: 1)
                menu.append(item)
            }
        } else {
            // Whether these ask before submitting is known only to the engine.
            for profile in lastProfiles {
                menu.append(
                    profileItem(
                        profile.id, profile.name, exists: true, isRunning: isRunning, canOpen: browserIsUsable))
            }
        }
        menu.append(command("create", "New Profile…", .createProfile, isEnabled: isRunning))
        menu.append(separator("profiles"))

        let isListening = live?.api.listening == true
        let url = AppInfo.apiURL(port: live?.api.port ?? AppInfo.defaultPort)
        menu.append(command("url", "Copy API URL", .copyAPIURL(url), isEnabled: isListening))
        menu.append(command("token", "Copy API Token", .copyAPIToken, isEnabled: isListening))
        menu.append(command("activity", "Show Activity Log", .showActivityLog))
        menu.append(command("settings", "Settings…", .showSettings))
        menu.append(separator("api"))
        menu.append(command("quit", "Quit", .quit))
        return menu
    }

    private static func profileItem(
        _ id: String, _ name: String, exists: Bool, isRunning: Bool, canOpen: Bool
    ) -> MenuItem {
        MenuItem(
            id: "profile.\(id)",
            kind: .profile,
            title: name,
            isEnabled: exists,
            children: [
                command("open.\(id)", "Open Browser", .openBrowser(profileId: id), isEnabled: canOpen),
                command(
                    "rename.\(id)", "Rename…", .renameProfile(id: id), isEnabled: exists && isRunning),
                command(
                    "delete.\(id)", "Delete…", .deleteProfile(id: id), isEnabled: exists && isRunning),
            ]
        )
    }

    private static func command(
        _ id: String, _ title: String, _ action: MenuAction, isEnabled: Bool = true
    ) -> MenuItem {
        MenuItem(id: id, kind: .command, title: title, isEnabled: isEnabled, action: action)
    }

    private static func separator(_ id: String) -> MenuItem {
        MenuItem(id: "separator.\(id)", kind: .separator)
    }
}
