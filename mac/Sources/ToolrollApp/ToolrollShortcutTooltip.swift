import AppKit
import SwiftUI
import ToolrollSharedUI

@MainActor
final class ToolrollTooltipController {
    static let shared = ToolrollTooltipController()

    private var panel: NSPanel?
    private var activeToken: UUID?
    private var showTask: Task<Void, Never>?
    private var lastHiddenAt: Date?
    private var dismissMonitor: Any?

    private init() {}

    func scheduleShow(
        token: UUID,
        title: String,
        shortcut: String?,
        anchorView: NSView,
        reducedMotion: Bool
    ) {
        showTask?.cancel()
        activeToken = token

        let warm = lastHiddenAt.map { Date().timeIntervalSince($0) < 0.28 } ?? false
        let delayMs: UInt64 = warm ? 40 : 320

        showTask = Task { @MainActor [weak self, weak anchorView] in
            try? await Task.sleep(for: .milliseconds(delayMs))
            guard let self, !Task.isCancelled, self.activeToken == token,
                  let anchorView, let window = anchorView.window, window.isVisible else { return }
            self.present(title: title, shortcut: shortcut, anchorView: anchorView, in: window, reducedMotion: reducedMotion)
        }
    }

    func hide(token: UUID) {
        guard activeToken == token else { return }
        dismissNow()
    }

    func dismissNow() {
        showTask?.cancel()
        showTask = nil
        activeToken = nil
        if let monitor = dismissMonitor {
            NSEvent.removeMonitor(monitor)
            dismissMonitor = nil
        }
        if let panel, panel.isVisible {
            panel.orderOut(nil)
            lastHiddenAt = Date()
        }
    }

    private func present(
        title: String,
        shortcut: String?,
        anchorView: NSView,
        in window: NSWindow,
        reducedMotion: Bool
    ) {
        let content = ToolrollTooltipPill(title: title, shortcut: shortcut)
        let hosting = NSHostingView(rootView: content)
        let size = hosting.fittingSize
        hosting.frame = NSRect(origin: .zero, size: size)

        let panel: NSPanel
        if let existing = self.panel {
            panel = existing
        } else {
            let created = NSPanel(
                contentRect: NSRect(origin: .zero, size: size),
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            created.level = .floating
            created.ignoresMouseEvents = true
            created.isOpaque = false
            created.backgroundColor = .clear
            created.hasShadow = true
            created.hidesOnDeactivate = true
            created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
            created.animationBehavior = .none
            self.panel = created
            panel = created
        }

        panel.appearance = window.effectiveAppearance
        panel.contentView = hosting
        panel.setContentSize(size)

        let rectInWindow = anchorView.convert(anchorView.bounds, to: nil)
        let rectOnScreen = window.convertToScreen(rectInWindow)
        let screenFrame = (window.screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        let gap: CGFloat = 6
        var originX = rectOnScreen.midX - size.width / 2
        originX = max(screenFrame.minX + 8, min(originX, screenFrame.maxX - size.width - 8))

        var originY = rectOnScreen.minY - size.height - gap
        if originY < screenFrame.minY + 8 {
            originY = rectOnScreen.maxY + gap
        }

        panel.setFrameOrigin(NSPoint(x: round(originX), y: round(originY)))
        installDismissMonitor()

        if reducedMotion || panel.isVisible {
            panel.alphaValue = 1
            panel.orderFront(nil)
        } else {
            panel.alphaValue = 0
            panel.orderFront(nil)
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.12
                panel.animator().alphaValue = 1
            }
        }
    }

    private func installDismissMonitor() {
        guard dismissMonitor == nil else { return }
        dismissMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]) { [weak self] event in
            self?.dismissNow()
            return event
        }
    }
}

private struct ToolrollTooltipPill: View {
    let title: String
    let shortcut: String?

    var body: some View {
        HStack(spacing: 7) {
            Text(verbatim: title)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(ToolrollPalette.ink)
            if let shortcut, !shortcut.isEmpty {
                Text(verbatim: shortcut)
                    .font(.system(size: 11.5, weight: .medium, design: .rounded))
                    .foregroundStyle(ToolrollPalette.muted)
            }
        }
        .fixedSize()
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 0.5)
        )
        .padding(4)
    }
}

private final class TooltipAnchorNSView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private struct TooltipAnchorBridge: NSViewRepresentable {
    let onResolve: (NSView) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = TooltipAnchorNSView(frame: .zero)
        DispatchQueue.main.async { onResolve(view) }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        DispatchQueue.main.async { onResolve(nsView) }
    }
}

private struct ToolrollTooltipModifier: ViewModifier {
    let title: String
    let shortcut: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var token = UUID()
    @State private var anchorView: NSView?
    @State private var hovering = false

    func body(content: Content) -> some View {
        content
            .background(
                TooltipAnchorBridge { view in
                    if anchorView !== view { anchorView = view }
                }
                .allowsHitTesting(false)
            )
            .onHover { inside in
                hovering = inside
                if inside, let anchorView {
                    ToolrollTooltipController.shared.scheduleShow(
                        token: token,
                        title: title,
                        shortcut: shortcut,
                        anchorView: anchorView,
                        reducedMotion: reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion
                    )
                } else {
                    ToolrollTooltipController.shared.hide(token: token)
                }
            }
            .onDisappear {
                hovering = false
                ToolrollTooltipController.shared.hide(token: token)
            }
            .onChange(of: title) { _, newTitle in
                if hovering, let anchorView {
                    ToolrollTooltipController.shared.scheduleShow(
                        token: token,
                        title: newTitle,
                        shortcut: shortcut,
                        anchorView: anchorView,
                        reducedMotion: reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion
                    )
                }
            }
    }
}

extension View {
    func toolrollTooltip(_ title: String, shortcut: String? = nil) -> some View {
        modifier(ToolrollTooltipModifier(title: title, shortcut: shortcut))
    }
}
