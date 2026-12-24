import AppKit
import TabgangerCore

/// Questions and messages that wait for an answer.
@MainActor
enum Alerts {
    /// Runs work that opens an alert or a file panel. Such a window has its own event loop. Started from
    /// the main queue, that loop would hold up every message of the engine until the window is closed.
    /// The run loop does not have this problem.
    static func present(_ work: @escaping @MainActor () -> Void) {
        RunLoop.main.perform {
            MainActor.assumeIsolated {
                NSApp.activate(ignoringOtherApps: true)
                work()
            }
        }
    }

    static func show(_ title: String, _ text: String) {
        present {
            let alert = NSAlert()
            alert.messageText = title
            alert.informativeText = text
            alert.addButton(withTitle: "OK")
            alert.runModal()
        }
    }

    /// Cancel is the default button. Call it inside `present`.
    static func confirm(title: String, message: String, confirmButton: String, cancelButton: String) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = message
        let cancel = alert.addButton(withTitle: cancelButton)
        cancel.keyEquivalent = "\r"
        let confirm = alert.addButton(withTitle: confirmButton)
        confirm.keyEquivalent = ""
        confirm.hasDestructiveAction = true
        return alert.runModal() == .alertSecondButtonReturn
    }

    /// Returns nil when the user cancels. Call it inside `present`.
    static func askForName(title: String, button: String, text: String, problem: String?) -> String? {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = problem ?? "The name is shown in the menu and agents can use it."
        alert.addButton(withTitle: button)
        alert.addButton(withTitle: "Cancel")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        field.stringValue = text
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        return alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil
    }

    /// Returns nil when the user cancels. Call it inside `present`.
    static func chooseNode() -> String? {
        let panel = NSOpenPanel()
        panel.message = "Choose the program named node."
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        // The link that Homebrew makes stays the same after an update. The file behind it does not.
        panel.resolvesAliases = false
        panel.directoryURL = URL(fileURLWithPath: "/usr/local/bin", isDirectory: true)
        return panel.runModal() == .OK ? panel.url?.path : nil
    }

    /// Returns nil when the user cancels. Call it inside `present`.
    static func chooseFolder(startingAt path: String) -> String? {
        let panel = NSOpenPanel()
        panel.message = "Choose the folder for screenshots."
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.directoryURL = URL(fileURLWithPath: path, isDirectory: true)
        return panel.runModal() == .OK ? panel.url?.path : nil
    }
}
