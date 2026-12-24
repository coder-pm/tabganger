import Foundation

/// How the engine process ended.
public struct EngineExit: Equatable, Sendable {
    public enum Status: Equatable, Sendable {
        case code(Int32)
        case signal(Int32)
    }

    /// What the app does next.
    public enum Outcome: Equatable, Sendable {
        /// A clean stop. Nothing to do.
        case stopped
        /// The engine can't work until the user changes something. Starting it again would not help.
        case refused(code: FatalCode?, message: String)
        case crashed
    }

    public let status: Status
    /// The app asked for this exit.
    public let requested: Bool
    /// The last words of the engine, if it sent any.
    public let fatal: FatalMessage?

    public var outcome: Outcome {
        if requested { return .stopped }
        switch status {
        case .code(0):
            return .stopped
        case .code(2), .code(3):
            return .refused(
                code: fatal?.code,
                message: fatal?.message ?? "The engine could not start. Its log has the reason."
            )
        default:
            return .crashed
        }
    }
}

/// Why a command has no result.
public enum EngineError: Error, Equatable, LocalizedError {
    /// The engine answered with an error. The message is written for the user.
    case refused(code: ErrorCode, message: String)
    case timedOut
    /// The engine ended or was never started.
    case notRunning
    case launchFailed

    public var errorDescription: String? {
        switch self {
        case .refused(_, let message):
            return message
        case .timedOut:
            return "The engine did not answer in time. Try again. If it keeps happening, stop and start \(AppInfo.name)."
        case .notRunning:
            return "The engine is not running. Start \(AppInfo.name) and try again."
        case .launchFailed:
            return "Node.js could not be started. Install it again, then start \(AppInfo.name)."
        }
    }
}
