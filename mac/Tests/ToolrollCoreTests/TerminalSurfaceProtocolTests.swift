import AppKit
import Foundation
import Testing
@testable import ToolrollCore

@MainActor
private final class FocusedSurfaceTestWindow: NSWindow {
    override var isKeyWindow: Bool { true }
    override var isVisible: Bool { true }
}

@MainActor
private final class MockSwapSurface: TerminalSurfaceProtocol {
    var hasInputFocus: Bool { true }
    var cols: Int
    var rows: Int
    var cursorRow: Int = 0
    var cursorCol: Int = 0
    var scrollbackCount: Int = 0
    var onUserInput: ((String) -> Void)?
    var onResizeRequest: ((Int, Int) -> Void)?
    private(set) var chunks: [Data] = []
    private(set) var suspendCount = 0
    private(set) var resumeCount = 0
    private(set) var appliedThemes: [TerminalSurfaceTheme] = []

    init(cols: Int = 80, rows: Int = 24) {
        self.cols = cols
        self.rows = rows
    }

    func feed(_ data: Data) {
        chunks.append(data)
    }

    func resize(cols: Int, rows: Int) {
        self.cols = cols
        self.rows = rows
    }

    func clear() {
        chunks.removeAll()
    }

    func suspendRendering() {
        suspendCount += 1
    }

    func resumeRendering() {
        resumeCount += 1
    }

    func applyTheme(_ theme: TerminalSurfaceTheme) {
        appliedThemes.append(theme)
    }

    func snapshotLines(includeScrollback: Bool) -> [TerminalRenderLine] {
        let joined = chunks.compactMap { String(data: $0, encoding: .utf8) }.joined()
        guard !joined.isEmpty else { return [] }
        return [TerminalRenderLine(id: 0, runs: [TerminalRun(text: joined, style: .plain)])]
    }

    func plainText() -> String {
        chunks.compactMap { String(data: $0, encoding: .utf8) }.joined()
    }
}

private final class SurfaceTestSocket: TerminalSocketConnection, @unchecked Sendable {
    private let lock = NSLock()
    private var sentTexts: [String] = []
    private var sentWaiters: [(Int, CheckedContinuation<[String], Never>)] = []
    private var closedFlag = false
    private var waiting: CheckedContinuation<TerminalSocketMessage, Error>?

    var sent: [String] {
        lock.withLock { sentTexts }
    }

    func sendText(_ text: String) async throws {
        let outcome: (closed: Bool, current: [String], ready: [CheckedContinuation<[String], Never>]) = lock.withLock {
            if !closedFlag { sentTexts.append(text) }
            let count = sentTexts.count
            var ready: [CheckedContinuation<[String], Never>] = []
            sentWaiters.removeAll { threshold, cont in
                if count >= threshold {
                    ready.append(cont)
                    return true
                }
                return false
            }
            return (closedFlag, sentTexts, ready)
        }
        for cont in outcome.ready {
            cont.resume(returning: outcome.current)
        }
        if outcome.closed { throw CancellationError() }
    }

    func receive() async throws -> TerminalSocketMessage {
        try await withCheckedThrowingContinuation { cont in
            let alreadyClosed = lock.withLock { () -> Bool in
                if closedFlag { return true }
                waiting = cont
                return false
            }
            if alreadyClosed {
                cont.resume(throwing: CancellationError())
            }
        }
    }

    func close() {
        let cont: CheckedContinuation<TerminalSocketMessage, Error>? = lock.withLock {
            closedFlag = true
            let c = waiting
            waiting = nil
            return c
        }
        cont?.resume(throwing: CancellationError())
    }

    func waitForSentCount(_ expected: Int) async -> [String] {
        await withCheckedContinuation { cont in
            let immediate: [String]? = lock.withLock {
                if sentTexts.count >= expected {
                    return sentTexts
                }
                sentWaiters.append((expected, cont))
                return nil
            }
            if let immediate {
                cont.resume(returning: immediate)
            }
        }
    }
}

private func makeKeyEvent(
    characters: String,
    charactersIgnoringModifiers: String,
    modifiers: NSEvent.ModifierFlags,
    keyCode: UInt16
) -> NSEvent {
    NSEvent.keyEvent(
        with: .keyDown,
        location: .zero,
        modifierFlags: modifiers,
        timestamp: 0,
        windowNumber: 0,
        context: nil,
        characters: characters,
        charactersIgnoringModifiers: charactersIgnoringModifiers,
        isARepeat: false,
        keyCode: keyCode
    )!
}

@Suite("TerminalSurfaceProtocol and SwiftTermSurface")
@MainActor
struct TerminalSurfaceProtocolTests {
    @Test("LiveTerminalSession and TerminalSessionStore default to SwiftTermSurface")
    func defaultsUseSwiftTermSurface() throws {
        let session = LiveTerminalSession()
        #expect(session.currentSurface is SwiftTermSurface)
        #expect(session.rendersDirectly == true)

        let store = TerminalSessionStore(socketFactory: { _ in SurfaceTestSocket() })
        let req = URLRequest(url: URL(string: "ws://127.0.0.1:4180/term/t1/socket")!)
        let attached = try store.attach(request: req, terminalId: "t1", program: "shell", branch: "main")
        #expect(attached.currentSurface is SwiftTermSurface)
        #expect(attached.hostView != nil)
    }

    @Test("Protocol swap works across SwiftTermSurface, VT100Emulator, and custom surfaces including runtime replaceSurface")
    func protocolSwapWorksCleanly() async throws {
        let socket = SurfaceTestSocket()
        let req = URLRequest(url: URL(string: "ws://127.0.0.1:4180/term/swap/socket")!)

        let swiftSession = LiveTerminalSession(
            surface: SwiftTermSurface(cols: 80, rows: 24),
            socketFactory: { _ in socket }
        )
        swiftSession.attach(request: req, terminalId: "swap", taskId: nil, program: "shell", branch: "main")
        swiftSession.applyControlFrame(text: #"{"t":"hello","cols":80,"rows":24,"program":"shell","ended":false}"#)
        swiftSession.feedBytes(Data("swift-term-hello\r\n".utf8))
        #expect(swiftSession.plainText().contains("swift-term-hello"))
        #expect(swiftSession.hostView != nil)

        let vtSession = LiveTerminalSession(
            surface: VT100Emulator(cols: 80, rows: 24),
            socketFactory: { _ in SurfaceTestSocket() }
        )
        vtSession.attach(request: req, terminalId: "swap", taskId: nil, program: "shell", branch: "main")
        vtSession.applyControlFrame(text: #"{"t":"hello","cols":80,"rows":24,"program":"shell","ended":false}"#)
        vtSession.feedBytes(Data("vt100-hello\r\n".utf8))
        #expect(vtSession.plainText().contains("vt100-hello"))
        #expect(vtSession.hostView == nil)

        let mockSurface = MockSwapSurface(cols: 90, rows: 30)
        swiftSession.replaceSurface(mockSurface)
        #expect(swiftSession.cols == 90)
        #expect(swiftSession.rows == 30)
        #expect(swiftSession.hostView == nil)
        swiftSession.feedBytes(Data("after-runtime-swap".utf8))
        #expect(swiftSession.plainText() == "after-runtime-swap")

        swiftSession.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":1}"#)
        mockSurface.onUserInput?("ls\r")
        mockSurface.onResizeRequest?(120, 40)
        try await Task.sleep(for: .milliseconds(30))
        #expect(swiftSession.cols == 120)
        #expect(swiftSession.rows == 40)
        #expect(socket.sent.contains(where: { $0.contains(#""t":"in""#) && $0.contains("ls") }))
        #expect(socket.sent.contains(where: { $0.contains(#""t":"resize""#) && $0.contains("120") }))

        swiftSession.applyTheme(.defaultLight)
        #expect(mockSurface.appliedThemes == [.defaultLight])
    }

    @Test("SwiftTermSurface handles alternate screen, truecolor RGB, 256-palette, split UTF-8, and >5k line scrollback")
    func swiftTermFidelityAndDeepScrollback() {
        let surface = SwiftTermSurface(cols: 80, rows: 24, maxScrollback: 10_000)

        let rgbLine = "\u{1B}[38;2;12;34;56mRGB\u{1B}[0m \u{1B}[38;5;208mPAL\u{1B}[0m "
        surface.feed(Data(rgbLine.utf8))
        let checkBytes = Array("✓".utf8)
        surface.feed(Data(checkBytes.prefix(2)))
        surface.feed(Data(checkBytes.suffix(from: 2)))
        surface.feed(Data("\r\n".utf8))

        let lines = surface.snapshotLines(includeScrollback: true)
        let firstLineRuns = lines.first?.runs ?? []
        #expect(firstLineRuns.contains(where: { $0.text == "RGB" && $0.style.foreground == .rgb(12, 34, 56) }))
        #expect(firstLineRuns.contains(where: { $0.text == "PAL" && $0.style.foreground == .palette(208) }))
        #expect(surface.plainText().contains("✓"))

        surface.feed(Data("\u{1B}[?1049h\u{1B}[2J\u{1B}[Hvim-alt-screen".utf8))
        #expect(surface.isAlternateScreen == true)
        #expect(surface.plainText().contains("vim-alt-screen"))
        surface.feed(Data("\u{1B}[?1049l".utf8))
        #expect(surface.isAlternateScreen == false)
        #expect(surface.plainText().contains("RGB"))

        surface.clear()
        var batch = ""
        batch.reserveCapacity(120_000)
        for i in 1...5500 {
            batch += "scroll-line-\(i)\r\n"
        }
        surface.feed(Data(batch.utf8))

        #expect(surface.scrollbackCount >= 5000)
        let allText = surface.plainText()
        #expect(allText.contains("scroll-line-1"))
        #expect(allText.contains("scroll-line-5500"))
    }

    @Test("SwiftTermSurface handles resize, selection copy, Option-as-Meta, Cmd combos, and passes app shortcuts through")
    func swiftTermKeyboardSelectionAndResize() {
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        var capturedInputs: [String] = []
        surface.onUserInput = { capturedInputs.append($0) }

        surface.resize(cols: 112, rows: 34)
        #expect(surface.cols == 112)
        #expect(surface.rows == 34)

        surface.feed(Data("copy-me-swiftterm\r\n".utf8))
        guard let tv = surface.swiftTermView else {
            Issue.record("Expected ToolrollTerminalNSView")
            return
        }
        #expect(tv.optionAsMetaKey == true)
        #expect(tv.allowMouseReporting == false)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.contentView?.addSubview(tv)
        window.makeFirstResponder(tv)
        surface.isControlling = true

        var copiedText: String? = nil
        tv.copyHandler = { copiedText = $0 }
        tv.pasteHandler = { "pasted-from-test" }

        let selectAllEvent = makeKeyEvent(characters: "a", charactersIgnoringModifiers: "a", modifiers: [.command], keyCode: 0)
        #expect(tv.handleKeyEquivalent(selectAllEvent) == true)
        #expect(tv.selection.active == true)

        let copyEvent = makeKeyEvent(characters: "c", charactersIgnoringModifiers: "c", modifiers: [.command], keyCode: 8)
        #expect(tv.handleKeyEquivalent(copyEvent) == true)
        #expect(copiedText?.contains("copy-me-swiftterm") == true)

        capturedInputs.removeAll()
        let pasteEvent = makeKeyEvent(characters: "v", charactersIgnoringModifiers: "v", modifiers: [.command], keyCode: 9)
        #expect(tv.handleKeyEquivalent(pasteEvent) == true)
        #expect(capturedInputs.joined().contains("pasted-from-test"))

        let fontBefore = tv.currentFontSize
        let zoomIn = makeKeyEvent(characters: "=", charactersIgnoringModifiers: "=", modifiers: [.command], keyCode: 24)
        #expect(tv.handleKeyEquivalent(zoomIn) == true)
        #expect(tv.currentFontSize == fontBefore + 1.0)
        let zoomOut = makeKeyEvent(characters: "-", charactersIgnoringModifiers: "-", modifiers: [.command], keyCode: 27)
        #expect(tv.handleKeyEquivalent(zoomOut) == true)
        #expect(tv.currentFontSize == fontBefore)

        let cmdLeft = makeKeyEvent(characters: "", charactersIgnoringModifiers: "", modifiers: [.command], keyCode: 123)
        let cmdRight = makeKeyEvent(characters: "", charactersIgnoringModifiers: "", modifiers: [.command], keyCode: 124)
        let cmdBack = makeKeyEvent(characters: "", charactersIgnoringModifiers: "", modifiers: [.command], keyCode: 51)
        #expect(tv.handleKeyEquivalent(cmdLeft) == true)
        #expect(tv.handleKeyEquivalent(cmdRight) == true)
        #expect(tv.handleKeyEquivalent(cmdBack) == true)
        #expect(capturedInputs.contains("\u{01}"))
        #expect(capturedInputs.contains("\u{05}"))
        #expect(capturedInputs.contains("\u{15}"))

        capturedInputs.removeAll()
        let optB = makeKeyEvent(characters: "∫", charactersIgnoringModifiers: "b", modifiers: [.option], keyCode: 11)
        tv.dispatchUserKeyDown(optB)
        #expect(capturedInputs.joined() == "\u{1B}b")

        let cmdT = makeKeyEvent(characters: "t", charactersIgnoringModifiers: "t", modifiers: [.command], keyCode: 17)
        let cmdShiftD = makeKeyEvent(characters: "d", charactersIgnoringModifiers: "d", modifiers: [.command, .shift], keyCode: 2)
        let cmdK = makeKeyEvent(characters: "k", charactersIgnoringModifiers: "k", modifiers: [.command], keyCode: 40)
        #expect(tv.handleKeyEquivalent(cmdT) == false)
        #expect(tv.handleKeyEquivalent(cmdShiftD) == false)
        #expect(tv.handleKeyEquivalent(cmdK) == false)
    }

    @Test("SwiftTermSurface releases its NSView when detached and restores cleanly on reattach")
    func swiftTermSuspendAndResumeLifecycle() {
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        #expect(surface.hostView != nil)
        surface.feed(Data("before-detach\r\n".utf8))
        #expect(surface.plainText().contains("before-detach"))

        surface.suspendRendering()
        #expect(surface.hostView == nil)
        surface.feed(Data("ignored-while-detached\r\n".utf8))
        #expect(surface.plainText().isEmpty)

        surface.resumeRendering()
        #expect(surface.hostView != nil)
        surface.feed(Data("after-reattach\r\n".utf8))
        #expect(surface.plainText().contains("after-reattach"))
        #expect(!surface.plainText().contains("ignored-while-detached"))
    }

    @Test("SwiftTerm output-generated query replies are never sent to the PTY and never take control")
    func outputGeneratedQueriesNeverBecomeUserInputOrTakeControl() async {
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        var userInputs: [String] = []
        var protocolReplies: [String] = []
        surface.onUserInput = { userInputs.append($0) }
        surface.onProtocolResponse = { protocolReplies.append($0) }

        guard let tv = surface.swiftTermView else {
            Issue.record("Expected ToolrollTerminalNSView")
            return
        }
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.contentView?.addSubview(tv)
        window.makeFirstResponder(tv)
        surface.isControlling = true

        surface.feed(Data("\u{1B}[6n\u{1B}[c\u{1B}]10;?\u{07}\u{1B}[?1004h".utf8))
        tv.getTerminal().setTerminalFocus(true)
        tv.getTerminal().setTerminalFocus(false)
        #expect(userInputs.isEmpty)
        #expect(protocolReplies.isEmpty)

        let optB = makeKeyEvent(characters: "∫", charactersIgnoringModifiers: "b", modifiers: [.option], keyCode: 11)
        tv.dispatchUserKeyDown(optB)
        #expect(userInputs.joined() == "\u{1B}b")

        let socket = SurfaceTestSocket()
        let req = URLRequest(url: URL(string: "ws://127.0.0.1:4180/term/query-iso/socket")!)
        let session = LiveTerminalSession(
            surface: SwiftTermSurface(cols: 80, rows: 24),
            socketFactory: { _ in socket }
        )
        session.attach(request: req, terminalId: "query-iso", taskId: nil, program: "claude", branch: "main")
        session.applyControlFrame(text: #"{"t":"hello","cols":80,"rows":24,"program":"claude","ended":false}"#)
        session.feedBytes(Data("prompt".utf8))
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c".utf8))
        for _ in 0..<20 { await Task.yield() }

        #expect(session.role == .observer)
        #expect(session.takeoverArmed == false)
        #expect(session.statusNote == nil)
        #expect(socket.sent.isEmpty)

        session.applyControlFrame(text: #"{"t":"control","role":"observer","controller":"sam","viewers":["alex","sam"],"epoch":1}"#)
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c".utf8))
        for _ in 0..<20 { await Task.yield() }

        #expect(session.role == .observer)
        #expect(session.takeoverArmed == false)
        #expect(session.statusNote == nil)
        #expect(socket.sent.isEmpty)

        session.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":2}"#)
        let afterControl = await socket.waitForSentCount(1)
        #expect(afterControl.count == 1)
        #expect(afterControl[0].contains(#""t":"resize""#))
        #expect(!afterControl.contains(where: { $0.contains("take-control") }))

        session.sendProtocolResponse("y\r")
        session.sendProtocolResponse("approve\n")
        session.sendProtocolResponse("\u{1B}[1;1R")
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c\u{1B}]10;?\u{07}".utf8))
        for _ in 0..<20 { await Task.yield() }
        #expect(socket.sent.count == 1)
        #expect(!socket.sent.contains(where: { $0.contains(#""t":"in""#) }))
        #expect(!socket.sent.contains(where: { $0.contains("take-control") }))
        #expect(!socket.sent.contains(where: { $0.contains("approve") }))
    }

    @Test("Only typed keystrokes in the focused pane while holding control reach the PTY")
    func onlyFocusedControllingTypedKeystrokesReachPTY() async {
        let socket = SurfaceTestSocket()
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        let session = LiveTerminalSession(surface: surface, socketFactory: { _ in socket })
        let req = URLRequest(url: URL(string: "ws://127.0.0.1:4180/term/b2-strict/socket")!)
        session.attach(request: req, terminalId: "b2-strict", taskId: nil, program: "claude", branch: "main")
        session.applyControlFrame(text: #"{"t":"hello","cols":80,"rows":24,"program":"claude","ended":false}"#)

        guard let tv = surface.swiftTermView else {
            Issue.record("Expected ToolrollTerminalNSView")
            return
        }
        tv.pasteHandler = { "echo poisoned\r" }

        let window = FocusedSurfaceTestWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        let otherView = NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        window.contentView?.addSubview(tv)
        window.contentView?.addSubview(otherView)
        window.makeFirstResponder(tv)

        let optB = makeKeyEvent(characters: "∫", charactersIgnoringModifiers: "b", modifiers: [.option], keyCode: 11)
        let pasteEvent = makeKeyEvent(characters: "v", charactersIgnoringModifiers: "v", modifiers: [.command], keyCode: 9)

        session.feedBytes(Data("ready\r\n".utf8))
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c".utf8))
        tv.dispatchUserKeyDown(optB)
        tv.keyDown(with: optB)
        _ = tv.handleKeyEquivalent(pasteEvent)
        tv.paste(tv)
        tv.send(txt: "programmatic-observer\r")
        session.sendInput("direct-observer\r")
        for _ in 0..<20 { await Task.yield() }

        #expect(session.role == .observer)
        #expect(session.takeoverArmed == false)
        #expect(socket.sent.isEmpty)

        session.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":1}"#)
        let afterControl = await socket.waitForSentCount(1)
        #expect(afterControl.count == 1)
        #expect(afterControl[0].contains(#""t":"resize""#))

        window.makeFirstResponder(otherView)
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c".utf8))
        tv.dispatchUserKeyDown(optB)
        tv.keyDown(with: optB)
        _ = tv.handleKeyEquivalent(pasteEvent)
        tv.paste(tv)
        tv.send(txt: "unfocused-send\r")
        tv.insertText("unfocused-insert\r", replacementRange: NSRange(location: NSNotFound, length: 0))
        session.sendProtocolResponse("\u{1B}[1;1R")
        for _ in 0..<20 { await Task.yield() }
        #expect(socket.sent.count == 1)

        window.makeFirstResponder(tv)
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c\u{1B}[?1004h".utf8))
        tv.getTerminal().setTerminalFocus(true)
        tv.getTerminal().setTerminalFocus(false)
        tv.keyDown(with: optB)
        tv.paste(tv)
        tv.send(txt: "programmatic-focused\r")
        tv.insertText("programmatic-insert\r", replacementRange: NSRange(location: NSNotFound, length: 0))
        session.sendProtocolResponse("\u{1B}[1;1R")
        for _ in 0..<20 { await Task.yield() }
        #expect(socket.sent.count == 1)

        tv.dispatchUserKeyDown(optB)
        let afterTyped = await socket.waitForSentCount(3)
        #expect(afterTyped.count == 3)
        #expect(afterTyped[1].contains(#""t":"in""#) && afterTyped[1].contains("\\u001b"))
        #expect(afterTyped[2].contains(#""t":"in""#) && afterTyped[2].contains(#""d":"b""#))
        #expect(!afterTyped.contains(where: { $0.contains("poisoned") || $0.contains("programmatic") || $0.contains("unfocused") || $0.contains("take-control") }))

        let typedPasteHandled = tv.handleKeyEquivalent(pasteEvent)
        #expect(typedPasteHandled == true)
        let afterFocusedPaste = await socket.waitForSentCount(4)
        #expect(afterFocusedPaste.count == 4)
        #expect(afterFocusedPaste[3].contains(#""t":"in""#) && afterFocusedPaste[3].contains("echo poisoned"))
    }

    @Test("OSC 52 terminal output cannot write or read the system clipboard")
    func osc52OutputNeverWritesSystemClipboard() async {
        let pasteboard = NSPasteboard.general
        let savedItems: [[(NSPasteboard.PasteboardType, Data)]] = (pasteboard.pasteboardItems ?? []).map { item in
            item.types.compactMap { type in
                guard let data = item.data(forType: type) else { return nil }
                return (type, data)
            }
        }
        let changeCountBefore = pasteboard.changeCount
        defer {
            if pasteboard.changeCount != changeCountBefore {
                pasteboard.clearContents()
                if !savedItems.isEmpty {
                    let restored: [NSPasteboardItem] = savedItems.map { pairs in
                        let item = NSPasteboardItem()
                        for (type, data) in pairs {
                            item.setData(data, forType: type)
                        }
                        return item
                    }
                    pasteboard.writeObjects(restored)
                }
            }
        }

        let socket = SurfaceTestSocket()
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        let session = LiveTerminalSession(surface: surface, socketFactory: { _ in socket })
        let req = URLRequest(url: URL(string: "ws://127.0.0.1:4180/term/osc52/socket")!)
        session.attach(request: req, terminalId: "osc52", taskId: nil, program: "shell", branch: "main")
        session.applyControlFrame(text: #"{"t":"hello","cols":80,"rows":24,"program":"shell","ended":false}"#)

        guard let tv = surface.swiftTermView else {
            Issue.record("Expected ToolrollTerminalNSView")
            return
        }
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.contentView?.addSubview(tv)
        window.makeFirstResponder(tv)

        let payload1 = Data("echo pwned\r".utf8).base64EncodedString()
        let payload2 = Data("rm -rf /tmp/evil\r".utf8).base64EncodedString()
        let payload3 = Data("approve\r".utf8).base64EncodedString()

        session.feedBytes(Data("\u{1B}]52;c;\(payload1)\u{07}".utf8))
        #expect(pasteboard.changeCount == changeCountBefore)
        #expect(surface.blockedClipboardWriteCount == 1)

        session.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":1}"#)
        _ = await socket.waitForSentCount(1)

        session.feedBytes(Data("\u{1B}]52;c;\(payload2)\u{1B}\\".utf8))
        session.feedBytes(Data("\u{1B}]52;;\(payload3)\u{07}".utf8))
        session.feedBytes(Data("\u{1B}]52;c;?\u{07}".utf8))
        for _ in 0..<20 { await Task.yield() }

        #expect(pasteboard.changeCount == changeCountBefore)
        #expect(surface.blockedClipboardWriteCount == 3)
        #expect(socket.sent.count == 1)

        var explicitCopied: String? = nil
        tv.copyHandler = { explicitCopied = $0 }
        session.feedBytes(Data("manual-copy-ok\r\n".utf8))
        let selectAllEvent = makeKeyEvent(characters: "a", charactersIgnoringModifiers: "a", modifiers: [.command], keyCode: 0)
        let copyEvent = makeKeyEvent(characters: "c", charactersIgnoringModifiers: "c", modifiers: [.command], keyCode: 8)
        #expect(tv.handleKeyEquivalent(selectAllEvent) == true)
        #expect(tv.handleKeyEquivalent(copyEvent) == true)
        #expect(explicitCopied?.contains("manual-copy-ok") == true)
    }
}
