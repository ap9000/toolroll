import AppKit
import Carbon.HIToolbox
import Observation
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

@MainActor @Observable
final class LeadMenuBarTranscript {
    let memory = LeadThreadMemory()
    private(set) var messages: [LeadMessage] = []
    private(set) var newestTasks: Set<Int> = []
    @ObservationIgnored private(set) var scans = 0
    @ObservationIgnored private var liveJoined: Set<Int> = []
    @ObservationIgnored private var cardMessages: [LeadMessage] = []

    init() {
        memory.onVisibilityChange = { [weak self] in self?.updateTasks() }
    }

    func updateLive(_ turn: LiveLeadTurn?, messages: [LeadMessage]) {
        let joined = LeadTranscriptLayout.joinedMessageIDs(messages: [], live: turn)
        guard joined != liveJoined else { return }
        liveJoined = joined
        update(messages)
    }

    func update(_ history: [LeadMessage]) {
        scans += 1
        let joined = LeadTranscriptLayout.joinedMessageIDs(messages: history).union(liveJoined)
        let visible = history.filter { !$0.isOperator || !joined.contains($0.id) }
        messages = Array(visible.suffix(24))
        cardMessages = visible.filter { !$0.cards.isEmpty }
        updateTasks()
    }

    private func updateTasks() {
        newestTasks = memory.newestTasks(cardMessages)
    }
}

private final class LeadMenuBarPanel: NSPanel {
    override var canBecomeKey: Bool { !ignoresMouseEvents }
    override var canBecomeMain: Bool { false }
}

private var leadMenuBarHotKey: EventHotKeyID { EventHotKeyID(signature: 0x54524D42, id: 2) }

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
          hotKeyID.signature == leadMenuBarHotKey.signature,
          hotKeyID.id == leadMenuBarHotKey.id
    else {
        return OSStatus(eventNotHandledErr)
    }
    Task { @MainActor in
        LeadMenuBarController.shared.hotKeyPressed()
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
    private var compactPanelHeight: CGFloat = 210
    private var drawerExpanded: Bool = false
    private(set) var expandedHeight: CGFloat = 488
    private var hotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?
    private var previousFrontApp: NSRunningApplication?
    private var pendingRestoreApp: NSRunningApplication?
    private var localKeyMonitor: Any?
    private let paste = ComposerPasteMonitorBox()
    var composerFocused = false
    private var globalClickMonitor: Any?
    private var visibilityGeneration: UInt64 = 0
    private var screenObserver: NSObjectProtocol?
    private var spaceObserver: NSObjectProtocol?
    private var isTrackingStatus: Bool = false
    private var buttonTarget: StatusButtonTarget?

    let voice: VoiceDictationController
    let offscreen: Bool
    private let testScreen: CGRect?
    private let openWindow: () -> Void
    private(set) var usesLiveServices = false
    var content: NSView? { panel?.contentView }
    var dictating: Bool { voice.ownsStart(openSessionId) && voice.isListening }

    init(offscreen testVoice: VoiceDictationController? = nil, screen: CGRect? = nil, openWindow: (() -> Void)? = nil) {
        voice = testVoice ?? .shared
        offscreen = testVoice != nil
        testScreen = screen
        self.openWindow = openWindow ?? {
            if testVoice == nil { ToolrollWindowCoordinator.shared.showMainWindow() }
        }
        settings = .default
    }

    public func bind(store: WorkbenchStore) {
        guard self.store == nil else { return }
        self.store = store
        usesLiveServices = !offscreen && !store.activeProfile.isDemo
        if usesLiveServices { settings = LeadMenuBarSettingsStore.load() }
        guard !offscreen else { return }
        installStatusItemIfNeeded()
        if usesLiveServices { applyRegistration() }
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
        panel?.contentView = nil
        panel = nil
        buttonTarget = nil
        store = nil
        usesLiveServices = false
        settings = .default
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
        if usesLiveServices { LeadMenuBarSettingsStore.save(next) }
    }

    @discardableResult
    private func apply(settings next: LeadMenuBarSettings) -> String? {
        let previous = settings
        unregisterHotKey()
        if usesLiveServices && next.enabled {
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
        if usesLiveServices { LeadMenuBarSettingsStore.save(next) }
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
        let id = leadMenuBarHotKey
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

    func statusClick() { toggle() }

    func hotKeyPressed() {
        guard settings.enabled else { return }
        toggle()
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
            if !offscreen { panel?.makeKeyAndOrderFront(nil) }
            updateStatusButtonAppearance()
            return
        }

        let front = offscreen ? nil : NSWorkspace.shared.frontmostApplication
        if !offscreen && front?.bundleIdentifier != Bundle.main.bundleIdentifier {
            previousFrontApp = front
        } else {
            previousFrontApp = pendingRestoreApp
        }

        openSessionId = UUID()
        voice.showPanel(openSessionId, text: Binding(get: { store.workDraftText }, set: { store.workDraftText = $0 }))
        if store.leadIsWorking { isExpanded = true }
        showingNeeds = false
        drawerExpanded = isExpanded && (!store.menuBarTranscript.messages.isEmpty || store.leadIsWorking)

        if offscreen { _ = NSApplication.shared }
        let targetPanel = ensurePanel(store: store)
        refreshExpandedHeight()
        currentPanelHeight = desiredPanelHeight()
        visibilityGeneration &+= 1
        pendingRestoreApp = nil
        isVisible = true
        if offscreen {
            targetPanel.level = .normal
            targetPanel.alphaValue = 0
            targetPanel.ignoresMouseEvents = true
            targetPanel.setFrame(computedPanelFrame(height: currentPanelHeight), display: false)
            targetPanel.orderBack(nil)
            return
        }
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
            startFrame.origin.y += LeadMenuBarLayout.topGap
            targetPanel.setFrame(startFrame, display: true)
            targetPanel.alphaValue = 0
            targetPanel.makeKeyAndOrderFront(nil)
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = DesignTokens.motionQuick
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                targetPanel.animator().setFrame(finalFrame, display: true)
                targetPanel.animator().alphaValue = 1
            }
        }

        refresh()
    }

    public func hide(restoreFocus: Bool) {
        guard isVisible else { return }
        voice.leave(openSessionId)
        composerFocused = false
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

        guard let panel, !offscreen, !reduceMotion else {
            panel?.alphaValue = 0
            finishHide(generation: hideGeneration)
            return
        }
        var endFrame = panel.frame
        endFrame.origin.y += 8
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = DesignTokens.motionFast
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
        compactPanelHeight = clamped
        guard !drawerExpanded else { return }
        applyPanelHeight(clamped, animated: true)
    }

    func setDrawerExpanded(_ expanded: Bool) {
        let changed = drawerExpanded != expanded
        drawerExpanded = expanded
        refreshExpandedHeight()
        applyPanelHeight(desiredPanelHeight(), animated: changed)
    }

    private func desiredPanelHeight() -> CGFloat {
        if drawerExpanded {
            return min(max((expandedHeight + 12).rounded(), LeadMenuBarLayout.minCompactHeight), LeadMenuBarLayout.maxExpandedHeight)
        }
        return min(max(compactPanelHeight.rounded(), LeadMenuBarLayout.minCompactHeight), LeadMenuBarLayout.maxExpandedHeight)
    }

    private func applyPanelHeight(_ targetHeight: CGFloat, animated: Bool) {
        guard abs(targetHeight - currentPanelHeight) >= 1 else { return }
        currentPanelHeight = targetHeight
        guard isVisible else { return }
        positionPanel(animated: animated)
    }

    public func openMainWindow(showingLead: Bool = false, selectingTaskId taskId: String? = nil) {
        hide(restoreFocus: false)
        openWindow()
        guard let store else { return }
        if let taskId {
            Task { [sender = store.sender] in
                guard store.still(sender) != nil else { return }
                await store.selectTask(taskId)
            }
        } else if showingLead {
            store.openLeadCanvas()
        }
    }

    public func openKeyboardSettings() {
        hide(restoreFocus: false)
        openWindow()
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
        hosting.sizingOptions = []
        hosting.autoresizingMask = [.width, .height]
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

    private func activeScreen() -> (visible: CGRect, anchor: CGRect?)? {
        if let testScreen { return (testScreen, nil) }
        let anchor = statusButtonScreenRect()
        let screens = NSScreen.screens
        let anchored = anchor.flatMap { rect in
            screens.first { $0.frame.contains(CGPoint(x: rect.midX, y: rect.midY)) }
        }
        let mouse = NSEvent.mouseLocation
        let pointer = screens.first { $0.frame.contains(mouse) }
        guard let screen = anchored ?? pointer ?? NSScreen.main ?? screens.first else { return nil }
        return (screen.visibleFrame, anchored == nil ? nil : anchor)
    }

    private func refreshExpandedHeight() {
        guard let visible = activeScreen()?.visible else { return }
        expandedHeight = min(488, max(0, visible.height - LeadMenuBarLayout.edgePadding * 2 - LeadMenuBarLayout.topGap - 12))
    }

    private func computedPanelFrame(height: CGFloat) -> CGRect {
        guard let target = activeScreen() else { return .zero }
        let visible = target.visible
        expandedHeight = min(488, max(0, visible.height - LeadMenuBarLayout.edgePadding * 2 - LeadMenuBarLayout.topGap - 12))
        return LeadMenuBarLayout.anchoredFrame(
            panelSize: CGSize(width: LeadMenuBarLayout.panelWidth, height: height),
            anchorRect: target.anchor,
            visibleFrame: visible
        )
    }

    private func positionPanel(animated: Bool) {
        guard let panel else { return }
        let target = computedPanelFrame(height: currentPanelHeight)
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            || WorkspaceThemeEngine.shared.config.reducedMotion
        if animated && !offscreen && !reduceMotion {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = DesignTokens.motionPage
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
            onLeftClick: { [weak self] in self?.statusClick() },
            onRightClick: { [weak self] in self?.showContextMenu() }
        )
        buttonTarget = target
        if let button = item.button {
            button.target = target
            button.action = #selector(StatusButtonTarget.handleClick(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
            button.imagePosition = .imageLeading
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
            _ = self.registrationError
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
        let shortcut = settings.enabled && registrationError == nil && usesLiveServices ? " (\(settings.shortcut.displayLabel))" : ""
        button.toolTip = leadName + shortcut
        let state = store?.leadIsWorking == true ? ", working" : ""
        let count = store?.needsCount ?? 0
        let needsLabel = count > 0 ? ", \(count) need you" : ""
        button.setAccessibilityLabel((isVisible ? "Hide " : "Show ") + leadName + state + needsLabel)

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
        let working = store?.leadIsWorking ?? false
        button.image = LeadMenuBarIconRenderer.statusImage(working: working, needsAttention: count > 0)
        if count > 0 {
            button.title = " \(count)"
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

        let leadTitle = "Show " + (statusItem.button?.toolTip ?? store.leadChat.leadName)
        let toggleItem = NSMenuItem(title: isVisible ? "Hide \(store.leadChat.leadName)" : leadTitle, action: #selector(StatusButtonTarget.toggleLead), keyEquivalent: "")
        toggleItem.target = buttonTarget
        menu.addItem(toggleItem)

        let openItem = NSMenuItem(title: "Open Toolroll", action: #selector(StatusButtonTarget.openMain), keyEquivalent: "")
        openItem.target = buttonTarget
        menu.addItem(openItem)

        if usesLiveServices && !store.activeProfile.isDemo {
            let overlayItem = NSMenuItem(
                title: "Toggle floating overlay (\(CardOverlayController.shared.settings.shortcut.displayLabel))",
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

    func handleKey(_ key: UInt16) -> Bool {
        guard isVisible, key == UInt16(kVK_Escape), !isPresentingModalPicker else { return false }
        if voice.ownsStart(openSessionId) {
            voice.stopListening()
        } else {
            hide(restoreFocus: true)
        }
        return true
    }

    func click(at point: CGPoint) {
        guard isVisible, !isPresentingModalPicker, panel?.frame.contains(point) != true,
              statusButtonScreenRect()?.contains(point) != true else { return }
        hide(restoreFocus: false)
    }

    private func installDismissMonitors() {
        removeDismissMonitors()
        installSystemObservers()
        paste.onAttachments = { [weak self] incoming in
            guard let self, self.isVisible, let store = self.store, !store.activeProfile.isDemo else { return }
            appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown]) { [weak self] event in
            nonisolated(unsafe) let pressed = event
            let handled = MainActor.assumeIsolated { () -> Bool in
                guard let self else { return false }
                if pressed.type != .keyDown {
                    if pressed.window !== self.panel { self.click(at: NSEvent.mouseLocation) }
                    return false
                }
                guard pressed.window === self.panel,
                      (self.panel?.firstResponder as? NSTextView)?.hasMarkedText() != true else { return false }
                self.paste.isActive = self.usesLiveServices && self.composerFocused && self.store?.activeProfile.isDemo == false
                return self.handleKey(pressed.keyCode) || self.paste.takes(pressed, from: .general)
            }
            return handled ? nil : event
        }
        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            MainActor.assumeIsolated { self?.click(at: NSEvent.mouseLocation) }
        }
    }

    private func removeDismissMonitors() {
        paste.isActive = false
        paste.onAttachments = nil
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
        if let spaceObserver { NSWorkspace.shared.notificationCenter.removeObserver(spaceObserver) }
        screenObserver = nil
        spaceObserver = nil
        if let localKeyMonitor {
            NSEvent.removeMonitor(localKeyMonitor)
            self.localKeyMonitor = nil
        }
        if let globalClickMonitor {
            NSEvent.removeMonitor(globalClickMonitor)
            self.globalClickMonitor = nil
        }
    }

    private func installSystemObservers() {
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.positionPanel(animated: false) }
        }
        spaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.hide(restoreFocus: false) }
        }
    }

    func refresh() {
        guard let store else { return }
        guard usesLiveServices, !store.activeProfile.isDemo else { return }
        Task { [weak self, sender = store.sender] in
            guard self?.store === store, !store.activeProfile.isDemo, store.still(sender) != nil else { return }
            await store.refreshAll()
        }
    }

    fileprivate func handleUpdatesFromMenu() {
        hide(restoreFocus: false)
        openWindow()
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
    @objc func refresh() { LeadMenuBarController.shared.refresh() }
    @objc func checkUpdates() { LeadMenuBarController.shared.handleUpdatesFromMenu() }
    @objc func openSettings() { LeadMenuBarController.shared.openKeyboardSettings() }
    @objc func quitApp() { NSApp.terminate(nil) }
}

private enum LeadMenuBarIconRenderer {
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
                for dx in [-3.4, 0.0, 3.4] {
                    let dot = NSBezierPath(ovalIn: NSRect(x: 9 + dx - 1.15, y: 9 - 1.15, width: 2.3, height: 2.3))
                    dot.fill()
                }
            } else if needsAttention {
                let leftEye = NSBezierPath(ovalIn: NSRect(x: 5.8, y: 8.8, width: 2.1, height: 2.6))
                let rightEye = NSBezierPath(ovalIn: NSRect(x: 10.1, y: 8.8, width: 2.1, height: 2.6))
                leftEye.fill()
                rightEye.fill()
            } else {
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
