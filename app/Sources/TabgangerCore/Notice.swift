import Foundation

/// A notification of the system. It can show on a locked screen, so it names the profile and the host and
/// nothing else from a page: no value, no field, no path.
public struct Notice: Equatable, Sendable {
    /// Removes the notification again and says what a click on it opens.
    public let id: String
    public let title: String
    public let body: String

    public init(approval request: ApprovalRequest) {
        id = Self.id(approval: request.requestId)
        let site = shownHost(request.url) ?? "a site"
        switch request.kind {
        case .submit where ApprovalView.isPress(request.summary): title = "An agent wants to send a text on \(site)"
        case .submit: title = "An agent wants to send a form on \(site)"
        case .upload: title = "An agent wants to upload a file on \(site)"
        case .deleteProfile: title = "An agent wants to delete a profile"
        case .renameProfile: title = "An agent wants to rename a profile"
        case .unknown: title = "An agent is asking for your permission"
        }
        body = "Profile: “\(visibleText(request.profileName))”. Click to see the question."
    }

    public init(challenge entry: AttentionEntry, profileName: String) {
        id = Self.id(entry)
        let name = visibleText(profileName)
        title = entry.kind == .challenge
            ? "“\(name)” needs you: a site is showing a check"
            : "“\(name)” needs your attention"
        body = "\(shownHost(entry.url).map { "Site: \($0). " } ?? "")Click to see the browser."
    }

    public static func id(approval requestId: String) -> String { "approval.\(requestId)" }

    /// What a click on a notification does. Nil for an id that is not from here.
    public static func action(forId id: String) -> MenuAction? {
        // The ids of the engine have no dot in them.
        let parts = id.split(separator: ".").map(String.init)
        switch parts.first {
        case "approval" where parts.count == 2: return .showApproval(requestId: parts[1])
        case "attention" where parts.count == 3: return .showBrowser(profileId: parts[1])
        default: return nil
        }
    }

    /// The notifications for a list of attention entries.
    public static func attention(in state: EngineState?) -> [Notice] {
        guard let state else { return [] }
        return state.attention.map { entry in
            Notice(
                challenge: entry,
                profileName: state.profiles.first { $0.id == entry.profileId }?.name ?? "A profile")
        }
    }

    private static func id(_ entry: AttentionEntry) -> String {
        "attention.\(entry.profileId).\(entry.tabId)"
    }
}
