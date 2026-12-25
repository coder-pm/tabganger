import Foundation

/// Makes text from a page safe to show. Characters that break a line, take no space or change the
/// direction of the text become a marker. Without this a value could look like another line of the
/// window and a host name could read backwards.
public func visibleText(_ text: String) -> String {
    var result = String.UnicodeScalarView()
    var previous: Unicode.Scalar?
    for scalar in text.unicodeScalars {
        defer { previous = scalar }
        switch scalar {
        case "\n":
            // One marker for the pair that ends a line on Windows.
            if previous != "\r" { result.append("⏎") }
        case "\r":
            result.append("⏎")
        case "\t":
            result.append("⇥")
        default:
            if isUnseen(scalar, after: previous) {
                let code = String(scalar.value, radix: 16, uppercase: true)
                let padded = String(repeating: "0", count: max(0, 4 - code.count)) + code
                result.append(contentsOf: "⟨U+\(padded)⟩".unicodeScalars)
            } else {
                result.append(scalar)
            }
        }
    }
    return String(result)
}

private func isUnseen(_ scalar: Unicode.Scalar, after previous: Unicode.Scalar?) -> Bool {
    // It asks for the coloured form of the emoji before it.
    if scalar == "\u{FE0F}", let previous, previous.properties.isEmoji, !previous.isASCII { return false }
    // The blank braille pattern looks like a space. The others draw nothing either: an empty note, two blanks
    // of Egyptian writing and a filler of Khitan.
    if ["\u{2800}", "\u{1D159}", "\u{13441}", "\u{13442}", "\u{16FE4}"].contains(scalar) { return true }
    switch scalar.properties.generalCategory {
    case .control, .format, .lineSeparator, .paragraphSeparator: return true
    default: return scalar.properties.isDefaultIgnorableCodePoint
    }
}

/// The host for a sentence. A real one has 253 characters at most and a longer text must not fill the
/// window.
func shownHost(_ address: String?) -> String? {
    guard let host = webHost(address) else { return nil }
    let scalars = host.unicodeScalars
    guard scalars.count > 260 else { return visibleText(host) }
    return visibleText(String(String.UnicodeScalarView(scalars.prefix(260)))) + "…"
}

/// The host of a web address as the browser reads it, with the port if there is one. Nil for an address
/// without one, for example `mailto:`.
func webHost(_ address: String?) -> String? {
    guard let address, let scheme = address.range(of: "^https?://", options: [.regularExpression, .caseInsensitive])
    else { return nil }
    // By scalar: a mark that follows a slash makes one character with it.
    let authority = address[scheme.upperBound...].unicodeScalars.prefix { !"/\\?#".unicodeScalars.contains($0) }
    // Everything up to the last @ is a user name and a password.
    let host = authority.split(separator: "@", omittingEmptySubsequences: false).last.map { String($0) } ?? ""
    return host.isEmpty ? nil : host.lowercased()
}
