import AppKit
import SwiftUI
import ToolrollCore

struct TerminalSurfaceHostView: View {
    @Bindable var session: LiveTerminalSession
    var autoFocus: Bool = true
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let theme = resolvedSurfaceTheme
        Group {
            if let hosted = session.hostView {
                NativeTerminalContainerRepresentable(
                    hostedView: hosted,
                    theme: theme,
                    session: session,
                    autoFocus: autoFocus
                )
            } else {
                fallbackTextSurface
            }
        }
        .background(ToolrollPalette.codeBg)
    }

    private var resolvedSurfaceTheme: TerminalSurfaceTheme {
        let isDark = colorScheme == .dark
        let base = isDark ? TerminalSurfaceTheme.defaultDark : TerminalSurfaceTheme.defaultLight
        let custom = WorkspaceThemeEngine.shared.config.effectiveCustomPalette
        let bg = custom?.ground.flatMap(WorkspaceThemeStore.parseHex).map { TerminalSurfaceRGB(r: $0.r, g: $0.g, b: $0.b) } ?? base.background
        let fg = custom?.ink.flatMap(WorkspaceThemeStore.parseHex).map { TerminalSurfaceRGB(r: $0.r, g: $0.g, b: $0.b) } ?? base.foreground
        let sel = custom?.selection.flatMap(WorkspaceThemeStore.parseHex).map { TerminalSurfaceRGB(r: $0.r, g: $0.g, b: $0.b) } ?? base.selection
        return TerminalSurfaceTheme(
            foreground: fg,
            background: bg,
            cursor: fg,
            selection: sel,
            ansiPalette: base.ansiPalette,
            fontSize: base.fontSize
        )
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

    func makeNSView(context: Context) -> TerminalContainerNSView {
        let container = TerminalContainerNSView()
        container.mount(hostedView, autoFocus: autoFocus)
        session.applyTheme(theme)
        return container
    }

    func updateNSView(_ nsView: TerminalContainerNSView, context: Context) {
        nsView.mount(hostedView, autoFocus: autoFocus)
        session.applyTheme(theme)
    }
}

@MainActor
private final class TerminalContainerNSView: NSView {
    private weak var mountedView: NSView?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func mount(_ view: NSView, autoFocus: Bool) {
        if mountedView === view && view.superview === self {
            return
        }
        mountedView?.removeFromSuperview()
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

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        focusMountedViewIfIdle()
    }

    override func mouseDown(with event: NSEvent) {
        super.mouseDown(with: event)
        if let mountedView {
            window?.makeFirstResponder(mountedView)
        }
    }

    private func focusMountedViewIfIdle() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let win = self.window, let target = self.mountedView else { return }
            if win.attachedSheet == nil && !(win.firstResponder is NSTextView) {
                win.makeFirstResponder(target)
            }
        }
    }
}
