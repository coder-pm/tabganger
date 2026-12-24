import Foundation

/// The settings the engine gets in its first message.
public struct EngineSettings: Equatable, Sendable {
    public var token: APIToken
    public var port: Int
    public var dataDir: String?
    public var captureDir: String?
    public var downloadsDir: String?
    /// A profile id.
    public var defaultProfile: String?

    public init(
        token: APIToken,
        port: Int = AppInfo.defaultPort,
        dataDir: String? = nil,
        captureDir: String? = nil,
        downloadsDir: String? = nil,
        defaultProfile: String? = nil
    ) {
        self.token = token
        self.port = port
        self.dataDir = dataDir
        self.captureDir = captureDir
        self.downloadsDir = downloadsDir
        self.defaultProfile = defaultProfile
    }
}

/// New values for a running engine. A field that is nil stays as it is.
public struct SettingsUpdate: Equatable, Sendable {
    public enum DefaultProfile: Equatable, Sendable {
        case cleared
        case profile(id: String)
    }

    public var token: APIToken?
    public var port: Int?
    public var captureDir: String?
    public var defaultProfile: DefaultProfile?

    public init(
        token: APIToken? = nil,
        port: Int? = nil,
        captureDir: String? = nil,
        defaultProfile: DefaultProfile? = nil
    ) {
        self.token = token
        self.port = port
        self.captureDir = captureDir
        self.defaultProfile = defaultProfile
    }
}

/// Everything the app can ask the engine to do.
public enum EngineCommand: Equatable, Sendable {
    case configure(EngineSettings)
    case listProfiles
    case createProfile(name: String)
    case renameProfile(id: String, name: String)
    case updateProfile(id: String, askBeforeSubmit: Bool)
    case deleteProfile(id: String)
    case openProfile(id: String)
    case closeProfile(id: String)
    case installBrowser
    case updateSettings(SettingsUpdate)
    case resolveApproval(requestId: String, allow: Bool)
    case shutdown

    /// The command as one line of JSON, with the line ending.
    public func line(id: String) throws -> Data {
        try JSONEncoder().encode(Message(id: id, command: self)) + Data([0x0A])
    }

    /// How long the app waits for the reply.
    var timeout: TimeInterval {
        switch self {
        // Waits up to 15 seconds for a data folder that another engine still uses.
        case .configure: return 30
        // These start or end a browser and wait for each other.
        case .openProfile, .closeProfile, .deleteProfile: return 60
        default: return 10
        }
    }
}

private struct Message: Encodable {
    let id: String
    let command: EngineCommand

    enum Key: String, CodingKey {
        case type, id
        case `protocol`, token, port, dataDir, captureDir, downloadsDir, defaultProfile
        case profileId, name, askBeforeSubmit, requestId, allow
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: Key.self)
        try fields.encode(id, forKey: .id)

        switch command {
        case .configure(let settings):
            try fields.encode("configure", forKey: .type)
            try fields.encode(AppInfo.protocolVersion, forKey: .protocol)
            try fields.encode(settings.token, forKey: .token)
            try fields.encode(settings.port, forKey: .port)
            try fields.encodeIfPresent(settings.dataDir, forKey: .dataDir)
            try fields.encodeIfPresent(settings.captureDir, forKey: .captureDir)
            try fields.encodeIfPresent(settings.downloadsDir, forKey: .downloadsDir)
            try fields.encodeIfPresent(settings.defaultProfile, forKey: .defaultProfile)
        case .listProfiles:
            try fields.encode("profiles.list", forKey: .type)
        case .createProfile(let name):
            try fields.encode("profiles.create", forKey: .type)
            try fields.encode(name, forKey: .name)
        case .renameProfile(let profileId, let name):
            try fields.encode("profiles.rename", forKey: .type)
            try fields.encode(profileId, forKey: .profileId)
            try fields.encode(name, forKey: .name)
        case .updateProfile(let profileId, let askBeforeSubmit):
            try fields.encode("profiles.update", forKey: .type)
            try fields.encode(profileId, forKey: .profileId)
            try fields.encode(askBeforeSubmit, forKey: .askBeforeSubmit)
        case .deleteProfile(let profileId):
            try fields.encode("profiles.delete", forKey: .type)
            try fields.encode(profileId, forKey: .profileId)
        case .openProfile(let profileId):
            try fields.encode("profile.open", forKey: .type)
            try fields.encode(profileId, forKey: .profileId)
        case .closeProfile(let profileId):
            try fields.encode("profile.close", forKey: .type)
            try fields.encode(profileId, forKey: .profileId)
        case .installBrowser:
            try fields.encode("browser.install", forKey: .type)
        case .updateSettings(let update):
            try fields.encode("settings.update", forKey: .type)
            try fields.encodeIfPresent(update.token, forKey: .token)
            try fields.encodeIfPresent(update.port, forKey: .port)
            try fields.encodeIfPresent(update.captureDir, forKey: .captureDir)
            switch update.defaultProfile {
            case nil: break
            case .cleared: try fields.encodeNil(forKey: .defaultProfile)
            case .profile(let profileId): try fields.encode(profileId, forKey: .defaultProfile)
            }
        case .resolveApproval(let requestId, let allow):
            try fields.encode("approval.resolve", forKey: .type)
            try fields.encode(requestId, forKey: .requestId)
            try fields.encode(allow, forKey: .allow)
        case .shutdown:
            try fields.encode("shutdown", forKey: .type)
        }
    }
}
