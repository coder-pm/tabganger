import Foundation

/// The environment the engine starts with.
public enum EngineEnvironment {
    private static let kept: Set<String> = ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "SHELL"]

    /// Takes only what the engine and the browser need. Debug switches such as `NODE_OPTIONS` or `DEBUG`
    /// act before the engine's own code runs and can write passwords to the log, so nothing else is
    /// handed on.
    public static func make(nodePath: String, parent: [String: String]) -> [String: String] {
        var environment = parent.filter { name, value in
            !value.isEmpty && (kept.contains(name) || name.hasPrefix("LC_"))
        }
        let nodeFolder = URL(fileURLWithPath: nodePath).deletingLastPathComponent().path
        environment["PATH"] = "\(nodeFolder):/usr/bin:/bin:/usr/sbin:/sbin"
        return environment
    }
}

/// Finds the engine's main script.
public enum EngineLocator {
    /// Names a script outside the app, for development.
    public static let variable = "TABGANGER_ENGINE"

    /// Returns nil when there is no engine, which means that the app was not put together completely.
    public static func scriptPath(
        environment: [String: String],
        resourceFolder: URL?,
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> String? {
        let bundled = resourceFolder?.appendingPathComponent("engine/dist/main.js").path
        return [environment[variable], bundled].compactMap { $0 }.first { !$0.isEmpty && fileExists($0) }
    }
}
