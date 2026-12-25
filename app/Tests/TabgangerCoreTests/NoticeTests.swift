import Foundation
import XCTest

@testable import TabgangerCore

final class NoticeTests: XCTestCase {
    private func request(
        _ kind: String, url: String = #""https://example.com/pathmark?querymark=1#hashmark""#, more: String = ""
    ) throws -> ApprovalRequest {
        let message = try event(
            """
            {"type":"approval.request","requestId":"r_1","kind":"\(kind)","profileId":"p_work","profileName":"work",\
            "url":\(url),"expiresAt":"2026-12-23T21:01:00.000Z","summary":{"target":"https://target.example/targetmark",\
            "method":"POST","submitter":{"label":"buttonmark","name":"buttonmark","value":"buttonmark"},\
            "fields":[{"name":"namemark","label":"labelmark","type":"text","value":"valuemark","length":9,\
            "masked":false,"hidden":false}],"path":"/Users/a/filemark.pdf","size":1,"to":"newnamemark"\(more)}}
            """)
        guard case .approvalRequest(let request) = message else { throw CancellationError() }
        return request
    }

    private func entry(_ url: String, kind: String = "challenge") throws -> EngineState {
        try makeState(
            profiles: [("work", "running")],
            attention: """
                {"kind":"\(kind)","profileId":"p_work","tabId":"t_1","url":"\(url)","since":"2026-12-23T21:00:00.000Z"}
                """)
    }

    func testAnApprovalNamesTheHostAndTheProfile() throws {
        let titles = [
            "submit": "An agent wants to send a form on example.com",
            "upload": "An agent wants to upload a file on example.com",
            "profile.delete": "An agent wants to delete a profile",
            "profile.rename": "An agent wants to rename a profile",
            "kindmark": "An agent is asking for your permission",
        ]
        for (kind, title) in titles {
            let notice = Notice(approval: try request(kind))
            XCTAssertEqual(notice.title, title)
            XCTAssertEqual(notice.body, "Profile: “work”. Click to see the question.")
        }
        XCTAssertEqual(
            Notice(approval: try request("submit", url: "null")).title, "An agent wants to send a form on a site")
    }

    private let press = #","post":true,"near":"nearmark","pressed":{"role":"rolemark","label":"labelmark"}"#

    func testAPressIsNamedAsOne() throws {
        XCTAssertEqual(
            Notice(approval: try request("submit", more: press)).title, "An agent wants to send a text on example.com")
        XCTAssertEqual(
            Notice(approval: try request("submit", url: "null", more: press)).title,
            "An agent wants to send a text on a site")
    }

    func testNothingElseFromAPageGetsIn() throws {
        var notices = try ["submit", "upload", "profile.delete", "profile.rename", "kindmark"].flatMap {
            [
                Notice(approval: try request($0)),
                Notice(approval: try request($0, url: #""https://usermark:passmark@example.com/?querymark""#)),
                Notice(approval: try request($0, url: #""data:text/html,pathmark""#)),
            ]
        }
        notices.append(Notice(approval: try request("submit", more: press)))
        notices += Notice.attention(in: try entry("https://usermark@example.com/pathmark?querymark=1#hashmark"))
        for notice in notices {
            XCTAssertFalse("\(notice.id) \(notice.title) \(notice.body)".contains("mark"), "\(notice)")
        }
    }

    func testAChallengeNamesTheProfile() throws {
        let notice = try XCTUnwrap(Notice.attention(in: try entry("https://example.com/")).first)
        XCTAssertEqual(notice.title, "“work” needs you: a site is showing a check")
        XCTAssertEqual(notice.body, "Site: example.com. Click to see the browser.")
        XCTAssertEqual(
            Notice.attention(in: try entry("u", kind: "login")).map(\.title), ["“work” needs your attention"])
        XCTAssertEqual(Notice.attention(in: nil), [])
    }

    func testAClickLeadsToTheRightPlace() throws {
        XCTAssertEqual(
            Notice.action(forId: Notice(approval: try request("submit")).id), .showApproval(requestId: "r_1"))
        let challenge = try XCTUnwrap(Notice.attention(in: try entry("https://example.com/")).first)
        XCTAssertEqual(Notice.action(forId: challenge.id), .showBrowser(profileId: "p_work"))
        for id in ["", "approval", "approval.", "attention.p_work", "other.r_1"] {
            XCTAssertNil(Notice.action(forId: id), id)
        }
    }
}
