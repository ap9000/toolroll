import SwiftUI
import ToolrollCore
import ToolrollShared

public struct RoadmapInspectorView: View {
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
    @State private var commentDraft: String = ""
    @State private var hasDueDate: Bool = false
    @State private var dueDateDraft: Date = Date()
    @FocusState private var commentFocused: Bool

    public init(controller: RoadmapController, onOpenTask: ((String) -> Void)? = nil) {
        self.controller = controller
        self.onOpenTask = onOpenTask
    }

    public var body: some View {
        Group {
            if let detail = controller.selectedDetail {
                detailScroll(detail)
            } else {
                VStack(spacing: 8) {
                    Text("No item selected")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(RoadmapSignal.ink)
                    Text("Pick an item on the board or press ⏎ on a focused card.")
                        .font(.system(size: 12))
                        .foregroundStyle(RoadmapSignal.muted)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(RoadmapSignal.paper)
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
        newLabelDraft = ""
        newSubItemDraft = ""
        newDepTarget = ""
        commentDraft = ""
        if let due = item.dueAt, let parsed = Self.parseISODate(due) {
            hasDueDate = true
            dueDateDraft = parsed
        } else {
            hasDueDate = false
            dueDateDraft = Date()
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
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundStyle(RoadmapSignal.ink)
                if item.archivedAt != nil {
                    Text("Archived")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(RoadmapSignal.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(RoadmapSignal.raised, in: Capsule())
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
            .background(RoadmapSignal.ground)

            Divider().overlay(RoadmapSignal.line)

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    titleAndBodySection(detail)
                    Divider().overlay(RoadmapSignal.line)
                    propertiesSection(detail)

                    if !item.allLinkedTasks.isEmpty {
                        Divider().overlay(RoadmapSignal.line)
                        linkedTasksSection(item.allLinkedTasks)
                    }

                    if item.parentItemId == nil {
                        Divider().overlay(RoadmapSignal.line)
                        subItemsSection(detail)
                    }

                    Divider().overlay(RoadmapSignal.line)
                    dependenciesSection(detail)

                    Divider().overlay(RoadmapSignal.line)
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
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 13.5, weight: .semibold))
                TextEditor(text: $bodyDraft)
                    .font(.system(size: 12.5))
                    .frame(minHeight: 96)
                    .padding(6)
                    .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(RoadmapSignal.inputLine, lineWidth: 1))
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
                        .foregroundStyle(RoadmapSignal.ink)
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
                        .foregroundStyle(RoadmapSignal.ink)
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
                            .textFieldStyle(.roundedBorder)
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
                        Toggle("", isOn: $hasDueDate)
                            .labelsHidden()
                            .onChange(of: hasDueDate) { _, on in
                                Task {
                                    _ = await controller.updateDueDate(
                                        itemId: item.id,
                                        dueAt: on ? Self.formatISODate(dueDateDraft) : nil
                                    )
                                }
                            }
                        if hasDueDate {
                            DatePicker("", selection: $dueDateDraft, displayedComponents: .date)
                                .labelsHidden()
                                .onChange(of: dueDateDraft) { _, next in
                                    Task { _ = await controller.updateDueDate(itemId: item.id, dueAt: Self.formatISODate(next)) }
                                }
                        } else {
                            Text("None")
                                .font(.system(size: 12))
                                .foregroundStyle(RoadmapSignal.muted)
                        }
                    }
                } else {
                    Text(item.dueAt.map { roadmapShortDate($0) } ?? "None")
                        .font(.system(size: 12))
                }
            }

            propRow("Type") {
                Text(item.schemaId)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(RoadmapSignal.muted)
            }

            if !item.fields.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Fields")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(RoadmapSignal.muted)
                    ForEach(item.fields.keys.sorted(), id: \.self) { key in
                        HStack {
                            Text(key)
                                .font(.system(size: 11))
                                .foregroundStyle(RoadmapSignal.muted)
                            Spacer()
                            Text(item.fields[key] ?? "")
                                .font(.system(size: 11.5))
                                .foregroundStyle(RoadmapSignal.ink)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Labels")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(RoadmapSignal.muted)
                HStack(spacing: 5) {
                    if item.allLabels.isEmpty {
                        Text("None")
                            .font(.system(size: 11.5))
                            .foregroundStyle(RoadmapSignal.muted)
                    } else {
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
                                }
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(RoadmapSignal.raised, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        }
                    }
                }
                if detail.canEdit {
                    HStack(spacing: 6) {
                        TextField("area=mac", text: $newLabelDraft)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 12))
                            .onSubmit { addLabel(item.id) }
                        Button("Add") { addLabel(item.id) }
                            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                    }
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Origin: \(roadmapActorText(item.actor)) · \(item.createdVia)")
                    .font(.system(size: 11))
                    .foregroundStyle(RoadmapSignal.muted)
                if item.contentProvenance != "person" {
                    Text("Agent or external text — always requires your approval before running.")
                        .font(.system(size: 11))
                        .foregroundStyle(RoadmapSignal.ink)
                        .padding(8)
                        .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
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
        let clean = newLabelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        newLabelDraft = ""
        Task { _ = await controller.mutateLabels(itemId: itemId, add: [clean]) }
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
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(RoadmapSignal.muted)
                        Text(task.title)
                            .font(.system(size: 12))
                            .foregroundStyle(RoadmapSignal.ink)
                            .lineLimit(1)
                        Spacer()
                        Text(task.statusWord)
                            .font(.system(size: 10.5, weight: task.needsYou ? .semibold : .medium))
                            .foregroundStyle(task.needsYou ? RoadmapSignal.inverseInk : RoadmapSignal.ink)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(task.needsYou ? RoadmapSignal.ink : RoadmapSignal.raised, in: Capsule())
                    }
                    .padding(7)
                    .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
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
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(RoadmapSignal.muted)
                        Text(sub.title)
                            .font(.system(size: 12))
                            .foregroundStyle(RoadmapSignal.ink)
                            .lineLimit(1)
                        Spacer()
                    }
                    .padding(6)
                    .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
            }
            if detail.canEdit {
                HStack(spacing: 6) {
                    TextField("Add a sub-item…", text: $newSubItemDraft)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12))
                        .onSubmit { submitSubItem(detail) }
                    Button("Add") { submitSubItem(detail) }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                }
            }
        }
    }

    private func submitSubItem(_ detail: RoadmapItemDetailResponse) {
        let clean = newSubItemDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        newSubItemDraft = ""
        Task {
            _ = await controller.createItem(
                title: clean,
                columnId: detail.item.columnId,
                repo: detail.item.repo,
                parentItemId: detail.item.id
            )
            await controller.refreshSelectedDetail()
        }
    }

    private func dependenciesSection(_ detail: RoadmapItemDetailResponse) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionTitle("Dependencies (\(detail.deps.count))")
            ForEach(detail.deps, id: \.itemId) { dep in
                HStack(spacing: 6) {
                    Text(dep.kind == "relates" ? "Relates to" : dep.direction == "outbound" ? "Blocks" : "Blocked by")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(RoadmapSignal.muted)
                    Button("\(dep.itemId) · \(dep.title)") {
                        Task { await controller.openItem(dep.itemId) }
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 12))
                    .foregroundStyle(RoadmapSignal.ink)
                    .lineLimit(1)
                    Spacer()
                    if detail.canEdit && dep.direction == "outbound" {
                        Button {
                            Task { _ = await controller.removeDependency(itemId: detail.item.id, kind: dep.kind, targetItemId: dep.itemId) }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(RoadmapSignal.muted)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(6)
                .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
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
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12))
                        .onSubmit { submitDep(detail.item.id) }
                    Button("Link") { submitDep(detail.item.id) }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                }
            }
        }
    }

    private func submitDep(_ itemId: String) {
        let target = newDepTarget.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else { return }
        newDepTarget = ""
        Task { _ = await controller.addDependency(itemId: itemId, kind: newDepKind, targetItemId: target) }
    }

    private func activitySection(_ detail: RoadmapItemDetailResponse, colNames: [String: String]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionTitle("Activity (\(detail.comments.count + detail.activity.count))")
            ForEach(detail.comments) { comment in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(roadmapActorText(comment.actor))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(RoadmapSignal.ink)
                        Spacer()
                        Text(roadmapShortDate(comment.createdAt))
                            .font(.system(size: 10.5))
                            .foregroundStyle(RoadmapSignal.muted)
                    }
                    Text(comment.body)
                        .font(.system(size: 12))
                        .foregroundStyle(RoadmapSignal.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(8)
                .background(RoadmapSignal.ground, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }

            ForEach(detail.activity.prefix(15), id: \.seq) { ev in
                Text("\(Self.eventText(ev, colNames: colNames)) · \(roadmapShortDate(ev.createdAt))")
                    .font(.system(size: 11))
                    .foregroundStyle(RoadmapSignal.muted)
            }

            if detail.canEdit {
                VStack(alignment: .leading, spacing: 6) {
                    TextField("Leave a comment… (⌘⏎ to post)", text: $commentDraft, axis: .vertical)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12))
                        .lineLimit(2...5)
                        .focused($commentFocused)
                    HStack {
                        Spacer()
                        Button("Comment") {
                            let body = commentDraft
                            commentDraft = ""
                            Task { _ = await controller.addComment(itemId: detail.item.id, body: body) }
                        }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                        .disabled(commentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .keyboardShortcut(.return, modifiers: [.command])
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
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(RoadmapSignal.muted)
            .textCase(.uppercase)
    }

    private func propRow<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Text(label)
                .font(.system(size: 11.5))
                .foregroundStyle(RoadmapSignal.muted)
                .frame(width: 72, alignment: .leading)
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
