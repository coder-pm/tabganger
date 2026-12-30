import AppKit
import SwiftUI
import TabgangerCore

/// Keeps Allow disabled for a moment after the window has come to the front, so that a click meant for
/// something else can't allow anything.
@MainActor
final class AllowLock: ObservableObject {
    @Published private(set) var isOpen = false
    private var round = 0

    func close() {
        round += 1
        let current = round
        isOpen = false
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            if current == round { isOpen = true }
        }
    }
}

/// A question of an agent. It can appear while the user types somewhere else, so no key allows anything.
@MainActor
final class ApprovalWindow: NSWindow {
    let allowLock = AllowLock()

    /// The question can be answered while an alert of the app is open.
    override var worksWhenModal: Bool { true }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown {
            switch event.keyCode {
            // Return, Enter and Space.
            case 36, 76, 49: return
            // Escape means Deny, like closing the window.
            case 53:
                performClose(nil)
                return
            default: break
            }
        }
        super.sendEvent(event)
    }

    static func make(_ request: ApprovalRequest, answer: @escaping (Bool) -> Void) -> ApprovalWindow {
        let content = ApprovalView(request: request)
        let isLong = content.facts.count + content.fields.count > 3
        let window = ApprovalWindow(
            contentRect: NSRect(x: 0, y: 0, width: 560, height: isLong ? 640 : 340),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false)
        window.title = "\(AppInfo.name): an agent asks"
        window.level = .floating
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        window.contentMinSize = NSSize(width: 460, height: 300)
        window.contentView = NSHostingView(
            rootView: ApprovalContent(
                view: content, expiresAt: request.expiresAt, lock: window.allowLock, answer: answer))
        window.allowLock.close()
        return window
    }
}

@MainActor
struct ApprovalContent: View {
    let view: ApprovalView
    let expiresAt: String
    @ObservedObject var lock: AllowLock
    let answer: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: view.title).font(.title3).bold()
            Text(verbatim: view.intro)
            ForEach(view.warnings, id: \.self) { warning in
                HStack(alignment: .top) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundColor(.orange)
                    Text(verbatim: warning).bold()
                }
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    rows(view.facts)
                    if !view.fields.isEmpty {
                        Divider()
                        Text(verbatim: view.fieldsTitle).font(.headline)
                        rows(view.fields)
                    }
                    if let note = view.hiddenFieldsNote {
                        DisclosureGroup {
                            VStack(alignment: .leading, spacing: 12) { rows(view.hiddenFields) }
                        } label: {
                            Text(verbatim: note)
                        }
                    }
                    ForEach(view.notes, id: \.self) { note in
                        Text(verbatim: note).font(.callout)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                TimelineView(.periodic(from: Date(), by: 1)) { context in
                    if let left = ApprovalView.timeLeft(until: expiresAt, now: context.date) {
                        Text(verbatim: "Time left: \(left)").foregroundColor(.secondary)
                    }
                }
                Spacer()
                Button(view.denyLabel) { answer(false) }
                if let allowLabel = view.allowLabel {
                    Button(allowLabel) { answer(true) }.disabled(!lock.isOpen)
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func rows(_ rows: [ApprovalView.Row]) -> some View {
        ForEach(rows) { row in
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(verbatim: row.label).bold()
                    if let detail = row.detail {
                        Text(verbatim: detail).font(.callout).foregroundColor(.secondary)
                    }
                }
                ApprovalValue(value: row.value)
            }
        }
    }
}

/// A value from a page is in a box of its own. The app's own words have no box.
@MainActor
struct ApprovalValue: View {
    let value: ApprovalView.Value
    @ViewState private var isOpened = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if value.isNote {
                Text(verbatim: value.text).italic().foregroundColor(.secondary)
            } else {
                Text(verbatim: isOpened ? (value.full ?? value.text) : value.text)
                    .font(.system(.body, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(6)
                    .overlay(
                        RoundedRectangle(cornerRadius: 4).stroke(Color.secondary.opacity(0.5), lineWidth: 1))
            }
            if let note = value.lengthNote {
                Text(verbatim: note).font(.caption).foregroundColor(.secondary)
            }
            if value.full != nil {
                Button(isOpened ? "Show less" : "Show the rest") { isOpened.toggle() }
            }
        }
    }
}
