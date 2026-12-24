import Foundation
import XCTest

@testable import TabgangerCore

final class EngineEnvironmentTests: XCTestCase {
    func testOnlyWhatTheEngineNeedsIsHandedOn() {
        let kept = [
            "HOME": "/Users/a", "USER": "a", "LOGNAME": "a", "TMPDIR": "/tmp/a/", "LANG": "en_US.UTF-8",
            "LC_ALL": "C", "LC_CTYPE": "UTF-8", "SHELL": "/bin/zsh",
        ]
        let dropped = [
            "NODE_OPTIONS": "--inspect", "NODE_DEBUG": "http", "DEBUG": "pw:*", "PWDEBUG": "1",
            "PLAYWRIGHT_BROWSERS_PATH": "/x", "HTTPS_PROXY": "http://127.0.0.1:1", "https_proxy": "x",
            "SSLKEYLOGFILE": "/tmp/keys", "DYLD_INSERT_LIBRARIES": "/x", "LANGUAGE": "x", "PATH": "/evil",
            "TABGANGER_ENGINE": "/x",
        ]
        var expected = kept
        expected["PATH"] = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        XCTAssertEqual(
            EngineEnvironment.make(
                nodePath: "/opt/homebrew/bin/node", parent: kept.merging(dropped) { first, _ in first }),
            expected)
    }

    func testMissingAndEmptyVariablesAreLeftOut() {
        XCTAssertEqual(
            EngineEnvironment.make(nodePath: "/a b/node", parent: ["LANG": "", "HOME": "/h"]),
            ["HOME": "/h", "PATH": "/a b:/usr/bin:/bin:/usr/sbin:/sbin"])
    }

    func testTheEngineOfADeveloperComesBeforeTheOneInTheApp() {
        let resources = URL(fileURLWithPath: "/App/Contents/Resources")
        let bundled = "/App/Contents/Resources/engine/dist/main.js"
        let find = { (value: String?, files: Set<String>) in
            EngineLocator.scriptPath(
                environment: value.map { ["TABGANGER_ENGINE": $0] } ?? [:], resourceFolder: resources,
                fileExists: { files.contains($0) })
        }
        XCTAssertEqual(find("/dev/main.ts", ["/dev/main.ts", bundled]), "/dev/main.ts")
        XCTAssertEqual(find("/gone/main.ts", [bundled]), bundled)
        XCTAssertEqual(find(nil, [bundled]), bundled)
        XCTAssertNil(find("/gone/main.ts", []))
        XCTAssertNil(EngineLocator.scriptPath(environment: [:], resourceFolder: nil))
    }
}
