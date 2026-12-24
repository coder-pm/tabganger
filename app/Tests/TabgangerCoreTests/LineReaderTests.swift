import Foundation
import XCTest

@testable import TabgangerCore

final class LineReaderTests: XCTestCase {
    private func read(_ chunks: [Data], limit: Int = AppInfo.maxLineBytes) -> [LineReader.Output] {
        var reader = LineReader(limit: limit)
        return chunks.flatMap { reader.push($0) }
    }

    private func read(_ chunks: [String], limit: Int = AppInfo.maxLineBytes) -> [LineReader.Output] {
        read(chunks.map { Data($0.utf8) }, limit: limit)
    }

    func testLinesArePutTogetherFromChunks() {
        XCTAssertEqual(read(["on", "e\ntwo\nth", "", "ree\n", "rest"]), [.line("one"), .line("two"), .line("three")])
    }

    func testACharacterSplitAcrossChunksStaysWhole() {
        let bytes = Data("Café 👋\n".utf8)
        XCTAssertEqual(read(bytes.map { Data([$0]) }), [.line("Café 👋")])
    }

    func testCRLFEndsALine() {
        XCTAssertEqual(read(["one\r", "\ntwo\r\n\r\n"]), [.line("one"), .line("two"), .line("")])
    }

    func testALineOverTheLimitIsReportedOnceAndSkipped() {
        XCTAssertEqual(
            read(["1234\n12345", "6789", "0\nnext\n"], limit: 4), [.line("1234"), .tooLong, .line("next")])
    }

    func testTheRestIsAvailableAtTheEnd() {
        var reader = LineReader()
        _ = reader.push(Data("one\ntwo".utf8))
        XCTAssertEqual(reader.finish(), "two")
        XCTAssertNil(reader.finish())
    }
}
