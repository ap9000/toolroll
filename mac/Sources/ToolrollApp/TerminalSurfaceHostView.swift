import AppKit
import SwiftUI
import ToolrollCore

#if !canImport(GhosttyTerminal)
// SwiftTerm-only builds use the same entry point as ToolrollCore's dual-engine build.
enum TerminalEngine: String {
    case swiftTerm, ghostty
    static let preferenceKey = "terminalEngine"
    static let preferred = TerminalEngine.swiftTerm
}

@MainActor
func makeTerminalSurface(engine: TerminalEngine = .preferred) -> any TerminalSurfaceProtocol {
    SwiftTermSurface(theme: terminalTheme(scheme: NSApp?.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? .dark : .light))
}
#endif

@MainActor
func terminalTheme(scheme: ColorScheme) -> TerminalSurfaceTheme {
    let palette = ToolrollPalette.terminal
    var values = EnvironmentValues()
    values.colorScheme = scheme
    func rgb(_ color: Color) -> TerminalSurfaceRGB {
        let value = color.resolve(in: values)
        return TerminalSurfaceRGB(r: Double(value.red), g: Double(value.green), b: Double(value.blue))
    }
    return TerminalSurfaceTheme(
        foreground: rgb(palette.terminalForeground), background: rgb(palette.terminalBackground),
        cursor: rgb(palette.terminalCursor), selection: rgb(palette.terminalSelection),
        ansiPalette: palette.terminalAnsi.map(rgb), fontSize: 12
    )
}

// Renderer choice is fixed at attachment, even if Appearance changes while
// the session is open. Ghostty already asks before sending a multiline paste.
@MainActor
enum WorkbenchSurfaces {
    private static let confirmsPaste = NSHashTable<AnyObject>.weakObjects()

    static func make() -> any TerminalSurfaceProtocol {
        let engine = TerminalEngine.preferred
        let surface = makeTerminalSurface(engine: engine)
        if engine == .ghostty { confirmsPaste.add(surface as AnyObject) }
        return surface
    }

    static func needsPasteConfirmation(_ session: LiveTerminalSession) -> Bool {
        !confirmsPaste.contains(session.currentSurface as AnyObject)
    }
}

struct TerminalSurfaceHostView: View {
    @Bindable var session: LiveTerminalSession
    var autoFocus: Bool = true
    /// False for a terminal in an unfocused split pane: it gives up keyboard focus so typing goes to the focused pane.
    var isFocused: Bool = true
    var onActivate: (() -> Void)? = nil
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let theme = resolvedSurfaceTheme
        Group {
            if let hosted = session.hostView {
                NativeTerminalContainerRepresentable(
                    hostedView: hosted,
                    theme: theme,
                    session: session,
                    autoFocus: autoFocus,
                    isFocused: isFocused,
                    onActivate: onActivate
                )
            } else {
                fallbackTextSurface
            }
        }
        .background(ToolrollPalette.terminal.terminalBackground)
    }

    private var resolvedSurfaceTheme: TerminalSurfaceTheme {
        terminalTheme(scheme: colorScheme)
    }

    private var fallbackTextSurface: some View {
        ScrollViewReader { proxy in
            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 2) {
                    if session.renderLines.isEmpty {
                        HStack(spacing: 6) {
                            Text("Waiting for shell output…")
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                            Text("▋")
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.live)
                        }
                    } else {
                        ForEach(session.renderLines) { line in
                            Text(line.plainText)
                                .font(.system(size: 12.5, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.ink)
                                .textSelection(.enabled)
                                .id(line.id)
                        }
                    }
                    Color.clear.frame(height: 12).id("terminal-fallback-bottom")
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onChange(of: session.renderRevision) { _, _ in
                proxy.scrollTo("terminal-fallback-bottom", anchor: .bottom)
            }
        }
    }
}

private struct NativeTerminalContainerRepresentable: NSViewRepresentable {
    let hostedView: NSView
    let theme: TerminalSurfaceTheme
    let session: LiveTerminalSession
    let autoFocus: Bool
    let isFocused: Bool
    let onActivate: (() -> Void)?

    func makeNSView(context: Context) -> TerminalContainerNSView {
        let container = TerminalContainerNSView()
        container.mount(hostedView, session: session, autoFocus: autoFocus)
        container.setPaneFocused(isFocused, onActivate: onActivate)
        container.apply(theme)
        return container
    }

    func updateNSView(_ nsView: TerminalContainerNSView, context: Context) {
        nsView.mount(hostedView, session: session, autoFocus: autoFocus)
        nsView.setPaneFocused(isFocused, onActivate: onActivate)
        nsView.apply(theme)
    }
}

@MainActor
final class TerminalContainerNSView: NSView {
    private weak var session: LiveTerminalSession?
    private var lastTheme: TerminalSurfaceTheme?
    private var wantsAutoFocus = false
    private var monitor: Any?
    private var focusRequest = 0

    static func enclosing(_ responder: NSResponder?) -> TerminalContainerNSView? {
        var view = responder as? NSView
        while let current = view {
            if let host = current as? TerminalContainerNSView { return host }
            view = current.superview
        }
        return nil
    }

    func apply(_ theme: TerminalSurfaceTheme) {
        guard theme != lastTheme else { return }
        lastTheme = theme
        session?.applyTheme(theme)
    }

    private weak var mountedView: NSView?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func mount(_ view: NSView, session: LiveTerminalSession, autoFocus: Bool) {
        self.session = session
        wantsAutoFocus = autoFocus
        if mountedView === view && view.superview === self {
            return
        }
        lastTheme = nil
        if mountedView?.superview === self { mountedView?.removeFromSuperview() }
        view.removeFromSuperview()
        view.translatesAutoresizingMaskIntoConstraints = false
        addSubview(view)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
            view.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -4),
            view.topAnchor.constraint(equalTo: topAnchor, constant: 6),
            view.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -4),
        ])
        mountedView = view
        if autoFocus {
            focusMountedViewIfIdle()
        }
    }

    private var isPaneFocused = true

    private var onActivate: (() -> Void)?

    func setPaneFocused(_ focused: Bool, onActivate: (() -> Void)?) {
        self.onActivate = onActivate
        guard focused != isPaneFocused else { return }
        isPaneFocused = focused
        focusRequest &+= 1
        if focused {
            focusMountedViewIfIdle()
        } else if let win = window, Self.enclosing(win.firstResponder) === self {
            win.makeFirstResponder(nil)
        }
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
        focusRequest &+= 1
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard window != nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .keyDown]) { [weak self] event in
            let blocked = MainActor.assumeIsolated { self?.accept(event) == false }
            return blocked ? nil : event
        }
        if isPaneFocused && wantsAutoFocus { focusMountedViewIfIdle() }
    }

    private func accept(_ event: NSEvent) -> Bool {
        guard let win = window, event.window === win else { return true }
        if event.type == .leftMouseDown {
            if !isHiddenOrHasHiddenAncestor, win.attachedSheet == nil,
               let content = win.contentView, let hit = content.hitTest(event.locationInWindow),
               hit === self || hit.isDescendant(of: self) {
                onActivate?()
            }
            return true
        }
        guard let target = mountedView, win.firstResponder === target else { return true }
        guard isPaneFocused, !isHiddenOrHasHiddenAncestor, win.isVisible, win.isKeyWindow,
              win.attachedSheet == nil, target.superview === self else { return false }
        guard event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
              event.charactersIgnoringModifiers?.lowercased() == "v",
              let session, session.isControlling, WorkbenchSurfaces.needsPasteConfirmation(session) else { return true }
        let board = NSPasteboard.general
        let revision = board.changeCount
        guard let text = board.string(forType: .string),
              text.rangeOfCharacter(from: .newlines) != nil else { return true }
        let epoch = session.epoch
        let attached = session.lastAttachedAt
        let alert = NSAlert()
        alert.messageText = "Paste multiple lines?"
        alert.informativeText = "Line breaks can run commands immediately."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Paste")
        guard alert.runModal() == .alertSecondButtonReturn else { return false }
        // Let the original key event continue to the renderer only while its
        // destination, lease and clipboard still match the user's confirmation.
        return board.changeCount == revision && session.epoch == epoch && session.lastAttachedAt == attached
            && session.isControlling && session.isRendering && session.hostView === target
            && isPaneFocused && window === win && win.isKeyWindow && win.attachedSheet == nil
            && win.firstResponder === target && target.superview === self && !isHiddenOrHasHiddenAncestor
    }

    override func mouseDown(with event: NSEvent) {
        onActivate?()
        if isPaneFocused { focusMountedViewIfIdle() }
    }

    private func focusMountedViewIfIdle() {
        focusRequest &+= 1
        let request = focusRequest
        DispatchQueue.main.async { [weak self] in
            guard let self, request == self.focusRequest, self.isPaneFocused,
                  !self.isHiddenOrHasHiddenAncestor, let win = self.window, win.isVisible, win.isKeyWindow,
                  let target = self.mountedView, target.superview === self, target.window === win,
                  win.attachedSheet == nil, !(win.firstResponder is NSTextView),
                  (win.firstResponder as? NSTextInputClient)?.hasMarkedText() != true else { return }
            win.makeFirstResponder(target)
        }
    }
}
