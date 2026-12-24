import AppKit
import SwiftUI
import TabgangerCore

@main
@MainActor
struct TabgangerApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @ObservedObject private var controller = AppController.shared

    var body: some Scene {
        MenuBarExtra {
            MenuView(items: controller.model.menu) { controller.perform($0) }
        } label: {
            Image(systemName: symbol)
                .accessibilityLabel(Text(verbatim: iconLabel))
        }
        .menuBarExtraStyle(.menu)
    }

    private var symbol: String {
        switch controller.model.icon {
        case .stopped: return "person.2"
        case .running: return "person.2.fill"
        case .needsAttention: return "exclamationmark.triangle.fill"
        }
    }

    private var iconLabel: String {
        switch controller.model.icon {
        case .stopped: return "\(AppInfo.name), stopped"
        case .running: return "\(AppInfo.name), running"
        case .needsAttention: return "\(AppInfo.name), needs attention"
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        // The bundle says the same with LSUIElement. A binary started with `swift run` has no bundle.
        NSApp.setActivationPolicy(.accessory)
        AppController.shared.launch()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // The engine closes its browsers first, so that fresh logins are saved.
        Task { @MainActor in
            await AppController.shared.quit()
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}
