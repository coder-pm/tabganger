import Foundation

/// What the approval window shows, computed from the question. Text from a page has passed
/// `visibleText`. Nothing here may be logged: the values are what the user typed or an agent filled in.
public struct ApprovalView: Equatable, Sendable {
    public struct Value: Equatable, Sendable {
        /// The value, or the start of a long one.
        public var text: String
        /// The text is from the app and not from the page. The window draws it differently, so that a page
        /// can't imitate it.
        public var isNote = false
        /// Everything the question holds of a long value.
        public var full: String?
        /// How much of the value is shown.
        public var lengthNote: String?
    }

    public struct Row: Equatable, Identifiable, Sendable {
        public let id: Int
        public let label: String
        /// The type of a field and what the app knows about it.
        public var detail: String?
        public let value: Value
    }

    public let title: String
    public let intro: String
    public private(set) var warnings: [String] = []
    /// What the app says about the question.
    public private(set) var facts: [Row] = []
    /// The heading above the fields.
    public private(set) var fieldsTitle = "What the form sends"
    /// The fields that the page shows and those that the user has to know about.
    public private(set) var fields: [Row] = []
    /// The fields of the form that the page hides, for example `3 hidden fields`.
    public private(set) var hiddenFields: [Row] = []
    public private(set) var hiddenFieldsNote: String?
    public private(set) var notes: [String] = []
    /// Nil when there is nothing the user could allow.
    public private(set) var allowLabel: String? = "Allow"
    public let denyLabel = "Deny"

    static let shownCharacters = 300
    static let notShown = "Could not be shown"

    public init(request: ApprovalRequest, locale: Locale = .current, timeZone: TimeZone = .current) {
        let profile = visibleText(request.profileName)
        let summary = request.summary
        switch request.kind {
        case .deleteProfile:
            title = "Delete “\(profile)”?"
            intro = "An agent wants to delete this profile. This removes its logins and all its other browser data from this Mac. It can't be undone."
            allowLabel = "Delete"
            let created = summary["createdAt"]?.string.flatMap(Self.date)
                .map { Self.format($0, locale, timeZone) }
            addFact("Profile", Self.pageText(summary["name"]))
            addFact("Made on", created.map { Value(text: $0) } ?? Self.missing)

        case .renameProfile:
            title = "Rename “\(profile)”?"
            intro = "An agent wants to rename this profile."
            addFact("From", Self.pageText(summary["from"]))
            addFact("To", Self.pageText(summary["to"]))

        case .upload:
            let target = summary["target"]?.string
            title = shownHost(target).map { "Give a file to \($0)?" } ?? "Give a file to a page?"
            intro = "An agent wants to put this file into a page in the profile “\(profile)”. The page can read the file as soon as you allow it."
            addFact("File", Self.pageText(summary["path"]))
            addFact("Size", summary["size"]?.count.map { Value(text: Self.size($0)) } ?? Self.missing)
            addDestination(
                summary["target"], page: summary["page"]?.string ?? request.url, "The file",
                other: Self.pageText(summary["target"]))
            if let page = summary["page"] { addFact("Page", Self.pageText(page)) }

        case .submit where Self.isPress(summary):
            title = shownHost(request.url).map { "Send a text on \($0)?" } ?? "Send a text?"
            // The pressed control or one of the texts can belong to a form.
            let hasForm = summary["method"]?.string != nil
            intro = "An agent wants to press something in the profile “\(profile)”. The page can then send the texts below."
                + (hasForm ? "" : " There is no form, so nobody can tell in advance where they go.")
            fieldsTitle = "What the page can send"
            addFact("Site", webHost(request.url).map { Self.shortened($0) } ?? Self.missing)
            if hasForm {
                addDestination(summary["target"], page: request.url, "The data")
            } else {
                addFact("Address", Self.pageText(request.url.map { .string($0) }))
            }
            if let frame = summary["frame"] { addFact("In the frame", Self.pageText(frame)) }
            addPressed(summary["pressed"])
            if let near = summary["near"] { addFact("Near", Self.pageText(near)) }
            addFields(summary["fields"], isPress: true)
            addNotes(of: "page", summary)

        case .submit:
            let site = webHost(request.url)
            title = shownHost(request.url).map { "Send a form on \($0)?" } ?? "Send a form?"
            intro = "An agent wants to send this form in the profile “\(profile)”."
            addFact("Site", site.map { Self.shortened($0) } ?? Self.missing)
            addDestination(summary["target"], page: request.url, "The data")
            if let frame = summary["frame"] { addFact("Form in the frame", Self.pageText(frame)) }
            switch summary["method"] {
            case .null: addFact("Method", Value(text: "Decided by the page", isNote: true))
            case let method: addFact("Method", Self.pageText(method))
            }
            addSubmitter(summary["submitter"])
            addFields(summary["fields"], isPress: false)
            addNotes(of: "form", summary)

        case .unknown(let kind):
            title = "\(AppInfo.name) is too old for this question"
            intro = "An agent asks for something in the profile “\(profile)” that this version of \(AppInfo.name) does not know (\(visibleText(kind))). Update \(AppInfo.name), then let the agent try again."
            allowLabel = nil
            return
        }
        if summary.isEmpty {
            allowLabel = nil
            notes.append("The details of this question did not arrive, so you can only deny it. Let the agent try again.")
        }
    }

    /// The time left to answer, for example `1:05`. Nil when the text is not a time.
    public static func timeLeft(until expiresAt: String, now: Date) -> String? {
        guard let end = date(expiresAt) else { return nil }
        let seconds = max(0, min(end.timeIntervalSince(now), 86_400))
        let whole = Int(seconds.rounded(.up))
        return "\(whole / 60):" + (whole % 60 < 10 ? "0" : "") + "\(whole % 60)"
    }

    /// Whether the question is about a press and not about a form that is about to go out.
    static func isPress(_ summary: [String: JSONValue]) -> Bool { summary["post"] == .bool(true) }

    // The parts of the window

    private mutating func addFact(_ label: String, _ value: Value, detail: String? = nil) {
        facts.append(Row(id: facts.count, label: label, detail: detail, value: value))
    }

    /// `other` is shown for an address without a host.
    private mutating func addDestination(
        _ target: JSONValue?, page: String?, _ what: String, other: Value = missing
    ) {
        let host = webHost(target?.string)
        addFact("Goes to", host.map { Self.shortened($0) } ?? other)
        addFact("Address", Self.pageText(target))
        if let host, let pageHost = webHost(page) {
            guard host != pageHost, let shown = shownHost(target?.string), let shownPage = shownHost(page)
            else { return }
            warnings.append("\(what) goes to \(shown), which is another site than the page (\(shownPage)).")
        } else {
            warnings.append("\(AppInfo.name) could not tell whether \(what.lowercased()) stays on the site of the page. Check the address.")
        }
    }

    private mutating func addSubmitter(_ submitter: JSONValue?) {
        switch submitter {
        case .null:
            addFact("Button", Value(text: "Sent with the Enter key", isNote: true))
        case .object(let button):
            var detail: String?
            if let name = button["name"]?.string, !name.isEmpty {
                let value = Self.pageText(button["value"])
                detail = "Sends \(Self.shortened(name).text) = \(value.text)" + (value.full == nil ? "" : " (shortened)")
            }
            addFact("Button", Self.pageText(button["label"], empty: "No label"), detail: detail)
        default:
            addFact("Button", Self.missing)
        }
    }

    private mutating func addPressed(_ pressed: JSONValue?) {
        guard case .object(let control) = pressed else { return addFact("Presses", Self.missing) }
        let role = control["role"]?.string ?? ""
        addFact(
            "Presses", Self.pageText(control["label"], empty: "No label"),
            detail: role.isEmpty ? nil : Self.shortened(role).text)
    }

    private mutating func addFields(_ list: JSONValue?, isPress: Bool) {
        guard case .array(let items) = list else {
            fields = [Row(id: 0, label: "Fields", value: Self.missing)]
            return
        }
        for (index, item) in items.enumerated() {
            guard case .object(let field) = item else {
                fields.append(Row(id: index, label: "Field \(index + 1)", value: Self.missing))
                continue
            }
            let marks = Self.marks(field)
            let row = Self.fieldRow(
                field, index, marks: isPress && field["byAgent"] != .bool(true) ? ["was already there"] + marks : marks)
            if field["hidden"] == .bool(true), marks.isEmpty { hiddenFields.append(row) } else { fields.append(row) }
        }
        if !hiddenFields.isEmpty {
            hiddenFieldsNote = hiddenFields.count == 1 ? "1 hidden field" : "\(hiddenFields.count) hidden fields"
        }
    }

    /// What the engine knows about a field besides its value.
    private static func marks(_ field: [String: JSONValue]) -> [String] {
        var marks: [String] = []
        if field["byAgent"] == .bool(true) { marks.append("written by the agent") }
        if field["gone"] == .bool(true) {
            // The value of a field that went away with its frame is not known.
            marks.append("no longer on the page" + (field["value"] == nil ? "" : ", this is what it held"))
        }
        if field["taken"] == .bool(true) {
            // With a value the field still holds the rest. The agent or the user can have written it.
            marks.append(
                field["value"] == nil
                    ? "the page took this text" : "the page took a part of this text")
        }
        if let frame = field["frame"] {
            marks.append("in a frame of \(shownHost(frame.string) ?? pageText(frame).text)")
        }
        return marks
    }

    private static func fieldRow(_ field: [String: JSONValue], _ index: Int, marks: [String]) -> Row {
        let name = [field["label"]?.string, field["name"]?.string].compactMap { $0 }.first { !$0.isEmpty }
        let type = field["type"]?.string
        var detail = type.map { shortened($0).text } ?? "type unknown"
        if field["disabled"] == .bool(true) { detail += ", not sent because it is turned off" }

        let value: Value
        if field["masked"] == .bool(true) || type == "password" {
            value = Value(text: "Hidden (secret field)", isNote: true)
        } else if let masked = field["masked"], masked != .bool(false) {
            // It may be a secret.
            value = missing
        } else if field["checked"] == .bool(false) {
            value = Value(text: "Not ticked", isNote: true)
        } else if let files = field["files"] {
            value = fileList(files)
            if case .array(let items) = files, items.count > 1 { detail += ", \(items.count) files" }
        } else if let values = field["values"] {
            value = valueList(values, length: field["length"]?.count)
            if case .array(let items) = values, items.count > 1 { detail += ", \(items.count) values" }
        } else {
            value = pageText(field["value"], length: field["length"]?.count)
            if let checked = field["checked"] {
                detail += checked == .bool(true) ? ", ticked" : ", ticked or not could not be shown"
            }
        }
        detail = ([detail] + marks).joined(separator: ", ")
        return Row(
            id: index, label: name.map { shortened($0).text } ?? "Field \(index + 1) (no name)",
            detail: detail, value: value)
    }

    private static func fileList(_ files: JSONValue) -> Value {
        guard case .array(let items) = files else { return missing }
        if items.isEmpty { return Value(text: "No file", isNote: true) }
        let names = items.map { item -> String in
            guard case .object(let file) = item, let name = file["name"]?.string else { return notShown }
            return name + (file["size"]?.count.map { " (\(size($0)))" } ?? "")
        }
        return shortened(names.joined(separator: ", "))
    }

    /// One line for each value. A line break inside of one is made visible, so it can't start a line.
    private static func valueList(_ values: JSONValue, length: Int?) -> Value {
        guard case .array(let items) = values else { return missing }
        if items.allSatisfy({ $0.string == "" }), items.count < 2 { return pageText(.string("")) }
        return shortened(items.map { $0.string ?? notShown }, length: length)
    }

    private mutating func addNotes(of place: String, _ summary: [String: JSONValue]) {
        if let moreFields = summary["moreFields"] {
            switch moreFields.count {
            case 1: notes.append("The \(place) has 1 more field that is not shown here.")
            case .some(let count): notes.append("The \(place) has \(count) more fields that are not shown here.")
            case nil: notes.append("The \(place) has more fields that are not shown here. Their number is not known.")
            }
        }
        if let cut = summary["cut"], cut != .bool(false) {
            notes.append("The \(place) holds a lot of text, so long texts are shortened here.")
        }
        if let cutTexts = summary["cutTexts"], cutTexts != .bool(false) {
            notes.append(
                "A name, a label, an address or the value of the button is longer than the question can hold. Its end is not shown.")
        }
    }

    // Values

    private static let missing = Value(text: notShown, isNote: true)

    private static func pageText(_ value: JSONValue?, length: Int? = nil, empty: String = "Empty") -> Value {
        guard let text = value?.string else { return missing }
        if text.isEmpty, (length ?? 0) == 0 { return Value(text: empty, isNote: true) }
        return shortened(text, length: length)
    }

    private static func shortened(_ text: String, length: Int? = nil) -> Value {
        shortened([text], length: length)
    }

    /// Shows one text per line. `length` is the real length when the engine has sent only the start. It
    /// counts the texts of a list with a comma and a space between them.
    private static func shortened(_ texts: [String], length: Int?) -> Value {
        let separator = ", "
        let lines = { (texts: [String]) in texts.map(visibleText).joined(separator: "\n") }
        // Counted in scalars: any number of marks can sit on one character.
        let whole = texts.joined(separator: separator)
        let sent = whole.utf16.count
        let total = max(length ?? 0, sent)
        let isCut = total > sent
        guard whole.unicodeScalars.count > shownCharacters else {
            return Value(
                text: lines(texts),
                lengthNote: isCut ? "The first \(sent) of \(total) characters. The rest is not shown here." : nil)
        }
        var start: [String] = []
        var left = shownCharacters
        for text in texts where left > 0 {
            let part = text.unicodeScalars.prefix(left)
            start.append(String(String.UnicodeScalarView(part)))
            left -= part.count + separator.count
        }
        let rest = isCut ? " Only the first \(sent) can be opened." : ""
        return Value(
            text: lines(start), full: lines(texts),
            lengthNote: "The first \(shownCharacters) of \(total) characters.\(rest)")
    }

    static func size(_ bytes: Int) -> String {
        if bytes < 1000 { return bytes == 1 ? "1 byte" : "\(bytes) bytes" }
        var value = Double(bytes) / 1000
        var units = ["KB", "MB", "GB"][...]
        // The next unit starts where one decimal would round up to 1000.
        while value >= 999.95, units.count > 1 {
            value /= 1000
            units.removeFirst()
        }
        return String(format: "%.1f ", value) + (units.first ?? "GB")
    }

    private static func date(_ text: String) -> Date? {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = format.date(from: text) { return date }
        format.formatOptions = [.withInternetDateTime]
        return format.date(from: text)
    }

    private static func format(_ date: Date, _ locale: Locale, _ timeZone: TimeZone) -> String {
        let format = DateFormatter()
        format.locale = locale
        format.timeZone = timeZone
        format.dateStyle = .long
        format.timeStyle = .none
        return format.string(from: date)
    }
}

extension JSONValue {
    var string: String? {
        if case .string(let text) = self { return text } else { return nil }
    }

    /// A whole number that is not negative.
    var count: Int? {
        guard case .number(let number) = self, number >= 0 else { return nil }
        return Int(exactly: number)
    }
}
