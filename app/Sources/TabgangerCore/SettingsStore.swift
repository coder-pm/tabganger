import Foundation

/// What the app remembers of a profile while no engine runs.
public struct KnownProfile: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// The settings the core reads and writes. The app decides where they are kept.
public protocol SettingsStore: AnyObject {
    /// The Node that worked last time, or the one the user chose.
    var nodePath: String? { get set }
    /// The user chose Stop last time, so the next launch does not start the engine.
    var stoppedByUser: Bool { get set }
    var port: Int { get set }
    /// A profile id.
    var defaultProfile: String? { get set }
    /// Nil for `AppInfo.defaultCaptureFolder`.
    var captureDir: String? { get set }
    /// The profiles of the last state, for the menu before the engine has started.
    var lastProfiles: [KnownProfile] { get set }
}

public final class InMemorySettingsStore: SettingsStore {
    public var nodePath: String?
    public var stoppedByUser: Bool
    public var port: Int
    public var defaultProfile: String?
    public var captureDir: String?
    public var lastProfiles: [KnownProfile] = []

    public init(nodePath: String? = nil, stoppedByUser: Bool = false, port: Int = AppInfo.defaultPort) {
        self.nodePath = nodePath
        self.stoppedByUser = stoppedByUser
        self.port = port
    }
}

/// Why a setting was not changed. The other reasons come from the engine as an `EngineError`.
public enum SettingError: Error, Equatable, LocalizedError {
    case portInvalid
    case tokenNotApplied
    case notNode(path: String)
    case nodeTooOld(NodeVersion)

    public var errorDescription: String? {
        switch self {
        case .portInvalid:
            let range = AppInfo.portRange
            return "The port must be a whole number from \(range.lowerBound) to \(range.upperBound). Enter another one."
        case .tokenNotApplied:
            return "The new token is saved, but the engine still uses the old one. Stop and start \(AppInfo.name)."
        case .notNode(let path):
            return "\(path) did not answer like Node.js. Choose the program named node."
        case .nodeTooOld(let version):
            return "This is Node.js \(version). \(AppInfo.name) needs version \(AppInfo.minimumNodeMajor) or later. Choose another one."
        }
    }
}
