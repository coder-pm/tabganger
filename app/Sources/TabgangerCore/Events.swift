import Foundation

/// A fixed set of texts that a newer engine may extend. A text this app does not know becomes
/// `unknown` and the message around it stays readable.
public protocol OpenStringEnum: Decodable, Hashable, Sendable {
    static var known: [String: Self] { get }
    static func unknown(_ text: String) -> Self
}

extension OpenStringEnum {
    public init(from decoder: Decoder) throws {
        let text = try decoder.singleValueContainer().decode(String.self)
        self = Self.known[text] ?? .unknown(text)
    }
}

public enum ErrorCode: OpenStringEnum {
    case badRequest, notConfigured, alreadyConfigured, unknownCommand
    case profileNotFound, nameInvalid, nameTaken
    case browserMissing, browserLaunchFailed, deleteIncomplete
    case approvalNotFound, portInUse, shuttingDown, `internal`
    case unknown(String)

    public static let known: [String: ErrorCode] = [
        "bad_request": .badRequest,
        "not_configured": .notConfigured,
        "already_configured": .alreadyConfigured,
        "unknown_command": .unknownCommand,
        "profile_not_found": .profileNotFound,
        "name_invalid": .nameInvalid,
        "name_taken": .nameTaken,
        "browser_missing": .browserMissing,
        "browser_launch_failed": .browserLaunchFailed,
        "delete_incomplete": .deleteIncomplete,
        "approval_not_found": .approvalNotFound,
        "port_in_use": .portInUse,
        "shutting_down": .shuttingDown,
        "internal": .internal,
    ]
}

public enum FatalCode: OpenStringEnum {
    case configureMissing, protocolUnsupported, lineTooLong
    case dataDirInUse, dataDirManaged, dataDirUnusable
    case tokenFileInvalid, profilesCorrupt
    case unknown(String)

    public static let known: [String: FatalCode] = [
        "configure_missing": .configureMissing,
        "protocol_unsupported": .protocolUnsupported,
        "line_too_long": .lineTooLong,
        "data_dir_in_use": .dataDirInUse,
        "data_dir_managed": .dataDirManaged,
        "data_dir_unusable": .dataDirUnusable,
        "token_file_invalid": .tokenFileInvalid,
        "profiles_corrupt": .profilesCorrupt,
    ]
}

public enum ProfileStatus: OpenStringEnum {
    case stopped, starting, running, closing, deleting
    case unknown(String)

    public static let known: [String: ProfileStatus] = [
        "stopped": .stopped,
        "starting": .starting,
        "running": .running,
        "closing": .closing,
        "deleting": .deleting,
    ]
}

public enum BrowserStatus: OpenStringEnum {
    case missing, installing, ready, failed
    case unknown(String)

    public static let known: [String: BrowserStatus] = [
        "missing": .missing,
        "installing": .installing,
        "ready": .ready,
        "failed": .failed,
    ]
}

public enum AttentionKind: OpenStringEnum {
    case challenge
    case unknown(String)

    public static let known: [String: AttentionKind] = ["challenge": .challenge]
}

public enum ApprovalKind: OpenStringEnum {
    case deleteProfile, renameProfile, submit, upload
    case unknown(String)

    public static let known: [String: ApprovalKind] = [
        "profile.delete": .deleteProfile,
        "profile.rename": .renameProfile,
        "submit": .submit,
        "upload": .upload,
    ]
}

public enum ApprovalClosedReason: OpenStringEnum {
    case timeout, clientGone, tabClosed, profileClosed, stale, tokenChanged, shutdown
    case unknown(String)

    public static let known: [String: ApprovalClosedReason] = [
        "timeout": .timeout,
        "client_gone": .clientGone,
        "tab_closed": .tabClosed,
        "profile_closed": .profileClosed,
        "stale": .stale,
        "token_changed": .tokenChanged,
        "shutdown": .shutdown,
    ]
}

/// Any JSON value, for fields whose shape depends on something else.
public enum JSONValue: Decodable, Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() {
            self = .null
        } else if let bool = try? value.decode(Bool.self) {
            self = .bool(bool)
        } else if let number = try? value.decode(Double.self) {
            self = .number(number)
        } else if let string = try? value.decode(String.self) {
            self = .string(string)
        } else if let array = try? value.decode([JSONValue].self) {
            self = .array(array)
        } else {
            self = .object(try value.decode([String: JSONValue].self))
        }
    }
}

/// Times are kept as the engine sends them: ISO 8601 text in UTC.
public struct Profile: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let askBeforeSubmit: Bool
    public let createdAt: String
    public let status: ProfileStatus
    /// The process of the profile's browser while it runs.
    public let pid: Int32?
}

public struct AttentionEntry: Decodable, Equatable, Sendable {
    public let kind: AttentionKind
    /// Who shows the challenge, for example `cloudflare`.
    public let challenge: String?
    public let profileId: String
    public let tabId: String
    public let url: String
    public let since: String
}

public struct ApprovalRequest: Decodable, Equatable, Sendable {
    public let requestId: String
    public let kind: ApprovalKind
    public let profileId: String
    public let profileName: String
    public let url: String?
    public let expiresAt: String
    public let summary: [String: JSONValue]
}

public struct ApprovalClosed: Decodable, Equatable, Sendable {
    public let requestId: String
    public let reason: ApprovalClosedReason
}

/// Everything the engine knows. It is always sent whole.
public struct EngineState: Decodable, Equatable, Sendable {
    public struct Engine: Decodable, Equatable, Sendable {
        public let version: String
        public let `protocol`: Int
    }

    public struct Browser: Decodable, Equatable, Sendable {
        public let status: BrowserStatus
        /// From 0 to 1 during the download.
        public let progress: Double?
        public let error: String?
    }

    public struct API: Decodable, Equatable, Sendable {
        public let listening: Bool
        public let port: Int
        public let error: String?
    }

    public let engine: Engine
    public let browser: Browser
    public let api: API
    public let profiles: [Profile]
    public let attention: [AttentionEntry]
    public let approvals: [ApprovalRequest]
}

/// The last message before the engine exits because it can't go on.
public struct FatalMessage: Decodable, Equatable, Sendable {
    public let code: FatalCode
    public let message: String
}

/// The result of a command. Which fields are set depends on the command.
public struct ReplyResult: Decodable, Equatable, Sendable {
    public let version: String?
    public let `protocol`: Int?
    public let dataDir: String?
    public let profile: Profile?
    public let profiles: [Profile]?
    /// The fields of a settings change that a later change has replaced.
    public let replaced: [String]?
}

public struct Reply: Decodable, Equatable, Sendable {
    public struct Failure: Decodable, Equatable, Sendable {
        public let code: ErrorCode
        public let message: String
    }

    public enum Outcome: Equatable, Sendable {
        case success(ReplyResult)
        case failure(Failure)
    }

    public let id: String
    public let outcome: Outcome

    private enum Key: String, CodingKey { case id, ok, result, error }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        id = try fields.decode(String.self, forKey: .id)
        outcome = try fields.decode(Bool.self, forKey: .ok)
            ? .success(fields.decode(ReplyResult.self, forKey: .result))
            : .failure(fields.decode(Failure.self, forKey: .error))
    }
}

/// One message from the engine.
public enum EngineEvent: Decodable, Equatable, Sendable {
    case reply(Reply)
    case state(EngineState)
    case fatal(FatalMessage)
    case approvalRequest(ApprovalRequest)
    case approvalClosed(ApprovalClosed)
    /// A message type from a newer engine.
    case unknown(String)

    private enum Key: String, CodingKey { case type }

    public init(from decoder: Decoder) throws {
        let type = try decoder.container(keyedBy: Key.self).decode(String.self, forKey: .type)
        switch type {
        case "reply": self = .reply(try Reply(from: decoder))
        case "state": self = .state(try EngineState(from: decoder))
        case "fatal": self = .fatal(try FatalMessage(from: decoder))
        case "approval.request": self = .approvalRequest(try ApprovalRequest(from: decoder))
        case "approval.closed": self = .approvalClosed(try ApprovalClosed(from: decoder))
        default: self = .unknown(type)
        }
    }

    /// Returns nil for a line that is not a message.
    public init?(line: String) {
        guard let event = try? JSONDecoder().decode(EngineEvent.self, from: Data(line.utf8)) else { return nil }
        self = event
    }
}
