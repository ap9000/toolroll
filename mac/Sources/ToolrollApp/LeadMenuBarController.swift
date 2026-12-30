import AppKit
import Carbon.HIToolbox
import Observation
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

private final class LeadMenuBarPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private let leadMenuBarHotKeySignature: OSType = 0x54524D42 // "TRMB"
private let leadMenuBarHotKeyId: UInt32 = 2

private func leadMenuBarHotKeyHandler(
    _ nextHandler: EventHandlerCallRef?,
    _ event: EventRef?,
    _ userData: UnsafeMutableRawPointer?
) -> OSStatus {
    var hotKeyID = EventHotKeyID()
    let status = GetEventParameter(
        event,
        EventParamName(kEventParamDirectObject),
        EventParamType(typeEventHotKeyID),
        nil,
        MemoryLayout<EventHotKeyID>.size,
        nil,
        &hotKeyID
    )
    guard status == noErr,
          hotKeyID.signature == leadMenuBarHotKeySignature,
          hotKeyID.id == leadMenuBarHotKeyId
    else {
        return OSStatus(eventNotHandledErr)
    }
    Task { @MainActor in
        LeadMenuBarController.shared.toggle()
    }
    return noErr
}

@MainActor
@Observable
public final class LeadMenuBarController {
    public static let shared = LeadMenuBarController()

    public private(set) var settings: LeadMenuBarSettings
    public private(set) var isVisible: Bool = false
    public private(set) var registrationError: String? = nil
    public private(set) var openSessionId: UUID = UUID()
    public var isExpanded: Bool = false
    public var showingNeeds: Bool = false
    public var isPresentingModalPicker: Bool = false

    private weak var store: WorkbenchStore?
    private var statusItem: NSStatusItem?
    private var panel: LeadMenuBarPanel?
    private var currentPanelHeight: CGFloat = 210
    private var hotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?
    private var previousFrontApp: NSRunningApplication?
    private var pendingRestoreApp: NSRunningApplication?
    private var localKeyMonitor: Any?
    private var globalClickMonitor: Any?
    private var visibilityGeneration: UInt64 = 0
    private var observersInstalled: Bool = false
    private var isTrackingStatus: Bool = false
    private var buttonTarget: StatusButtonTarget?

    private init() {
        settings = LeadMenuBarSettingsStore.load()
    }

    public func bind(store: WorkbenchStore) {
        self.store = store
        installStatusItemIfNeeded()
        installSystemObserversIfNeeded()
        applyRegistration()
        startTrackingStatusIfNeeded()
        updateStatusButtonAppearance()
    }

    public func teardown() {
        hide(restoreFocus: false)
        visibilityGeneration &+= 1
        pendingRestoreApp = nil
        panel?.alphaValue = 0
        panel?.orderOut(nil)
        unregisterHotKey()
        if let handler = eventHandlerRef {
            RemoveEventHandler(handler)
            eventHandlerRef = nil
        }
        if let item = statusItem {
            NSStatusBar.system.removeStatusItem(item)
            statusItem = nil
        }
        isTrackingStatus = false
    }

    public func setEnabled(_ enabled: Bool) {
        var next = settings
        next.enabled = enabled
        _ = apply(settings: next)
    }

    @discardableResult
    public func updateShortcut(_ shortcut: CardOverlayShortcut) -> String? {
        if let err = shortcut.validate() {
            registrationError = err.message
            return err.message
        }
        var next = settings
        next.shortcut = shortcut
        next.enabled = true
        return apply(settings: next)
    }

    @discardableResult
    public func resetShortcutToDefault() -> String? {
        updateShortcut(LeadMenuBarSettings.defaultShortcut)
    }

    public func dismissShortcutTip() {
        guard !settings.shortcutTipDismissed else { return }
        var next = settings
        next.shortcutTipDismissed = true
        settings = next
        LeadMenuBarSettingsStore.save(next)
    }

    @discardableResult
    private func apply(settings next: LeadMenuBarSettings) -> String? {
        let previous = settings
        unregisterHotKey()
        if next.enabled {
            if let error = registerHotKey(next.shortcut) {
                registrationError = error
                if previous.enabled {
                    _ = registerHotKey(previous.shortcut)
                }
                return error
            }
        }
        registrationError = nil
        settings = next
        LeadMenuBarSettingsStore.save(next)
        return nil
    }

    private func applyRegistration() {
        unregisterHotKey()
        guard settings.enabled else {
            registrationError = nil
            return
        }
        registrationError = registerHotKey(settings.shortcut)
    }

    private func installHotKeyHandlerIfNeeded() -> Bool {
        if eventHandlerRef != nil { return true }
        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        var handler: EventHandlerRef?
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            leadMenuBarHotKeyHandler,
            1,
            &eventType,
            nil,
            &handler
        )
        if status == noErr {
            eventHandlerRef = handler
            return true
        }
        return false
    }

    private func registerHotKey(_ shortcut: CardOverlayShortcut) -> String? {
        guard installHotKeyHandlerIfNeeded() else {
            return "macOS could not install the Lead menu bar hotkey handler."
        }
        let id = EventHotKeyID(signature: leadMenuBarHotKeySignature, id: leadMenuBarHotKeyId)
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(
            shortcut.keyCode,
            shortcut.carbonModifiers,
            id,
            GetApplicationEventTarget(),
            0,
            &ref
        )
        if status != noErr || ref == nil {
            return "macOS refused \(shortcut.displayLabel). Pick another shortcut."
        }
        hotKeyRef = ref
        return nil
    }

    private func unregisterHotKey() {
        if let ref = hotKeyRef {
            UnregisterEventHotKey(ref)
            hotKeyRef = nil
        }
    }

    public func toggle() {
        if isVisible {
            hide(restoreFocus: true)
        } else {
            show()
        }
    }

    public func show() {
        guard let store else { return }
        if isVisible {
            positionPanel(animated: false)
            panel?.makeKeyAndOrderFront(nil)
            updateStatusButtonAppearance()
            return
        }

        let front = NSWorkspace.shared.frontmostApplication
        if front?.bundleIdentifier != Bundle.main.bundleIdentifier {
            previousFrontApp = front
        } else {
            previousFrontApp = pendingRestoreApp
        }

        openSessionId = UUID()
        showingNeeds = false

        let targetPanel = ensurePanel(store: store)
        visibilityGeneration &+= 1
        pendingRestoreApp = nil
        isVisible = true
        installDismissMonitors()
        updateStatusButtonAppearance()

        let finalFrame = computedPanelFrame(height: currentPanelHeight)
        syncPanelAppearance(targetPanel)
        targetPanel.ignoresMouseEvents = false

        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            || WorkspaceThemeEngine.shared.config.reducedMotion

        if reduceMotion {
            targetPanel.setFrame(finalFrame, display: true)
            targetPanel.alphaValue = 1
            targetPanel.makeKeyAndOrderFront(nil)
        } else {
            var startFrame = finalFrame
            startFrame.origin.y += 10
            targetPanel.setFrame(startFrame, display: true)
            targetPanel.alphaValue = 0
            targetPanel.makeKeyAndOrderFront(nil)
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.22
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                targetPanel.animator().setFrame(finalFrame, display: true)
                targetPanel.animator().alphaValue = 1
            }
        }

        Task { await store.refreshAll() }
    }

    public func hide(restoreFocus: Bool) {
        guard isVisible else { return }
        if VoiceDictationController.shared.isListening {
            VoiceDictationController.shared.stopListening()
        }
        isVisible = false
        visibilityGeneration &+= 1
        let hideGeneration = visibilityGeneration
        removeDismissMonitors()
        updateStatusButtonAppearance()
        panel?.ignoresMouseEvents = true
        pendingRestoreApp = restoreFocus ? previousFrontApp : nil
        previousFrontApp = nil

        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            || WorkspaceThemeEngine.shared.config.reducedMotion

        guard let panel, !reduceMotion else {
            panel?.alphaValue = 0
            finishHide(generation: hideGeneration)
            return
        }
        var endFrame = panel.frame
        endFrame.origin.y += 8
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.16
            ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0.0, 1.0, 1.0)
            panel.animator().setFrame(endFrame, display: true)
            panel.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            Task { @MainActor in
                self?.finishHide(generation: hideGeneration)
            }
        })
    }

    private func finishHide(generation: UInt64) {
        guard visibilityGeneration == generation else { return }
        panel?.orderOut(nil)
        let targetApp = pendingRestoreApp
        pendingRestoreApp = nil
        if let targetApp, !targetApp.isTerminated, NSApp.isActive {
            targetApp.activate(options: [])
        }
    }

    public func updatePanelHeight(_ measuredHeight: CGFloat) {
        let clamped = min(max(measuredHeight.rounded(), LeadMenuBarLayout.minCompactHeight), LeadMenuBarLayout.maxExpandedHeight)
        guard abs(clamped - currentPanelHeight) >= 1 else { return }
        currentPanelHeight = clamped
        guard isVisible else { return }
        positionPanel(animated: true)
    }

    public func openMainWindow(showingLead: Bool = false, selectingTaskId taskId: String? = nil) {
        hide(restoreFocus: false)
        ToolrollWindowCoordinator.shared.showMainWindow()
        guard let store else { return }
        if let taskId {
            Task { await store.selectTask(taskId) }
        } else if showingLead {
            store.openLeadCanvas()
        }
    }

    public func openKeyboardSettings() {
        hide(restoreFocus: false)
        ToolrollWindowCoordinator.shared.showMainWindow()
        store?.showSettings(.keyboard)
    }

    private func ensurePanel(store: WorkbenchStore) -> LeadMenuBarPanel {
        if let existing = panel {
            return existing
        }
        let created = LeadMenuBarPanel(
            contentRect: NSRect(x: 0, y: 0, width: LeadMenuBarLayout.panelWidth, height: currentPanelHeight),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        created.isOpaque = false
        created.backgroundColor = .clear
        created.hasShadow = false
        created.level = .statusBar
        created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .transient]
        created.hidesOnDeactivate = false
        created.isMovableByWindowBackground = false
        created.animationBehavior = .none

        let root = LeadMenuBarRootView(store: store, controller: self)
        let hosting = NSHostingView(rootView: root)
        hosting.wantsLayer = true
        hosting.layer?.backgroundColor = NSColor.clear.cgColor
        created.contentView = hosting
        syncPanelAppearance(created)
        panel = created
        return created
    }

    private func syncPanelAppearance(_ target: NSPanel) {
        switch WorkspaceThemeEngine.shared.preferredColorScheme {
        case .dark:
            target.appearance = NSAppearance(named: .darkAqua)
        case .light:
            target.appearance = NSAppearance(named: .aqua)
        case nil:
            target.appearance = nil
        @unknown default:
            target.appearance = nil
        }
    }

    private func statusButtonScreenRect() -> CGRect? {
        guard let button = statusItem?.button, let window = button.window else { return nil }
        let frameInWindow = button.convert(button.bounds, to: nil)
        return window.convertToScreen(frameInWindow)
    }

    private func computedPanelFrame(height: CGFloat) -> CGRect {
        let anchor = statusButtonScreenRect()
        let screen: NSScreen
        if let anchor, let matching = NSScreen.screens.first(where: { $0.frame.contains(CGPoint(x: anchor.midX, y: anchor.midY)) }) {
            screen = matching
        } else {
            let mouse = NSEvent.mouseLocation
            screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) })
                ?? NSScreen.main
                ?? NSScreen.screens.first!
        }
        return LeadMenuBarLayout.anchoredFrame(
            panelSize: CGSize(width: LeadMenuBarLayout.panelWidth, height: height),
            anchorRect: anchor,
            visibleFrame: screen.visibleFrame
        )
    }

    private func positionPanel(animated: Bool) {
        guard let panel else { return }
        let target = computedPanelFrame(height: currentPanelHeight)
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            || WorkspaceThemeEngine.shared.config.reducedMotion
        if animated && !reduceMotion {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.26
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                panel.animator().setFrame(target, display: true)
            }
        } else {
            panel.setFrame(target, display: true)
        }
    }

    private func installStatusItemIfNeeded() {
        guard statusItem == nil else { return }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let target = StatusButtonTarget(
            onLeftClick: { [weak self] in self?.toggle() },
            onRightClick: { [weak self] in self?.showContextMenu() }
        )
        buttonTarget = target
        if let button = item.button {
            button.target = target
            button.action = #selector(StatusButtonTarget.handleClick(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
            button.imagePosition = .imageLeading
            button.toolTip = "Toolroll Lead (\(settings.shortcut.displayLabel))"
        }
        statusItem = item
    }

    private func startTrackingStatusIfNeeded() {
        guard !isTrackingStatus else { return }
        isTrackingStatus = true
        observeStatusChanges()
    }

    private func observeStatusChanges() {
        guard isTrackingStatus, let store else { return }
        withObservationTracking {
            _ = store.needsCount
            _ = store.leadIsWorking
            _ = store.leadChat.leadName
            _ = self.isVisible
            _ = self.settings.shortcut
            _ = WorkspaceThemeEngine.shared.preferredColorScheme
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.isTrackingStatus else { return }
                if let panel = self.panel {
                    self.syncPanelAppearance(panel)
                }
                self.updateStatusButtonAppearance()
                self.observeStatusChanges()
            }
        }
    }

    private func updateStatusButtonAppearance() {
        guard let button = statusItem?.button else { return }
        let leadName = store?.leadChat.leadName ?? "Lead"
        button.toolTip = "\(leadName) (\(settings.shortcut.displayLabel))"

        if isVisible {
            let config = NSImage.SymbolConfiguration(pointSize: 12.5, weight: .semibold)
            let chevron = NSImage(systemSymbolName: "chevron.up", accessibilityDescription: "Hide \(leadName)")?
                .withSymbolConfiguration(config)
            chevron?.isTemplate = true
            button.image = chevron
            button.title = ""
            button.imagePosition = .imageOnly
            button.highlight(true)
            return
        }

        button.highlight(false)
        let needs = store?.needsCount ?? 0
        let working = store?.leadIsWorking ?? false
        button.image = LeadMenuBarIconRenderer.statusImage(working: working, needsAttention: needs > 0)
        if needs > 0 {
            button.title = " \(needs)"
            button.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .bold)
            button.imagePosition = .imageLeading
        } else {
            button.title = ""
            button.imagePosition = .imageOnly
        }
    }

    private func showContextMenu() {
        guard let statusItem, let store else { return }
        let menu = NSMenu()

        let leadTitle = "Show \(store.leadChat.leadName) (\(settings.shortcut.displayLabel))"
        let toggleItem = NSMenuItem(title: isVisible ? "Hide \(store.leadChat.leadName)" : leadTitle, action: #selector(StatusButtonTarget.toggleLead), keyEquivalent: "")
        toggleItem.target = buttonTarget
        menu.addItem(toggleItem)

        let openItem = NSMenuItem(title: "Open Toolroll", action: #selector(StatusButtonTarget.openMain), keyEquivalent: "")
        openItem.target = buttonTarget
        menu.addItem(openItem)

        let overlayItem = NSMenuItem(
            title: "Toggle Floating Overlay (\(CardOverlayController.shared.settings.shortcut.displayLabel))",
            action: #selector(StatusButtonTarget.toggleOverlay),
            keyEquivalent: ""
        )
        overlayItem.target = buttonTarget
        menu.addItem(overlayItem)

        let refreshItem = NSMenuItem(title: "Refresh", action: #selector(StatusButtonTarget.refresh), keyEquivalent: "")
        refreshItem.target = buttonTarget
        menu.addItem(refreshItem)

        if AutoUpdater.shared.hasUpdate || AutoUpdater.shared.newerService != nil {
            menu.addItem(.separator())
            let updateItem = NSMenuItem(title: AutoUpdater.shared.menuTitle, action: #selector(StatusButtonTarget.checkUpdates), keyEquivalent: "")
            updateItem.target = buttonTarget
            menu.addItem(updateItem)
        }

        menu.addItem(.separator())

        let settingsItem = NSMenuItem(title: "Settings…", action: #selector(StatusButtonTarget.openSettings), keyEquivalent: "")
        settingsItem.target = buttonTarget
        menu.addItem(settingsItem)

        let quitItem = NSMenuItem(title: "Quit Toolroll", action: #selector(StatusButtonTarget.quitApp), keyEquivalent: "q")
        quitItem.target = buttonTarget
        menu.addItem(quitItem)

        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }

    private func installDismissMonitors() {
        removeDismissMonitors()

        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            nonisolated(unsafe) let pressed = event
            let handled = MainActor.assumeIsolated { () -> Bool in
                guard let self, self.isVisible, pressed.window === self.panel else { return false }
                if pressed.keyCode == 53 { // Escape
                    if VoiceDictationController.shared.isListening {
                        VoiceDictationController.shared.stopListening()
                    } else {
                        self.hide(restoreFocus: true)
                    }
                    return true
                }
                return false
            }
            return handled ? nil : event
        }

        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isVisible, !self.isPresentingModalPicker else { return }
                let mouse = NSEvent.mouseLocation
                if let frame = self.panel?.frame, frame.contains(mouse) {
                    return
                }
                if let buttonFrame = self.statusButtonScreenRect(), buttonFrame.contains(mouse) {
                    return
                }
                self.hide(restoreFocus: false)
            }
        }
    }

    private func removeDismissMonitors() {
        if let localKeyMonitor {
            NSEvent.removeMonitor(localKeyMonitor)
            self.localKeyMonitor = nil
        }
        if let globalClickMonitor {
            NSEvent.removeMonitor(globalClickMonitor)
            self.globalClickMonitor = nil
        }
    }

    private func installSystemObserversIfNeeded() {
        guard !observersInstalled else { return }
        observersInstalled = true

        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isVisible else { return }
                self.positionPanel(animated: false)
            }
        }

        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.activeSpaceDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isVisible else { return }
                self.hide(restoreFocus: false)
            }
        }
    }

    fileprivate func handleRefreshFromMenu() {
        guard let store else { return }
        Task { await store.refreshAll() }
    }

    fileprivate func handleUpdatesFromMenu() {
        hide(restoreFocus: false)
        ToolrollWindowCoordinator.shared.showMainWindow()
        store?.showSettings(.about)
        AutoUpdater.shared.check()
    }
}

@MainActor
private final class StatusButtonTarget: NSObject {
    let onLeftClick: () -> Void
    let onRightClick: () -> Void

    init(onLeftClick: @escaping () -> Void, onRightClick: @escaping () -> Void) {
        self.onLeftClick = onLeftClick
        self.onRightClick = onRightClick
    }

    @objc func handleClick(_ sender: NSStatusBarButton) {
        if let event = NSApp.currentEvent, event.type == .rightMouseUp || event.modifierFlags.contains(.control) {
            onRightClick()
        } else {
            onLeftClick()
        }
    }

    @objc func toggleLead() { LeadMenuBarController.shared.toggle() }
    @objc func openMain() { LeadMenuBarController.shared.openMainWindow() }
    @objc func toggleOverlay() {
        LeadMenuBarController.shared.hide(restoreFocus: false)
        CardOverlayController.shared.toggle()
    }
    @objc func refresh() { LeadMenuBarController.shared.handleRefreshFromMenu() }
    @objc func checkUpdates() { LeadMenuBarController.shared.handleUpdatesFromMenu() }
    @objc func openSettings() { LeadMenuBarController.shared.openKeyboardSettings() }
    @objc func quitApp() { NSApp.terminate(nil) }
}

private enum LeadMenuBarIconRenderer {
    /// Renders a crisp 18x18 template icon for the macOS menu bar:
    /// a friendly tactile Lead dot with expressive eyes, or an active orbital ring when working.
    static func statusImage(working: Bool, needsAttention: Bool) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { rect in
            NSColor.labelColor.setStroke()
            NSColor.labelColor.setFill()

            let bodyRect = NSRect(x: 2.2, y: 2.2, width: 13.6, height: 13.6)
            let bodyPath = NSBezierPath(ovalIn: bodyRect)
            bodyPath.lineWidth = 1.5
            bodyPath.stroke()

            if working {
                // Active orbital dots inside the circle
                for dx in [-3.4, 0.0, 3.4] {
                    let dot = NSBezierPath(ovalIn: NSRect(x: 9 + dx - 1.15, y: 9 - 1.15, width: 2.3, height: 2.3))
                    dot.fill()
                }
            } else if needsAttention {
                // Alert dot + expressive eyes
                let leftEye = NSBezierPath(ovalIn: NSRect(x: 5.8, y: 8.8, width: 2.1, height: 2.6))
                let rightEye = NSBezierPath(ovalIn: NSRect(x: 10.1, y: 8.8, width: 2.1, height: 2.6))
                leftEye.fill()
                rightEye.fill()

                let badge = NSBezierPath(ovalIn: NSRect(x: 13.2, y: 12.8, width: 3.6, height: 3.6))
                badge.fill()
            } else {
                // Calm happy eyes (inspired by Dots' friendly companion face)
                let leftArc = NSBezierPath()
                leftArc.appendArc(withCenter: NSPoint(x: 6.7, y: 8.6), radius: 1.45, startAngle: 20, endAngle: 160, clockwise: false)
                leftArc.lineWidth = 1.45
                leftArc.lineCapStyle = .round
                leftArc.stroke()

                let rightArc = NSBezierPath()
                rightArc.appendArc(withCenter: NSPoint(x: 11.3, y: 8.6), radius: 1.45, startAngle: 20, endAngle: 160, clockwise: false)
                rightArc.lineWidth = 1.45
                rightArc.lineCapStyle = .round
                rightArc.stroke()
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}
