import AppKit
import Foundation
import Observation

public enum TerminalControlRole: String, Sendable, Equatable {
    case observer
    case controller
}

public enum TerminalConnectionState: Sendable, Equatable {
    case idle
    case detached
    case connecting
    case connected
    case exited(code: Int?, signal: Int?)
    case disconnected(String)
}

public enum TerminalSocketMessage: Sendable, Equatable {
    case data(Data)
    case string(String)
}

public protocol TerminalSocketConnection: AnyObject, Sendable {
    func sendText(_ text: String) async throws
    func receive() async throws -> TerminalSocketMessage
    func close()
}

public typealias TerminalSocketFactory = @Sendable (URLRequest) -> any TerminalSocketConnection

public final class URLSessionTerminalSocket: TerminalSocketConnection, @unchecked Sendable {
    static let maximumMessageBytes = 16 * 1024 * 1024
    private let task: URLSessionWebSocketTask

    public init(task: URLSessionWebSocketTask) {
        self.task = task
        task.maximumMessageSize = Self.maximumMessageBytes
        task.delegate = NoRedirectSessionDelegate.shared
        self.task.resume()
    }

    public func sendText(_ text: String) async throws {
        try await task.send(.string(text))
    }

    public func receive() async throws -> TerminalSocketMessage {
        let message: URLSessionWebSocketTask.Message
        do {
            message = try await task.receive()
        } catch {
            // A server close (including revocation or viewer limits) is final.
            if task.closeCode != .invalid && task.closeCode != .abnormalClosure {
                throw ToolrollClientError.refused("The server closed this terminal connection.")
            }
            throw error
        }
        switch message {
        case .data(let bytes):
            return .data(bytes)
        case .string(let text):
            return .string(text)
        @unknown default:
            return .data(Data())
        }
    }

    public func close() {
        task.cancel(with: .normalClosure, reason: nil)
    }
}

@MainActor
@Observable
public final class LiveTerminalSession {
    public private(set) var terminalId: String?
    public private(set) var taskId: String?
    public private(set) var project: String = ""
    public private(set) var program: String = "shell"
    public private(set) var branch: String = ""
    public private(set) var connectionState: TerminalConnectionState = .idle
    public private(set) var role: TerminalControlRole = .observer
    public private(set) var controller: String?
    public private(set) var viewers: [String] = []
    public private(set) var epoch: Int = 0
    public private(set) var takeoverArmed: Bool = false
    public private(set) var inputFullWarning: Bool = false
    public private(set) var statusNote: String?
    public private(set) var cursorRow: Int = 0
    public private(set) var cursorCol: Int = 0
    public private(set) var cols: Int = 100
    public private(set) var rows: Int = 28
    public private(set) var isAttached: Bool = false
    public private(set) var isRendering: Bool = false
    public private(set) var renderRevision: Int = 0
    public private(set) var lastAttachedAt: Date?

    private var surface: any TerminalSurfaceProtocol
    private var socketConnection: (any TerminalSocketConnection)?
    private var receiveLoop: Task<Void, Never>?
    private var isDemoMode: Bool = false
    private var demoSelfAccount: String = "alex"
    private var demoController: String? = "sam"
    private enum Phase {
        case detached
        case awaitingHello(Data?)
        case streaming(ended: Bool)
    }

    private static let highWater = 1024 * 1024
    private static let lowWater = 256 * 1024
    private var phase = Phase.detached
    private var generation: UInt64 = 0
    private var callbackVersion: UInt64 = 0
    private var backlogged = false
    private var outputSignal: AsyncStream<Void>.Continuation?
    private(set) var isSetup = false
    private var account: String?
    private var wakeObserver: Task<Void, Never>?
    private var retryClient: ToolrollClient?
    private var retryTask: Task<Void, Never>?
    private var retryCount = 0
    @ObservationIgnored var retryDelay: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    var isReconnecting: Bool { retryTask != nil }
    private var inputTask: Task<Void, Never>?
    private var inputQueue: [String] = []
    private var queuedBytes = 0
    private var nextInputTime = ContinuousClock.now
    private var requestedGrid: (cols: Int, rows: Int)?
    private var releasing = false
    private let socketFactory: TerminalSocketFactory

    public init(
        surface: any TerminalSurfaceProtocol = SwiftTermSurface(cols: 100, rows: 28),
        session: URLSession = .shared,
        socketFactory: TerminalSocketFactory? = nil
    ) {
        self.surface = surface
        self.cols = surface.cols
        self.rows = surface.rows
        if let socketFactory {
            self.socketFactory = socketFactory
        } else {
            self.socketFactory = { request in
                URLSessionTerminalSocket(task: session.webSocketTask(with: request))
            }
        }
        bindSurfaceCallbacks()
        syncSurfaceControlState()
    }

    isolated deinit {
        tearDownTransport()
    }

    public var currentSurface: any TerminalSurfaceProtocol {
        surface
    }

    public var rendersDirectly: Bool {
        surface.rendersDirectly
    }

    public var hostView: NSView? {
        guard isAttached && isRendering else { return nil }
        return surface.hostView
    }

    public var isAlternateScreen: Bool {
        guard isAttached && isRendering else { return false }
        return surface.isAlternateScreen
    }

    public var scrollbackCount: Int {
        guard isAttached && isRendering else { return 0 }
        return surface.scrollbackCount
    }

    public var renderLines: [TerminalRenderLine] {
        _ = renderRevision
        guard isAttached && isRendering else { return [] }
        return surface.snapshotLines(includeScrollback: true)
    }

    public func plainText() -> String {
        _ = renderRevision
        guard isAttached && isRendering else { return "" }
        return surface.plainText()
    }

    public func applyTheme(_ theme: TerminalSurfaceTheme) {
        surface.applyTheme(theme)
    }

    public func showFindBar() {
        surface.showFindBar()
    }

    public var isControlling: Bool {
        role == .controller
    }

    public var isExited: Bool {
        if case .exited = connectionState { return true }
        return false
    }

    public var isLive: Bool {
        terminalId != nil && !isExited
    }

    public var otherViewersCount: Int {
        max(0, viewers.count - (controller == nil ? 0 : 1))
    }

    public var requiresTakeoverConfirm: Bool {
        role == .observer && controller != nil && !(controller?.isEmpty ?? true)
    }

    public func replaceSurface(_ nextSurface: any TerminalSurfaceProtocol) {
        guard !isSetup else { return }
        invalidateInput()
        surface.setOutputBacklogHandler(highWater: Self.highWater, lowWater: Self.lowWater, nil)
        surface.onUserInput = nil
        surface.onBlockedObserverInput = nil
        surface.onProtocolResponse = nil
        surface.onResizeRequest = nil
        surface.isControlling = false
        surface.suspendRendering()
        surface = nextSurface
        cols = nextSurface.cols
        rows = nextSurface.rows
        bindSurfaceCallbacks()
        if isAttached && isRendering {
            surface.resumeRendering()
            observeBacklog()
            outputSignal?.yield()
            syncSurfaceControlState()
            syncSurface()
        } else {
            surface.suspendRendering()
            syncSurfaceControlState()
            cursorRow = 0
            cursorCol = 0
            renderRevision += 1
        }
    }

    private func configureMetadata(
        terminalId: String,
        taskId: String?,
        project: String = "",
        program: String,
        branch: String
    ) {
        self.terminalId = terminalId
        self.taskId = taskId
        self.project = project
        self.program = program
        self.branch = branch
    }

    public func attach(
        client: ToolrollClient,
        terminalId: String,
        taskId: String?,
        project: String = "",
        program: String,
        branch: String
    ) async {
        tearDownTransport()
        let attempt = generation
        isAttached = false
        isRendering = false
        surface.suspendRendering()
        connectionState = .connecting
        configureMetadata(terminalId: terminalId, taskId: taskId, project: project, program: program, branch: branch)
        do {
            let admission = try await client.terminalAdmission(terminalId)
            guard generation == attempt else { return }
            try Task.checkCancellation()
            attach(request: admission.request, terminalId: terminalId, taskId: taskId,
                   project: project, program: program, branch: branch, client: client, setup: admission.setup, account: admission.account)
        } catch {
            guard generation == attempt else { return }
            disconnected(error)
        }
    }

    func attach(
        request: URLRequest,
        terminalId: String,
        taskId: String?,
        project: String = "",
        program: String,
        branch: String
    ) {
        attach(request: request, terminalId: terminalId, taskId: taskId, project: project,
               program: program, branch: branch, client: nil, setup: false, account: nil)
    }

    func attach(
        request: URLRequest, terminalId: String, taskId: String?, project: String,
        program: String, branch: String, client: ToolrollClient?, setup: Bool, account: String?
    ) {
        tearDownTransport()
        if setup && !(surface is SwiftTermSurface) {
            surface.suspendRendering()
            surface = SwiftTermSurface(cols: 100, rows: 28)
        }
        configureMetadata(terminalId: terminalId, taskId: taskId, project: project, program: program, branch: branch)
        isDemoMode = false
        self.account = account
        isSetup = setup
        retryClient = setup ? nil : client
        retryCount = 0
        open(request)
    }

    private func open(_ request: URLRequest) {
        connectionState = .connecting
        guard let id = terminalId, request.url?.path == "/term/\(id)/socket" else {
            disconnected(ToolrollClientError.refused("This connection belongs to another terminal."))
            return
        }
        phase = .awaitingHello(nil)
        isAttached = true
        isRendering = true
        lastAttachedAt = Date()
        statusNote = nil
        inputFullWarning = false
        surface.resumeRendering()
        surface.clear()
        syncSurface()
        bindSurfaceCallbacks()
        syncSurfaceControlState()

        let (signal, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        outputSignal = continuation
        observeBacklog()
        let attempt = generation
        let conn = socketFactory(request)
        socketConnection = conn
        if retryClient != nil {
            // A sleeping Mac can lose its route without a socket error. Discard
            // the old lease and any partial paste before reattaching by ID.
            let wakes = NSWorkspace.shared.notificationCenter.notifications(named: NSWorkspace.didWakeNotification)
            wakeObserver = Task { [weak self] in
                for await _ in wakes.map({ _ in () }) {
                    guard !Task.isCancelled, self?.generation == attempt else { return }
                    self?.reconnectAfterWake()
                    return
                }
            }
        }
        receiveLoop = Task { [weak self] in
            var notifications = signal.makeAsyncIterator()
            var pending: TerminalSocketMessage?
            do {
                while !Task.isCancelled, self?.generation == attempt {
                    // Check before requesting another frame AND after an in-flight
                    // receive. A view can unmount while the socket is idle.
                    if self?.canDrainOutput != true {
                        guard await notifications.next() != nil else { break }
                    } else if let message = pending {
                        pending = nil
                        try self?.consume(message)
                    } else {
                        pending = try await conn.receive()
                    }
                }
            } catch {
                guard !Task.isCancelled, self?.generation == attempt else { return }
                self?.disconnected(error)
            }
        }
    }

    private func observeBacklog() {
        backlogged = false
        let signal = outputSignal
        surface.setOutputBacklogHandler(highWater: Self.highWater, lowWater: Self.lowWater) { _ in
            // Callbacks may race across parser threads. Read the actual count on
            // the main actor rather than trusting an out-of-order transition.
            signal?.yield()
        }
    }

    private var canDrainOutput: Bool {
        guard surface.isReadyForOutput else { return false }
        let bytes = surface.pendingOutputByteCount
        backlogged = backlogged ? bytes > Self.lowWater : bytes >= Self.highWater
        return !backlogged
    }

    func reconnectAfterWake() {
        guard retryClient != nil, isAttached, !isExited else { return }
        disconnected(URLError(.networkConnectionLost))
    }

    private func disconnected(_ error: Error) {
        if isExited {
            finishOutput(code: nil, signal: nil)
            return
        }
        if connectionState == .connected, let lastAttachedAt, Date().timeIntervalSince(lastAttachedAt) >= 30 {
            retryCount = 0
        }
        let client = retryClient
        tearDownTransport()
        isAttached = false
        isRendering = false
        surface.suspendRendering()
        connectionState = .disconnected(error.localizedDescription)
        guard let client, let id = terminalId, retryCount < 5,
              let network = error as? URLError,
              [.networkConnectionLost, .notConnectedToInternet, .timedOut, .cannotConnectToHost,
               .cannotFindHost, .dnsLookupFailed].contains(network.code) else { return }

        let attempt = generation
        let delay = Duration.seconds(1 << retryCount)
        retryCount += 1
        let sleep = retryDelay
        retryTask = Task { [weak self] in
            do {
                try await sleep(delay)
                try Task.checkCancellation()
                let admission = try await client.terminalAdmission(id)
                guard let self, !Task.isCancelled, generation == attempt, terminalId == id else { return }
                guard !admission.setup, admission.account == account else { throw TerminalSessionStoreError.staleSession }
                retryTask = nil
                retryClient = client
                open(admission.request)
            } catch {
                guard let self, !Task.isCancelled, generation == attempt else { return }
                retryTask = nil
                connectionState = .disconnected(error.localizedDescription)
            }
        }
    }

    public func attachDemo(
        terminalId: String? = nil,
        taskId: String?,
        project: String = "",
        program: String,
        branch: String,
        controller: String? = "sam",
        me: String = "alex"
    ) {
        tearDownTransport()
        surface.resumeRendering()
        bindSurfaceCallbacks()
        surface.clear()
        self.isDemoMode = true
        self.demoSelfAccount = me
        self.demoController = controller
        self.terminalId = terminalId ?? "demo-term-\(taskId ?? program)"
        self.taskId = taskId
        self.project = project
        self.program = program
        self.branch = branch
        self.isAttached = true
        self.isRendering = true
        self.lastAttachedAt = Date()
        self.isSetup = false
        account = nil
        phase = .streaming(ended: false)
        self.connectionState = .connected
        self.role = (controller == me) ? .controller : .observer
        self.controller = controller
        self.viewers = controller == nil ? [me] : Array(Set([me, controller!])).sorted()
        self.epoch = max(1, epoch)
        self.takeoverArmed = false
        self.inputFullWarning = false
        self.statusNote = nil
        self.syncSurfaceControlState()

        let banner = """
        \u{1B}[2mtoolroll central live terminal · \(program) on \(branch)\u{1B}[0m\r\n\
        \u{1B}[32m✓\u{1B}[0m npm run typecheck  \u{1B}[2m(1.8s)\u{1B}[0m\r\n\
        \u{1B}[32m✓\u{1B}[0m vitest src/multiplayer-handoff.test.ts  \u{1B}[2m(4/4 passed)\u{1B}[0m\r\n\
        \u{1B}[34m●\u{1B}[0m watching candidate checks · lease owned by \(controller ?? "idle")\r\n\
        \u{1B}[1m$\u{1B}[0m
        """
        feedBytes(Data(banner.utf8))
    }

    public func reattachDemo() {
        guard isDemoMode, let id = terminalId else { return }
        attachDemo(
            terminalId: id,
            taskId: taskId,
            project: project,
            program: program,
            branch: branch,
            controller: demoController,
            me: demoSelfAccount
        )
    }

    public func detach() {
        tearDownTransport()
        isAttached = false
        isRendering = false
        takeoverArmed = false
        inputFullWarning = false
        surface.clear()
        surface.suspendRendering()
        cursorRow = 0
        cursorCol = 0
        if !isExited && connectionState != .idle {
            connectionState = .detached
        }
        syncSurfaceControlState()
    }

    public func markExited(code: Int?, signal: Int?) {
        if isExited { return }
        finishOutput(code: code, signal: signal)
    }

    private func finishOutput(code: Int?, signal: Int?) {
        tearDownTransport()
        if isAttached && isRendering { surface.finish(code: code, signal: signal) }
        connectionState = .exited(code: code, signal: signal)
        role = .observer
        takeoverArmed = false
        if !isAttached {
            isRendering = false
            surface.suspendRendering()
        }
        syncSurfaceControlState()
    }

    public func disconnect(clearOutput: Bool = false) {
        if !clearOutput {
            detach()
            return
        }
        tearDownTransport()
        isAttached = false
        isRendering = false
        takeoverArmed = false
        inputFullWarning = false
        surface.clear()
        surface.suspendRendering()
        cursorRow = 0
        cursorCol = 0
        terminalId = nil
        taskId = nil
        project = ""
        connectionState = .idle
        role = .observer
        controller = nil
        viewers = []
        statusNote = nil
        syncSurfaceControlState()
    }

    @discardableResult
    public func requestTakeControl() -> Bool {
        guard isAttached, connectionState == .connected, !releasing, isDemoMode || isSetup || epoch > 0 else { return false }
        guard role == .observer else { return true }

        if requiresTakeoverConfirm && !takeoverArmed {
            takeoverArmed = true
            statusNote = "\(controller ?? "Teammate") is controlling — click Confirm Takeover to take control."
            return false
        }

        takeoverArmed = false
        statusNote = nil
        if isDemoMode {
            role = .controller
            controller = demoSelfAccount
            demoController = demoSelfAccount
            epoch += 1
            syncSurfaceControlState()
            feedBytes(Data("\r\n\u{1B}[2m[lease] \(demoSelfAccount) took control\u{1B}[0m\r\n\u{1B}[1m$\u{1B}[0m ".utf8))
            return true
        }
        sendJSON(["t": "take-control"])
        return true
    }

    public func cancelTakeoverArm() {
        takeoverArmed = false
        statusNote = nil
    }

    public func releaseControl() {
        guard isAttached, connectionState == .connected, role == .controller else { return }
        takeoverArmed = false
        if isDemoMode {
            role = .observer
            controller = nil
            demoController = nil
            epoch += 1
            syncSurfaceControlState()
            feedBytes(Data("\r\n\u{1B}[2m[lease] control released (idle)\u{1B}[0m\r\n".utf8))
            return
        }
        guard !isSetup, !releasing else { return }
        releasing = true
        invalidateInput()
        syncSurfaceControlState()
        sendJSON(["t": "release-control"])
    }

    // Direct callers cannot attest to a user event. Only the bound surface
    // callback is an input source for a real terminal.
    func sendInput(_ text: String) {
        if isDemoMode, isAttached, isControlling { handleDemoInput(text) }
    }

    func sendProtocolResponse(_ text: String) {}

    private var canType: Bool {
        isAttached && isRendering && connectionState == .connected && isControlling
            && !releasing && surface.isReadyForOutput && surface.hasInputFocus
    }

    private func userInput(_ text: String) {
        guard !text.isEmpty, canType else { return }
        if isDemoMode { handleDemoInput(text); return }
        guard let conn = socketConnection, let id = terminalId else { return }
        let count = text.utf8.count
        guard count <= Self.highWater - queuedBytes else {
            statusNote = "Too much input. Paste a smaller selection."
            return
        }
        inputFullWarning = false
        statusNote = nil
        queuedBytes += count
        inputQueue.append(text)
        guard inputTask == nil else { return }
        let version = callbackVersion
        let lease = epoch
        inputTask = Task { [weak self] in
            guard let self else { return }
            defer {
                if version == callbackVersion {
                    inputQueue.removeAll()
                    queuedBytes = 0
                    inputTask = nil
                }
            }
            do {
                // A canceled task may first run after the new owner typed.
                // Never remove a value from another lease's queue.
                while !Task.isCancelled, version == callbackVersion, !inputQueue.isEmpty {
                    let value = inputQueue.removeFirst()
                    for chunk in Self.inputChunks(value) {
                        // Leave headroom under the server's 256 KiB token bucket.
                        let earliest = nextInputTime.advanced(by: .milliseconds(-500))
                        if earliest > .now { try await Task.sleep(until: earliest, clock: .continuous) }
                        guard !Task.isCancelled, version == callbackVersion, epoch == lease,
                              terminalId == id, socketConnection === conn, canType else { return }
                        let data = try JSONSerialization.data(withJSONObject: ["t": "in", "d": chunk])
                        guard data.count <= 64 * 1024 else { throw URLError(.dataLengthExceedsMaximum) }
                        try await conn.sendText(String(decoding: data, as: UTF8.self))
                        guard !Task.isCancelled, version == callbackVersion else { return }
                        let bytes = chunk.utf8.count
                        queuedBytes -= bytes
                        nextInputTime = max(.now, nextInputTime).advanced(by: .seconds(Double(bytes) / 262_144))
                    }
                }
            } catch {
                guard !Task.isCancelled, version == callbackVersion else { return }
                disconnected(error)
            }
        }
    }

    private static func inputChunks(_ text: String) -> [String] {
        // Six bytes per byte is the worst JSON escape. Keep the opening and
        // closing bracketed-paste markers intact even at the split boundary.
        let limit = 10 * 1024
        guard text.utf8.count > limit else { return [text] }
        var rest = text[...]
        var chunks: [String] = []
        while rest.utf8.count > limit {
            var end = rest.utf8.index(rest.startIndex, offsetBy: limit)
            while rest.utf8[end] & 0xc0 == 0x80 { end = rest.utf8.index(before: end) }
            if rest.utf8.distance(from: end, to: rest.endIndex) < 6 && rest.hasSuffix("\u{1b}[201~") {
                end = rest.utf8.index(rest.endIndex, offsetBy: -6)
            }
            chunks.append(String(rest[..<end]))
            rest = rest[end...]
        }
        chunks.append(String(rest))
        return chunks
    }

    private func noteBlockedObserverInput() {
        guard isAttached, connectionState == .connected, role != .controller else { return }
        if requiresTakeoverConfirm {
            statusNote = "Observing \(controller ?? "teammate") — click Take Over to type."
        } else {
            statusNote = "Observing — click Take Control to type."
        }
    }

    private func syncSurfaceControlState() {
        surface.isControlling = isAttached && isRendering && connectionState == .connected && isControlling && !releasing
    }

    public func resize(cols: Int, rows: Int) {
        updateGrid(cols: cols, rows: rows, fromSurface: false)
    }

    private func updateGrid(cols newCols: Int, rows newRows: Int, fromSurface: Bool) {
        let c = min(500, max(2, newCols))
        let r = min(200, max(1, newRows))
        requestedGrid = (c, r)
        guard c != cols || r != rows else { return }
        cols = c
        rows = r
        guard isAttached && isRendering else { return }
        if !fromSurface {
            surface.resize(cols: c, rows: r)
            syncSurface()
        }
        if isControlling && !isDemoMode && !releasing {
            sendJSON(["t": "resize", "cols": c, "rows": r])
        }
    }

    private struct Frame: Decodable {
        let t: String
        let cols, rows: Int?
        let program: String?
        let ended: Bool?
        let role, controller: String?
        let viewers: [String]?
        let epoch, code, signal: Int?
    }

    private func consume(_ message: TerminalSocketMessage) throws {
        let invalid = ToolrollClientError.refused("Invalid terminal message.")
        switch message {
        case .data(let bytes):
            guard bytes.count <= URLSessionTerminalSocket.maximumMessageBytes else { throw invalid }
            switch phase {
            case .awaitingHello(nil) where !isSetup:
                phase = .awaitingHello(bytes)
            case .streaming:
                feedBytes(bytes)
            default:
                throw invalid
            }
        case .string(let text):
            guard let frame = try? JSONDecoder().decode(Frame.self, from: Data(text.utf8)) else { throw invalid }
            switch (phase, frame.t) {
            case (.awaitingHello(let snapshot), "hello"):
                guard let c = frame.cols, (2...500).contains(c),
                      let r = frame.rows, (1...200).contains(r),
                      let ended = frame.ended, let name = frame.program, !name.isEmpty else { throw invalid }
                if !isSetup { program = name }
                cols = c
                rows = r
                surface.resize(cols: c, rows: r)
                if let snapshot, !snapshot.isEmpty { surface.receiveReplay(snapshot) }
                syncSurface()
                phase = .streaming(ended: ended)
                // Even an ended hello may precede held output. The server sends
                // the real exit code/signal after those bytes.
                connectionState = ended ? .exited(code: nil, signal: nil) : .connected
                if isSetup && !ended {
                    // attachOnce grants the only viewer input, with no control broadcast.
                    invalidateInput()
                    bindSurfaceCallbacks()
                    role = .controller
                    syncSurfaceControlState()
                    sendCurrentGrid()
                }
            case (.streaming(false), "control") where !isSetup:
                // Only an explicit null means an idle terminal. A missing
                // controller must never bypass takeover confirmation.
                if frame.controller == nil {
                    let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
                    guard object?["controller"] is NSNull else { throw invalid }
                }
                try applyLease(frame)
            case (.streaming, "exit"):
                finishOutput(code: frame.code, signal: frame.signal)
            case (.streaming(false), "input-full"):
                invalidateInput()
                bindSurfaceCallbacks()
                inputFullWarning = true
                statusNote = "Terminal input is full. Check what arrived before typing again."
            default:
                throw invalid
            }
        }
    }

    private func applyLease(_ frame: Frame) throws {
        guard let next = frame.role.flatMap(TerminalControlRole.init(rawValue:)),
              let version = frame.epoch, version > 0, let viewers = frame.viewers,
              (1...4).contains(viewers.count), !viewers.contains(""),
              next != .controller || frame.controller != nil,
              next != .controller || account == nil || account == frame.controller,
              frame.controller.map({ viewers.contains($0) }) ?? true else {
            throw ToolrollClientError.refused("Invalid terminal control message.")
        }
        guard isDemoMode || version > epoch else {
            guard version == epoch, next == role, controller == frame.controller else {
                throw ToolrollClientError.refused("Terminal control changed unexpectedly.")
            }
            self.viewers = viewers
            return
        }
        let previous = role
        surface.isControlling = false
        invalidateInput()
        releasing = false
        takeoverArmed = false
        controller = frame.controller
        self.viewers = viewers
        epoch = version
        role = next
        bindSurfaceCallbacks()
        syncSurfaceControlState()
        statusNote = nil
        if previous == .controller, next == .observer, let controller {
            statusNote = "\(controller) took control."
        }
        if next == .controller && !isDemoMode { sendCurrentGrid() }
    }

    private func sendCurrentGrid() {
        if let grid = requestedGrid, grid.cols != cols || grid.rows != rows {
            resize(cols: grid.cols, rows: grid.rows)
        } else {
            sendJSON(["t": "resize", "cols": cols, "rows": rows])
        }
    }

    func applyControlFrame(text: String) {
        guard isAttached, !isExited else { return }
        do { try consume(.string(text)) } catch { disconnected(error) }
    }

    func feedBytes(_ data: Data) {
        guard case .streaming = phase, isAttached && isRendering, !data.isEmpty else { return }
        surface.feed(data)
        syncSurface()
    }

    private func bindSurfaceCallbacks() {
        let version = callbackVersion
        surface.onUserInput = { [weak self] text in
            guard let self, callbackVersion == version else { return }
            userInput(text)
        }
        surface.onBlockedObserverInput = { [weak self] in
            guard let self, callbackVersion == version else { return }
            noteBlockedObserverInput()
        }
        surface.onProtocolResponse = nil
        surface.onResizeRequest = { [weak self] newCols, newRows in
            guard let self, callbackVersion == version else { return }
            updateGrid(cols: newCols, rows: newRows, fromSurface: true)
        }
    }

    private func syncSurface() {
        cursorRow = surface.cursorRow
        cursorCol = surface.cursorCol
        renderRevision += 1
    }

    func movedToPane() {
        surface.isControlling = false
        invalidateInput()
        takeoverArmed = false
        bindSurfaceCallbacks()
        syncSurfaceControlState()
    }

    private func invalidateInput() {
        callbackVersion &+= 1
        inputTask?.cancel()
        inputTask = nil
        inputQueue.removeAll()
        queuedBytes = 0
    }

    private func tearDownTransport() {
        generation &+= 1
        invalidateInput()
        outputSignal?.finish()
        outputSignal = nil
        surface.setOutputBacklogHandler(highWater: Self.highWater, lowWater: Self.lowWater, nil)
        wakeObserver?.cancel()
        wakeObserver = nil
        receiveLoop?.cancel()
        receiveLoop = nil
        retryTask?.cancel()
        retryTask = nil
        retryClient = nil
        socketConnection?.close()
        socketConnection = nil
        phase = .detached
        role = .observer
        controller = nil
        viewers = []
        epoch = 0
        releasing = false
        takeoverArmed = false
        surface.isControlling = false
        nextInputTime = .now
    }

    private func sendJSON(_ payload: [String: Any]) {
        guard let conn = socketConnection,
              let data = try? JSONSerialization.data(withJSONObject: payload)
        else { return }
        let attempt = generation
        let version = callbackVersion
        let lease = epoch
        let type = payload["t"] as? String
        let text = String(decoding: data, as: UTF8.self)
        Task { [weak self] in
            guard let self, generation == attempt, epoch == lease, socketConnection === conn,
                  connectionState == .connected, !releasing || type == "release-control",
                  version == callbackVersion || type == "release-control" else { return }
            do {
                try await conn.sendText(text)
            } catch {
                guard generation == attempt, epoch == lease else { return }
                disconnected(error)
            }
        }
    }

    private func handleDemoInput(_ text: String) {
        if text == "\r" || text == "\n" {
            feedBytes(Data("\r\n\u{1B}[2m(demo terminal — connect a workspace to run real remote commands)\u{1B}[0m\r\n\u{1B}[1m$\u{1B}[0m ".utf8))
        } else if text == "\u{7F}" {
            feedBytes(Data("\u{08} \u{08}".utf8))
        } else {
            feedBytes(Data(text.utf8))
        }
    }
}
