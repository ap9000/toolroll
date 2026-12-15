import AppKit
import SwiftUI
import ToolrollCore
import ToolrollRoadmapUI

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
                    ViewThatFits(in: .horizontal) {
                        tabBar(showsNames: true)
                        tabBar(showsNames: false)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 7)
                    .background(ToolrollPalette.ground)

                    HairlineDivider()

                    switch store.inspectorTab {
                    case .artifact:
                        ArtifactPaneView(store: store)
                    case .terminal:
                        LiveTerminalPaneView(
                            store: store,
                            session: store.drawerSessionId.flatMap { store.terminalStore.session(for: $0) },
                            summary: store.terminalSummary(forId: store.drawerSessionId),
                            projectOverride: store.drawerTaskId == nil ? store.terminalProject : store.selectedRow?.project,
                            threadKey: store.drawerTaskId.map(TerminalSessionStore.taskThreadKey) ?? "drawer"
                        )
                        .id(store.drawerTaskId)
                    case .diff:
                        DiffInspectorView(store: store)
                    case .lead:
                        LeadThreadView(store: store)
                    }
                }
                .background(ToolrollPalette.paper)
            }
        }
    }

    private func tabBar(showsNames: Bool) -> some View {
        HStack(spacing: 3) {
            ForEach(InspectorTab.allCases) { tab in
                let active = store.inspectorTab == tab
                Button {
                    if tab == .terminal { store.toggleInspector(tab: tab) } else { store.inspectorTab = tab }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: icon(for: tab))
                            .font(.system(size: 10.5))
                        if showsNames {
                            Text(tab.rawValue)
                                .font(.system(size: 11.5, weight: active ? .semibold : .medium))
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
                    .padding(.vertical, 5)
                    .toolrollHoverSurface(cornerRadius: 4, isSelected: active)
                }
                .buttonStyle(.plain)
                .help(tab.rawValue)
                .accessibilityLabel(tab.rawValue)
            }
            Spacer(minLength: 0)
        }
    }

    private func icon(for tab: InspectorTab) -> String {
        switch tab {
        case .artifact: return "doc.richtext"
        case .terminal: return "terminal"
        case .diff: return "doc.text.magnifyingglass"
        case .lead: return "text.bubble"
        }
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
    var paneId: UUID? = nil
    var isFocused = true
    var onActivate: (() -> Void)? = nil
    @State private var program = "shell"
    @State private var chosenProject: String?
    @State private var starting = false

    private var id: String? { session?.terminalId ?? summary?.id }
    private var standalone: Bool { inMainPane && threadKey == nil }
    private var task: String? {
        guard let key = threadKey, key.hasPrefix("task:") else { return nil }
        return String(key.dropFirst(5))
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
        if id == nil { return "New terminal" }
        switch session?.connectionState {
        case .connecting: return "Connecting…"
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
        else { store.paneWorkspace.focusPrimaryWork() }
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            HairlineDivider()
            if let session, let note = session.statusNote, !ended && !disconnected {
                HStack {
                    Text(note).font(.callout).textSelection(.enabled)
                    if session.takeoverArmed {
                        Button("Cancel") { session.cancelTakeoverArm() }
                        Button("Confirm takeover") { _ = session.requestTakeControl() }
                    }
                }
                .padding(8)
            }
            if let session, session.isRendering {
                TerminalSurfaceHostView(session: session, isFocused: focused, onActivate: activate)
                    .id(session.terminalId)
            }
            if ended && session?.isRendering == true {
                exitedFooter
            } else if ended || id == nil {
                launchControls
                    .padding(12)
                    .frame(maxWidth: .infinity, maxHeight: session?.isRendering == true ? nil : .infinity)
            } else if let id, disconnected || session?.isAttached != true {
                VStack(spacing: 8) {
                    if case .disconnected(let reason) = session?.connectionState, !reason.isEmpty {
                        Text(reason).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                    Button("Reattach") {
                        activate()
                        Task { await store.reattachTerminal(id: id, makeActive: !isSplitSecondary && paneId == nil) }
                    }
                    .buttonStyle(.borderedProminent)
                }
                .padding()
                .frame(maxWidth: .infinity, maxHeight: session?.isRendering == true ? nil : .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollPalette.terminal.terminalBackground)
        .onAppear {
            if !inMainPane, task != nil { program = store.drawerProgram }
        }
        .task(id: id) {
            guard let id, !disconnected, session?.isAttached != true else { return }
            await store.reattachTerminal(id: id, makeActive: !isSplitSecondary && paneId == nil)
        }
    }

    @ViewBuilder private var exitedFooter: some View {
        let paths = store.terminalProjects(matching: project)
        let selected = paths.count == 1 ? paths.first : paths.first { $0 == chosenProject }
        let canRestart = store.terminalStore.canStartNewTerminal
            && (task != nil ? (!store.isLocalSession || store.taskBuildRun(task!) != nil) : (store.supportsProjectTerminals && selected != nil))
        HairlineDivider()
        HStack(spacing: 10) {
            Label(exitStatusText, systemImage: exitHadFailure ? "exclamationmark.circle" : "checkmark.circle")
                .font(.callout)
                .foregroundStyle(exitHadFailure ? ToolrollPalette.danger : .secondary)
                .lineLimit(1)
            Spacer(minLength: 0)
            if let id {
                Button("Remove") {
                    Task { await store.removeTerminal(id: id) }
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
            }
            if canRestart {
                Button("Start new") {
                    activate()
                    starting = true
                    let key = threadKey
                    let secondary = isSplitSecondary
                    let choice = session?.program ?? summary?.program ?? program
                    Task {
                        defer { starting = false }
                        await store.startTerminalForCurrentContext(program: choice, projectOverride: selected,
                                                                   threadKey: key, inSplitPane: secondary)
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .fixedSize()
                .disabled(starting)
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 36)
        .background(ToolrollPalette.paper)
    }

    private var header: some View {
        HStack(spacing: 8) {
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
            if id != nil, (!ended || session?.isRendering == true), let project, !project.isEmpty {
                Text(URL(fileURLWithPath: project).lastPathComponent)
                    .font(.callout).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    .help(project)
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
            if let session, session.isRendering {
                Button("Find", systemImage: "magnifyingglass") {
                    activate()
                    session.showFindBar()
                }
                .labelStyle(.iconOnly)
                .foregroundStyle(.secondary)
                .help("Find (⌘F)")
            }
            if standalone && !isSplitSecondary && id != nil {
                Button("Split", systemImage: "rectangle.split.2x1") { store.toggleThreadSplitMode() }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
                    .help("Split terminal (⌥⌘T)")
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
            } else if !inMainPane {
                Button("Close drawer", systemImage: "xmark") { store.isInspectorVisible = false }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 12).frame(minHeight: 34)
        .background(ToolrollPalette.paper)
    }

    private var actions: some View {
        Menu {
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

    @ViewBuilder private var launchControls: some View {
        let paths = store.terminalProjects(matching: project)
        let selected = paths.count == 1 ? paths.first : paths.first { $0 == chosenProject }
        if task == nil && !store.supportsProjectTerminals {
            Text("Open a task to use a remote terminal.")
        } else if task == nil && paths.isEmpty {
            Text(store.terminalsResponse?.problem ?? "No registered project found.")
            Button("Add project…") { store.isAddProjectSheetOpen = true }
        } else if let task, store.isLocalSession, store.taskBuildRun(task) == nil {
            Text("No saved build for this task.").foregroundStyle(.secondary)
            Button("Open project terminal") { store.openNewTerminal(project: project) }
        } else if !store.terminalStore.canStartNewTerminal {
            Text(store.terminalStore.liveTerminalCount >= store.terminalStore.maxLiveTerminals
                 ? "End a running terminal to start another." : "Remove an ended terminal to start another.")
        } else {
            VStack(spacing: 10) {
                if task == nil && paths.count > 1 {
                    Picker("Project", selection: $chosenProject) {
                        Text("Choose a folder").tag(String?.none)
                        ForEach(paths, id: \.self) { Text($0).tag(Optional($0)) }
                    }
                    .frame(maxWidth: 360)
                }
                if let task, let run = store.taskBuildRun(task) {
                    Text(program == "shell" ? "Open build #\(run)" : "Send the build #\(run) brief to \(Self.programDisplayName(program))")
                        .font(.headline)
                } else if let selected {
                    Text(ComposerAttachmentStore.abbreviateHomePath(selected))
                        .lineLimit(2).truncationMode(.middle).textSelection(.enabled)
                }
                Text("Runs with your account’s permissions, outside the agent sandbox.")
                    .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                HStack {
                    Picker("Program", selection: $program) {
                        ForEach(["shell", "claude", "codex", "antigravity"].filter {
                            store.terminalsResponse?.programs.contains($0) ?? ($0 != "antigravity")
                        }, id: \.self) { Text(Self.programDisplayName($0)).tag($0) }
                    }
                    .labelsHidden().fixedSize()
                    Button(ended ? "Start new" : "Start terminal") {
                        activate()
                        starting = true
                        let key = threadKey
                        let secondary = isSplitSecondary
                        let choice = program
                        Task {
                            defer { starting = false }
                            await store.startTerminalForCurrentContext(program: choice, projectOverride: selected,
                                                                       threadKey: key, inSplitPane: secondary)
                        }
                    }
                    .buttonStyle(.borderedProminent).fixedSize()
                    .disabled(starting || (task == nil && selected == nil))
                }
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


private struct DiffInspectorView: View {
    @Bindable var store: WorkbenchStore
    @State private var quoteOld = false
    @State private var selectionFilePath: String? = nil
    @State private var selectionStartLine: Int? = nil
    @State private var selectionEndLine: Int? = nil
    @State private var commentDraft: String = ""
    @State private var isBatchListExpanded: Bool = false

    private func normalizedRange(for filePath: String) -> ClosedRange<Int>? {
        guard selectionFilePath == filePath, let start = selectionStartLine else { return nil }
        let end = selectionEndLine ?? start
        return min(start, end)...max(start, end)
    }

    private func handleLineSelect(filePath: String, line: Int, old: Bool) {
        if old != quoteOld { clearSelection(); quoteOld = old }
        let shiftHeld = NSEvent.modifierFlags.contains(.shift)
        if shiftHeld, selectionFilePath == filePath, let anchor = selectionStartLine {
            selectionEndLine = line
            if selectionEndLine == anchor {
                selectionEndLine = nil
            }
            return
        }
        if selectionFilePath == filePath && selectionStartLine == line && selectionEndLine == nil {
            selectionFilePath = nil
            selectionStartLine = nil
            selectionEndLine = nil
            commentDraft = ""
        } else {
            selectionFilePath = filePath
            selectionStartLine = line
            selectionEndLine = nil
            commentDraft = ""
        }
    }

    private func clearSelection() {
        selectionFilePath = nil
        selectionStartLine = nil
        selectionEndLine = nil
        commentDraft = ""
    }

    var body: some View {
        VStack(spacing: 0) {
            if let diff = store.effectiveDiffResponse, !diff.files.isEmpty {
                let isLiveWorktree = store.isShowingLiveRunDiff || (diff.live == true)
                HStack(spacing: 8) {
                    if isLiveWorktree {
                        StatusChip(tone: .running, label: "Live worktree")
                    }
                    if let totals = diff.totals {
                        Text("\(totals.files) files")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink)
                        Text("+\(totals.added)")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(ToolrollPalette.success)
                        Text("-\(totals.removed)")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(ToolrollPalette.danger)
                    } else {
                        Text(diff.files.count == 1 ? "1 file" : "\(diff.files.count) files")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink)
                    }
                    Spacer()
                    if store.availableDiffRuns.count > 1 {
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
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6))
                    } else if let run = diff.run {
                        Text("Run #\(run)")
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(ToolrollPalette.raised)

                HairlineDivider()

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(diff.files) { file in
                            let selected = store.selectedDiffPath == file.path
                            let queuedInFile = store.pendingTaskReviewComments.filter { $0.path == file.path }.count
                            Button {
                                clearSelection()
                                Task { await store.selectDiffFile(path: file.path) }
                            } label: {
                                HStack(spacing: 5) {
                                    Text((file.path as NSString).lastPathComponent)
                                        .font(.system(size: 11, weight: selected ? .semibold : .regular, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.ink)
                                    if let a = file.added, a > 0 {
                                        Text("+\(a)")
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundStyle(ToolrollPalette.success)
                                    }
                                    if let r = file.removed, r > 0 {
                                        Text("-\(r)")
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundStyle(ToolrollPalette.danger)
                                    }
                                    if queuedInFile > 0 {
                                        Text("\(queuedInFile)")
                                            .font(.callout.weight(.medium))
                                            .foregroundStyle(Color.accentColor)
                                            .accessibilityLabel("\(queuedInFile) queued")
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .toolrollHoverSurface(cornerRadius: 4, isSelected: selected)
                                .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(selected ? ToolrollPalette.ink.opacity(0.4) : ToolrollPalette.line, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                }
                .background(ToolrollPalette.ground)

                HairlineDivider()

                GeometryReader { geo in
                    ScrollView([.vertical, .horizontal]) {
                        VStack(alignment: .leading, spacing: 12) {
                            if let file = store.selectedDiffFile {
                                HStack(spacing: 8) {
                                    Text(file.path)
                                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.muted)
                                    Spacer()
                                    Text("Click + on a line · Shift-click to select range")
                                        .font(.system(size: 10))
                                        .foregroundStyle(ToolrollPalette.secondary(0.8))
                                }
                                .padding(.horizontal, 12)
                                .padding(.top, 10)

                                ForEach(file.hunks) { hunk in
                                    VStack(alignment: .leading, spacing: 0) {
                                        Text(hunk.header)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(ToolrollPalette.muted)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 5)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .background(ToolrollPalette.raised)

                                        ForEach(hunk.lines) { line in
                                            diffLineRow(line, filePath: file.path, hunkLines: hunk.lines)
                                        }
                                    }
                                    .overlay(
                                        Rectangle()
                                            .strokeBorder(ToolrollPalette.line, lineWidth: 0.5)
                                    )
                                }
                            }
                        }
                        .frame(minWidth: geo.size.width, alignment: .leading)
                        .padding(.bottom, 16)
                    }
                    .background(ToolrollPalette.codeBg)
                }

                if !store.pendingTaskReviewComments.isEmpty {
                    HairlineDivider()
                    taskReviewBatchBar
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
    }

    private var taskReviewBatchBar: some View {
        let queued = store.pendingTaskReviewComments
        let fileCount = Set(queued.map(\.path)).count
        return VStack(alignment: .leading, spacing: 6) {
            if isBatchListExpanded {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(queued) { item in
                            HStack(alignment: .top, spacing: 6) {
                                Text("\((item.path as NSString).lastPathComponent):\(item.lineRangeLabel)")
                                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(ToolrollPalette.live)
                                Text(item.text)
                                    .font(.system(size: 11))
                                    .foregroundStyle(ToolrollPalette.ink)
                                    .lineLimit(2)
                                Spacer()
                                Button {
                                    store.removeTaskReviewComment(id: item.id)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 9, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.muted)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 4))
                        }
                    }
                }
                .frame(maxHeight: 110)
            }

            HStack(spacing: 8) {
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        isBatchListExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: isBatchListExpanded ? "chevron.down" : "chevron.up")
                            .font(.system(size: 9, weight: .semibold))
                        Text("\(queued.count) review \(queued.count == 1 ? "note" : "notes") · \(fileCount) \(fileCount == 1 ? "file" : "files")")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(ToolrollPalette.ink)
                }
                .buttonStyle(.plain)

                Spacer()

                Button("Clear") {
                    store.clearTaskReviewComments()
                    isBatchListExpanded = false
                }
                .buttonStyle(.plain)
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.muted)

                Button("Send Batch (⌘⏎)") {
                    isBatchListExpanded = false
                    Task { await store.sendQueuedTaskReviewBatch() }
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .keyboardShortcut(.return, modifiers: .command)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(ToolrollPalette.raised)
    }

    private func diffLineRow(_ line: DiffLine, filePath: String, hunkLines: [DiffLine]) -> some View {
        let targetLine = line.newLine ?? line.oldLine
        let activeRange = (line.isDeletion == quoteOld || (!line.isDeletion && !line.isAddition)) ? normalizedRange(for: filePath) : nil
        let isInSelectedRange = targetLine.map { ln in activeRange?.contains(ln) ?? false } ?? false
        let isComposerAnchor = targetLine != nil && activeRange?.upperBound == targetLine

        let savedComments = targetLine.map { ln in
            store.inlineDiffComments.filter { $0.path == filePath && $0.line == ln }
        } ?? []
        let queuedComments = targetLine.map { ln in
            store.pendingTaskReviewComments.filter { $0.path == filePath && ($0.endLine ?? $0.line) == ln }
        } ?? []

        return DiffLineRowView(
            line: line,
            isSelectedInRange: isInSelectedRange,
            isCommenting: isComposerAnchor,
            activeRangeLabel: activeRange.map { r in r.lowerBound == r.upperBound ? "L\(r.lowerBound)" : "L\(r.lowerBound)-\(r.upperBound)" },
            commentDraft: $commentDraft,
            existingComments: savedComments,
            queuedComments: queuedComments,
            onToggleComment: {
                guard let ln = targetLine else { return }
                handleLineSelect(filePath: filePath, line: ln, old: line.isDeletion)
            },
            onQuote: {
                guard let id = store.selectedTaskId, let range = activeRange,
                      let quote = DiffReviewEngine.messageQuote(path: filePath, range: range, old: quoteOld, lines: hunkLines) else {
                    store.notice = WorkbenchNotice(kind: .info, message: "Select consecutive lines in one change.")
                    return
                }
                let draft = store.taskSteerDrafts[id]?.text ?? ""
                store.taskSteerDrafts[id, default: ComposerDraft()].text = draft.isEmpty ? quote : draft + "\n\n" + quote
                store.composerFocusTick &+= 1
                clearSelection()
            },
            onQueueComment: { text in
                guard let range = activeRange else { return }
                let snippet = DiffReviewEngine.extractSnippet(from: hunkLines, startLine: range.lowerBound, endLine: range.upperBound)
                store.queueTaskReviewComment(
                    path: filePath,
                    startLine: range.lowerBound,
                    endLine: range.lowerBound == range.upperBound ? nil : range.upperBound,
                    snippet: snippet,
                    text: text
                )
                clearSelection()
            },
            onSaveComment: { text in
                guard let ln = activeRange?.lowerBound ?? targetLine else { return }
                clearSelection()
                Task { await store.addInlineDiffComment(path: filePath, line: ln, text: text) }
            },
            onRemoveQueued: { id in
                store.removeTaskReviewComment(id: id)
            }
        )
    }
}

private struct DiffLineRowView: View {
    let line: DiffLine
    let isSelectedInRange: Bool
    let isCommenting: Bool
    let activeRangeLabel: String?
    @Binding var commentDraft: String
    let existingComments: [InlineDiffComment]
    let queuedComments: [InlineDiffComment]
    let onToggleComment: () -> Void
    let onQuote: () -> Void
    let onQueueComment: (String) -> Void
    let onSaveComment: (String) -> Void
    let onRemoveQueued: (UUID) -> Void
    @State private var isHovered: Bool = false

    var body: some View {
        let isAdd = line.isAddition
        let isDel = line.isDeletion
        let isMeta = line.isMeta
        let prefix = isAdd ? "+" : (isDel ? "-" : " ")
        let rowBg: Color = isSelectedInRange
            ? ToolrollPalette.live.opacity(0.16)
            : (isAdd
                ? ToolrollPalette.success.opacity(0.14)
                : (isDel ? ToolrollPalette.danger.opacity(0.14) : (isHovered ? ToolrollPalette.raised.opacity(0.55) : .clear)))
        let stripeColor: Color = isSelectedInRange
            ? ToolrollPalette.live
            : (isAdd ? ToolrollPalette.success : (isDel ? ToolrollPalette.danger : .clear))
        let gutterFg: Color = isAdd
            ? ToolrollPalette.success.opacity(0.8)
            : (isDel ? ToolrollPalette.danger.opacity(0.8) : ToolrollPalette.muted.opacity(0.75))
        let signFg: Color = isAdd
            ? ToolrollPalette.success
            : (isDel ? ToolrollPalette.danger : ToolrollPalette.muted.opacity(0.45))
        let codeFg: Color = isAdd
            ? ToolrollPalette.success
            : (isDel ? ToolrollPalette.danger : (isMeta ? ToolrollPalette.muted : ToolrollPalette.ink.opacity(0.88)))
        let targetLine = line.newLine ?? line.oldLine
        let hasNotes = !existingComments.isEmpty || !queuedComments.isEmpty

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Rectangle()
                    .fill(stripeColor)
                    .frame(width: 2.5)

                Group {
                    if let ln = targetLine, isHovered || isCommenting || isSelectedInRange || hasNotes {
                        Button(action: onToggleComment) {
                            Image(systemName: hasNotes ? "text.bubble.fill" : "plus")
                                .font(.system(size: 8.5, weight: .bold))
                                .foregroundStyle(isCommenting || isSelectedInRange || hasNotes ? ToolrollPalette.live : ToolrollPalette.ink)
                                .frame(width: 16, height: 16)
                                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 3))
                                .overlay(RoundedRectangle(cornerRadius: 3).strokeBorder(ToolrollPalette.line, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .help("Comment on line \(ln) (Shift-click to select range)")
                    } else {
                        Color.clear.frame(width: 16, height: 16)
                    }
                }
                .padding(.leading, 4)

                Text(line.oldLine.map(String.init) ?? "")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(gutterFg)
                    .frame(width: 30, alignment: .trailing)

                Text(line.newLine.map(String.init) ?? "")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(gutterFg)
                    .frame(width: 30, alignment: .trailing)
                    .padding(.leading, 4)

                Text(prefix)
                    .font(.system(size: 11.5, weight: (isAdd || isDel) ? .bold : .regular, design: .monospaced))
                    .foregroundStyle(signFg)
                    .frame(width: 14, alignment: .center)
                    .padding(.leading, 4)

                Text(line.text)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(codeFg)
                    .fixedSize(horizontal: true, vertical: false)
                    .textSelection(.enabled)

                Spacer(minLength: 16)
            }
            .padding(.trailing, 10)
            .padding(.vertical, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(rowBg)
            .onHover { isHovered = $0 }

            if isCommenting {
                Button("Quote in message", action: onQuote).keyboardShortcut("'", modifiers: [.command])
                HStack(spacing: 6) {
                    Text(activeRangeLabel ?? "L\(targetLine ?? 0)")
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.live)
                    TextField("Add review note for batch…", text: $commentDraft)
                        .textFieldStyle(.plain)
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.ink)
                        .onSubmit {
                            let trimmed = commentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !trimmed.isEmpty { onQueueComment(commentDraft) }
                        }
                    Button("Queue") {
                        onQueueComment(commentDraft)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(commentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Button("Save") {
                        onSaveComment(commentDraft)
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .disabled(commentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(ToolrollPalette.raised)
            }

            ForEach(queuedComments) { note in
                HStack(spacing: 6) {
                    Image(systemName: "clock.badge.checkmark")
                        .font(.system(size: 9.5))
                        .foregroundStyle(ToolrollPalette.live)
                    Text("Queued L\(note.lineRangeLabel): \(note.text)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.ink)
                    Spacer()
                    Button {
                        onRemoveQueued(note.id)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 5)
                .background(ToolrollPalette.live.opacity(0.08))
            }

            ForEach(existingComments) { note in
                HStack(spacing: 6) {
                    Image(systemName: "text.bubble.fill")
                        .font(.system(size: 9.5))
                        .foregroundStyle(ToolrollPalette.live)
                    Text("L\(note.lineRangeLabel): \(note.text)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.ink)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 5)
                .background(ToolrollPalette.raised)
            }
        }
    }
}

private struct LeadThreadView: View {
    @Bindable var store: WorkbenchStore
    @State private var draft = ComposerDraft()
    @State private var isDropTargeted: Bool = false
    @FocusState private var draftFocused: Bool

    private var canSend: Bool {
        !draft.isSending && !draft.isEmpty && (store.leadChat.canSend || store.activeProfile.isDemo)
    }

    private func scrollToEnd(_ proxy: ScrollViewProxy, animated: Bool) {
        let target: AnyHashable? = store.leadChat.busy
            ? AnyHashable(LeadMessageRow.thinkingId)
            : store.leadChat.messages.last.map { AnyHashable($0.id) }
        guard let target else { return }
        if animated {
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(target, anchor: .bottom) }
        } else {
            proxy.scrollTo(target, anchor: .bottom)
        }
    }

    private var askedAtById: [Int: String] {
        var out: [Int: String] = [:]
        var lastAsked: String? = nil
        for message in store.leadChat.messages {
            if message.role == "operator" || message.role == "user" { lastAsked = message.at } else if let lastAsked { out[message.id] = lastAsked }
        }
        return out
    }

    var body: some View {
        let askedAt = askedAtById
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        ForEach(store.leadChat.messages) { msg in
                            if msg.id == store.newestOperatorLeadMessageId {
                                TimelineView(.periodic(from: .now, by: 1.0)) { context in
                                    let secondsLeft = msg.takeBackRemainingSeconds(now: context.date)
                                    LeadMessageRow(
                                        message: msg,
                                        account: store.activeProfile.account,
                                        leadName: store.leadChat.leadName,
                                        wide: false,
                                        canTakeBack: secondsLeft > 0,
                                        takeBackSecondsLeft: secondsLeft,
                                        isTakingBack: store.isTakingBackLeadMessage,
                                        onTakeBack: {
                                            Task { _ = await store.takeBackLeadMessage(messageId: msg.id) }
                                        },
                                        onSelectAskOption: { option in
                                            Task { _ = await store.sendLeadMessage(option) }
                                        },
                                        onConfirmProposal: { card in
                                            Task { await store.confirmLeadProposal(card) }
                                        },
                                        onDismissProposal: { card in
                                            Task { await store.dismissLeadProposal(card) }
                                        },
                                        onOpenLink: { link in
                                            Task { await store.openLeadLink(link) }
                                        }
                                    )
                                }
                                .id(msg.id)
                            } else {
                                LeadMessageRow(
                                    message: msg,
                                    account: store.activeProfile.account,
                                    leadName: store.leadChat.leadName,
                                    wide: false,
                                    onSelectAskOption: { option in
                                        Task { _ = await store.sendLeadMessage(option) }
                                    },
                                    onConfirmProposal: { card in
                                        Task { await store.confirmLeadProposal(card) }
                                    },
                                    onDismissProposal: { card in
                                        Task { await store.dismissLeadProposal(card) }
                                    },
                                    onOpenLink: { link in
                                        Task { await store.openLeadLink(link) }
                                    },
                                    askedAt: askedAt[msg.id]
                                )
                                .id(msg.id)
                            }
                        }
                        if store.leadChat.busy || store.liveLeadTurn != nil {
                            VStack(alignment: .leading, spacing: 6) {
                                LeadActivityLine(turn: store.liveLeadTurn)
                                if let partial = store.liveLeadTurn?.text, !partial.isEmpty {
                                    Text(partial).textSelection(.enabled)
                                }
                            }
                            .padding(.horizontal, 2)
                            .id(LeadMessageRow.thinkingId)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                }
                .onAppear { scrollToEnd(proxy, animated: false) }
                .onChange(of: store.leadChat.messages.count) { scrollToEnd(proxy, animated: true) }
                .onChange(of: store.leadChat.busy) { scrollToEnd(proxy, animated: true) }
            }

            HairlineDivider()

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

                    TextField("Ask Lead or paste screenshot…", text: $draft.text)
                        .onAppear { takeLeadDraftSeed() }
                        .onChange(of: store.leadDraftSeed) { _, _ in takeLeadDraftSeed() }
                        .textFieldStyle(.plain)
                        .font(.system(size: 12.5))
                        .foregroundStyle(ToolrollPalette.ink)
                        .focused($draftFocused)
                        .onSubmit { send() }

                    Button(draft.isSending ? "Sending…" : draft.problem == nil ? "Send" : "Retry") { send() }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                        .disabled(!canSend)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(ToolrollPalette.composer, in: RoundedRectangle(cornerRadius: 8))
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(
                        isDropTargeted ? ToolrollPalette.live : ToolrollPalette.inputLine,
                        lineWidth: isDropTargeted ? 1.5 : 1
                    )
            )
            .onComposerPaste(isActive: !store.activeProfile.isDemo && draftFocused) { incoming in
                appendUniqueAttachments(incoming, to: &draft.attachments)
            }
            .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isDropTargeted) { providers in
                ComposerDropHelper.handleDrop(providers: providers) { incoming in
                    appendUniqueAttachments(incoming, to: &draft.attachments)
                }
            }
            .padding(10)
        }
    }

    private func send() {
        store.submitLeadDraft($draft)
    }

    private func takeLeadDraftSeed() {
        guard let seed = store.leadDraftSeed else { return }
        draft.text = seed
        store.leadDraftSeed = nil
    }
}
