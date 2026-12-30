import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

public struct RoadmapInspectorView: View {
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.toolrollSecondary) private var muted
    @ObservedObject public var controller: RoadmapController
    public var onOpenTask: ((String) -> Void)?

    @State private var isEditingText: Bool = false
    @State private var titleDraft: String = ""
    @State private var bodyDraft: String = ""
    @State private var assigneeDraft: String = ""
    @State private var newLabelDraft: String = ""
    @State private var newSubItemDraft: String = ""
    @State private var newDepKind: String = "blocks"
    @State private var newDepTarget: String = ""
    @State private var draftItem: String?
    @State private var posting = false
    @State private var hasDueDate: Bool = false
    @State private var dueDateDraft: Date = Date()
    @FocusState private var commentFocused: Bool

    public init(controller: RoadmapController, onOpenTask: ((String) -> Void)? = nil) {
        self.controller = controller
        self.onOpenTask = onOpenTask
    }

    public var body: some View {
        Group {
            if let detail = controller.selectedDetail, detail.item.id == controller.selectedItemId {
                detailScroll(detail)
            } else if controller.isLoadingDetail || (controller.isLoading && controller.selectedItemId != nil) {
                ProgressView("Loading item…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let id = controller.selectedItemId {
                ContentUnavailableView {
                    Label("Couldn’t load item", systemImage: "exclamationmark.triangle")
                } actions: {
                    Button("Retry") { Task { await controller.openItem(id) } }
                }
            } else {
                ContentUnavailableView {
                    Label("No item selected", systemImage: "sidebar.right")
                } description: {
                    Text("Pick an item on the board or press Return on a focused card.")
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(colors.surfaceCell)
        .onChange(of: controller.selectedDetail?.item.id) { _, _ in
            syncDrafts()
        }
        .onChange(of: controller.selectedDetail?.item.version) { _, _ in
            if !isEditingText { syncDrafts() }
        }
        .onChange(of: controller.editFocusToken) { _, _ in
            if controller.selectedDetail?.canEdit == true {
                syncDrafts()
                isEditingText = true
            }
        }
        .onChange(of: controller.commentFocusToken) { _, _ in
            commentFocused = true
        }
        .onAppear { syncDrafts() }
    }

    private func syncDrafts() {
        guard let item = controller.selectedDetail?.item else { return }
        isEditingText = false
        titleDraft = item.title
        bodyDraft = item.body
        assigneeDraft = item.assignee ?? ""
        if draftItem != item.id {
            draftItem = item.id
            newLabelDraft = ""
            newSubItemDraft = ""
            newDepTarget = ""
        }
        if let due = item.dueAt, let parsed = Self.parseISODate(due) {
            hasDueDate = true
            dueDateDraft = parsed
        } else {
            hasDueDate = false
            dueDateDraft = Date()
        }
    }

    private func saveDueDate(_ id: String, value: String?) {
        Task { [session = controller.sessionGeneration] in
            guard session == controller.sessionGeneration, controller.selectedItemId == id else { return }
            if !(await controller.updateDueDate(itemId: id, dueAt: value)), controller.selectedItemId == id {
                syncDrafts()
            }
        }
    }

    private static func parseISODate(_ raw: String) -> Date? {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = TimeZone(secondsFromGMT: 0)
        fmt.dateFormat = "yyyy-MM-dd"
        return fmt.date(from: String(raw.prefix(10)))
    }

    private static func formatISODate(_ date: Date) -> String {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = TimeZone(secondsFromGMT: 0)
        fmt.dateFormat = "yyyy-MM-dd"
        return "\(fmt.string(from: date))T00:00:00.000Z"
    }

    private func detailScroll(_ detail: RoadmapItemDetailResponse) -> some View {
        let item = detail.item
        let colNames = Dictionary(uniqueKeysWithValues: detail.columns.map { ($0.id, $0.name) })
        let currentCol = detail.columns.first(where: { $0.id == item.columnId })

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                if let col = currentCol {
                    RoadmapColumnGlyph(role: col.role)
                }
                Text(item.id)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(RoadmapColors.ink)
                if item.archivedAt != nil {
                    Text("Archived").font(.callout).foregroundStyle(muted)
                }
                Spacer()
                if detail.canPromote {
                    Button("Turn into task") {
                        Task { await controller.beginPromote(itemId: item.id) }
                    }
                    .buttonStyle(RoadmapButtonStyle(.primary, compact: true))
                    .accessibilityIdentifier("roadmap-inspector-promote-button")
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(colors.surfaceWindow)

            Divider().overlay(RoadmapColors.line)

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    titleAndBodySection(detail)
                    Divider().overlay(RoadmapColors.line)
                    propertiesSection(detail)

                    if !item.allLinkedTasks.isEmpty {
                        Divider().overlay(RoadmapColors.line)
                        linkedTasksSection(item.allLinkedTasks)
                    }

                    if item.parentItemId == nil {
                        Divider().overlay(RoadmapColors.line)
                        subItemsSection(detail)
                    }

                    Divider().overlay(RoadmapColors.line)
                    dependenciesSection(detail)

                    Divider().overlay(RoadmapColors.line)
                    activitySection(detail, colNames: colNames)
                }
                .padding(14)
            }
        }
    }

    @ViewBuilder
    private func titleAndBodySection(_ detail: RoadmapItemDetailResponse) -> some View {
        let item = detail.item
        if isEditingText {
            VStack(alignment: .leading, spacing: 8) {
                TextField("Title", text: $titleDraft)
                    .toolrollField()
                    .font(.system(size: 13.5, weight: .semibold))
                TextEditor(text: $bodyDraft)
                    .scrollContentBackground(themed ? .hidden : .automatic)
                    .font(.system(size: 12.5))
                    .frame(minHeight: 96)
                    .padding(6)
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                HStack {
                    Spacer()
                    Button("Cancel") {
                        isEditingText = false
                        titleDraft = item.title
                        bodyDraft = item.body
                    }
                    .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                    Button("Save") {
                        let clean = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !clean.isEmpty else { return }
                        Task {
                            if await controller.updateTitleAndBody(itemId: item.id, title: clean, body: bodyDraft) {
                                isEditingText = false
                            }
                        }
                    }
                    .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                    .keyboardShortcut(.return, modifiers: [.command])
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .top) {
                    Text(item.title)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(RoadmapColors.ink)
                        .textSelection(.enabled)
                    Spacer()
                    if detail.canEdit {
                        Button("Edit") {
                            titleDraft = item.title
                            bodyDraft = item.body
                            isEditingText = true
                        }
                        .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                    }
                }
                if !item.body.isEmpty {
                    Text(item.body)
                        .font(.system(size: 12.5))
                        .foregroundStyle(RoadmapColors.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                } else if detail.canEdit {
                    Button("Add description…") {
                        titleDraft = item.title
                        bodyDraft = ""
                        isEditingText = true
                    }
                    .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                }
            }
        }
    }

    private func propertiesSection(_ detail: RoadmapItemDetailResponse) -> some View {
        let item = detail.item
        return VStack(alignment: .leading, spacing: 10) {
            sectionTitle("Properties")

            propRow("Column") {
                if detail.canEdit {
                    Picker("Column", selection: Binding(
                        get: { item.columnId },
                        set: { colId in
                            if colId != item.columnId {
                                Task { _ = await controller.moveItem(itemId: item.id, toColumnId: colId) }
                            }
                        }
                    )) {
                        ForEach(detail.columns, id: \.id) { col in
                            Text(col.name).tag(col.id)
                        }
                    }
                    .labelsHidden()
                } else {
                    Text(detail.columns.first(where: { $0.id == item.columnId })?.name ?? item.columnId)
                        .font(.system(size: 12))
                }
            }

            propRow("Priority") {
                if detail.canEdit {
                    Picker("Priority", selection: Binding(
                        get: { item.priority },
                        set: { p in
                            if p != item.priority {
                                Task { _ = await controller.updatePriority(itemId: item.id, priority: p) }
                            }
                        }
                    )) {
                        Text("None").tag(0)
                        Text("Low").tag(1)
                        Text("Medium").tag(2)
                        Text("High").tag(3)
                    }
                    .labelsHidden()
                } else {
                    Text(RoadmapController.priorityName(item.priority))
                        .font(.system(size: 12))
                }
            }

            propRow("Project") {
                if detail.canEdit {
                    Picker("Project", selection: Binding(
                        get: { item.repo ?? "" },
                        set: { next in
                            let val = next.isEmpty ? nil : next
                            if val != item.repo {
                                Task { _ = await controller.updateProject(itemId: item.id, repo: val) }
                            }
                        }
                    )) {
                        Text("No project").tag("")
                        ForEach(detail.projects, id: \.path) { p in
                            Text(p.name).tag(p.path)
                        }
                    }
                    .labelsHidden()
                } else {
                    Text(item.projectName ?? "No project")
                        .font(.system(size: 12))
                }
            }

            propRow("Assignee") {
                if detail.canEdit {
                    HStack(spacing: 4) {
                        TextField("Unassigned", text: $assigneeDraft)
                            .toolrollField()
                            .font(.system(size: 12))
                            .onSubmit {
                                Task { _ = await controller.updateAssignee(itemId: item.id, assignee: assigneeDraft) }
                            }
                        Button("Set") {
                            Task { _ = await controller.updateAssignee(itemId: item.id, assignee: assigneeDraft) }
                        }
                        .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                    }
                } else {
                    Text(item.assignee ?? "Unassigned")
                        .font(.system(size: 12))
                }
            }

            propRow("Due date") {
                if detail.canEdit {
                    HStack(spacing: 6) {
                        Toggle("Has due date", isOn: Binding(get: { hasDueDate }, set: { on in
                            hasDueDate = on
                            saveDueDate(item.id, value: on ? Self.formatISODate(dueDateDraft) : nil)
                        }))
                        .labelsHidden()
                        .accessibilityLabel("Has due date")
                        if hasDueDate {
                            DatePicker("Due date", selection: Binding(get: { dueDateDraft }, set: { next in
                                dueDateDraft = next
                                saveDueDate(item.id, value: Self.formatISODate(next))
                            }), displayedComponents: .date)
                            .labelsHidden()
                            .accessibilityLabel("Due date")
                        } else {
                            Text("None")
                                .font(.system(size: 12))
                                .foregroundStyle(muted)
                        }
                    }
                } else {
                    Text(item.dueAt.map { roadmapShortDate($0) } ?? "None")
                        .font(.system(size: 12))
                }
            }

            propRow("Type") {
                Text(item.schemaId)
                    .font(.system(size: 11.5))
                    .foregroundStyle(muted)
            }

            if !item.fields.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Fields")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(muted)
                    ForEach(item.fields.keys.sorted(), id: \.self) { key in
                        HStack {
                            Text(key)
                                .font(.system(size: 11))
                                .foregroundStyle(muted)
                            Spacer()
                            Text(item.fields[key] ?? "")
                                .font(.system(size: 11.5))
                                .foregroundStyle(RoadmapColors.ink)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Labels")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(muted)
                if item.allLabels.isEmpty {
                    Text("None")
                        .font(.system(size: 11.5))
                        .foregroundStyle(muted)
                } else {
                    RoadmapLabelWrapLayout(spacing: 5) {
                        ForEach(item.allLabels, id: \.k) { lbl in
                            HStack(spacing: 4) {
                                Text("\(lbl.k)=\(lbl.v)")
                                    .font(.system(size: 11))
                                if detail.canEdit {
                                    Button {
                                        Task { _ = await controller.mutateLabels(itemId: item.id, remove: ["\(lbl.k)=\(lbl.v)"]) }
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.system(size: 8.5, weight: .bold))
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Remove label \(lbl.k)=\(lbl.v)")
                                }
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(colors.surfaceRaised, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        }
                    }
                }
                if detail.canEdit {
                    HStack(spacing: 6) {
                        TextField("area=mac", text: $newLabelDraft)
                            .accessibilityLabel("New label")
                            .toolrollField()
                            .font(.system(size: 12))
                            .onSubmit { addLabel(item.id) }
                        Button("Add") { addLabel(item.id) }
                            .disabled(posting)
                            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                    }
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Origin: \(roadmapActorText(item.actor)) · \(item.createdVia)")
                    .font(.system(size: 11))
                    .foregroundStyle(muted)
                if item.contentProvenance != "person" {
                    Text("Agent or external text — always requires your approval before running.")
                        .font(.system(size: 11))
                        .foregroundStyle(RoadmapColors.ink)
                        .padding(8)
                        .background(colors.surfaceWindow, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
            }

            if detail.canEdit {
                Button(item.archivedAt != nil ? "Restore item" : "Archive item") {
                    Task { _ = await controller.setArchived(itemId: item.id, archived: item.archivedAt == nil) }
                }
                .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            }
        }
    }

    private func addLabel(_ itemId: String) {
        submitField($newLabelDraft, for: itemId) { value in
            await controller.mutateLabels(itemId: itemId, add: [value])
        }
    }

    private func submitField(_ field: Binding<String>, for item: String,
                             save: @escaping @MainActor (String) async -> Bool) {
        let original = field.wrappedValue
        let value = original.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !posting, !value.isEmpty else { return }
        posting = true
        Task { [generation = controller.sessionGeneration] in
            defer { posting = false }
            guard generation == controller.sessionGeneration, controller.selectedItemId == item,
                  await save(value), generation == controller.sessionGeneration, draftItem == item,
                  field.wrappedValue == original else { return }
            field.wrappedValue = ""
        }
    }

    private func linkedTasksSection(_ tasks: [RoadmapLinkedTask]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionTitle("Linked tasks (\(tasks.count))")
            ForEach(tasks, id: \.taskId) { task in
                Button {
                    onOpenTask?(task.taskId)
                } label: {
                    HStack(spacing: 6) {
                        Text(task.taskId)
                            .font(.system(size: 11))
                            .foregroundStyle(muted)
                        Text(task.title)
                            .font(.system(size: 12))
                            .foregroundStyle(RoadmapColors.ink)
                            .lineLimit(1)
                        Spacer()
                        WorkStatusSymbol(task.needsYou ? .needs : TaskStatusTone(fromWire: task.statusWord).workTone)
                        Text(task.statusWord).font(.callout)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func subItemsSection(_ detail: RoadmapItemDetailResponse) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionTitle("Sub-items (\(detail.item.subItemsDone)/\(detail.item.subItemsTotal))")
            ForEach(detail.subItems) { sub in
                Button {
                    Task { await controller.openItem(sub.id) }
                } label: {
                    HStack(spacing: 6) {
                        Text(sub.id)
                            .font(.system(size: 11))
                            .foregroundStyle(muted)
                        Text(sub.title)
                            .font(.system(size: 12))
                            .foregroundStyle(RoadmapColors.ink)
                            .lineLimit(1)
                        Spacer()
                    }
                    .padding(6)
                    .background(colors.surfaceWindow, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
            }
            if detail.canEdit {
                HStack(spacing: 6) {
                    TextField("Add a sub-item…", text: $newSubItemDraft)
                        .toolrollField()
                        .font(.system(size: 12))
                        .onSubmit { submitSubItem(detail) }
                    Button("Add") { submitSubItem(detail) }
                        .disabled(posting)
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                }
            }
        }
    }

    private func submitSubItem(_ detail: RoadmapItemDetailResponse) {
        submitField($newSubItemDraft, for: detail.item.id) { value in
            await controller.createItem(title: value, columnId: detail.item.columnId, repo: detail.item.repo,
                                        parentItemId: detail.item.id) != nil
        }
    }

    private func dependenciesSection(_ detail: RoadmapItemDetailResponse) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionTitle("Dependencies (\(detail.deps.count))")
            ForEach(detail.deps, id: \.itemId) { dep in
                HStack(spacing: 6) {
                    Text(dep.kind == "relates" ? "Relates to" : dep.direction == "outbound" ? "Blocks" : "Blocked by")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(muted)
                    Button("\(dep.itemId) · \(dep.title)") {
                        Task { await controller.openItem(dep.itemId) }
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 12))
                    .foregroundStyle(RoadmapColors.ink)
                    .lineLimit(1)
                    Spacer()
                    if detail.canEdit && dep.direction == "outbound" {
                        Button {
                            Task { _ = await controller.removeDependency(itemId: detail.item.id, kind: dep.kind, targetItemId: dep.itemId) }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(muted)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove dependency \(dep.itemId)")
                    }
                }
                .padding(6)
                .background(colors.surfaceWindow, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            if detail.canEdit {
                HStack(spacing: 6) {
                    Picker("Type", selection: $newDepKind) {
                        Text("Blocks").tag("blocks")
                        Text("Relates").tag("relates")
                    }
                    .labelsHidden()
                    .frame(width: 90)
                    TextField("rm-2", text: $newDepTarget)
                        .toolrollField()
                        .font(.system(size: 12))
                        .onSubmit { submitDep(detail.item.id) }
                    Button("Link") { submitDep(detail.item.id) }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                }
            }
        }
    }

    private func submitDep(_ itemId: String) {
        submitField($newDepTarget, for: itemId) { [kind = newDepKind] value in
            await controller.addDependency(itemId: itemId, kind: kind, targetItemId: value)
        }
    }

    private func activitySection(_ detail: RoadmapItemDetailResponse, colNames: [String: String]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionTitle("Activity (\(detail.comments.count + detail.activity.count))")
            ForEach(detail.comments) { comment in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(roadmapActorText(comment.actor))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(RoadmapColors.ink)
                        Spacer()
                        Text(roadmapShortDate(comment.createdAt))
                            .font(.system(size: 10.5))
                            .foregroundStyle(muted)
                    }
                    Text(comment.body)
                        .font(.system(size: 12))
                        .foregroundStyle(RoadmapColors.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(8)
                .background(colors.surfaceWindow, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }

            ForEach(detail.activity.prefix(15), id: \.seq) { ev in
                Text("\(Self.eventText(ev, colNames: colNames)) · \(roadmapShortDate(ev.createdAt))")
                    .font(.system(size: 11))
                    .foregroundStyle(muted)
            }

            if detail.canEdit {
                VStack(alignment: .leading, spacing: 6) {
                    let id = detail.item.id
                    let draft = Binding(get: { controller.commentDrafts[id] ?? "" }, set: { controller.commentDrafts[id] = $0.isEmpty ? nil : $0 })
                    TextField("Leave a comment…", text: draft, axis: .vertical)
                        .accessibilityLabel("Comment")
                        .toolrollField()
                        .font(.system(size: 12))
                        .lineLimit(2...5)
                        .focused($commentFocused)
                    HStack {
                        Spacer()
                        Button("Comment") {
                            submitField(draft, for: id) { body in
                                await controller.addComment(itemId: id, body: body)
                            }
                        }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                        .disabled(posting || isEditingText || draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .keyboardShortcut(.return, modifiers: [.command])
                        .help("Post comment (⌘⏎)")
                    }
                }
            }
        }
    }

    private static func eventText(_ ev: RoadmapEvent, colNames: [String: String]) -> String {
        let who = roadmapActorText(ev.actor)
        let d = ev.detail
        switch ev.kind {
        case "created": return "\(who) created this item"
        case "updated": return "\(who) edited \(d["fields"] ?? "details")"
        case "moved":
            let toId = d["toColumnId"] ?? d["to"] ?? ""
            let toName = d["toColumnName"] ?? colNames[toId] ?? (toId.isEmpty ? "another column" : toId)
            return "\(who) moved to \(toName)"
        case "labeled": return "\(who) updated labels"
        case "dep_changed": return "\(who) updated dependencies"
        case "commented": return "\(who) commented"
        case "linked": return "\(who) linked task \(d["taskId"] ?? "")"
        case "promoted": return "\(who) turned this into task \(d["taskId"] ?? "")"
        case "archived": return "\(who) archived this item"
        case "restored": return "\(who) restored this item"
        default: return "\(who) \(ev.kind)"
        }
    }

    private func sectionTitle(_ text: String) -> some View {
        Text(text)
            .font(.headline)
            .accessibilityAddTraits(.isHeader)
    }

    private func propRow<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Text(label)
                .font(.system(size: 11.5))
                .foregroundStyle(muted)
                .frame(width: 72, alignment: .leading)
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct RoadmapLabelWrapLayout: Layout {
    let spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var usedWidth: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            usedWidth = max(usedWidth, x + size.width)
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: usedWidth, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}
