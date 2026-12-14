import AppKit
import GhosttyTerminal

public enum TerminalEngine: String, CaseIterable, Sendable {
    case ghostty, swiftTerm

    public static let preferenceKey = "terminalEngine"
    public static var preferred: Self {
        Self(rawValue: UserDefaults.standard.string(forKey: preferenceKey) ?? "") ?? .ghostty
    }
}

@MainActor
public func makeTerminalSurface(
    engine: TerminalEngine = .preferred,
    theme: TerminalSurfaceTheme = .currentSystemTheme
) -> any TerminalSurfaceProtocol {
    switch engine {
    case .ghostty: GhosttySurface(theme: theme)
    case .swiftTerm: SwiftTermSurface(theme: theme)
    }
}

@MainActor
public final class GhosttySurface: NSObject, TerminalSurfaceProtocol, GhosttyInputTarget {
    public private(set) var cols = 100
    public private(set) var rows = 28
    public var reportsCursorPosition: Bool { false }
    public var cursorCol: Int { NSNotFound }
    public var cursorRow: Int { NSNotFound }
    public private(set) var scrollbackCount = 0
    public var isAlternateScreen: Bool { output.alternate }
    public var rendersDirectly: Bool { true }
    public var hostView: NSView? { view ?? failure }
    public var isControlling = false {
        didSet {
            if oldValue != isControlling {
                inputEpoch &+= 1
                view?.unmarkText()
            }
        }
    }
    public var onUserInput: ((String) -> Void)?
    public var onBlockedObserverInput: (() -> Void)?
    public var onResizeRequest: ((Int, Int) -> Void)?
    public var onProtocolResponse: ((String) -> Void)?
    public var isReadyForOutput: Bool { attached != nil && view?.window != nil }
    public var hasInputFocus: Bool {
        guard isReadyForOutput, !finished, configurationIssue == nil,
              let view, let window = view.window else { return false }
        return window.isKeyWindow && window.isVisible && window.firstResponder === view
            && !view.isHiddenOrHasHiddenAncestor && window.attachedSheet == nil
    }
    public var pendingOutputByteCount: Int { session?.pendingOutputByteCount ?? 0 }
    public private(set) var configurationIssue: String?

    private var theme: TerminalSurfaceTheme
    private var renderedBlinkCursor: Bool
    private var view: GhosttyInputView?
    private var failure: NSView?
    private var attached: TerminalSurface?
    private var output = GhosttyOutput()
    private var generation = 0
    private var cellSize: NSSize?
    private var requestedGrid: (Int, Int)?
    private var highWater = 1 << 20
    private var lowWater = 1 << 18
    private var backlog: (@Sendable (Bool) -> Void)?
    private var find: GhosttyFind?
    private(set) var session: InMemoryTerminalSession?
    private(set) var inputEpoch = 0
    private(set) var finished = false
    var selectedText: String? { attached?.readSelection() }
    var bracketedPaste: Bool { output.bracketedPaste }
    var applicationCursor: Bool { output.applicationCursor }

    public init(theme: TerminalSurfaceTheme = .currentSystemTheme) {
        self.theme = theme
        self.renderedBlinkCursor = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        super.init()
        resumeRendering()
    }

    private func currentGhosttyConfig() -> String {
        renderedBlinkCursor = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        return theme.ghosttyConfig(blinkCursor: renderedBlinkCursor)
    }

    func send(_ text: String) {
        guard isControlling, isReadyForOutput, hasInputFocus, !finished, !text.isEmpty else { return }
        onUserInput?(text)
    }

    public func feed(_ data: Data) {
        guard let session, configurationIssue == nil, !finished else { return }
        session.receive(output.filter(data))
    }

    public func receiveReplay(_ data: Data) {
        guard let session, configurationIssue == nil, !finished else { return }
        let grid = requestedGrid
        requestedGrid = nil
        if let grid, let view, let cellSize, isReadyForOutput, grid != (cols, rows) {
            let padX = CGFloat(TerminalSurfaceTheme.ghosttyPaddingX * 2)
            let padY = CGFloat(TerminalSurfaceTheme.ghosttyPaddingY * 2)
            view.setBoundsSize(NSSize(width: CGFloat(grid.0) * cellSize.width + padX,
                                      height: CGFloat(grid.1) * cellSize.height + padY))
            view.fitToSize()
            session.receiveReplay(output.filter(data))
            Task { [weak self, weak view] in
                _ = await Task.detached { session.waitForPendingOutput() }.value
                guard let self, let view, self.session === session else { return }
                view.setBoundsSize(view.frame.size)
                view.fitToSize()
            }
        } else {
            session.receiveReplay(output.filter(data))
        }
    }

    public func finish(code: Int?, signal: Int?) {
        guard !finished else { return }
        session?.receive(Data("\u{1b}[?25l".utf8))
        finished = true
        inputEpoch &+= 1
        view?.unmarkText()
    }

    public func setOutputBacklogHandler(highWater: Int, lowWater: Int, _ handler: (@Sendable (Bool) -> Void)?) {
        self.highWater = highWater
        self.lowWater = lowWater
        backlog = handler
        session?.setOutputBacklogHandler(highWater: highWater, lowWater: lowWater, handler)
    }

    public func resize(cols: Int, rows: Int) {
        let grid = (min(500, max(2, cols)), min(200, max(1, rows)))
        requestedGrid = grid
        if !isReadyForOutput { (self.cols, self.rows) = grid }
        view?.fitToSize()
    }

    public func clear() {
        guard let view, configurationIssue == nil else { return }
        find?.dismiss()
        view.unmarkText()
        resetSession(in: view)
    }

    private func resetSession(in view: GhosttyInputView) {
        generation &+= 1
        inputEpoch &+= 1
        output = GhosttyOutput()
        requestedGrid = nil
        cellSize = nil
        if view.bounds.size != view.frame.size { view.setBoundsSize(view.frame.size) }
        finished = false
        scrollbackCount = 0
        session?.setOutputBacklogHandler(highWater: highWater, lowWater: lowWater, nil)
        session?.discardPendingOutput()
        let session = InMemoryTerminalSession(
            write: { _ in },
            resize: { [weak self, generation] viewport in
                Task { @MainActor in
                    guard let self, self.generation == generation, self.isReadyForOutput else { return }
                    self.cols = min(500, max(2, Int(viewport.columns)))
                    self.rows = min(200, max(1, Int(viewport.rows)))
                    self.onResizeRequest?(self.cols, self.rows)
                }
            },
            suppressesPixelOnlyResizes: true
        )
        self.session = session
        session.setOutputBacklogHandler(highWater: highWater, lowWater: lowWater, backlog)
        view.configuration = TerminalSurfaceOptions(backend: .inMemory(session), waitAfterCommand: true)
    }

    public func suspendRendering() {
        generation &+= 1
        inputEpoch &+= 1
        isControlling = false
        find?.dismiss()
        find = nil
        session?.setOutputBacklogHandler(highWater: highWater, lowWater: lowWater, nil)
        session?.discardPendingOutput()
        view?.attachmentChanged = nil
        view?.owner = nil
        view?.controller = nil
        view?.removeFromSuperview()
        view = nil
        attached = nil
        session = nil
        failure?.removeFromSuperview()
        failure = nil
        scrollbackCount = 0
    }

    public func resumeRendering() {
        guard view == nil, failure == nil else { return }
        let config = currentGhosttyConfig()
        installController(TerminalController(configSource: .generated(config), theme: .init()), expectedConfig: config)
    }

    func installController(_ controller: TerminalController, expectedConfig: String? = nil) {
        let expected = expectedConfig ?? currentGhosttyConfig()
        guard controller.lastConfigurationIssue == nil, controller.renderedConfig == expected else {
            fail(controller.lastConfigurationIssue)
            return
        }
        configurationIssue = nil
        let view = GhosttyInputView(frame: .zero)
        self.view = view
        view.owner = self
        view.attachmentChanged = { [weak self, weak view] in
            guard let self, let view, self.view === view else { return }
            self.backlog?(!self.isReadyForOutput)
            guard view.window != nil, view.bounds.width > 0, view.bounds.height > 0, self.attached == nil,
                  view.controller != nil else { return }
            self.configurationIssue = "Ghostty could not create a Metal surface"
            view.controller = nil
            let label = self.recoveryLabel()
            label.frame = view.bounds
            label.autoresizingMask = [.width, .height]
            view.addSubview(label)
        }
        view.delegate = self
        resetSession(in: view)
        view.controller = controller
    }

    private func fail(_ issue: String?) {
        suspendRendering()
        configurationIssue = issue ?? "Ghostty configuration rejected"
        failure = recoveryLabel()
    }

    private func recoveryLabel() -> NSTextField {
        let text = NSTextField(wrappingLabelWithString: "Ghostty couldn’t start. Choose SwiftTerm in Appearance and reconnect.")
        text.alignment = .center
        return text
    }

    public func applyTheme(_ theme: TerminalSurfaceTheme) {
        let blink = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        guard theme != self.theme || blink != renderedBlinkCursor else { return }
        self.theme = theme
        guard let controller = view?.controller else { return }
        let config = currentGhosttyConfig()
        guard controller.updateConfigSource(.generated(config)),
              controller.lastConfigurationIssue == nil, controller.renderedConfig == config else {
            fail(controller.lastConfigurationIssue)
            return
        }
    }

    public func showFindBar() {
        guard let view, isReadyForOutput else { return }
        if find == nil { find = GhosttyFind(view: view) }
        find?.show()
    }

    public func snapshotLines(includeScrollback: Bool) -> [TerminalRenderLine] {
        guard let viewport = session?.readViewportText() else { return [] }
        return viewport.components(separatedBy: "\n").enumerated().map { row, line in
            TerminalRenderLine(id: row, runs: [TerminalRun(text: line, style: .plain)])
        }
    }

    public func plainText() -> String { session?.readViewportText() ?? "" }
}

extension GhosttySurface: TerminalSurfaceLifecycleDelegate, TerminalSurfaceScrollbarDelegate, TerminalSurfaceGridResizeDelegate,
    TerminalSurfaceClipboardConfirmationDelegate, TerminalSurfaceOpenURLHandlingDelegate, TerminalSurfaceSearchDelegate {
    public func terminalDidResize(_ size: TerminalGridMetrics) {
        guard let scale = view?.window?.backingScaleFactor, scale > 0,
              size.cellWidthPixels > 0, size.cellHeightPixels > 0 else { return }
        cellSize = NSSize(width: CGFloat(size.cellWidthPixels) / scale, height: CGFloat(size.cellHeightPixels) / scale)
    }

    public func terminalDidAttachSurface(_ surface: TerminalSurface) {
        attached = surface
        backlog?(false)
    }

    public func terminalDidDetachSurface() {
        attached = nil
        backlog?(true)
    }

    public func terminalDidUpdateScrollbar(_ scrollbar: TerminalScrollbar) {
        scrollbackCount = max(0, Int(clamping: scrollbar.total) - Int(clamping: scrollbar.len))
    }

    public func terminalDidRequestClipboardConfirmation(_ request: TerminalClipboardConfirmationRequest) {
        request.respond(allow: false)
    }

    public func terminalShouldHandleOpenURL(_ url: String, kind: TerminalOpenURLKind) -> Bool {
        confirmTerminalLink(url, in: view?.window) { NSWorkspace.shared.open($0) }
        return true
    }

    public func terminalDidStartSearch(needle: String?) { find?.start(needle) }
    public func terminalDidEndSearch() { find?.dismiss() }
    public func terminalDidUpdateSearchTotal(_ total: Int?) { find?.total = total }
    public func terminalDidUpdateSearchSelected(_ selected: Int?) { find?.selected = selected }
}
