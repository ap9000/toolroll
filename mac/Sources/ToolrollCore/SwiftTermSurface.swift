import AppKit
import Foundation
import SwiftTerm
import ToolrollShared
import ToolrollSharedUI

@MainActor
public final class ToolrollTerminalNSView: TerminalView {
    private struct MouseCell: Equatable {
        let col: Int
        let row: Int
    }

    public static let minFontSize: CGFloat = 10.0
    public static let maxFontSize: CGFloat = 24.0

    public private(set) var currentFontSize: CGFloat
    private let defaultFontSize: CGFloat
    public var copyHandler: ((String) -> Void)?
    public var pasteHandler: (() -> String?)?
    public var isControllingSession: Bool = false {
        didSet {
            if oldValue != isControllingSession {
                invalidateInteractionState()
            }
        }
    }
    public var onBlockedObserverInput: (() -> Void)?
    private var isFeedingOutput: Bool = false
    private var isHandlingUserKeyEvent: Bool = false
    private var isHandlingUserMouseEvent: Bool = false
    private var pasteEpoch: UInt64 = 0
    private var lastReportedMouseCell: MouseCell?
    private var reportedSecondaryButton: Int?
    private var localLeftMouseBypass: Bool = true
    nonisolated(unsafe) private var keyDownMonitor: Any?

    public var isCurrentlyFeedingOutput: Bool {
        isFeedingOutput
    }

    public var isCurrentlyHandlingUserKeyEvent: Bool {
        isHandlingUserKeyEvent
    }

    public var isCurrentlyHandlingUserMouseEvent: Bool {
        isHandlingUserMouseEvent
    }

    public func openFindBar() {
        window?.makeFirstResponder(self)
        performFindAction(.showFindPanel)
    }

    private func performFindAction(_ action: NSFindPanelAction) {
        let item = NSMenuItem()
        item.tag = Int(action.rawValue)
        performFindPanelAction(item)
    }

    public var isFocusedPane: Bool {
        guard let win = window else { return false }
        return win.isKeyWindow && win.isVisible && !isHiddenOrHasHiddenAncestor && win.firstResponder === self && win.attachedSheet == nil
    }

    public init(frame: CGRect, fontSize: CGFloat = 12.5, options: TerminalOptions) {
        let clamped = min(max(fontSize, Self.minFontSize), Self.maxFontSize)
        self.currentFontSize = clamped
        self.defaultFontSize = clamped
        let initialFont = Self.preferredMonospaceFont(size: clamped)
        super.init(frame: frame, font: initialFont, options: options)
        self.optionAsMetaKey = TerminalOptionAsMeta.preferred != .off
        self.allowMouseReporting = true
        self.caretViewTracksFocus = true
    }

    @available(*, unavailable)
    public required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    isolated deinit {
        removeKeyDownMonitor()
        removeWindowResignObserver()
    }

    public override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        removeWindowResignObserver()
        if let win = window {
            installKeyDownMonitorIfNeeded()
            NotificationCenter.default.addObserver(self, selector: #selector(windowDidResignKey),
                                                   name: NSWindow.didResignKeyNotification, object: win)
        } else {
            removeKeyDownMonitor()
            invalidateInteractionState()
        }
    }

    func invalidateInteractionState() {
        pasteEpoch &+= 1
        lastReportedMouseCell = nil
        reportedSecondaryButton = nil
        localLeftMouseBypass = true
    }

    @objc private func windowDidResignKey() {
        if window?.attachedSheet == nil { invalidateInteractionState() }
    }

    private func removeWindowResignObserver() {
        NotificationCenter.default.removeObserver(self, name: NSWindow.didResignKeyNotification, object: nil)
    }

    public func installKeyDownMonitorIfNeeded() {
        guard keyDownMonitor == nil else { return }
        let mask: NSEvent.EventTypeMask = [.keyDown, .keyUp, .flagsChanged, .mouseMoved, .mouseExited, .scrollWheel]
        keyDownMonitor = NSEvent.addLocalMonitorForEvents(matching: mask) { [weak self] event in
            let consumed = MainActor.assumeIsolated { () -> Bool in
                guard let self else { return false }
                return self.interceptLocalEvent(event)
            }
            return consumed ? nil : event
        }
    }

    public func removeKeyDownMonitor() {
        if let monitor = keyDownMonitor {
            NSEvent.removeMonitor(monitor)
            keyDownMonitor = nil
        }
    }

    private func eventTargetsSelf(_ event: NSEvent, in win: NSWindow) -> Bool {
        if event.window !== win {
            return false
        }
        let local = convert(event.locationInWindow, from: nil)
        guard bounds.contains(local) else { return false }
        if let contentView = win.contentView {
            let pointInSuper = contentView.superview?.convert(event.locationInWindow, from: nil) ?? event.locationInWindow
            if let hit = contentView.hitTest(pointInSuper) {
                return hit === self || hit.isDescendant(of: self)
            }
        }
        return true
    }

    private func interceptLocalEvent(_ event: NSEvent) -> Bool {
        guard let win = window else { return false }
        if event.type == .mouseExited {
            if event.window == nil || event.window === win {
                lastReportedMouseCell = nil
            }
            return false
        }
        guard win.isKeyWindow else { return false }
        if event.type == .scrollWheel {
            guard eventTargetsSelf(event, in: win) else { return false }
            return dispatchUserScrollWheel(event)
        }
        if event.type == .mouseMoved {
            guard getTerminal().mouseMode == .anyEvent, isFocusedPane, eventTargetsSelf(event, in: win) else { return false }
            return dispatchUserMouseMoved(event)
        }
        guard isFocusedPane else { return false }
        if let eventWindow = event.window, eventWindow !== win {
            return false
        }
        guard !event.modifierFlags.contains(.command), event.keyCode != 54, event.keyCode != 55 else { return false }
        switch event.type {
        case .keyDown: dispatchUserKeyDown(event)
        case .keyUp where getTerminal().keyboardEnhancementFlags.contains(.reportEvents): dispatchUserKeyUp(event)
        case .flagsChanged where getTerminal().keyboardEnhancementFlags.contains(.reportAllKeys): dispatchUserFlagsChanged(event)
        default: return false
        }
        return true
    }

    public func dispatchUserKeyDown(_ event: NSEvent) {
        guard event.type == .keyDown, !event.modifierFlags.contains(.command), isFocusedPane, !isFeedingOutput else { return }
        guard isControllingSession else { onBlockedObserverInput?(); return }
        withKeyEvent(event) { keyDown(with: event) }
    }

    func dispatchUserKeyUp(_ event: NSEvent) {
        guard event.type == .keyUp, !event.modifierFlags.contains(.command), !hasMarkedText(),
              getTerminal().keyboardEnhancementFlags.contains(.reportEvents) else { return }
        withKeyEvent(event) { keyUp(with: event) }
    }

    func dispatchUserFlagsChanged(_ event: NSEvent) {
        guard event.type == .flagsChanged, !event.modifierFlags.contains(.command), event.keyCode != 54, event.keyCode != 55,
              getTerminal().keyboardEnhancementFlags.contains(.reportAllKeys) else { return }
        withKeyEvent(event) { flagsChanged(with: event) }
    }

    private func withKeyEvent(_ event: NSEvent, perform: () -> Void) {
        guard isFocusedPane, isControllingSession, !isFeedingOutput else { return }
        let previous = optionAsMetaKey
        optionAsMetaKey = TerminalOptionAsMeta.preferred.usesOptionAsMeta(event.modifierFlags)
        isHandlingUserKeyEvent = true
        defer {
            isHandlingUserKeyEvent = false
            optionAsMetaKey = previous
        }
        perform()
    }

    @discardableResult
    public func dispatchUserMouseMoved(_ event: NSEvent) -> Bool {
        let term = getTerminal()
        guard event.type == .mouseMoved, canReportMouse(event), term.mouseMode.sendMotionEvent() else { return false }
        let local = convert(event.locationInWindow, from: nil)
        guard bounds.contains(local) else { return false }
        let hit = mouseHitInfo(for: event)
        guard hit.cell != lastReportedMouseCell else { return false }
        lastReportedMouseCell = hit.cell
        isHandlingUserMouseEvent = true
        defer { isHandlingUserMouseEvent = false }
        mouseMoved(with: event)
        return true
    }

    @discardableResult
    public func dispatchUserScrollWheel(_ event: NSEvent) -> Bool {
        guard event.type == .scrollWheel, !isFeedingOutput else { return false }
        withMouseReporting(canReportMouse(event)) { scrollWheel(with: event) }
        return true
    }

    private func withMouseReporting(_ enabled: Bool, perform: () -> Void) {
        let saved = allowMouseReporting
        allowMouseReporting = enabled
        isHandlingUserMouseEvent = enabled
        defer {
            isHandlingUserMouseEvent = false
            allowMouseReporting = saved
        }
        perform()
    }

    private func canReportMouse(_ event: NSEvent) -> Bool {
        isFocusedPane && isControllingSession && !isFeedingOutput && allowMouseReporting
            && !event.modifierFlags.contains(.shift) && !event.modifierFlags.contains(.command)
    }

    private func mouseHitInfo(for event: NSEvent) -> (cell: MouseCell, pixelX: Int, pixelY: Int) {
        let term = getTerminal()
        let cols = max(1, term.cols)
        let rows = max(1, term.rows)
        let point = convert(event.locationInWindow, from: nil)
        let x = min(max(point.x, 0), bounds.width)
        let y = min(max(point.y, 0), bounds.height)
        let topY = bounds.height - y
        let cellW = max(1, bounds.width) / CGFloat(cols)
        let cellH = max(1, bounds.height) / CGFloat(rows)
        let col = min(cols - 1, max(0, Int(x / cellW)))
        let row = min(rows - 1, max(0, Int(topY / cellH)))
        return (MouseCell(col: col, row: row), Int(x), Int(topY))
    }

    public override func mouseDown(with event: NSEvent) {
        localLeftMouseBypass = !canReportMouse(event) || getTerminal().mouseMode == .off
        lastReportedMouseCell = localLeftMouseBypass ? nil : mouseHitInfo(for: event).cell
        withMouseReporting(!localLeftMouseBypass) { super.mouseDown(with: event) }
    }

    public override func mouseUp(with event: NSEvent) {
        defer {
            localLeftMouseBypass = true
            lastReportedMouseCell = nil
        }
        withMouseReporting(!localLeftMouseBypass && canReportMouse(event)) { super.mouseUp(with: event) }
    }

    public override func mouseDragged(with event: NSEvent) {
        let report = !localLeftMouseBypass && canReportMouse(event)
        if report {
            let cell = mouseHitInfo(for: event).cell
            guard cell != lastReportedMouseCell else { return }
            lastReportedMouseCell = cell
        }
        withMouseReporting(report) { super.mouseDragged(with: event) }
    }

    public override func menu(for event: NSEvent) -> NSMenu? {
        if canReportMouse(event), getTerminal().mouseMode != .off {
            return nil
        }
        return super.menu(for: event)
    }

    private func sendSecondaryMouse(button: Int, release: Bool, motion: Bool, event: NSEvent) -> Bool {
        let term = getTerminal()
        let mode = term.mouseMode
        guard mode != .off else { return false }
        if motion && mode != .buttonEventTracking && mode != .anyEvent { return false }
        if !motion && release && mode == .x10 { return false }
        let hit = mouseHitInfo(for: event)
        if motion {
            guard hit.cell != lastReportedMouseCell else { return true }
        }
        lastReportedMouseCell = release ? nil : hit.cell
        let flags = event.modifierFlags
        let encoded = term.encodeButton(
            button: button,
            release: release,
            shift: flags.contains(.shift),
            meta: TerminalOptionAsMeta.preferred.usesOptionAsMeta(flags),
            control: flags.contains(.control)
        )
        isHandlingUserMouseEvent = true
        defer { isHandlingUserMouseEvent = false }
        if motion {
            term.sendMotion(buttonFlags: encoded, x: hit.cell.col, y: hit.cell.row, pixelX: hit.pixelX, pixelY: hit.pixelY)
        } else {
            term.sendEvent(buttonFlags: encoded, x: hit.cell.col, y: hit.cell.row, pixelX: hit.pixelX, pixelY: hit.pixelY)
        }
        return true
    }

    private func secondaryMouse(_ event: NSEvent, button: Int, phase: TerminalMousePhase) -> Bool {
        if phase == .press {
            guard canReportMouse(event), sendSecondaryMouse(button: button, release: false, motion: false, event: event) else { return false }
            reportedSecondaryButton = button
            return true
        }
        guard reportedSecondaryButton == button else { return false }
        defer { if phase == .release { reportedSecondaryButton = nil } }
        if isFocusedPane && isControllingSession && !isFeedingOutput && allowMouseReporting {
            _ = sendSecondaryMouse(button: button, release: phase == .release, motion: phase == .motion, event: event)
        }
        return true
    }

    public override func rightMouseDown(with event: NSEvent) {
        if !secondaryMouse(event, button: 2, phase: .press) { super.rightMouseDown(with: event) }
    }

    public override func rightMouseUp(with event: NSEvent) {
        if !secondaryMouse(event, button: 2, phase: .release) { super.rightMouseUp(with: event) }
    }

    public override func rightMouseDragged(with event: NSEvent) {
        if !secondaryMouse(event, button: 2, phase: .motion) { super.rightMouseDragged(with: event) }
    }

    public override func otherMouseDown(with event: NSEvent) {
        if event.buttonNumber != 2 || !secondaryMouse(event, button: 1, phase: .press) { super.otherMouseDown(with: event) }
    }

    public override func otherMouseUp(with event: NSEvent) {
        if event.buttonNumber != 2 || !secondaryMouse(event, button: 1, phase: .release) { super.otherMouseUp(with: event) }
    }

    public override func otherMouseDragged(with event: NSEvent) {
        if event.buttonNumber != 2 || !secondaryMouse(event, button: 1, phase: .motion) { super.otherMouseDragged(with: event) }
    }

    @discardableResult
    public func jumpToPrompt(by offset: Int) -> Bool {
        let term = getTerminal()
        guard !term.isCurrentBufferAlternate, offset == -1 || offset == 1 else { return false }
        var row = term.buffer.yDisp + offset
        while row >= 0, term.bufferLine(atRow: row) != nil {
            if term.semanticRowKind(at: row) == .initial {
                scrollTo(row: row)
                return true
            }
            row += offset
        }
        return false
    }

    public static func preferredMonospaceFont(size: CGFloat) -> NSFont {
        if let geist = NSFont(name: "Geist Mono", size: size) {
            return geist
        }
        return NSFont.monospacedSystemFont(ofSize: size, weight: .regular)
    }

    public func setFontSize(_ size: CGFloat) {
        let clamped = min(max(size, Self.minFontSize), Self.maxFontSize)
        guard abs(clamped - currentFontSize) > 0.01 else { return }
        currentFontSize = clamped
        font = Self.preferredMonospaceFont(size: clamped)
    }

    public func adjustFontSize(delta: CGFloat) {
        setFontSize(currentFontSize + delta)
    }

    public func resetToDefaultFontSize() {
        setFontSize(defaultFontSize)
    }

    public func applySurfaceTheme(_ theme: TerminalSurfaceTheme) {
        nativeForegroundColor = Self.nsColor(theme.foreground)
        nativeBackgroundColor = Self.nsColor(theme.background)
        caretColor = Self.nsColor(theme.cursor)
        selectedTextBackgroundColor = Self.nsColor(theme.selection)
        if theme.ansiPalette.count == 16 {
            let swiftColors = theme.ansiPalette.map { rgb in
                SwiftTerm.Color(
                    red8: UInt16(clamping: Int((rgb.r * 255.0).rounded())),
                    green8: UInt16(clamping: Int((rgb.g * 255.0).rounded())),
                    blue8: UInt16(clamping: Int((rgb.b * 255.0).rounded()))
                )
            }
            installColors(swiftColors)
        }
    }

    public override func copy(_ sender: Any) {
        if let copyHandler {
            copyHandler(selection.getSelectedText())
            return
        }
        super.copy(sender)
    }

    public override func paste(_ sender: Any) {
        guard isFocusedPane, isHandlingUserKeyEvent, !isFeedingOutput else { return }
        guard isControllingSession else {
            onBlockedObserverInput?()
            return
        }
        guard let window, !hasMarkedText() else { return }
        let epoch = pasteEpoch
        let bracketed = getTerminal().bracketedPasteMode
        let raw = pasteHandler.map { $0() } ?? NSPasteboard.general.string(forType: .string)
        guard let raw else { return }
        pasteTerminalText(raw, bracketed: bracketed, in: window) { [weak self] payload in
            guard let self, self.pasteEpoch == epoch, self.isFocusedPane, !self.hasMarkedText(),
                  !self.isFeedingOutput, self.isControllingSession,
                  self.getTerminal().bracketedPasteMode == bracketed else { return }
            self.isHandlingUserKeyEvent = true
            defer { self.isHandlingUserKeyEvent = false }
            self.send(txt: payload)
        }
    }

    public override func insertText(_ string: Any, replacementRange: NSRange) {
        guard isFocusedPane, isHandlingUserKeyEvent, isControllingSession, !isFeedingOutput else { return }
        super.insertText(string, replacementRange: replacementRange)
    }

    public override func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(paste(_:)) {
            return isFocusedPane && isControllingSession
        }
        return super.validateUserInterfaceItem(item)
    }

    public override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard isFocusedPane else {
            return false
        }
        return handleKeyEquivalent(event)
    }

    public func handleKeyEquivalent(_ event: NSEvent) -> Bool {
        guard event.type == .keyDown, isFocusedPane, !hasMarkedText(), !isFeedingOutput else {
            return false
        }
        let flags = event.modifierFlags.intersection([.command, .option, .control, .shift])
        guard flags.contains(.command) else {
            return false
        }
        let onlyCommand = flags == [.command]
        let commandShift = flags == [.command, .shift]
        let commandControl = flags == [.command, .control]
        let key = event.commandKey

        if commandControl {
            let lowerIgnored = event.charactersIgnoringModifiers?.lowercased()
            let lowerChars = event.characters?.lowercased()
            if lowerIgnored == "k" || lowerChars == "k" {
                clearScrollback()
                return true
            }
            return false
        }
        if onlyCommand && key == "c" {
            if selection.active && !selection.getSelectedText().isEmpty {
                copy(self)
                return true
            }
            return false
        }
        if onlyCommand && key == "v" {
            guard isControllingSession else {
                onBlockedObserverInput?()
                return true
            }
            isHandlingUserKeyEvent = true
            defer { isHandlingUserKeyEvent = false }
            paste(self)
            return true
        }
        if onlyCommand && key == "a" {
            selectAll(self)
            return true
        }
        if onlyCommand && key == "f" {
            performFindAction(.showFindPanel)
            return true
        }
        if onlyCommand && key == "g" {
            performFindAction(.next)
            return true
        }
        if commandShift && key == "g" {
            performFindAction(.previous)
            return true
        }
        if (onlyCommand || commandShift) && (key == "=" || key == "+") {
            adjustFontSize(delta: 1.0)
            return true
        }
        if onlyCommand && key == "-" {
            adjustFontSize(delta: -1.0)
            return true
        }
        if onlyCommand && key == "0" {
            resetToDefaultFontSize()
            return true
        }
        if onlyCommand && event.keyCode == 126 {
            _ = jumpToPrompt(by: -1)
            return true
        }
        if onlyCommand && event.keyCode == 125 {
            _ = jumpToPrompt(by: 1)
            return true
        }
        guard onlyCommand, let byte = [51: UInt8(21), 123: 1, 124: 5][Int(event.keyCode)] else { return false }
        guard isControllingSession else { onBlockedObserverInput?(); return true }
        withKeyEvent(event) { send([byte]) }
        return true
    }

    public func feedOutputBytes(_ bytes: ArraySlice<UInt8>) {
        pasteEpoch &+= 1
        isFeedingOutput = true
        defer { isFeedingOutput = false }
        feed(byteArray: bytes)
    }

    public override func send(source: Terminal, data: ArraySlice<UInt8>) {
        if isHandlingUserMouseEvent, isFocusedPane, isControllingSession, !isFeedingOutput {
            if let button = reportedSecondaryButton, data.starts(with: [27, 91, 60]), data.last == 109,
               let end = data.firstIndex(of: 59),
               let flags = Int(String(decoding: data.dropFirst(3).prefix(upTo: end), as: UTF8.self)) {
                let release = Array("\u{1b}[<\(flags | button)".utf8) + Array(data[end...])
                terminalDelegate?.send(source: self, data: release[...])
            } else {
                terminalDelegate?.send(source: self, data: data)
            }
            return
        }
    }

    private static func nsColor(_ rgb: TerminalSurfaceRGB) -> NSColor {
        let token = ToolrollAccentRGB(r: rgb.r, g: rgb.g, b: rgb.b)
        let color = NSColor(ToolrollColor.dynamicRGB(token, token))
        return color.usingColorSpace(.sRGB) ?? color
    }
}

@MainActor
public final class SwiftTermSurface: NSObject, TerminalSurfaceProtocol {
    public static let defaultMaxScrollback = 10_000
    private static let maxOscPayloadBytes = 1_048_576

    private var targetCols: Int
    private var targetRows: Int
    private let maxScrollback: Int
    private var activeTheme: TerminalSurfaceTheme
    private var terminalView: ToolrollTerminalNSView?
    private var isSuspended: Bool = false
    private var isApplyingProgrammaticResize: Bool = false
    nonisolated(unsafe) private var accessibilityObserver: NSObjectProtocol?

    public var isControlling: Bool = false {
        didSet {
            terminalView?.isControllingSession = isControlling
        }
    }
    public private(set) var blockedClipboardWriteCount: Int = 0
    public var onUserInput: ((String) -> Void)?
    public var onBlockedObserverInput: (() -> Void)?
    public var onProtocolResponse: ((String) -> Void)?
    public var onResizeRequest: ((Int, Int) -> Void)?

    public static func isValidProtocolReply(_ data: ArraySlice<UInt8>) -> Bool {
        guard data.count >= 2 else { return false }
        for byte in data {
            if byte == 0x00 || byte == 0x03 || byte == 0x04 || byte == 0x0A || byte == 0x0D {
                return false
            }
        }
        let first = data[data.startIndex]
        if first == 0x1B {
            guard data.count >= 3 else { return false }
            let second = data[data.index(after: data.startIndex)]
            return second == 0x5B || second == 0x5D || second == 0x50 || second == 0x5F
        }
        return first == 0x9B || first == 0x9D || first == 0x90 || first == 0x9F
    }

    public init(
        cols: Int = 100,
        rows: Int = 28,
        maxScrollback: Int = SwiftTermSurface.defaultMaxScrollback,
        theme: TerminalSurfaceTheme = .defaultDark
    ) {
        self.targetCols = max(8, cols)
        self.targetRows = max(2, rows)
        self.maxScrollback = max(500, maxScrollback)
        self.activeTheme = theme
        super.init()
        _ = ensureTerminalView()
    }

    isolated deinit {
        removeAccessibilityObserver()
    }

    private func installAccessibilityObserver() {
        guard accessibilityObserver == nil else { return }
        accessibilityObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.syncReduceMotionCursor()
            }
        }
    }

    private func removeAccessibilityObserver() {
        if let observer = accessibilityObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            accessibilityObserver = nil
        }
    }

    private func syncReduceMotionCursor() {
        let style: CursorStyle = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? .steadyBlock : .blinkBlock
        terminalView?.getTerminal().setCursorStyle(style)
    }

    public var cols: Int {
        if let tv = terminalView {
            return tv.getTerminal().cols
        }
        return targetCols
    }

    public var rows: Int {
        if let tv = terminalView {
            return tv.getTerminal().rows
        }
        return targetRows
    }

    public var cursorRow: Int {
        guard let tv = terminalView else { return 0 }
        let term = tv.getTerminal()
        return max(0, min(term.rows - 1, term.buffer.y))
    }

    public var cursorCol: Int {
        guard let tv = terminalView else { return 0 }
        let term = tv.getTerminal()
        return max(0, min(term.cols - 1, term.buffer.x))
    }

    public var scrollbackCount: Int {
        guard let tv = terminalView else { return 0 }
        let term = tv.getTerminal()
        if term.isCurrentBufferAlternate {
            return 0
        }
        let total = totalBufferLines(in: term)
        return max(0, total - term.rows)
    }

    public var isAlternateScreen: Bool {
        terminalView?.getTerminal().isCurrentBufferAlternate ?? false
    }

    public var rendersDirectly: Bool { true }

    public var hostView: NSView? {
        guard !isSuspended else { return nil }
        return ensureTerminalView()
    }

    public var swiftTermView: ToolrollTerminalNSView? {
        guard !isSuspended else { return nil }
        return ensureTerminalView()
    }

    public func feed(_ data: Data) {
        guard !isSuspended, !data.isEmpty else { return }
        let tv = ensureTerminalView()
        let bytes = [UInt8](data)
        tv.feedOutputBytes(bytes[...])
    }

    public func receiveReplay(_ data: Data) { feed(data) }

    public func resize(cols newCols: Int, rows newRows: Int) {
        let clampedCols = max(8, newCols)
        let clampedRows = max(2, newRows)
        targetCols = clampedCols
        targetRows = clampedRows
        guard !isSuspended, let tv = terminalView else { return }
        let term = tv.getTerminal()
        guard term.cols != clampedCols || term.rows != clampedRows else { return }
        isApplyingProgrammaticResize = true
        tv.resize(cols: clampedCols, rows: clampedRows)
        isApplyingProgrammaticResize = false
    }

    public func clear() {
        guard let tv = terminalView else { return }
        tv.invalidateInteractionState()
        tv.getTerminal().resetToInitialState()
    }

    public func suspendRendering() {
        isSuspended = true
        removeAccessibilityObserver()
        if let tv = terminalView {
            tv.removeKeyDownMonitor()
            tv.terminalDelegate = nil
            tv.isControllingSession = false
            tv.onBlockedObserverInput = nil
            tv.removeFromSuperview()
            terminalView = nil
        }
    }

    public func resumeRendering() {
        guard isSuspended else { return }
        isSuspended = false
        _ = ensureTerminalView()
    }

    public func showFindBar() {
        terminalView?.openFindBar()
    }

    public func applyTheme(_ theme: TerminalSurfaceTheme) {
        activeTheme = theme
        terminalView?.applySurfaceTheme(theme)
    }

    public func snapshotLines(includeScrollback: Bool = true) -> [TerminalRenderLine] {
        guard !isSuspended, let tv = terminalView else { return [] }
        let term = tv.getTerminal()
        let bufferLines: [BufferLine]

        if includeScrollback && !term.isCurrentBufferAlternate {
            let base = term.buffer.totalLinesTrimmed
            let total = totalBufferLines(in: term)
            var collected: [BufferLine] = []
            collected.reserveCapacity(total)
            for offset in 0..<total {
                if let line = term.getScrollInvariantLine(row: base + offset) {
                    collected.append(line)
                }
            }
            bufferLines = collected
        } else {
            var collected: [BufferLine] = []
            collected.reserveCapacity(term.rows)
            for row in 0..<term.rows {
                if let line = term.getLine(row: row) {
                    collected.append(line)
                }
            }
            bufferLines = collected
        }

        let scrollbackRows = max(0, bufferLines.count - term.rows)
        var lastNonEmpty = min(bufferLines.count - 1, scrollbackRows + term.buffer.y)
        for idx in stride(from: bufferLines.count - 1, through: 0, by: -1) {
            if bufferLines[idx].getTrimmedLength() > 0 {
                lastNonEmpty = max(lastNonEmpty, idx)
                break
            }
        }
        guard lastNonEmpty >= 0, !bufferLines.isEmpty else { return [] }

        var result: [TerminalRenderLine] = []
        result.reserveCapacity(lastNonEmpty + 1)
        for idx in 0...lastNonEmpty {
            let runs = extractRuns(from: bufferLines[idx], terminal: term)
            result.append(TerminalRenderLine(id: idx, runs: runs))
        }
        return result
    }

    public func plainText() -> String {
        guard !isSuspended, let tv = terminalView else { return "" }
        let term = tv.getTerminal()
        let raw = String(decoding: term.getBufferAsData(kind: .active, encoding: .utf8), as: UTF8.self)
        var lines = raw.split(separator: "\n", omittingEmptySubsequences: false).map { line in
            String(line).replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
        }
        while lines.count > 1 && (lines.last?.isEmpty ?? false) {
            lines.removeLast()
        }
        return lines.joined(separator: "\n")
    }

    @discardableResult
    private func ensureTerminalView() -> ToolrollTerminalNSView {
        if let existing = terminalView {
            return existing
        }
        let cursorStyle: CursorStyle = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? .steadyBlock : .blinkBlock
        let options = TerminalOptions(
            cols: targetCols,
            rows: targetRows,
            convertEol: false,
            termName: "xterm-256color",
            cursorStyle: cursorStyle,
            scrollback: maxScrollback,
            maximumOscBytes: Self.maxOscPayloadBytes
        )
        let tv = ToolrollTerminalNSView(
            frame: .zero,
            fontSize: CGFloat(activeTheme.fontSize),
            options: options
        )
        tv.terminalDelegate = self
        tv.isControllingSession = isControlling
        tv.onBlockedObserverInput = { [weak self] in
            guard let self, !self.isSuspended else { return }
            self.onBlockedObserverInput?()
        }
        tv.applySurfaceTheme(activeTheme)
        terminalView = tv
        installAccessibilityObserver()
        return tv
    }

    private func totalBufferLines(in term: Terminal) -> Int {
        let base = term.buffer.totalLinesTrimmed
        let upperBound = maxScrollback + term.rows + 64
        guard term.getScrollInvariantLine(row: base) != nil else { return 0 }
        var low = 0
        var high = upperBound
        while low < high {
            let mid = (low + high + 1) / 2
            if term.getScrollInvariantLine(row: base + mid) != nil {
                low = mid
            } else {
                high = mid - 1
            }
        }
        return low + 1
    }

    private func extractRuns(from line: BufferLine, terminal: Terminal) -> [TerminalRun] {
        let count = line.getTrimmedLength()
        guard count > 0 else {
            return [TerminalRun(text: "", style: .plain)]
        }

        var runs: [TerminalRun] = []
        var currentStyle: TerminalCellStyle? = nil
        var buffer = ""

        for col in 0..<count {
            let cell = line[col]
            if cell.width == 0 {
                continue
            }
            let ch = terminal.getCharacter(for: cell)
            let normalizedChar: Character = (ch == "\0") ? " " : ch
            let cellStyle = mapStyle(cell.attribute)
            if let existingStyle = currentStyle {
                if existingStyle == cellStyle {
                    buffer.append(normalizedChar)
                } else {
                    runs.append(TerminalRun(text: buffer, style: existingStyle))
                    currentStyle = cellStyle
                    buffer = String(normalizedChar)
                }
            } else {
                currentStyle = cellStyle
                buffer = String(normalizedChar)
            }
        }

        if let finalStyle = currentStyle {
            runs.append(TerminalRun(text: buffer, style: finalStyle))
        }
        return runs.isEmpty ? [TerminalRun(text: "", style: .plain)] : runs
    }

    private func mapStyle(_ attr: Attribute) -> TerminalCellStyle {
        TerminalCellStyle(
            foreground: mapColor(attr.fg),
            background: mapColor(attr.bg),
            bold: attr.style.contains(.bold),
            dim: attr.style.contains(.dim),
            underline: attr.style.contains(.underline),
            inverse: attr.style.contains(.inverse)
        )
    }

    private func mapColor(_ color: Attribute.Color) -> TerminalColor {
        switch color {
        case .defaultColor, .defaultInvertedColor:
            return .default
        case .ansi256(let code):
            return code < 16 ? .ansi(code) : .palette(code)
        case .trueColor(let r, let g, let b):
            return .rgb(r, g, b)
        }
    }
}

extension SwiftTermSurface: TerminalViewDelegate {
    nonisolated public func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        MainActor.assumeIsolated {
            guard !isApplyingProgrammaticResize, !isSuspended else { return }
            let clampedCols = max(8, newCols)
            let clampedRows = max(2, newRows)
            targetCols = clampedCols
            targetRows = clampedRows
            onResizeRequest?(clampedCols, clampedRows)
        }
    }

    nonisolated public func setTerminalTitle(source: TerminalView, title: String) {}

    nonisolated public func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}

    nonisolated public func send(source: TerminalView, data: ArraySlice<UInt8>) {
        MainActor.assumeIsolated {
            guard !isSuspended,
                  !data.isEmpty,
                  isControlling,
                  let tv = source as? ToolrollTerminalNSView,
                  tv === terminalView, !tv.isCurrentlyFeedingOutput,
                  tv.isFocusedPane,
                  tv.isCurrentlyHandlingUserKeyEvent || tv.isCurrentlyHandlingUserMouseEvent
            else { return }
            let text = String(decoding: data, as: UTF8.self)
            if !text.isEmpty {
                onUserInput?(text)
            }
        }
    }

    nonisolated public func scrolled(source: TerminalView, position: Double) {}

    nonisolated public func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
        MainActor.assumeIsolated {
            confirmTerminalLink(link, in: source.window) { NSWorkspace.shared.open($0) }
        }
    }

    nonisolated public func bell(source: TerminalView) {}

    nonisolated public func clipboardCopy(source: TerminalView, content: Data) {
        MainActor.assumeIsolated {
            blockedClipboardWriteCount += 1
        }
    }

    nonisolated public func clipboardRead(source: TerminalView) -> Data? {
        nil
    }

    nonisolated public func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}

    nonisolated public func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
}
