import Foundation

/// Makes a write to a closed pipe return an error instead of ending the app. Call it once at launch,
/// before the engine starts.
public func ignoreBrokenPipes() {
    signal(SIGPIPE, SIG_IGN)
}

/// One run of the engine: starts the process, sends commands and reads messages until it has ended.
/// An instance can't be started twice.
public final class EngineProcess: @unchecked Sendable {
    public enum Event: Equatable, Sendable {
        case state(EngineState)
        case fatal(FatalMessage)
        case approvalRequest(ApprovalRequest)
        case approvalClosed(ApprovalClosed)
        /// A line for the log file.
        case log(String)
        /// Always the last event.
        case exited(EngineExit)
    }

    public struct Timing: Sendable {
        /// From `shutdown` to SIGTERM. Longer than the engine's own limit of 8 seconds, so that it
        /// can close its browsers and keep fresh logins.
        public var beforeTerminate: TimeInterval = 10
        /// From SIGTERM to SIGKILL.
        public var beforeKill: TimeInterval = 2
        /// Replaces the limit of every command.
        public var command: TimeInterval?

        public init() {}
    }

    private struct Pending {
        let continuation: CheckedContinuation<ReplyResult, Error>
        let timer: DispatchWorkItem
    }

    /// How long to read on after the process has ended. A program the engine started can keep the
    /// pipes open for longer.
    private static let drainLimit: TimeInterval = 1

    private let timing: Timing
    private let callbackQueue: DispatchQueue
    private let onEvent: @Sendable (Event) -> Void

    /// Guards everything below.
    private let queue = DispatchQueue(label: "tabganger.engine")
    /// Writes have their own queue. An engine that hangs with a full pipe blocks a write and must not
    /// block the stop sequence.
    private let writeQueue = DispatchQueue(label: "tabganger.engine.write")

    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let errors = Pipe()
    private var messageReader = LineReader()
    private var logReader = LineReader()

    private var launched = false
    private var acceptsCommands = false
    private var stopRequested = false
    private var escalating = false
    private var lastId = 0
    private var pending: [String: Pending] = [:]
    private var openStreams = 2
    private var fatal: FatalMessage?
    private var status: EngineExit.Status?
    private var exit: EngineExit?
    private var stopWaiters: [CheckedContinuation<EngineExit, Never>] = []
    private var unreadable = 0

    /// Events arrive in order on `callbackQueue`.
    public init(
        nodePath: String,
        scriptPath: String,
        timing: Timing = Timing(),
        callbackQueue: DispatchQueue = .main,
        onEvent: @escaping @Sendable (Event) -> Void
    ) {
        self.timing = timing
        self.callbackQueue = callbackQueue
        self.onEvent = onEvent
        process.executableURL = URL(fileURLWithPath: nodePath)
        // No other argument: the settings and the token travel over stdin, where other programs of
        // the user can't read them.
        process.arguments = [scriptPath]
        process.environment = EngineEnvironment.make(
            nodePath: nodePath, parent: ProcessInfo.processInfo.environment)
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errors
    }

    /// Lines on stdout that were not a message this app can read.
    public var unreadableLines: Int { queue.sync { unreadable } }

    /// Starts the process and sends the settings. Returns when the engine has accepted them.
    @discardableResult
    public func start(_ settings: EngineSettings) async throws -> ReplyResult {
        try queue.sync { try launch() }
        return try await send(.configure(settings))
    }

    /// Sends a command and waits for its reply. Throws an `EngineError`.
    @discardableResult
    public func send(_ command: EngineCommand) async throws -> ReplyResult {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { self.send(command, continuation) }
        }
    }

    /// Asks the engine to shut down and makes sure that it ends. Returns when the process is gone.
    @discardableResult
    public func stop() async -> EngineExit {
        await withCheckedContinuation { continuation in
            queue.async { self.stop(continuation) }
        }
    }

    // Everything below runs on `queue`.

    private func launch() throws {
        guard !launched, !stopRequested else { throw EngineError.notRunning }
        // The process keeps this object alive until it has ended.
        process.terminationHandler = { ended in
            let status: EngineExit.Status = ended.terminationReason == .exit
                ? .code(ended.terminationStatus)
                : .signal(ended.terminationStatus)
            self.queue.async { self.processEnded(status) }
        }
        do {
            try process.run()
        } catch {
            process.terminationHandler = nil
            throw EngineError.launchFailed
        }
        launched = true
        acceptsCommands = true
        forward(output) { self.receiveMessages($0) }
        forward(errors) { self.receiveLog($0) }
    }

    /// Reads on its own thread until the other end is closed. `FileHandle.readabilityHandler` is not
    /// used: closing a pipe while its handler is being removed can crash the process on Linux.
    private func forward(_ pipe: Pipe, to receive: @escaping (Data) -> Void) {
        let file = pipe.fileHandleForReading.fileDescriptor
        Thread.detachNewThread {
            var buffer = [UInt8](repeating: 0, count: 64 * 1024)
            while true {
                let count = read(file, &buffer, buffer.count)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { break }
                let data = Data(buffer[..<count])
                self.queue.async { if self.exit == nil { receive(data) } }
            }
            self.queue.async {
                self.openStreams -= 1
                self.finishIfDone()
            }
        }
    }

    private func send(_ command: EngineCommand, _ continuation: CheckedContinuation<ReplyResult, Error>) {
        guard acceptsCommands else { return continuation.resume(throwing: EngineError.notRunning) }
        lastId += 1
        let id = String(lastId)
        do {
            let line = try command.line(id: id)
            let timer = DispatchWorkItem { [weak self] in self?.answer(id, .failure(.timedOut)) }
            pending[id] = Pending(continuation: continuation, timer: timer)
            queue.asyncAfter(deadline: .now() + (timing.command ?? command.timeout), execute: timer)
            write(line)
        } catch {
            continuation.resume(throwing: error)
        }
    }

    private func answer(_ id: String, _ result: Result<ReplyResult, EngineError>) {
        guard let entry = pending.removeValue(forKey: id) else { return }
        entry.timer.cancel()
        entry.continuation.resume(with: result.mapError { $0 })
    }

    private func failPending() {
        for id in pending.keys { answer(id, .failure(.notRunning)) }
    }

    private func write(_ line: Data) {
        let handle = input.fileHandleForWriting
        writeQueue.async {
            do {
                try handle.write(contentsOf: line)
            } catch {
                self.queue.async { self.inputBroke() }
            }
        }
    }

    private func closeInput() {
        let handle = input.fileHandleForWriting
        writeQueue.async { try? handle.close() }
    }

    /// The engine has gone or is about to. Its exit decides what happens next.
    private func inputBroke() {
        guard exit == nil, acceptsCommands else { return }
        acceptsCommands = false
        failPending()
        closeInput()
        escalate()
    }

    private func receiveMessages(_ data: Data) {
        for output in messageReader.push(data) {
            guard case .line(let line) = output, let event = EngineEvent(line: line) else {
                unreadable += 1
                deliver(.log("The app could not read a message from the engine. It was skipped."))
                continue
            }
            receive(event)
        }
    }

    private func receive(_ event: EngineEvent) {
        switch event {
        case .reply(let reply):
            switch reply.outcome {
            case .success(let result): answer(reply.id, .success(result))
            case .failure(let error):
                answer(reply.id, .failure(.refused(code: error.code, message: error.message)))
            }
        case .state(let state): deliver(.state(state))
        case .fatal(let message):
            fatal = message
            // The engine answers nothing after this.
            acceptsCommands = false
            failPending()
            deliver(.fatal(message))
        case .approvalRequest(let request): deliver(.approvalRequest(request))
        case .approvalClosed(let closed): deliver(.approvalClosed(closed))
        case .unknown:
            deliver(.log("The engine sent a message this version of the app does not know. It was skipped."))
        }
    }

    private func receiveLog(_ data: Data) {
        for output in logReader.push(data) {
            switch output {
            case .line(let line): deliver(.log(line))
            case .tooLong: deliver(.log("A log line over 1 MB was left out."))
            }
        }
    }

    private func deliver(_ event: Event) {
        callbackQueue.async { [onEvent] in onEvent(event) }
    }

    private func stop(_ continuation: CheckedContinuation<EngineExit, Never>) {
        if let exit { return continuation.resume(returning: exit) }
        guard launched else {
            stopRequested = true
            return continuation.resume(returning: EngineExit(status: .code(0), requested: true, fatal: nil))
        }
        stopWaiters.append(continuation)
        guard !stopRequested else { return }
        // An engine that ended by itself before the user chose Stop has still crashed.
        stopRequested = status == nil
        if acceptsCommands {
            acceptsCommands = false
            lastId += 1
            if let line = try? EngineCommand.shutdown.line(id: String(lastId)) { write(line) }
            closeInput()
        }
        escalate()
    }

    private func escalate() {
        guard !escalating else { return }
        escalating = true
        queue.asyncAfter(deadline: .now() + timing.beforeTerminate) { [weak self] in
            guard let self, self.status == nil else { return }
            self.sendSignal(SIGTERM)
            self.queue.asyncAfter(deadline: .now() + self.timing.beforeKill) { [weak self] in
                self?.sendSignal(SIGKILL)
            }
        }
    }

    private func sendSignal(_ signal: Int32) {
        guard status == nil, process.isRunning else { return }
        kill(process.processIdentifier, signal)
    }

    private func processEnded(_ status: EngineExit.Status) {
        self.status = status
        finishIfDone()
        queue.asyncAfter(deadline: .now() + Self.drainLimit) { self.finish() }
    }

    /// The pipes can still hold the last messages when the process has ended.
    private func finishIfDone() {
        if openStreams == 0 { finish() }
    }

    private func finish() {
        guard exit == nil, let status else { return }
        if let rest = logReader.finish() { deliver(.log(rest)) }
        let exit = EngineExit(status: status, requested: stopRequested, fatal: fatal)
        self.exit = exit
        acceptsCommands = false
        failPending()
        closeInput()
        process.terminationHandler = nil
        deliver(.exited(exit))
        stopWaiters.forEach { $0.resume(returning: exit) }
        stopWaiters = []
    }
}
