import Foundation
import XCTest

@testable import TabgangerCore

final class TokenTests: XCTestCase {
    func testANewTokenIsThirtyTwoBytesAsBase64URL() throws {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        // Enough rounds for every character of the alphabet to turn up.
        for _ in 0..<200 {
            let value = APIToken.generate().value
            XCTAssertEqual(value.count, 43)
            XCTAssertNil(value.rangeOfCharacter(from: allowed.inverted))
        }
    }

    func testTokensDiffer() {
        XCTAssertEqual(Set((0..<100).map { _ in APIToken.generate().value }).count, 100)
    }
}
