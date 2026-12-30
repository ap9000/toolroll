import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

enum PermissionPlacement {
    static func appKitFrame(_ bounds: CGRect, primaryTop: CGFloat) -> CGRect {
        CGRect(x: bounds.minX, y: primaryTop - bounds.maxY, width: bounds.width, height: bounds.height)
    }

    static func beside(_ anchor: CGRect, in screen: CGRect, preferredHeight: CGFloat = 480) -> CGRect {
        let gap: CGFloat = 12
        let right = screen.maxX - anchor.maxX - gap
        let left = anchor.minX - screen.minX - gap
        let width = min(screen.width, max(272, min(348, max(left, right))))
        let height = min(preferredHeight, screen.height)
        let x = right >= width || right >= left ? anchor.maxX + gap : anchor.minX - gap - width
        return CGRect(x: max(screen.minX, min(x, screen.maxX - width)),
                      y: max(screen.minY, min(anchor.midY - height / 2, screen.maxY - height)),
                      width: width, height: height)
    }

    @MainActor
    static func settingsFrame() -> CGRect? {
        let ids = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences")
            .map(\.processIdentifier))
        guard !ids.isEmpty, let top = NSScreen.screens.first?.frame.maxY,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }
        for window in windows {
            guard let pid = window[kCGWindowOwnerPID as String] as? pid_t, ids.contains(pid),
                  window[kCGWindowLayer as String] as? Int == 0,
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds), frame.width > 300, frame.height > 250 else { continue }
            return appKitFrame(frame, primaryTop: top)
        }
        return nil
    }
}

@MainActor
final class PermissionPanel: NSObject, NSWindowDelegate {
    static let shared = PermissionPanel()
    private var panel: NSPanel?
    private var guide: PermissionGuide?
    private var polling: Task<Void, Never>?
    private var opening: Task<Void, Never>?
    private var lastPlacement: CGRect?
    private var overview: CGRect = .zero
    private var isComputerUse = false

    static func shouldRecreatePanel(currentComputerUse: Bool, requestedComputerUse: Bool) -> Bool {
        requestedComputerUse || currentComputerUse != requestedComputerUse
    }

    static func hasMacCapture(_ surfaces: [AppSurface]) -> Bool {
        surfaces.contains { $0.kind == "mac" }
    }

    func show(store: WorkbenchStore, introduction: Bool = false, computerUse: Bool = false) {
        if panel != nil && Self.shouldRecreatePanel(currentComputerUse: isComputerUse, requestedComputerUse: computerUse) {
            panel?.close()
        }
        if let panel {
            panel.makeKeyAndOrderFront(nil)
            updatePolling()
            return
        }
        isComputerUse = computerUse
        let network: Bool
        if #available(macOS 15, *) { network = true } else { network = false }
        let rows: [MacPermission] = computerUse ? [.screen, .accessibility] : MacPermission.available(
            localEngine: store.isLocalSession || store.activeProfile == ProfileStore.disconnectedLocalProfile(),
            macCapture: Self.hasMacCapture(store.canvasAppSections.map(\.surface)),
            localNetwork: network
        )
        let guide = PermissionGuide(probes: .live(store: store), bundle: Bundle.main.bundleURL, permissions: rows, computerUse: computerUse)
        let rect = CGRect(x: 0, y: 0, width: 520, height: 144 + 64 * rows.count)
        let panel = NSPanel(contentRect: rect, styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        self.panel = panel
        self.guide = guide
        panel.delegate = self
        panel.isReleasedWhenClosed = false
        panel.minSize = NSSize(width: 272, height: 220)
        panel.title = "Manage permissions"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        let view = PermissionPanelRootView(
            store: store,
            guide: guide,
            introduction: introduction,
            grant: { [weak self] permission in self?.grant(permission, guide: guide) },
            back: { [weak self] in self?.back(guide: guide) },
            close: { [weak panel] in panel?.close() }
        )
        let hosting = NSHostingView(rootView: view)
        hosting.sizingOptions = []
        panel.contentView = hosting
        if let main = NSApp.mainWindow {
            let center = main.frame
            let origin = NSPoint(x: center.midX - panel.frame.width / 2, y: center.midY - panel.frame.height / 2)
            panel.setFrame(panel.constrainFrameRect(CGRect(origin: origin, size: panel.frame.size), to: main.screen), display: false)
        } else {
            panel.center()
        }
        panel.makeKeyAndOrderFront(nil)
        updatePolling()
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        updatePolling()
    }

    private func updatePolling() {
        guard let guide, let panel, panel.isVisible, panel.occlusionState.contains(.visible) else {
            polling?.cancel()
            polling = nil
            return
        }
        guard polling == nil else { return }
        polling = Task { [weak self] in
            while !Task.isCancelled {
                await guide.check()
                if !Task.isCancelled, guide.selected != nil { self?.dock(guide: guide) }
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    private func grant(_ permission: MacPermission, guide: PermissionGuide) {
        guard let panel else { return }
        if guide.selected == nil { overview = panel.frame }
        opening?.cancel()
        panel.level = .floating
        lastPlacement = nil
        opening = Task { [weak self] in
            await guide.grant(permission)
            guard !Task.isCancelled else { return }
            self?.dock(guide: guide)
        }
    }

    private func dock(guide: PermissionGuide) {
        guard let panel, guide.selected != nil else { return }
        let anchor = PermissionPlacement.settingsFrame() ?? NSApp.mainWindow?.frame ?? overview
        let screen = NSScreen.screens.max { a, b in
            let left = a.frame.intersection(anchor)
            let right = b.frame.intersection(anchor)
            return left.width * left.height < right.width * right.height
        }
        guard let screen else { return }
        let frame = PermissionPlacement.beside(anchor, in: screen.visibleFrame, preferredHeight: guide.panelHeight)
        guard frame != lastPlacement else { return }
        lastPlacement = frame
        panel.setFrame(frame, display: true)
    }

    private func back(guide: PermissionGuide) {
        opening?.cancel()
        guide.back()
        panel?.level = .normal
        panel?.setFrame(overview, display: true)
    }

    func windowWillClose(_ notification: Notification) {
        opening?.cancel()
        polling?.cancel()
        opening = nil
        polling = nil
        panel = nil
        guide = nil
        lastPlacement = nil
        isComputerUse = false
    }
}

private struct PermissionPanelRootView: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let store: WorkbenchStore
    let guide: PermissionGuide
    let introduction: Bool
    let grant: (MacPermission) -> Void
    let back: () -> Void
    let close: () -> Void

    var body: some View {
        let appearance = WorkspaceThemeEngine.shared.appearance.value
        PermissionGuideView(
            guide: guide,
            introduction: introduction,
            grant: grant,
            back: back,
            close: close
        )
        .preferredColorScheme(WorkspaceThemeEngine.shared.preferredColorScheme)
        .environment(\.toolrollInterface, appearance.style(reduced: reduceTransparency))
        .tint(appearance.palette.accent(appearance.accentChoice))
        .workspaceTheme()
        .onChange(of: store.accountMark) { close() }
    }
}
