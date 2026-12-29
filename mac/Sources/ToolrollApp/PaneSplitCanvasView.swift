import SwiftUI
import UniformTypeIdentifiers
import ToolrollCore
import ToolrollSharedUI

struct PaneSplitCanvasView<PrimaryContent: View>: View {
    static var paneGap: CGFloat { 8 }

    @Bindable var store: WorkbenchStore
    @ViewBuilder let primaryContent: () -> PrimaryContent

    private var usesTerminalFlushLayout: Bool {
        guard store.paneWorkspace.zoomedPane == nil else {
            if case .terminal = store.paneWorkspace.zoomedPane?.content { return true }
            return store.paneWorkspace.zoomedPane?.content == .activeWork && store.showingStandaloneTerminal
        }
        return store.paneWorkspace.allLeaves.allSatisfy { pane in
            if case .terminal = pane.content { return true }
            return pane.content == .activeWork && store.showingStandaloneTerminal
        }
    }

    @Environment(\.displayScale) private var scale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState private var drag: (id: UUID, distance: CGFloat)?
    @State private var secondary = WorkbenchPane(content: .terminal(program: "shell", project: nil))

    private var root: PaneNode {
        let workspace = store.paneWorkspace
        let root = workspace.zoomedPane.map(PaneNode.leaf) ?? workspace.root
        guard store.isTerminalSplitOpen, store.selectedTerminalId != nil,
              let primary = root.leaves.first(where: { $0.content == .activeWork }) else { return root }
        return root.splitting(targetId: primary.id, axis: .horizontal, with: secondary, splitId: primary.id)
    }

    private var animation: Animation? {
        reduceMotion || WorkspaceThemeEngine.shared.reducedMotion
            ? nil : .spring(duration: DesignTokens.motionQuick, bounce: 0)
    }

    var body: some View {
        let tree = root
        let flush = usesTerminalFlushLayout
        VStack(spacing: 0) {
            TerminalTabs(store: store, panes: tree.leaves, secondary: secondary.id)
            GeometryReader { geo in
                let gap = flush ? 1 / scale : Self.paneGap
                let saved = PaneLayout(root: tree, size: geo.size, gap: gap, ratios: store.paneRatios)
                let layout = preview(saved, tree: tree, size: geo.size, gap: gap)
                ZStack(alignment: .topLeading) {
                    ForEach(tree.leaves) { pane in
                        let rect = layout.frames[pane.id] ?? .zero
                        paneCard(for: pane)
                            .frame(width: rect.width, height: rect.height)
                            .clipped()
                            .offset(x: rect.minX, y: rect.minY)
                            .transition(.opacity)
                    }
                    ForEach(layout.dividers) { divider in
                        let start = saved.dividers.first { $0.id == divider.id } ?? divider
                        handle(start, frame: divider.frame, flush: flush)
                    }
                }
                .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
                .focusedSceneValue(\.paneSizing, commands(layout))
            }
        }
        .padding(flush ? EdgeInsets() : EdgeInsets(top: 6, leading: 4, bottom: 10, trailing: 10))
        .background(ToolrollPalette.ground)
        .animation(animation, value: tree)
    }

    private func preview(_ saved: PaneLayout, tree: PaneNode, size: CGSize, gap: CGFloat) -> PaneLayout {
        guard let drag, let divider = saved.dividers.first(where: { $0.id == drag.id }) else { return saved }
        var ratios = store.paneRatios
        ratios[divider.id] = divider.ratio(moving: drag.distance)
        return PaneLayout(root: tree, size: size, gap: gap, ratios: ratios)
    }

    private func handle(_ divider: PaneLayout.Divider, frame: CGRect, flush: Bool) -> some View {
        let horizontal = divider.axis == .horizontal
        let resizing = drag?.id == divider.id
        return PaneHandle(horizontal: horizontal, resizing: resizing, flush: flush, scale: scale)
            .frame(width: horizontal ? 9 : frame.width, height: horizontal ? frame.height : 9)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .updating($drag) { value, state, transaction in
                    transaction.animation = nil
                    state = (divider.id, horizontal ? value.translation.width : value.translation.height)
                }
                .onEnded { value in
                    let distance = horizontal ? value.translation.width : value.translation.height
                    store.paneRatios[divider.id] = divider.ratio(moving: distance)
                })
            .onTapGesture(count: 2) { withAnimation(animation) { store.paneRatios[divider.id] = nil } }
            .help("Drag to resize or double-click to balance")
            .accessibilityElement()
            .accessibilityLabel(horizontal ? "Column divider" : "Row divider")
            .accessibilityValue(divider.ratio(moving: 0).formatted(FloatingPointFormatStyle<CGFloat>.Percent().precision(.fractionLength(0))))
            .accessibilityAdjustableAction { direction in
                move(divider, by: direction == .increment ? 32 : -32)
            }
            .position(x: frame.midX, y: frame.midY)
    }

    private func move(_ divider: PaneLayout.Divider, by distance: CGFloat) {
        withAnimation(animation) { store.paneRatios[divider.id] = divider.ratio(moving: distance) }
    }

    private func commands(_ layout: PaneLayout) -> PaneSizing? {
        guard !layout.dividers.isEmpty else { return nil }
        let id = store.paneWorkspace.focusedPaneId
        return PaneSizing(horizontal: layout.nearestDivider(to: id, axis: .horizontal),
                          vertical: layout.nearestDivider(to: id, axis: .vertical),
                          move: move, equalize: { withAnimation(animation) { store.paneRatios.removeAll() } })
    }

    private func paneCard(for pane: WorkbenchPane) -> some View {
        let second = pane.id == secondary.id
        let target = second ? store.paneWorkspace.allLeaves.first { $0.content == .activeWork }?.id : nil
        return TerminalDropTarget(store: store, target: target ?? pane.id) {
            if second {
                StandaloneTerminalThreadView(store: store, terminalId: store.selectedTerminalId, isSplitSecondary: true)
            } else if case .terminal = pane.content {
                paneBody(for: pane, isFocused: pane.id == store.paneWorkspace.focusedPaneId)
            } else if pane.content == .activeWork && store.showingStandaloneTerminal {
                primaryContent()
            } else {
                framedPane(pane)
            }
        }
    }

    private func framedPane(_ pane: WorkbenchPane) -> some View {
        let isFocused = store.paneWorkspace.focusedPaneId == pane.id
        let isZoomed = store.paneWorkspace.zoomedPaneId == pane.id
        let header = paneHeaderInfo(for: pane)
        return ThreadPaneCard(
            symbol: header.symbol,
            name: header.name,
            folder: header.folder,
            isFocused: isFocused,
            isZoomed: isZoomed,
            canClose: store.paneWorkspace.canClose(paneId: pane.id),
            onFocus: { store.focusPane(id: pane.id) },
            onSplitRight: { store.splitPane(id: pane.id, axis: .horizontal) },
            onSplitDown: { store.splitPane(id: pane.id, axis: .vertical) },
            onToggleZoom: store.paneWorkspace.isSplit ? { store.toggleZoomPane(id: pane.id) } : nil,
            onClose: { store.closePane(id: pane.id) }
        ) {
            paneBody(for: pane, isFocused: isFocused)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private func paneBody(for pane: WorkbenchPane, isFocused: Bool) -> some View {
        switch pane.content {
        case .activeWork:
            primaryContent()
        case .terminal:
            LiveTerminalPaneView(
                store: store,
                session: store.paneTerminalSession(for: pane),
                summary: store.paneTerminalSummary(for: pane),
                inMainPane: true,
                projectOverride: store.paneTerminalProject(pane),
                threadKey: TerminalSessionStore.paneThreadKey(pane.id),
                paneId: pane.id,
                isFocused: isFocused,
                onActivate: { store.focusPane(id: pane.id) }
            )

        case .artifact:
            ArtifactPaneView(store: store, embeddedInCard: true)
        case .cliThread(let threadId):
            if let thread = store.localCliThreads.first(where: { $0.id == threadId }) {
                LocalCliThreadView(store: store, thread: thread, isFocused: isFocused, embeddedInCard: true)
            } else {
                ContentUnavailableView("Session unavailable", systemImage: "terminal")
            }
        case .agentChat(let threadId):
            if threadId == store.selectedChatThreadId {
                ContentUnavailableView("Open in the main pane", systemImage: "bubble.left")
            } else if let thread = store.chatThreads.first(where: { $0.id == threadId }) {
                AgentChatView(store: store, thread: thread, paneFocused: isFocused)
                    .id(thread.id)
                    .id(store.accountMark)
            } else {
                ContentUnavailableView("Chat unavailable", systemImage: "bubble.left")
            }
        }
    }

    private func paneHeaderInfo(for pane: WorkbenchPane) -> (symbol: String, name: String, folder: String?) {
        let fallbackFolder = store.selectedChatThread?.projectName ?? store.activeProject ?? store.selectedProject ?? store.selectedRow?.project
        switch pane.content {
        case .activeWork:
            if let chat = store.selectedChatThread {
                return (providerSymbol(chat.provider.rawValue), chat.agentName, chat.projectName)
            }
            if store.taskViewMode == .terminal {
                return ("terminal", "Terminal", store.selectedRow?.project ?? fallbackFolder)
            }
            if let row = store.selectedRow {
                return ("checklist", row.title, row.project ?? fallbackFolder)
            }
            return ("checklist", "Work", fallbackFolder)
        case .terminal(_, let project):
            return (pane.content.defaultSymbol, pane.content.defaultName, project ?? fallbackFolder)
        case .artifact:
            let doc = store.openArtifacts.first(where: { $0.id == store.activeArtifactId }) ?? store.openArtifacts.first
            return ("doc.richtext", doc?.title ?? "Document", doc?.subtitle ?? fallbackFolder)
        case .cliThread(let threadId):
            if let thread = store.localCliThreads.first(where: { $0.id == threadId }) {
                let folder = thread.projectPath.map { ComposerAttachmentStore.abbreviateHomePath($0) } ?? thread.projectName
                return (providerSymbol(thread.provider.rawValue), thread.provider.displayName, folder)
            }
            return ("terminal", "Local Session", fallbackFolder)
        case .agentChat(let threadId):
            if let chat = store.chatThreads.first(where: { $0.id == threadId }) {
                return (providerSymbol(chat.provider.rawValue), chat.agentName, chat.projectName)
            }
            return ("bubble.left.and.bubble.right", "Direct Chat", fallbackFolder)
        }
    }

    private func providerSymbol(_ provider: String) -> String {
        switch provider.lowercased() {
        case let p where p.contains("claude"): "sparkles"
        case let p where p.contains("codex"), let p where p.contains("openai"): "cpu"
        case let p where p.contains("gemini"): "wand.and.stars"
        default: "terminal"
        }
    }
}

private struct PaneHandle: View {
    let horizontal: Bool
    let resizing: Bool
    let flush: Bool
    let scale: CGFloat
    @State private var hovered = false

    var body: some View {
        let lit = resizing || hovered
        let thickness = lit ? 2 : 1 / scale
        ZStack {
            Color.clear
            Rectangle()
                .fill(lit ? ToolrollPalette.tint : flush ? ToolrollPalette.line : .clear)
                .frame(width: horizontal ? thickness : nil, height: horizontal ? nil : thickness)
        }
        .contentShape(Rectangle())
        .onHover { inside in
            hovered = inside
            if inside { (horizontal ? NSCursor.resizeLeftRight : NSCursor.resizeUpDown).set() }
            else { NSCursor.arrow.set() }
        }
    }
}

private struct PaneSizing: FocusedValueKey {
    typealias Value = PaneSizing
    let horizontal: PaneLayout.Divider?
    let vertical: PaneLayout.Divider?
    let move: @MainActor (PaneLayout.Divider, CGFloat) -> Void
    let equalize: @MainActor () -> Void
}

private extension FocusedValues {
    var paneSizing: PaneSizing? {
        get { self[PaneSizing.self] }
        set { self[PaneSizing.self] = newValue }
    }
}

struct PaneResizeMenu: View {
    @FocusedValue(\.paneSizing) private var sizing

    var body: some View {
        Menu("Resize panes") {
            step("Move divider left", .leftArrow, sizing?.horizontal, -32)
            step("Move divider right", .rightArrow, sizing?.horizontal, 32)
            step("Move divider up", .upArrow, sizing?.vertical, -32)
            step("Move divider down", .downArrow, sizing?.vertical, 32)
            Divider()
            Button("Equalize splits") { sizing?.equalize() }
                .keyboardShortcut("=", modifiers: [.control, .option, .command])
        }
        .disabled(sizing == nil)
    }

    private func step(_ title: String, _ key: KeyEquivalent, _ divider: PaneLayout.Divider?, _ by: CGFloat) -> some View {
        Button(title) {
            if let divider { sizing?.move(divider, by) }
        }
        .keyboardShortcut(key, modifiers: [.control, .option, .command])
        .disabled(divider == nil || divider?.ratio(moving: by) == divider?.ratio(moving: 0))
    }
}

struct TerminalDrag: Codable, Transferable {
    let scope: UUID
    let id: String
    let pane: UUID?

    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: UTType(exportedAs: "app.toolroll.terminal-session"))
            .visibility(.ownProcess)
    }
}

struct TerminalDropTarget<Content: View>: View {
    let store: WorkbenchStore
    let target: UUID
    @ViewBuilder var content: () -> Content
    @State private var targeted = false
    @State private var size = CGSize.zero

    var body: some View {
        content()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
            .overlay {
                if targeted {
                    VStack(spacing: 4) {
                        hint("Right", symbol: "rectangle.split.2x1")
                        hint("Below", symbol: "rectangle.split.1x2").frame(height: size.height / 3)
                    }
                    .allowsHitTesting(false)
                }
            }
            .dropDestination(for: TerminalDrag.self) { items, point in
                guard items.count == 1, let item = items.first, item.scope == store.terminalDragScope,
                      size.height > 0 else { return false }
                return store.moveTerminal(item.id, from: item.pane, beside: target,
                                          axis: point.y >= size.height * 2 / 3 ? .vertical : .horizontal)
            } isTargeted: { targeted = $0 }
    }

    private func hint(_ title: String, symbol: String) -> some View {
        Label(title, systemImage: symbol).font(.headline)
            .padding(8).background(ToolrollPalette.paper, in: Capsule())
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(ToolrollPalette.tintSoft)
    }
}

struct TerminalPaneMenu: View {
    let store: WorkbenchStore
    let id: String
    var pane: UUID? = nil

    var body: some View {
        let target = pane == nil ? store.paneWorkspace.focusedPaneId :
            store.paneWorkspace.allLeaves.first(where: { $0.content == .activeWork })?.id
        if let target {
            Menu("Open in pane") {
                Button("Right", systemImage: "rectangle.split.2x1") {
                    store.moveTerminal(id, from: pane, beside: target, axis: .horizontal)
                }
                Button("Below", systemImage: "rectangle.split.1x2") {
                    store.moveTerminal(id, from: pane, beside: target, axis: .vertical)
                }
            }
        }
    }
}
