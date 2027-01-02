import AppKit
import SwiftUI
import ToolrollCore
import struct ToolrollShared.WhatsNew
import struct ToolrollShared.WhatsNewFeed
import ToolrollSharedUI

private struct WhatsNewWindow: View {
    let feed: WhatsNewFeed
    let load: @MainActor (String?) async throws -> WhatsNew?

    var body: some View {
        WhatsNewView(feed: feed, load: load)
            .foregroundStyle(ToolrollPalette.ink)
            .tint(ToolrollPalette.tint)
            .workspaceBackground()
            .workspaceTheme()
            .preferredColorScheme(WorkspaceThemeEngine.shared.preferredColorScheme)
    }
}

@MainActor
final class ToolrollWindowCoordinator: NSObject, NSWindowDelegate {
    static let shared = ToolrollWindowCoordinator()
    var openMainWindow: (() -> Void)?
    var openSettingsWindow: (() -> Void)?

    private var whatsNewWindow: NSWindow?
    private var openingWhatsNew = false

    func showWhatsNew(store: WorkbenchStore) async {
        guard let client = store.client, !openingWhatsNew else { return }
        openingWhatsNew = true
        defer { openingWhatsNew = false }
        let feed = await WhatsNewFeed().loaded { try await client.fetchWhatsNew(before: $0) }
        guard store.client === client else { return }
        if feed.phase == .unsupported {
            NSWorkspace.shared.open(WhatsNewView.releases)
            return
        }

        let binding = store.connectionBinding
        let view = WhatsNewWindow(feed: feed) { before in
            guard let current = store.client, store.connectionBinding == binding else {
                throw ToolrollClientError.unauthenticated
            }
            return try await current.fetchWhatsNew(before: before)
        }

        let window = whatsNewWindow ?? NSWindow(contentRect: NSRect(x: 0, y: 0, width: 768, height: 680),
            styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.delegate = self
        window.title = "What's New"
        window.isReleasedWhenClosed = false
        window.isExcludedFromWindowsMenu = true
        window.contentMinSize = NSSize(width: 520, height: 360)
        let hosting = NSHostingView(rootView: view)
        hosting.sizingOptions = []
        window.contentView = hosting
        if whatsNewWindow == nil { window.center() }
        whatsNewWindow = window
        window.makeKeyAndOrderFront(nil)
    }

    func windowWillClose(_ notification: Notification) {
        whatsNewWindow = nil
    }

    var workbench: NSWindow? {
        NSApp.windows.first { window in
            window.identifier?.rawValue == ToolrollMacApp.mainWindowId || window.title == "Toolroll"
        }
    }

    func showMainWindow() {
        NSApp.setActivationPolicy(.regular)
        if let existing = workbench {
            if existing.isMiniaturized {
                existing.deminiaturize(nil)
            }
            existing.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        openMainWindow?()
        DispatchQueue.main.async {
            if let created = self.workbench {
                created.makeKeyAndOrderFront(nil)
            }
            NSApp.activate(ignoringOtherApps: true)
        }
    }
}

final class ToolrollAppDelegate: NSObject, NSApplicationDelegate {
    @MainActor static weak var activeStore: WorkbenchStore?
    @MainActor private var agentsShortcut: Any?

    @MainActor static func startCompanion(_ store: WorkbenchStore, panel: LeadMenuBarController) {
        panel.bind(store: store)
        guard !store.activeProfile.isDemo, !panel.offscreen else { return }
        VoiceDictationController.shared.bind(store: store)
        CardOverlayController.shared.bind(store: store)
        store.startAtLaunch()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        MainActor.assumeIsolated {
            if let store = Self.activeStore { Self.startCompanion(store, panel: .shared) }
            DesktopNotifier.shared.configure()
            NSApp.setActivationPolicy(.regular)
            #if !UPDATE_TRIAL
            NSApp.activate(ignoringOtherApps: true)
            #endif
            agentsShortcut = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                guard event.modifierFlags.intersection(.deviceIndependentFlagsMask) == [.command, .shift],
                      event.charactersIgnoringModifiers?.lowercased() == "l", NSApp.modalWindow == nil,
                      event.window?.sheetParent == nil, let store = Self.activeStore else { return event }
                if !event.isARepeat { store.toggleAgents() }
                return nil
            }
            #if DEBUG
            if Self.activeStore?.demoScreen != nil { return }
            #endif
            Task { @MainActor in
                let driver = await SparkleDriver.forThisCopy()
                guard !Task.isCancelled, Self.activeStore != nil else { return }
                AutoUpdater.shared.start(driver)
                #if UPDATE_TRIAL
                UpdateTrial.begin()
                #endif
            }
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        MainActor.assumeIsolated {
            DesktopNotifier.shared.active = true
            Task { await DesktopNotifier.shared.deliver() }
            if let store = Self.activeStore {
                Task { await store.ensureLocalConsoleOnReopen() }
            }
        }
    }

    func applicationWillResignActive(_ notification: Notification) {
        MainActor.assumeIsolated { DesktopNotifier.shared.active = false }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let agentsShortcut { NSEvent.removeMonitor(agentsShortcut) }
        let live = LeadMenuBarController.shared.usesLiveServices
        LeadMenuBarController.shared.teardown()
        Self.activeStore = nil
        if live {
            VoiceDictationController.shared.teardown()
            CardOverlayController.shared.teardown()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        MainActor.assumeIsolated {
            if !flag || ToolrollWindowCoordinator.shared.workbench?.isVisible != true {
                ToolrollWindowCoordinator.shared.showMainWindow()
            } else {
                sender.activate(ignoringOtherApps: true)
            }
            if let store = Self.activeStore {
                Task { await store.ensureLocalConsoleOnReopen() }
            }
        }
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        MainActor.assumeIsolated {
            guard let store = Self.activeStore,
                  store.canManageBackgroundService,
                  store.hasActiveLocalWork,
                  !store.directChatBackgroundOn
            else {
                return .terminateNow
            }

            let runningTasks = store.runningTaskCount
            let runningChats = store.runningChatThreadIds.count
            let alert = NSAlert()
            alert.alertStyle = .informational
            if runningTasks > 0 && runningChats > 0 {
                alert.messageText = "Tasks and chats are still running"
                alert.informativeText = "Turn on Toolroll's background service so active work finishes after you quit, or stop everything now."
            } else if runningTasks > 0 {
                alert.messageText = runningTasks == 1 ? "A task is still running" : "\(runningTasks) tasks are still running"
                alert.informativeText = "Turn on Toolroll's background service so running tasks finish after you quit, or stop them now."
            } else {
                alert.messageText = runningChats == 1 ? "A Direct Chat is still running" : "\(runningChats) Direct Chats are still running"
                alert.informativeText = "Turn on Toolroll's background service to let running chats finish after you quit, or stop them now."
            }
            alert.addButton(withTitle: "Keep Running & Quit")
            alert.addButton(withTitle: runningTasks > 0 ? "Stop Work & Quit" : "Stop Chats & Quit")
            alert.addButton(withTitle: "Cancel")

            let choice = alert.runModal()
            switch choice {
            case .alertFirstButtonReturn:
                Task { @MainActor in
                    let result = await store.setBackgroundServiceEnabled(true)
                    if !result.ok {
                        store.notice = WorkbenchNotice(kind: .refusal, message: result.message)
                        AutoUpdater.shared.cancelledQuit()
                    }
                    sender.reply(toApplicationShouldTerminate: result.ok)
                }
                return .terminateLater
            case .alertSecondButtonReturn:
                Task { @MainActor in
                    let result = await store.stopAllRunningWorkAndWait()
                    if !result.ok {
                        store.notice = WorkbenchNotice(
                            kind: .refusal,
                            message: result.message ?? "Some work is still running. Stop it or turn on Background Service before quitting."
                        )
                        AutoUpdater.shared.cancelledQuit()
                    }
                    sender.reply(toApplicationShouldTerminate: result.ok)
                }
                return .terminateLater
            default:
                AutoUpdater.shared.cancelledQuit()
                return .terminateCancel
            }
        }
    }
}

private extension WorkbenchStore {
    func showUpdates() {
        showSettings(.about)
        AutoUpdater.shared.check()
    }
}

@MainActor
private func installBundledCLIWithAlert() {
    let alert = NSAlert()
    switch ToolrollCLIShim.install() {
    case .installed(let path, let configured, let shadowedBy):
        alert.alertStyle = .informational
        alert.messageText = "Installed “toolroll” CLI"
        if let shadowedBy {
            alert.informativeText = "Linked at \(path), but \(shadowedBy) comes earlier in PATH. Uninstall the separate CLI or put ~/.local/bin first to use Toolroll.app’s CLI."
        } else if configured {
            alert.informativeText = "Linked at \(path). Open a terminal and run toolroll --version."
        } else {
            alert.informativeText = "Linked at \(path). Add ~/.local/bin to your shell PATH:\nexport PATH=\"$HOME/.local/bin:$PATH\""
        }
    case .refused(let reason):
        alert.alertStyle = .warning
        alert.messageText = "Could not install “toolroll” CLI"
        alert.informativeText = reason
    }
    alert.addButton(withTitle: "OK")
    alert.runModal()
}

@main
struct ToolrollMacApp: App {
    #if CU_SIGNED_VERIFICATION
    static func main() async {
        do {
            if CommandLine.arguments.count == 3 { try await verifyComputerUseView() }
            else { try verifyComputerUseFixture() }
        }
        catch { exit(1) }
    }
    #endif

    #if UPDATE_TRIAL
    private let isolated: Void = UpdateTrial.isolate()
    #endif

    static let mainWindowId = "main"
    @NSApplicationDelegateAdaptor(ToolrollAppDelegate.self) private var appDelegate
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    private let store = WorkbenchStore()

    init() {
        ToolrollAppDelegate.activeStore = store
    }

    private func registerWindowActions() {
        ToolrollWindowCoordinator.shared.openMainWindow = { [openWindow] in openWindow(id: Self.mainWindowId) }
        ToolrollWindowCoordinator.shared.openSettingsWindow = { [openSettings] in openSettings() }
    }

    @StateObject private var terminalFocus = TerminalMenuFocus.shared

    private func archiveSelectedTask() {
        let picked = store.bulkSelectedRows
        if picked.count > 1 {
            Task { [sender = store.sender] in await store.archiveTasks(picked, from: sender) }
            return
        }
        guard let row = store.selectedRow else { return }
        Task { [sender = store.sender] in await store.archiveTask(row, from: sender) }
    }

    var body: some Scene {
        let _ = registerWindowActions()
        Window("Toolroll", id: ToolrollMacApp.mainWindowId) {
            MainWorkbenchView(store: store)
                .frame(minWidth: 740, minHeight: 580)
                .task(id: "\(store.sessionConnection) \(store.sseConnected)") {
                    let connection = store.sessionConnection
                    let hello = try? await store.client?.engineHello()
                    guard !Task.isCancelled, store.sessionConnection == connection else { return }
                    AutoUpdater.shared.connected(to: hello?.toolroll)
                    if let hello { store.supportsSessionInfo = hello.responses.contains("sessionInfo") }
                }
                .onChange(of: store.isSetupOpen, initial: true) { _, _ in
                    if store.takePermissionsIntroduction() {
                        PermissionPanel.shared.show(store: store, introduction: true)
                    }
                }
        }
        .windowToolbarStyle(.unified)
        .defaultSize(width: 1380, height: 860)
        .commands {
            CommandGroup(after: .appInfo) {
                if AutoUpdater.shared.phase != .off || AutoUpdater.shared.newerService != nil {
                    Button(AutoUpdater.shared.menuTitle) { store.showUpdates() }
                }
                if LocalDaemonBootstrapper.hasBundledDaemon() {
                    Button("Install “toolroll” CLI…") {
                        installBundledCLIWithAlert()
                    }
                }
                Button("What's New") {
                    Task { await ToolrollWindowCoordinator.shared.showWhatsNew(store: store) }
                }
                .disabled(store.client == nil || !store.sseConnected || store.activeProfile.isDemo)
            }
            CommandGroup(after: .newItem) {
                Button("New Lead conversation") {
                    ToolrollWindowCoordinator.shared.showMainWindow()
                    if store.isSetupOpen { store.completeSetup() }
                    Task { [sender = store.sender] in await store.newLeadConversation(from: sender) }
                }
                .keyboardShortcut("n", modifiers: [.command, .shift])
                if store.teamLeads.canCreateLead {
                    Button("New Lead…") {
                        ToolrollWindowCoordinator.shared.showMainWindow()
                        store.isNewLeadSheetOpen = true
                    }
                }
            }
            CommandGroup(after: .toolbar) {
                Menu("Pane") {
                    let panesAvailable = !store.isSetupOpen && store.workspaceMode == .workbench
                    Button("Split Right") {
                        store.splitPaneRight()
                    }
                    .keyboardShortcut("d", modifiers: [.command])
                    .disabled(!panesAvailable)

                    Button("Split Down") {
                        store.splitPaneDown()
                    }
                    .keyboardShortcut("d", modifiers: [.command, .shift])
                    .disabled(!panesAvailable)

                    Divider()

                    Button(store.paneWorkspace.zoomedPane != nil ? "Restore Pane Size" : "Zoom Pane") {
                        store.toggleZoomPane()
                    }
                    .keyboardShortcut("z", modifiers: [.command, .option])
                    .disabled(!panesAvailable || !store.paneWorkspace.isSplit)

                    PaneResizeMenu()

                    Button("Close Pane") {
                        store.closeFocusedPane()
                    }
                    .keyboardShortcut("w", modifiers: [.command, .shift])
                    .disabled(!panesAvailable || !store.paneWorkspace.canClose())

                    Divider()

                    Button("Focus Next Pane") {
                        store.focusNextPane()
                    }
                    .keyboardShortcut("]", modifiers: [.command, .option])
                    .disabled(!panesAvailable || !store.paneWorkspace.isSplit)

                    Button("Focus Previous Pane") {
                        store.focusPreviousPane()
                    }
                    .keyboardShortcut("[", modifiers: [.command, .option])
                    .disabled(!panesAvailable || !store.paneWorkspace.isSplit)

                    Divider()

                    Menu("Move Pane") {
                        Button("Move Pane Forward") {
                            store.movePaneNext()
                        }
                        .keyboardShortcut("]", modifiers: [.control, .option, .command])
                        .disabled(!panesAvailable || !store.paneWorkspace.isSplit)

                        Button("Move Pane Backward") {
                            store.movePanePrevious()
                        }
                        .keyboardShortcut("[", modifiers: [.control, .option, .command])
                        .disabled(!panesAvailable || !store.paneWorkspace.isSplit)
                    }
                }
            }

            CommandMenu("Terminal") {
                ForEach(TerminalMenuAction.allCases, id: \.self) { action in
                    Button(action.title) { action.perform() }
                        .keyboardShortcut(terminalFocus.active ? KeyboardShortcut(action.key) : nil)
                        .disabled(!terminalFocus.active)
                }
            }

            CommandMenu("Work") {
                Button("Show Toolroll Window") {
                    ToolrollWindowCoordinator.shared.showMainWindow()
                }
                .keyboardShortcut(terminalFocus.active ? nil : KeyboardShortcut("0"))

                Button("Toggle Floating Card Overlay") {
                    CardOverlayController.shared.toggle()
                }
                .keyboardShortcut("o", modifiers: [.control, .shift])

                Button("New Task") { store.openNewTask() }
                .keyboardShortcut(store.shortcut(.newTask))

                Button("Activity") { store.isActivityOpen.toggle() }
                    .keyboardShortcut(".", modifiers: [.command])
                    .disabled(store.isSetupOpen)

                Button(store.workspaceMode == .roadmap ? "Copy Item ID" : "Switch Chat / Task Mode") {
                    if store.workspaceMode == .roadmap {
                        store.roadmapController.performShortcutAction(.copyId)
                    } else {
                        store.toggleOrchestrationMode()
                    }
                }
                .keyboardShortcut(".", modifiers: [.command, .shift])

                Button("Add Project…") {
                    store.isAddProjectSheetOpen = true
                }
                .keyboardShortcut("o", modifiers: [.command, .shift])

                Button("Command Palette") {
                    store.isCommandPaletteOpen.toggle()
                }
                .keyboardShortcut("k", modifiers: [.command])

                Divider()

                Button("Home") {
                    if store.isSetupOpen { store.completeSetup() }
                    store.openWorkHome()
                }
                .keyboardShortcut(store.shortcut(.home))
                Button("Library") { store.openInBrowser(path: "/library") }
                    .keyboardShortcut(store.shortcut(.library))
                Button("Chat") {
                    if store.isSetupOpen { store.completeSetup() }
                    store.openLeadCanvas()
                }
                .keyboardShortcut(store.shortcut(.chat))
                Button("Agents", action: store.toggleAgents)
                    .keyboardShortcut(store.shortcut(.agents))
                SettingsLink { Text("Settings…") }
                    .keyboardShortcut(store.shortcut(.settings))
                Button("Keyboard Shortcuts…") { store.showSettings(.keyboard) }
                    .keyboardShortcut(store.shortcut(.help))

                Divider()
                Button("Canvas") {
                    store.workspaceMode = (store.workspaceMode == .canvas) ? .workbench : .canvas
                }

                Button("Toggle Thread Terminal") {
                    store.toggleThreadTerminalMode()
                }
                .keyboardShortcut(store.shortcut(.terminal))

                Button("Toggle Split Terminal") {
                    store.toggleThreadSplitMode()
                }
                .keyboardShortcut("t", modifiers: [.command, .option])

                Button("Fork Approach…") {
                    if store.selectedRow != nil {
                        store.isForkSheetOpen = true
                    }
                }
                .keyboardShortcut("f", modifiers: [.command, .shift])

                Button("Zen Focus") {
                    store.toggleZenFocus()
                }
                .keyboardShortcut("\\", modifiers: [.command])

                Button("Two columns") {
                    store.setLayoutPreset(sidebar: true, inspector: false)
                }

                Button("Three columns") {
                    store.setLayoutPreset(sidebar: true, inspector: true)
                }

                Button("Roadmap") {
                    if store.workspaceMode == .roadmap {
                        store.workspaceMode = .workbench
                    } else {
                        store.openRoadmap()
                    }
                }

                Button("Toggle Sidebar") { store.isSidebarVisible.toggle() }
                .keyboardShortcut(store.shortcut(.sidebar))

                Button("Toggle Inspector") {
                    store.isInspectorVisible.toggle()
                }
                .keyboardShortcut(store.shortcut(.inspector))

                Button("Shared Browser") {
                    if store.isInspectorVisible && store.inspectorTab == .browser {
                        store.isInspectorVisible = false
                    } else {
                        store.openDockedBrowser()
                    }
                }
                .keyboardShortcut("b", modifiers: [.command, .shift])

                Button("Terminal Drawer") {
                    store.toggleBottomTerminal()
                }
                .keyboardShortcut(store.shortcut(.drawer))

                Button("Back") {
                    Task { await store.goBack() }
                }
                .keyboardShortcut(store.shortcut(.back))

                Button("Forward") {
                    Task { await store.goForward() }
                }
                .keyboardShortcut(store.shortcut(.forward))

                Button("Previous Task") {
                    Task { await store.selectAdjacentTask(delta: -1) }
                }
                .keyboardShortcut(terminalFocus.active ? nil : KeyboardShortcut(.upArrow))

                Button("Next Task") {
                    Task { await store.selectAdjacentTask(delta: 1) }
                }
                .keyboardShortcut(terminalFocus.active ? nil : KeyboardShortcut(.downArrow))

                Divider()

                Button("Toggle Diff Inspector") {
                    store.toggleInspector(tab: .diff)
                }
                .keyboardShortcut("d", modifiers: [.command, .option])

                Button(store.isInspectorVisible && store.inspectorTab == .artifact ? "Hide files" : "Show files") {
                    store.toggleInspector(tab: .artifact)
                }

                Button("Toggle Lead Thread") {
                    store.toggleInspector(tab: .lead)
                }
                .keyboardShortcut("l", modifiers: [.command])

                Button("Toggle Session Info") {
                    store.toggleInspector(tab: .session)
                }
                .keyboardShortcut("i", modifiers: [.command, .option])
                .disabled(!store.offersSessionInfo && !(store.isInspectorVisible && store.inspectorTab == .session && store.workspaceMode == .workbench))

                Divider()

                Menu("Thread & Document") {
                    Button("Ship Chat Changes…") {
                        if let thread = store.selectedChatThread {
                            Task { await store.openChatShipSheet(threadId: thread.id) }
                        }
                    }
                    .disabled(store.selectedChatThread == nil)

                    Button("Toggle Chat Changes") {
                        store.isChatDiffDrawerOpen.toggle()
                    }
                    .disabled(store.selectedChatThread == nil)

                    Button("Refresh Chat Diff") {
                        if let thread = store.selectedChatThread {
                            Task { await store.refreshChatDiff(threadId: thread.id) }
                        }
                    }
                    .disabled(store.selectedChatThread == nil)

                    Button("Open Shell in Project") {
                        if let project = store.terminalProject {
                            store.openNewTerminal(project: project)
                        }
                    }
                    .disabled(!store.supportsProjectTerminals || store.terminalProject == nil)

                    Divider()

                    Button("Copy Document Markdown") {
                        store.copyActiveArtifactMarkdown()
                    }
                    .disabled(store.openArtifacts.isEmpty)

                    Button("Open Document in Editor") {
                        store.openActiveArtifactInEditor()
                    }
                    .disabled(store.openArtifacts.first(where: { $0.id == store.activeArtifactId })?.filePath == nil && store.openArtifacts.first?.filePath == nil)

                    Button(store.commandTerminalSession?.isControlling == true ? "Release Terminal Control" : "Take Terminal Control") {
                        guard let session = store.commandTerminalSession else { return }
                        if session.isControlling {
                            session.releaseControl()
                        } else {
                            _ = session.requestTakeControl()
                        }
                    }
                    .disabled(store.commandTerminalSession?.connectionState != .connected)
                }

                Divider()

                Button("Archive Task") {
                    archiveSelectedTask()
                }
                .keyboardShortcut("a", modifiers: [.command, .control])
                .disabled(store.selectedRow == nil || !store.canArchiveTasks)

                Button("Open Task in Browser") {
                    if let taskId = store.selectedTaskId {
                        store.openTaskInBrowser(taskId: taskId)
                    }
                }
                .keyboardShortcut("o", modifiers: [.command])

                Button("Refresh Workspace") {
                    Task { await store.refreshAll() }
                }
                .keyboardShortcut("r", modifiers: [.command])

                Button("Connect / Pair Remote Workspace…") {
                    store.showWorkspacePairing()
                }
                .keyboardShortcut("p", modifiers: [.command, .shift])

                Button("Connect a chat app…") {
                    store.showChatIntegration()
                }
                .keyboardShortcut("m", modifiers: [.command, .shift])

                Button("Appearance…") {
                    store.showSettings(.appearance)
                }
                .keyboardShortcut("t", modifiers: [.command, .shift])

                Button("Manage Permissions…") {
                    PermissionPanel.shared.show(store: store)
                }

                Button("Setup & Agents…") { store.showSettings(.agents) }
            }
        }

        Settings {
            WorkbenchSettings(store: store)
        }
    }
}
