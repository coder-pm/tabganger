import Foundation
import ServiceManagement

/// The app as a login item of macOS.
enum LoginItem {
    /// macOS keeps login items by bundle. A binary started with `swift run` has none.
    static var isAvailable: Bool { Bundle.main.bundleIdentifier != nil }

    static var isOn: Bool { isAvailable && SMAppService.mainApp.status == .enabled }

    static var waitsForApproval: Bool { isAvailable && SMAppService.mainApp.status == .requiresApproval }

    static func set(_ isOn: Bool) throws {
        guard isAvailable else { return }
        if isOn {
            try SMAppService.mainApp.register()
        } else {
            try SMAppService.mainApp.unregister()
        }
    }
}
