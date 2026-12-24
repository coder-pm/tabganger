import Foundation
import TabgangerCore

/// Keeps the settings in the preferences of the app. The token is not one of them.
final class DefaultsSettingsStore: SettingsStore {
    private let defaults = UserDefaults.standard

    var nodePath: String? {
        get { defaults.string(forKey: "nodePath") }
        set { defaults.set(newValue, forKey: "nodePath") }
    }

    var stoppedByUser: Bool {
        get { defaults.bool(forKey: "stoppedByUser") }
        set { defaults.set(newValue, forKey: "stoppedByUser") }
    }

    var port: Int {
        get {
            let port = defaults.integer(forKey: "port")
            return AppInfo.portRange.contains(port) ? port : AppInfo.defaultPort
        }
        set { defaults.set(newValue, forKey: "port") }
    }

    var defaultProfile: String? {
        get { defaults.string(forKey: "defaultProfile") }
        set { defaults.set(newValue, forKey: "defaultProfile") }
    }

    var captureDir: String? {
        get { defaults.string(forKey: "captureDir") }
        set { defaults.set(newValue, forKey: "captureDir") }
    }

    var lastProfiles: [KnownProfile] {
        get {
            // Only the menu of a stopped app needs the list. The engine has the real one.
            guard let data = defaults.data(forKey: "lastProfiles") else { return [] }
            return (try? JSONDecoder().decode([KnownProfile].self, from: data)) ?? []
        }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: "lastProfiles") }
    }
}
