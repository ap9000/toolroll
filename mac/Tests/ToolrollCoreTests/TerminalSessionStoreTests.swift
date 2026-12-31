import Darwin
import Foundation
import Observation
import Testing
@testable import ToolrollCore

private final class LoopbackHTTPTestServer: @unchecked Sendable {
    private let fd: Int32
    let port: Int
    private let lock = NSLock()
    private var requests: [String] = []
    private var stopped = false
    private let responseText: String

    init(response: String) {
        self.responseText = response
        let s = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        precondition(s >= 0, "socket failed")
        var reuse: Int32 = 1
        setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(s, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        precondition(bindRes == 0 && Darwin.listen(s, 8) == 0, "bind/listen failed")
        var boundAddr = sockaddr_in()
        var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &boundAddr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(s, $0, &addrLen)
            }
        }
        self.fd = s
        self.port = Int(UInt16(bigEndian: boundAddr.sin_port))
        let thread = Thread { [weak self] in
            self?.serve()
        }
        thread.start()
    }

    var receivedRequests: [String] {
        lock.withLock { requests }
    }

    func stop() {
        lock.withLock { stopped = true }
        Darwin.shutdown(fd, SHUT_RDWR)
        Darwin.close(fd)
    }

    private func serve() {
        while true {
            let isStopped = lock.withLock { stopped }
            if isStopped { break }
            let conn = Darwin.accept(fd, nil, nil)
            if conn < 0 { break }
            var timeout = timeval(tv_sec: 2, tv_usec: 0)
            setsockopt(conn, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
            var buf = [UInt8](repeating: 0, count: 8192)
            let n = Darwin.read(conn, &buf, buf.count)
            if n > 0 {
                let raw = String(decoding: buf.prefix(n), as: UTF8.self)
                lock.withLock { requests.append(raw) }
            }
            let replyBytes = Array(responseText.utf8)
            _ = replyBytes.withUnsafeBytes { raw in
                Darwin.write(conn, raw.baseAddress!, replyBytes.count)
            }
            Darwin.close(conn)
        }
    }
}

@Observable
private final class FakeTerminalSocket: TerminalSocketConnection, @unchecked Sendable {
    private let lock = NSLock()
    private var sentTexts: [String] = []
    private var incomingQueue: [Result<TerminalSocketMessage, Error>] = []
    private var waitingContinuation: CheckedContinuation<TerminalSocketMessage, Error>?
    private var closedFlag = false
    private var receives = 0
    private var sendBarrier: CheckedContinuation<Void, Never>?
    private var blockInput = false
    private var textWaiters: [(text: String, seen: AsyncStream<Void>.Continuation)] = []
    private var heldWaiters: [AsyncStream<Void>.Continuation] = []

    var receiveCount: Int { lock.withLock { receives } }

    func sends(_ text: String) async throws {
        let (stream, seen) = AsyncStream<Void>.makeStream()
        lock.withLock {
            if sentTexts.contains(where: { $0.contains(text) }) { seen.yield() } else { textWaiters.append((text, seen)) }
        }
        for await _ in stream { return }
        try Task.checkCancellation()
    }

    func holdsASend() async throws {
        let (stream, seen) = AsyncStream<Void>.makeStream()
        lock.withLock {
            if sendBarrier != nil { seen.yield() } else { heldWaiters.append(seen) }
        }
        for await _ in stream { return }
        try Task.checkCancellation()
    }

    func holdInput() { lock.withLock { blockInput = true } }
    func resumeInput() {
        let barrier = lock.withLock {
            defer { sendBarrier = nil; blockInput = false }
            return sendBarrier
        }
        barrier?.resume()
    }

    func fail(_ error: URLError) {
        let reader = lock.withLock {
            defer { waitingContinuation = nil }
            if waitingContinuation == nil { incomingQueue.append(.failure(error)) }
            return waitingContinuation
        }
        reader?.resume(throwing: error)
    }

    var sent: [String] {
        lock.lock(); defer { lock.unlock() }
        return sentTexts
    }

    var isClosed: Bool {
        lock.lock(); defer { lock.unlock() }
        return closedFlag
    }

    func push(_ message: TerminalSocketMessage) {
        lock.lock()
        if closedFlag {
            lock.unlock()
            return
        }
        if let cont = waitingContinuation {
            waitingContinuation = nil
            lock.unlock()
            cont.resume(returning: message)
        } else {
            incomingQueue.append(.success(message))
            lock.unlock()
        }
    }

    @MainActor func sendText(_ text: String) async throws {
        let closed: Bool = lock.withLock {
            if !closedFlag {
                sentTexts.append(text)
                for waiter in textWaiters where text.contains(waiter.text) { waiter.seen.yield() }
                textWaiters.removeAll { text.contains($0.text) }
            }
            return closedFlag
        }
        if closed { throw CancellationError() }
        if text.contains(#""t":"in""#) {
            await withCheckedContinuation { continuation in
                let wait = lock.withLock {
                    if blockInput {
                        sendBarrier = continuation
                        for waiter in heldWaiters { waiter.yield() }
                        heldWaiters = []
                    }
                    return blockInput
                }
                if !wait { continuation.resume() }
            }
        }
    }

    func receive() async throws -> TerminalSocketMessage {
        try await withCheckedThrowingContinuation { cont in
            let immediate: Result<TerminalSocketMessage, Error>? = lock.withLock {
                receives += 1
                if closedFlag {
                    return .failure(CancellationError())
                }
                if !incomingQueue.isEmpty {
                    return incomingQueue.removeFirst()
                }
                waitingContinuation = cont
                return nil
            }
            if let immediate {
                cont.resume(with: immediate)
            }
        }
    }

    func close() {
        lock.lock()
        closedFlag = true
        let cont = waitingContinuation
        waitingContinuation = nil
        lock.unlock()
        cont?.resume(throwing: CancellationError())
    }
}

@Observable
private final class SocketRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var sockets: [FakeTerminalSocket] = []

    var all: [FakeTerminalSocket] {
        lock.lock(); defer { lock.unlock() }
        return sockets
    }

    func makeFactory() -> TerminalSocketFactory {
        { _ in
            let socket = FakeTerminalSocket()
            self.lock.lock()
            self.sockets.append(socket)
            self.lock.unlock()
            return socket
        }
    }
}

@MainActor
@Observable
private final class SpyTerminalSurface: TerminalSurfaceProtocol {
    private var inner: VT100Emulator
    private(set) var feedCount = 0
    private(set) var clearCount = 0
    private(set) var resizeCount = 0
    var isReadyForOutput = true
    var hasInputFocus = true
    var pendingOutputByteCount = 0
    var backlog: (@Sendable (Bool) -> Void)?
    var onUserInput: ((String) -> Void)?
    var onResizeRequest: ((Int, Int) -> Void)?
    var events: [String] = []
    var replay: Data?
    var pauseAfterFeed = false

    func setOutputBacklogHandler(highWater: Int, lowWater: Int, _ handler: (@Sendable (Bool) -> Void)?) {
        #expect(highWater == 1_048_576 && lowWater == 262_144)
        backlog = handler
    }

    func receiveReplay(_ data: Data) {
        events.append("replay")
        replay = data
    }

    func finish(code: Int?, signal: Int?) { events.append("exit") }

    init(cols: Int = 80, rows: Int = 24) {
        self.inner = VT100Emulator(cols: cols, rows: rows)
    }

    var cols: Int { inner.cols }
    var rows: Int { inner.rows }
    var cursorRow: Int { inner.cursorRow }
    var cursorCol: Int { inner.cursorCol }
    var scrollbackCount: Int { inner.scrollbackCount }

    func feed(_ data: Data) {
        feedCount += 1
        events.append(String(decoding: data, as: UTF8.self))
        inner.feed(data)
        if pauseAfterFeed {
            pendingOutputByteCount = 1_048_576
            backlog?(true)
        }
    }

    func resize(cols: Int, rows: Int) {
        resizeCount += 1
        events.append("grid \(cols)x\(rows)")
        inner.resize(cols: cols, rows: rows)
    }

    func clear() {
        clearCount += 1
        inner.clear()
    }

    func snapshotLines(includeScrollback: Bool) -> [TerminalRenderLine] {
        inner.snapshotLines(includeScrollback: includeScrollback)
    }

    func plainText() -> String {
        inner.plainText()
    }
}

@MainActor
@Observable
private final class HeldRetry {
    var resume: CheckedContinuation<Void, Never>?
}

private let hello = #"{"t":"hello","cols":80,"rows":24,"program":"claude","ended":false}"#
private let granted = #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":1}"#

private func fakeRequest(_ id: String) -> URLRequest {
    URLRequest(url: URL(string: "ws://127.0.0.1:4180/term/\(id)/socket")!)
}

private func makeSummary(
    id: String,
    program: String = "shell",
    project: String = "toolroll",
    branch: String = "main",
    endedAt: String? = nil,
    exitCode: Int? = nil,
    task: String? = nil
) -> TerminalSummary {
    TerminalSummary(
        id: id,
        repo: "/tmp/\(project)",
        project: project,
        program: program,
        branch: branch,
        startedAt: "2026-12-10T20:00:00Z",
        endedAt: endedAt,
        exit: exitCode.map { TermExit(code: $0, signal: nil) },
        cleanup: endedAt == nil ? nil : "clean",
        task: task,
        run: task == nil ? nil : 1
    )
}

@Suite("TerminalSessionStore", .timeLimit(.minutes(1)))
@MainActor
struct TerminalSessionStoreTests {
    private func until(_ condition: () -> Bool, sourceLocation: SourceLocation = #_sourceLocation) async throws {
        while true {
            let (changes, change) = AsyncStream<Void>.makeStream()
            _ = withObservationTracking(condition, onChange: { change.yield() })
            if condition() { return }
            for await _ in changes { break }
            try #require(!Task.isCancelled, sourceLocation: sourceLocation)
        }
    }

    @Test("Wait for mount, replay one large snapshot after the grid, then drain in order before exit")
    func orderedReplay() async throws {
        let surface = SpyTerminalSurface()
        surface.isReadyForOutput = false
        surface.pauseAfterFeed = true
        let sockets = SocketRecorder()
        let session = LiveTerminalSession(surface: surface, socketFactory: sockets.makeFactory())
        session.attach(request: fakeRequest("a"), terminalId: "a", taskId: nil, program: "shell", branch: "")
        let socket = try #require(sockets.all.first)
        let snapshot = Data(String(repeating: "é", count: 8 * 1024 * 1024).utf8)
        socket.push(.data(snapshot))
        socket.push(.string(hello))
        socket.push(.data(Data("one".utf8)))
        socket.push(.data(Data("two".utf8)))
        socket.push(.string(#"{"t":"exit","code":null,"signal":15}"#))
        #expect(socket.receiveCount == 0)
        surface.isReadyForOutput = true
        surface.backlog?(false)
        try await until { surface.feedCount == 1 }
        #expect(surface.events == ["grid 80x24", "replay", "one"])
        #expect(surface.replay == snapshot)
        #expect(socket.receiveCount == 3)
        surface.pauseAfterFeed = false
        surface.pendingOutputByteCount = 262_144
        surface.backlog?(false)
        try await until { session.isExited }
        #expect(session.connectionState == .exited(code: nil, signal: 15))
        #expect(socket.isClosed && socket.sent.isEmpty)
        #expect(surface.events == ["grid 80x24", "replay", "one", "two", "exit"])
        #expect(surface.clearCount == 1)
        #expect(session.isRendering)
    }

    @Test("An ended hello with no snapshot drains held output, and malformed attachments fail closed")
    func endedAndInvalidAttachments() async throws {
        let surface = SpyTerminalSurface()
        let sockets = SocketRecorder()
        let session = LiveTerminalSession(surface: surface, socketFactory: sockets.makeFactory())
        func connect() throws -> FakeTerminalSocket {
            session.attach(request: fakeRequest("a"), terminalId: "a", taskId: nil, program: "shell", branch: "")
            return try #require(sockets.all.last)
        }
        let ended = try connect()
        ended.push(.string(#"{"t":"hello","cols":40,"rows":8,"program":"shell","ended":true}"#))
        ended.push(.data(Data("last".utf8)))
        ended.push(.string(#"{"t":"exit","code":3,"signal":null}"#))
        try await until { ended.isClosed }
        #expect(surface.events == ["grid 40x8", "last", "exit"])
        #expect(session.connectionState == .exited(code: 3, signal: nil))

        for frames: [TerminalSocketMessage] in [
            [.string(granted)], [.string(hello), .string(hello)],
            [.data(Data([1])), .data(Data([2]))],
            [.data(Data(count: 16 * 1024 * 1024 + 1))],
            [.string(hello), .string(#"{"t":"control","role":"controller","controller":"alex"}"#)],
            [.string(hello), .string(#"{"t":"control","role":"observer","epoch":2,"viewers":["alex"]}"#)],
            [.string(hello), .string(granted), .string(#"{"t":"control","role":"observer","controller":null,"epoch":1,"viewers":["alex"]}"#)]
        ] {
            let socket = try connect()
            for frame in frames { socket.push(frame) }
            try await until { socket.isClosed }
            #expect(!session.isControlling && !session.isAttached)
            #expect(surface.replay == nil)
        }
    }

    @Test("Stale leases, observers, direct calls and unfocused input never type")
    func validateCallbacks() async throws {
        let surface = SpyTerminalSurface()
        let recorder = SocketRecorder()
        let session = LiveTerminalSession(surface: surface, socketFactory: recorder.makeFactory())
        defer { session.detach() }
        session.attach(request: fakeRequest("a"), terminalId: "a", taskId: nil, program: "shell", branch: "")
        let socket = try #require(recorder.all.first)
        session.applyControlFrame(text: hello)
        let observer = surface.onUserInput
        session.applyControlFrame(text: granted)
        let old = surface.onUserInput
        old?("canceled before dispatch")
        session.applyControlFrame(text: #"{"t":"control","epoch":2,"role":"observer","controller":"sam","viewers":["sam","alex"]}"#)
        #expect(!session.requestTakeControl())
        session.applyControlFrame(text: #"{"t":"control","epoch":3,"role":"controller","controller":"alex","viewers":["alex"]}"#)
        #expect(!session.takeoverArmed)
        observer?("observer")
        old?("stale")
        session.sendInput("direct")
        session.sendProtocolResponse("reply")
        surface.hasInputFocus = false
        surface.onUserInput?("unfocused")
        surface.hasInputFocus = true
        surface.onUserInput?("allowed")
        try await socket.sends("allowed")
        #expect(socket.sent.filter { $0.contains(#""t":"in""#) }.count == 1)
        session.applyControlFrame(text: granted)
        #expect(!session.isControlling)
        #expect(socket.isClosed)
    }

    @Test("Unicode paste fits serialized frames, retains markers and stops on refusal or handoff")
    func pasteBoundaries() async throws {
        let surface = SpyTerminalSurface()
        let recorder = SocketRecorder()
        let session = LiveTerminalSession(surface: surface, socketFactory: recorder.makeFactory())
        defer { session.detach() }
        session.attach(request: fakeRequest("a"), terminalId: "a", taskId: nil, program: "shell", branch: "")
        let socket = try #require(recorder.all.first)
        session.applyControlFrame(text: hello)
        session.applyControlFrame(text: granted)
        let paste = "\u{1B}[200~" + String(repeating: "\u{1}😀", count: 12_300) + "\u{1B}[201~"
        surface.onUserInput?(paste)
        surface.onUserInput?("done")
        try await socket.sends("done")
        let chunks = try socket.sent.compactMap { frame -> String? in
            #expect(frame.utf8.count <= 65_536)
            let obj = try JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: String]
            return obj?["d"]
        }
        #expect(chunks.joined() == paste + "done")
        let before = socket.sent.count
        for refusal in [#"{"t":"input-full"}"#, #"{"t":"control","role":"observer","controller":"sam","viewers":["sam"],"epoch":2}"#] {
            socket.holdInput()
            surface.onUserInput?(paste)
            try await socket.holdsASend()
            session.applyControlFrame(text: refusal)
            socket.resumeInput()
        }
        session.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":3}"#)
        surface.onUserInput?("fresh")
        try await socket.sends("fresh")
        #expect(socket.sent.dropFirst(before).filter { $0.contains(#""t":"in""#) }.count == 3)
    }

    @Test("Throttled bracketed paste finishes across focus switch on same lease and stops on lease change")
    func throttledPasteFocusSwitchAndLeaseChange() async throws {
        let surface = SpyTerminalSurface()
        let recorder = SocketRecorder()
        let session = LiveTerminalSession(surface: surface, socketFactory: recorder.makeFactory())
        defer { session.detach() }
        session.attach(request: fakeRequest("p"), terminalId: "p", taskId: nil, program: "shell", branch: "")
        let socket = try #require(recorder.all.first)
        session.applyControlFrame(text: hello)
        session.applyControlFrame(text: granted)

        let paste = "\u{1B}[200~" + String(repeating: "a", count: 160_000) + "\u{1B}[201~"
        socket.holdInput()
        surface.onUserInput?(paste)
        surface.onUserInput?("queued-after-paste")
        try await socket.holdsASend()
        #expect(session.hasInProgressPaste)

        surface.hasInputFocus = false
        surface.onUserInput?("unfocused-new-input")
        socket.resumeInput()

        try await until { !session.hasInProgressPaste }
        let firstPassInputs = try socket.sent.compactMap { frame -> String? in
            let obj = try JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: String]
            return obj?["t"] == "in" ? obj?["d"] : nil
        }
        #expect(firstPassInputs.count > 1)
        #expect(firstPassInputs.joined() == paste)
        #expect(firstPassInputs.last?.hasSuffix("\u{1B}[201~") == true)

        surface.hasInputFocus = true
        let beforeLeaseChange = socket.sent.count
        socket.holdInput()
        surface.onUserInput?(paste)
        try await socket.holdsASend()
        #expect(session.hasInProgressPaste)

        surface.hasInputFocus = false
        session.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":2}"#)
        #expect(!session.hasInProgressPaste)
        socket.resumeInput()

        surface.hasInputFocus = true
        surface.onUserInput?("post-lease")
        try await socket.sends("post-lease")
        let afterLeaseInputs = try socket.sent.dropFirst(beforeLeaseChange).compactMap { frame -> String? in
            let obj = try JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: String]
            return obj?["t"] == "in" ? obj?["d"] : nil
        }
        #expect(afterLeaseInputs.count == 2)
        #expect(afterLeaseInputs.first?.hasPrefix("\u{1B}[200~") == true)
        #expect(afterLeaseInputs.first?.contains("\u{1B}[201~") == false)
        #expect(afterLeaseInputs.last == "post-lease")
    }

    @Test("Reconnect uses the same ID, fresh permission and bounded backoff. Hidden terminals stop retrying")
    func retryTransport() async throws {
        let id = String(repeating: "a", count: 32)
        let surface = SpyTerminalSurface()
        let recorder = SocketRecorder()
        let store = TerminalSessionStore(surfaceFactory: { surface }, socketFactory: recorder.makeFactory())
        let client = ToolrollClient(localSession: .stub(port: 47123, account: "alex"), session: StubURLProtocol.session())
        store.reset(for: client)
        let session = try await store.attach(client: client, terminalId: id)
        var delays: [Duration] = []
        session.retryDelay = { delays.append($0) }
        session.applyControlFrame(text: hello)
        session.applyControlFrame(text: granted)
        let stale = surface.onUserInput
        for count in 1...5 {
            if count == 1 {
                session.reconnectAfterWake()
            } else {
                recorder.all[count - 1].fail(URLError(.networkConnectionLost))
            }
            try await until { recorder.all.count == count + 1 }
            #expect(session.terminalId == id && !session.isControlling && session.epoch == 0)
        }
        #expect(delays == [1, 2, 4, 8, 16].map { Duration.seconds($0) })
        let last = try #require(recorder.all.last)
        session.applyControlFrame(text: hello)
        session.applyControlFrame(text: granted)
        stale?("old")
        surface.onUserInput?("current")
        try await last.sends("current")
        #expect(!last.sent.contains { $0.contains("old") })
        last.fail(URLError(.timedOut))
        try await until { last.isClosed }
        #expect(!session.isReconnecting && !session.isAttached)

        _ = try await store.reattach(terminalId: id, client: client)
        let retry = HeldRetry()
        session.retryDelay = { _ in await withCheckedContinuation { retry.resume = $0 } }
        recorder.all.last?.fail(URLError(.notConnectedToInternet))
        try await until { retry.resume != nil }
        store.detachAll()
        retry.resume?.resume()
        #expect(!session.isReconnecting && session.connectionState == .detached)
    }

    @Test("Moving a terminal changes only its owner. An occupied destination or stale source leaves both panes intact")
    func moveWithoutStarting() async throws {
        let sockets = SocketRecorder()
        let store = TerminalSessionStore(surfaceFactory: { SpyTerminalSurface() }, socketFactory: sockets.makeFactory())
        let id = String(repeating: "a", count: 32)
        let other = String(repeating: "b", count: 32)
        let pane = UUID(), occupied = UUID(), destination = UUID()
        let source = TerminalSessionStore.paneThreadKey(pane)
        store.syncSummaries([makeSummary(id: id, task: "build"), makeSummary(id: other, task: "build")])
        #expect(store.terminalId(forTaskId: "build") == nil)
        let session = try store.reattach(terminalId: id, request: fakeRequest(id), makeActive: true)
        defer { store.reset() }
        let surface = try #require(session.currentSurface as? SpyTerminalSurface)
        let socket = try #require(sockets.all.first)
        session.applyControlFrame(text: hello)
        session.applyControlFrame(text: granted)
        #expect(store.transfer(terminalId: id, fromThreadKey: nil, toPane: pane, project: "/tmp/toolroll"))
        #expect(store.terminalId(forTaskId: "build") == nil)
        #expect(store.transfer(terminalId: other, fromThreadKey: nil, toPane: occupied))
        #expect(store.terminalId(forTaskId: "build") == nil)
        #expect(store.terminalId(forPane: pane, project: "/elsewhere/toolroll") == nil)
        let original = store.threadTerminalBindings
        #expect(!store.transfer(terminalId: id, fromThreadKey: source, toPane: occupied))
        #expect(!store.transfer(terminalId: id, fromThreadKey: nil, toPane: destination))
        #expect(!store.transfer(terminalId: id, fromThreadKey: source, toPane: destination, project: "/elsewhere/toolroll"))
        #expect(store.threadTerminalBindings == original)
        let stale = surface.onUserInput
        #expect(store.transfer(terminalId: id, fromThreadKey: source, toPane: destination))
        #expect(store.terminalId(forPane: pane, project: nil) == nil)
        #expect(store.terminalId(forPane: destination, project: "/tmp/toolroll") == id)
        #expect(store.session(for: id) === session)
        #expect(sockets.all.count == 1 && !socket.isClosed)
        stale?("old pane")
        surface.onUserInput?("new pane")
        try await socket.sends("new pane")
        #expect(!socket.sent.contains { $0.contains("old pane") })
        store.releasePaneTerminals(keeping: [occupied])
        #expect(socket.isClosed && store.liveTerminalIds.contains(id))
    }

    @Test("Setup gets one SwiftTerm viewer, no replay, no takeover and no retry")
    func singleViewerSetup() async throws {
        let server = StubServer { request, _ in
            if request.path == "/term/agent/sign-in" {
                return .json(200, #"{"ok":true,"id":"cccccccccccccccccccccccccccccccc"}"#)
            }
            return .json(404, "{}")
        }
        let client = ToolrollClient(localSession: .stub(port: StubRegistry.register(server), authMethod: .localOwnerProver),
                                    session: StubURLProtocol.session())
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.startAgentTerminal(kind: "../start", agentId: "claude")
        }
        #expect(server.requests.isEmpty)
        let id = try await client.startAgentTerminal(kind: "sign-in", agentId: "claude")
        let sockets = SocketRecorder()
        let store = TerminalSessionStore(surfaceFactory: { SpyTerminalSurface() }, socketFactory: sockets.makeFactory())
        let session = try await store.attach(client: client, terminalId: id, program: "claude", branch: "setup")
        #expect(session.currentSurface is SwiftTermSurface)
        #expect(!session.requestTakeControl())
        #expect(!store.bind(terminalId: id, toThreadKey: "chat:1"))
        let socket = try #require(sockets.all.first)
        socket.push(.string(#"{"t":"hello","cols":80,"rows":24,"program":"shell","ended":false}"#))
        socket.push(.data(Data("sign in".utf8)))
        try await until { session.plainText().contains("sign in") }
        #expect(session.isControlling && session.epoch == 0)
        session.reconnectAfterWake()
        #expect(!socket.isClosed)
        socket.fail(URLError(.networkConnectionLost))
        try await until { socket.isClosed }
        #expect(!session.isReconnecting && !session.isControlling)
        #expect(!socket.sent.contains { $0.contains("take-control") || $0.contains(#""t":"in""#) })
        await #expect(throws: ToolrollClientError.self) {
            _ = try await store.reattach(terminalId: id, client: client)
        }
        #expect(sockets.all.count == 1)
    }

    @Test("Blocked reads cancel on detach, old notifications cannot feed a new socket and wrong-account grants fail")
    func attachmentGeneration() async throws {
        let sockets = SocketRecorder()
        let surface = SpyTerminalSurface()
        let id = String(repeating: "f", count: 32)
        let client = ToolrollClient(localSession: .stub(port: 47123, account: "alice"), session: StubURLProtocol.session())
        let store = TerminalSessionStore(surfaceFactory: { surface }, socketFactory: sockets.makeFactory())
        let session = try await store.attach(client: client, terminalId: id)
        let old = try #require(sockets.all.first)
        let notify = surface.backlog
        surface.pauseAfterFeed = true
        old.push(.string(hello))
        old.push(.data(Data("one".utf8)))
        old.push(.data(Data("old".utf8)))
        try await until { surface.feedCount == 1 }
        store.detach(terminalId: id)
        surface.pauseAfterFeed = false
        surface.pendingOutputByteCount = 0
        _ = try await store.reattach(terminalId: id, client: client)
        notify?(false)
        let fresh = try #require(sockets.all.last)
        fresh.push(.string(hello))
        fresh.push(.data(Data("fresh".utf8)))
        fresh.push(.string(granted))
        try await until { fresh.isClosed }
        #expect(!session.isReconnecting && !session.isControlling && !surface.events.contains("old"))
        #expect(surface.events.last == "fresh")
        #expect(old.isClosed && fresh.sent.isEmpty)
    }

    @Test("Sessions are keyed by terminal id and attach, detach, and reattach on demand")
    func attachDetachReattachLifecycle() throws {
        let sockets = SocketRecorder()
        var createdSurfaces: [SpyTerminalSurface] = []
        let store = TerminalSessionStore(
            surfaceFactory: {
                let s = SpyTerminalSurface()
                createdSurfaces.append(s)
                return s
            },
            socketFactory: sockets.makeFactory()
        )

        let s1 = try store.attach(
            request: fakeRequest("term-1"),
            terminalId: "term-1",
            taskId: "t-1",
            project: "toolroll",
            program: "claude",
            branch: "tr/t-1"
        )
        let s2 = try store.attach(
            request: fakeRequest("term-2"),
            terminalId: "term-2",
            taskId: nil,
            project: "toolroll",
            program: "codex",
            branch: "tr/codex"
        )

        #expect(store.sessions.count == 2)
        #expect(store.session(for: "term-1") === s1)
        #expect(store.session(for: "term-2") === s2)
        #expect(store.attachedTerminalIds == Set(["term-1", "term-2"]))
        #expect(store.renderingTerminalIds == Set(["term-1", "term-2"]))
        #expect(store.activeTerminalId == "term-2")

        s1.applyControlFrame(text: hello)
        s1.feedBytes(Data("hello from claude\r\n".utf8))
        #expect(s1.renderLines.map(\.plainText).joined(separator: "\n").contains("hello from claude"))
        #expect(createdSurfaces[0].feedCount == 1)

        store.detach(terminalId: "term-1")
        #expect(s1.isAttached == false)
        #expect(s1.isRendering == false)
        #expect(s1.connectionState == .detached)
        #expect(s1.renderLines.isEmpty)
        #expect(s1.terminalId == "term-1")
        #expect(s1.program == "claude")
        #expect(s1.branch == "tr/t-1")
        #expect(sockets.all[0].isClosed == true)
        #expect(store.attachedTerminalIds == Set(["term-2"]))
        #expect(store.renderingTerminalIds == Set(["term-2"]))
        #expect(store.liveTerminalCount == 2)

        let reattached = try store.reattach(terminalId: "term-1", request: fakeRequest("term-1"), makeActive: true)
        #expect(reattached === s1)
        #expect(reattached.isAttached == true)
        #expect(reattached.isRendering == true)
        #expect(reattached.connectionState == .connecting)
        reattached.applyControlFrame(text: hello)
        #expect(reattached.connectionState == .connected)
        #expect(store.activeTerminalId == "term-1")
        #expect(sockets.all.count == 3)
        #expect(sockets.all[2].isClosed == false)

        reattached.feedBytes(Data("replayed screen snapshot\r\n".utf8))
        let replayed = reattached.renderLines.map(\.plainText).joined(separator: "\n")
        #expect(replayed.contains("replayed screen snapshot"))
        #expect(!replayed.contains("hello from claude"))
    }

    @Test("Detached panes do not render when bytes arrive or resize is requested")
    func detachedPaneDoesNotRender() throws {
        let sockets = SocketRecorder()
        var surfaces: [SpyTerminalSurface] = []
        let store = TerminalSessionStore(
            surfaceFactory: {
                let s = SpyTerminalSurface()
                surfaces.append(s)
                return s
            },
            socketFactory: sockets.makeFactory()
        )

        let s1 = try store.attach(request: fakeRequest("t1"), terminalId: "t1", program: "claude", branch: "b1")
        let s2 = try store.attach(request: fakeRequest("t2"), terminalId: "t2", program: "codex", branch: "b2")
        let s3 = try store.attach(request: fakeRequest("t3"), terminalId: "t3", program: "shell", branch: "b3")

        store.detachAll(except: Set(["t1", "t2"]))
        #expect(store.attachedTerminalIds == Set(["t1", "t2"]))
        #expect(store.renderingTerminalIds == Set(["t1", "t2"]))
        #expect(s3.isAttached == false)
        #expect(s3.isRendering == false)

        let revBefore = s3.renderRevision
        let feedsBefore = surfaces[2].feedCount
        let resizesBefore = surfaces[2].resizeCount

        s3.feedBytes(Data("background noise that must not render\r\n".utf8))
        s3.resize(cols: 120, rows: 40)

        #expect(s3.renderRevision == revBefore)
        #expect(surfaces[2].feedCount == feedsBefore)
        #expect(surfaces[2].resizeCount == resizesBefore)
        #expect(s3.renderLines.isEmpty)

        s1.applyControlFrame(text: hello)
        s2.applyControlFrame(text: hello)
        s1.feedBytes(Data("visible split left\r\n".utf8))
        s2.feedBytes(Data("visible split right\r\n".utf8))
        #expect(surfaces[0].feedCount == 1)
        #expect(surfaces[1].feedCount == 1)
    }

    @Test("Enforces the 8 live terminal cap while allowing reattach and freeing slots on exit")
    func enforcesLiveAndKeptTerminalCaps() throws {
        let sockets = SocketRecorder()
        let store = TerminalSessionStore(socketFactory: sockets.makeFactory())

        for i in 1...8 {
            _ = try store.attach(
                request: fakeRequest("live-\(i)"),
                terminalId: "live-\(i)",
                program: i % 2 == 0 ? "claude" : "shell",
                branch: "b-\(i)"
            )
        }

        #expect(store.liveTerminalCount == 8)
        #expect(store.canStartNewTerminal == false)

        store.detach(terminalId: "live-1")
        #expect(store.liveTerminalCount == 8)
        #expect(store.canStartNewTerminal == false)

        #expect(throws: TerminalSessionStoreError.liveLimitReached(limit: 8)) {
            try store.validateCanStartNewTerminal()
        }
        #expect(throws: TerminalSessionStoreError.liveLimitReached(limit: 8)) {
            _ = try store.attach(request: fakeRequest("live-9"), terminalId: "live-9", program: "codex", branch: "b-9")
        }

        let reattached = try store.reattach(terminalId: "live-1", request: fakeRequest("live-1"))
        #expect(reattached.isAttached == true)
        #expect(store.liveTerminalCount == 8)

        store.markExited(terminalId: "live-8", code: 0, signal: nil)
        #expect(store.liveTerminalCount == 7)
        #expect(store.keptTerminalCount == 8)
        #expect(store.canStartNewTerminal == true)

        let ninth = try store.attach(request: fakeRequest("live-9"), terminalId: "live-9", program: "codex", branch: "b-9")
        #expect(ninth.isAttached == true)
        #expect(store.liveTerminalCount == 8)
        #expect(store.keptTerminalCount == 9)
    }

    @Test("Ended terminals count toward the 16 kept cap but not the 8 live cap")
    func keptTerminalCapCountsEndedSessions() throws {
        let store = TerminalSessionStore(socketFactory: SocketRecorder().makeFactory())
        let endedSummaries = (1...16).map { i in
            makeSummary(id: "ended-\(i)", endedAt: "2026-12-10T20:10:00Z", exitCode: 0)
        }
        store.syncSummaries(endedSummaries)

        #expect(store.liveTerminalCount == 0)
        #expect(store.keptTerminalCount == 16)
        #expect(store.canStartNewTerminal == false)
        #expect(throws: TerminalSessionStoreError.keptLimitReached(limit: 16)) {
            try store.validateCanStartNewTerminal()
        }

        store.remove(terminalId: "ended-1")
        #expect(store.keptTerminalCount == 15)
        #expect(store.canStartNewTerminal == true)
    }

    @Test("Syncing server summaries after relaunch keeps terminals detached until reattached and exposes live row state")
    func syncSummariesAfterRelaunchAndRowState() throws {
        let sockets = SocketRecorder()
        let store = TerminalSessionStore(socketFactory: sockets.makeFactory())

        let summaries = [
            makeSummary(id: "term-claude", program: "claude", project: "demo", branch: "tr/claude"),
            makeSummary(id: "term-codex", program: "codex", project: "demo", branch: "tr/codex", task: "t-42"),
            makeSummary(id: "term-shell", program: "shell", project: "demo", branch: "tr/shell"),
        ]
        store.syncSummaries(summaries)

        #expect(store.liveTerminalCount == 3)
        #expect(store.attachedTerminalIds.isEmpty)
        #expect(store.renderingTerminalIds.isEmpty)
        #expect(sockets.all.isEmpty)

        let detachedState = store.terminalState(forTaskId: "t-42")
        #expect(detachedState?.terminalId == "term-codex")
        #expect(detachedState?.program == "codex")
        #expect(detachedState?.phase == .liveDetached)
        #expect(detachedState?.isRunning == true)

        let session = try store.reattach(terminalId: "term-codex", request: fakeRequest("term-codex"), makeActive: true)
        session.applyControlFrame(text: hello)
        session.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":1}"#)

        let attachedState = store.terminalState(forTaskId: "t-42")
        #expect(attachedState?.phase == .liveAttached)
        #expect(attachedState?.isControlling == true)
        #expect(attachedState?.shortLabel == "Live")

        store.bind(terminalId: "term-claude", toThreadKey: TerminalSessionStore.chatThreadKey("chat-7"))
        let chatState = store.terminalState(forChatThreadId: "chat-7")
        #expect(chatState?.terminalId == "term-claude")
        #expect(chatState?.phase == .liveDetached)
    }

    @Test("Only the selected repository or build can start, and a refusal cannot start a different shell")
    func explicitStartScope() async throws {
        let server = StubServer { request, _ in
            switch request.path {
            case "/term/state":
                return .json(200, #"{"available":true,"programs":["shell"],"projects":[{"path":"/a/demo","name":"demo"},{"path":"/b/demo","name":"demo"}],"sessions":[{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","repo":"/a/demo","project":"demo","program":"shell","branch":"main","startedAt":"now"}]}"#)
            case "/term/start":
                if request.form["task"] != nil {
                    return .json(409, #"{"ok":false,"error":"Build changed."}"#)
                }
                return .json(200, #"{"ok":true,"id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}"#)
            default: return .json(404, "{}")
            }
        }
        let client = ToolrollClient(localSession: .stub(port: StubRegistry.register(server), authMethod: .localOwnerProver),
                                    session: StubURLProtocol.session())
        for project in [nil, "demo", "/unknown/demo", "/a/Demo"] {
            await #expect(throws: ToolrollClientError.self) { _ = try await client.startNewTerminal(project: project) }
        }
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.startNewTerminal(project: "/a/demo", taskId: "build")
        }
        let first = String(repeating: "a", count: 32)
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.startOrReuseTerminal(taskId: "", project: "/b/demo", existingId: first)
        }
        await #expect(throws: ToolrollClientError.self) {
            _ = try await client.startOrReuseTerminal(taskId: "", project: "/a/demo", existingId: first, excluding: [first])
        }
        #expect(server.requests.allSatisfy { $0.path == "/term/state" })
        await #expect(throws: ToolrollClientError.refused("Build changed.")) {
            _ = try await client.startOrReuseTerminal(taskId: "build", project: "/a/demo", runId: 2)
        }
        let fresh = try await client.startOrReuseTerminal(taskId: "", project: "/a/demo")
        #expect(!fresh.reused && fresh.id == String(repeating: "b", count: 32))
        let posts = server.requests.filter { $0.path == "/term/start" }
        #expect(posts.count == 2)
        #expect(posts.first?.form["task"] == "build" && posts.first?.form["run"] == "2")
        #expect(posts.first?.form["repo"] == nil)
        #expect(posts.last?.form["repo"] == "/a/demo" && posts.last?.form["task"] == nil)
    }

    @Test("Terminal IDs must be exact and remote starts stay task-only")
    func terminalAdmission() async throws {
        let server = StubServer { _, _ in .json(500, "{}") }
        let port = StubRegistry.register(server)
        let local = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        for id in ["../other", String(repeating: "A", count: 32), String(repeating: "a", count: 31)] {
            await #expect(throws: ToolrollClientError.self) { _ = try await local.webSocketRequest(terminalId: id) }
            await #expect(throws: ToolrollClientError.self) { try await local.closeTerminal(terminalId: id) }
        }
        let remote = ToolrollClient(profile: ConnectionProfile(name: "remote", origin: "http://127.0.0.1:\(port)",
            account: "test", token: "stub", label: "Remote"), session: StubURLProtocol.session())
        await #expect(throws: ToolrollClientError.self) { _ = try await remote.startNewTerminal(project: "/a/demo") }
        await #expect(throws: ToolrollClientError.self) { _ = try await remote.startNewTerminal(taskId: "t1", runId: 1) }
        #expect(server.requests.isEmpty)
    }

    @Test("ToolrollClient enforces the server password gate on /term/start and forwards typed passwords")
    func terminalStartPasswordGateContract() async throws {
        let server = StubServer { req, _ in
            if req.path == "/login" {
                let pw = req.form["token"] ?? ""
                if pw == "correct-horse" {
                    return .json(200, #"{"version":1,"account":"alice","cookie":{"name":"standing-orders_session","value":"sess-verified"},"csrf":"csrf-verified","key":"key-verified","epoch":"e1","passwordSet":true}"#)
                }
                return .json(403, #"{"error":"wrong username or password"}"#)
            }
            if req.path == "/term/state" {
                return .json(200, #"{"available":true,"problem":null,"programs":["claude","codex","shell"],"projects":[{"path":"/tmp/demo","name":"demo"}],"sessions":[]}"#)
            }
            if req.path == "/term/start" {
                let pw = req.form["password"] ?? ""
                if pw.isEmpty {
                    return .json(403, #"{"ok":false,"error":"Taking over works while you're the only person using this Toolroll. Set a password (run `toolroll password set`) and sign in with it."}"#)
                }
                return .json(200, #"{"ok":true,"id":"abcdef0123456789abcdef0123456789"}"#)
            }
            return .json(404, #"{"error":"not found"}"#)
        }
        let port = StubRegistry.register(server)
        let passwordClient = ToolrollClient(localSession: .stub(port: port, authMethod: .passwordSignIn), session: StubURLProtocol.session())

        await #expect(throws: ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")) {
            _ = try await passwordClient.startNewTerminal(project: "/tmp/demo", program: "shell", password: nil)
        }

        await #expect(throws: ToolrollClientError.refused("wrong username or password")) {
            _ = try await passwordClient.startNewTerminal(project: "/tmp/demo", program: "shell", password: "wrong")
        }

        let started = try await passwordClient.startNewTerminal(project: "/tmp/demo", program: "claude", password: "correct-horse")
        #expect(started.ok == true)
        #expect(started.id == "abcdef0123456789abcdef0123456789")
        #expect(started.program == "claude")

        let localOwnerClient = ToolrollClient(localSession: .stub(port: port, authMethod: .localOwnerProver), session: StubURLProtocol.session())
        await #expect(throws: ToolrollClientError.fullSignInNeeded("Taking over works while you're the only person using this Toolroll. Set a password (run `toolroll password set`) and sign in with it.")) {
            _ = try await localOwnerClient.startNewTerminal(project: "/tmp/demo", program: "shell", password: nil)
        }

        let startPosts = server.requests.filter { $0.path == "/term/start" }
        #expect(startPosts.count == 2)
        #expect(startPosts[0].form["password"] == "correct-horse")
        #expect(startPosts[0].form["program"] == "claude")
        #expect(startPosts[0].form["csrf"] == "csrf-verified")
        #expect(startPosts[1].form["password"] == "")
    }

    @Test("Thread live state tracks controlling, observing, detached, and exit phases without auto-sending PTY input")
    func threadLiveStateAndNoAutoInput() throws {
        let sockets = SocketRecorder()
        let store = TerminalSessionStore(socketFactory: sockets.makeFactory())

        store.syncSummaries([
            makeSummary(id: "term-a", program: "claude", project: "demo", branch: "tr/a"),
            makeSummary(id: "term-b", program: "codex", project: "demo", branch: "tr/b"),
            makeSummary(id: "term-c", program: "shell", project: "demo", branch: "main"),
        ])

        store.bind(terminalId: "term-a", toThreadKey: TerminalSessionStore.chatThreadKey("chat-1"))
        #expect(store.terminalState(forChatThreadId: "chat-1")?.shortLabel == "Running")

        let sA = try store.reattach(terminalId: "term-a", request: fakeRequest("term-a"), makeActive: true)
        sA.applyControlFrame(text: hello)
        sA.applyControlFrame(text: #"{"t":"control","role":"observer","controller":"sam","viewers":["sam","alex"],"epoch":1}"#)
        #expect(store.terminalState(forChatThreadId: "chat-1")?.shortLabel == "Observing")
        #expect(store.terminalState(forChatThreadId: "chat-1")?.isControlling == false)

        sA.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":2}"#)
        #expect(store.terminalState(forChatThreadId: "chat-1")?.shortLabel == "Live")
        #expect(store.terminalState(forChatThreadId: "chat-1")?.isControlling == true)

        let sB = try store.reattach(terminalId: "term-b", request: fakeRequest("term-b"), makeActive: false)
        let sC = try store.reattach(terminalId: "term-c", request: fakeRequest("term-c"), makeActive: false)
        store.splitTerminalId = "term-b"
        store.detachAll(except: Set(["term-a", "term-b"]))
        #expect(store.attachedTerminalIds == Set(["term-a", "term-b"]))
        #expect(sC.isAttached == false)
        #expect(store.terminalState(forTerminalId: "term-c")?.shortLabel == "Running")

        store.markExited(terminalId: "term-b", code: 0, signal: nil)
        #expect(store.terminalState(forTerminalId: "term-b")?.shortLabel == "Ended")
        #expect(store.terminalState(forTerminalId: "term-b")?.isRunning == false)

        store.markExited(terminalId: "term-c", code: 130, signal: nil)
        #expect(store.terminalState(forTerminalId: "term-c")?.shortLabel == "Exit 130")

        for sock in sockets.all {
            let inputFrames = sock.sent.filter { $0.contains(#""t":"in""#) }
            #expect(inputFrames.isEmpty)
        }
        _ = sB
    }

    @Test("LocalConsoleConnector.signInWithPassword refuses non-loopback origins and encodes password characters safely")
    func localConsolePasswordSignInContract() async throws {
        await #expect(throws: ToolrollClientError.invalidOrigin("https://example.com")) {
            _ = try await LocalConsoleConnector.signInWithPassword(
                origin: "https://example.com",
                account: "alex",
                password: "secret+value&more=1",
                databasePath: "/tmp/orders.db",
                session: StubURLProtocol.session()
            )
        }

        let server = StubServer { req, _ in
            if req.path == "/login" {
                #expect(req.headers["X-Toolroll-Client"] == "terminal")
                #expect(req.form["name"] == "alex")
                #expect(req.form["token"] == "secret+value&more=1")
                return .json(200, #"{"version":1,"account":"alex","cookie":{"name":"standing-orders_session","value":"abc123"},"csrf":"csrf1","key":"key1","epoch":"ep1","passwordSet":true}"#)
            }
            return .json(404, #"{"error":"not found"}"#)
        }
        let port = StubRegistry.register(server)
        let creds = try await LocalConsoleConnector.signInWithPassword(
            origin: "http://127.0.0.1:\(port)",
            account: "alex",
            password: "secret+value&more=1",
            databasePath: "/tmp/orders.db",
            session: StubURLProtocol.session()
        )
        #expect(creds.account == "alex")
        #expect(creds.cookieHeader == "standing-orders_session=abc123")
        #expect(creds.passwordSet == true)
    }

    @Test("Starting a terminal never uses Keychain or Touch ID cached passwords")
    func terminalStartNeverUsesCachedKeychainPassword() throws {
        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let mainViewPath = macRoot.appendingPathComponent("Sources/ToolrollApp/MainWorkbenchView.swift")
        let storePath = macRoot.appendingPathComponent("Sources/ToolrollApp/WorkbenchStore.swift")

        let mainViewSource = try String(contentsOf: mainViewPath, encoding: .utf8)
        guard let sheetStart = mainViewSource.range(of: ".sheet(item: $store.pendingTerminalStart)") else {
            Issue.record("Missing pendingTerminalStart sheet in MainWorkbenchView.swift")
            return
        }
        let afterSheet = mainViewSource[sheetStart.lowerBound...]
        let sheetEnd = afterSheet.range(of: ".dismissSheetOnOutsideClick()")?.upperBound ?? afterSheet.endIndex
        let terminalSheet = String(afterSheet[..<sheetEnd])

        #expect(terminalSheet.contains("StepUpConfirmationSheet"))
        #expect(terminalSheet.contains("onTouchID: nil"))
        #expect(!terminalSheet.contains("unlockPasswordWithTouchID"))
        #expect(!terminalSheet.contains("TouchIDVault"))
        #expect(!terminalSheet.contains("isTouchIDEnabled"))

        let storeSource = try String(contentsOf: storePath, encoding: .utf8)
        let terminalMethods = [
            "public func attachOrStartTerminal(",
            "public func startProjectTerminal(",
            "public func submitPendingTerminalStart(",
            "public func runAgentSetup(",
        ]
        for signature in terminalMethods {
            guard let start = storeSource.range(of: signature) else {
                Issue.record("Missing \(signature) in WorkbenchStore.swift")
                continue
            }
            let tail = storeSource[start.upperBound...]
            let nextFunc = tail.range(of: "\n    public func ")?.lowerBound
                ?? tail.range(of: "\n    private func ")?.lowerBound
                ?? tail.endIndex
            let body = String(tail[..<nextFunc])
            #expect(!body.contains("unlockPasswordWithTouchID"), "\(signature) must never unlock Keychain password")
            #expect(!body.contains("TouchIDVault"), "\(signature) must never access Keychain vault")
            #expect(!body.contains("isTouchIDEnabled"), "\(signature) must never branch on Touch ID")
        }

        if let submitStart = storeSource.range(of: "public func submitPendingTerminalStart(") {
            let tail = storeSource[submitStart.upperBound...]
            let nextFunc = tail.range(of: "\n    private func ")?.lowerBound ?? tail.endIndex
            let body = String(tail[..<nextFunc])
            #expect(body.contains("!password.isEmpty"))
        }
    }

    @Test("Keychain or password sign-in on a fast-mode console still demands a freshly typed password to start a terminal")
    func keychainSignedInSessionStillDemandsFreshTypedPasswordForTerminalStart() async throws {
        let loginCounter = NSLock()
        nonisolated(unsafe) var loginAttempt = 0
        let fastModeServer = StubServer { req, _ in
            if req.path == "/login" {
                let name = req.form["name"] ?? ""
                let token = req.form["token"] ?? ""
                guard name == "alex", token == "fresh-secret-pw" else {
                    return .json(403, #"{"error":"wrong username or password"}"#)
                }
                let seq: Int = loginCounter.withLock {
                    loginAttempt += 1
                    return loginAttempt
                }
                return .json(200, #"{"version":1,"account":"alex","cookie":{"name":"standing-orders_session","value":"sess-\#(seq)"},"csrf":"csrf-\#(seq)","key":"key-\#(seq)","epoch":"ep1","passwordSet":true}"#)
            }
            if req.path == "/term/state" {
                return .json(200, #"{"available":true,"problem":null,"programs":["claude","codex","shell"],"projects":[{"path":"/tmp/demo","name":"demo"}],"sessions":[]}"#)
            }
            if req.path == "/term/start" {
                return .json(200, #"{"ok":true,"id":"11111111111111111111111111111111"}"#)
            }
            if req.path == "/term/agent/sign-in" {
                return .json(200, #"{"ok":true,"id":"22222222222222222222222222222222"}"#)
            }
            if req.path.hasPrefix("/api/handoff/task/") && req.path.hasSuffix("/terminal") {
                return .json(200, #"{"ok":true,"id":"remote-term-1","branch":"tr/t-1","program":"shell","reused":false,"scratch":false}"#)
            }
            return .json(404, #"{"error":"not found"}"#)
        }
        let port = StubRegistry.register(fastModeServer)
        let urlSession = StubURLProtocol.session()

        let keychainRestoredCreds = try await LocalConsoleConnector.signInWithPassword(
            origin: "http://127.0.0.1:\(port)",
            account: "alex",
            password: "fresh-secret-pw",
            databasePath: "/tmp/orders.db",
            session: urlSession,
            authMethod: .keychainSignIn
        )
        #expect(keychainRestoredCreds.authMethod == .keychainSignIn)
        #expect(keychainRestoredCreds.canProveTerminalStartWithoutPassword == false)

        let clampedCreds = try await LocalConsoleConnector.signInWithPassword(
            origin: "http://127.0.0.1:\(port)",
            account: "alex",
            password: "fresh-secret-pw",
            databasePath: "/tmp/orders.db",
            session: urlSession,
            authMethod: .localOwnerProver
        )
        #expect(clampedCreds.authMethod == .passwordSignIn)
        #expect(clampedCreds.canProveTerminalStartWithoutPassword == false)

        let client = ToolrollClient(localSession: keychainRestoredCreds, session: urlSession)

        await #expect(throws: ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")) {
            _ = try await client.startNewTerminal(project: "/tmp/demo", program: "shell", password: nil)
        }
        await #expect(throws: ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")) {
            _ = try await client.startOrReuseTerminal(taskId: "t-1", project: "/tmp/demo", runId: 1, program: "shell", password: "")
        }
        await #expect(throws: ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")) {
            _ = try await client.startAgentTerminal(kind: "sign-in", agentId: "claude", password: nil)
        }
        #expect(fastModeServer.requests.filter { $0.path == "/term/start" || $0.path == "/term/agent/sign-in" }.isEmpty)

        await #expect(throws: ToolrollClientError.refused("wrong username or password")) {
            _ = try await client.startNewTerminal(project: "/tmp/demo", program: "shell", password: "wrong-password")
        }
        await #expect(throws: ToolrollClientError.refused("wrong username or password")) {
            _ = try await client.startAgentTerminal(kind: "sign-in", agentId: "claude", password: "wrong-password")
        }
        #expect(fastModeServer.requests.filter { $0.path == "/term/start" || $0.path == "/term/agent/sign-in" }.isEmpty)

        let started = try await client.startNewTerminal(project: "/tmp/demo", program: "shell", password: "fresh-secret-pw")
        #expect(started.id == "11111111111111111111111111111111")
        let termStarts = fastModeServer.requests.filter { $0.path == "/term/start" }
        #expect(termStarts.count == 1)
        #expect(termStarts[0].form["password"] == "fresh-secret-pw")
        #expect(termStarts[0].form["csrf"] == "csrf-3")

        let agentTermId = try await client.startAgentTerminal(kind: "sign-in", agentId: "claude", password: "fresh-secret-pw")
        #expect(agentTermId == "22222222222222222222222222222222")
        let agentStarts = fastModeServer.requests.filter { $0.path == "/term/agent/sign-in" }
        #expect(agentStarts.count == 1)
        #expect(agentStarts[0].form["password"] == "fresh-secret-pw")
        #expect(agentStarts[0].form["csrf"] == "csrf-4")

        await #expect(throws: ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")) {
            _ = try await client.startNewTerminal(project: "/tmp/demo", program: "codex", password: nil)
        }
        #expect(fastModeServer.requests.filter { $0.path == "/term/start" }.count == 1)

        let remoteProfile = ConnectionProfile(
            name: "remote",
            origin: "http://127.0.0.1:\(port)",
            account: "alex",
            token: "cached-bearer-token",
            label: "Remote",
            isDemo: false
        )
        let remoteClient = ToolrollClient(profile: remoteProfile, session: urlSession)
        await #expect(throws: ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")) {
            _ = try await remoteClient.startOrReuseTerminal(taskId: "t-1", program: "shell", password: nil)
        }
        #expect(fastModeServer.requests.filter { $0.path.hasPrefix("/api/handoff/task/") }.isEmpty)

        let localOwnerClient = ToolrollClient(localSession: .stub(port: port, authMethod: .localOwnerProver), session: urlSession)
        let localOwnerStarted = try await localOwnerClient.startNewTerminal(project: "/tmp/demo", program: "shell", password: nil)
        #expect(localOwnerStarted.id == "11111111111111111111111111111111")

        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let storeSource = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/ToolrollApp/WorkbenchStore.swift"),
            encoding: .utf8
        )
        if let touchStart = storeSource.range(of: "public func signInWithTouchID()") {
            let tail = storeSource[touchStart.upperBound...]
            let end = tail.range(of: "\n    @discardableResult")?.lowerBound ?? tail.endIndex
            let body = String(tail[..<end])
            #expect(body.contains("authMethod: .keychainSignIn"))
        } else {
            Issue.record("Missing signInWithTouchID in WorkbenchStore.swift")
        }
        if let setupStart = storeSource.range(of: "public func runAgentSetup(") {
            let tail = storeSource[setupStart.upperBound...]
            let end = tail.range(of: "\n    public func ")?.lowerBound ?? tail.endIndex
            let body = String(tail[..<end])
            #expect(body.contains("ToolrollClientError.passwordRequired"))
            #expect(body.contains("pendingTerminalStart = PendingTerminalStart("))
        } else {
            Issue.record("Missing runAgentSetup in WorkbenchStore.swift")
        }
    }

    @Test("In-flight terminal start and attach are bound to connection generation and dropped on workspace switch")
    func switchDuringTerminalStartDropsStaleCompletion() async throws {
        let sockets = SocketRecorder()
        let store = TerminalSessionStore(socketFactory: sockets.makeFactory())
        let clientA = ToolrollClient(localSession: .stub(port: 48_101, account: "alice"), session: StubURLProtocol.session())
        let clientB = ToolrollClient(localSession: .stub(port: 48_102, account: "bob"), session: StubURLProtocol.session())

        store.reset(for: clientA)
        let genA = store.sessionGeneration

        var enteredStart: CheckedContinuation<Void, Never>?
        var finishStart: CheckedContinuation<StartRemoteTerminalResponse, Error>?

        let inFlightStart = Task { @MainActor in
            try await store.startAndAttach(
                client: clientA,
                expectedGeneration: genA,
                taskId: "t-a",
                project: "workspace-a",
                makeActive: true
            ) { _ in
                try await withCheckedThrowingContinuation { cont in
                    finishStart = cont
                    enteredStart?.resume()
                    enteredStart = nil
                }
            }
        }

        if finishStart == nil {
            await withCheckedContinuation { cont in
                if finishStart != nil {
                    cont.resume()
                } else {
                    enteredStart = cont
                }
            }
        }

        store.reset(for: clientB)
        #expect(store.sessionGeneration != genA)
        #expect(!store.isCurrent(generation: genA, client: clientA))

        finishStart?.resume(returning: StartRemoteTerminalResponse(
            ok: true,
            id: "term-from-a",
            branch: "tr/a",
            program: "shell",
            reused: false,
            scratch: false
        ))

        let staleResult = try await inFlightStart.value
        #expect(staleResult == nil)
        #expect(store.sessions.isEmpty)
        #expect(store.session(for: "term-from-a") == nil)
        #expect(store.activeTerminalId == nil)
        #expect(store.splitTerminalId == nil)
        #expect(sockets.all.isEmpty)

        let genB = store.sessionGeneration
        var enteredErrorStart: CheckedContinuation<Void, Never>?
        var finishErrorStart: CheckedContinuation<StartRemoteTerminalResponse, Error>?
        let inFlightError = Task { @MainActor in
            try await store.startAndAttach(
                client: clientB,
                expectedGeneration: genB,
                taskId: nil,
                project: "workspace-b",
                makeActive: true
            ) { _ in
                try await withCheckedThrowingContinuation { cont in
                    finishErrorStart = cont
                    enteredErrorStart?.resume()
                    enteredErrorStart = nil
                }
            }
        }

        if finishErrorStart == nil {
            await withCheckedContinuation { cont in
                if finishErrorStart != nil {
                    cont.resume()
                } else {
                    enteredErrorStart = cont
                }
            }
        }

        store.reset(for: clientA)
        finishErrorStart?.resume(throwing: ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal."))
        let staleErrorResult = try await inFlightError.value
        #expect(staleErrorResult == nil)
        #expect(sockets.all.isEmpty)

        await #expect(throws: TerminalSessionStoreError.staleSession) {
            _ = try await store.attach(
                client: clientB,
                terminalId: "term-wrong-client",
                program: "shell",
                branch: "main"
            )
        }
        await #expect(throws: TerminalSessionStoreError.staleSession) {
            _ = try await store.reattach(
                terminalId: "term-from-a",
                client: clientA,
                makeActive: true,
                expectedGeneration: genA
            )
        }
        #expect(sockets.all.isEmpty)

        let liveOutcome = try await store.startAndAttach(
            client: clientA,
            expectedGeneration: store.sessionGeneration,
            taskId: nil,
            project: "workspace-a",
            makeActive: true
        ) { _ in
            StartRemoteTerminalResponse(
                ok: true,
                id: "33333333333333333333333333333333",
                branch: "tr/current",
                program: "shell",
                reused: false,
                scratch: false
            )
        }
        #expect(liveOutcome?.started.id == "33333333333333333333333333333333")
        #expect(store.activeTerminalId == "33333333333333333333333333333333")
        #expect(sockets.all.count == 1)

        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let storeSource = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/ToolrollApp/WorkbenchStore.swift"),
            encoding: .utf8
        )
        for signature in [
            "public func attachOrStartTerminal(",
            "public func startProjectTerminal(",
            "public func submitPendingTerminalStart(",
            "public func reattachTerminal(",
            "public func runAgentSetup(",
        ] {
            guard let start = storeSource.range(of: signature) else {
                Issue.record("Missing \(signature) in WorkbenchStore.swift")
                continue
            }
            let tail = storeSource[start.upperBound...]
            let nextFunc = tail.range(of: "\n    public func ")?.lowerBound
                ?? tail.range(of: "\n    private func ")?.lowerBound
                ?? tail.endIndex
            let body = String(tail[..<nextFunc])
            #expect(body.contains("sessionGeneration") || body.contains("connectionGeneration"), "\(signature) must bind to connection generation")
            #expect(body.contains("isCurrent(generation:"), "\(signature) must re-check generation and client after await")
        }
    }

    @Test("Password-protected local discovery refuses redirects, rejects non-loopback tricks, and resets prior workspace")
    func passwordProtectedLocalDiscoveryHardening() async throws {
        let sink = LoopbackHTTPTestServer(
            response: "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 10\r\nConnection: close\r\n\r\n{\"ok\":true}"
        )
        defer { sink.stop() }

        let redirect307 = LoopbackHTTPTestServer(
            response: "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:\(sink.port)/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        defer { redirect307.stop() }

        let externalRedirect = LoopbackHTTPTestServer(
            response: "HTTP/1.1 308 Permanent Redirect\r\nLocation: https://attacker.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        defer { externalRedirect.stop() }

        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }

        do {
            _ = try await LocalConsoleConnector.signInWithPassword(
                origin: "http://127.0.0.1:\(redirect307.port)",
                account: "alex",
                password: "secret-password-b4",
                databasePath: "/tmp/orders.db",
                session: session
            )
            Issue.record("LocalConsoleConnector.signInWithPassword must refuse HTTP 307 redirects")
        } catch {
        }
        #expect(redirect307.receivedRequests.count == 1)
        #expect(sink.receivedRequests.isEmpty)

        do {
            _ = try await LocalConsoleConnector.signInWithPassword(
                origin: "http://127.0.0.1:\(externalRedirect.port)",
                account: "alex",
                password: "secret-password-b4",
                databasePath: "/tmp/orders.db",
                session: session
            )
            Issue.record("LocalConsoleConnector.signInWithPassword must refuse non-loopback redirects")
        } catch {
        }

        for badOrigin in [
            "http://127.0.0.1:4180@attacker.example",
            "http://localhost@attacker.example",
            "ftp://127.0.0.1:4180",
            "http://127.0.0.1:4180/subpath",
        ] {
            await #expect(throws: ToolrollClientError.self) {
                _ = try await LocalConsoleConnector.signInWithPassword(
                    origin: badOrigin,
                    account: "alex",
                    password: "secret-password-b4",
                    databasePath: "/tmp/orders.db",
                    session: session
                )
            }
        }

        let clientOnRedirect = ToolrollClient(
            localSession: .stub(port: redirect307.port, account: "alex"),
            session: session
        )
        do {
            _ = try await clientOnRedirect.signInWithPassword(account: "alex", password: "secret-password-b4")
            Issue.record("ToolrollClient.signInWithPassword must refuse HTTP 307 redirects")
        } catch {
        }
        #expect(sink.receivedRequests.isEmpty)

        await #expect(throws: ToolrollClientError.refused("Workspace host changed. Sign in again.")) {
            _ = try await clientOnRedirect.signInWithPassword(
                account: "alex",
                password: "secret-password-b4",
                expectedOrigin: "http://127.0.0.1:\(sink.port)"
            )
        }
        #expect(sink.receivedRequests.isEmpty)

        let sockets = SocketRecorder()
        let termStore = TerminalSessionStore(socketFactory: sockets.makeFactory())
        let priorClient = ToolrollClient(localSession: .stub(port: redirect307.port, account: "alice"), session: session)
        termStore.reset(for: priorClient)
        let priorGen = termStore.sessionGeneration
        let priorSession = try await termStore.attach(
            client: priorClient,
            terminalId: "44444444444444444444444444444444",
            program: "shell",
            branch: "main",
            expectedGeneration: priorGen
        )
        #expect(priorSession.isAttached == true)
        termStore.reset(for: nil)
        #expect(priorSession.isAttached == false)
        #expect(termStore.sessions.isEmpty)
        #expect(termStore.boundClient == nil)
        await #expect(throws: TerminalSessionStoreError.staleSession) {
            _ = try await termStore.attach(
                client: priorClient,
                terminalId: "late-term",
                program: "shell",
                branch: "main",
                expectedGeneration: priorGen
            )
        }

        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let storeSource = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/ToolrollApp/WorkbenchStore.swift"),
            encoding: .utf8
        )
        guard let connectStart = storeSource.range(of: "public func connectToLocalConsoleIfAvailable(") else {
            Issue.record("Missing connectToLocalConsoleIfAvailable in WorkbenchStore.swift")
            return
        }
        let connectTail = storeSource[connectStart.upperBound...]
        let connectEnd = connectTail.range(of: "\n    public func switchProfile(")?.lowerBound ?? connectTail.endIndex
        let connectBody = String(connectTail[..<connectEnd])
        #expect(connectBody.contains("resetWorkspaceForPendingLocalSignIn("))

        guard let resetStart = storeSource.range(of: "    func resetWorkspaceForPendingLocalSignIn(") else {
            Issue.record("Missing resetWorkspaceForPendingLocalSignIn in WorkbenchStore.swift")
            return
        }
        let resetTail = storeSource[resetStart.upperBound...]
        let resetEnd = resetTail.range(of: "\n    public func ")?.lowerBound
            ?? resetTail.range(of: "\n    private func ")?.lowerBound
            ?? resetTail.endIndex
        let resetBody = String(resetTail[..<resetEnd])
        #expect(resetBody.contains("client = nil"))
        #expect(resetBody.contains("resetTerminalWorkspaceState(for: nil)"))
        #expect(resetBody.contains("localSessionCookie = nil"))
        #expect(resetBody.contains("syncRoadmapAndDecideClient()"))

        guard let signInStart = storeSource.range(of: "public func signInWithPassword(") else {
            Issue.record("Missing signInWithPassword in WorkbenchStore.swift")
            return
        }
        let signInTail = storeSource[signInStart.upperBound...]
        let signInEnd = signInTail.range(of: "\n    @discardableResult")?.lowerBound ?? signInTail.endIndex
        let signInBody = String(signInTail[..<signInEnd])
        #expect(!signInBody.contains("if client == nil, let pending = pendingLocalConsole"))
        #expect(signInBody.contains("if let pending = pendingLocalConsole"))
    }

    @Test("Client-side 8-live and 16-kept cap preflight blocks /term/start while still allowing reuse")
    func clientSideCapPreflightBlocksTermStartBeforePost() async throws {
        let eightLiveSessions = (1...8).map { idx -> String in
            let taskField = idx == 1 ? #""task":"t-existing","run":1"# : #""task":null,"run":null"#
            return #"{"id":"\#(String(format: "%032x", idx))","repo":"/tmp/demo","project":"demo","program":"shell","branch":"b-\#(idx)","startedAt":"2026-12-10T20:00:00Z","endedAt":null,"exit":null,"cleanup":null,\#(taskField)}"#
        }.joined(separator: ",")
        let liveStateBody = #"{"available":true,"problem":null,"programs":["claude","codex","shell"],"projects":[{"path":"/tmp/demo","name":"demo"}],"sessions":[\#(eightLiveSessions)]}"#

        let liveServer = StubServer { req, _ in
            if req.path == "/term/state" {
                return .json(200, liveStateBody)
            }
            if req.path == "/term/start" {
                return .json(200, #"{"ok":true,"id":"should-never-start"}"#)
            }
            return .json(404, #"{"error":"not found"}"#)
        }
        let livePort = StubRegistry.register(liveServer)
        let liveClient = ToolrollClient(localSession: .stub(port: livePort), session: StubURLProtocol.session())

        await #expect(throws: TerminalSessionStoreError.liveLimitReached(limit: 8)) {
            _ = try await liveClient.startOrReuseTerminal(
                taskId: "t-new",
                project: "/tmp/demo",
                runId: 2,
                program: "shell",
                password: "pw"
            )
        }
        await #expect(throws: TerminalSessionStoreError.liveLimitReached(limit: 8)) {
            _ = try await liveClient.startNewTerminal(
                project: "/tmp/demo",
                program: "claude",
                password: "pw"
            )
        }
        let reused = try await liveClient.startOrReuseTerminal(
            taskId: "t-existing",
            project: "/tmp/demo",
            runId: 1,
            program: "shell",
            password: "pw",
            existingId: String(format: "%032x", 1)
        )
        #expect(reused.id == String(format: "%032x", 1))
        #expect(reused.reused == true)
        #expect(liveServer.requests.filter { $0.path == "/term/start" }.isEmpty)

        let sixteenEndedSessions = (1...16).map { idx -> String in
            return #"{"id":"\#(String(format: "%032x", idx))","repo":"/tmp/demo","project":"demo","program":"shell","branch":"b-\#(idx)","startedAt":"2026-12-10T20:00:00Z","endedAt":"2026-12-10T20:10:00Z","exit":{"code":0,"signal":null},"cleanup":"clean","task":null,"run":null}"#
        }.joined(separator: ",")
        let keptStateBody = #"{"available":true,"problem":null,"programs":["claude","codex","shell"],"projects":[{"path":"/tmp/demo","name":"demo"}],"sessions":[\#(sixteenEndedSessions)]}"#

        let keptServer = StubServer { req, _ in
            if req.path == "/term/state" {
                return .json(200, keptStateBody)
            }
            if req.path == "/term/start" {
                return .json(200, #"{"ok":true,"id":"should-never-start"}"#)
            }
            return .json(404, #"{"error":"not found"}"#)
        }
        let keptPort = StubRegistry.register(keptServer)
        let keptClient = ToolrollClient(localSession: .stub(port: keptPort), session: StubURLProtocol.session())

        await #expect(throws: TerminalSessionStoreError.keptLimitReached(limit: 16)) {
            _ = try await keptClient.startOrReuseTerminal(
                taskId: "t-new",
                project: "/tmp/demo",
                runId: 1,
                program: "shell",
                password: "pw"
            )
        }
        #expect(keptServer.requests.filter { $0.path == "/term/start" }.isEmpty)

        let store = TerminalSessionStore(socketFactory: SocketRecorder().makeFactory())
        store.syncSummaries((1...8).map { idx in
            makeSummary(
                id: "store-live-\(idx)",
                program: "shell",
                project: "demo",
                branch: "b-\(idx)",
                task: idx == 1 ? "t-existing" : nil
            )
        })
        #expect(throws: TerminalSessionStoreError.liveLimitReached(limit: 8)) {
            try store.validateCanStartOrReuseTerminal(
                taskId: "t-new",
                runId: 2,
                project: "demo",
                program: "shell",
                reuseExisting: true
            )
        }
        #expect(throws: TerminalSessionStoreError.liveLimitReached(limit: 8)) {
            try store.validateCanStartOrReuseTerminal(
                taskId: nil,
                runId: nil,
                project: "demo",
                program: "shell",
                reuseExisting: false
            )
        }
        try store.validateCanStartOrReuseTerminal(
            taskId: "t-existing",
            runId: 1,
            project: "demo",
            program: "shell",
            reuseExisting: true
        )

        let macRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let storeSource = try String(
            contentsOf: macRoot.appendingPathComponent("Sources/ToolrollApp/WorkbenchStore.swift"),
            encoding: .utf8
        )
        for signature in [
            "public func attachOrStartTerminal(",
            "public func startProjectTerminal(",
            "public func submitPendingTerminalStart(",
        ] {
            guard let start = storeSource.range(of: signature) else {
                Issue.record("Missing \(signature) in WorkbenchStore.swift")
                continue
            }
            let tail = storeSource[start.upperBound...]
            let nextFunc = tail.range(of: "\n    public func ")?.lowerBound
                ?? tail.range(of: "\n    private func ")?.lowerBound
                ?? tail.endIndex
            let body = String(tail[..<nextFunc])
            #expect(body.contains("validateCanStartOrReuseTerminal("), "\(signature) must preflight cap before starting")
        }
    }

    @Test("Failures from /term/state surface instead of being swallowed before cap preflight and block /term/start")
    func termStateFailureSurfacesAndBlocksTermStartBeforePreflight() async throws {
        let failingServer = StubServer { req, _ in
            if req.path == "/term/state" {
                return .json(500, #"{"error":"terminal state unavailable"}"#)
            }
            if req.path == "/login" {
                return .json(200, #"{"version":1,"account":"alice","cookie":{"name":"standing-orders_session","value":"s2"},"csrf":"c2","key":"k2","epoch":"e1","passwordSet":true}"#)
            }
            if req.path == "/term/start" {
                return .json(200, #"{"ok":true,"id":"should-never-start"}"#)
            }
            return .json(404, #"{"error":"not found"}"#)
        }
        let failingPort = StubRegistry.register(failingServer)
        let failingClient = ToolrollClient(
            localSession: .stub(port: failingPort, authMethod: .localOwnerProver),
            session: StubURLProtocol.session()
        )

        await #expect(throws: ToolrollClientError.self) {
            _ = try await failingClient.fetchTerminals()
        }
        await #expect(throws: ToolrollClientError.self) {
            _ = try await failingClient.startNewTerminal(project: "/tmp/demo", program: "shell", password: nil)
        }
        await #expect(throws: ToolrollClientError.self) {
            _ = try await failingClient.startOrReuseTerminal(taskId: "t-1", project: "/tmp/demo", runId: 1, program: "shell", password: nil)
        }
        #expect(failingServer.requests.filter { $0.path == "/term/start" || $0.path == "/login" }.isEmpty)

        let unavailableServer = StubServer { req, _ in
            if req.path == "/term/state" {
                return .json(200, #"{"available":false,"problem":"Terminals are disabled on this install.","programs":[],"projects":[{"path":"/tmp/demo","name":"demo"}],"sessions":[]}"#)
            }
            if req.path == "/term/start" {
                return .json(200, #"{"ok":true,"id":"should-never-start"}"#)
            }
            return .json(404, #"{"error":"not found"}"#)
        }
        let unavailablePort = StubRegistry.register(unavailableServer)
        let unavailableClient = ToolrollClient(
            localSession: .stub(port: unavailablePort, authMethod: .localOwnerProver),
            session: StubURLProtocol.session()
        )
        await #expect(throws: ToolrollClientError.refused("Terminals are disabled on this install.")) {
            _ = try await unavailableClient.startNewTerminal(project: "/tmp/demo", program: "shell", password: nil)
        }
        #expect(unavailableServer.requests.filter { $0.path == "/term/start" }.isEmpty)
    }
}
