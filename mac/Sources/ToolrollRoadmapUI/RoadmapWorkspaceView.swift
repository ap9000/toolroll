import AppKit
import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

public struct RoadmapWorkspaceView: View {
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.toolrollSecondary) private var muted
    @Environment(\.toolrollInterface) private var interfaceStyle
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorScheme) private var colorScheme
    @ObservedObject public var controller: RoadmapController
    public var onSelectItem: ((String) -> Void)?
    public var onToggleInspector: (() -> Void)?
    public var onOpenCommandPalette: (() -> Void)?
    public var onOpenTask: ((String) -> Void)?

    @State private var searchDraft: String = ""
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
            Divider().overlay(RoadmapColors.line)

            if let views = controller.viewsMeta?.views, !views.isEmpty {
                savedViewsBar(views)
                Divider().overlay(RoadmapColors.line)
            }

            toolbar
            if !controller.activeFilterChips.isEmpty {
                activeFilterChipsBar
            }
            if let status = controller.statusLine {
                inlineStatusBar(status)
            }
            if let err = controller.errorBanner, controller.board != nil {
                inlineErrorBanner(err)
            }

            Divider().overlay(RoadmapColors.line)

            ZStack(alignment: .bottom) {
                Group {
                    if controller.board == nil && (controller.isLoading || controller.errorBanner == nil) {
                        ProgressView("Loading roadmap…")
                    } else if controller.board == nil || controller.displayGroups.allSatisfy({ $0.totalCount == 0 }) {
                        emptyState
                    } else if controller.layout == .board {
                        boardContent
                    } else {
                        listContent
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .safeAreaInset(edge: .bottom) {
                    if !controller.selectedIds.isEmpty && controller.board?.canEdit == true {
                        bulkActionBar.padding(.bottom, DesignTokens.spaceMd)
                    }
                }

                if let peek = controller.peekCard {
                    peekOverlay(peek)
                        .padding(16)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(colors.surfaceCell)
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
        .task(id: controller.sessionGeneration) {
            searchDraft = controller.query.q ?? ""
            if controller.board == nil && !controller.isLoading {
                await controller.reloadBoard(alsoLoadViews: true)
            }
        }
        .onChange(of: controller.query.q) { _, query in searchDraft = query ?? "" }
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
                .background { if themed { colors.surfaceWindow } }
        }
        .sheet(isPresented: Binding(
            get: { controller.promoteItemId != nil },
            set: { if !$0 { controller.promoteItemId = nil } }
        )) {
            RoadmapPromoteSheet(controller: controller, onOpenTask: onOpenTask)
                .background { if themed { colors.surfaceWindow } }
        }
        .popover(item: $controller.activeQuickAction) { prompt in
            RoadmapQuickActionPopover(controller: controller, prompt: prompt)
                .background { if themed { colors.surfaceWindow } }
        }
        .popover(isPresented: $controller.showShortcutsHelp) {
            RoadmapShortcutsHelpPopover()
                .background { if themed { colors.surfaceWindow } }
        }
    }

    private func handleMonitoredKey(_ input: RoadmapKeyInput) -> Bool {
        if controller.showCreateSheet || controller.promoteItemId != nil {
            return false
        }
        let res = controller.handleKey(input)
        switch res {
        case .unhandled, .action(.submit):
            return false
        default:
            return true
        }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            Text(controller.board?.board.name ?? "Roadmap")
                .font(DesignTokens.typeTitle2)
                .foregroundStyle(RoadmapColors.ink)
                .accessibilityAddTraits(.isHeader)

            if let total = controller.board?.totalCount {
                Text("\(total) \(total == 1 ? "item" : "items")")
                    .font(DesignTokens.typeFootnote)
                    .foregroundStyle(muted)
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
                        }
                    }
                )) {
                    ForEach(boards, id: \.id) { b in
                        Text(b.name).tag(b.id)
                    }
                }
                .labelsHidden()
                .accessibilityLabel("Board")
                .frame(maxWidth: 160)
            }

            Spacer()

            Button {
                controller.showShortcutsHelp.toggle()
            } label: {
                Text("?")
                    .font(DesignTokens.typeFootnote.weight(.semibold))
            }
            .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
            .accessibilityLabel("Keyboard shortcuts")
            .help("Keyboard shortcuts (?)")

            Button {
                Task { await controller.reloadBoard(alsoLoadViews: true) }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(DesignTokens.typeFootnote)
            }
            .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
            .accessibilityLabel("Refresh roadmap")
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
        .background(colors.surfaceWindow)
    }

    private var toolbar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11))
                    .foregroundStyle(muted)
                TextField("Search items… (/)", text: $searchDraft)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .foregroundStyle(RoadmapColors.ink)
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
                            .foregroundStyle(muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .frame(maxWidth: 240)
            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 8, style: .continuous))

            Button {
                controller.showFilterPopover.toggle()
            } label: {
                Label("Filter", systemImage: "line.3.horizontal.decrease")
            }
            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            .popover(isPresented: $controller.showFilterPopover) {
                RoadmapFilterPopover(controller: controller)
                    .background { if themed { colors.surfaceWindow } }
            }

            Spacer()

            Button("Display") {
                controller.showDisplayPopover.toggle()
            }
            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            .popover(isPresented: $controller.showDisplayPopover) {
                RoadmapDisplayPopover(controller: controller)
                    .background { if themed { colors.surfaceWindow } }
            }

            HStack(spacing: 2) {
                Button("Board") { controller.layout = .board }
                    .buttonStyle(RoadmapButtonStyle(controller.layout == .board ? .outline : .ghost, compact: true))
                Button("List") { controller.layout = .list }
                    .buttonStyle(RoadmapButtonStyle(controller.layout == .list ? .outline : .ghost, compact: true))
            }
            .padding(2)
            .background(colors.surfaceWindow, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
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
                            .foregroundStyle(RoadmapColors.ink)
                        Button {
                            Task { await controller.removeFilterChip(chip.key) }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 8.5, weight: .bold))
                                .foregroundStyle(muted)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove \(chip.label)")
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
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
                .foregroundStyle(RoadmapColors.ink)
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
                    .foregroundStyle(muted)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss status")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(colors.surfaceWindow)
    }

    private func inlineErrorBanner(_ error: String) -> some View {
        HStack(spacing: 8) {
            Text(error)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(RoadmapColors.danger)
            Spacer()
            Button("Dismiss") { controller.errorBanner = nil }
                .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(colors.surfaceWindow)
    }

    private var boardContent: some View {
        let groups = controller.displayGroups
        return ScrollView([.horizontal, .vertical]) {
            HStack(alignment: .top, spacing: 12) {
                ForEach(groups) { group in
                    boardColumn(group)
                }
            }
            .padding(16)
        }
        .defaultScrollAnchor(.topLeading)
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
                    .foregroundStyle(RoadmapColors.ink)
                    .lineLimit(1)
                Text(countText)
                    .font(.system(size: 11))
                    .foregroundStyle(overWip ? RoadmapColors.danger : muted)
                Spacer()
                if group.isColumn && (controller.board?.canEdit ?? false) {
                    Button {
                        controller.createDefaultColumnId = group.id
                        controller.showCreateSheet = true
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 11))
                            .foregroundStyle(muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Add item to \(group.name)")
                    .help("Add to \(group.name)")
                }
            }
            .padding(.horizontal, 4)

            if group.items.isEmpty {
                Text("No items in \(group.name)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(muted)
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
        .contentShape(Rectangle())
        .overlay {
            if isDropTarget {
                RoundedRectangle(cornerRadius: 10).strokeBorder(Color.accentColor, lineWidth: 2)
            }
        }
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

    private func cardAccessibilityLabel(_ card: RoadmapCard, role: String) -> String {
        let column = controller.board?.columns.first { $0.id == card.columnId }?.name ?? role
        var parts = [card.title, card.id, column, roadmapActorText(card.actor)]
        if card.blockedByCount > 0 { parts.append("Blocked by \(card.blockedByCount)") }
        parts += card.labels.map { "\($0.k) \($0.v)" }
        if card.needsYou { parts.append("Needs you") }
        if let project = card.projectName, !project.isEmpty { parts.append(project) }
        if card.priority > 0 { parts.append("Priority \(RoadmapController.priorityName(card.priority))") }
        if let due = card.dueAt {
            let short = roadmapShortDate(due)
            if !short.isEmpty { parts.append("Due \(short)") }
        }
        return parts.joined(separator: ", ")
    }

    private func openCard(_ id: String) {
        Task { [session = controller.sessionGeneration] in
            guard session == controller.sessionGeneration else { return }
            await controller.openItem(id)
            guard session == controller.sessionGeneration, controller.selectedItemId == id else { return }
            onSelectItem?(id)
        }
    }

    private func boardCard(_ card: RoadmapCard, fallbackRole: String) -> some View {
        let isSelected = controller.selectedIds.contains(card.id)
        let isFocused = controller.activeTargetItemId == card.id
        let role = controller.board?.columns.first(where: { $0.id == card.columnId })?.role ?? fallbackRole

        return Button {
            controller.focusedItemId = card.id
            openCard(card.id)
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(card.id)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(muted)
                    Spacer()
                    if card.needsYou {
                        Text("Needs you").font(.callout.weight(.medium))
                    } else {
                        Text(roadmapActorText(card.actor))
                            .font(.system(size: 10.5))
                            .foregroundStyle(muted)
                            .lineLimit(1)
                    }
                }

                HStack(alignment: .top, spacing: 6) {
                    RoadmapColumnGlyph(role: card.needsYou ? "needs" : role)
                        .padding(.top, 2)
                    Text(card.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(RoadmapColors.ink)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                }

                cardMetadata(card)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(isSelected ? RoadmapColors.selection : colors.surfaceRaised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay {
                if isFocused {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(DesignTokens.focus, lineWidth: 2)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(cardAccessibilityLabel(card, role: role))
        .accessibilityAddTraits(isSelected || controller.selectedItemId == card.id ? .isSelected : [])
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
    private func cardMetadata(_ card: RoadmapCard) -> some View {
        let facts = [card.projectName, card.dueAt.map(roadmapShortDate),
                     card.subItemsTotal > 0 ? "\(card.subItemsDone)/\(card.subItemsTotal) done" : nil]
            .compactMap { $0 }
        if card.priority > 0 || !facts.isEmpty {
            HStack(spacing: 6) {
                RoadmapPriorityBars(priority: card.priority)
                Text(facts.joined(separator: " · ")).font(.callout).foregroundStyle(muted)
            }
        }
        if !card.labels.isEmpty {
            let labels = card.labels.prefix(2).map { "\($0.k)=\($0.v)" }
            let more = card.extraLabelsCount > 0 ? " +\(card.extraLabelsCount)" : ""
            metadata(labels.joined(separator: " · ") + more)
        }
        if card.blockedByCount > 0 {
            metadata("Blocked by \(card.blockedByCount)", strong: true)
        }
        if let linked = card.linkedTasks.first, !linked.needsYou || !card.needsYou {
            metadata(linked.statusWord, strong: linked.needsYou)
        }
    }

    private func metadata(_ text: String, strong: Bool = false) -> some View {
        Text(text)
            .font(.callout.weight(strong ? .medium : .regular))
            .foregroundStyle(strong ? Color.primary : muted)
    }

    private var listContent: some View {
        let groups = controller.displayGroups
        return List(groups) { group in
            let collapsed = controller.collapsedGroups.contains(group.id)
            Section {
                if !collapsed {
                    if group.items.isEmpty {
                        Text("No items in \(group.name)")
                            .font(.system(size: 11.5))
                            .foregroundStyle(muted)
                            .padding(12)
                    } else {
                        ForEach(group.items) { card in
                            listRow(card, fallbackRole: group.role ?? "inbox")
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
            } header: {
                HStack(spacing: 8) {
                    Button {
                        controller.toggleCollapsedGroup(group.id)
                    } label: {
                        Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(muted)
                            .frame(width: 16)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(collapsed ? "Expand \(group.name)" : "Collapse \(group.name)")

                    if let role = group.role {
                        RoadmapColumnGlyph(role: role)
                    }
                    Text(group.name)
                        .font(.headline)
                        .foregroundStyle(RoadmapColors.ink)
                    Text("\(group.totalCount)")
                        .font(.system(size: 11))
                        .foregroundStyle(muted)
                    Spacer()
                    if group.isColumn && (controller.board?.canEdit ?? false) {
                        Button {
                            controller.createDefaultColumnId = group.id
                            controller.showCreateSheet = true
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 11))
                                .foregroundStyle(muted)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Add item to \(group.name)")
                    }
                }
            }
        }
        .listStyle(.inset)
        .scrollContentBackground(themed ? .hidden : .automatic)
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
                        .foregroundStyle(isSelected ? RoadmapColors.ink : muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isSelected ? "Deselect \(card.title)" : "Select \(card.title)")
            }

            Button {
                controller.focusedItemId = card.id
                openCard(card.id)
            } label: {
                HStack(spacing: 10) {
                    RoadmapPriorityBars(priority: card.priority)
                        .frame(width: 14)

                    Text(card.id)
                        .font(.system(size: 11))
                        .foregroundStyle(muted)
                        .frame(width: 48, alignment: .leading)

                    RoadmapColumnGlyph(role: card.needsYou ? "needs" : role)

                    Text(card.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(RoadmapColors.ink)
                        .lineLimit(2)
                    .layoutPriority(1)

                    Spacer(minLength: 8)

                    if card.needsYou {
                        metadata("Needs you", strong: true)
                    }
                    if let proj = card.projectName {
                        metadata(proj)
                    }
                    ForEach(card.labels.prefix(2), id: \.k) { lbl in
                        metadata("\(lbl.k)=\(lbl.v)")
                    }
                    if let due = card.dueAt {
                        Text(roadmapShortDate(due))
                            .font(.system(size: 11))
                            .foregroundStyle(muted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(cardAccessibilityLabel(card, role: role))
            .accessibilityAddTraits(isSelected || controller.selectedItemId == card.id ? .isSelected : [])
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(isFocused ? RoadmapColors.selection : colors.surfaceCell)
    }

    @ViewBuilder
    private func floatingChrome<Content: View>(cornerRadius: CGFloat, @ViewBuilder content: () -> Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        let shadowColor = Color.black.opacity(colorScheme == .dark ? 0.40 : 0.12)
        if interfaceStyle == .glass && !reduceTransparency {
            if #available(macOS 26.0, *) {
                content()
                    .glassEffect(.regular, in: shape)
            } else {
                content()
                    .background(.regularMaterial, in: shape)
                    .shadow(color: shadowColor, radius: 24, y: 8)
            }
        } else {
            content()
                .background(colors.surfaceCell, in: shape)
                .shadow(color: shadowColor, radius: 24, y: 8)
        }
    }

    private var bulkActionBar: some View {
        floatingChrome(cornerRadius: DesignTokens.radiusCard) {
            HStack(spacing: 10) {
                Text("\(controller.selectedIds.count) selected")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(RoadmapColors.ink)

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
        }
    }

    private func peekOverlay(_ card: RoadmapCard) -> some View {
        floatingChrome(cornerRadius: DesignTokens.radiusCard) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(card.id)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(muted)
                    Spacer()
                    Button {
                        controller.peekCard = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close preview")
                }
                Text(card.title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(RoadmapColors.ink)
                cardMetadata(card)
                HStack {
                    Spacer()
                    Button("Open") {
                        openCard(card.id)
                    }
                    .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                }
            }
            .padding(14)
            .frame(width: 320)
        }
    }

    private var emptyState: some View {
        Group {
            if controller.board == nil, let error = controller.errorBanner {
                ContentUnavailableView {
                    Label("Couldn’t load roadmap", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button("Try again") {
                        Task { await controller.reloadBoard(alsoLoadViews: true) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else if !controller.activeFilterChips.isEmpty {
                ContentUnavailableView {
                    Label("No matching items", systemImage: Vocabulary.Symbols.search)
                } actions: {
                    Button("Clear filters") {
                        Task { await controller.clearAllFilters() }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else {
                ContentUnavailableView {
                    Label("No roadmap items yet", systemImage: "map")
                } actions: {
                    if controller.board?.canEdit ?? false {
                        Button("New item") {
                            controller.createDefaultColumnId = controller.board?.columns.first?.id ?? "inbox"
                            controller.showCreateSheet = true
                        }
                        .buttonStyle(.borderedProminent)
                    }
                }
            }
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
                    guard self.hostView?.isHiddenOrHasHiddenAncestor == false else { return false }
                    return Self.dispatch(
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
            guard let hostWindow, hostWindow.windowNumber == event.windowNumber, hostWindow.attachedSheet == nil else { return false }
            if isEditableResponder(hostWindow.firstResponder) {
                return false
            }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let command = flags.contains(.command)
            let shift = flags.contains(.shift)
            let option = flags.contains(.option)
            let control = flags.contains(.control)
            let chars = (command ? event.characters : event.charactersIgnoringModifiers) ?? ""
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
