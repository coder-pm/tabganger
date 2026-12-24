import SwiftUI
import TabgangerCore

/// Draws the menu that `AppModel` describes.
@MainActor
struct MenuView: View {
    let items: [MenuItem]
    let perform: (MenuAction) -> Void

    var body: some View {
        ForEach(items) { item in
            MenuItemView(item: item, perform: perform)
        }
    }
}

@MainActor
private struct MenuItemView: View {
    let item: MenuItem
    let perform: (MenuAction) -> Void

    var body: some View {
        switch item.kind {
        case .separator:
            Divider()
        case .profile:
            Menu(item.isRunning ? "\(item.title) (running)" : item.title) {
                MenuView(items: item.children, perform: perform)
            }
            .disabled(!item.isEnabled)
        case .notice, .command:
            if let isChecked = item.isChecked {
                Toggle(item.title, isOn: Binding(get: { isChecked }, set: { _ in run() }))
                    .disabled(!item.isEnabled)
            } else if item.action != nil {
                Button(item.title) { run() }
                    .disabled(!item.isEnabled)
            } else {
                Text(item.title)
            }
        }
    }

    private func run() {
        if let action = item.action { perform(action) }
    }
}
