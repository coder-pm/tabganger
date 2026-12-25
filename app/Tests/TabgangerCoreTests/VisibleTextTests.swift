import XCTest

@testable import TabgangerCore

final class VisibleTextTests: XCTestCase {
    func testCharactersThatHideOrMoveTextAreMarked() {
        let cases = [
            "a\nb": "a⏎b", "a\r\nb": "a⏎b", "a\rb": "a⏎b", "a\n\nb": "a⏎⏎b", "a\tb": "a⇥b",
            "a\u{0}b": "a⟨U+0000⟩b", "a\u{85}b": "a⟨U+0085⟩b", "a\u{2028}b": "a⟨U+2028⟩b", "a\u{2029}b": "a⟨U+2029⟩b",
            "a\u{200B}b": "a⟨U+200B⟩b", "a\u{200D}b": "a⟨U+200D⟩b", "a\u{FEFF}b": "a⟨U+FEFF⟩b",
            "a\u{AD}b": "a⟨U+00AD⟩b", "a\u{FFF9}b": "a⟨U+FFF9⟩b", "a\u{3164}b": "a⟨U+3164⟩b", "a\u{2800}b": "a⟨U+2800⟩b",
            "a\u{FE0F}b": "a⟨U+FE0F⟩b", "1\u{FE0F}": "1⟨U+FE0F⟩", "a\u{E0041}b": "a⟨U+E0041⟩b",
            "a\u{1D159}b": "a⟨U+1D159⟩b", "a\u{13441}b": "a⟨U+13441⟩b", "a\u{13442}b": "a⟨U+13442⟩b",
            "a\u{16FE4}b": "a⟨U+16FE4⟩b",
        ]
        for (text, shown) in cases { XCTAssertEqual(visibleText(text), shown) }
        let direction = Array(0x202A...0x202E) + Array(0x2066...0x2069) + [0x200E, 0x200F, 0x061C]
        for code in direction {
            let scalar = Unicode.Scalar(UInt32(code))!
            let name = String(code, radix: 16, uppercase: true)
            let padded = name.count < 4 ? "0" + name : name
            XCTAssertEqual(visibleText("x\(Character(scalar))y"), "x⟨U+\(padded)⟩y")
        }
    }

    func testOrdinaryTextStaysAsItIs() {
        for text in ["", "Hello, world", "Zażółć gęślą jaźń", "שלום", "日本語", "❤️ 🙂", "e\u{301}", "a\u{A0}b"] {
            XCTAssertEqual(visibleText(text), text)
        }
    }

    func testTheHostIsReadAsABrowserReadsIt() {
        let cases: [(String?, String?)] = [
            ("https://example.com/post?id=7", "example.com"), ("HTTP://Example.com", "example.com"),
            ("https://example.com:8443/", "example.com:8443"), ("https://example.com?x=/@evil.example", "example.com"),
            ("https://example.com@evil.example/", "evil.example"), ("https://a:b@c@evil.example/", "evil.example"),
            ("https://evil.example\\@example.com/", "evil.example"),
            ("https://evil.example/\u{338}@example.com", "evil.example"),
            ("https://[::1]:80/", "[::1]:80"), ("https:///path", nil), ("mailto:a@example.com", nil),
            ("javascript://example.com/", nil), ("example.com", nil), ("", nil), (nil, nil),
        ]
        for (address, host) in cases { XCTAssertEqual(webHost(address), host, address ?? "nil") }
        let long = String(repeating: "a", count: 9_000)
        XCTAssertEqual(shownHost("https://\(long)/"), "\(long.prefix(260))…")
    }
}
