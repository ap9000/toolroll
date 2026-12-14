import AppKit
import Foundation
import SwiftTerm
import ToolrollShared
import ToolrollSharedUI

@MainActor
public final class ToolrollTerminalNSView: TerminalView {
    public static let minFontSize: CGFloat = 10.0
    public static let maxFontSize: CGFloat = 24.0

    public private(set) var currentFontSize: CGFloat
    public var copyHandler: ((String) -> Void)?
    public var pasteHandler: (() -> String?)?
    public var isControllingSession: Bool = false
    public var onBlockedObserverInput: (() -> Void)?
    private var isFeedingOutput: Bool = false
    private var isHandlingUserKeyEvent: Bool = false
    nonisolated(unsafe) private var keyDownMonitor: Any?

    public var isCurrentlyFeedingOutput: Bool {
        isFeedingOutput
    }

    public var isCurrentlyHandlingUserKeyEvent: Bool {
        isHandlingUserKeyEvent
    }

    public func openFindBar() {
        window?.makeFirstResponder(self)
        let item = NSMenuItem()
        item.tag = Int(NSFindPanelAction.showFindPanel.rawValue)
        performFindPanelAction(item)
    }

    public var isFocusedPane: Bool {
        guard let win = window else { return false }
        return win.firstResponder === self && win.attachedSheet == nil
    }

    public init(frame: CGRect, fontSize: CGFloat = 12.5, options: TerminalOptions) {
        let clamped = min(max(fontSize, Self.minFontSize), Self.maxFontSize)
        self.currentFontSize = clamped
        let initialFont = Self.preferredMonospaceFont(size: clamped)
        super.init(frame: frame, font: initialFont, options: options)
        self.optionAsMetaKey = TerminalOptionAsMeta.preferred != .off
        self.allowMouseReporting = false
        self.caretViewTracksFocus = true
    }

    @available(*, unavailable)
    public required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    deinit {
        if let monitor = keyDownMonitor {
            keyDownMonitor = nil
            DispatchQueue.main.async {
                NSEvent.removeMonitor(monitor)
            }
        }
    }

    public override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil {
            installKeyDownMonitorIfNeeded()
        } else {
            removeKeyDownMonitor()
        }
    }

    public func installKeyDownMonitorIfNeeded() {
        guard keyDownMonitor == nil else { return }
        keyDownMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let consumed = MainActor.assumeIsolated { () -> Bool in
                guard let self else { return false }
                return self.interceptLocalKeyDown(event)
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

    private func interceptLocalKeyDown(_ event: NSEvent) -> Bool {
        guard event.type == .keyDown, let win = window, win.isKeyWindow, isFocusedPane else {
            return false
        }
        if let eventWindow = event.window, eventWindow !== win {
            return false
        }
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags.contains(.command) {
            return false
        }
        guard !isFeedingOutput else {
            return true
        }
        guard isControllingSession else {
            onBlockedObserverInput?()
            return true
        }
        dispatchUserKeyDown(event)
        return true
    }

    public func dispatchUserKeyDown(_ event: NSEvent) {
        guard event.type == .keyDown, isFocusedPane, !isFeedingOutput else { return }
        guard isControllingSession else {
            onBlockedObserverInput?()
            return
        }
        let previousOptionAsMeta = optionAsMetaKey
        optionAsMetaKey = TerminalOptionAsMeta.preferred.usesOptionAsMeta(event.modifierFlags)
        isHandlingUserKeyEvent = true
        defer {
            isHandlingUserKeyEvent = false
            optionAsMetaKey = previousOptionAsMeta
        }
        keyDown(with: event)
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
        if let pasteHandler {
            let text = pasteHandler() ?? ""
            guard !text.isEmpty else { return }
            if getTerminal().bracketedPasteMode {
                send(txt: "\u{1B}[200~\(text)\u{1B}[201~")
            } else {
                send(txt: text)
            }
            return
        }
        super.paste(sender)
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
        guard event.type == .keyDown, isFocusedPane, !isFeedingOutput else {
            return false
        }
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard flags.contains(.command) else {
            return false
        }
        let onlyCommand = flags == [.command]
        let commandShift = flags == [.command, .shift]
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""

        if onlyCommand && key == "c" {
            if selection.active {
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
            let item = NSMenuItem()
            item.tag = Int(NSFindPanelAction.showFindPanel.rawValue)
            performFindPanelAction(item)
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
        if onlyCommand && event.keyCode == 51 {
            guard isControllingSession else {
                onBlockedObserverInput?()
                return true
            }
            isHandlingUserKeyEvent = true
            defer { isHandlingUserKeyEvent = false }
            send([0x15])
            return true
        }
        if onlyCommand && event.keyCode == 123 {
            guard isControllingSession else {
                onBlockedObserverInput?()
                return true
            }
            isHandlingUserKeyEvent = true
            defer { isHandlingUserKeyEvent = false }
            send([0x01])
            return true
        }
        if onlyCommand && event.keyCode == 124 {
            guard isControllingSession else {
                onBlockedObserverInput?()
                return true
            }
            isHandlingUserKeyEvent = true
            defer { isHandlingUserKeyEvent = false }
            send([0x05])
            return true
        }
        return false
    }

    public func feedOutputBytes(_ bytes: ArraySlice<UInt8>) {
        isFeedingOutput = true
        defer { isFeedingOutput = false }
        feed(byteArray: bytes)
    }

    public override func send(source: Terminal, data: ArraySlice<UInt8>) {
    }

    private static func nsColor(_ rgb: TerminalSurfaceRGB) -> NSColor {
        let token = SignalAccentRGB(r: rgb.r, g: rgb.g, b: rgb.b)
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
        tv.getTerminal().resetToInitialState()
    }

    public func suspendRendering() {
        isSuspended = true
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
        let options = TerminalOptions(
            cols: targetCols,
            rows: targetRows,
            convertEol: false,
            termName: "xterm-256color",
            cursorStyle: .blinkBlock,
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
                  !tv.isCurrentlyFeedingOutput,
                  tv.isFocusedPane,
                  tv.isCurrentlyHandlingUserKeyEvent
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
