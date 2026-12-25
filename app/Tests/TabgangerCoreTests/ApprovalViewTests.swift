import Foundation
import XCTest

@testable import TabgangerCore

final class ApprovalViewTests: XCTestCase {
    private typealias Value = ApprovalView.Value

    private func view(
        _ kind: String, _ summary: String, url: String? = "https://example.com/account", profile: String = "work"
    ) throws -> ApprovalView {
        let address = try url.map { String(decoding: try JSONEncoder().encode($0), as: UTF8.self) } ?? "null"
        let name = String(decoding: try JSONEncoder().encode(profile), as: UTF8.self)
        let message = try event(
            """
            {"type":"approval.request","requestId":"r_1","kind":"\(kind)","profileId":"p_a","profileName":\(name),\
            "url":\(address),"expiresAt":"2026-12-23T21:01:00.000Z","summary":\(summary)}
            """)
        guard case .approvalRequest(let request) = message else { throw CancellationError() }
        return ApprovalView(
            request: request, locale: Locale(identifier: "en_US"), timeZone: try XCTUnwrap(TimeZone(identifier: "UTC")))
    }

    private func example(_ name: String) throws -> ApprovalView {
        let file = Paths.messages.appendingPathComponent("engine-to-app/\(name).json")
        let text = try String(contentsOf: file, encoding: .utf8).replacingOccurrences(of: "\n", with: "")
        guard case .approvalRequest(let request) = try event(text) else { throw CancellationError() }
        return ApprovalView(
            request: request, locale: Locale(identifier: "en_US"), timeZone: try XCTUnwrap(TimeZone(identifier: "UTC")))
    }

    /// A submit with these fields and nothing else of interest.
    private func form(_ fields: String, more: String = "") throws -> ApprovalView {
        try view(
            "submit",
            #"{"target":"https://example.com/post","method":"POST","submitter":null,"fields":\#(fields)\#(more)}"#)
    }

    private func field(_ value: String, length: Int? = nil) throws -> Value {
        let text = String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
        let count = length ?? value.utf16.count
        let view = try form(
            #"[{"name":"n","label":"L","type":"text","value":\#(text),"length":\#(count),"masked":false,"hidden":false}]"#)
        return try XCTUnwrap(view.fields.first).value
    }

    /// `label: value`, with the app's own words in brackets.
    private func lines(_ rows: [ApprovalView.Row]) -> [String] {
        rows.map { row in
            let value = row.value.isNote ? "[\(row.value.text)]" : row.value.text
            return "\(row.label)\(row.detail.map { " (\($0))" } ?? ""): \(value)"
        }
    }

    // The four kinds

    func testDeleteSaysWhatIsLost() throws {
        let view = try example("approval.request.delete")
        XCTAssertEqual(view.title, "Delete “work”?")
        XCTAssertTrue(view.intro.contains("removes its logins"))
        XCTAssertTrue(view.intro.contains("from this Mac. It can't be undone."))
        XCTAssertEqual(lines(view.facts), ["Profile: work", "Made on: December 23, 2026"])
        XCTAssertEqual(view.allowLabel, "Delete")
        XCTAssertEqual(view.denyLabel, "Deny")
    }

    func testRenameShowsBothNames() throws {
        let view = try example("approval.request")
        XCTAssertEqual(view.title, "Rename “work”?")
        XCTAssertEqual(lines(view.facts), ["From: work", "To: lab-a"])
        XCTAssertEqual(view.allowLabel, "Allow")
    }

    func testUploadShowsTheFileAndWhoGetsIt() throws {
        let view = try example("approval.request.upload")
        XCTAssertEqual(view.title, "Give a file to example.com?")
        XCTAssertEqual(
            lines(view.facts),
            [
                "File: /tmp/tabganger-example/report.pdf", "Size: 1.2 KB", "Goes to: example.com",
                "Address: https://example.com/form", "Page: https://example.com/account",
            ])
        XCTAssertEqual(view.warnings, [])

        let foreign = try self.view(
            "upload", #"{"path":"/a","size":1,"target":"https://evil.example/","page":"https://example.com/"}"#)
        XCTAssertEqual(
            foreign.warnings,
            ["The file goes to evil.example, which is another site than the page (example.com)."])
        let same = try self.view("upload", #"{"path":"/a","size":1,"target":"https://example.com/"}"#)
        XCTAssertFalse(same.facts.contains { $0.label == "Page" })
    }

    func testSubmitShowsEverythingTheExampleHolds() throws {
        let view = try example("approval.request.submit")
        XCTAssertEqual(view.title, "Send a form on example.com?")
        XCTAssertEqual(
            lines(view.facts),
            [
                "Site: example.com", "Goes to: example.com", "Address: https://example.com/post?id=7",
                "Form in the frame: https://example.com/form", "Method: POST",
                "Button (Sends action = delete): Delete account",
            ])
        XCTAssertEqual(
            lines(view.fields),
            [
                "Title (text): Hello", "Password (password): [Hidden (secret field)]", "Agree (checkbox): [Not ticked]",
                "Photo (file, not sent because it is turned off): photo.png (1.2 KB)",
            ])
        XCTAssertEqual(view.intro, "An agent wants to send this form in the profile “work”.")
        XCTAssertEqual(view.fieldsTitle, "What the form sends")
        XCTAssertEqual(lines(view.hiddenFields), ["ticket (hidden): h1"])
        XCTAssertEqual(view.hiddenFieldsNote, "1 hidden field")
        XCTAssertEqual(
            view.notes,
            [
                "The form has 3 more fields that are not shown here.",
                "The form holds a lot of text, so long texts are shortened here.",
            ])
        XCTAssertEqual(view.warnings, [])
    }

    func testAPressShowsWhatThePageCanSend() throws {
        let view = try example("approval.request.submit-post")
        XCTAssertEqual(view.title, "Send a text on example.com?")
        XCTAssertEqual(
            view.intro,
            "An agent wants to press something in the profile “work”. The page can then send the texts below. "
                + "There is no form, so nobody can tell in advance where they go.")
        XCTAssertEqual(
            lines(view.facts),
            [
                "Site: example.com", "Address: https://example.com/threads/7", "Presses (button): Post",
                "Near: Reply to this thread",
            ])
        XCTAssertEqual(view.fieldsTitle, "What the page can send")
        XCTAssertEqual(
            lines(view.fields),
            [
                "Reply (editable, written by the agent): Hello",
                "Draft (textarea, written by the agent, no longer on the page, this is what it held): First part",
                "keys (textarea, written by the agent, the page took this text): [Could not be shown]",
                "Signature (editable, was already there, in a frame of example.com): Bye",
            ])
        XCTAssertEqual(view.hiddenFields, [])
        XCTAssertNil(view.hiddenFieldsNote)
        XCTAssertEqual(view.notes, [])
        XCTAssertEqual(view.warnings, [])
        XCTAssertEqual(view.allowLabel, "Allow")
    }

    /// A question about a press with these fields.
    private func press(_ fields: String, more: String = "", url: String? = "https://example.com/") throws -> ApprovalView {
        try view(
            "submit",
            #"{"target":"https://example.com/","method":null,"submitter":null,"post":true,"fields":\#(fields)\#(more)}"#,
            url: url)
    }

    func testTheSmallPartsOfAPress() throws {
        let view = try press(
            "[]", more: #","pressed":{"role":"","label":""},"frame":"https://frame.example/a","moreFields":2,"cut":true"#)
        XCTAssertEqual(
            lines(view.facts).suffix(2), ["In the frame: https://frame.example/a", "Presses: [No label]"])
        XCTAssertEqual(
            view.notes,
            [
                "The page has 2 more fields that are not shown here.",
                "The page holds a lot of text, so long texts are shortened here.",
            ])
        let bare = try press("7", url: nil)
        XCTAssertEqual(bare.title, "Send a text?")
        XCTAssertEqual(
            lines(bare.facts),
            ["Site: [Could not be shown]", "Address: [Could not be shown]", "Presses: [Could not be shown]"])
        XCTAssertEqual(lines(bare.fields), ["Fields: [Could not be shown]"])
    }

    func testAFieldThatThePageTookAPartOf() throws {
        let view = try press(
            #"[{"name":"n","label":"","type":"text","value":"rest","length":4,"masked":false,"hidden":false,"byAgent":true,"taken":true}]"#)
        XCTAssertEqual(lines(view.fields), ["n (text, written by the agent, the page took a part of this text): rest"])
        // Also a draft that the agent did not write.
        let draft = try press(
            #"[{"name":"n","label":"","type":"text","value":"rest","length":4,"masked":false,"hidden":false,"taken":true}]"#)
        XCTAssertEqual(lines(draft.fields), ["n (text, was already there, the page took a part of this text): rest"])
    }

    func testAFieldThatWentAwayWithItsFrameHasNoValue() throws {
        let view = try press(
            #"[{"name":"n","label":"","type":"text","length":4,"masked":false,"hidden":false,"byAgent":true,"gone":true}]"#)
        XCTAssertEqual(
            lines(view.fields), ["n (text, written by the agent, no longer on the page): [Could not be shown]"])
    }

    func testAPressWithAFormSaysWhereTheFormGoes() throws {
        let press = { (target: String) in
            try self.view(
                "submit",
                #"{"target":"\#(target)","method":"POST","submitter":null,"post":true,"pressed":{"role":"button","label":"Post"},"fields":[]}"#)
        }
        let view = try press("https://example.com/post")
        XCTAssertEqual(
            view.intro, "An agent wants to press something in the profile “work”. The page can then send the texts below.")
        XCTAssertEqual(
            lines(view.facts),
            ["Site: example.com", "Goes to: example.com", "Address: https://example.com/post", "Presses (button): Post"])
        XCTAssertEqual(view.warnings, [])
        XCTAssertEqual(
            try press("https://evil.example/x").warnings,
            ["The data goes to evil.example, which is another site than the page (example.com)."])
    }

    func testAFieldIsHiddenOnlyWithoutAMark() throws {
        let field = { (name: String, mark: String) in
            #"{"name":"\#(name)","label":"","type":"text","value":"v","length":1,"masked":false,"hidden":true\#(mark)}"#
        }
        let fields = [
            field("a", #","byAgent":true"#), field("b", #","gone":true"#), field("c", #","taken":true"#),
            field("d", #","frame":"data: (not a web address)""#), field("e", ""),
        ].joined(separator: ",")
        let shown = [
            "a": "written by the agent", "b": "no longer on the page, this is what it held",
            "c": "the page took a part of this text", "d": "in a frame of data: (not a web address)",
        ]
        for (view, others, rest) in [
            (try form("[\(fields)]"), "", "e (text): v"),
            (try press("[\(fields)]"), "was already there, ", "e (text, was already there): v"),
        ] {
            XCTAssertEqual(
                lines(view.fields),
                ["a", "b", "c", "d"].map { "\($0) (text, \($0 == "a" ? "" : others)\(shown[$0] ?? "")): v" })
            XCTAssertEqual(lines(view.hiddenFields), [rest])
        }
    }

    func testAFormWithAMarkedFieldBesideIt() throws {
        let view = try form(
            #"[{"name":"title","label":"Title","type":"text","value":"Hi","length":2,"masked":false,"hidden":false},"#
                + #"{"name":"t","label":"","type":"hidden","value":"h1","length":2,"masked":false,"hidden":true},"#
                + #"{"name":"","label":"Reply","type":"editable","value":"Hello","length":5,"masked":false,"hidden":true,"#
                + #""byAgent":true,"gone":true,"frame":"https://editor.example/a?b"}]"#)
        XCTAssertEqual(view.title, "Send a form on example.com?")
        XCTAssertEqual(view.fieldsTitle, "What the form sends")
        XCTAssertEqual(
            lines(view.fields),
            [
                "Title (text): Hi",
                "Reply (editable, written by the agent, no longer on the page, this is what it held, "
                    + "in a frame of editor.example): Hello",
            ])
        XCTAssertEqual(lines(view.hiddenFields), ["t (hidden): h1"])
        XCTAssertEqual(lines(view.facts).last, "Button: [Sent with the Enter key]")
    }

    func testAnUploadToAFrameThatIsNotOnTheWebShowsWhatIsKnown() throws {
        let view = try self.view(
            "upload",
            #"{"path":"/a","size":1,"target":"data: (not a web address)","page":"https://example.com/form"}"#)
        XCTAssertEqual(view.title, "Give a file to a page?")
        XCTAssertEqual(
            lines(view.facts),
            [
                "File: /a", "Size: 1 byte", "Goes to: data: (not a web address)",
                "Address: data: (not a web address)", "Page: https://example.com/form",
            ])
        XCTAssertEqual(
            view.warnings,
            ["Tabganger could not tell whether the file stays on the site of the page. Check the address."])
    }

    func testAnotherSiteIsAWarning() throws {
        let submit = { (target: String, url: String?) in
            try self.view(
                "submit", #"{"target":"\#(target)","method":"POST","submitter":null,"fields":[]}"#, url: url)
        }
        XCTAssertEqual(
            try submit("https://example.com@evil.example/x", "https://example.com/").warnings,
            ["The data goes to evil.example, which is another site than the page (example.com)."])
        XCTAssertEqual(
            try submit("https://sub.example.com/", "https://example.com/").warnings.count, 1)
        XCTAssertEqual(try submit("https://example.com/", "https://EXAMPLE.com/a").warnings, [])
        for (target, url) in [("mailto:a@example.com", "https://example.com/"), ("https://example.com/", nil)] {
            XCTAssertEqual(
                try submit(target, url).warnings,
                ["Tabganger could not tell whether the data stays on the site of the page. Check the address."])
        }
    }

    func testAKindFromANewerEngineCanOnlyBeDenied() throws {
        let view = try view("payment", #"{"amount":5}"#)
        XCTAssertEqual(view.title, "Tabganger is too old for this question")
        XCTAssertTrue(view.intro.contains("(payment)"))
        XCTAssertNil(view.allowLabel)
        XCTAssertEqual(view.denyLabel, "Deny")
    }

    func testAQuestionWithoutDetailsCanOnlyBeDenied() throws {
        for kind in ["submit", "upload", "profile.delete", "profile.rename"] {
            let view = try view(kind, "{}")
            XCTAssertNil(view.allowLabel, kind)
            XCTAssertEqual(view.notes.count, 1)
        }
    }

    // Fields

    func testTheEnterKeyIsNamedWhenThereIsNoButton() throws {
        XCTAssertEqual(lines(try form("[]").facts).last, "Button: [Sent with the Enter key]")
        let empty = try view(
            "submit", #"{"target":"","method":null,"submitter":{"label":"","name":"","value":""},"fields":[]}"#)
        XCTAssertEqual(
            lines(empty.facts),
            [
                "Site: example.com", "Goes to: [Could not be shown]", "Address: [Empty]",
                "Method: [Decided by the page]", "Button: [No label]",
            ])
    }

    func testSpecialFields() throws {
        let view = try form(
            """
            [{"name":"a","label":"","type":"text","value":"","length":0,"masked":false,"hidden":false},
             {"name":"","label":"","type":"radio","value":"x","length":1,"masked":false,"hidden":false,"checked":true},
             {"name":"s","label":"Secret","type":"hidden","length":4,"masked":true,"hidden":true},
             {"name":"p","label":"P","type":"password","value":"leaked","length":6,"masked":false,"hidden":false},
             {"name":"f","label":"F","type":"file","value":"","length":0,"masked":false,"hidden":false,"files":[]},
             {"name":"g","label":"G","type":"file","value":"","length":0,"masked":false,"hidden":false,
              "files":[{"name":"a","size":1},{"name":"b\\nc"}]},
             {"name":"h","label":"H","type":"hidden","value":"v","length":1,"masked":false,"hidden":true}]
            """.replacingOccurrences(of: "\n", with: ""))
        XCTAssertEqual(
            lines(view.fields),
            [
                "a (text): [Empty]", "Field 2 (no name) (radio, ticked): x", "P (password): [Hidden (secret field)]",
                "F (file): [No file]", "G (file, 2 files): a (1 byte), b⏎c",
            ])
        XCTAssertEqual(lines(view.hiddenFields), ["Secret (hidden): [Hidden (secret field)]", "H (hidden): v"])
        XCTAssertEqual(view.hiddenFieldsNote, "2 hidden fields")
        XCTAssertNil(try form("[]").hiddenFieldsNote)
    }

    /// The value of a list with several choices.
    private func list(_ values: String, length: Int, more: String = #","masked":false"#) throws -> ApprovalView.Row {
        let view = try form(
            #"[{"name":"n","label":"L","type":"select-multiple","value":"joined","values":\#(values),"#
                + #""length":\#(length),"hidden":false\#(more)}]"#)
        return try XCTUnwrap(view.fields.first)
    }

    func testAListShowsOneValuePerLine() throws {
        let example = try example("approval.request.submit-multiple")
        XCTAssertEqual(lines(example.fields), ["Colours (select-multiple, 2 values): red\nblue"])
        XCTAssertEqual(try list(#"["a, b"]"#, length: 4).value, Value(text: "a, b"))
        XCTAssertEqual(try list("[]", length: 0).value, try field(""))
        XCTAssertEqual(try list(#"[""]"#, length: 0).value, try field(""))
        XCTAssertEqual(try list(#"["",""]"#, length: 2).value, Value(text: "\n"))
        XCTAssertEqual(try list("7", length: 1).value, Value(text: "Could not be shown", isNote: true))
        XCTAssertEqual(try list(#"["a",7]"#, length: 4).value.text, "a\nCould not be shown")
    }

    func testOneValueOfAListCanNotPassForTwo() throws {
        let row = try list(#"["red\nblue\r\n\u2028x","\u202eder"]"#, length: 18)
        XCTAssertEqual(row.value.text, "red⏎blue⏎⟨U+2028⟩x\n⟨U+202E⟩der")
        XCTAssertEqual(row.detail, "select-multiple, 2 values")
    }

    func testASecretListShowsNoneOfItsValues() throws {
        for more in [#","masked":true"#, #","masked":"no""#] {
            let row = try list(#"["one-marker","two-marker"]"#, length: 22, more: more)
            XCTAssertTrue(row.value.isNote)
            XCTAssertNil(row.value.full)
            XCTAssertFalse("\(row)".contains("marker") || "\(row)".contains("joined"))
            XCTAssertEqual(row.detail, "select-multiple")
        }
    }

    func testALongListShowsItsStartAndCanBeOpened() throws {
        let (first, second) = (String(repeating: "a", count: 200), String(repeating: "b", count: 200))
        let value = try list(#"["\#(first)","\#(second)","c"]"#, length: 405).value
        XCTAssertEqual(value.text, first + "\n" + second.prefix(98))
        XCTAssertEqual(value.full, first + "\n" + second + "\nc")
        XCTAssertEqual(value.lengthNote, "The first 300 of 405 characters.")
        XCTAssertEqual(
            try list(#"["a","b"]"#, length: 90).value.lengthNote,
            "The first 4 of 90 characters. The rest is not shown here.")
    }

    func testALongValueShowsItsStartAndCanBeOpened() throws {
        let long = String(repeating: "a", count: 300) + "THE END"
        XCTAssertNil(try field(String(long.prefix(300))).full)
        XCTAssertNil(try field(String(long.prefix(300))).lengthNote)
        XCTAssertEqual(
            try field(long),
            Value(
                text: String(long.prefix(300)), full: long, lengthNote: "The first 300 of 307 characters."))
        XCTAssertEqual(
            try field(long, length: 25_000).lengthNote,
            "The first 300 of 25000 characters. Only the first 307 can be opened.")
        XCTAssertEqual(
            try field("short", length: 80).lengthNote,
            "The first 5 of 80 characters. The rest is not shown here.")
        let lines = try field(String(repeating: "a\n", count: 200))
        XCTAssertEqual(lines.text, String(repeating: "a⏎", count: 150))
        XCTAssertEqual(lines.full, String(repeating: "a⏎", count: 200))
        // One character on the screen can still be too long.
        XCTAssertNotNil(try field("e" + String(repeating: "\u{301}", count: 5_000)).full)
    }

    // Tricks of a page

    func testTextThatTurnsAroundIsMadeVisible() throws {
        let view = try view(
            "submit",
            """
            {"target":"https://example.com\u{202E}moc.live/","method":"PO\u{200B}ST",\
            "submitter":{"label":"Save \u{202E}eteled","name":"a\u{2066}","value":"b\u{200F}"},"fields":[]}
            """, profile: "wo\u{202E}rk")
        XCTAssertEqual(
            lines(view.facts).dropFirst(),
            [
                "Goes to: example.com⟨U+202E⟩moc.live", "Address: https://example.com⟨U+202E⟩moc.live/",
                "Method: PO⟨U+200B⟩ST", "Button (Sends a⟨U+2066⟩ = b⟨U+200F⟩): Save ⟨U+202E⟩eteled",
            ])
        XCTAssertEqual(
            view.warnings,
            ["The data goes to example.com⟨U+202E⟩moc.live, which is another site than the page (example.com)."])
        XCTAssertTrue(view.intro.contains("“wo⟨U+202E⟩rk”"))
    }

    func testNoTextFromAPageCanStartALineOrTurnAround() throws {
        let bad = "x\\n\\t\\u202e\\u2028\\u200by"
        let field = { (hidden: Bool) in
            """
            {"name":"\(bad)","label":"\(bad)","type":"\(bad)","value":"\(bad)","length":7,"masked":false,\
            "hidden":\(hidden)}
            """
        }
        let submit = """
            {"target":"https://\(bad)/","method":"\(bad)","frame":"\(bad)",\
            "submitter":{"label":"\(bad)","name":"\(bad)","value":"\(bad)"},\
            "fields":[\(field(false)),\(field(true)),{"name":"\(bad)","label":"","type":"file","masked":false,\
            "hidden":false,"files":[{"name":"\(bad)","size":1}]}]}
            """
        let marked = { (frame: String) in
            """
            {"name":"\(bad)","label":"\(bad)","type":"\(bad)","value":"\(bad)","length":7,"masked":false,\
            "hidden":false,"frame":"\(frame)"}
            """
        }
        let press = """
            {"target":"\(bad)","method":null,"submitter":null,"post":true,"frame":"\(bad)","near":"\(bad)",\
            "pressed":{"role":"\(bad)","label":"\(bad)"},"fields":[\(marked(bad)),\(marked("https://\(bad)/"))]}
            """
        let raw = "x\n\t\u{202E}\u{2028}\u{200B}y"
        let views = [
            try view("submit", submit, url: "https://\(raw)/", profile: raw),
            try view("submit", submit, url: raw, profile: raw),
            try view("submit", press, url: "https://\(raw)/", profile: raw),
            try view("submit", press, url: raw, profile: raw),
            try view(
                "upload", #"{"path":"\#(bad)","size":1,"target":"https://\#(bad)/","page":"https://\#(bad)/a"}"#,
                profile: raw),
            try view("profile.delete", #"{"name":"\#(bad)","createdAt":"\#(bad)"}"#, profile: raw),
            try view("profile.rename", #"{"from":"\#(bad)","to":"\#(bad)"}"#, profile: raw),
            try view(bad, "{}", profile: raw),
        ]
        for view in views {
            var texts = [view.title, view.intro] + view.warnings + view.notes
            for row in view.facts + view.fields + view.hiddenFields {
                texts += [row.label, row.detail ?? "", row.value.text, row.value.full ?? ""]
            }
            for text in texts {
                XCTAssertEqual(visibleText(text), text)
            }
            XCTAssertTrue(texts.contains { $0.contains("⏎") })
        }
    }

    func testAValueCanNotPretendToBeASecondField() throws {
        let value = try field("Hello\nAmount (number)\r\n\u{2028}1 EUR")
        XCTAssertEqual(value.text, "Hello⏎Amount (number)⏎⟨U+2028⟩1 EUR")
        XCTAssertFalse(value.text.contains { $0.isNewline })
        let fake = try field("Hidden (secret field)")
        XCTAssertFalse(fake.isNote, "The page's words are not drawn like the app's.")
    }

    // Messages that are not as they should be

    func testMissingAndWrongPartsAreNamed() throws {
        let missing = "[Could not be shown]"
        XCTAssertEqual(
            lines(try view("submit", #"{"x":1}"#, url: nil).facts),
            [
                "Site: \(missing)", "Goes to: \(missing)", "Address: \(missing)", "Method: \(missing)",
                "Button: \(missing)",
            ])
        for fields in ["null", "5", #""a""#, "{}"] {
            XCTAssertEqual(lines(try form(fields).fields), ["Fields: \(missing)"], fields)
        }
        XCTAssertEqual(lines(try view("submit", #"{"target":"https://example.com/"}"#).fields), ["Fields: \(missing)"])

        let view = try form(
            #"[5,null,{},{"name":7,"label":[],"type":{},"value":true,"length":-1.5,"masked":"no","hidden":"yes"},"#
                + #"{"name":"a","type":"text","value":3},{"name":"b","type":"file","files":7},"#
                + #"{"name":"c","type":"text","value":"v","length":1e300},"#
                + #"{"name":"d","type":"checkbox","value":"v","checked":"x"},{"name":"e","type":"text","masked":false}]"#)
        XCTAssertEqual(
            lines(view.fields),
            [
                "Field 1: \(missing)", "Field 2: \(missing)", "Field 3 (no name) (type unknown): \(missing)",
                "Field 4 (no name) (type unknown): \(missing)", "a (text): \(missing)", "b (file): \(missing)",
                "c (text): v", "d (checkbox, ticked or not could not be shown): v", "e (text): \(missing)",
            ])
        XCTAssertEqual(view.hiddenFields, [])
        XCTAssertEqual(
            lines(try self.view("upload", #"{"path":1,"size":-1}"#).facts).prefix(2),
            ["File: \(missing)", "Size: \(missing)"])
        XCTAssertEqual(
            lines(try self.view("profile.delete", #"{"name":"a","createdAt":"soon"}"#).facts).last,
            "Made on: \(missing)")
    }

    func testTheNumberOfMoreFields() throws {
        XCTAssertEqual(
            try form("[]", more: #","moreFields":1"#).notes, ["The form has 1 more field that is not shown here."])
        XCTAssertEqual(
            try form("[]", more: #","moreFields":"many""#).notes,
            ["The form has more fields that are not shown here. Their number is not known."])
        XCTAssertEqual(try form("[]", more: #","cut":false"#).notes, [])
    }

    func testATextThatTheEngineCutIsNamed() throws {
        let note = "A name, a label, an address or the value of the button is longer than the question can hold. Its end is not shown."
        XCTAssertEqual(try form("[]", more: #","cutTexts":true"#).notes, [note])
        XCTAssertEqual(try form("[]", more: #","post":true,"cutTexts":true"#).notes, [note])
        XCTAssertEqual(try form("[]", more: #","cutTexts":false"#).notes, [])
    }

    func testAnAddressCutBehindItsHostStillWarns() throws {
        // What a very large form leaves of the address: the whole origin and nothing behind it.
        let view = try view(
            "submit",
            #"{"target":"https://example.com.evil.test","method":"POST","submitter":null,"fields":[],"cut":true,"cutTexts":true}"#)
        XCTAssertEqual(
            view.warnings,
            ["The data goes to example.com.evil.test, which is another site than the page (example.com)."])
        let unknown = try self.view(
            "submit",
            #"{"target":"https: (the host is too long)","method":"POST","submitter":null,"fields":[],"cutTexts":true}"#)
        XCTAssertEqual(
            unknown.warnings,
            ["Tabganger could not tell whether the data stays on the site of the page. Check the address."])
    }

    // Small parts

    func testSizes() {
        let sizes = [
            0: "0 bytes", 1: "1 byte", 999: "999 bytes", 1000: "1.0 KB", 1234: "1.2 KB", 999_949: "999.9 KB",
            999_950: "1.0 MB", 5_000_000: "5.0 MB", 2_500_000_000: "2.5 GB", 5_000_000_000_000: "5000.0 GB",
        ]
        for (bytes, text) in sizes { XCTAssertEqual(ApprovalView.size(bytes), text) }
    }

    func testTheTimeLeft() throws {
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-12-23T21:00:00Z"))
        let left = { ApprovalView.timeLeft(until: $0, now: now) }
        XCTAssertEqual(left("2026-12-23T21:02:00.000Z"), "2:00")
        XCTAssertEqual(left("2026-12-23T21:01:04.200Z"), "1:05")
        XCTAssertEqual(left("2026-12-23T21:00:00Z"), "0:00")
        XCTAssertEqual(left("2026-12-23T20:00:00.000Z"), "0:00")
        XCTAssertNil(left("soon"))
    }
}
