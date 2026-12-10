import AppKit
import SwiftUI
import ToolrollCore
import ToolrollShared

public struct RoadmapWorkspaceView: View {
    @ObservedObject public var controller: RoadmapController
    public var onSelectItem: ((String) -> Void)?
    public var onToggleInspector: (() -> Void)?
    public var onOpenCommandPalette: (() -> Void)?
    public var onOpenTask: ((String) -> Void)?

    @State private var searchDraft: String = ""
    @State private var collapsedGroups: Set<String> = []
    @State private var dropTargetGroupId: String?
    @FocusState private var searchFocused: Bool

    public init(
        controller: RoadmapController,
        onSelectItem: ((String) -> Void)? = nil,
        onToggleInspector: (() -> Void)? = nil,
        onOpenCommandPalette: (() -> Void)? = nil,
        onOpenTask: ((String) -> Void)? = nil
    ) {
        self.controller = controller
        self.onSelectItem = onSelectItem
        self.onToggleInspector = onToggleInspector
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenTask = onOpenTask
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider().overlay(RoadmapSignal.line)

            if let views = controller.viewsMeta?.views, !views.isEmpty {
                savedViewsBar(views)
                Divider().overlay(RoadmapSignal.line)
            }

            toolbar
            if !controller.activeFilterChips.isEmpty {
                activeFilterChipsBar
            }
            if let status = controller.statusLine {
                inlineStatusBar(status)
            }
            if let err = controller.errorBanner {
                inlineErrorBanner(err)
            }

            Divider().overlay(RoadmapSignal.line)

            ZStack(alignment: .bottom) {
                if controller.layout == .board {
                    boardContent
                } else {
                    listContent
                }

                if !controller.selectedIds.isEmpty && (controller.board?.canEdit ?? false) {
                    bulkActionBar
                        .padding(.bottom, 12)
                }

                if let peek = controller.peekCard {
                    peekOverlay(peek)
                        .padding(16)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(RoadmapSignal.paper)
        .background(
            RoadmapKeyMonitorView(
                onKey: { input in
                    handleMonitoredKey(input)
                },
                onUndo: { controller.undoCoordinator.undo() },
                onRedo: { controller.undoCoordinator.redo() }
            )
            .frame(width: 0, height: 0)
        )
        .onAppear {
            searchDraft = controller.query.q ?? ""
            if controller.board == nil {
                Task { await controller.reloadBoard(alsoLoadViews: true) }
            }
        }
        .onChange(of: controller.searchFocusToken) { _, _ in
            searchFocused = true
        }
        .onChange(of: controller.inspectorToggleToken) { _, _ in
            onToggleInspector?()
        }
        .onChange(of: controller.inspectorRevealToken) { _, _ in
            if let id = controller.selectedItemId ?? controller.focusedItemId {
                onSelectItem?(id)
            }
        }
        .onChange(of: controller.commandMenuToken) { _, _ in
            onOpenCommandPalette?()
        }
        .sheet(isPresented: $controller.showCreateSheet) {
            RoadmapCreateSheet(controller: controller)
        }
        .sheet(isPresented: Binding(
            get: { controller.promoteItemId != nil },
            set: { if !$0 { controller.promoteItemId = nil } }
        )) {
            RoadmapPromoteSheet(controller: controller, onOpenTask: onOpenTask)
        }
        .popover(item: $controller.activeQuickAction) { prompt in
            RoadmapQuickActionPopover(controller: controller, prompt: prompt)
        }
        .popover(isPresented: $controller.showShortcutsHelp) {
            RoadmapShortcutsHelpPopover()
        }
    }

    private func handleMonitoredKey(_ input: RoadmapKeyInput) -> Bool {
        if controller.showCreateSheet || controller.promoteItemId != nil {
            return false
        }
        let res = controller.handleKey(input)
        switch res {
        case .unhandled:
            return false
        case .action(.open):
            if let id = controller.focusedItemId {
                onSelectItem?(id)
            }
            return true
        default:
            return true
        }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            Text(controller.board?.board.name ?? "Roadmap")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(RoadmapSignal.ink)

            if let total = controller.board?.totalCount {
                Text("\(total) \(total == 1 ? "item" : "items")")
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(RoadmapSignal.muted)
            }

            if let boards = controller.viewsMeta?.boards, boards.count > 1 {
                Picker("Board", selection: Binding(
                    get: { controller.query.boardId },
                    set: { nextBoard in
                        var q = RoadmapBoardQuery(boardId: nextBoard)
                        q.groupBy = controller.query.groupBy
                        q.sort = controller.query.sort
                        Task {
                            await controller.applyQuery(q, recordFilterHistory: false)
                            await controller.reloadBoard(alsoLoadViews: true)
                        }
                    }
                )) {
                    ForEach(boards, id: \.id) { b in
                        Text(b.name).tag(b.id)
                    }
                }
                .labelsHidden()
                .frame(maxWidth: 160)
            }

            Spacer()

            Button {
                controller.showShortcutsHelp.toggle()
            } label: {
                Text("?")
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
            }
            .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
            .help("Keyboard shortcuts (?)")

            Button {
                Task { await controller.reloadBoard(alsoLoadViews: true) }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 11))
            }
            .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
            .help("Refresh roadmap")

            if controller.board?.canEdit ?? false {
                Button {
                    controller.createDefaultColumnId = controller.board?.columns.first?.id ?? "inbox"
                    controller.showCreateSheet = true
                } label: {
                    Label("New item", systemImage: "plus")
                }
                .buttonStyle(RoadmapButtonStyle(.primary, compact: false))
                .accessibilityIdentifier("roadmap-new-item-button")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func savedViewsBar(_ views: [RoadmapSavedView]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button("All items") {
                    Task { await controller.selectSavedView(nil) }
                }
                .buttonStyle(RoadmapButtonStyle(controller.activeViewId == nil ? .outline : .ghost, compact: true))

                ForEach(views, id: \.id) { view in
                    Button(view.name) {
                        Task { await controller.selectSavedView(view) }
                    }
                    .buttonStyle(RoadmapButtonStyle(controller.activeViewId == view.id ? .outline : .ghost, compact: true))
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
        }
        .background(RoadmapSignal.ground)
    }

    private var toolbar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11))
                    .foregroundStyle(RoadmapSignal.muted)
                TextField("Search items… (/)", text: $searchDraft)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .foregroundStyle(RoadmapSignal.ink)
                    .focused($searchFocused)
                    .onSubmit {
                        var next = controller.query
                        let trimmed = searchDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        next.q = trimmed.isEmpty ? nil : trimmed
                        Task { await controller.applyQuery(next) }
                    }
                if !searchDraft.isEmpty {
                    Button {
                        searchDraft = ""
                        var next = controller.query
                        next.q = nil
                        Task { await controller.applyQuery(next) }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(RoadmapSignal.muted)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .frame(maxWidth: 240)
            .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(RoadmapSignal.line, lineWidth: 1))

            Button {
                controller.showFilterPopover.toggle()
            } label: {
                Label("Filter", systemImage: "line.3.horizontal.decrease")
            }
            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            .popover(isPresented: $controller.showFilterPopover) {
                RoadmapFilterPopover(controller: controller)
            }

            Spacer()

            Button("Display") {
                controller.showDisplayPopover.toggle()
            }
            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            .popover(isPresented: $controller.showDisplayPopover) {
                RoadmapDisplayPopover(controller: controller)
            }

            HStack(spacing: 2) {
                Button("Board") { controller.layout = .board }
                    .buttonStyle(RoadmapButtonStyle(controller.layout == .board ? .outline : .ghost, compact: true))
                Button("List") { controller.layout = .list }
                    .buttonStyle(RoadmapButtonStyle(controller.layout == .list ? .outline : .ghost, compact: true))
            }
            .padding(2)
            .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    private var activeFilterChipsBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(controller.activeFilterChips, id: \.key) { chip in
                    HStack(spacing: 4) {
                        Text(chip.label)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(RoadmapSignal.ink)
                        Button {
                            Task { await controller.removeFilterChip(chip.key) }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 8.5, weight: .bold))
                                .foregroundStyle(RoadmapSignal.muted)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove \(chip.label)")
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(RoadmapSignal.raised, in: Capsule())
                    .overlay(Capsule().strokeBorder(RoadmapSignal.line, lineWidth: 1))
                }
                Button("Clear all") {
                    Task { await controller.clearAllFilters() }
                }
                .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
        }
    }

    private func inlineStatusBar(_ message: String) -> some View {
        HStack(spacing: 8) {
            Text(message)
                .font(.system(size: 11.5))
                .foregroundStyle(RoadmapSignal.ink)
            Spacer()
            if controller.undoCoordinator.canUndo {
                Button("Undo (⌘Z)") {
                    controller.undoCoordinator.undo()
                }
                .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            }
            Button {
                controller.undoCoordinator.setStatus(nil)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(RoadmapSignal.muted)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss status")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(RoadmapSignal.ground)
    }

    private func inlineErrorBanner(_ error: String) -> some View {
        HStack(spacing: 8) {
            Text(error)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(RoadmapSignal.danger)
            Spacer()
            Button("Dismiss") { controller.errorBanner = nil }
                .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(RoadmapSignal.ground)
    }

    private var boardContent: some View {
        let groups = controller.displayGroups
        return Group {
            if groups.isEmpty && !controller.isLoading {
                emptyState
            } else {
                ScrollView([.horizontal, .vertical]) {
                    HStack(alignment: .top, spacing: 12) {
                        ForEach(groups) { group in
                            boardColumn(group)
                        }
                    }
                    .padding(16)
                }
            }
        }
    }

    private func boardColumn(_ group: RoadmapDisplayGroup) -> some View {
        let overWip = group.wipLimit.map { group.totalCount > $0 } ?? false
        let countText: String = {
            if let wip = group.wipLimit { return "\(group.totalCount) / \(wip)" }
            if group.shownCount < group.totalCount { return "\(group.shownCount) / \(group.totalCount)" }
            return "\(group.totalCount)"
        }()
        let isDropTarget = group.isColumn && dropTargetGroupId == group.id

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                if let role = group.role {
                    RoadmapColumnGlyph(role: role)
                }
                Text(group.name)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(RoadmapSignal.ink)
                    .lineLimit(1)
                Text(countText)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(overWip ? RoadmapSignal.danger : RoadmapSignal.muted)
                Spacer()
                if group.isColumn && (controller.board?.canEdit ?? false) {
                    Button {
                        controller.createDefaultColumnId = group.id
                        controller.showCreateSheet = true
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 11))
                            .foregroundStyle(RoadmapSignal.muted)
                    }
                    .buttonStyle(.plain)
                    .help("Add to \(group.name)")
                }
            }
            .padding(.horizontal, 4)

            if group.items.isEmpty {
                Text("No items in \(group.name)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(RoadmapSignal.muted)
                    .padding(.vertical, 12)
                    .padding(.horizontal, 6)
            } else {
                LazyVStack(spacing: 8) {
                    ForEach(group.items) { card in
                        boardCard(card, fallbackRole: group.role ?? "inbox")
                    }
                }
            }

            if group.hasMore {
                Button(controller.loadingGroupId == group.id ? "Loading…" : "Load more") {
                    Task { await controller.loadMore(group: group) }
                }
                .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                .disabled(controller.loadingGroupId == group.id)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.top, 4)
            }

            Spacer(minLength: 0)
        }
        .padding(10)
        .frame(width: 286, alignment: .topLeading)
        .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(isDropTarget ? RoadmapSignal.ink : RoadmapSignal.line, lineWidth: isDropTarget ? 1.5 : 1)
        )
        .dropDestination(for: String.self) { droppedIds, _ in
            guard group.isColumn, controller.board?.canEdit ?? false, let draggedId = droppedIds.first else {
                return false
            }
            Task { _ = await controller.moveItem(itemId: draggedId, toColumnId: group.id) }
            return true
        } isTargeted: { targeted in
            dropTargetGroupId = (targeted && group.isColumn) ? group.id : (dropTargetGroupId == group.id ? nil : dropTargetGroupId)
        }
    }

    private func boardCard(_ card: RoadmapCard, fallbackRole: String) -> some View {
        let isSelected = controller.selectedIds.contains(card.id)
        let isFocused = controller.activeTargetItemId == card.id
        let role = controller.board?.columns.first(where: { $0.id == card.columnId })?.role ?? fallbackRole
        let borderColor: Color = (card.needsYou || isFocused || isSelected) ? RoadmapSignal.ink : RoadmapSignal.line

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(card.id)
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(RoadmapSignal.muted)
                Spacer()
                if card.needsYou {
                    Text("Needs you")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(RoadmapSignal.inverseInk)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(RoadmapSignal.ink, in: Capsule())
                } else {
                    Text(roadmapActorText(card.actor))
                        .font(.system(size: 10.5))
                        .foregroundStyle(RoadmapSignal.muted)
                        .lineLimit(1)
                }
            }

            HStack(alignment: .top, spacing: 6) {
                RoadmapColumnGlyph(role: role)
                    .padding(.top, 2)
                Text(card.title)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(RoadmapSignal.ink)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }

            cardMetaChips(card)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(isSelected ? RoadmapSignal.selection : RoadmapSignal.paper, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(borderColor, lineWidth: card.needsYou || isFocused ? 1.2 : 1)
        )
        .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .onTapGesture {
            controller.focusedItemId = card.id
            Task {
                await controller.openItem(card.id)
                onSelectItem?(card.id)
            }
        }
        .draggable(card.id)
        .contextMenu {
            if controller.board?.canEdit ?? false {
                Menu("Move to") {
                    ForEach(controller.board?.columns ?? [], id: \.id) { col in
                        Button(col.name) {
                            Task { _ = await controller.moveItem(itemId: card.id, toColumnId: col.id) }
                        }
                    }
                }
                Button("Turn into task") {
                    Task { await controller.beginPromote(itemId: card.id) }
                }
                Button("Copy ID (\(card.id))") {
                    controller.copyHandler(card.id)
                    controller.undoCoordinator.setStatus("Copied \(card.id).")
                }
                Divider()
                Button("Archive") {
                    Task { _ = await controller.setArchived(itemId: card.id, archived: true) }
                }
            }
        }
    }

    @ViewBuilder
    private func cardMetaChips(_ card: RoadmapCard) -> some View {
        let hasAny = card.priority > 0 || card.projectName != nil || card.dueAt != nil || !card.labels.isEmpty || card.subItemsTotal > 0 || card.blockedByCount > 0 || !card.linkedTasks.isEmpty
        if hasAny {
            HStack(spacing: 5) {
                RoadmapPriorityBars(priority: card.priority)
                if let project = card.projectName {
                    pill(project)
                }
                if let due = card.dueAt {
                    pill(roadmapShortDate(due))
                }
                ForEach(card.labels.prefix(2), id: \.k) { lbl in
                    pill("\(lbl.k)=\(lbl.v)")
                }
                if card.extraLabelsCount > 0 {
                    pill("+\(card.extraLabelsCount)")
                }
                if card.subItemsTotal > 0 {
                    pill("\(card.subItemsDone)/\(card.subItemsTotal)")
                }
                if card.blockedByCount > 0 {
                    pill("Blocked (\(card.blockedByCount))", strong: true)
                }
                if let linked = card.linkedTasks.first {
                    pill(linked.statusWord, strong: linked.needsYou)
                }
            }
            .lineLimit(1)
        }
    }

    private func pill(_ text: String, strong: Bool = false) -> some View {
        Text(text)
            .font(.system(size: 10.5, weight: strong ? .semibold : .regular))
            .foregroundStyle(strong ? RoadmapSignal.inverseInk : RoadmapSignal.muted)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(strong ? RoadmapSignal.ink : RoadmapSignal.raised, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(strong ? Color.clear : RoadmapSignal.line, lineWidth: 1))
    }

    private var listContent: some View {
        let groups = controller.displayGroups
        return Group {
            if groups.isEmpty && !controller.isLoading {
                emptyState
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        ForEach(groups) { group in
                            let collapsed = collapsedGroups.contains(group.id)
                            VStack(alignment: .leading, spacing: 0) {
                                HStack(spacing: 8) {
                                    Button {
                                        if collapsed { collapsedGroups.remove(group.id) }
                                        else { collapsedGroups.insert(group.id) }
                                    } label: {
                                        Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundStyle(RoadmapSignal.muted)
                                            .frame(width: 16)
                                    }
                                    .buttonStyle(.plain)

                                    if let role = group.role {
                                        RoadmapColumnGlyph(role: role)
                                    }
                                    Text(group.name)
                                        .font(.system(size: 12.5, weight: .semibold))
                                        .foregroundStyle(RoadmapSignal.ink)
                                    Text("\(group.totalCount)")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(RoadmapSignal.muted)
                                    Spacer()
                                    if group.isColumn && (controller.board?.canEdit ?? false) {
                                        Button {
                                            controller.createDefaultColumnId = group.id
                                            controller.showCreateSheet = true
                                        } label: {
                                            Image(systemName: "plus")
                                                .font(.system(size: 11))
                                                .foregroundStyle(RoadmapSignal.muted)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(RoadmapSignal.ground)

                                if !collapsed {
                                    if group.items.isEmpty {
                                        Text("No items in \(group.name)")
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(RoadmapSignal.muted)
                                            .padding(12)
                                    } else {
                                        ForEach(group.items) { card in
                                            listRow(card, fallbackRole: group.role ?? "inbox")
                                            Divider().overlay(RoadmapSignal.line)
                                        }
                                    }
                                    if group.hasMore {
                                        HStack {
                                            Button(controller.loadingGroupId == group.id ? "Loading…" : "Load more") {
                                                Task { await controller.loadMore(group: group) }
                                            }
                                            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                                            .disabled(controller.loadingGroupId == group.id)
                                            Spacer()
                                        }
                                        .padding(10)
                                    }
                                }
                            }
                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(RoadmapSignal.line, lineWidth: 1))
                        }
                    }
                    .padding(16)
                }
            }
        }
    }

    private func listRow(_ card: RoadmapCard, fallbackRole: String) -> some View {
        let isSelected = controller.selectedIds.contains(card.id)
        let isFocused = controller.activeTargetItemId == card.id
        let role = controller.board?.columns.first(where: { $0.id == card.columnId })?.role ?? fallbackRole
        return HStack(spacing: 10) {
            if controller.board?.canEdit ?? false {
                Button {
                    controller.toggleSelect(card.id)
                } label: {
                    Image(systemName: isSelected ? "checkmark.square.fill" : "square")
                        .font(.system(size: 13))
                        .foregroundStyle(isSelected ? RoadmapSignal.ink : RoadmapSignal.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Select \(card.id)")
            }

            RoadmapPriorityBars(priority: card.priority)
                .frame(width: 14)

            Text(card.id)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(RoadmapSignal.muted)
                .frame(width: 48, alignment: .leading)

            RoadmapColumnGlyph(role: role)

            Text(card.title)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(RoadmapSignal.ink)
                .lineLimit(1)

            Spacer(minLength: 8)

            if card.needsYou {
                pill("Needs you", strong: true)
            }
            if let proj = card.projectName {
                pill(proj)
            }
            ForEach(card.labels.prefix(2), id: \.k) { lbl in
                pill("\(lbl.k)=\(lbl.v)")
            }
            if let due = card.dueAt {
                Text(roadmapShortDate(due))
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(RoadmapSignal.muted)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(isFocused ? RoadmapSignal.selection : RoadmapSignal.paper)
        .contentShape(Rectangle())
        .onTapGesture {
            controller.focusedItemId = card.id
            Task {
                await controller.openItem(card.id)
                onSelectItem?(card.id)
            }
        }
    }

    private var bulkActionBar: some View {
        HStack(spacing: 10) {
            Text("\(controller.selectedIds.count) selected")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(RoadmapSignal.ink)

            Menu("Move") {
                ForEach(controller.board?.columns ?? [], id: \.id) { col in
                    Button(col.name) {
                        Task { _ = await controller.runBulk(columnId: col.id) }
                    }
                }
            }
            .menuStyle(.borderlessButton)

            Menu("Priority") {
                ForEach([3, 2, 1, 0], id: \.self) { p in
                    Button(RoadmapController.priorityName(p)) {
                        Task { _ = await controller.runBulk(priority: p) }
                    }
                }
            }
            .menuStyle(.borderlessButton)

            Button("Archive") {
                Task { _ = await controller.runBulk(archive: true) }
            }
            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))

            Button("Clear") {
                controller.selectedIds.removeAll()
            }
            .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(RoadmapSignal.paper, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(RoadmapSignal.ink, lineWidth: 1))
        .shadow(color: Color.black.opacity(0.12), radius: 8, y: 2)
    }

    private func peekOverlay(_ card: RoadmapCard) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(card.id)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(RoadmapSignal.muted)
                Spacer()
                Button {
                    controller.peekCard = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                }
                .buttonStyle(.plain)
            }
            Text(card.title)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(RoadmapSignal.ink)
            cardMetaChips(card)
            HStack {
                Spacer()
                Button("Open (⏎)") {
                    Task {
                        await controller.openItem(card.id)
                        onSelectItem?(card.id)
                    }
                }
                .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            }
        }
        .padding(14)
        .frame(width: 320)
        .background(RoadmapSignal.paper, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(RoadmapSignal.line, lineWidth: 1))
        .shadow(color: Color.black.opacity(0.12), radius: 10, y: 2)
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            Text("No roadmap items yet")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(RoadmapSignal.ink)
            Text(controller.activeFilterChips.isEmpty
                 ? "Create an item to plan upcoming work across your projects."
                 : "Try clearing your filters to see all items.")
                .font(.system(size: 12))
                .foregroundStyle(RoadmapSignal.muted)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct RoadmapKeyMonitorView: NSViewRepresentable {
    let onKey: @MainActor (RoadmapKeyInput) -> Bool
    let onUndo: @MainActor () -> Bool
    let onRedo: @MainActor () -> Bool

    func makeNSView(context: Context) -> NSView {
        let view = NSView(frame: .zero)
        context.coordinator.install(in: view)
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.onKey = onKey
        context.coordinator.onUndo = onUndo
        context.coordinator.onRedo = onRedo
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.teardown()
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onKey: onKey, onUndo: onUndo, onRedo: onRedo)
    }

    @MainActor
    final class Coordinator {
        var onKey: @MainActor (RoadmapKeyInput) -> Bool
        var onUndo: @MainActor () -> Bool
        var onRedo: @MainActor () -> Bool
        private var monitor: Any?
        private weak var hostView: NSView?

        init(
            onKey: @escaping @MainActor (RoadmapKeyInput) -> Bool,
            onUndo: @escaping @MainActor () -> Bool,
            onRedo: @escaping @MainActor () -> Bool
        ) {
            self.onKey = onKey
            self.onUndo = onUndo
            self.onRedo = onRedo
        }

        func install(in view: NSView) {
            hostView = view
            teardown()
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self else { return event }
                let handled = MainActor.assumeIsolated {
                    Self.dispatch(
                        event: event,
                        hostWindow: self.hostView?.window,
                        onKey: self.onKey,
                        onUndo: self.onUndo,
                        onRedo: self.onRedo
                    )
                }
                return handled ? nil : event
            }
        }

        func teardown() {
            if let monitor {
                NSEvent.removeMonitor(monitor)
                self.monitor = nil
            }
        }

        static func isEditableResponder(_ responder: NSResponder?) -> Bool {
            guard let responder else { return false }
            if responder is NSTextView || responder is NSTextField { return true }
            return false
        }

        static func dispatch(
            event: NSEvent,
            hostWindow: NSWindow?,
            onKey: @MainActor (RoadmapKeyInput) -> Bool,
            onUndo: @MainActor () -> Bool,
            onRedo: @MainActor () -> Bool
        ) -> Bool {
            guard let hostWindow, hostWindow.windowNumber == event.windowNumber else { return false }
            if isEditableResponder(hostWindow.firstResponder) {
                return false
            }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let command = flags.contains(.command)
            let shift = flags.contains(.shift)
            let option = flags.contains(.option)
            let control = flags.contains(.control)
            let chars = event.charactersIgnoringModifiers ?? ""
            let rawKey: String
            switch event.keyCode {
            case 125: rawKey = "ArrowDown"
            case 126: rawKey = "ArrowUp"
            case 36, 76: rawKey = "Enter"
            case 53: rawKey = "Escape"
            case 49: rawKey = "Space"
            default:
                rawKey = chars
            }

            if command && !option && !control && rawKey.lowercased() == "z" {
                return shift ? onRedo() : onUndo()
            }

            let input = RoadmapKeyInput(key: rawKey, command: command, shift: shift, option: option, control: control)
            return onKey(input)
        }
    }
}
