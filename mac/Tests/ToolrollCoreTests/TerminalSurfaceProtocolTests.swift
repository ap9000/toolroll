import AppKit
import GhosttyTerminal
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

        capturedInputs.removeAll()
        #expect(tv.handleKeyEquivalent(makeKeyEvent(characters: "v", charactersIgnoringModifiers: "\u{43C}", modifiers: [.command], keyCode: 9)))
        #expect(capturedInputs.joined().contains("pasted-from-test"), "The V key of a Russian layout")

        let fontBefore = tv.currentFontSize
        let zoomIn = makeKeyEvent(characters: "=", charactersIgnoringModifiers: "=", modifiers: [.command], keyCode: 24)
        #expect(tv.handleKeyEquivalent(zoomIn) == true)
        #expect(tv.currentFontSize == fontBefore + 1.0)
        let zoomOut = makeKeyEvent(characters: "-", charactersIgnoringModifiers: "-", modifiers: [.command], keyCode: 27)
        #expect(tv.handleKeyEquivalent(zoomOut) == true)
        #expect(tv.currentFontSize == fontBefore)
        #expect(tv.handleKeyEquivalent(makeKeyEvent(characters: "1", charactersIgnoringModifiers: "+", modifiers: [.command, .shift], keyCode: 18)))
        #expect(tv.currentFontSize == fontBefore + 1.0, "Command-plus of a Swiss layout")
        #expect(tv.handleKeyEquivalent(zoomOut))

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
        session.applyControlFrame(text: #"{"t":"control","role":"observer","controller":null,"viewers":["operator"],"epoch":1}"#)
        #expect(session.role == .observer)
        #expect(socket.sent.isEmpty)
        session.feedBytes(Data("prompt".utf8))
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c".utf8))
        for _ in 0..<20 { await Task.yield() }

        #expect(session.role == .observer)
        #expect(session.takeoverArmed == false)
        #expect(session.statusNote == nil)
        #expect(socket.sent.isEmpty)

        session.applyControlFrame(text: #"{"t":"control","role":"observer","controller":"peer","viewers":["operator","peer"],"epoch":2}"#)
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c".utf8))
        for _ in 0..<20 { await Task.yield() }

        #expect(session.role == .observer)
        #expect(session.takeoverArmed == false)
        #expect(session.statusNote == nil)
        #expect(socket.sent.isEmpty)

        session.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"operator","viewers":["operator"],"epoch":3}"#)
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

@MainActor
@Suite("Ghostty terminal", .serialized)
struct GhosttyTerminalSurfaceProtocolTests {
    private func mount(_ surface: GhosttySurface) throws -> (NSWindow, GhosttyInputView) {
        _ = NSApplication.shared
        let view = try #require(surface.hostView as? GhosttyInputView, "\(surface.configurationIssue ?? "Missing view")")
        let window = InputWindow(contentRect: NSRect(x: 0, y: 0, width: 780, height: 360),
                                 styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = "Toolroll terminal fixture"
        view.frame = window.contentView!.bounds
        view.autoresizingMask = [.width, .height]
        window.contentView?.addSubview(view)
        window.layoutIfNeeded()
        window.makeFirstResponder(view)
        return (window, view)
    }

    private func key(_ window: NSWindow, _ value: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = [], printed: String? = nil) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags,
                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                         context: nil, characters: value, charactersIgnoringModifiers: printed ?? value, isARepeat: false,
                         keyCode: code)!
    }

    private final class InputWindow: NSWindow {
        override var isKeyWindow: Bool { true }
        override var isVisible: Bool { true }
    }

    private final class InputTarget: GhosttyInputTarget {
        var isReadyForOutput = true
        var finished = false
        var isControlling = true
        var onBlockedObserverInput: (() -> Void)?
        var inputEpoch = 0
        var bracketedPaste = false
        var applicationCursor = false
        var selectedText: String?
        var sent = [String]()
        func send(_ text: String) { sent.append(text) }
        func showFindBar() {}
    }

    @Test func appKitInputAndUntrustedSessionWrites() throws {
        _ = NSApplication.shared
        let surface = GhosttySurface()
        let session = try #require(surface.session)
        let view = GhosttyInputView(frame: NSRect(x: 0, y: 0, width: 620, height: 240))
        let target = InputTarget()
        view.owner = target
        let window = InputWindow(contentRect: view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView?.addSubview(view)
        try #require(window.makeFirstResponder(view))
        surface.onUserInput = target.send
        surface.onProtocolResponse = target.send
        surface.isControlling = true
        let queries = Data("\u{1b}[c\u{1b}[6n\u{1b}]10;?\u{7}\u{1b}[21t".utf8)
        surface.receiveReplay(queries)
        surface.feed(queries)
        for reply in ["\u{1b}[?62;c", "\u{1b}[2;3R", "\u{1b}]10;rgb:ffff/ffff/ffff\u{7}", "\u{1b}[I", "\u{1b}[<0;5;4M", "y\r"] {
            session.sendInput(Data(reply.utf8))
        }
        #expect(target.sent.isEmpty)
        view.readPaste = { "explicit" }
        view.keyDown(with: key(window, "a", 0))
        view.keyDown(with: key(window, "c", 8, .control))
        target.bracketedPaste = true
        _ = view.performKeyEquivalent(with: key(window, "v", 9, .command))
        #expect(target.sent == ["a", "\u{3}", "\u{1b}[200~explicit\u{1b}[201~"])
        target.isControlling = false
        view.keyDown(with: key(window, "x", 7))
        view.paste(nil)
        target.isControlling = true
        window.makeFirstResponder(nil)
        view.keyDown(with: key(window, "x", 7))
        view.paste(nil)
        #expect(target.sent.count == 3)
    }

    @Test func fragmentedClipboardRequestsAndModes() {
        var output = GhosttyOutput()
        let bytes = "a\u{1b}]52;c;?\u{7}b\u{1b}]5522;type=write;YQ==\u{7}c\u{1b}[?1;2004h"
        let filtered = bytes.utf8.flatMap { output.filter(Data([$0])) }
        #expect(String(decoding: filtered, as: UTF8.self) == "a\u{18}b\u{18}c\u{1b}[?1;2004h")
        #expect(output.bracketedPaste && output.applicationCursor)
        let stBytes = "x\u{1b}]52;c;VGVzdA==\u{1b}\\y\u{1b}]5522;type=read\u{1b}\\z"
        let stFiltered = stBytes.utf8.flatMap { output.filter(Data([$0])) }
        #expect(String(decoding: stFiltered, as: UTF8.self) == "x\u{18}y\u{18}z")
        _ = output.filter(Data("\u{1b}[?2004l".utf8))
        #expect(!output.bracketedPaste && output.applicationCursor)
    }

    @Test func optionMetaCtrlCmdEditingAndBracketedPasteSanitization() throws {
        _ = NSApplication.shared
        let view = GhosttyInputView(frame: NSRect(x: 0, y: 0, width: 620, height: 240))
        let target = InputTarget()
        view.owner = target
        let window = InputWindow(contentRect: view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView?.addSubview(view)
        try #require(window.makeFirstResponder(view))

        view.keyDown(with: key(window, "b", 11, .option))
        view.keyDown(with: key(window, "f", 3, .option))
        view.keyDown(with: key(window, ".", 47, .option))
        view.keyDown(with: key(window, "6", 22, .control))
        view.keyDown(with: key(window, "2", 19, .control))
        view.keyDown(with: key(window, "-", 27, .control))
        #expect(target.sent == ["\u{1b}b", "\u{1b}f", "\u{1b}.", "\u{1e}", "\u{00}", "\u{1f}"])

        target.sent.removeAll()
        #expect(view.performKeyEquivalent(with: key(window, "\u{7f}", 51, .command)))
        #expect(view.performKeyEquivalent(with: key(window, "", 123, .command)))
        #expect(view.performKeyEquivalent(with: key(window, "", 124, .command)))
        #expect(target.sent == ["\u{15}", "\u{01}", "\u{05}"])

        #expect(!view.performKeyEquivalent(with: key(window, "f", 3, [.command, .shift])))
        #expect(!view.performKeyEquivalent(with: key(window, "c", 8, .command)))

        target.sent.removeAll()
        target.bracketedPaste = true
        #expect(GhosttyInputView.sanitizedPaste("safe\u{1b}[201~injected\u{1b}[200~ok", bracketed: true) == "\u{1b}[200~safeinjectedok\u{1b}[201~")
        view.readPaste = { "plain-text" }
        #expect(view.performKeyEquivalent(with: key(window, "v", 9, .command)))
        #expect(target.sent == ["\u{1b}[200~plain-text\u{1b}[201~"])

        target.sent.removeAll()
        #expect(view.performKeyEquivalent(with: key(window, "v", 9, .command, printed: "\u{43C}")))
        #expect(target.sent == ["\u{1b}[200~plain-text\u{1b}[201~"], "The V key of a Russian layout")
        #expect(view.performKeyEquivalent(with: key(window, "1", 18, [.command, .shift], printed: "+")), "Command-plus of a Swiss layout")

        target.sent.removeAll()
        view.readPaste = { "line1\nline2" }
        #expect(view.performKeyEquivalent(with: key(window, "v", 9, .command)))
        #expect(target.sent.isEmpty)
        if let sheet = window.attachedSheet {
            window.endSheet(sheet, returnCode: .alertFirstButtonReturn)
        }
    }

    @Test func mouseCommittedImeAndUnsolicitedInsertRejection() throws {
        _ = NSApplication.shared
        let view = GhosttyInputView(frame: NSRect(x: 0, y: 0, width: 620, height: 240))
        let target = InputTarget()
        view.owner = target
        let window = InputWindow(contentRect: view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView?.addSubview(view)
        try #require(window.makeFirstResponder(view))

        let noRange = NSRange(location: NSNotFound, length: 0)
        view.interpretEvents = { [weak view] _ in
            view?.setMarkedText("nihon", selectedRange: NSRange(location: 5, length: 0), replacementRange: noRange)
        }

        view.keyDown(with: key(window, "n", 45))
        #expect(view.hasMarkedText())
        #expect(target.sent.isEmpty)

        view.insertText("日本", replacementRange: noRange)
        #expect(!view.hasMarkedText())
        #expect(target.sent == ["日本"])

        view.insertText("uninvited", replacementRange: noRange)
        #expect(target.sent == ["日本"])

        view.setMarkedText("spoof", selectedRange: NSRange(location: 5, length: 0), replacementRange: noRange)
        #expect(!view.hasMarkedText())
        view.insertText("spoofed", replacementRange: noRange)
        #expect(target.sent == ["日本"])

        view.keyDown(with: key(window, "n", 45))
        #expect(view.hasMarkedText())
        view.setMarkedText("日本", selectedRange: NSRange(location: 2, length: 0), replacementRange: noRange)
        #expect(view.hasMarkedText())
        view.insertText("日本語", replacementRange: noRange)
        #expect(!view.hasMarkedText())
        #expect(target.sent == ["日本", "日本語"])

        view.keyDown(with: key(window, "n", 45))
        #expect(view.hasMarkedText())
        target.inputEpoch += 1
        view.insertText("stale-epoch", replacementRange: noRange)
        #expect(!view.hasMarkedText())
        #expect(target.sent == ["日本", "日本語"])

        view.keyDown(with: key(window, "n", 45))
        #expect(view.hasMarkedText())
        target.isControlling = false
        view.insertText("lost-control", replacementRange: noRange)
        #expect(!view.hasMarkedText())
        #expect(target.sent == ["日本", "日本語"])

        target.isControlling = true
        view.keyDown(with: key(window, "n", 45))
        #expect(view.hasMarkedText())
        window.makeFirstResponder(nil)
        view.insertText("lost-focus", replacementRange: noRange)
        #expect(!view.hasMarkedText())
        #expect(target.sent == ["日本", "日本語"])

        try #require(window.makeFirstResponder(view))
        view.keyDown(with: key(window, "n", 45))
        #expect(view.hasMarkedText())
        target.finished = true
        view.insertText("after-exit", replacementRange: noRange)
        #expect(!view.hasMarkedText())
        #expect(target.sent == ["日本", "日本語"])
    }

    @Test func optionAsMetaPolicyInternationalLayoutsAndDeadKeys() throws {
        let saved = UserDefaults.standard.string(forKey: TerminalOptionAsMeta.preferenceKey)
        defer {
            if let saved {
                UserDefaults.standard.set(saved, forKey: TerminalOptionAsMeta.preferenceKey)
            } else {
                UserDefaults.standard.removeObject(forKey: TerminalOptionAsMeta.preferenceKey)
            }
        }
        UserDefaults.standard.removeObject(forKey: TerminalOptionAsMeta.preferenceKey)
        #expect(TerminalOptionAsMeta.preferred == .left)
        UserDefaults.standard.set(TerminalOptionAsMeta.right.rawValue, forKey: TerminalOptionAsMeta.preferenceKey)
        #expect(TerminalOptionAsMeta.preferred == .right)

        _ = NSApplication.shared
        let view = GhosttyInputView(frame: NSRect(x: 0, y: 0, width: 620, height: 240))
        let target = InputTarget()
        view.owner = target
        var policy: TerminalOptionAsMeta = .left
        view.optionAsMeta = { policy }
        let window = InputWindow(contentRect: view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView?.addSubview(view)
        try #require(window.makeFirstResponder(view))

        let leftOption = NSEvent.ModifierFlags(rawValue: NSEvent.ModifierFlags.option.rawValue | UInt(NX_DEVICELALTKEYMASK))
        let rightOption = NSEvent.ModifierFlags(rawValue: NSEvent.ModifierFlags.option.rawValue | UInt(NX_DEVICERALTKEYMASK))
        let rightOptionShift = NSEvent.ModifierFlags(rawValue: rightOption.rawValue | NSEvent.ModifierFlags.shift.rawValue)
        let noRange = NSRange(location: NSNotFound, length: 0)

        func layoutKey(_ characters: String, ignoring: String, code: UInt16, flags: NSEvent.ModifierFlags) -> NSEvent {
            NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags,
                             timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                             context: nil, characters: characters, charactersIgnoringModifiers: ignoring,
                             isARepeat: false, keyCode: code)!
        }

        var deadAccent: String?
        view.interpretEvents = { [weak view] events in
            guard let view, let event = events.first else { return }
            let chars = event.characters ?? ""
            if chars.isEmpty {
                let mark = event.charactersIgnoringModifiers == "^" ? "^" : "´"
                deadAccent = mark
                view.setMarkedText(mark, selectedRange: NSRange(location: 1, length: 0), replacementRange: noRange)
                return
            }
            if let accent = deadAccent {
                deadAccent = nil
                let composed = (accent == "´" && chars == "e") ? "é" : (accent == "^" && chars == "e") ? "ê" : accent + chars
                view.insertText(composed, replacementRange: noRange)
                return
            }
            view.insertText(chars, replacementRange: noRange)
        }

        view.keyDown(with: layoutKey("∫", ignoring: "b", code: 11, flags: leftOption))
        view.keyDown(with: layoutKey("@", ignoring: "l", code: 37, flags: rightOption))
        view.keyDown(with: layoutKey("|", ignoring: "7", code: 26, flags: rightOption))
        view.keyDown(with: layoutKey("\\", ignoring: "7", code: 26, flags: rightOptionShift))
        view.keyDown(with: layoutKey("", ignoring: "e", code: 14, flags: rightOption))
        #expect(view.hasMarkedText())
        view.keyDown(with: layoutKey("e", ignoring: "e", code: 14, flags: []))
        view.keyDown(with: layoutKey("", ignoring: "^", code: 10, flags: []))
        #expect(view.hasMarkedText())
        view.keyDown(with: layoutKey("e", ignoring: "e", code: 14, flags: []))
        #expect(target.sent == ["\u{1b}b", "@", "|", "\\", "é", "ê"])

        target.sent.removeAll()
        policy = .right
        view.keyDown(with: layoutKey("∫", ignoring: "b", code: 11, flags: rightOption))
        view.keyDown(with: layoutKey("@", ignoring: "l", code: 37, flags: leftOption))
        #expect(target.sent == ["\u{1b}b", "@"])

        target.sent.removeAll()
        policy = .both
        view.keyDown(with: layoutKey("∫", ignoring: "b", code: 11, flags: leftOption))
        view.keyDown(with: layoutKey("∫", ignoring: "b", code: 11, flags: rightOption))
        #expect(target.sent == ["\u{1b}b", "\u{1b}b"])

        target.sent.removeAll()
        policy = .off
        view.keyDown(with: layoutKey("@", ignoring: "l", code: 37, flags: leftOption))
        view.keyDown(with: layoutKey("|", ignoring: "7", code: 26, flags: rightOption))
        view.keyDown(with: layoutKey("", ignoring: "e", code: 14, flags: leftOption))
        #expect(view.hasMarkedText())
        view.keyDown(with: layoutKey("e", ignoring: "e", code: 14, flags: []))
        #expect(target.sent == ["@", "|", "é"])
    }

    @Test func ghosttyConfigurationDefaultsAndCursorContrast() {
        let saved = UserDefaults.standard.string(forKey: TerminalEngine.preferenceKey)
        defer {
            if let saved {
                UserDefaults.standard.set(saved, forKey: TerminalEngine.preferenceKey)
            } else {
                UserDefaults.standard.removeObject(forKey: TerminalEngine.preferenceKey)
            }
        }
        UserDefaults.standard.removeObject(forKey: TerminalEngine.preferenceKey)
        #expect(TerminalEngine.preferred == .ghostty)
        UserDefaults.standard.set(TerminalEngine.swiftTerm.rawValue, forKey: TerminalEngine.preferenceKey)
        #expect(TerminalEngine.preferred == .swiftTerm)

        let lightConfig = TerminalSurfaceTheme.defaultLight.ghosttyConfig(blinkCursor: true)
        #expect(lightConfig.contains("font-family = SF Mono") || lightConfig.contains("font-family = Menlo"))
        #expect(lightConfig.contains("cursor-style-blink = true"))
        #expect(lightConfig.contains("window-padding-balance = true"))
        #expect(!lightConfig.contains("cursor-color = 000000"))
        #expect(TerminalSurfaceTheme.defaultDark.ghosttyConfig(blinkCursor: false).contains("cursor-style-blink = false"))
    }

    @Test func configurationRejection() {
        _ = NSApplication.shared
        let surface = GhosttySurface()
        surface.installController(TerminalController(configSource: .generated("bad-toolroll-option = true"), theme: .init()))
        #expect(surface.configurationIssue != nil)
        #expect(surface.session == nil)
        #expect(!(surface.hostView is GhosttyInputView))
    }

    @Test func rendererAndWindow() async throws {
        _ = NSApplication.shared
        let surface = GhosttySurface()
        let (window, _) = try mount(surface)
        defer { window.close() }
        if MTLCreateSystemDefaultDevice() == nil {
            #expect(surface.configurationIssue != nil)
            #expect(!surface.isReadyForOutput)
            #expect(!surface.hasInputFocus)
            return
        }
        guard surface.isReadyForOutput else { return }
        try await inputOriginAndClipboard()
        try configurationAndLifecycle()
    }

    private func inputOriginAndClipboard() async throws {
        _ = NSApplication.shared
        let surface = try #require(makeTerminalSurface(engine: .ghostty) as? GhosttySurface)
        let (window, view) = try mount(surface)
        defer { window.close() }
        try #require(surface.isReadyForOutput)
        let session = try #require(surface.session)
        var inputs = [String]()
        surface.onUserInput = { inputs.append($0) }
        surface.onProtocolResponse = { inputs.append($0) }
        surface.isControlling = true
        let clipboard = NSPasteboard.general.changeCount
        let queries = Data("\u{1b}[c\u{1b}[>c\u{1b}[5n\u{1b}[6n\u{1b}[21t\u{1b}]10;?\u{7}\u{1b}]11;?\u{7}".utf8)
        surface.receiveReplay(queries)
        surface.feed(queries)
        let modes = "\u{1b}[?1004h\u{1b}[?1003h\u{1b}[?1006h\u{1b}[?2004h"
        let requests = "\u{1b}]52;c;?\u{7}\u{1b}]52;c;VGVzdA==\u{7}\u{1b}]5522;type=read\u{1b}\\\u{1b}]5522;type=write;VGVzdA==\u{1b}\\"
        for byte in (modes + requests + "ready").utf8 { surface.feed(Data([byte])) }
        try #require(session.waitForPendingOutput())
        #expect(surface.plainText().contains("ready"))
        #expect(!surface.plainText().contains("VGVzdA"))
        #expect(NSPasteboard.general.changeCount == clipboard)
        window.makeFirstResponder(nil)
        view.sendMousePos(x: 12, y: 15)
        view.keyDown(with: key(window, "x", 7))
        window.makeFirstResponder(view)
        view.insertText("uninvited", replacementRange: NSRange(location: 0, length: 0))
        session.sendInput(Data("untrusted".utf8))
        #expect(inputs.isEmpty)
        #expect(surface.hasInputFocus)
        surface.feed(queries)
        view.keyDown(with: key(window, "a", 0))
        view.keyDown(with: key(window, "c", 8, .control))
        view.readPaste = { "paste once" }
        _ = view.performKeyEquivalent(with: key(window, "v", 9, .command))
        try #require(session.waitForPendingOutput())
        #expect(inputs == ["a", "\u{3}", "\u{1b}[200~paste once\u{1b}[201~"])
        surface.isControlling = false
        view.keyDown(with: key(window, "z", 6))
        view.paste(nil)
        #expect(inputs.count == 3)
    }

    private func configurationAndLifecycle() throws {
        _ = NSApplication.shared
        #expect(makeTerminalSurface(engine: .swiftTerm) is SwiftTermSurface)
        let surface = GhosttySurface()
        let (window, view) = try mount(surface)
        defer { window.close() }
        try #require(surface.isReadyForOutput)
        let session = try #require(surface.session)
        surface.feed(Data(String(repeating: "history\r\n", count: 100).utf8))
        try #require(session.waitForPendingOutput())
        surface.showFindBar()
        #expect(view.performBindingAction("search:history"))
        #expect(view.performBindingAction("end_search"))
        let data = Data("first\r\n\u{1b}[32m界\u{1b}[0m".utf8)
        for byte in data { surface.receiveReplay(Data([byte])) }
        try #require(session.waitForPendingOutput())
        #expect(surface.plainText().contains("界"))
        surface.applyTheme(.defaultLight)
        #expect(surface.configurationIssue == nil)
        surface.feed(Data("\u{1b}[?1049h\u{1b}[2J\u{1b}[Hediting".utf8))
        try #require(session.waitForPendingOutput())
        #expect(surface.isAlternateScreen && surface.plainText().contains("editing"))
        surface.feed(Data("\u{1b}[?1049l".utf8))
        try #require(session.waitForPendingOutput())
        #expect(!surface.isAlternateScreen && surface.plainText().contains("first"))
        view.selectAll(nil)
        #expect(surface.selectedText?.contains("first") == true)
        surface.feed(Data("done".utf8))
        surface.finish(code: 0, signal: nil)
        try #require(session.waitForPendingOutput())
        #expect(surface.plainText().contains("done"))
        surface.suspendRendering()
        #expect(!surface.isReadyForOutput && surface.hostView == nil)
        surface.resumeRendering()
        #expect(surface.hostView !== view)
    }
}
