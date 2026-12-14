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
    private let task: URLSessionWebSocketTask

    public init(task: URLSessionWebSocketTask) {
        self.task = task
        self.task.resume()
    }

    public func sendText(_ text: String) async throws {
        try await task.send(.string(text))
    }

    public func receive() async throws -> TerminalSocketMessage {
        let message = try await task.receive()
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
    private var awaitingFirstFrame: Bool = false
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

    public func configureMetadata(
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
        do {
            let request = try await client.webSocketRequest(terminalId: terminalId)
            attach(
                request: request,
                terminalId: terminalId,
                taskId: taskId,
                project: project,
                program: program,
                branch: branch
            )
        } catch {
            tearDownTransport()
            surface.suspendRendering()
            self.isDemoMode = false
            self.terminalId = terminalId
            self.taskId = taskId
            self.project = project
            self.program = program
            self.branch = branch
            self.isAttached = false
            self.isRendering = false
            self.connectionState = .disconnected(error.localizedDescription)
            self.syncSurfaceControlState()
        }
    }

    public func attach(
        request: URLRequest,
        terminalId: String,
        taskId: String?,
        project: String = "",
        program: String,
        branch: String
    ) {
        tearDownTransport()
        surface.resumeRendering()
        bindSurfaceCallbacks()
        surface.clear()
        cursorRow = 0
        cursorCol = 0
        self.isDemoMode = false
        self.terminalId = terminalId
        self.taskId = taskId
        self.project = project
        self.program = program
        self.branch = branch
        self.isAttached = true
        self.isRendering = true
        self.lastAttachedAt = Date()
        self.awaitingFirstFrame = true
        self.connectionState = .connected
        self.role = .observer
        self.controller = nil
        self.viewers = []
        self.takeoverArmed = false
        self.inputFullWarning = false
        self.statusNote = nil
        self.renderRevision += 1
        self.syncSurfaceControlState()

        let conn = socketFactory(request)
        self.socketConnection = conn
        receiveLoop = Task { [weak self] in
            await self?.runReceiveLoop(conn)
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
        self.awaitingFirstFrame = false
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
        awaitingFirstFrame = false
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
        tearDownTransport()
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
        awaitingFirstFrame = false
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
        guard isAttached, connectionState == .connected else { return false }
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
        sendJSON(["t": "release-control"])
    }

    public func sendInput(_ text: String) {
        guard isAttached, isRendering, connectionState == .connected, !text.isEmpty else { return }
        guard role == .controller else {
            noteBlockedObserverInput()
            return
        }
        if isDemoMode {
            handleDemoInput(text)
            return
        }
        sendJSON(["t": "in", "d": text])
    }

    public func sendProtocolResponse(_ text: String) {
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
        surface.isControlling = isAttached && isRendering && connectionState == .connected && role == .controller
    }

    public func resize(cols newCols: Int, rows newRows: Int) {
        let clampedCols = max(20, newCols)
        let clampedRows = max(6, newRows)
        guard clampedCols != cols || clampedRows != rows else { return }
        cols = clampedCols
        rows = clampedRows
        if isAttached && isRendering {
            surface.resize(cols: clampedCols, rows: clampedRows)
            syncSurface()
        }
        if isAttached && connectionState == .connected && !isDemoMode && role == .controller {
            sendJSON(["t": "resize", "cols": clampedCols, "rows": clampedRows])
        }
    }

    private func resizeFromSurface(cols newCols: Int, rows newRows: Int) {
        let clampedCols = max(20, newCols)
        let clampedRows = max(6, newRows)
        guard clampedCols != cols || clampedRows != rows else { return }
        cols = clampedCols
        rows = clampedRows
        if isAttached && connectionState == .connected && !isDemoMode && role == .controller {
            sendJSON(["t": "resize", "cols": clampedCols, "rows": clampedRows])
        }
    }

    public func applyControlFrame(text: String) {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["t"] as? String
        else { return }

        switch type {
        case "hello":
            if let c = obj["cols"] as? Int, let r = obj["rows"] as? Int {
                if role != .controller {
                    if isAttached && isRendering {
                        surface.resize(cols: c, rows: r)
                        cols = surface.cols
                        rows = surface.rows
                        syncSurface()
                    } else {
                        cols = max(20, c)
                        rows = max(6, r)
                    }
                } else if !isDemoMode {
                    sendJSON(["t": "resize", "cols": cols, "rows": rows])
                }
            }
            if (obj["ended"] as? Bool) == true {
                connectionState = .exited(code: nil, signal: nil)
                syncSurfaceControlState()
            }

        case "control":
            let nextRole = TerminalControlRole(rawValue: obj["role"] as? String ?? "observer") ?? .observer
            let prevRole = role
            role = nextRole
            controller = obj["controller"] as? String
            viewers = obj["viewers"] as? [String] ?? []
            epoch = obj["epoch"] as? Int ?? epoch
            takeoverArmed = false
            syncSurfaceControlState()
            if prevRole == .controller && nextRole == .observer, let nextCtrl = controller {
                statusNote = "\(nextCtrl) took control — you are now observing."
            } else if nextRole == .controller {
                statusNote = nil
                if isAttached && !isDemoMode && !isExited {
                    sendJSON(["t": "resize", "cols": cols, "rows": rows])
                }
            }

        case "exit":
            let code = obj["code"] as? Int
            let sig = obj["signal"] as? Int
            connectionState = .exited(code: code, signal: sig)
            role = .observer
            takeoverArmed = false
            syncSurfaceControlState()

        case "input-full":
            inputFullWarning = true
            statusNote = "Terminal input buffer is full — wait a moment."

        default:
            break
        }
    }

    public func feedBytes(_ data: Data) {
        guard isAttached && isRendering else { return }
        guard !data.isEmpty else { return }
        if awaitingFirstFrame {
            surface.clear()
            awaitingFirstFrame = false
        }
        surface.feed(data)
        syncSurface()
    }

    private func bindSurfaceCallbacks() {
        surface.onUserInput = { [weak self] text in
            self?.sendInput(text)
        }
        surface.onBlockedObserverInput = { [weak self] in
            self?.noteBlockedObserverInput()
        }
        surface.onProtocolResponse = nil
        surface.onResizeRequest = { [weak self] newCols, newRows in
            self?.resizeFromSurface(cols: newCols, rows: newRows)
        }
    }

    private func syncSurface() {
        cursorRow = surface.cursorRow
        cursorCol = surface.cursorCol
        renderRevision += 1
    }

    private func tearDownTransport() {
        receiveLoop?.cancel()
        receiveLoop = nil
        socketConnection?.close()
        socketConnection = nil
    }

    private func sendJSON(_ payload: [String: Any]) {
        guard let conn = socketConnection,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: data, encoding: .utf8)
        else { return }
        Task { [weak self] in
            do {
                try await conn.sendText(text)
            } catch {
                self?.statusNote = "Send failed: \(error.localizedDescription)"
            }
        }
    }

    private func runReceiveLoop(_ conn: any TerminalSocketConnection) async {
        while !Task.isCancelled {
            do {
                let message = try await conn.receive()
                guard !Task.isCancelled, socketConnection === conn else { break }
                switch message {
                case .data(let bytes):
                    feedBytes(bytes)
                case .string(let text):
                    applyControlFrame(text: text)
                }
            } catch {
                if !Task.isCancelled, socketConnection === conn {
                    if case .exited = connectionState {
                    } else if connectionState != .detached {
                        isAttached = false
                        isRendering = false
                        surface.suspendRendering()
                        connectionState = .disconnected(error.localizedDescription)
                        syncSurfaceControlState()
                        statusNote = "Terminal disconnected: \(error.localizedDescription)"
                    }
                }
                break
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
