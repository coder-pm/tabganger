import Foundation

public enum EngineStatus: Equatable, Sendable {
    case stopped
    /// Also the wait before a restart after a crash.
    case starting
    case running
    case stopping
    case failed(EngineFailure)
}

/// Why the engine does not run although the user wants it to.
public enum EngineFailure: Error, Equatable, Sendable, LocalizedError {
    /// The app was put together without its engine.
    case engineMissing
    case nodeMissing
    case nodeTooOld(path: String, version: NodeVersion)
    /// The engine gave up. The code is nil when it gave no reason.
    case engineRefused(code: FatalCode?, message: String)
    case crashedTooOften
    case tokenUnavailable

    public var errorDescription: String? {
        switch self {
        case .engineMissing:
            return "This copy of \(AppInfo.name) is incomplete, because its engine is missing. Build it again with scripts/make-app.sh."
        case .nodeMissing:
            return "\(AppInfo.name) needs Node.js \(AppInfo.minimumNodeMajor) or later and could not find it. Install Node.js, then choose Check again."
        case .nodeTooOld(let path, let version):
            return "\(AppInfo.name) needs Node.js \(AppInfo.minimumNodeMajor) or later. The one at \(path) is version \(version). Install a newer one, then choose Check again."
        case .engineRefused(_, let message):
            return message
        case .crashedTooOften:
            return "The engine crashed several times in a row. Choose Start to try again."
        case .tokenUnavailable:
            return "\(AppInfo.name) could not read or save its token in the Keychain. Allow access, then choose Start."
        }
    }
}

/// Keeps the engine in the state the user asked for: finds Node, starts the engine, restarts it after
/// a crash and stops it.
@MainActor
public final class EngineSupervisor {
    public struct Options: Sendable {
        /// The engine's main script. Nil when there is none.
        public var scriptPath: String?
        /// Nil for the engine's own default, which is `AppInfo.dataFolder`.
        public var dataFolder: String?
        /// Start the browser download as soon as the engine reports that the browser is missing.
        public var downloadsMissingBrowser = true
        public var timing = EngineProcess.Timing()

        public init(scriptPath: String?, dataFolder: String? = nil) {
            self.scriptPath = scriptPath
            self.dataFolder = dataFolder
        }
    }

    private enum AfterStop {
        case fail(EngineFailure)
        case restart
    }

    public private(set) var status: EngineStatus = .stopped {
        didSet {
            guard status != oldValue else { return }
            answerWaiters()
            onChange?()
        }
    }

    /// The last state the engine sent. It stays after the engine has stopped.
    public private(set) var lastState: EngineState?

    /// The questions the user has not answered, oldest first. They hold what a form would send, so an
    /// entry goes away with its answer or its end.
    public private(set) var approvals: [ApprovalRequest] = []

    /// What the menu bar shows now.
    public var model: AppModel {
        AppModel(status: status, state: lastState, lastProfiles: settings.lastProfiles)
    }

    /// The profiles of the last state, also of one from an earlier launch.
    public var profiles: [KnownProfile] { settings.lastProfiles }

    /// Something above or a setting changed.
    public var onChange: (() -> Void)?
    /// A line for the log file.
    public var onLog: ((String) -> Void)?

    private let options: Options
    private let settings: SettingsStore
    private let tokens: TokenStore
    private let locateNode: @Sendable (_ savedPath: String?) -> NodeLookup
    private let checkNode: @Sendable (_ path: String) -> NodeLookup
    private let sleep: @Sendable (TimeInterval) async -> Void
    private var policy: RestartPolicy

    private var process: EngineProcess?
    /// Goes up with every start and stop, so that an older start notices that it is out of date.
    private var run = 0
    private var afterStop: AfterStop?
    private var askedForBrowser = false
    private var waiters: [CheckedContinuation<Void, Error>] = []
    /// Answered questions that the engine still lists.
    private var answered: Set<String> = []

    public init(
        options: Options,
        settings: SettingsStore,
        tokens: TokenStore,
        policy: RestartPolicy = RestartPolicy(),
        locateNode: @escaping @Sendable (_ savedPath: String?) -> NodeLookup = {
            NodeLocator().locate(savedPath: $0)
        },
        checkNode: @escaping @Sendable (_ path: String) -> NodeLookup = { NodeLocator().check($0) },
        sleep: @escaping @Sendable (TimeInterval) async -> Void = {
            try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000))
        }
    ) {
        self.options = options
        self.settings = settings
        self.tokens = tokens
        self.policy = policy
        self.locateNode = locateNode
        self.checkNode = checkNode
        self.sleep = sleep
    }

    /// Call when the app opens. Starts the engine unless the user chose Stop last time.
    public func appDidLaunch() {
        if !settings.stoppedByUser { start() }
    }

    /// The user chose Start or Check again.
    public func start() {
        switch status {
        case .stopped, .failed: break
        case .starting, .running, .stopping: return
        }
        settings.stoppedByUser = false
        policy.reset()
        begin(after: 0)
    }

    /// The user chose Stop. The next launch of the app does not start the engine.
    public func stop() async {
        settings.stoppedByUser = true
        await end()
    }

    /// The app is about to quit. Returns when no engine is left.
    public func quit() async {
        await end()
    }

    @discardableResult
    public func send(_ command: EngineCommand) async throws -> ReplyResult {
        guard status == .running, let process else { throw EngineError.notRunning }
        return try await process.send(command)
    }

    /// Opens the browser of a profile. Starts the engine first if it is stopped.
    public func openBrowser(profileId: String) async throws {
        try await waitUntilRunning()
        try await send(.openProfile(id: profileId))
    }

    // Questions

    /// The user's answer. Does nothing when the question is no longer open.
    public func answerApproval(_ requestId: String, allow: Bool) async throws {
        guard approvals.contains(where: { $0.requestId == requestId }) else { return }
        approvals.removeAll { $0.requestId == requestId }
        answered.insert(requestId)
        onChange?()
        do {
            try await send(.resolveApproval(requestId: requestId, allow: allow))
        } catch EngineError.refused(.approvalNotFound, _) where !allow {
            // It ended in the same moment. Nothing happens, as the user wants.
        }
    }

    // Settings. Each throws an error with a text for the user and changes nothing in that case.

    public func changePort(_ port: Int) async throws {
        guard AppInfo.portRange.contains(port) else { throw SettingError.portInvalid }
        try await apply(SettingsUpdate(port: port), field: "port") { settings.port = port }
    }

    /// Nil for no default profile.
    public func setDefaultProfile(_ profileId: String?) async throws {
        let value = profileId.map { SettingsUpdate.DefaultProfile.profile(id: $0) } ?? .cleared
        try await apply(SettingsUpdate(defaultProfile: value), field: "defaultProfile") {
            settings.defaultProfile = profileId
        }
    }

    /// Nil for the default folder.
    public func setCaptureDir(_ path: String?) async throws {
        let folder = path ?? AppInfo.defaultCaptureFolder.path
        try await apply(SettingsUpdate(captureDir: folder), field: "captureDir") { settings.captureDir = path }
    }

    /// Makes a new token. The old one stops working at once. After `SettingError.tokenNotApplied` the new
    /// token is stored and counts from the next start of the engine.
    public func regenerateToken() async throws {
        let token = APIToken.generate()
        try tokens.write(token)
        do {
            try await apply(SettingsUpdate(token: token), field: "token") {}
        } catch EngineError.notRunning {
            // The engine ended. The next one reads the new token.
        } catch {
            onLog?("The engine did not take the new token. \(error.localizedDescription)")
            throw SettingError.tokenNotApplied
        }
    }

    public func setAskBeforeSubmit(profileId: String, to asks: Bool) async throws {
        try await send(.updateProfile(id: profileId, askBeforeSubmit: asks))
    }

    /// The user picked a Node by hand. The next start tries it before all others.
    public func chooseNode(at path: String) async throws {
        let lookup = await inBackground { [checkNode] in checkNode(path) }
        switch lookup {
        case .found: settings.nodePath = path
        case .tooOld(_, let version): throw SettingError.nodeTooOld(version)
        case .missing: throw SettingError.notNode(path: path)
        }
        onChange?()
    }

    /// Saves a setting when the running engine has accepted it, or at once when none runs.
    private func apply(_ update: SettingsUpdate, field: String, save: () -> Void) async throws {
        // The engine that is starting may already have the old settings.
        if status == .starting { try? await waitUntilRunning() }
        if status == .running {
            let result = try await send(.updateSettings(update))
            // A later change of this setting is the one in use. Its own reply saves it.
            if result.replaced?.contains(field) == true { return }
        }
        save()
        onChange?()
    }

    // Starting

    private func begin(after wait: TimeInterval) {
        run += 1
        status = .starting
        Task { [run] in
            if wait > 0 { await sleep(wait) }
            await launch(run)
        }
    }

    private func launch(_ run: Int) async {
        guard run == self.run else { return }
        guard let scriptPath = options.scriptPath else {
            status = .failed(.engineMissing)
            return
        }
        let lookup = await findNode()
        guard run == self.run else { return }

        let nodePath: String
        switch lookup {
        case .found(let path, _): nodePath = path
        case .tooOld(let path, let version):
            status = .failed(.nodeTooOld(path: path, version: version))
            return
        case .missing:
            status = .failed(.nodeMissing)
            return
        }
        settings.nodePath = nodePath

        let token: APIToken
        do {
            token = try readOrCreateToken()
        } catch {
            onLog?("The token could not be read or saved. \(error.localizedDescription)")
            status = .failed(.tokenUnavailable)
            return
        }

        askedForBrowser = false
        let process = EngineProcess(
            nodePath: nodePath,
            scriptPath: scriptPath,
            timing: options.timing
        ) { [weak self] event in
            // Events are delivered on the main queue.
            MainActor.assumeIsolated { self?.receive(event, run) }
        }
        self.process = process
        do {
            try await configure(process, token)
        } catch {
            guard process === self.process, status == .starting else { return }
            await startFailed(error, process)
        }
    }

    private func configure(_ process: EngineProcess, _ token: APIToken) async throws {
        var values = EngineSettings(
            token: token, port: settings.port, dataDir: options.dataFolder,
            captureDir: settings.captureDir, defaultProfile: settings.defaultProfile)
        do {
            try await process.start(values)
        } catch EngineError.refused(.badRequest, _) where values.defaultProfile != nil {
            // The profile may be gone since the last run. It must not keep the engine from starting.
            values.defaultProfile = nil
            try await process.send(.configure(values))
            settings.defaultProfile = nil
            onLog?("The default profile no longer exists. The setting was cleared.")
        }
    }

    private func findNode() async -> NodeLookup {
        let savedPath = settings.nodePath
        return await inBackground { [locateNode] in locateNode(savedPath) }
    }

    private func inBackground(_ work: @escaping @Sendable () -> NodeLookup) async -> NodeLookup {
        await withCheckedContinuation { continuation in
            DispatchQueue.global().async { continuation.resume(returning: work()) }
        }
    }

    private func readOrCreateToken() throws -> APIToken {
        if let token = try tokens.read() { return token }
        let token = APIToken.generate()
        try tokens.write(token)
        return token
    }

    private func startFailed(_ error: Error, _ process: EngineProcess) async {
        switch error as? EngineError {
        case .refused(_, let message):
            afterStop = .fail(.engineRefused(code: nil, message: message))
        case .timedOut:
            afterStop = .restart
        case .launchFailed:
            self.process = nil
            crashed()
            return
        case .notRunning, nil:
            // The exit of the process says why.
            return
        }
        status = .stopping
        ended(await process.stop(), process)
    }

    // While it runs

    private func receive(_ event: EngineProcess.Event, _ run: Int) {
        if case .log(let line) = event {
            onLog?(line)
            return
        }
        guard run == self.run, let process else { return }
        switch event {
        case .state(let state):
            lastState = state
            remember(state)
            // The engine sends its first state right after it has accepted the settings.
            if status == .starting { status = .running } else { onChange?() }
            downloadBrowserIfMissing(state)
            clearMissingDefaultProfile(state)
        case .approvalRequest(let request):
            approvals.append(request)
            onChange?()
        case .approvalClosed(let closed):
            approvals.removeAll { $0.requestId == closed.requestId }
            onChange?()
        case .exited(let exit): ended(exit, process)
        case .fatal, .log: break
        }
    }

    private func remember(_ state: EngineState) {
        let profiles = state.profiles.filter { $0.status != .deleting }
            .map { KnownProfile(id: $0.id, name: $0.name) }
        if profiles != settings.lastProfiles { settings.lastProfiles = profiles }

        // The engine sends each question before the first state that lists it.
        let open = Set(state.approvals.map(\.requestId))
        answered.formIntersection(open)
        approvals.removeAll { !open.contains($0.requestId) }
        // A question whose own message could not be read. The user must still be able to deny it.
        let known = Set(approvals.map(\.requestId))
        approvals += state.approvals.filter { !known.contains($0.requestId) && !answered.contains($0.requestId) }
    }

    private func clearMissingDefaultProfile(_ state: EngineState) {
        guard let profileId = settings.defaultProfile, !state.profiles.contains(where: { $0.id == profileId })
        else { return }
        settings.defaultProfile = nil
        onChange?()
        Task {
            do {
                try await send(.updateSettings(SettingsUpdate(defaultProfile: .cleared)))
            } catch {
                onLog?("The default profile was not cleared in the engine. \(error.localizedDescription)")
            }
        }
    }

    private func downloadBrowserIfMissing(_ state: EngineState) {
        guard options.downloadsMissingBrowser, !askedForBrowser, status == .running,
            state.browser.status == .missing
        else { return }
        askedForBrowser = true
        Task {
            do {
                try await send(.installBrowser)
            } catch {
                onLog?("The browser download did not start. \(error.localizedDescription)")
            }
        }
    }

    // Ending

    private func end() async {
        afterStop = nil
        guard let process else {
            run += 1
            status = .stopped
            return
        }
        status = .stopping
        ended(await process.stop(), process)
    }

    /// Called from the exit event and after a stop, whichever comes first.
    private func ended(_ exit: EngineExit, _ process: EngineProcess) {
        guard process === self.process else { return }
        self.process = nil
        approvals = []
        answered = []
        let plan = afterStop
        afterStop = nil

        if status == .stopping {
            switch plan {
            case .fail(let failure): status = .failed(failure)
            case .restart: crashed()
            case nil: status = .stopped
            }
            return
        }
        switch exit.outcome {
        case .stopped: status = .stopped
        case .refused(let code, let message): status = .failed(.engineRefused(code: code, message: message))
        case .crashed: crashed()
        }
    }

    private func crashed() {
        switch policy.recordCrash() {
        case .restart(let wait):
            onLog?("The engine ended unexpectedly. The app starts it again in \(Int(wait)) s.")
            begin(after: wait)
        case .giveUp:
            onLog?("The engine ended unexpectedly too often. The app does not start it again.")
            status = .failed(.crashedTooOften)
        }
    }

    // Waiting for a start

    private func waitUntilRunning() async throws {
        switch status {
        case .running: return
        case .stopping: throw EngineError.notRunning
        case .stopped, .failed: start()
        case .starting: break
        }
        try await withCheckedThrowingContinuation { waiters.append($0) }
    }

    private func answerWaiters() {
        let result: Result<Void, Error>
        switch status {
        case .starting: return
        case .running: result = .success(())
        case .failed(let failure): result = .failure(failure)
        case .stopped: result = .failure(EngineError.notRunning)
        // Either the user chose Stop, or a failed start ends here and its reason follows.
        case .stopping: return
        }
        let waiting = waiters
        waiters = []
        waiting.forEach { $0.resume(with: result) }
    }
}
