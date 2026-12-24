import Foundation

/// Splits a byte stream into lines. A line over the limit is reported once and skipped.
public struct LineReader {
    public enum Output: Equatable, Sendable {
        case line(String)
        case tooLong
    }

    private let limit: Int
    private var buffer = Data()
    private var skipping = false

    public init(limit: Int = AppInfo.maxLineBytes) {
        self.limit = limit
    }

    /// Returns the lines that ended in this chunk, without their line endings.
    public mutating func push(_ chunk: Data) -> [Output] {
        var output: [Output] = []
        var rest = chunk[...]
        while let end = rest.firstIndex(of: 0x0A) {
            add(rest[..<end], &output)
            if !skipping { output.append(.line(takeLine())) }
            skipping = false
            rest = rest[(end + 1)...]
        }
        add(rest, &output)
        return output
    }

    /// The text after the last line ending, for a stream that has ended.
    public mutating func finish() -> String? {
        buffer.isEmpty ? nil : takeLine()
    }

    private mutating func add(_ part: Data, _ output: inout [Output]) {
        if skipping { return }
        guard buffer.count + part.count <= limit else {
            skipping = true
            buffer = Data()
            output.append(.tooLong)
            return
        }
        buffer.append(part)
    }

    // Decoded only when the line is complete: a character can be split across two chunks.
    private mutating func takeLine() -> String {
        if buffer.last == 0x0D { buffer.removeLast() }
        defer { buffer = Data() }
        return String(decoding: buffer, as: UTF8.self)
    }
}
