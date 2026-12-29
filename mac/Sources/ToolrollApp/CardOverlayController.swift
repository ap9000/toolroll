import AppKit
import Carbon.HIToolbox
import Observation
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

private final class CardOverlayPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private let cardOverlayHotKeySignature: OSType = 0x54524F56
private let cardOverlayHotKeyId: UInt32 = 1

private func cardOverlayHotKeyHandler(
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
          hotKeyID.signature == cardOverlayHotKeySignature,
          hotKeyID.id == cardOverlayHotKeyId
    else {
        return OSStatus(eventNotHandledErr)
    }
    Task { @MainActor in
        CardOverlayController.shared.toggle()
    }
    return noErr
}

@MainActor
@Observable
public final class CardOverlayController {
    public static let shared = CardOverlayController()

    public private(set) var settings: CardOverlaySettings
    public private(set) var isVisible: Bool = false
    public private(set) var registrationError: String? = nil
    public private(set) var openSessionId: UUID = UUID()
    public var currentItemId: String? = nil
    public var onCycleCard: ((Int) -> Void)? = nil
    public var onDeferCard: (() -> Void)? = nil

    private weak var store: WorkbenchStore?
    private var panel: CardOverlayPanel?
    private var hotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?
    private var previousFrontApp: NSRunningApplication?
    private var localKeyMonitor: Any?
    private var globalClickMonitor: Any?
    private var observersInstalled: Bool = false
    private var visibilityGeneration: UInt64 = 0
    private var pendingRestoreApp: NSRunningApplication?

    private init() {
        settings = CardOverlaySettingsStore.load()
    }

    public func bind(store: WorkbenchStore) {
        self.store = store
        installSystemObserversIfNeeded()
        applyRegistration()
    }

    public func setEnabled(_ enabled: Bool) {
        var next = settings
        next.enabled = enabled
        apply(settings: next)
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
        updateShortcut(.defaultShortcut)
    }

    @discardableResult
    private func apply(settings next: CardOverlaySettings) -> String? {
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
        CardOverlaySettingsStore.save(next)
        if !next.enabled && isVisible {
            hide(restoreFocus: true)
        }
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
            cardOverlayHotKeyHandler,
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
            return "macOS could not install the overlay hotkey handler."
        }
        let id = EventHotKeyID(signature: cardOverlayHotKeySignature, id: cardOverlayHotKeyId)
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
            positionPanelOnPointerScreen()
            panel?.makeKeyAndOrderFront(nil)
            return
        }

        let front = NSWorkspace.shared.frontmostApplication
        if front?.bundleIdentifier != Bundle.main.bundleIdentifier {
            previousFrontApp = front
        } else {
            previousFrontApp = pendingRestoreApp
        }

        openSessionId = UUID()
        currentItemId = nil

        let targetPanel = ensurePanel(store: store)
        positionPanelOnPointerScreen()
        visibilityGeneration &+= 1
        pendingRestoreApp = nil
        isVisible = true
        installDismissMonitors()
        targetPanel.ignoresMouseEvents = false
        targetPanel.alphaValue = 1
        targetPanel.makeKeyAndOrderFront(nil)
        Task { await store.refreshAll() }
    }

    public func hide(restoreFocus: Bool) {
        guard isVisible else { return }
        isVisible = false
        visibilityGeneration &+= 1
        let hideGeneration = visibilityGeneration
        removeDismissMonitors()
        panel?.ignoresMouseEvents = true
        pendingRestoreApp = restoreFocus ? previousFrontApp : nil
        previousFrontApp = nil
        guard let panel, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              !WorkspaceThemeEngine.shared.config.reducedMotion else {
            panel?.alphaValue = 0
            finishHide(generation: hideGeneration)
            return
        }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = DesignTokens.motionFast
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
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

    public func openMainWindow(selectingTaskId taskId: String? = nil) {
        hide(restoreFocus: false)
        ToolrollWindowCoordinator.shared.showMainWindow()
        if let taskId, let store {
            Task { await store.selectTask(taskId) }
        }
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
    }

    private func ensurePanel(store: WorkbenchStore) -> CardOverlayPanel {
        if let existing = panel {
            return existing
        }
        let created = CardOverlayPanel(
            contentRect: NSRect(x: 0, y: 0, width: 500, height: 640),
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

        let root = CardOverlayRootView(store: store, controller: self)
        let hosting = NSHostingView(rootView: root)
        hosting.wantsLayer = true
        hosting.layer?.backgroundColor = NSColor.clear.cgColor
        created.contentView = hosting
        panel = created
        return created
    }

    private func positionPanelOnPointerScreen() {
        guard let panel else { return }
        let pointer = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { NSMouseInRect(pointer, $0.frame, false) })
            ?? NSScreen.main
            ?? NSScreen.screens.first
        guard let visible = screen?.visibleFrame else { return }
        let rect = CardOverlayGeometry.panelFrame(
            visibleFrame: CardOverlayRect(
                x: visible.origin.x,
                y: visible.origin.y,
                width: visible.size.width,
                height: visible.size.height
            )
        )
        panel.setFrame(
            NSRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height),
            display: true
        )
    }

    private func installDismissMonitors() {
        removeDismissMonitors()
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.isVisible, event.window === self.panel else { return event }
            let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if event.keyCode == 53 {
                self.hide(restoreFocus: true)
                return nil
            }
            if mods == [.command] && (event.keyCode == 13 || event.keyCode == 12) {
                self.hide(restoreFocus: true)
                return nil
            }
            if mods == [.command] && event.keyCode == 33 {
                self.onCycleCard?(-1)
                return nil
            }
            if mods == [.command] && event.keyCode == 30 {
                self.onCycleCard?(1)
                return nil
            }
            if mods == [.command] && event.keyCode == 37 {
                self.onDeferCard?()
                return nil
            }
            let editingText = self.panel?.firstResponder is NSTextView
            if !editingText && mods.isEmpty {
                if event.keyCode == 123 {
                    self.onCycleCard?(-1)
                    return nil
                }
                if event.keyCode == 124 {
                    self.onCycleCard?(1)
                    return nil
                }
            }
            return event
        }
        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isVisible, let panel = self.panel else { return }
                let point = NSEvent.mouseLocation
                if !panel.frame.contains(point) {
                    self.hide(restoreFocus: false)
                }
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
        let wsCenter = NSWorkspace.shared.notificationCenter
        wsCenter.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.hide(restoreFocus: false) }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.hide(restoreFocus: false) }
        }
        DistributedNotificationCenter.default().addObserver(
            forName: NSNotification.Name("com.apple.screenIsLocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.hide(restoreFocus: false) }
        }
    }
}

private struct CardOverlayRootView: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let store: WorkbenchStore
    let controller: CardOverlayController

    var body: some View {
        let appearance = WorkspaceThemeEngine.shared.appearance.value
        CardOverlayView(store: store, controller: controller)
            .disabled(!controller.isVisible)
            .preferredColorScheme(WorkspaceThemeEngine.shared.preferredColorScheme)
            .environment(\.toolrollInterface, appearance.style(reduced: reduceTransparency))
            .tint(appearance.palette.accent(appearance.accentChoice))
            .workspaceTheme()
    }
}
