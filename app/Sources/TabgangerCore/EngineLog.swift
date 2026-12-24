import Foundation

/// The log file of the engine. Only the user can read it. It starts anew when it gets too large and one
/// old file is kept.
public final class EngineLog {
    public static let defaultLimit = 5 * 1024 * 1024

    private let file: URL
    private let limit: Int

    public init(file: URL, limit: Int = EngineLog.defaultLimit) {
        self.file = file
        self.limit = limit
    }

    public var oldFile: URL { file.appendingPathExtension("1") }

    /// Opens the file for each line, so that it can be moved or deleted while the app runs.
    public func append(_ line: String) throws {
        let data = Data((line + "\n").utf8)
        let handle = try open()
        defer { try? handle.close() }
        let size = try handle.seekToEnd()
        guard size > 0, size + UInt64(data.count) > UInt64(limit) else {
            return try handle.write(contentsOf: data)
        }
        // Replaces the old file in one step.
        guard rename(file.path, oldFile.path) == 0 else { throw Self.lastError() }
        let next = try open()
        defer { try? next.close() }
        try next.write(contentsOf: data)
    }

    private func open() throws -> FileHandle {
        try FileManager.default.createDirectory(
            at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        // No link is followed. It could lead to a file that is not a log.
        let flags = O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_CLOEXEC
        let descriptor = systemOpen(file.path, flags, 0o600)
        guard descriptor >= 0 else { throw Self.lastError() }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        // The file may have been there with other permissions.
        guard fchmod(descriptor, 0o600) == 0 else { throw Self.lastError() }
        return handle
    }

    private static func lastError() -> Error {
        NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
}

/// Inside the class, `open` is the method.
private func systemOpen(_ path: String, _ flags: Int32, _ mode: mode_t) -> Int32 {
    open(path, flags, mode)
}
