import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct StandaloneTerminalThreadView: View {
    @Bindable var store: WorkbenchStore
    let terminalId: String?
    var isSplitSecondary = false

    var body: some View {
        let primarySession = terminalId.flatMap { store.terminalStore.session(for: $0) }
        let primarySummary = store.terminalSummary(forId: terminalId)

        VStack(spacing: 0) {
            if !isSplitSecondary, let notice = store.notice {
                HStack(alignment: .top, spacing: 8) {
                    Text(notice.message)
                        .font(.system(size: 12))
                        .foregroundStyle(notice.kind == .refusal ? ToolrollPalette.danger : ToolrollPalette.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Button {
                        store.notice = nil
                    } label: {
                        Image(systemName: "xmark")
                            .foregroundStyle(ToolrollPalette.muted)
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(ToolrollPalette.raised)
                HairlineDivider()
            }

            LiveTerminalPaneView(
                store: store,
                session: isSplitSecondary ? store.terminalStore.splitSession : primarySession,
                summary: isSplitSecondary ? store.terminalSummary(forId: store.terminalStore.splitTerminalId) : primarySummary,
                inMainPane: true,
                isSplitSecondary: isSplitSecondary,
                projectOverride: store.terminalDraftProject ?? primarySummary?.repo ?? primarySession?.project,
                onCloseSplit: isSplitSecondary ? { store.closeTerminalSplit() } : nil
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(ToolrollPalette.ground)
    }
}

struct TerminalTitleDetail: View {
    let session: LiveTerminalSession?
    let project: String?
    let ended: Bool
    @State private var status: TerminalSurfaceStatus?

    var body: some View {
        HStack(spacing: DesignTokens.spaceSm) {
            if let path = status?.directoryLabel ?? project, !path.isEmpty {
                Text(verbatim: path.split(separator: "/").last.map(String.init) ?? "/")
                    .truncationMode(.middle)
                    .help(path)
            }
            if !ended, let code = status?.lastExitCode, code != 0 {
                Text("Exit \(code)")
                    .monospacedDigit()
                    .fixedSize()
                    .help("Last command failed")
                    .accessibilityLabel("Last command failed with exit code \(code)")
            }
        }
        .font(DesignTokens.typeCallout)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .onChange(of: session?.lastAttachedAt, initial: true) { _, _ in
            status = session?.currentSurface.terminalStatus
        }
    }
}

struct TerminalTabs: View {
    let store: WorkbenchStore
    let panes: [WorkbenchPane]
    let secondary: UUID

    private struct Tab: Identifiable {
        let id: String
        let pane: UUID?
        let title: String
    }

    private var tabs: [Tab] {
        var result: [Tab] = []
        func append(_ id: String?, pane: UUID?) {
            guard let id, !result.contains(where: { $0.id == id }) else { return }
            let session = store.terminalStore.session(for: id)
            let summary = store.terminalSummary(forId: id)
            let program = LiveTerminalPaneView.programDisplayName(session?.program ?? summary?.program ?? "shell")
            let project = summary?.project ?? session?.project ?? ""
            let name = project.isEmpty ? program : "\(program) · \(project)"
            result.append(Tab(id: id, pane: pane, title: name))
        }
        for pane in panes {
            if pane.id == secondary {
                append(store.terminalStore.splitTerminalId, pane: pane.id)
            } else if pane.content == .activeWork, let selected = store.selectedTerminalId {
                let visible = store.visibleTerminalIds
                for item in store.standaloneTerminalRows {
                    if item.id == selected {
                        append(selected, pane: pane.id)
                    } else if item.endedAt == nil, !visible.contains(item.id) {
                        append(item.id, pane: nil)
                    }
                }
                append(selected, pane: pane.id)
            } else if case .terminal = pane.content {
                append(store.paneTerminalSession(for: pane)?.terminalId, pane: pane.id)
            }
        }
        return result
    }

    var body: some View {
        let items = tabs
        if items.count > 1 {
            let active = store.commandTerminalSession?.terminalId
            ScrollViewReader { scroll in
                ScrollView(.horizontal) {
                    HStack(spacing: DesignTokens.spaceXs) {
                        ForEach(items) { item in
                            let peers = items.filter { $0.title == item.title }
                            let number = (peers.firstIndex { $0.id == item.id } ?? 0) + 1
                            let title = peers.count > 1 ? "\(item.title) · \(number)" : item.title
                            TerminalTab(title: title, session: store.terminalStore.session(for: item.id),
                                        selected: active == item.id) {
                                if let pane = item.pane {
                                    store.secondaryTerminalFocused = pane == secondary
                                    if pane == secondary, let primary = panes.first(where: { $0.content == .activeWork }) {
                                        store.focusPane(id: primary.id)
                                    } else {
                                        store.focusPane(id: pane)
                                    }
                                } else {
                                    Task { await store.selectTerminalThread(item.id) }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, DesignTokens.spaceSm)
                }
                .scrollIndicators(.hidden)
                .onChange(of: active, initial: true) { _, id in
                    if let id { scroll.scrollTo(id) }
                }
            }
            .frame(height: DesignTokens.targetDesktop)
        }
    }
}

private struct TerminalTab: View {
    let title: String
    let session: LiveTerminalSession?
    let selected: Bool
    let open: () -> Void
    @State private var status: TerminalSurfaceStatus?
    @State private var seen = 0

    var body: some View {
        let count = status?.bellCount ?? 0
        let unread = !selected && count > seen
        Button(action: open) {
            HStack(spacing: DesignTokens.spaceXs) {
                Circle().fill(ToolrollPalette.tint)
                    .frame(width: 6, height: 6)
                    .opacity(unread ? 1 : 0)
                    .accessibilityHidden(true)
                Text(verbatim: title).lineLimit(1).truncationMode(.middle)
            }
            .font(DesignTokens.typeCallout)
            .foregroundStyle(selected ? .primary : .secondary)
            .padding(.leading, DesignTokens.spaceXs)
            .padding(.trailing, DesignTokens.spaceMd)
            .frame(maxWidth: 220, minHeight: 28)
            .background(selected ? ToolrollPalette.paper : .clear, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityValue(unread ? "Bell" : "")
        .help(title)
        .onChange(of: session?.lastAttachedAt, initial: true) { _, _ in
            status = session?.currentSurface.terminalStatus
            seen = 0
        }
        .onChange(of: selected) { _, _ in seen = count }
        .onChange(of: count) { _, value in
            if selected || value == 0 { seen = value }
        }
    }
}
