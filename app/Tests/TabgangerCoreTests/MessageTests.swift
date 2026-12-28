import Foundation
import XCTest

@testable import TabgangerCore

/// The example messages of the engine are the contract between the two programs.
final class MessageTests: XCTestCase {
    private let profileId = "p_k3v5x2m4q7ab"

    // Commands

    private var commands: [String: (id: String, command: EngineCommand)] {
        let folder = "/tmp/tabganger-example"
        return [
            "configure": (
                "1",
                .configure(
                    EngineSettings(
                        token: exampleToken, port: 7717, dataDir: folder, captureDir: "\(folder)-captures",
                        downloadsDir: "\(folder)-downloads", defaultProfile: profileId))
            ),
            "profiles.list": ("2", .listProfiles),
            "profiles.create": ("3", .createProfile(name: "work")),
            "profiles.rename": ("4", .renameProfile(id: profileId, name: "lab-a")),
            "profiles.update": ("5", .updateProfile(id: profileId, askBeforeSubmit: false)),
            "profiles.delete": ("6", .deleteProfile(id: profileId)),
            "profile.open": ("7", .openProfile(id: profileId)),
            "profile.close": ("8", .closeProfile(id: profileId)),
            "browser.install": ("9", .installBrowser),
            "settings.update": (
                "10",
                .updateSettings(
                    SettingsUpdate(
                        token: exampleToken, port: 7718, captureDir: "\(folder)-captures",
                        defaultProfile: .cleared))
            ),
            "approval.resolve": ("11", .resolveApproval(requestId: "r_example", allow: true)),
            "shutdown": ("12", .shutdown),
        ]
    }

    func testEveryCommandMatchesItsExample() throws {
        XCTAssertEqual(try exampleNames("app-to-engine"), Set(commands.keys), "Every example needs a command here.")
        for (name, entry) in commands {
            let line = try entry.command.line(id: entry.id)
            XCTAssertEqual(try json(line), try json(example("app-to-engine", name)), name)
        }
    }

    func testACommandIsOneLine() throws {
        let line = try EngineCommand.createProfile(name: "a\nb\r\u{2028}c").line(id: "1")
        XCTAssertEqual(line.filter { $0 == 0x0A }.count, 1)
        XCTAssertEqual(line.last, 0x0A)
    }

    func testFieldsWithoutAValueAreLeftOut() throws {
        XCTAssertEqual(
            try json(EngineCommand.configure(EngineSettings(token: exampleToken)).line(id: "1")),
            ["type": "configure", "id": "1", "protocol": 1, "token": exampleToken.value, "port": 7717])
        XCTAssertEqual(
            try json(EngineCommand.updateSettings(SettingsUpdate(defaultProfile: .profile(id: "p_a"))).line(id: "1")),
            ["type": "settings.update", "id": "1", "defaultProfile": "p_a"])
    }

    func testTheTokenStaysOutOfDescriptions() {
        let command = EngineCommand.configure(EngineSettings(token: exampleToken))
        for text in ["\(command)", String(reflecting: command), "\(exampleToken)"] {
            XCTAssertFalse(text.contains(exampleToken.value))
        }
    }

    // Events

    private var checks: [String: (EngineEvent) throws -> Void] {
        var checks: [String: (EngineEvent) throws -> Void] = [
            "reply.configure": { [self] in
                let result = try success($0, id: "1")
                XCTAssertEqual(result.version, "0.1.0")
                XCTAssertEqual(result.protocol, 1)
                XCTAssertEqual(result.dataDir, "/tmp/tabganger-example")
            },
            "reply.empty": { [self] in
                let result = try success($0, id: "6")
                XCTAssertNil(result.profile)
                XCTAssertNil(result.profiles)
            },
            "reply.replaced": { [self] in
                XCTAssertEqual(try success($0, id: "7").replaced, ["captureDir"])
            },
            "reply.profile": { [self] in
                let profile = try XCTUnwrap(success($0, id: "3").profile)
                XCTAssertEqual(profile.id, profileId)
                XCTAssertEqual(profile.name, "work")
                XCTAssertTrue(profile.askBeforeSubmit)
                XCTAssertEqual(profile.createdAt, "2026-12-23T21:00:00.000Z")
                XCTAssertEqual(profile.status, .stopped)
                XCTAssertNil(profile.pid)
            },
            "reply.profiles": { [self] in
                XCTAssertEqual(try success($0, id: "2").profiles?.map(\.name), ["work"])
            },
            "reply.error": {
                guard case .reply(let reply) = $0, case .failure(let error) = reply.outcome else {
                    return XCTFail("not an error reply")
                }
                XCTAssertEqual(reply.id, "7")
                XCTAssertEqual(error.code, .nameTaken)
                XCTAssertEqual(error.message, "Another profile already has this name. Choose another name.")
            },
            "state": { [self] in
                let state = try state($0)
                XCTAssertEqual(state.engine.version, "0.1.0")
                XCTAssertEqual(state.engine.protocol, 1)
                XCTAssertEqual(state.browser.status, .ready)
                XCTAssertFalse(state.api.listening)
                XCTAssertEqual(state.api.port, 7717)
                XCTAssertNil(state.api.error)
                XCTAssertEqual(state.profiles.map(\.name), ["work", "lab-a"])
                XCTAssertEqual(state.profiles.map(\.status), [.running, .stopped])
                XCTAssertEqual(state.profiles.map(\.pid), [4242, nil])
                XCTAssertEqual(state.profiles.map(\.askBeforeSubmit), [true, false])
            },
            "state.installing": { [self] in
                let browser = try state($0).browser
                XCTAssertEqual(browser.status, .installing)
                XCTAssertEqual(browser.progress, 0.4)
            },
            "state.failed": { [self] in
                let browser = try state($0).browser
                XCTAssertEqual(browser.status, .failed)
                XCTAssertEqual(browser.error, "install_failed")
            },
            "state.missing": { [self] in
                XCTAssertEqual(try state($0).browser.status, .missing)
            },
            "state.changing": { [self] in
                let profiles = try state($0).profiles
                XCTAssertEqual(profiles.map(\.status), [.starting, .closing, .deleting])
                XCTAssertEqual(profiles.map(\.pid), [nil, 4242, nil])
            },
            "state.attention": { [self] in
                let state = try state($0)
                XCTAssertTrue(state.api.listening)
                let entry = try XCTUnwrap(state.attention.first)
                XCTAssertEqual(entry.kind, .challenge)
                XCTAssertEqual(entry.challenge, "cloudflare")
                XCTAssertEqual(entry.profileId, profileId)
                XCTAssertEqual(entry.tabId, "t_example")
                XCTAssertEqual(entry.url, "https://example.com/")
                XCTAssertEqual(state.approvals.map(\.requestId), ["r_example"])
            },
            "fatal": {
                guard case .fatal(let fatal) = $0 else { return XCTFail("not a fatal message") }
                XCTAssertEqual(fatal.code, .dataDirInUse)
                XCTAssertTrue(fatal.message.hasPrefix("Another engine (process 4242)"))
            },
            "approval.request": { [self] in
                guard case .approvalRequest(let request) = $0 else { return XCTFail("not a request") }
                XCTAssertEqual(request.requestId, "r_example")
                XCTAssertEqual(request.kind, .renameProfile)
                XCTAssertEqual(request.profileId, profileId)
                XCTAssertEqual(request.profileName, "work")
                XCTAssertNil(request.url)
                XCTAssertEqual(request.expiresAt, "2026-12-23T21:01:00.000Z")
                XCTAssertEqual(request.summary, ["from": .string("work"), "to": .string("lab-a")])
            },
            "approval.request.delete": {
                guard case .approvalRequest(let request) = $0 else { return XCTFail("not a request") }
                XCTAssertEqual(request.kind, .deleteProfile)
                XCTAssertEqual(request.profileName, "work")
                XCTAssertEqual(
                    request.summary,
                    ["name": .string("work"), "createdAt": .string("2026-12-23T21:00:00.000Z")])
            },
            "approval.request.upload": {
                guard case .approvalRequest(let request) = $0 else { return XCTFail("not a request") }
                XCTAssertEqual(request.kind, .upload)
                XCTAssertEqual(request.url, "https://example.com/account")
                XCTAssertEqual(
                    request.summary,
                    [
                        "path": .string("/tmp/tabganger-example/report.pdf"), "size": .number(1234),
                        "target": .string("https://example.com/form"), "page": .string("https://example.com/account"),
                    ])
            },
            "approval.request.submit": {
                guard case .approvalRequest(let request) = $0 else { return XCTFail("not a request") }
                XCTAssertEqual(request.kind, .submit)
                XCTAssertEqual(request.profileName, "work")
                XCTAssertEqual(request.url, "https://example.com/account")
                XCTAssertEqual(request.summary["target"], .string("https://example.com/post?id=7"))
                XCTAssertEqual(request.summary["method"], .string("POST"))
                XCTAssertEqual(
                    request.summary["submitter"],
                    .object(["label": .string("Delete account"), "name": .string("action"), "value": .string("delete")]))
                XCTAssertEqual(request.summary["frame"], .string("https://example.com/form"))
                XCTAssertEqual(request.summary["moreFields"], .number(3))
                XCTAssertEqual(request.summary["cut"], .bool(true))
                guard case .array(let fields) = request.summary["fields"], fields.count == 5,
                    case .object(let password) = fields[2], case .object(let box) = fields[3]
                else { return XCTFail("not the five fields") }
                XCTAssertEqual(password["masked"], .bool(true))
                XCTAssertNil(password["value"])
                XCTAssertEqual(box["checked"], .bool(false))
            },
            "approval.request.submit-multiple": {
                guard case .approvalRequest(let request) = $0 else { return XCTFail("not a request") }
                XCTAssertEqual(request.kind, .submit)
                guard case .array(let fields) = request.summary["fields"], fields.count == 1,
                    case .object(let list) = fields[0]
                else { return XCTFail("not the one field") }
                XCTAssertEqual(list["values"], .array([.string("red"), .string("blue")]))
            },
            "approval.request.submit-post": {
                guard case .approvalRequest(let request) = $0 else { return XCTFail("not a request") }
                XCTAssertEqual(request.kind, .submit)
                XCTAssertEqual(request.summary["post"], .bool(true))
                XCTAssertEqual(
                    request.summary["pressed"], .object(["role": .string("button"), "label": .string("Post")]))
                XCTAssertEqual(request.summary["near"], .string("Reply to this thread"))
                guard case .array(let fields) = request.summary["fields"], fields.count == 4,
                    case .object(let reply) = fields[0], case .object(let draft) = fields[1]
                else { return XCTFail("not the four fields") }
                XCTAssertEqual(reply["byAgent"], .bool(true))
                XCTAssertEqual(draft["gone"], .bool(true))
            },
            "approval.closed": {
                guard case .approvalClosed(let closed) = $0 else { return XCTFail("not a closed request") }
                XCTAssertEqual(closed.requestId, "r_example")
                XCTAssertEqual(closed.reason, .timeout)
            },
        ]
        // `reply.error` and `fatal` above are the examples of these two codes.
        for (text, code) in ErrorCode.known where code != .nameTaken {
            checks["reply.error.\(text)"] = {
                guard case .reply(let reply) = $0, case .failure(let error) = reply.outcome else {
                    return XCTFail("not an error reply")
                }
                XCTAssertEqual(error.code, code)
            }
        }
        for (text, code) in FatalCode.known where code != .dataDirInUse {
            checks["fatal.\(text)"] = {
                guard case .fatal(let fatal) = $0 else { return XCTFail("not a fatal message") }
                XCTAssertEqual(fatal.code, code)
            }
        }
        return checks
    }

    func testEveryExampleFromTheEngineIsRead() throws {
        XCTAssertEqual(try exampleNames("engine-to-app"), Set(checks.keys), "Every example needs a check here.")
        for (name, check) in checks {
            // The engine sends one line. The example files are indented.
            let text = String(decoding: try example("engine-to-app", name), as: UTF8.self)
            try check(try event(text.replacingOccurrences(of: "\n", with: "")))
        }
    }

    func testAnUnknownTypeIsKept() throws {
        XCTAssertEqual(try event(#"{"type":"weather","sun":true}"#), .unknown("weather"))
    }

    func testUnknownTextsFromANewerEngineAreKept() throws {
        let state = try makeState(
            browser: "updating",
            profiles: [("work", "paused")],
            attention: #"{"kind":"login","profileId":"p_work","tabId":"t","url":"u","since":"s"}"#)
        XCTAssertEqual(state.browser.status, .unknown("updating"))
        XCTAssertEqual(state.profiles.first?.status, .unknown("paused"))
        XCTAssertEqual(state.attention.first?.kind, .unknown("login"))

        let reply = try event(#"{"type":"reply","id":"1","ok":false,"error":{"code":"new_code","message":"m"}}"#)
        guard case .reply(let answer) = reply, case .failure(let error) = answer.outcome else {
            return XCTFail("not an error reply")
        }
        XCTAssertEqual(error.code, .unknown("new_code"))
        XCTAssertEqual(
            try event(#"{"type":"fatal","code":"new_code","message":"m"}"#),
            .fatal(FatalMessage(code: .unknown("new_code"), message: "m")))
        XCTAssertEqual(
            try event(#"{"type":"approval.closed","requestId":"r","reason":"new_reason"}"#),
            .approvalClosed(ApprovalClosed(requestId: "r", reason: .unknown("new_reason"))))
    }

    func testExtraFieldsAreIgnored() throws {
        XCTAssertEqual(
            try event(#"{"type":"fatal","code":"line_too_long","message":"m","extra":{"a":[1,null]}}"#),
            .fatal(FatalMessage(code: .lineTooLong, message: "m")))
    }

    func testALineThatIsNotAMessageIsRefused() {
        for line in ["", "hello", "{", "[]", "1", "null", "{}", #"{"type":5}"#, #"{"type":"state"}"#] {
            XCTAssertNil(EngineEvent(line: line), line)
        }
    }

    func testAnyJSONValueIsRead() throws {
        let value = try JSONDecoder().decode(
            [String: JSONValue].self,
            from: Data(#"{"a":null,"b":true,"c":1,"d":"x","e":[0,false],"f":{"g":2.5}}"#.utf8))
        XCTAssertEqual(
            value,
            [
                "a": .null, "b": .bool(true), "c": .number(1), "d": .string("x"),
                "e": .array([.number(0), .bool(false)]), "f": .object(["g": .number(2.5)]),
            ])
    }

    // Values both programs must agree on

    func testTheConstantsMatchTheEngine() throws {
        let read = { (name: String) in
            try String(contentsOf: Paths.engine.appendingPathComponent("src/\(name)"), encoding: .utf8)
        }
        let protocolSource = try read("protocol.ts")
        XCTAssertTrue(try read("args.ts").contains("DEFAULT_PORT = \(AppInfo.defaultPort)\n"))
        XCTAssertTrue(protocolSource.contains("PROTOCOL_VERSION = \(AppInfo.protocolVersion)\n"))
        XCTAssertTrue(protocolSource.contains("MAX_LINE_BYTES = 1024 * 1024\n"))
        XCTAssertEqual(AppInfo.maxLineBytes, 1024 * 1024)
    }

    // Helpers

    private func success(_ event: EngineEvent, id: String) throws -> ReplyResult {
        guard case .reply(let reply) = event, case .success(let result) = reply.outcome else {
            throw CocoaError(.coderInvalidValue)
        }
        XCTAssertEqual(reply.id, id)
        return result
    }

    private func state(_ event: EngineEvent) throws -> EngineState {
        guard case .state(let state) = event else { throw CocoaError(.coderInvalidValue) }
        return state
    }

    private func exampleNames(_ direction: String) throws -> Set<String> {
        let files = try FileManager.default.contentsOfDirectory(
            atPath: Paths.messages.appendingPathComponent(direction).path)
        return Set(files.map { $0.replacingOccurrences(of: ".json", with: "") })
    }

    private func example(_ direction: String, _ name: String) throws -> Data {
        try Data(contentsOf: Paths.messages.appendingPathComponent("\(direction)/\(name).json"))
    }

    private func json(_ data: Data) throws -> NSDictionary {
        try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? NSDictionary)
    }
}
