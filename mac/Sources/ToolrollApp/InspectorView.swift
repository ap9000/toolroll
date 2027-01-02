import ToolrollSharedUI
import AppKit
import SwiftUI
import ToolrollCore
import ToolrollRoadmapUI
import ToolrollShared
import ToolrollSharedUI

public struct InspectorView: View {
    @Bindable var store: WorkbenchStore

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        Group {
            if store.workspaceMode == .roadmap && store.inspectorTab != .terminal {
                RoadmapInspectorView(
                    controller: store.roadmapController,
                    onOpenTask: { taskId in
                        store.workspaceMode = .workbench
                        Task { await store.selectTask(taskId) }
                    }
                )
            } else {
                VStack(spacing: 0) {
                    HStack(spacing: 4) {
                        Button {
                            if store.inspectorTab == .launcher {
                                store.inspectorTab = .diff
                            } else {
                                store.inspectorTab = .launcher
                            }
                        } label: {
                            Image(systemName: store.inspectorTab == .launcher ? "xmark" : "plus")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(store.inspectorTab == .launcher ? ToolrollPalette.ink : ToolrollPalette.muted)
                                .frame(width: 26, height: 26)
                                .contentShape(Rectangle())
                                .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm, isSelected: store.inspectorTab == .launcher)
                        }
                        .buttonStyle(.plain)
                        .toolrollTooltip(store.inspectorTab == .launcher ? "Close Surface Picker" : "Open a Surface")
                        .accessibilityLabel("Open a surface")

                        ViewThatFits(in: .horizontal) {
                            tabBar(showsNames: true)
                            tabBar(showsNames: false)
                        }

                        if store.inspectorTab == .browser {
                            Button {
                                store.isSharedBrowserSheetOpen = true
                            } label: {
                                Image(systemName: "arrow.up.left.and.arrow.down.right")
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .frame(width: 26, height: 26)
                                    .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
                            }
                            .buttonStyle(.plain)
                            .toolrollTooltip("Pop Out Browser")
                            .accessibilityLabel("Pop out browser")
                        }

                        Button {
                            store.toggleBottomTerminal()
                        } label: {
                            Image(systemName: "rectangle.bottomthird.inset.filled")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(store.isBottomTerminalOpen ? ToolrollPalette.ink : ToolrollPalette.muted)
                                .frame(width: 26, height: 26)
                                .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm, isSelected: store.isBottomTerminalOpen)
                        }
                        .buttonStyle(.plain)
                        .toolrollTooltip("Toggle Terminal", shortcut: store.shortcutDisplay(.drawer))
                        .accessibilityLabel("Bottom Terminal")

                        Button {
                            store.isInspectorVisible = false
                        } label: {
                            Image(systemName: "sidebar.right")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                                .frame(width: 26, height: 26)
                                .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
                        }
                        .buttonStyle(.plain)
                        .toolrollTooltip("Close Inspector", shortcut: store.shortcutDisplay(.inspector))
                        .accessibilityLabel("Close side panel")
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .frame(minHeight: 50)
                    .background(ToolrollPalette.codeBg)

                    HairlineDivider()

                    switch store.inspectorTab {
                    case .launcher:
                        InspectorSurfaceLauncher(store: store)
                    case .browser:
                        SharedBrowserSheet(store: store, embedded: true)
                    case .artifact:
                        ArtifactPaneView(store: store, embeddedInCard: true)
                    case .terminal:
                        LiveTerminalPaneView(
                            store: store,
                            session: store.drawerSessionId.flatMap { store.terminalStore.session(for: $0) },
                            summary: store.terminalSummary(forId: store.drawerSessionId),
                            projectOverride: store.drawerTaskId == nil
                                ? (store.currentTerminalContextProjectPath ?? store.currentTerminalContextProjectName)
                                : store.selectedRow?.project,
                            threadKey: store.drawerTaskId.map(TerminalSessionStore.taskThreadKey) ?? "drawer",
                            embeddedInInspector: true
                        )
                        .id(store.drawerTaskId)
                    case .diff:
                        DiffInspectorView(store: store, selection: store.chats.diffNote)
                    case .lead:
                        LeadThreadView(store: store)
                    case .session:
                        SessionInfoPaneView(store: store).id(store.sessionConnection)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .background(ToolrollPalette.paper)
            }
        }
    }

    private func tabBar(showsNames: Bool) -> some View {
        HStack(spacing: 4) {
            ForEach(store.visibleInspectorTabs) { tab in
                let active = store.inspectorTab == tab
                let name = tab == .diff && store.selectedTaskId != nil ? "Changes" : tab.rawValue
                Button {
                    if tab == .terminal {
                        if store.inspectorTab != .terminal {
                            store.toggleInspector(tab: tab)
                        }
                    } else {
                        store.inspectorTab = tab
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: icon(for: tab))
                            .font(DesignTokens.typeCallout)
                        if showsNames {
                            Text(name)
                                .font(DesignTokens.typeCallout.weight(.medium))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        if tab == .diff, let added = store.diffResponse?.totals?.added, added > 0 {
                            Text("+\(added)")
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.success)
                                .fixedSize()
                        }
                    }
                    .foregroundStyle(active ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .padding(.horizontal, 8)
                    .frame(minWidth: 32, minHeight: 28)
                    .contentShape(Rectangle())
                    .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm, isSelected: active)
                }
                .buttonStyle(.plain)
                .toolrollTooltip(name, shortcut: shortcut(for: tab))
                .accessibilityLabel(name)
                .accessibilityAddTraits(active ? .isSelected : [])
            }
            Spacer(minLength: 0)
        }
    }

    private func shortcut(for tab: InspectorTab) -> String? {
        switch tab {
        case .diff: return "⌥⌘D"
        case .lead: return "⌘L"
        case .session: return "⌥⌘I"
        case .browser: return "⇧⌘B"
        default: return nil
        }
    }

    private func icon(for tab: InspectorTab) -> String {
        switch tab {
        case .launcher: return "square.grid.2x2"
        case .browser: return "globe"
        case .artifact: return "doc.richtext"
        case .terminal: return "terminal"
        case .diff: return "doc.text.magnifyingglass"
        case .lead: return "text.bubble"
        case .session: return "info.circle"
        }
    }
}

private struct InspectorSurfaceLauncher: View {
    @Bindable var store: WorkbenchStore

    private struct SurfaceItem: Identifiable {
        let id: String
        let title: String
        let symbol: String
        let keycap: String
        let badge: String?
        let enabled: Bool
        let action: () -> Void
    }

    private var items: [SurfaceItem] {
        let diffAdded = store.diffResponse?.totals?.added ?? 0
        let diffBadge = diffAdded > 0 ? "+\(diffAdded)" : nil
        return [
            SurfaceItem(id: "browser", title: "Browser", symbol: "globe", keycap: "B", badge: store.sharedBrowserState?.activeSession != nil ? "Live" : nil, enabled: true) {
                store.openDockedBrowser()
            },
            SurfaceItem(id: "terminal", title: "Terminal", symbol: "terminal", keycap: "T", badge: nil, enabled: true) {
                store.toggleInspector(tab: .terminal)
            },
            SurfaceItem(id: "artifact", title: "Files & Docs", symbol: "doc.richtext", keycap: "F", badge: nil, enabled: true) {
                store.inspectorTab = .artifact
            },
            SurfaceItem(id: "diff", title: "Diff", symbol: "doc.text.magnifyingglass", keycap: "D", badge: diffBadge, enabled: true) {
                store.inspectorTab = .diff
            },
            SurfaceItem(id: "canvas", title: "Canvas", symbol: "rectangle.on.rectangle", keycap: "C", badge: nil, enabled: true) {
                store.openCanvas(for: store.currentTerminalContextProjectName)
            },
            SurfaceItem(id: "lead", title: "Side chat", symbol: "bubble.left.and.text.bubble.right", keycap: "L", badge: nil, enabled: true) {
                store.inspectorTab = .lead
            },
            SurfaceItem(id: "session", title: "Session info", symbol: "info.circle", keycap: "I", badge: nil, enabled: store.offersSessionInfo) {
                store.inspectorTab = .session
            },
        ]
    }

    var body: some View {
        VStack(spacing: 16) {
            Text("Open a surface")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)

            VStack(spacing: 2) {
                ForEach(items) { item in
                    Button(action: item.action) {
                        HStack(spacing: 10) {
                            Image(systemName: item.symbol)
                                .font(.system(size: 13))
                                .foregroundStyle(item.enabled ? ToolrollPalette.ink.opacity(0.85) : ToolrollPalette.muted.opacity(0.45))
                                .frame(width: 18)
                            Text(item.title)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(item.enabled ? ToolrollPalette.ink : ToolrollPalette.muted.opacity(0.5))
                            Spacer(minLength: 8)
                            if let badge = item.badge {
                                Text(badge)
                                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(ToolrollPalette.success)
                            }
                            Text(item.keycap)
                                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(item.enabled ? ToolrollPalette.muted : ToolrollPalette.muted.opacity(0.4))
                                .frame(minWidth: 20, minHeight: 20)
                                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.75)
                                )
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .toolrollHoverSurface(cornerRadius: 8)
                    }
                    .buttonStyle(.plain)
                    .disabled(!item.enabled)
                    .keyboardShortcut(KeyEquivalent(Character(item.keycap.lowercased())), modifiers: [])
                }
            }
            .frame(maxWidth: 270)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollPalette.paper)
    }
}

struct LiveTerminalPaneView: View {
    @Bindable var store: WorkbenchStore
    var session: LiveTerminalSession?
    var summary: TerminalSummary? = nil
    var inMainPane: Bool = false
    var isSplitSecondary: Bool = false
    var projectOverride: String? = nil
    var threadKey: String? = nil
    var onCloseSplit: (() -> Void)? = nil
    var onCloseDrawer: (() -> Void)? = nil
    var embeddedInInspector: Bool = false
    var paneId: UUID? = nil
    var isFocused = true
    var onActivate: (() -> Void)? = nil
    @Environment(\.colorScheme) private var scheme
    @State private var compactHeader = false
    @State private var program = "shell"
    @State private var chosenProject: String?
    @State private var starting = false
    @State private var autoStartAttemptedKey: String? = nil
    @State private var reattachCompletedId: String? = nil

    private var isStoreStarting: Bool {
        if !inMainPane && store.isPreparingDrawerTerminal { return true }
        return store.isStartingTerminal(threadKey: threadKey, inSplitPane: isSplitSecondary)
    }

    private var isStartingShell: Bool {
        starting || isStoreStarting
    }

    private var isReattaching: Bool {
        guard let id, !disconnected else { return false }
        return store.isReattachingTerminal(id)
            || session?.connectionState == .connecting
            || (session?.isAttached != true && reattachCompletedId != id)
    }

    private var autoStartKey: String {
        "\(id ?? "none")|\(task ?? "")|\(project ?? "")|\(threadKey ?? "")|\(ended)"
    }

    private func resolvedAutoStartProject(paths: [String]) -> String? {
        if task != nil { return nil }
        if let chosenProject, paths.contains(chosenProject) { return chosenProject }
        if paths.count == 1 { return paths.first }
        if let active = store.resolvedProjectPath(for: project ?? store.activeProject ?? store.selectedProject),
           paths.contains(active) { return active }
        return paths.first
    }

    private func canAutoStartShell(paths: [String]) -> Bool {
        guard id == nil, !ended, directChatThreadId == nil,
              !store.isSetupOpen, store.terminalStore.canStartNewTerminal else { return false }
        if let task {
            return !store.isLocalSession || store.taskBuildRun(task) != nil
        }
        return store.supportsProjectTerminals && resolvedAutoStartProject(paths: paths) != nil
    }

    private var id: String? { session?.terminalId ?? summary?.id }
    private var standalone: Bool { inMainPane && threadKey == nil }
    private var task: String? {
        guard let key = threadKey, key.hasPrefix("task:") else { return nil }
        return String(key.dropFirst(5))
    }
    private var directChatThreadId: String? {
        guard let key = threadKey, key.hasPrefix("chat:") else { return nil }
        let tid = String(key.dropFirst(5))
        return ToolrollClient.isHex32ThreadId(tid) ? tid : nil
    }
    private var focused: Bool {
        if !inMainPane { return store.drawerFocused }
        guard !store.drawerFocused, isFocused else { return false }
        if standalone {
            return store.paneWorkspace.isPrimaryWorkFocused && store.secondaryTerminalFocused == isSplitSecondary
        }
        return true
    }
    private var ended: Bool { session?.isExited == true || summary?.endedAt != nil }
    private var disconnected: Bool {
        if case .disconnected = session?.connectionState { return true }
        return false
    }
    private var name: String {
        Self.programDisplayName(session?.program ?? summary?.program ?? program)
    }
    private var exitStatusText: String {
        var code = summary?.exit?.code
        var signal = summary?.exit?.signal
        if case .exited(let c, let s) = session?.connectionState {
            code = c ?? code
            signal = s ?? signal
        }
        if let signal, signal != 0 { return "Ended by signal \(signal)" }
        return code.map { "Exited (\($0))" } ?? "Ended"
    }

    private var exitHadFailure: Bool {
        var code = summary?.exit?.code
        var signal = summary?.exit?.signal
        if case .exited(let c, let s) = session?.connectionState {
            code = c ?? code
            signal = s ?? signal
        }
        if let signal, signal != 0 { return true }
        return (code ?? 0) != 0
    }

    private var status: String {
        if ended {
            return session?.isRendering == true ? name : exitStatusText
        }
        if disconnected { return "Disconnected" }
        if id == nil {
            let paths = store.terminalProjects(matching: project)
            if isStartingShell || (store.pendingTerminalStart == nil && autoStartAttemptedKey != autoStartKey && canAutoStartShell(paths: paths)) {
                return name
            }
            return "New terminal"
        }
        if isReattaching { return name }
        switch session?.connectionState {
        case .connecting: return name
        case .connected:
            if session?.isControlling != true { return "Observing" }
            return name
        default: return "Detached"
        }
    }
    private var project: String? { summary?.repo ?? projectOverride ?? session?.project }

    private func activate() {
        if !inMainPane { store.drawerFocused = true; return }
        store.drawerFocused = false
        if standalone { store.secondaryTerminalFocused = isSplitSecondary }
        if let onActivate { onActivate() }
        else if let pane = store.paneWorkspace.allLeaves.first(where: {
            if case .agentChat(let chat) = $0.content {
                return chat != store.selectedChatThreadId && threadKey == TerminalSessionStore.chatThreadKey(chat)
            }
            return false
        }) { store.focusPane(id: pane.id) }
        else if !store.paneWorkspace.isPrimaryWorkFocused { store.paneWorkspace.focusPrimaryWork() }
    }

    var body: some View {
        let canvasBackground = TerminalAppearance.shared.background(scheme)
        VStack(spacing: 0) {
            header
                .background(canvasBackground)
            if let session, let note = session.statusNote, !ended && !disconnected {
                HStack(spacing: 8) {
                    Text(note).font(.callout).textSelection(.enabled)
                    Spacer(minLength: 0)
                    if session.takeoverArmed {
                        Button("Cancel") { session.cancelTakeoverArm() }
                            .controlSize(.small)
                        Button("Confirm takeover") { _ = session.requestTakeControl() }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(ToolrollPalette.raised.opacity(0.85))
            }
            if let session, session.isRendering {
                TerminalSurfaceHostView(session: session, isFocused: focused, onActivate: activate)
                    .id(session.terminalId)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .overlay(alignment: .bottomTrailing) {
                        if ended {
                            exitedOverlay
                                .padding(14)
                        }
                    }
            } else if ended || id == nil {
                if let chatThreadId = directChatThreadId {
                    directChatLaunchControls(threadId: chatThreadId)
                        .padding(20)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    launchControls
                        .padding(20)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else if let id, disconnected || session?.isAttached != true {
                if !disconnected && isReattaching {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Connecting…")
                            .font(.callout)
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .padding()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    VStack(spacing: 10) {
                        if case .disconnected(let reason) = session?.connectionState, !reason.isEmpty {
                            Text(reason).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                        }
                        Button("Reattach") {
                            activate()
                            reattachCompletedId = nil
                            Task {
                                await store.reattachTerminal(id: id, makeActive: !isSplitSecondary && paneId == nil)
                                if session?.isAttached != true { reattachCompletedId = id }
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                    .padding()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(canvasBackground)
        .onAppear {
            if !inMainPane, task != nil { program = store.drawerProgram }
        }
        .task(id: id) {
            guard let id, !disconnected, session?.isAttached != true else {
                reattachCompletedId = nil
                return
            }
            reattachCompletedId = nil
            await store.reattachTerminal(id: id, makeActive: !isSplitSecondary && paneId == nil)
            if !store.isReattachingTerminal(id) && session?.isAttached != true { reattachCompletedId = id }
        }
        .task(id: autoStartKey) {
            let paths = store.terminalProjects(matching: project)
            guard !isStartingShell, store.pendingTerminalStart == nil,
                  autoStartAttemptedKey != autoStartKey,
                  canAutoStartShell(paths: paths) else { return }
            let resolved = resolvedAutoStartProject(paths: paths)
            autoStartAttemptedKey = autoStartKey
            starting = true
            defer { starting = false }
            await store.startTerminalForCurrentContext(
                program: "shell",
                projectOverride: resolved,
                threadKey: threadKey,
                inSplitPane: isSplitSecondary
            )
        }
    }

    @ViewBuilder private var exitedOverlay: some View {
        let paths = store.terminalProjects(matching: project)
        let selected = paths.count == 1 ? paths.first : paths.first { $0 == chosenProject }
        let canRestart = store.terminalStore.canStartNewTerminal
            && (task != nil ? (!store.isLocalSession || store.taskBuildRun(task!) != nil) : (store.supportsProjectTerminals && selected != nil))
        HStack(spacing: 10) {
            Label(exitStatusText, systemImage: exitHadFailure ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(exitHadFailure ? ToolrollPalette.danger : ToolrollPalette.muted)
                .lineLimit(1)
            if canRestart {
                Button(directChatThreadId != nil ? "Reopen" : "Restart") {
                    activate()
                    starting = true
                    let key = threadKey
                    let secondary = isSplitSecondary
                    let choice = session?.program ?? summary?.program ?? program
                    let chatId = directChatThreadId, sender = store.sender
                    Task {
                        defer { starting = false }
                        if let chatId {
                            await store.openDirectChatTerminal(threadId: chatId, targetMode: store.chatMode(for: chatId), from: sender)
                        } else {
                            await store.startTerminalForCurrentContext(program: choice, projectOverride: selected,
                                                                       threadKey: key, inSplitPane: secondary)
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .fixedSize()
                .disabled(starting)
            }
            if let id {
                Button {
                    Task { await store.removeTerminal(id: id) }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(width: 20, height: 20)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Remove terminal")
                .accessibilityLabel("Remove")
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 6)
        .background(.regularMaterial, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(Color.primary.opacity(0.12), lineWidth: 0.75)
        )
        .shadow(color: .black.opacity(0.25), radius: 8, y: 3)
    }

    private var header: some View {
        HStack(spacing: compactHeader ? 4 : 8) {
            if standalone && !isSplitSecondary {
                Button("Back", systemImage: "chevron.left") { store.leaveStandaloneTerminal() }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
                    .help("Back (⌘T)")
            }
            let title = Label(status, systemImage: disconnected ? "exclamationmark.triangle" : "terminal")
                .font(.callout.weight(.medium))
                .foregroundStyle(focused ? .primary : .secondary)
                .lineLimit(1)
                .onTapGesture { activate() }
            if let id {
                title.draggable(TerminalDrag(scope: store.terminalDragScope, id: id, pane: paneId))
            } else {
                title
            }
            if id != nil || isStartingShell, !ended || session?.isRendering == true {
                TerminalTitleDetail(session: session, project: project, ended: ended)
                    .id(id ?? project ?? "starting")
            }
            Spacer(minLength: 0)
            if let session, session.connectionState == .connected, !session.isControlling, !session.takeoverArmed, !ended {
                Button(session.requiresTakeoverConfirm ? "Take over" : "Take control") {
                    activate()
                    _ = session.requestTakeControl()
                }
                .controlSize(.small)
                .fixedSize()
            }
            if !compactHeader, let session, session.isRendering {
                Button("Find", systemImage: "magnifyingglass") {
                    activate()
                    session.showFindBar()
                }
                .labelStyle(.iconOnly)
                .foregroundStyle(.secondary)
                .help("Find (⌘F)")
            }
            if !compactHeader && standalone && !isSplitSecondary && id != nil {
                Button("Split", systemImage: "rectangle.split.2x1") { store.toggleThreadSplitMode() }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
                    .help("Split terminal (⌥⌘T)")
            }
            if !compactHeader, let zoomed = store.paneWorkspace.zoomedPaneId,
               zoomed == paneId || (standalone && !isSplitSecondary) {
                Button("Restore pane", systemImage: "arrow.down.right.and.arrow.up.left") {
                    store.toggleZoomPane(id: zoomed)
                }
                .labelStyle(.iconOnly)
                .help("Restore pane (⌥⌘Z)")
            }
            actions
            if let paneId {
                Button("Close pane", systemImage: "xmark") { store.closePane(id: paneId) }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
            } else if let onCloseSplit {
                Button("Close split", systemImage: "xmark", action: onCloseSplit)
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
            } else if let onCloseDrawer {
                Button("Close terminal drawer", systemImage: "xmark", action: onCloseDrawer)
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
            } else if !inMainPane && !embeddedInInspector {
                Button("Close drawer", systemImage: "xmark") { store.isInspectorVisible = false }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 14)
        .frame(minHeight: 30)
        .opacity(focused ? 0.92 : 0.65)
        .onGeometryChange(for: Bool.self) { $0.size.width < 380 } action: { compactHeader = $0 }
    }

    private var actions: some View {
        Menu {
            if compactHeader, let session, session.isRendering {
                Button("Find") { activate(); session.showFindBar() }
            }
            if compactHeader && standalone && !isSplitSecondary && id != nil {
                Button(store.isTerminalSplitOpen ? "Close split" : "Split terminal") { store.toggleThreadSplitMode() }
            }
            if isSplitSecondary || !inMainPane {
                let candidates = store.drawerCandidates.filter { $0.id != id }
                if !candidates.isEmpty {
                    Section("Show terminal") {
                        ForEach(candidates) { item in
                            Button("\(Self.programDisplayName(item.program)) · \(item.project) · \(item.id.prefix(8))") {
                                if isSplitSecondary {
                                    Task { await store.openTerminalInSplit(item.id) }
                                } else {
                                    store.showTerminalDrawer(id: item.id)
                                }
                            }
                        }
                    }
                }
            }
            if let id {
                TerminalPaneMenu(store: store, id: id, pane: paneId)
            }
            if store.supportsProjectTerminals {
                if !inMainPane && task != nil {
                    Button("Open in project folder") { store.openProjectTerminalInDrawer(project: project) }
                }
                Menu("New terminal pane") {
                    Button("Right") { split(.horizontal) }
                    Button("Below") { split(.vertical) }
                }
                if id != nil {
                    Button("New terminal") { store.openNewTerminal(project: project) }
                }
            }
            if let paneId {
                Button(store.paneWorkspace.zoomedPaneId == nil ? "Zoom pane" : "Restore pane") {
                    store.toggleZoomPane(id: paneId)
                }
            }
            if let id {
                Divider()
                if let session, session.isControlling { Button("Release control") { session.releaseControl() } }
                if session?.isAttached == true && !ended {
                    Button("Detach") { store.detachTerminal(id: id) }
                }
                if ended {
                    Button("Remove ended terminal", role: .destructive) { Task { await store.removeTerminal(id: id) } }
                } else {
                    Button("End terminal…", role: .destructive) { store.pendingEndTerminalId = id }
                }
                Divider()
                Text("\(name) · \(id.prefix(8))")
                if let branch = summary?.branch ?? session?.branch { Text(branch) }
                if let controller = session?.controller { Text("Controlled by \(controller)") }
                if let count = session?.otherViewersCount, count > 0 { Text("Other viewers: \(count)") }
            }
        } label: {
            Image(systemName: "ellipsis")
                .foregroundStyle(.secondary)
                .frame(width: 24, height: 24)
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).tint(.secondary).fixedSize()
        .accessibilityLabel("Terminal actions")
    }

    private func split(_ axis: PaneSplitAxis) {
        activate()
        store.splitPane(id: paneId, axis: axis, content: .terminal(program: "shell", project: project))
        if let created = store.paneWorkspace.focusedPane {
            store.autoStartPaneShellIfReady(paneId: created.id)
        }
    }

    @ViewBuilder private func directChatLaunchControls(threadId: String) -> some View {
        let sv = store.sessionView(for: threadId)
        VStack(spacing: 10) {
            if store.isWaitingToOpenDirectChatTerminal(threadId) {
                ProgressView().controlSize(.small)
                Text(sv?.switchingHeadline ?? SessionViewWords.waitingToSwitchLabel)
                    .font(.callout)
                    .foregroundStyle(.primary)
                Button("Cancel") {
                    store.cancelWaitingToOpenDirectChatTerminal(threadId)
                    store.setChatThreadViewMode(.chat, for: threadId)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            } else if let sv, !sv.offersTerminal {
                Text(sv.unavailableHelpText ?? SessionViewWords.defaultUnavailableReason)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 360)
            } else {
                Text("Claude Code runs in this chat’s isolated copy.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Button(ended ? "Reopen terminal" : "Open terminal") {
                    activate()
                    starting = true
                    Task { [sender = store.sender] in
                        defer { starting = false }
                        await store.openDirectChatTerminal(threadId: threadId, targetMode: store.chatMode(for: threadId), from: sender)
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.regular)
                .disabled(starting)
            }
        }
    }

    @ViewBuilder private var launchControls: some View {
        let paths = store.terminalProjects(matching: project)
        let selected = resolvedAutoStartProject(paths: paths)
        if isStartingShell || (store.pendingTerminalStart == nil && autoStartAttemptedKey != autoStartKey && canAutoStartShell(paths: paths)) {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Opening shell…")
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.muted)
            }
        } else if task == nil && !store.supportsProjectTerminals {
            Text("Open a task to use a remote terminal.")
                .foregroundStyle(.secondary)
        } else if task == nil && paths.isEmpty {
            VStack(spacing: 10) {
                Text(store.terminalsResponse?.problem ?? "No registered project found.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Button("Add project…") { store.isAddProjectSheetOpen = true }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .fixedSize()
            }
        } else if let task, store.isLocalSession, store.taskBuildRun(task) == nil {
            VStack(spacing: 10) {
                Text("No saved build yet.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Button("Open project shell") {
                    if !inMainPane {
                        store.openProjectTerminalInDrawer(project: project)
                    } else {
                        store.openNewTerminal(project: project)
                    }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .fixedSize()
            }
        } else if !store.terminalStore.canStartNewTerminal {
            Text(store.terminalStore.liveTerminalCount >= store.terminalStore.maxLiveTerminals
                 ? "End a running terminal to start another." : "Remove an ended terminal to start another.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        } else {
            VStack(spacing: 10) {
                if task == nil && paths.count > 1 {
                    Picker("Project", selection: $chosenProject) {
                        ForEach(paths, id: \.self) { path in
                            Text(URL(fileURLWithPath: path).lastPathComponent).tag(Optional(path))
                        }
                    }
                    .frame(maxWidth: 280)
                }
                Button(ended ? "Open new shell" : "Open shell") {
                    activate()
                    starting = true
                    let key = threadKey
                    let secondary = isSplitSecondary
                    Task {
                        defer { starting = false }
                        await store.startTerminalForCurrentContext(program: "shell", projectOverride: selected,
                                                                   threadKey: key, inSplitPane: secondary)
                    }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .fixedSize()
                .disabled(starting || (task == nil && selected == nil))
            }
        }
    }

    static func programDisplayName(_ program: String) -> String {
        switch program.lowercased() {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        case "antigravity": return "Gemini"
        case "shell": return "Shell"
        default: return program.capitalized
        }
    }
}


@MainActor @Observable
final class DiffNoteDraft {
    var quoteOld = false
    var selectionFilePath: String? = nil
    var selectionStartLine: Int? = nil
    var selectionEndLine: Int? = nil

    func normalizedRange(for filePath: String) -> ClosedRange<Int>? {
        guard selectionFilePath == filePath, let start = selectionStartLine else { return nil }
        let end = selectionEndLine ?? start
        return min(start, end)...max(start, end)
    }

    func handleLineSelect(filePath: String, line: DiffRowLine, targetOld: Bool, shiftHeld: Bool) {
        if shiftHeld, selectionFilePath == filePath, let anchor = selectionStartLine,
           let sameSideLine = line.targetLine(forOldSide: quoteOld) {
            selectionEndLine = (sameSideLine == anchor) ? nil : sameSideLine
            return
        }
        guard let targetNumber = line.targetLine(forOldSide: targetOld) else { return }
        if targetOld != quoteOld {
            clearSelection()
            quoteOld = targetOld
        }
        if selectionFilePath == filePath && selectionStartLine == targetNumber && selectionEndLine == nil && quoteOld == targetOld {
            clearSelection()
        } else {
            selectionFilePath = filePath
            selectionStartLine = targetNumber
            selectionEndLine = nil
        }
    }

    func clearSelection() {
        selectionFilePath = nil
        selectionStartLine = nil
        selectionEndLine = nil
    }
}

private struct DiffInspectorView: View {
    @Bindable var store: WorkbenchStore
    @AppStorage("toolroll.mac.diffDisplayMode") private var displayModeRaw: String = DiffDisplayMode.unified.rawValue
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let selection: DiffNoteDraft
    @State private var saving = false
    @State private var sendingBatch = false
    @State private var isBatchListExpanded: Bool = false

    @State private var isFindOpen: Bool = false
    @State private var findQuery: String = ""
    @State private var activeMatchIndex: Int = 0
    @FocusState private var findFocused: Bool
    @State private var activeHunkIndex: Int = -1
    @State private var scrollTargetID: String? = nil
    @State private var scrollTick: Int = 0

    @State private var activeUnfolded: Set<String> = []
    @State private var activeKnownContext: [Int: String] = [:]
    @State private var activeLineCount: Int?
    @State private var loadingGapIDs: Set<String> = []
    @State private var gapProblem: String?
    @State private var layoutInput: DiffReviewLayout.Input?
    @State private var cachedRows: [DiffRow] = []
    @State private var cachedSideBySideRows: [DiffSideBySideRow] = []

    private var displayMode: DiffDisplayMode {
        get { DiffDisplayMode(rawValue: displayModeRaw) ?? .unified }
        nonmutating set { displayModeRaw = newValue.rawValue }
    }

    private var reviewKey: String { store.diffReviewKey ?? "" }

    private var queuedTaskComments: [InlineDiffComment] {
        guard !reviewKey.isEmpty else { return [] }
        return store.chats.pendingTaskComments(for: reviewKey)
    }

    private var savedTaskComments: [InlineDiffComment] {
        guard !reviewKey.isEmpty else { return [] }
        return store.chats.savedTaskComments(for: reviewKey)
    }

    private var currentFileKey: String {
        "\(reviewKey):\(store.isShowingLiveRunDiff):\(store.selectedDiffPath ?? "")"
    }

    private var matchIDs: [String] {
        if displayMode == .sideBySide {
            return DiffReviewLayout.matchingRowIDs(in: cachedSideBySideRows, query: findQuery)
        }
        return DiffReviewLayout.matchingRowIDs(in: cachedRows, query: findQuery)
    }

    private var activeMatchRowID: String? {
        let ids = matchIDs
        guard !ids.isEmpty else { return nil }
        return ids[min(max(0, activeMatchIndex), ids.count - 1)]
    }

    private var hunkAnchors: [String] {
        if displayMode == .sideBySide {
            return DiffReviewLayout.hunkAnchorIDs(in: cachedSideBySideRows)
        }
        return DiffReviewLayout.hunkAnchorIDs(in: cachedRows)
    }

    private var renderedDiffLines: [DiffLine] {
        func raw(_ line: DiffRowLine) -> DiffLine {
            DiffLine(kind: line.kind, text: line.text, oldLine: line.oldLine, newLine: line.newLine)
        }
        if displayMode == .sideBySide {
            return cachedSideBySideRows.flatMap { row -> [DiffLine] in
                switch row {
                case .pair(_, let left, let right):
                    if left?.kind == .context { return left.map { [raw($0)] } ?? [] }
                    return [left, right].compactMap { $0.map(raw) }
                case .meta(let line): return [raw(line)]
                default: return []
                }
            }
        }
        return cachedRows.compactMap { row in
            guard case .line(let line) = row else { return nil }
            return raw(line)
        }
    }

    private func resetLayout() {
        activeUnfolded = []
        activeKnownContext = [:]
        activeLineCount = nil
        gapProblem = nil
        activeHunkIndex = -1
        activeMatchIndex = 0
        rebuildLayout()
    }

    private func rebuildLayout() {
        cachedRows = []
        cachedSideBySideRows = []
        guard let file = store.selectedDiffFile else { layoutInput = nil; return }
        let entry = store.effectiveDiffResponse?.files.first(where: { $0.path == file.path })
        let body = ResultDiffFileBody(
            file: entry?.fileIndex ?? 0, path: file.path,
            meta: entry?.status == "deleted" ? ["+++ /dev/null"] : file.meta,
            hunks: file.hunks, lineCount: file.lineCount
        )
        layoutInput = DiffReviewLayout.Input(
            body: body,
            complete: !file.linesTruncated,
            unfolded: activeUnfolded,
            known: activeKnownContext,
            length: activeLineCount
        )
    }

    private func jumpToRow(_ id: String) {
        scrollTargetID = id
        scrollTick &+= 1
    }

    private func stepMatch(delta: Int) {
        let ids = matchIDs
        guard !ids.isEmpty else { return }
        activeMatchIndex = (activeMatchIndex + delta + ids.count) % ids.count
        jumpToRow(ids[activeMatchIndex])
    }

    private func stepHunk(delta: Int) {
        let anchors = hunkAnchors
        guard !anchors.isEmpty else { return }
        if activeHunkIndex < 0 {
            activeHunkIndex = delta >= 0 ? 0 : anchors.count - 1
        } else {
            activeHunkIndex = (activeHunkIndex + delta + anchors.count) % anchors.count
        }
        jumpToRow(anchors[activeHunkIndex])
    }

    private func stepFile(in files: [DiffFileEntry], delta: Int) {
        guard files.count > 1 else { return }
        let currentIndex = files.firstIndex(where: { $0.path == store.selectedDiffPath }) ?? 0
        let nextIndex = (currentIndex + delta + files.count) % files.count
        selection.clearSelection()
        activeHunkIndex = -1
        Task { await store.selectDiffFile(path: files[nextIndex].path) }
    }

    private func expandGap(_ gap: DiffGap, for file: ResultDiffFileResponse, isLiveWorktree: Bool) {
        guard !loadingGapIDs.contains(gap.id), let client = store.client, !store.activeProfile.isDemo else { return }
        let fileKey = currentFileKey
        guard let diff = store.effectiveDiffResponse, let runId = diff.run,
              let fileIndex = diff.files.first(where: { $0.path == file.path })?.fileIndex else { return }
        loadingGapIDs.insert(gap.id)
        gapProblem = nil
        Task {
            defer { loadingGapIDs.remove(gap.id) }
            do {
                let context: ResultDiffContext
                if isLiveWorktree {
                    context = try await client.fetchLiveRunDiffContext(
                        runId: runId,
                        fileIndex: fileIndex,
                        from: gap.from,
                        count: gap.count
                    )
                } else {
                    context = try await client.fetchDiffContext(
                        taskId: diff.task,
                        fileIndex: fileIndex,
                        runId: runId,
                        from: gap.from,
                        count: gap.count
                    )
                }
                guard store.client === client, currentFileKey == fileKey, store.selectedDiffFile == file else { return }
                guard context.task == diff.task, context.file == fileIndex, context.run == runId, context.from == gap.from,
                      context.lines.allSatisfy({ $0.newLine >= gap.from && $0.newLine - gap.from < gap.count }),
                      context.problem == nil, !context.lines.isEmpty || context.lineCount != nil else {
                    gapProblem = context.problem ?? "More context isn't available for this file."
                    return
                }
                for item in context.lines { activeKnownContext[item.newLine] = item.text }
                if let total = context.lineCount { activeLineCount = total }
                rebuildLayout()
            } catch {
                guard store.client === client, currentFileKey == fileKey, store.selectedDiffFile == file else { return }
                gapProblem = "More context isn't available for this file."
            }
        }
    }

    private func saveInlineComment(_ comment: InlineDiffComment, draft: Binding<String>) {
        let key = reviewKey
        let sender = store.sender
        let original = draft.wrappedValue
        let fileKey = currentFileKey
        let anchor = selection.selectionStartLine
        guard !saving, !key.isEmpty else { return }
        saving = true
        Task {
            defer { saving = false }
            guard await store.saveReviewComment(comment, from: sender, scope: key), draft.wrappedValue == original else { return }
            draft.wrappedValue = ""
            if store.still(sender) != nil, currentFileKey == fileKey, selection.selectionStartLine == anchor, selection.quoteOld == comment.old {
                selection.clearSelection()
            }
        }
    }

    var body: some View {
        let commentIndex = MacDiffCommentIndex(saved: savedTaskComments, queued: queuedTaskComments)
        VStack(spacing: 0) {
            if let diff = store.effectiveDiffResponse, !diff.files.isEmpty {
                let isLiveWorktree = store.isShowingLiveRunDiff || (diff.live == true)
                topSummaryBar(diff: diff, isLiveWorktree: isLiveWorktree)
                HairlineDivider()
                fileStrip(diff: diff, commentIndex: commentIndex)
                HairlineDivider()

                if isFindOpen {
                    MacDiffFindBar(
                        query: $findQuery,
                        matchCount: matchIDs.count,
                        activeIndex: activeMatchIndex,
                        isFocused: $findFocused,
                        onPrevious: { stepMatch(delta: -1) },
                        onNext: { stepMatch(delta: 1) },
                        onClose: {
                            isFindOpen = false
                            findQuery = ""
                        }
                    )
                    HairlineDivider()
                }

                if let file = store.selectedDiffFile {
                    fileHeaderBar(file: file)
                    HairlineDivider()

                    ScrollViewReader { proxy in
                        GeometryReader { geo in
                            Group {
                                if displayMode == .sideBySide {
                                    ScrollView(.vertical) {
                                        diffCodeContent(file: file, commentIndex: commentIndex, isLiveWorktree: isLiveWorktree)
                                            .frame(width: geo.size.width, alignment: .leading)
                                            .padding(.bottom, 16)
                                    }
                                } else {
                                    ScrollView([.vertical, .horizontal]) {
                                        diffCodeContent(file: file, commentIndex: commentIndex, isLiveWorktree: isLiveWorktree)
                                            .frame(minWidth: geo.size.width, alignment: .leading)
                                            .padding(.bottom, 16)
                                    }
                                }
                            }
                            .background(ToolrollPalette.codeBg)
                        }
                        .onChange(of: scrollTick) { _, _ in
                            guard let target = scrollTargetID else { return }
                            withAnimation(reduceMotion ? nil : .snappy(duration: DesignTokens.motionFast, extraBounce: 0)) {
                                proxy.scrollTo(target, anchor: .center)
                            }
                        }
                    }
                } else if store.diffFileFailed, let path = store.selectedDiffPath {
                    ContentUnavailableView {
                        Label("Couldn’t load changes", systemImage: "doc")
                    } actions: {
                        Button("Try again") { Task { await store.selectDiffFile(path: path) } }
                    }
                } else if store.selectedDiffPath != nil {
                    VStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Loading changes…")
                            .font(.callout)
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(ToolrollPalette.codeBg)
                }

                if !queuedTaskComments.isEmpty {
                    HairlineDivider()
                    taskReviewBatchBar(queued: queuedTaskComments)
                        .disabled(sendingBatch)
                }
            } else {
                ContentUnavailableView {
                    Label(store.selectedRow == nil ? "No task selected" : "No file changes yet", systemImage: "doc.on.doc")
                } description: {
                    if store.selectedRow == nil { Text("Select a task to see its changes.") }
                }
                .background(ToolrollPalette.codeBg)
            }
        }
        .onChange(of: displayMode) { _, _ in rebuildLayout() }
        .task(id: layoutInput?.id) {
            guard let input = layoutInput else { return }
            let mode = displayMode
            let result = await MacDiffRows.prepare(input, mode: mode)
            guard !Task.isCancelled, input.id == layoutInput?.id, displayMode == mode else { return }
            cachedRows = result.unified
            cachedSideBySideRows = result.paired
        }
        .onChange(of: store.selectedDiffFile, initial: true) { _, _ in resetLayout() }
        .onChange(of: currentFileKey) { _, _ in
            selection.clearSelection()
            resetLayout()
        }
        .onChange(of: findQuery) { _, _ in
            activeMatchIndex = 0
            if let first = matchIDs.first { jumpToRow(first) }
        }
    }

    private func topSummaryBar(diff: ResultDiffResponse, isLiveWorktree: Bool) -> some View {
        HStack(spacing: 8) {
            if isLiveWorktree {
                StatusChip(tone: .running, label: "Live worktree")
            }
            if let totals = diff.totals {
                Text("\(totals.files) \(totals.files == 1 ? "file" : "files")")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Text("+\(totals.added)")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.success)
                Text("−\(totals.removed)")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.danger)
            } else {
                Text(diff.files.count == 1 ? "1 file" : "\(diff.files.count) files")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
            }

            Spacer(minLength: 4)

            if !store.activeProfile.isDemo, store.availableDiffRuns.count > 1 {
                HStack(spacing: 2) {
                    Button {
                        Task { await store.selectDiffRun(nil) }
                    } label: {
                        Text("Branch")
                            .font(.system(size: 10.5, weight: store.selectedDiffRunId == nil ? .semibold : .regular))
                            .foregroundStyle(store.selectedDiffRunId == nil ? ToolrollPalette.ink : ToolrollPalette.muted)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(store.selectedDiffRunId == nil ? ToolrollPalette.ground : Color.clear, in: RoundedRectangle(cornerRadius: 4))
                    }
                    .buttonStyle(.plain)

                    Menu {
                        ForEach(store.availableDiffRuns.reversed(), id: \.self) { runId in
                            Button {
                                Task { await store.selectDiffRun(runId) }
                            } label: {
                                if store.selectedDiffRunId == runId {
                                    Label("Run #\(runId)", systemImage: "checkmark")
                                } else {
                                    Text("Run #\(runId)")
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Text(store.selectedDiffRunId.map { "Run #\($0)" } ?? "Turn")
                                .font(.system(size: 10.5, weight: store.selectedDiffRunId != nil ? .semibold : .regular))
                            Image(systemName: "chevron.down")
                                .font(.system(size: 8, weight: .semibold))
                        }
                        .foregroundStyle(store.selectedDiffRunId != nil ? ToolrollPalette.ink : ToolrollPalette.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(store.selectedDiffRunId != nil ? ToolrollPalette.ground : Color.clear, in: RoundedRectangle(cornerRadius: 4))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                }
                .padding(2)
                .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            } else if let run = diff.run {
                Text("Run #\(run)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
            }

            HStack(spacing: 2) {
                ForEach(DiffDisplayMode.allCases) { mode in
                    let active = displayMode == mode
                    Button {
                        displayMode = mode
                    } label: {
                        Image(systemName: mode == .unified ? "rectangle.grid.1x2" : "rectangle.split.2x1")
                            .font(.system(size: 10.5, weight: active ? .semibold : .regular))
                            .foregroundStyle(active ? ToolrollPalette.ink : ToolrollPalette.muted)
                            .frame(width: 24, height: 20)
                            .background(active ? ToolrollPalette.ground : Color.clear, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help(mode.title)
                    .accessibilityLabel(mode.title)
                    .accessibilityAddTraits(active ? .isSelected : [])
                }
            }
            .padding(2)
            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))

            Button {
                isFindOpen = true
                findFocused = true
            } label: {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11))
            }
            .buttonStyle(ToolrollIconButtonStyle(size: 22))
            .keyboardShortcut("f", modifiers: [.command])
            .help("Find in diff (⌘F)")
            .accessibilityLabel("Find in diff")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(ToolrollPalette.raised)
    }

    private func fileStrip(diff: ResultDiffResponse, commentIndex: MacDiffCommentIndex) -> some View {
        HStack(spacing: 6) {
            if diff.files.count > 1 {
                Button {
                    stepFile(in: diff.files, delta: -1)
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 10, weight: .semibold))
                }
                .buttonStyle(ToolrollIconButtonStyle(size: 22))
                .keyboardShortcut("[", modifiers: [.command, .option, .shift])
                .help("Previous file (⇧⌥⌘[)")
                .accessibilityLabel("Previous file")

                Button {
                    stepFile(in: diff.files, delta: 1)
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                }
                .buttonStyle(ToolrollIconButtonStyle(size: 22))
                .keyboardShortcut("]", modifiers: [.command, .option, .shift])
                .help("Next file (⇧⌥⌘])")
                .accessibilityLabel("Next file")
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(diff.files) { file in
                        let selected = store.selectedDiffPath == file.path
                        let queuedInFile = commentIndex.queuedCount(for: file.path)
                        Button {
                            selection.clearSelection()
                            Task { await store.selectDiffFile(path: file.path) }
                        } label: {
                            HStack(spacing: 5) {
                                Text((file.path as NSString).lastPathComponent)
                                    .font(.system(size: 11, weight: selected ? .semibold : .regular, design: .monospaced))
                                    .foregroundStyle(selected ? ToolrollPalette.ink : ToolrollPalette.muted)
                                if let a = file.added, a > 0 {
                                    Text("+\(a)")
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.success)
                                }
                                if let r = file.removed, r > 0 {
                                    Text("−\(r)")
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.danger)
                                }
                                if queuedInFile > 0 {
                                    Text("\(queuedInFile)")
                                        .font(.system(size: 10, weight: .semibold).monospacedDigit())
                                        .foregroundStyle(ToolrollPalette.tint)
                                        .accessibilityLabel("\(queuedInFile) queued")
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(selected ? ToolrollPalette.raised : Color.clear, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm, isSelected: selected)
                        }
                        .buttonStyle(.plain)
                        .help(file.path)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(ToolrollPalette.ground)
    }

    private func fileHeaderBar(file: ResultDiffFileResponse) -> some View {
        return HStack(spacing: 6) {
            FileTypeIcon(path: file.path, size: 12)
            Text(file.path)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(ToolrollPalette.muted)
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)

            if file.linesTruncated {
                Text("Partial diff").font(.caption)
            }

            Spacer(minLength: 4)

            if !hunkAnchors.isEmpty {
                Button {
                    stepHunk(delta: -1)
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 10, weight: .semibold))
                }
                .buttonStyle(ToolrollIconButtonStyle(size: 22))
                .keyboardShortcut("[", modifiers: [.command, .option])
                .help("Previous change (⌥⌘[)")
                .accessibilityLabel("Previous change")

                Button {
                    stepHunk(delta: 1)
                } label: {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 10, weight: .semibold))
                }
                .buttonStyle(ToolrollIconButtonStyle(size: 22))
                .keyboardShortcut("]", modifiers: [.command, .option])
                .help("Next change (⌥⌘])")
                .accessibilityLabel("Next change")
            }

            MacDiffFileActions(store: store, project: store.selectedRow?.project, path: file.path)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(ToolrollPalette.paper)
    }

    private func diffCodeContent(
        file: ResultDiffFileResponse,
        commentIndex: MacDiffCommentIndex,
        isLiveWorktree: Bool
    ) -> some View {
        let activeRange = selection.normalizedRange(for: file.path)
        let draft = store.chats.reviewDraft(scope: reviewKey, path: file.path, old: selection.quoteOld, anchor: selection.selectionStartLine)
        let quoteText = activeRange.flatMap { DiffReviewEngine.messageQuote(path: file.path, range: $0, old: selection.quoteOld, lines: renderedDiffLines) }
        let canExpand = store.client != nil && !store.activeProfile.isDemo && store.effectiveDiffResponse?.run != nil
        func comment(_ text: String) -> InlineDiffComment? {
            let note = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let range = activeRange, let quoteText, !note.isEmpty else { return nil }
            return InlineDiffComment(path: file.path, line: range.lowerBound, endLine: range.upperBound,
                                     snippet: quoteText, text: note, old: selection.quoteOld, scope: .branch)
        }
        return MacDiffCodeView(
            rows: cachedRows,
            sideBySideRows: cachedSideBySideRows,
            displayMode: displayMode,
            quoteOld: selection.quoteOld,
            selectedRange: activeRange,
            commentDraft: draft,
            comments: commentIndex,
            searchQuery: isFindOpen ? findQuery : "",
            activeMatchRowID: isFindOpen ? activeMatchRowID : nil,
            loadingGapIDs: loadingGapIDs,
            gapProblem: gapProblem,
            compact: false,
            canSaveInline: canExpand || store.activeProfile.isDemo,
            primaryQueueButton: true,
            canQuoteSelection: activeRange == nil || quoteText != nil,
            selectionWarning: activeRange != nil && quoteText == nil ? "Select consecutive lines in one change." : nil,
            onSelectLine: { line, old, shift in
                selection.handleLineSelect(filePath: file.path, line: line, targetOld: old, shiftHeld: shift)
            },
            onUnfold: { foldID in
                activeUnfolded.insert(foldID)
                rebuildLayout()
            },
            onExpandGap: canExpand ? { gap in
                expandGap(gap, for: file, isLiveWorktree: isLiveWorktree)
            } : nil,
            onQuote: {
                guard let id = store.selectedTaskId, let quote = quoteText else {
                    store.notice = WorkbenchNotice(kind: .info, message: "Select consecutive lines in one change.")
                    return
                }
                if store.taskChat.loaded, store.chatMessageRun == nil {
                    if store.stepCards?.review != nil {
                        let draft = store.chats.taskSendBackNotes[id] ?? ""
                        store.chats.taskSendBackNotes[id] = draft.isEmpty ? quote : draft + "\n\n" + quote
                        store.pendingSendBackPrefill = ""
                    } else if let row = store.selectedRow {
                        store.askTaskLead(row, quote: quote)
                    }
                } else {
                    store.quoteForSteering(quote, taskId: id)
                }
                selection.clearSelection()
            },
            onQueueComment: { text in
                guard let item = comment(text) else { return }
                store.chats.queueTaskComment(item, for: reviewKey)
                draft.wrappedValue = ""
                selection.clearSelection()
            },
            onSaveComment: { text in
                if let item = comment(text) { saveInlineComment(item, draft: draft) }
            },
            onCancelComment: {
                draft.wrappedValue = ""
                selection.clearSelection()
            },
            onRemoveQueued: { id in
                store.chats.removeTaskComment(id: id, for: reviewKey)
            }
        )
        .disabled(saving)
    }

    private func taskReviewBatchBar(queued: [InlineDiffComment]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if isBatchListExpanded {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(queued) { item in
                            HStack(alignment: .top, spacing: 6) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(verbatim: item.snippet ?? item.locationLabel)
                                        .font(.caption.monospaced())
                                    Text(verbatim: item.text)
                                        .font(.body)
                                }
                                .fixedSize(horizontal: false, vertical: true)
                                Spacer()
                                Button {
                                    store.chats.removeTaskComment(id: item.id, for: reviewKey)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 9, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.muted)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Remove comment")
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        }
                    }
                }
                .frame(maxHeight: 110)
            }

            HStack(spacing: 8) {
                Button {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: DesignTokens.motionFast)) {
                        isBatchListExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: isBatchListExpanded ? "chevron.down" : "chevron.up")
                            .font(.system(size: 9, weight: .semibold))
                        Text(queued.count == 1 ? "1 comment" : "\(queued.count) comments")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(ToolrollPalette.ink)
                }
                .buttonStyle(.plain)

                Spacer()

                Button("Clear") {
                    store.chats.clearTaskComments(for: reviewKey)
                    isBatchListExpanded = false
                }
                .buttonStyle(.plain)
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.muted)

                Button(store.stepCards?.review == nil ? "Send comments" : "Save and review") {
                    guard !sendingBatch else { return }
                    sendingBatch = true
                    Task { [sender = store.sender, key = reviewKey] in
                        defer { sendingBatch = false }
                        await store.sendQueuedTaskReviewBatch(from: sender, scope: key)
                    }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .disabled(sendingBatch || saving || store.busyLabel != nil || store.activeProfile.isDemo)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(ToolrollPalette.raised)
    }
}

private struct LeadThreadView: View {
    @Bindable var store: WorkbenchStore
    @State private var isDropTargeted: Bool = false
    @State private var shelf: MacShelfPane

    init(store: WorkbenchStore) {
        self.store = store
        _shelf = State(initialValue: store.makeShelfPane())
    }

    @State private var crew = CrewChatModel()
    @FocusState private var draftFocused: Bool

    private var box: CrewBox { crew.box(draft.text, files: !draft.attachments.isEmpty) }

    private var draft: ComposerDraft {
        get { store.chats.leadTab }
        nonmutating set { store.chats.leadTab = newValue }
    }

    private var canSend: Bool {
        !draft.isSending && !draft.isEmpty && box.sends && (store.leadChat.canSend || store.activeProfile.isDemo)
    }

    var body: some View {
        VStack(spacing: 0) {
            LeadTranscript(store: store, crew: crew, wide: false, shelf: shelf)
            HairlineDivider()
            MacShelfRow(store: store, pane: shelf, lead: box.agent == nil).padding(.horizontal, DesignTokens.spaceMd)

            VStack(alignment: .leading, spacing: 8) {
                LeadSendRecovery(store: store)
                if store.leadChat.canSend || store.activeProfile.isDemo, let problem = draft.problem {
                    Text(verbatim: problem).font(.callout).foregroundStyle(ToolrollPalette.danger)
                }
                if !draft.attachments.isEmpty {
                    ComposerAttachmentStrip(attachments: draft.attachments) { removedId in
                        draft.attachments.removeAll { $0.id == removedId }
                    }
                }

                CrewRecipientLine(crew: crew, box: box)

                HStack(spacing: 8) {
                    ComposerAttachMenuButton(
                        demoMode: store.activeProfile.isDemo,
                        compact: true,
                        onAddAttachments: { incoming in
                            appendUniqueAttachments(incoming, to: &draft.attachments)
                        },
                        onNoClipboardImage: {
                            store.notice = WorkbenchNotice(kind: .info, message: "No image found on the clipboard — copy a screenshot (⌘⌃⇧4) or image first.")
                        }
                    )

                    TextField(box.placeholder ?? "Message Lead", text: store.leadTabDraft.text)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12.5))
                        .foregroundStyle(ToolrollPalette.ink)
                        .focused($draftFocused)
                        .draftHistory(store: store, thread: "lead-tab", focused: draftFocused, draft: store.leadTabDraft)
                        .modifier(CrewDraftFollow(crew: crew, text: store.leadTabDraft.text) { draftFocused = true })
                        .onSubmit { send() }

                    if store.leadIsWorking {
                        Button("Stop") { Task { [sender = store.sender] in await store.stopLeadTurn(from: sender) } }
                            .buttonStyle(KitButtonStyle(.ghost, compact: true))
                            .keyboardShortcut(store.ownsEscape(shelf) && !shelf.capturesEscape ? .cancelAction : nil)
                            .disabled(!store.leadCanStop)
                    }
                    Button(draft.isSending ? "Sending…" : draft.problem == nil ? "Send" : "Retry") { send() }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                        .sendSetupMenu(box.agent == nil ? { send(setup: $0) } : nil)
                        .disabled(!canSend)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field))
            .overlay {
                if isDropTargeted {
                    RoundedRectangle(cornerRadius: DesignTokens.Radius.field).strokeBorder(ToolrollPalette.live, lineWidth: 1.5)
                }
            }
            .onComposerPaste(isActive: !store.activeProfile.isDemo && draftFocused) { incoming in
                appendUniqueAttachments(incoming, to: &draft.attachments)
            }
            .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isDropTargeted) { providers in
                let box = store.leadTabDraft
                return ComposerDropHelper.handleDrop(providers: providers) { incoming in
                    appendUniqueAttachments(incoming, to: &box.wrappedValue.attachments)
                }
            }
            .padding(.horizontal, DesignTokens.spaceMd).padding(.vertical, 10)
        }
        .shelfPane(store, shelf, focused: draftFocused)
    }

    private func send(setup: SendSetup? = nil) {
        crew.send(box, setup: setup, draft: store.leadTabDraft, store: store)
    }
}
