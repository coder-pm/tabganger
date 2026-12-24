import Foundation

/// The fixed values of the app, in one place.
public enum AppInfo {
    public static let name = "Tabganger"

    /// A placeholder. It changes before the first release. The Keychain entry and the signature
    /// depend on it.
    public static let bundleIdentifier = "com.example.tabganger"

    public static let defaultPort = 7717
    /// Lower ports need administrator rights.
    public static let portRange = 1024...65535
    public static let protocolVersion = 1
    public static let maxLineBytes = 1024 * 1024

    public static let minimumNodeMajor = 24
    public static let nodeDownloadPage = URL(string: "https://nodejs.org/")!
    public static let nodeInstallCommand = "brew install node"

    /// Where the engine keeps profiles and the browser unless it is told otherwise.
    public static var dataFolder: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Tabganger", isDirectory: true)
    }
    /// Where the engine writes what agents did.
    public static var activityLog: URL { dataFolder.appendingPathComponent("activity.log") }

    /// Where captures are saved unless the user chose another folder. The engine has the same default.
    public static var defaultCaptureFolder: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Pictures/Tabganger", isDirectory: true)
    }

    public static var engineLog: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Tabganger/engine.log")
    }

    public static func apiURL(port: Int) -> String { "http://127.0.0.1:\(port)/v1" }
}
