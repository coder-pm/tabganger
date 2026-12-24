import Foundation
import XCTest

@testable import TabgangerCore

final class EngineLogTests: XCTestCase {
    private func makeLog(limit: Int = EngineLog.defaultLimit) throws -> (log: EngineLog, file: URL) {
        let file = try makeDataFolder().appendingPathComponent("Logs/engine.log")
        return (EngineLog(file: file, limit: limit), file)
    }

    private func text(_ file: URL) throws -> String { try String(contentsOf: file, encoding: .utf8) }

    private func mode(_ file: URL) throws -> Int? {
        try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int
    }

    func testLinesAreAddedToAPrivateFile() throws {
        let (log, file) = try makeLog()
        try log.append("one")
        try log.append("zwei ü")
        XCTAssertEqual(try text(file), "one\nzwei ü\n")
        XCTAssertEqual(try mode(file), 0o600)

        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path)
        try EngineLog(file: file).append("three")
        XCTAssertEqual(try text(file), "one\nzwei ü\nthree\n")
        XCTAssertEqual(try mode(file), 0o600)
    }

    func testOneOldFileIsKept() throws {
        let (log, file) = try makeLog(limit: 10)
        for line in ["aaaa", "bbbb", "cccc", "dddd", "eeee"] { try log.append(line) }
        XCTAssertEqual(try text(file), "eeee\n")
        XCTAssertEqual(try text(log.oldFile), "cccc\ndddd\n")
        XCTAssertEqual(log.oldFile.lastPathComponent, "engine.log.1")
        XCTAssertEqual(try mode(file), 0o600)
        XCTAssertEqual(try mode(log.oldFile), 0o600)
        let files = try FileManager.default.contentsOfDirectory(atPath: file.deletingLastPathComponent().path)
        XCTAssertEqual(files.count, 2)
    }

    func testALineOverTheLimitIsKeptWhole() throws {
        let (log, file) = try makeLog(limit: 4)
        try log.append("longer than four")
        XCTAssertEqual(try text(file), "longer than four\n")
        XCTAssertFalse(FileManager.default.fileExists(atPath: log.oldFile.path))
    }

    func testALinkIsNotFollowed() throws {
        let (log, file) = try makeLog()
        let target = file.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("other")
        try Data("x".utf8).write(to: target)
        try FileManager.default.createDirectory(
            at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: file, withDestinationURL: target)
        XCTAssertThrowsError(try log.append("line"))
        XCTAssertEqual(try text(target), "x")
    }

    func testTheLimitIsFiveMegabytes() {
        XCTAssertEqual(EngineLog.defaultLimit, 5 * 1024 * 1024)
    }
}
