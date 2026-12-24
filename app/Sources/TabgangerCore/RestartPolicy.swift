import Foundation

/// Decides what happens after the engine crashed.
public struct RestartPolicy {
    public enum Decision: Equatable, Sendable {
        case restart(after: TimeInterval)
        case giveUp
    }

    static let longestWait: TimeInterval = 30
    static let crashLimit = 5
    static let window: TimeInterval = 60

    private let now: () -> TimeInterval
    private var crashes: [TimeInterval] = []

    /// `now` is a clock in seconds that never goes back.
    public init(now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.now = now
    }

    /// Waits 1, 2, 4, 8 seconds and so on, 30 at most. Gives up at the fifth crash inside 60
    /// seconds. The count starts again after 60 seconds without a crash.
    public mutating func recordCrash() -> Decision {
        let time = now()
        if let last = crashes.last, time - last >= Self.window { crashes = [] }
        crashes.append(time)

        let recent = crashes.filter { time - $0 < Self.window }
        if recent.count >= Self.crashLimit { return .giveUp }
        return .restart(after: min(pow(2, Double(crashes.count - 1)), Self.longestWait))
    }

    public mutating func reset() {
        crashes = []
    }
}
