import AppKit
import SwiftUI

/// Keeps the open windows of the app, one for each id. SwiftUI's own window scenes open unreliably in an
/// app without a Dock icon.
@MainActor
final class WindowManager: NSObject, NSWindowDelegate {
    private var windows: [String: NSWindow] = [:]
    private var closeActions: [String: () -> Void] = [:]

    func isOpen(_ id: String) -> Bool { windows[id] != nil }

    /// Brings the window to the front. Returns false when it is not open.
    @discardableResult
    func bringForward(_ id: String) -> Bool {
        guard let window = windows[id] else { return false }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        // Also when macOS does not let the app become the active one.
        window.orderFrontRegardless()
        return true
    }

    func show(_ id: String, title: String, content: AnyView) {
        if bringForward(id) { return }
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 480, height: 300),
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false)
        window.title = title
        let hosting = NSHostingView(rootView: content)
        window.contentView = hosting
        window.setContentSize(hosting.fittingSize)
        add(id, window, onClose: {})
    }

    /// Shows a window that was made elsewhere. `onClose` runs once, however the window closes.
    func add(_ id: String, _ window: NSWindow, onClose: @escaping () -> Void) {
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        windows[id] = window
        closeActions[id] = onClose
        bringForward(id)
    }

    func close(_ id: String) {
        windows[id]?.close()
    }

    func windowWillClose(_ notification: Notification) {
        guard let window = notification.object as? NSWindow,
            let id = windows.first(where: { $0.value === window })?.key
        else { return }
        windows[id] = nil
        let action = closeActions.removeValue(forKey: id)
        action?()
        // Nothing of the content stays behind, such as the values in an approval. Done after the close,
        // which still uses the window.
        Task { @MainActor in window.contentView = nil }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        (notification.object as? ApprovalWindow)?.allowLock.close()
    }
}
