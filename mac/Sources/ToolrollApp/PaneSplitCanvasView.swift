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

    var body: some View {
        Group {
            if let zoomed = store.paneWorkspace.zoomedPane {
                paneCard(for: zoomed)
            } else {
                nodeView(store.paneWorkspace.root)
            }
        }
        .padding(usesTerminalFlushLayout ? EdgeInsets() : EdgeInsets(top: 6, leading: 4, bottom: 10, trailing: 10))
        .background(ToolrollPalette.ground)
    }

    private func nodeView(_ node: PaneNode) -> AnyView {
        switch node {
        case .leaf(let pane):
            return AnyView(paneCard(for: pane))
        case .split(_, let axis, let first, let second):
            let flush = usesTerminalFlushLayout
            if axis == .horizontal {
                return AnyView(
                    HStack(spacing: flush ? 0 : Self.paneGap) {
                        nodeView(first)
                        if flush { HairlineDivider(vertical: true) }
                        nodeView(second)
                    }
                )
            } else {
                return AnyView(
                    VStack(spacing: flush ? 0 : Self.paneGap) {
                        nodeView(first)
                        if flush { HairlineDivider() }
                        nodeView(second)
                    }
                )
            }
        }
    }

    private func paneCard(for pane: WorkbenchPane) -> some View {
        TerminalDropTarget(store: store, target: pane.id) {
            if case .terminal = pane.content {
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
