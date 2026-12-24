import XCTest

@testable import TabgangerCore

final class RestartPolicyTests: XCTestCase {
    private var time = 0.0
    private lazy var policy = RestartPolicy(now: { [unowned self] in time })

    /// Crashes after each of these pauses.
    private func crash(after pauses: Double...) -> [RestartPolicy.Decision] {
        pauses.map {
            time += $0
            return policy.recordCrash()
        }
    }

    func testTheWaitDoublesAndTheFifthCrashInAMinuteIsTheLast() {
        XCTAssertEqual(
            crash(after: 0, 1, 2, 4, 8),
            [.restart(after: 1), .restart(after: 2), .restart(after: 4), .restart(after: 8), .giveUp])
    }

    func testTheWaitIsThirtySecondsAtMost() {
        XCTAssertEqual(
            crash(after: 0, 20, 20, 20, 20, 20, 20),
            [1, 2, 4, 8, 16, 30, 30].map { .restart(after: $0) })
    }

    func testFiveCrashesOverMoreThanAMinuteAreNotTheLast() {
        XCTAssertEqual(crash(after: 0, 15, 15, 15, 15).last, .restart(after: 16))
    }

    func testFiveCrashesJustInsideAMinuteAreTheLast() {
        XCTAssertEqual(crash(after: 0, 15, 15, 15, 14.9).last, .giveUp)
    }

    func testAMinuteWithoutACrashStartsTheCountAgain() {
        XCTAssertEqual(crash(after: 0, 1, 1, 59.9).last, .restart(after: 8))
        XCTAssertEqual(crash(after: 60, 1), [.restart(after: 1), .restart(after: 2)])
    }

    func testAResetStartsTheCountAgain() {
        XCTAssertEqual(crash(after: 0, 1, 1, 1, 1).last, .giveUp)
        policy.reset()
        XCTAssertEqual(crash(after: 0), [.restart(after: 1)])
    }
}
