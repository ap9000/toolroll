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
            if store.workspaceMode == .roadmap {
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
                            session: store.activeTerminalSession,
                            summary: store.terminalSummary(forId: store.terminalStore.activeTerminalId)
                        )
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
                    store.inspectorTab = tab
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
                    .overlay(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .strokeBorder(active ? ToolrollPalette.line : Color.clear, lineWidth: 1)
                    )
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
    /// The card chrome comes from the caller (pane canvas, split): skip our own ThreadPaneCard.
    var embeddedInCard: Bool = false
    /// False when this terminal sits in an unfocused pane: it must not hold keyboard focus.
    var isFocused: Bool = true
    var onActivate: (() -> Void)? = nil

    private var availablePrograms: [String] {
        var list = ["shell", "claude", "codex"]
        if Self.isExecutableInstalled("agy") {
            list.append("antigravity")
        }
        return list
    }

    private static func isExecutableInstalled(_ name: String) -> Bool {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let dirs = ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin", "/usr/bin"]
        return dirs.contains { FileManager.default.isExecutableFile(atPath: "\($0)/\(name)") }
    }

    private var resolvedTerminalId: String? {
        session?.terminalId ?? summary?.id
    }

    private var resolvedProgram: String {
        session?.program ?? summary?.program ?? "shell"
    }

    private var resolvedBranch: String {
        if let branch = session?.branch, !branch.isEmpty { return branch }
        return summary?.branch ?? ""
    }

    private var isEnded: Bool {
        if session?.isExited == true { return true }
        return summary?.endedAt != nil
    }

    private var isLiveAndAttached: Bool {
        guard let session else { return false }
        return session.isAttached && session.connectionState != .idle && session.connectionState != .detached
    }

    var body: some View {
        if embeddedInCard {
            terminalBody
        } else {
            ThreadPaneCard(
                symbol: "terminal",
                name: Self.programDisplayName(resolvedProgram),
                folder: projectOverride ?? summary?.project ?? session?.project,
                isFocused: true,
                isZoomed: inMainPane && store.paneWorkspace.zoomedPaneId != nil,
                canClose: inMainPane ? store.paneWorkspace.canClose() : true,
                onSplitRight: inMainPane ? { store.splitPaneRight() } : nil,
                onSplitDown: inMainPane ? { store.splitPaneDown() } : nil,
                onToggleZoom: inMainPane && store.paneWorkspace.isSplit ? { store.toggleZoomPane() } : nil,
                onClose: inMainPane ? { store.closeFocusedPane() } : { store.isInspectorVisible = false }
            ) {
                terminalBody
            }
            .padding(PaneSplitCanvasView<EmptyView>.paneGap)
            .background(ToolrollPalette.ground)
        }
    }

    private var terminalBody: some View {
        VStack(spacing: 0) {
            leaseControlBar
            HairlineDivider()

            if let session, let note = session.statusNote {
                HStack(spacing: 6) {
                    StatusGlyph(tone: session.takeoverArmed ? .needs : leaseTone)
                    Text(note)
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.ink)
                    Spacer()
                    if session.takeoverArmed {
                        Button("Confirm Takeover") {
                            _ = session.requestTakeControl()
                        }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))

                        Button("Cancel") {
                            session.cancelTakeoverArm()
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(ToolrollPalette.raised)
                HairlineDivider()
            }

            if let session, isLiveAndAttached {
                terminalCanvas(session)
            } else {
                detachedPlaceholder
            }
        }
    }

    private var leaseControlBar: some View {
        HStack(spacing: 8) {
            if isSplitSecondary {
                HStack(spacing: 5) {
                    StatusGlyph(tone: leaseTone)
                    splitPickerMenu
                }
            } else {
                HStack(spacing: 5) {
                    StatusGlyph(tone: leaseTone)
                    Text(leaseSummary)
                        .font(.callout.weight(.medium))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            unfencedSandboxBadge

            Spacer(minLength: 6)

            if let session, isLiveAndAttached {
                Button("Find") { session.showFindBar() }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .keyboardShortcut(isFocused ? KeyboardShortcut("f", modifiers: .command) : nil)
                    .help("Find in terminal (⌘F)")
                    .fixedSize()
            }

            if let session, session.connectionState == .connected {
                if session.isControlling {
                    Button("Release") {
                        session.releaseControl()
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .fixedSize()
                } else if session.takeoverArmed {
                    Button("Confirm Takeover") {
                        _ = session.requestTakeControl()
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .fixedSize()
                } else {
                    Button(session.requiresTakeoverConfirm ? "Take Over" : "Take Control") {
                        _ = session.requestTakeControl()
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .fixedSize()
                }
            }

            if !isSplitSecondary && inMainPane && store.selectedTerminalId != nil {
                Button {
                    store.toggleThreadSplitMode()
                } label: {
                    Image(systemName: "rectangle.split.2x1")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(store.isTerminalSplitOpen ? ToolrollPalette.ink : ToolrollPalette.muted)
                        .frame(width: 24, height: 24)
                        .contentShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
                .buttonStyle(.plain)
                .toolrollHoverSurface(cornerRadius: 4, isSelected: store.isTerminalSplitOpen)
                .help("Split terminal side by side (⌥⌘T)")
                .accessibilityLabel("Split terminal")
            }

            terminalActionsMenu

            if let onCloseSplit {
                Button {
                    onCloseSplit()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(width: 22, height: 22)
                        .contentShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
                .buttonStyle(.plain)
                .toolrollHoverSurface(cornerRadius: 4)
                .help("Close split pane")
                .accessibilityLabel("Close split pane")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(ToolrollPalette.raised)
    }

    private var unfencedSandboxBadge: some View {
        ViewThatFits(in: .horizontal) {
            sandboxBadgePill("Runs outside agent sandbox")
            sandboxBadgePill("Outside sandbox")
            sandboxBadgePill("Unfenced")
        }
        .help("Interactive terminals run unfenced with your Mac's permissions (see docs/PROCESS_CONTAINMENT.md).")
    }

    private func sandboxBadgePill(_ label: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "exclamationmark.shield")
                .font(.system(size: 9.5, weight: .medium))
            Text(label)
                .font(.system(size: 10.5, weight: .medium))
                .lineLimit(1)
        }
        .fixedSize(horizontal: true, vertical: false)
        .foregroundStyle(ToolrollPalette.muted)
    }

    private var allTerminalCandidates: [TerminalSummary] {
        let base = store.terminalStore.summaries.isEmpty ? store.standaloneTerminalRows : store.terminalStore.summaries
        let paneOwned = store.terminalStore.paneOwnedTerminalIds
        return base.filter { $0.id != store.selectedTerminalId && !paneOwned.contains($0.id) }
    }

    private var splitPickerMenu: some View {
        let candidates = allTerminalCandidates
        return Menu {
            if !candidates.isEmpty {
                Section("Show terminal in split") {
                    ForEach(candidates) { item in
                        Button {
                            Task { await store.openTerminalInSplit(item.id) }
                        } label: {
                            HStack {
                                Text("\(Self.programDisplayName(item.program)) · \(item.project) (\(item.branch))")
                                if item.id == resolvedTerminalId {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                }
                Divider()
            }
            Section("Start new in split (\(store.terminalStore.liveTerminalCount)/\(store.terminalStore.maxLiveTerminals) live)") {
                ForEach(availablePrograms, id: \.self) { prog in
                    Button("New \(Self.programDisplayName(prog))") {
                        Task {
                            await store.startTerminalForCurrentContext(
                                program: prog,
                                projectOverride: projectOverride,
                                threadKey: nil,
                                inSplitPane: true
                            )
                        }
                    }
                    .disabled(!store.terminalStore.canStartNewTerminal)
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(resolvedTerminalId == nil ? "Pick split" : Self.programDisplayName(resolvedProgram))
                    .font(.system(size: 10.5, weight: .medium))
                Image(systemName: "chevron.down")
                    .font(.system(size: 8, weight: .semibold))
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 7)
            .frame(height: 22)
            .toolrollHoverSurface(cornerRadius: 4)
            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(ToolrollPalette.inputLine, lineWidth: 1))
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
    }

    private var terminalActionsMenu: some View {
        Menu {
            Section("Start terminal (\(store.terminalStore.liveTerminalCount)/\(store.terminalStore.maxLiveTerminals) live)") {
                ForEach(availablePrograms, id: \.self) { prog in
                    Button("Start \(Self.programDisplayName(prog))") {
                        Task {
                            await store.startTerminalForCurrentContext(
                                program: prog,
                                projectOverride: projectOverride,
                                threadKey: threadKey,
                                inSplitPane: isSplitSecondary
                            )
                        }
                    }
                    .disabled(!store.terminalStore.canStartNewTerminal)
                }
            }
            if let tid = resolvedTerminalId {
                Divider()
                if isLiveAndAttached {
                    Button("Detach") {
                        store.detachTerminal(id: tid)
                    }
                } else if !isEnded {
                    Button("Reattach") {
                        Task { await store.reattachTerminal(id: tid, makeActive: !isSplitSecondary) }
                    }
                }
                if !isEnded {
                    Button("Close Terminal", role: .destructive) {
                        Task { await store.closeTerminal(id: tid) }
                    }
                } else {
                    Button("Remove Terminal", role: .destructive) {
                        Task { await store.removeTerminal(id: tid) }
                    }
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)
                .frame(width: 24, height: 22)
                .contentShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .toolrollHoverSurface(cornerRadius: 4)
        .help("Terminal actions")
        .accessibilityLabel("Terminal actions")
    }

    private var leaseTone: TaskStatusTone {
        if isEnded { return .unknown }
        guard let session else {
            return summary == nil ? .unknown : .running
        }
        switch session.connectionState {
        case .idle, .detached: return summary == nil ? .unknown : .running
        case .connecting: return .running
        case .connected: return session.isControlling ? .finished : .running
        case .exited: return .unknown
        case .disconnected: return .failed
        }
    }

    private var leaseSummary: String {
        let name = Self.programDisplayName(resolvedProgram)
        let compact = store.isTerminalSplitOpen || !inMainPane
        let suffix = (compact || resolvedBranch.isEmpty) ? "" : " · \(resolvedBranch)"
        if let session {
            switch session.connectionState {
            case .idle, .detached:
                return resolvedTerminalId == nil ? "No terminal" : "\(name)\(suffix) · Detached"
            case .connecting:
                return "\(name) · Connecting…"
            case .exited(let code, _):
                return "\(name) · Exited (\(code.map(String.init) ?? "0"))"
            case .disconnected:
                return "\(name) · Offline"
            case .connected:
                if session.isControlling {
                    let obs = session.otherViewersCount
                    return obs > 0 ? "\(name)\(suffix) · \(obs) observing" : "\(name)\(suffix)"
                }
                if let ctrl = session.controller, !ctrl.isEmpty {
                    return "\(name)\(suffix) · @\(ctrl)"
                }
                return "\(name)\(suffix) · Observing"
            }
        }
        if let summary {
            if summary.endedAt != nil {
                let code = summary.exit?.code.map(String.init) ?? "0"
                return "\(name) · Exited (\(code))"
            }
            return "\(name)\(suffix) · Detached"
        }
        return "No terminal"
    }

    private func terminalCanvas(_ session: LiveTerminalSession) -> some View {
        TerminalSurfaceHostView(
            session: session,
            autoFocus: !isSplitSecondary && isFocused,
            isFocused: isFocused,
            onActivate: onActivate
        )
            .id(session.terminalId ?? "terminal-surface")
    }

    private var detachedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "terminal")
                .font(.system(size: 22))
                .foregroundStyle(ToolrollPalette.muted)

            if let tid = resolvedTerminalId, !isEnded {
                Text("\(Self.programDisplayName(resolvedProgram)) is detached")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Text("Still running on your console. Reattach to resume live output.")
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 300)
                HStack(spacing: 8) {
                    Button("Reattach") {
                        Task { await store.reattachTerminal(id: tid, makeActive: !isSplitSecondary) }
                    }
                    .buttonStyle(KitButtonStyle(.primary))
                    Button("Close") {
                        Task { await store.closeTerminal(id: tid) }
                    }
                    .buttonStyle(KitButtonStyle(.ghost))
                }
            } else if let tid = resolvedTerminalId, isEnded {
                Text("\(Self.programDisplayName(resolvedProgram)) exited")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                HStack(spacing: 8) {
                    Button("Start \(Self.programDisplayName(resolvedProgram))") {
                        Task {
                            await store.startTerminalForCurrentContext(
                                program: resolvedProgram,
                                projectOverride: projectOverride,
                                threadKey: threadKey,
                                inSplitPane: isSplitSecondary
                            )
                        }
                    }
                    .buttonStyle(KitButtonStyle(.primary))
                    .disabled(!store.terminalStore.canStartNewTerminal)

                    Button("Remove") {
                        Task { await store.removeTerminal(id: tid) }
                    }
                    .buttonStyle(KitButtonStyle(.ghost))
                }
            } else {
                Text(isSplitSecondary ? "Pick or start a split terminal" : "Start a live terminal")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Text("Runs outside the agent sandbox with your Mac's permissions. \(store.terminalStore.liveTerminalCount) of \(store.terminalStore.maxLiveTerminals) live.")
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.muted)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 320)

                if isSplitSecondary {
                    let otherRunning = allTerminalCandidates.filter { $0.endedAt == nil }
                    if !otherRunning.isEmpty {
                        HStack(spacing: 8) {
                            ForEach(otherRunning.prefix(3)) { item in
                                Button("Attach \(Self.programDisplayName(item.program))") {
                                    Task { await store.openTerminalInSplit(item.id) }
                                }
                                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                            }
                        }
                    }
                }

                HStack(spacing: 8) {
                    Button("Shell") {
                        Task {
                            await store.startTerminalForCurrentContext(
                                program: "shell",
                                projectOverride: projectOverride,
                                threadKey: threadKey,
                                inSplitPane: isSplitSecondary
                            )
                        }
                    }
                    .buttonStyle(KitButtonStyle(.primary))
                    .disabled(!store.terminalStore.canStartNewTerminal)

                    Button("Claude") {
                        Task {
                            await store.startTerminalForCurrentContext(
                                program: "claude",
                                projectOverride: projectOverride,
                                threadKey: threadKey,
                                inSplitPane: isSplitSecondary
                            )
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost))
                    .disabled(!store.terminalStore.canStartNewTerminal)

                    Button("Codex") {
                        Task {
                            await store.startTerminalForCurrentContext(
                                program: "codex",
                                projectOverride: projectOverride,
                                threadKey: threadKey,
                                inSplitPane: isSplitSecondary
                            )
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost))
                    .disabled(!store.terminalStore.canStartNewTerminal)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(20)
        .background(ToolrollPalette.terminal.terminalBackground)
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
                                        .foregroundStyle(ToolrollPalette.muted.opacity(0.8))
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
                        if store.leadChat.busy {
                            KineticThinkingRow(
                                provider: "lead",
                                label: "\(store.leadChat.leadName) is thinking…"
                            )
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
                if let problem = draft.problem {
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
