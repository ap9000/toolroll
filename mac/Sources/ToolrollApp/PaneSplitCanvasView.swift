import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct PaneSplitCanvasView<PrimaryContent: View>: View {
    static var paneGap: CGFloat { 6 }

    @Bindable var store: WorkbenchStore
    @ViewBuilder let primaryContent: () -> PrimaryContent

    var body: some View {
        Group {
            if let zoomed = store.paneWorkspace.zoomedPane {
                paneCard(for: zoomed)
            } else {
                nodeView(store.paneWorkspace.root)
            }
        }
        .padding(Self.paneGap)
        .background(ToolrollPalette.ground)
    }

    private func nodeView(_ node: PaneNode) -> AnyView {
        switch node {
        case .leaf(let pane):
            return AnyView(paneCard(for: pane))
        case .split(_, let axis, let first, let second):
            if axis == .horizontal {
                return AnyView(
                    HStack(spacing: Self.paneGap) {
                        nodeView(first)
                        nodeView(second)
                    }
                )
            } else {
                return AnyView(
                    VStack(spacing: Self.paneGap) {
                        nodeView(first)
                        nodeView(second)
                    }
                )
            }
        }
    }

    private func paneCard(for pane: WorkbenchPane) -> some View {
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
                embeddedInCard: true,
                isFocused: isFocused,
                onActivate: { store.focusPane(id: pane.id) }
            )
            .task(id: pane.id) { await store.startPaneTerminal(paneId: pane.id) }
        case .artifact:
            ArtifactPaneView(store: store, embeddedInCard: true)
        case .cliThread(let threadId):
            if let thread = store.localCliThreads.first(where: { $0.id == threadId }) {
                LocalCliThreadView(store: store, thread: thread, isFocused: isFocused, embeddedInCard: true)
            } else {
                ContentUnavailableView("Session unavailable", systemImage: "terminal")
            }
        case .agentChat(let threadId):
            if let thread = store.chatThreads.first(where: { $0.id == threadId }) {
                AgentChatView(store: store, thread: thread, paneFocused: isFocused)
                    .id(thread.id)
            } else {
                primaryContent()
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
