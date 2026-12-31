import AppKit
import GhosttyTerminal
import Foundation
import Testing
import ToolrollShared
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
        let req = URLRequest(url: URL(string: "ws://terminal.invalid/term/t1/socket")!)
        let attached = try store.attach(request: req, terminalId: "t1", program: "shell", branch: "main")
        #expect(attached.currentSurface is SwiftTermSurface)
        #expect(attached.hostView != nil)
    }

    @Test("Protocol swap works across SwiftTermSurface, VT100Emulator, and custom surfaces including runtime replaceSurface")
    func protocolSwapWorksCleanly() async throws {
        let socket = SurfaceTestSocket()
        let req = URLRequest(url: URL(string: "ws://terminal.invalid/term/swap/socket")!)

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
        #expect(tv.allowMouseReporting == true)

        let window = FocusedSurfaceTestWindow(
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
        let zoomReset = makeKeyEvent(characters: "0", charactersIgnoringModifiers: "0", modifiers: [.command], keyCode: 29)
        #expect(tv.handleKeyEquivalent(zoomReset) == true)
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
        tv.dispatchUserKeyDown(cmdK)
        tv.dispatchUserKeyDown(copyEvent)
        #expect(capturedInputs.joined() == "\u{1B}b")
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
        let window = FocusedSurfaceTestWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.contentView?.addSubview(tv)
        window.makeFirstResponder(tv)
        surface.isControlling = true

        surface.receiveReplay(Data("\u{1B}[?u\u{1B}[?".utf8))
        surface.feed(Data("u\u{1B}[?u\u{1B}[6n\u{1B}[c\u{1B}]10;?\u{07}\u{1B}[?1004h".utf8))
        tv.getTerminal().setTerminalFocus(true)
        tv.getTerminal().setTerminalFocus(false)
        #expect(userInputs.isEmpty)
        #expect(protocolReplies.isEmpty)

        let optB = makeKeyEvent(characters: "∫", charactersIgnoringModifiers: "b", modifiers: [.option], keyCode: 11)
        tv.dispatchUserKeyDown(optB)
        #expect(userInputs.joined() == "\u{1B}b")

        let socket = SurfaceTestSocket()
        let req = URLRequest(url: URL(string: "ws://terminal.invalid/term/query-iso/socket")!)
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
    func onlyFocusedControllingTypedKeystrokesReachPTY() async throws {
        let socket = SurfaceTestSocket()
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        let session = LiveTerminalSession(surface: surface, socketFactory: { _ in socket })
        let req = URLRequest(url: URL(string: "ws://terminal.invalid/term/b2-strict/socket")!)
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
        #expect(socket.sent.count == 3)
        let pasteSheet = try #require(window.attachedSheet)
        window.endSheet(pasteSheet, returnCode: .alertSecondButtonReturn)
        let afterFocusedPaste = await socket.waitForSentCount(4)
        #expect(afterFocusedPaste.count == 4)
        let sent = try #require(JSONSerialization.jsonObject(with: Data(afterFocusedPaste[3].utf8)) as? [String: String])
        #expect(sent == ["t": "in", "d": "echo poisoned "])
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
        let req = URLRequest(url: URL(string: "ws://terminal.invalid/term/osc52/socket")!)
        session.attach(request: req, terminalId: "osc52", taskId: nil, program: "shell", branch: "main")
        session.applyControlFrame(text: #"{"t":"hello","cols":80,"rows":24,"program":"shell","ended":false}"#)

        guard let tv = surface.swiftTermView else {
            Issue.record("Expected ToolrollTerminalNSView")
            return
        }
        let window = FocusedSurfaceTestWindow(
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

    @Test("SwiftTerm paste safety blocks hidden markers and requires review for multiline or stripped markers")
    func swiftTermPasteSafetyBlocksHiddenMarkers() async throws {
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        var captured: [String] = []
        surface.onUserInput = { captured.append($0) }
        let tv = try #require(surface.swiftTermView)
        let pasteEvent = makeKeyEvent(characters: "v", charactersIgnoringModifiers: "v", modifiers: [.command], keyCode: 9)

        let attackWindow = FocusedSurfaceTestWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        attackWindow.isReleasedWhenClosed = false
        attackWindow.contentView?.addSubview(tv)
        attackWindow.makeFirstResponder(tv)
        surface.isControlling = true
        surface.feed(Data("\u{1B}[?2004h".utf8))

        let attacks = [
            "\u{1B}[\u{1B}[201~201~rm -rf /\r",
            "\u{1B}[2\u{1B}[201~01~echo pwn\r",
            "ok\u{1B}\u{1B}[200~[201~echo pwn\r",
            "\u{9B}201~echo pwn\r",
            "\u{1B}[20\u{200B}1~echo pwn\r",
            "safe\u{202E}evil",
        ]
        for attack in attacks {
            #expect(TerminalPaste(attack, bracketed: true) == nil)
        }
        tv.pasteHandler = { attacks[0] }
        #expect(tv.handleKeyEquivalent(pasteEvent) == true)
        if let sheet = attackWindow.attachedSheet {
            attackWindow.endSheet(sheet, returnCode: .alertFirstButtonReturn)
        }
        #expect(captured.isEmpty)
        tv.removeFromSuperview()
        attackWindow.close()

        let reviewWindow = FocusedSurfaceTestWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        reviewWindow.isReleasedWhenClosed = false
        reviewWindow.contentView?.addSubview(tv)
        reviewWindow.makeFirstResponder(tv)
        tv.pasteHandler = { "safe\u{1B}[201~ok" }
        #expect(tv.handleKeyEquivalent(pasteEvent) == true)
        #expect(captured.isEmpty)
        let reviewSheet = try #require(reviewWindow.attachedSheet)
        surface.feed(Data("\u{1B}[?2004l\u{1B}[?2004h".utf8))
        reviewWindow.endSheet(reviewSheet, returnCode: .alertSecondButtonReturn)
        for _ in 0..<20 { await Task.yield() }
        #expect(captured.isEmpty)
        tv.removeFromSuperview()
        reviewWindow.close()

        let confirmWindow = FocusedSurfaceTestWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        confirmWindow.isReleasedWhenClosed = false
        defer { confirmWindow.close() }
        confirmWindow.contentView?.addSubview(tv)
        confirmWindow.makeFirstResponder(tv)
        surface.feed(Data("\u{1B}[?2004h".utf8))
        tv.pasteHandler = { "line1\nline2" }
        #expect(tv.handleKeyEquivalent(pasteEvent) == true)
        #expect(captured.isEmpty)
        let confirmSheet = try #require(confirmWindow.attachedSheet)
        confirmWindow.endSheet(confirmSheet, returnCode: .alertSecondButtonReturn)
        for _ in 0..<20 { await Task.yield() }
        #expect(captured == ["\u{1B}[200~line1 line2\u{1B}[201~"])

        captured.removeAll()
        tv.pasteHandler = { "plain-safe" }
        #expect(tv.handleKeyEquivalent(pasteEvent) == true)
        #expect(captured == ["\u{1B}[200~plain-safe\u{1B}[201~"])
    }

    @Test("SwiftTerm mouse reporting respects focus, control, Shift override, cell dedup, Kitty events, and shortcuts")
    func swiftTermMouseReportingAndShortcuts() throws {
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        var captured: [String] = []
        surface.onUserInput = { captured.append($0) }
        let tv = try #require(surface.swiftTermView)
        tv.frame = NSRect(x: 0, y: 0, width: 640, height: 384)
        let window = FocusedSurfaceTestWindow(
            contentRect: tv.frame,
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView?.addSubview(tv)
        window.makeFirstResponder(tv)
        surface.isControlling = true
        surface.feed(Data("\u{1B}[?1003h\u{1B}[?1006h".utf8))

        func mouse(_ type: NSEvent.EventType, x: CGFloat, y: CGFloat, flags: NSEvent.ModifierFlags = []) -> NSEvent {
            NSEvent.mouseEvent(
                with: type,
                location: NSPoint(x: x, y: y),
                modifierFlags: flags,
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 1,
                clickCount: 1,
                pressure: 1
            )!
        }

        tv.mouseDown(with: mouse(.leftMouseDown, x: 40, y: 360))
        tv.mouseUp(with: mouse(.leftMouseUp, x: 40, y: 360))
        #expect(captured.count == 2)
        #expect(captured[0].hasPrefix("\u{1B}[<0;") && captured[0].hasSuffix("M"))
        #expect(captured[1].hasPrefix("\u{1B}[<0;") && captured[1].hasSuffix("m"))

        captured.removeAll()
        #expect(tv.menu(for: mouse(.rightMouseDown, x: 40, y: 360)) == nil)
        tv.rightMouseDown(with: mouse(.rightMouseDown, x: 40, y: 360))
        tv.rightMouseUp(with: mouse(.rightMouseUp, x: 40, y: 360))
        #expect(captured.count == 2)
        #expect(captured[0].hasPrefix("\u{1B}[<2;") && captured[0].hasSuffix("M"))
        #expect(captured[1].hasPrefix("\u{1B}[<2;") && captured[1].hasSuffix("m"))

        captured.removeAll()
        tv.mouseMoved(with: mouse(.mouseMoved, x: 41, y: 360))
        #expect(captured.isEmpty)
        #expect(tv.dispatchUserMouseMoved(mouse(.mouseMoved, x: 41, y: 360)) == true)
        #expect(tv.dispatchUserMouseMoved(mouse(.mouseMoved, x: 42, y: 360)) == false)
        #expect(captured.count == 1)
        #expect(captured[0].hasPrefix("\u{1B}[<35;"))

        captured.removeAll()
        tv.mouseDown(with: mouse(.leftMouseDown, x: 40, y: 360, flags: .shift))
        tv.mouseUp(with: mouse(.leftMouseUp, x: 40, y: 360))
        #expect(captured.isEmpty)

        surface.isControlling = false
        tv.mouseDown(with: mouse(.leftMouseDown, x: 40, y: 360))
        tv.mouseUp(with: mouse(.leftMouseUp, x: 40, y: 360))
        #expect(tv.dispatchUserMouseMoved(mouse(.mouseMoved, x: 80, y: 360)) == false)
        #expect(captured.isEmpty)

        surface.isControlling = true
        surface.feed(Data("\u{1B}[?1003l\u{1B}[?1006l\u{1B}[>11u".utf8))
        let keyUpEvent = NSEvent.keyEvent(
            with: .keyUp,
            location: .zero,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber,
            context: nil,
            characters: "a",
            charactersIgnoringModifiers: "a",
            isARepeat: false,
            keyCode: 0
        )!
        let modDownEvent = NSEvent.keyEvent(
            with: .flagsChanged,
            location: .zero,
            modifierFlags: [.shift],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber,
            context: nil,
            characters: "",
            charactersIgnoringModifiers: "",
            isARepeat: false,
            keyCode: 56
        )!
        tv.dispatchUserKeyUp(keyUpEvent)
        tv.dispatchUserFlagsChanged(modDownEvent)
        #expect(captured.contains(where: { $0.contains(":3u") }))
        #expect(captured.contains(where: { $0.contains("57441") }))
        surface.feed(Data("\u{1B}[<u".utf8))

        var promptHistory = ""
        for idx in 1...40 {
            promptHistory += "\u{1B}]133;A\u{07}$ prompt-\(idx)\u{1B}]133;B\u{07}\r\noutput-\(idx)\r\n"
        }
        surface.feed(Data(promptHistory.utf8))
        let yBefore = tv.getTerminal().buffer.yDisp
        let cmdUp = makeKeyEvent(characters: "", charactersIgnoringModifiers: "", modifiers: [.command], keyCode: 126)
        let cmdDown = makeKeyEvent(characters: "", charactersIgnoringModifiers: "", modifiers: [.command], keyCode: 125)
        let cmdG = makeKeyEvent(characters: "g", charactersIgnoringModifiers: "g", modifiers: [.command], keyCode: 5)
        let cmdShiftG = makeKeyEvent(characters: "G", charactersIgnoringModifiers: "G", modifiers: [.command, .shift], keyCode: 5)
        let ctrlCmdK = makeKeyEvent(characters: "\u{0B}", charactersIgnoringModifiers: "k", modifiers: [.command, .control], keyCode: 40)
        #expect(tv.handleKeyEquivalent(cmdUp) == true)
        #expect(tv.getTerminal().buffer.yDisp < yBefore)
        #expect(tv.handleKeyEquivalent(cmdDown) == true)
        #expect(tv.handleKeyEquivalent(cmdG) == true)
        #expect(tv.handleKeyEquivalent(cmdShiftG) == true)
        #expect(surface.scrollbackCount > 0)
        #expect(tv.handleKeyEquivalent(ctrlCmdK) == true)
        #expect(surface.scrollbackCount == 0)
    }

    @Test("Live and replayed Kitty queries cannot write to the PTY")
    func kittyKeyboardQueryReplyStrictGuards() async throws {
        let socket = SurfaceTestSocket()
        let surface = SwiftTermSurface(cols: 80, rows: 24)
        let session = LiveTerminalSession(surface: surface, socketFactory: { _ in socket })
        let req = URLRequest(url: URL(string: "ws://terminal.invalid/term/kitty-q/socket")!)
        session.attach(request: req, terminalId: "kitty-q", taskId: nil, program: "shell", branch: "main")
        session.applyControlFrame(text: #"{"t":"hello","cols":80,"rows":24,"program":"shell","ended":false}"#)

        session.feedBytes(Data("\u{1B}[>1u\u{1B}[?u".utf8))
        for _ in 0..<20 { await Task.yield() }
        #expect(socket.sent.isEmpty)

        session.applyControlFrame(text: #"{"t":"control","role":"controller","controller":"alex","viewers":["alex"],"epoch":1}"#)
        _ = await socket.waitForSentCount(1)

        surface.receiveReplay(Data("\u{1B}[>5u\u{1B}[?u".utf8))
        for _ in 0..<20 { await Task.yield() }
        #expect(socket.sent.count == 1)

        surface.onProtocolResponse?("y\r")
        surface.onProtocolResponse?("\u{1B}[1;1R")
        surface.onProtocolResponse?("\u{1B}[?32u")
        surface.onProtocolResponse?("\u{1B}[?1u\r")
        session.feedBytes(Data("\u{1B}[6n\u{1B}[c\u{1B}]10;?\u{07}".utf8))
        for _ in 0..<20 { await Task.yield() }
        #expect(socket.sent.count == 1)

        session.feedBytes(Data("\u{1B}[?u".utf8))
        surface.receiveReplay(Data("\u{1B}[?".utf8))
        session.feedBytes(Data("u".utf8))
        for flags in 0..<32 { surface.onProtocolResponse?("\u{1B}[?\(flags)u") }

        for _ in 0..<30 {
            session.feedBytes(Data("\u{1B}[?u".utf8))
        }
        for _ in 0..<30 { await Task.yield() }
        #expect(socket.sent.count == 1)
        #expect(!socket.sent.contains { $0.contains(#""t":"in""#) })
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
        var pasteRevision: UInt64 = 0
        var bracketedPaste = false
        var applicationCursor = false
        var isAlternateScreen = false
        var mouseTracking: TerminalMouseTracking = .none
        var mouseSGR = false
        var alternateScroll = true
        var kittyKeyboardFlags: TerminalKittyKeyboardFlags = []
        var cols = 60
        var rows = 20
        var mouseCellSize: NSSize? = NSSize(width: 10, height: 11)
        var mousePadding: NSSize = NSSize(width: 10, height: 10)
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
        let queries = Data("\u{1b}[?u\u{1b}[c\u{1b}[6n\u{1b}]10;?\u{7}\u{1b}[21t".utf8)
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

        let c1Raw = Data([0x61, 0x9d]) + Data("52;c;SECRET".utf8) + Data([0x9c, 0x62, 0x9d]) + Data("5522;type=read\u{07}c".utf8)
        let c1Filtered = c1Raw.flatMap { output.filter(Data([$0])) }
        #expect(String(decoding: c1Filtered, as: UTF8.self) == "a\u{18}b\u{18}c")

        let c1Utf8 = "p\u{9d}52;c;SECRET\u{9c}q"
        let c1Utf8Filtered = c1Utf8.utf8.flatMap { output.filter(Data([$0])) }
        #expect(String(decoding: c1Utf8Filtered, as: UTF8.self) == "p\u{18}q")

        let link = "\u{1b}]8;;https://example.org/é\u{7}界\u{1b}]8;;\u{7}"
        let rendered = link.utf8.flatMap { output.filter(Data([$0])) }
        #expect(String(decoding: rendered, as: UTF8.self) == link.replacingOccurrences(of: "é", with: "%C3%A9"))
        let smartQuotes = "“hello” · ✓ 界"
        let utf8Filtered = smartQuotes.utf8.flatMap { output.filter(Data([$0])) }
        #expect(String(decoding: utf8Filtered, as: UTF8.self) == smartQuotes)
        #expect(output.atTextBoundary)
        let replay = Data("\u{7}\u{1b}]7;file:///tmp\u{7}\u{1b}[?u\u{7}".utf8)
        let quiet = output.filter(replay, replay: true)
        let live = output.filter(Data([7]))
        #expect(!quiet.contains(7))
        #expect(live == Data([7]))
    }

    @Test func terminalPasteRejectsEveryNestedOrSplitEndMarker() async throws {
        let attacks = [
            "\u{1b}[\u{1b}[201~201~",
            "\u{1b}[2\u{1b}[201~01~",
            "\u{1b}[20\u{1b}[201~1~",
            "\u{1b}[201\u{1b}[201~~",
            "a\u{1b}\u{1b}[200~[201~b",
            "a\u{1b}[2\u{1b}[200~01~b",
            "a\u{1b}[2\u{1b}[201~00~b",
            "\u{1b}[2\u{1b}[2\u{1b}[201~01~01~",
            "\u{1b}\u{00}[201~cmd\r",
            "\u{1b}[20\u{200b}1~cmd\r",
            "\u{1b}[20\u{202e}1~cmd\r",
            "\u{1b}\n[201~cmd\r",
            "\u{9b}201~cmd\r",
            "\u{1b}[0201~cmd\r",
            "ok\u{1b}[31mred",
            "ok\u{03}cmd",
            "\u{1b}[201~",
        ]
        for bracketed in [true, false] {
            for attack in attacks {
                #expect(TerminalPaste(attack, bracketed: bracketed) == nil)
                #expect(GhosttyInputView.sanitizedPaste(attack, bracketed: bracketed) == nil)
            }
        }
        let cleaned = try #require(TerminalPaste("safe\u{1b}[201~ok", bracketed: true))
        #expect(cleaned.strippedMarkers)
        #expect(cleaned.requiresReview)
        #expect(cleaned.payload == "\u{1b}[200~safeok\u{1b}[201~")
        let multiline = try #require(TerminalPaste("one\ttwo\nthree\nfour\nfive\nsix", bracketed: true))
        #expect(multiline.lineCount == 5)
        #expect(multiline.singleLine == "one two three four five six")
        for raw in ["echo a\r\nnext", "a\u{2028}b", "a\u{2029}b", "one\tb", "x\u{1b}[201~\r"] {
            for bracketed in [true, false] {
                let safe = try #require(GhosttyInputView.sanitizedPaste(raw, bracketed: bracketed))
                #expect(!safe.contains(where: { $0.isNewline || $0 == "\t" }))
                #expect(safe.components(separatedBy: "\u{1b}[201~").count == (bracketed ? 2 : 1))
            }
        }

        _ = NSApplication.shared
        let view = GhosttyInputView(frame: NSRect(x: 0, y: 0, width: 620, height: 240))
        let target = InputTarget()
        target.bracketedPaste = true
        view.owner = target
        let window = InputWindow(contentRect: view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView?.addSubview(view)
        try #require(window.makeFirstResponder(view))

        view.readPaste = { "a\u{1b}\u{1b}[200~[201~rm -rf /\r" }
        #expect(view.performKeyEquivalent(with: key(window, "v", 9, .command)))
        if let sheet = window.attachedSheet {
            window.endSheet(sheet, returnCode: .alertFirstButtonReturn)
        }
        #expect(target.sent.isEmpty)
    }

    @Test func ghosttyMouseReportingWheelAltScrollShiftOverrideAndShortcuts() throws {
        var filter = TerminalOutputFilter()
        _ = filter.filter(Data("\u{1b}[?1002h\u{1b}[?1006h\u{1b}[?1007l".utf8))
        #expect(filter.mouseTracking == .buttonEvent && filter.mouseSGR && !filter.alternateScroll)
        _ = filter.filter(Data("\u{1b}[?1003h\u{1b}[?1007h".utf8))
        #expect(filter.mouseTracking == .anyEvent && filter.alternateScroll)
        _ = filter.filter(Data("\u{1b}c".utf8))
        #expect(filter.mouseTracking == .none && !filter.mouseSGR && filter.alternateScroll)

        #expect(TerminalCodec.mouse(button: .left, phase: .press, col: 5, row: 4, sgr: true) == "\u{1b}[<0;5;4M")
        #expect(TerminalCodec.mouse(button: .left, phase: .release, col: 5, row: 4, sgr: true) == "\u{1b}[<0;5;4m")
        #expect(TerminalCodec.mouse(button: .right, phase: .press, col: 2, row: 3, sgr: true, control: true) == "\u{1b}[<18;2;3M")
        #expect(TerminalCodec.mouse(button: .none, phase: .motion, col: 10, row: 2, sgr: true) == "\u{1b}[<35;10;2M")
        #expect(TerminalCodec.mouse(button: .wheelUp, phase: .press, col: 1, row: 1, sgr: true) == "\u{1b}[<64;1;1M")
        #expect(TerminalCodec.mouse(button: .wheelDown, phase: .press, col: 1, row: 1, sgr: true) == "\u{1b}[<65;1;1M")
        #expect(TerminalCodec.alternateScroll(up: true, applicationCursor: false) == "\u{1b}[A")
        #expect(TerminalCodec.alternateScroll(up: false, applicationCursor: true) == "\u{1b}OB")

        _ = NSApplication.shared
        let view = GhosttyInputView(frame: NSRect(x: 0, y: 0, width: 620, height: 240))
        let target = InputTarget()
        target.mouseTracking = .anyEvent
        target.mouseSGR = true
        view.owner = target
        let window = InputWindow(contentRect: view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView?.addSubview(view)
        try #require(window.makeFirstResponder(view))

        func mouse(_ type: NSEvent.EventType, x: CGFloat, y: CGFloat, flags: NSEvent.ModifierFlags = []) -> NSEvent {
            NSEvent.mouseEvent(
                with: type,
                location: NSPoint(x: x, y: y),
                modifierFlags: flags,
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: 1,
                clickCount: 1,
                pressure: 1
            )!
        }

        view.mouseDown(with: mouse(.leftMouseDown, x: 15, y: 225))
        view.mouseDragged(with: mouse(.leftMouseDragged, x: 16, y: 225))
        view.mouseDragged(with: mouse(.leftMouseDragged, x: 25, y: 225))
        view.mouseUp(with: mouse(.leftMouseUp, x: 25, y: 225))
        #expect(target.sent == ["\u{1b}[<0;1;1M", "\u{1b}[<32;2;1M", "\u{1b}[<0;2;1m"])

        target.sent.removeAll()
        view.mouseMoved(with: mouse(.mouseMoved, x: 35, y: 214))
        view.mouseMoved(with: mouse(.mouseMoved, x: 36, y: 214))
        view.mouseMoved(with: mouse(.mouseMoved, x: 45, y: 214))
        #expect(target.sent == ["\u{1b}[<35;3;2M", "\u{1b}[<35;4;2M"])

        target.sent.removeAll()
        view.mouseDown(with: mouse(.leftMouseDown, x: 15, y: 225, flags: .shift))
        view.mouseDragged(with: mouse(.leftMouseDragged, x: 25, y: 225, flags: .shift))
        view.mouseUp(with: mouse(.leftMouseUp, x: 25, y: 225, flags: .shift))
        view.mouseDown(with: mouse(.leftMouseDown, x: 15, y: 225, flags: .command))
        view.mouseUp(with: mouse(.leftMouseUp, x: 15, y: 225, flags: .command))
        #expect(target.sent.isEmpty)

        target.isControlling = false
        view.mouseDown(with: mouse(.leftMouseDown, x: 15, y: 225))
        view.mouseUp(with: mouse(.leftMouseUp, x: 15, y: 225))
        view.mouseMoved(with: mouse(.mouseMoved, x: 55, y: 214))
        #expect(target.sent.isEmpty)

        target.isControlling = true
        var jumps: [Int16] = []
        var searches: [Bool] = []
        var clears = 0
        view.onPromptJump = { jumps.append($0) }
        view.onSearchNavigate = { searches.append($0) }
        view.onClearScreen = { clears += 1 }
        #expect(view.performKeyEquivalent(with: key(window, "", 126, .command)))
        #expect(view.performKeyEquivalent(with: key(window, "", 125, .command)))
        #expect(view.performKeyEquivalent(with: key(window, "g", 5, .command)))
        #expect(view.performKeyEquivalent(with: key(window, "G", 5, [.command, .shift])))
        #expect(view.performKeyEquivalent(with: key(window, "\u{0b}", 40, [.command, .control], printed: "k")))
        #expect(!view.performKeyEquivalent(with: key(window, "k", 40, .command)))
        #expect(jumps == [-1, 1])
        #expect(searches == [true, false])
        #expect(clears == 1)
    }

    @Test func kittyKeyboardProtocolStackEncodingAndInputView() throws {
        var filter = TerminalOutputFilter()
        _ = filter.filter(Data("\u{1b}[>1u\u{1b}[?u".utf8))
        #expect(filter.kittyKeyboardFlags == [.disambiguate])

        _ = filter.filter(Data("\u{1b}[?1049h\u{1b}[>5u\u{1b}[?u".utf8))
        #expect(filter.kittyKeyboardFlags == [.disambiguate, .reportAlternates])
        _ = filter.filter(Data("\u{1b}[?1049l".utf8))
        #expect(filter.kittyKeyboardFlags == [.disambiguate])

        _ = filter.filter(Data("\u{1b}[=2;2u".utf8))
        #expect(filter.kittyKeyboardFlags == [.disambiguate, .reportEvents])
        _ = filter.filter(Data("\u{1b}[=1;3u".utf8))
        #expect(filter.kittyKeyboardFlags == [.reportEvents])
        _ = filter.filter(Data("\u{1b}[<u".utf8))
        #expect(filter.kittyKeyboardFlags.isEmpty)

        for n in 1...20 {
            _ = filter.filter(Data("\u{1b}[>\(n)u".utf8))
        }
        #expect(filter.kittyKeyboardFlags == TerminalKittyKeyboardFlags(rawValue: 20))
        _ = filter.filter(Data("\u{1b}[<16u".utf8))
        #expect(filter.kittyKeyboardFlags == TerminalKittyKeyboardFlags(rawValue: 4))
        _ = filter.filter(Data("\u{1b}[<1u".utf8))
        #expect(filter.kittyKeyboardFlags.isEmpty)
        _ = filter.filter(Data("\u{1b}[u".utf8))
        #expect(filter.kittyKeyboardFlags.isEmpty)


        #expect(TerminalCodec.key(36, shift: true, kittyFlags: [.disambiguate]) == "\u{1b}[13;2u")
        #expect(TerminalCodec.key(34, characters: "i", control: true, kittyFlags: [.disambiguate]) == "\u{1b}[105;5u")
        #expect(TerminalCodec.key(46, characters: "m", control: true, kittyFlags: [.disambiguate]) == "\u{1b}[109;5u")
        #expect(TerminalCodec.key(33, characters: "[", control: true, kittyFlags: [.disambiguate]) == "\u{1b}[91;5u")
        #expect(TerminalCodec.key(53, kittyFlags: [.disambiguate]) == "\u{1b}[27u")
        #expect(TerminalCodec.key(48, shift: true, kittyFlags: [.disambiguate]) == "\u{1b}[9;2u")
        #expect(TerminalCodec.key(99, kittyFlags: [.disambiguate]) == "\u{1b}[13~")
        #expect(TerminalCodec.key(0, characters: "A", shift: true, control: true, kittyFlags: [.disambiguate, .reportAlternates], unshiftedCharacters: "a", shiftedCharacters: "A") == "\u{1b}[97:65;6u")
        #expect(TerminalCodec.key(0, characters: "a", kittyFlags: [.reportAllKeys, .reportText], unshiftedCharacters: "a", text: "a") == "\u{1b}[97;1;97u")
        #expect(TerminalCodec.key(0, characters: "a", kittyFlags: [.reportAllKeys, .reportEvents], eventType: .release, unshiftedCharacters: "a") == "\u{1b}[97;1:3u")
        #expect(TerminalCodec.key(0, characters: "a", kittyFlags: [.reportAllKeys], eventType: .release, unshiftedCharacters: "a") == nil)

        _ = NSApplication.shared
        let view = GhosttyInputView(frame: NSRect(x: 0, y: 0, width: 620, height: 240))
        let target = InputTarget()
        target.kittyKeyboardFlags = [.disambiguate, .reportEvents, .reportAllKeys]
        view.owner = target
        let window = InputWindow(contentRect: view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        window.contentView?.addSubview(view)
        try #require(window.makeFirstResponder(view))

        view.keyDown(with: key(window, "\r", 36, .shift))
        view.keyDown(with: key(window, "i", 34, .control))
        let up = NSEvent.keyEvent(with: .keyUp, location: .zero, modifierFlags: [],
                                  timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                  context: nil, characters: "a", charactersIgnoringModifiers: "a", isARepeat: false, keyCode: 0)!
        view.keyUp(with: up)
        let modDown = NSEvent.keyEvent(with: .flagsChanged, location: .zero,
                                       modifierFlags: NSEvent.ModifierFlags(rawValue: NSEvent.ModifierFlags.shift.rawValue | UInt(NX_DEVICELSHIFTKEYMASK)),
                                       timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                       context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 56)!
        let modUp = NSEvent.keyEvent(with: .flagsChanged, location: .zero, modifierFlags: [],
                                     timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                     context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 56)!
        view.flagsChanged(with: modDown)
        view.flagsChanged(with: modUp)
        #expect(target.sent == ["\u{1b}[13;2u", "\u{1b}[105;5u", "\u{1b}[97;1:3u", "\u{1b}[57441;2u", "\u{1b}[57441;1:3u"])

        target.isControlling = false
        view.keyDown(with: key(window, "\r", 36, .shift))
        view.keyUp(with: up)
        view.flagsChanged(with: modDown)
        #expect(target.sent.count == 5)
        target.isControlling = true
        for (name, code) in [("k", UInt16(40)), ("c", UInt16(8))] {
            let shortcut = key(window, name, code, .command)
            #expect(!view.performKeyEquivalent(with: shortcut))
            view.keyDown(with: shortcut)
        }
        #expect(target.sent.count == 5)
    }

    @Test func optionMetaCtrlCmdEditingAndBracketedPasteSanitization() async throws {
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
        let cancelled = try #require(window.attachedSheet)
        window.endSheet(cancelled, returnCode: .alertFirstButtonReturn)
        for _ in 0..<20 { await Task.yield() }
        #expect(target.sent.isEmpty)
        #expect(view.performKeyEquivalent(with: key(window, "v", 9, .command)))
        let sheet = try #require(window.attachedSheet)
        window.endSheet(sheet, returnCode: .alertSecondButtonReturn)
        for _ in 0..<20 { await Task.yield() }
        #expect(target.sent == ["\u{1b}[200~line1 line2\u{1b}[201~"])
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

    @Test func ghosttySettingsAndImportBoundary() throws {
        _ = NSApplication.shared
        let temporary = try #require(realpath(FileManager.default.temporaryDirectory.path, nil))
        defer { free(temporary) }
        let folder = URL(fileURLWithPath: String(cString: temporary)).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("config")
        let link = folder.appendingPathComponent("link")
        let dark = try #require(TerminalSettings.themeNames(dark: true).first)
        let light = try #require(TerminalSettings.themeNames(dark: false).first)
        let denied = ["config-file", "command", "keybind", "clipboard-read", "clipboard-write", "env", "custom-shader", "title-report"]
        let input = """
        font-size = 13.5
        font-feature = -liga
        adjust-cell-height = 8%
        cursor-style = bar
        cursor-style-blink = true
        window-padding-x = 200
        window-padding-y = -1
        scrollback-limit = 1073741824
        theme = light:\(light),dark:\(dark)
        copy-on-select = clipboard
        macos-option-as-alt = right
        bell-features = audio
        """ + "\n" + denied.map { "\($0) = forbidden" }.joined(separator: "\n")
        try Data(input.utf8).write(to: file)
        let result = try GhosttyConfigImporter.preview(file, over: TerminalSettings())
        #expect(result.ignored == denied.sorted())
        #expect(result.imported["window-padding-x"] == "32 pt")
        var settings = result.settings
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        try settings.save(to: defaults)
        #expect(TerminalSettings.load(from: defaults) == settings)
        #expect(settings.lightTheme == light && settings.darkTheme == dark)
        #expect(settings.bell == .visualAndSound && settings.optionAsMeta == .right)
        #expect(settings.paddingY == 0 && settings.scrollbackBytes == 32 << 20)
        let theme = TerminalSurfaceTheme.defaultDark
        #expect(settings.resolvedTheme(theme).ansiPalette.count == 16)
        #expect(settings.resolvedTheme(theme) != settings.resolvedTheme(.defaultLight))
        settings.fontFamily = "Menlo\nclipboard-read = allow"
        let config = theme.ghosttyConfig(blinkCursor: false, settings: settings)
        #expect(config.contains("font-size = 13.50"))
        #expect(config.contains("cursor-style-blink = false"))
        #expect(config.contains("copy-on-select = clipboard"))
        #expect(config.contains("clipboard-read = deny") && config.contains("clipboard-write = deny"))
        #expect(config.contains("minimum-contrast = 4.5"))
        #expect(!config.contains("allow") && !config.contains("forbidden"))
        let controller = TerminalController(configSource: .generated(config), theme: .init())
        #expect(controller.lastConfigurationIssue == nil && controller.renderedConfig == config)
        settings.darkTheme = "missing\ncommand = forbidden"
        #expect(settings.resolvedTheme(theme) == theme)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
        for url in [link, folder] {
            #expect(throws: GhosttyConfigImporter.Failure.self) { try GhosttyConfigImporter.preview(url, over: settings) }
        }
        for data in [Data(repeating: 65, count: 128 * 1024 + 1), Data([0]), Data([255])] {
            try data.write(to: file)
            #expect(throws: GhosttyConfigImporter.Failure.self) { try GhosttyConfigImporter.preview(file, over: settings) }
        }
    }

    @Test func terminalFeedbackAndSearchBoundaries() throws {
        let surface = GhosttySurface()
        let status = try #require(surface.terminalStatus)
        surface.terminalDidChangeWorkingDirectory("/tmp/project")
        #expect(status.directoryLabel == "/tmp/project")
        surface.terminalDidChangeWorkingDirectory("/tmp/\u{202e}hidden")
        #expect(status.directoryLabel == nil)
        surface.terminalDidUpdateHoverLink("https://example.org/guide")
        #expect(status.hoverURL == "https://example.org/guide")
        for link in ["file:///tmp/file", "ssh://example.org", "https://a@b.com", "https://a.com/\n"] {
            surface.terminalDidUpdateHoverLink(link)
            #expect(status.hoverURL == nil)
        }
        surface.terminalDidFinishCommand(exitCode: 2, durationNanos: 1)
        #expect(status.lastExitCode == 2)
        #expect(GhosttyFind.accepts(String(repeating: "é", count: 512)))
        #expect(!GhosttyFind.accepts(String(repeating: "é", count: 513)))
        #expect(!GhosttyFind.accepts("a\0b"))
        var bell = TerminalBell()
        let now = ContinuousClock.now
        let off = bell.ring(.off, now: now)
        let first = bell.ring(.visualAndSound, now: now)
        let repeated = bell.ring(.visualAndSound, now: now)
        let visual = bell.ring(.visualAndSound, now: now + .seconds(1))
        let next = bell.ring(.visualAndSound, now: now + .seconds(2))
        #expect(!off.show && !off.play)
        #expect(first.show && first.play)
        #expect(!repeated.show && !repeated.play)
        #expect(visual.show && !visual.play)
        #expect(next.show && next.play)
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
        let queries = Data("\u{1b}[?u\u{1b}[c\u{1b}[>c\u{1b}[5n\u{1b}[6n\u{1b}[21t\u{1b}]10;?\u{7}\u{1b}]11;?\u{7}".utf8)
        surface.receiveReplay(queries)
        surface.feed(queries)
        let modes = "\u{1b}[?1004h\u{1b}[?1003h\u{1b}[?1006h\u{1b}[?2004h"
        let requests = "\u{1b}]52;c;?\u{7}\u{1b}]52;c;VGVzdA==\u{7}\u{1b}]5522;type=read\u{1b}\\\u{1b}]5522;type=write;VGVzdA==\u{1b}\\"
        for byte in (modes + requests + "ready").utf8 { surface.feed(Data([byte])) }
        try #require(session.waitForCompletedOutput())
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
        try #require(session.waitForCompletedOutput())
        #expect(inputs == ["a", "\u{3}", "\u{1b}[200~paste once\u{1b}[201~"])
        surface.isControlling = false
        view.keyDown(with: key(window, "z", 6))
        view.paste(nil)
        #expect(inputs.count == 3)
    }

    private func waitForGridToMatchReportedSize(_ surface: GhosttySurface) throws {
        let deadline = ContinuousClock.now + .seconds(5)
        func cursorRowIsVisible() -> Bool { surface.plainText().hasSuffix("history\n") }
        while !cursorRowIsVisible(), ContinuousClock.now < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.002))
        }
        try #require(cursorRowIsVisible(), "\(surface.plainText())")
    }

    private func configurationAndLifecycle() throws {
        _ = NSApplication.shared
        #expect(makeTerminalSurface(engine: .swiftTerm) is SwiftTermSurface)
        let surface = GhosttySurface(theme: .defaultDark)
        let (window, view) = try mount(surface)
        defer { window.close() }
        try #require(surface.isReadyForOutput)
        let session = try #require(surface.session)
        surface.feed(Data(String(repeating: "history\r\n", count: 100).utf8))
        try #require(session.waitForCompletedOutput())
        try waitForGridToMatchReportedSize(surface)
        surface.showFindBar()
        #expect(view.performBindingAction("search:history"))
        #expect(view.performBindingAction("end_search"))
        let data = Data("first\r\n\u{1b}[32m界\u{1b}[0m".utf8)
        for byte in data { surface.receiveReplay(Data([byte])) }
        try #require(session.waitForCompletedOutput())
        #expect(surface.plainText().contains("界"))
        #expect(view.performBindingAction("increase_font_size:1"))
        let zoomed = try #require(view.fontSize)
        let resizeDeadline = ContinuousClock.now + .seconds(5)
        while !surface.plainText().contains("界"), ContinuousClock.now < resizeDeadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.002))
        }
        #expect(surface.plainText().contains("界"))
        surface.applyTheme(.defaultLight)
        #expect(view.fontSize == zoomed)
        #expect(surface.configurationIssue == nil)
        surface.feed(Data("\u{1b}[?1049h\u{1b}[2J\u{1b}[Hediting".utf8))
        try #require(session.waitForCompletedOutput())
        #expect(surface.isAlternateScreen && surface.plainText().contains("editing"))
        surface.feed(Data("\u{1b}[?1049l".utf8))
        try #require(session.waitForCompletedOutput())
        #expect(!surface.isAlternateScreen && surface.plainText().contains("first"))
        view.selectAll(nil)
        #expect(surface.selectedText?.contains("first") == true)
        surface.feed(Data("done".utf8))
        surface.finish(code: 0, signal: nil)
        try #require(session.waitForCompletedOutput())
        #expect(surface.plainText().contains("done"))
        surface.suspendRendering()
        #expect(!surface.isReadyForOutput && surface.hostView == nil)
        surface.resumeRendering()
        #expect(surface.hostView !== view)
    }
}
