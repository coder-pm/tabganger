import Foundation

public struct NodeVersion: Equatable, Comparable, Sendable, CustomStringConvertible {
    public let major: Int
    public let minor: Int
    public let patch: Int

    public init(major: Int, minor: Int, patch: Int) {
        self.major = major
        self.minor = minor
        self.patch = patch
    }

    /// Reads the output of `node --version`, for example `v24.17.0`. A suffix such as `-nightly`
    /// is ignored.
    public init?(_ output: String) {
        let text = output.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix("v") else { return nil }
        let numbers = text.dropFirst().prefix { $0 != "-" }
            .split(separator: ".", omittingEmptySubsequences: false)
            .map { Int($0) }
        guard numbers.count == 3, let major = numbers[0], let minor = numbers[1], let patch = numbers[2] else {
            return nil
        }
        self.init(major: major, minor: minor, patch: patch)
    }

    public static func < (left: NodeVersion, right: NodeVersion) -> Bool {
        (left.major, left.minor, left.patch) < (right.major, right.minor, right.patch)
    }

    public var description: String { "\(major).\(minor).\(patch)" }
}

public enum NodeLookup: Equatable, Sendable {
    case found(path: String, version: NodeVersion)
    case tooOld(path: String, version: NodeVersion)
    case missing
}

/// The parts of the system the lookup touches.
public protocol NodeLookupSystem: Sendable {
    func isExecutable(_ path: String) -> Bool
    /// Returns what the program printed on stdout. Returns nil when it could not start, failed or
    /// ran out of time.
    func run(_ path: String, _ arguments: [String], timeout: TimeInterval) -> String?
}

/// Finds a Node that is new enough. A Mac app does not get the `PATH` of the user's terminal.
public struct NodeLocator: Sendable {
    static let timeout: TimeInterval = 5
    static let usualPaths = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]

    private let system: NodeLookupSystem
    private let shell: String

    public init(
        system: NodeLookupSystem = LocalSystem(),
        shell: String? = ProcessInfo.processInfo.environment["SHELL"]
    ) {
        self.system = system
        if let shell, shell.hasPrefix("/"), system.isExecutable(shell) {
            self.shell = shell
        } else {
            self.shell = "/bin/zsh"
        }
    }

    /// Blocks for up to several seconds. The first Node that is new enough wins. If there is none,
    /// the first one that is too old is reported.
    public func locate(savedPath: String?) -> NodeLookup {
        var tooOld: NodeLookup?
        var tried: Set<String> = []

        func check(_ path: String) -> NodeLookup? {
            guard tried.insert(path).inserted else { return nil }
            let result = self.check(path)
            if case .found = result { return result }
            if case .tooOld = result, tooOld == nil { tooOld = result }
            return nil
        }

        for path in [savedPath].compactMap({ $0 }) + Self.usualPaths {
            if let found = check(path) { return found }
        }
        // Asked last, because a login shell can be slow to start.
        if let path = pathFromShell(), let found = check(path) { return found }
        return tooOld ?? .missing
    }

    /// Asks one program for its version. Blocks for up to several seconds.
    public func check(_ path: String) -> NodeLookup {
        guard system.isExecutable(path),
            let output = system.run(path, ["--version"], timeout: Self.timeout),
            let version = NodeVersion(output)
        else { return .missing }
        return version.major >= AppInfo.minimumNodeMajor
            ? .found(path: path, version: version)
            : .tooOld(path: path, version: version)
    }

    /// The shell is interactive, because version managers are often set up in `~/.zshrc`, which only an
    /// interactive shell reads. The user's shell profile can print anything around the answer.
    private func pathFromShell() -> String? {
        system.run(shell, ["-ilc", "command -v node"], timeout: Self.timeout)?
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .last { $0.hasPrefix("/") && system.isExecutable($0) }
    }
}

public struct LocalSystem: NodeLookupSystem {
    public init() {}

    public func isExecutable(_ path: String) -> Bool {
        var isFolder: ObjCBool = false
        return FileManager.default.fileExists(atPath: path, isDirectory: &isFolder)
            && !isFolder.boolValue
            && FileManager.default.isExecutableFile(atPath: path)
    }

    public func run(_ path: String, _ arguments: [String], timeout: TimeInterval) -> String? {
        // A file and not a pipe: a program that a shell profile leaves running in the background
        // would keep a pipe open and the read would never end.
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("tabganger-\(UUID().uuidString)")
        guard FileManager.default.createFile(atPath: file.path, contents: nil),
            let output = try? FileHandle(forWritingTo: file)
        else { return nil }
        defer {
            try? output.close()
            try? FileManager.default.removeItem(at: file)
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let ended = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in ended.signal() }
        do {
            try process.run()
        } catch {
            return nil
        }
        guard ended.wait(timeout: .now() + timeout) == .success else {
            kill(process.processIdentifier, SIGKILL)
            return nil
        }
        guard process.terminationReason == .exit, process.terminationStatus == 0,
            let data = try? Data(contentsOf: file)
        else { return nil }
        return String(decoding: data, as: UTF8.self)
    }
}
