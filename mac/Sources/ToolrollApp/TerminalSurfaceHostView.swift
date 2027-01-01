import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

@MainActor
func terminalTheme(scheme: ColorScheme, settings: TerminalSettings, reduceTransparency: Bool = false) -> TerminalSurfaceTheme {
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
        ansiPalette: palette.terminalAnsi.map(rgb), fontSize: settings.fontSize,
        dark: scheme == .dark, glass: !reduceTransparency && WorkspaceThemeEngine.shared.glass
    )
}

@MainActor
func currentAppTerminalTheme() -> TerminalSurfaceTheme {
    let scheme: ColorScheme
    if let preferred = WorkspaceThemeEngine.shared.preferredColorScheme {
        scheme = preferred
    } else if NSApp?.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .aqua {
        scheme = .light
    } else {
        scheme = .dark
    }
    return terminalTheme(scheme: scheme, settings: TerminalSettings.load())
}

@MainActor
enum WorkbenchSurfaces {
    static func make() -> any TerminalSurfaceProtocol {
        makeTerminalSurface(engine: TerminalEngine.preferred, theme: currentAppTerminalTheme())
    }
}

@MainActor @Observable
final class TerminalAppearance: NSObject {
    static let shared = TerminalAppearance()
    private(set) var settings = TerminalSettings.load()

    private override init() {
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(refresh),
            name: Notification.Name("ToolrollTerminalSettingsChanged"), object: UserDefaults.standard)
    }

    @objc private func refresh() {
        settings = TerminalSettings.load()
    }

    func background(_ scheme: ColorScheme) -> Color {
        let rgb = settings.resolvedTheme(terminalTheme(scheme: scheme, settings: settings)).background
        return Color(.sRGB, red: rgb.r, green: rgb.g, blue: rgb.b)
    }
}

@MainActor
final class TerminalMenuFocus: NSObject, ObservableObject {
    static let shared = TerminalMenuFocus()
    @Published private(set) var active = false
    private var observation: NSKeyValueObservation?

    private override init() {
        super.init()
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(trackWindow), name: name, object: nil)
        }
        trackWindow()
    }

    @objc private func trackWindow() {
        observation = NSApp?.keyWindow?.observe(\.firstResponder) { [weak self] _, _ in
            DispatchQueue.main.async { [weak self] in self?.update() }
        }
        update()
    }

    private func update() {
        let focused = TerminalContainerNSView.keyboardTarget != nil
        if active != focused { active = focused }
    }
}

enum TerminalMenuAction: CaseIterable {
    case reset, previous, next

    var title: String {
        switch self {
        case .reset: "Reset text size"
        case .previous: "Previous prompt"
        case .next: "Next prompt"
        }
    }

    var key: KeyEquivalent {
        switch self {
        case .reset: "0"
        case .previous: .upArrow
        case .next: .downArrow
        }
    }

    @MainActor func perform() {
        guard let target = TerminalContainerNSView.keyboardTarget, let window = target.window,
              (target as? NSTextInputClient)?.hasMarkedText() != true else { return }
        let characters = String(key.character)
        let code: UInt16 = switch self {
        case .reset: 29
        case .previous: 126
        case .next: 125
        }
        if let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command,
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
            characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code) {
            _ = target.performKeyEquivalent(with: event)
        }
    }
}

struct TerminalSurfaceHostView: View {
    @Bindable var session: LiveTerminalSession
    var autoFocus: Bool = true
    var isFocused: Bool = true
    var onActivate: (() -> Void)? = nil
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @State private var hosted: NSView?
    @State private var status: TerminalSurfaceStatus?
    @State private var fallback = false

    var body: some View {
        let settings = TerminalAppearance.shared.settings
        let base = terminalTheme(scheme: colorScheme, settings: settings, reduceTransparency: reduceTransparency)
        let theme = settings.resolvedTheme(base)
        Group {
            if let hosted {
                NativeTerminalContainerRepresentable(
                    hostedView: hosted,
                    theme: hosted is ToolrollTerminalNSView ? theme : base,
                    settings: settings,
                    session: session,
                    autoFocus: autoFocus,
                    isFocused: isFocused,
                    onActivate: onActivate
                )
                .overlay(alignment: .topLeading) {
                    if let status { TerminalLinkPreview(status: status) }
                }
            } else if fallback {
                fallbackTextSurface
            } else {
                Color.clear
            }
        }
        .background(Color(.sRGB, red: theme.background.r, green: theme.background.g, blue: theme.background.b))
        .onChange(of: session.isRendering ? session.lastAttachedAt : nil, initial: true) { _, _ in
            hosted = session.hostView
            status = session.currentSurface.terminalStatus
            fallback = hosted == nil
        }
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

private struct TerminalLinkPreview: View {
    let status: TerminalSurfaceStatus
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let destination = status.hoverURL
        GeometryReader { proxy in
            if let destination, proxy.size.height >= 80 {
                ViewThatFits(in: .horizontal) {
                    Text(verbatim: destination)
                    Text(verbatim: Self.authority(destination)).truncationMode(.middle)
                }
                .font(DesignTokens.typeFootnote)
                .lineLimit(1)
                .padding(.horizontal, DesignTokens.spaceSm)
                .padding(.vertical, DesignTokens.spaceXs)
                .toolrollGlassCapsule(interactive: false)
                .padding(DesignTokens.spaceSm)
                .accessibilityLabel(destination)
                .transition(.opacity)
            }
        }
        .allowsHitTesting(false)
        .animation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation, value: destination != nil)
    }

    static func authority(_ destination: String) -> String {
        guard let start = destination.range(of: "://")?.upperBound else { return destination }
        let end = destination[start...].firstIndex(where: { "/?#".contains($0) }) ?? destination.endIndex
        return String(destination[..<end]) + (end == destination.endIndex ? "" : "/…")
    }
}

private struct NativeTerminalContainerRepresentable: NSViewRepresentable {
    let hostedView: NSView
    let theme: TerminalSurfaceTheme
    let settings: TerminalSettings
    let session: LiveTerminalSession
    let autoFocus: Bool
    let isFocused: Bool
    let onActivate: (() -> Void)?

    func makeNSView(context: Context) -> TerminalContainerNSView {
        let container = TerminalContainerNSView()
        updateNSView(container, context: context)
        return container
    }

    func updateNSView(_ nsView: TerminalContainerNSView, context: Context) {
        nsView.mount(hostedView, session: session, autoFocus: autoFocus)
        nsView.setPaneFocused(isFocused, onActivate: onActivate)
        nsView.apply(theme, settings: settings)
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

    static var keyboardTarget: NSView? {
        guard let win = NSApp?.keyWindow, win.isKeyWindow, win.isVisible, win.attachedSheet == nil,
              let view = win.firstResponder as? NSView, let container = view.superview as? TerminalContainerNSView,
              container.isPaneFocused, container.mountedView === view, !view.isHiddenOrHasHiddenAncestor,
              container.session?.hostView === view else { return nil }
        return view
    }

    func apply(_ theme: TerminalSurfaceTheme, settings: TerminalSettings) {
        if let swiftTerm = mountedView as? ToolrollTerminalNSView {
            let padding = CGSize(width: settings.paddingX, height: settings.paddingY)
            if inset != padding { inset = padding; needsLayout = true }
            if let previous = lastTheme, previous.fontSize != theme.fontSize {
                swiftTerm.setFontSize(theme.fontSize)
            }
        }
        guard theme != lastTheme else { return }
        lastTheme = theme
        session?.applyTheme(theme)
    }

    private weak var mountedView: NSView?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        clipsToBounds = true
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
        view.translatesAutoresizingMaskIntoConstraints = true
        view.autoresizingMask = []
        inset = .zero
        hasSizedMountedView = false
        resizePending = false
        nextResize = .now()
        mountedView = view
        let initialFrame = bounds.insetBy(dx: inset.width, dy: inset.height)
        if initialFrame.width > 1, initialFrame.height > 1 {
            view.frame = initialFrame
            hasSizedMountedView = true
        } else {
            view.frame = .zero
        }
        addSubview(view)
        needsLayout = true
        if autoFocus {
            focusMountedViewIfIdle()
        }
    }

    private var inset = CGSize.zero
    private var hasSizedMountedView = false
    private var resizePending = false
    private var nextResize = DispatchTime.now()
    override var isFlipped: Bool { true }

    override func setFrameSize(_ newSize: NSSize) {
        let changed = newSize != frame.size
        super.setFrameSize(newSize)
        if changed { needsLayout = true }
    }

    override func layout() {
        super.layout()
        guard let view = mountedView, view.superview === self, !resizePending else { return }
        let frame = bounds.insetBy(dx: inset.width, dy: inset.height)
        guard frame.width > 1, frame.height > 1, view.frame != frame else { return }
        if hasSizedMountedView, view.frame.width > 0, DispatchTime.now() < nextResize {
            resizePending = true
            DispatchQueue.main.asyncAfter(deadline: nextResize) { [weak self] in
                self?.resizePending = false
                self?.needsLayout = true
            }
            return
        }
        view.frame = frame
        hasSizedMountedView = true
        nextResize = .now() + .milliseconds(32)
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
        return true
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
