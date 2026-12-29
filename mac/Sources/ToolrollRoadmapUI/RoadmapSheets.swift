import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

public struct RoadmapCreateSheet: View {
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var themed
    @ObservedObject public var controller: RoadmapController
    @Environment(\.dismiss) private var dismiss

    @State private var title: String = ""
    @State private var bodyText: String = ""
    @State private var columnId: String = "inbox"
    @State private var priority: Int = 0
    @State private var repo: String = ""
    @State private var schemaId: String = "item@1"
    @State private var labelsText: String = ""
    @State private var busy: Bool = false
    @State private var problem: String?

    public init(controller: RoadmapController) {
        self.controller = controller
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("New roadmap item")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(RoadmapColors.ink)
                Spacer()
                Button("Cancel") { dismiss() }
                    .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
            }

            if let problem {
                Text(problem)
                    .font(.system(size: 12))
                    .foregroundStyle(RoadmapColors.danger)
            }

            TextField("Short summary of the change or idea", text: $title)
                .toolrollField()

            TextEditor(text: $bodyText)
                .scrollContentBackground(themed ? .hidden : .automatic)
                .font(.system(size: 12.5))
                .frame(height: 96)
                .padding(6)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 6, style: .continuous))

            HStack(spacing: 10) {
                Picker("Column", selection: $columnId) {
                    ForEach(controller.board?.columns ?? [], id: \.id) { c in
                        Text(c.name).tag(c.id)
                    }
                }
                Picker("Priority", selection: $priority) {
                    Text("None").tag(0)
                    Text("Low").tag(1)
                    Text("Medium").tag(2)
                    Text("High").tag(3)
                }
            }

            HStack(spacing: 10) {
                Picker("Project", selection: $repo) {
                    Text("No project").tag("")
                    ForEach(controller.board?.projects ?? [], id: \.path) { p in
                        Text(p.name).tag(p.path)
                    }
                }
                TextField("Labels (area=mac, kind=ux)", text: $labelsText)
                    .toolrollField()
            }

            HStack {
                Spacer()
                Button(busy ? "Creating…" : "Create item") {
                    submit()
                }
                .buttonStyle(RoadmapButtonStyle(.primary, compact: false))
                .disabled(busy || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .keyboardShortcut(.return, modifiers: [.command])
            }
        }
        .padding(18)
        .frame(width: 480)
        .onAppear {
            columnId = controller.createDefaultColumnId
            if let existing = controller.query.repo {
                repo = existing
            } else if let only = controller.board?.projects.first, controller.board?.projects.count == 1 {
                repo = only.path
            }
        }
    }

    private func submit() {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else {
            problem = "Enter a short title."
            return
        }
        busy = true
        problem = nil
        let labels = labelsText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        Task {
            let id = await controller.createItem(
                title: cleanTitle,
                body: bodyText,
                columnId: columnId,
                priority: priority,
                repo: repo.isEmpty ? nil : repo,
                schemaId: schemaId,
                labels: labels
            )
            busy = false
            if id != nil {
                dismiss()
            } else {
                problem = controller.errorBanner ?? "Could not create item."
            }
        }
    }
}

public struct RoadmapPromoteSheet: View {
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.toolrollSecondary) private var muted
    @ObservedObject public var controller: RoadmapController
    public var onOpenTask: ((String) -> Void)?
    @Environment(\.dismiss) private var dismiss

    @State private var repo: String = ""
    @State private var title: String = ""
    @State private var goal: String = ""
    @State private var acceptanceText: String = ""
    @State private var planning: String = "auto"
    @State private var deliverable: String = "branch"
    @State private var checks: String = ""
    @State private var allowAdditionalTask: Bool = false
    @State private var busy: Bool = false

    public init(controller: RoadmapController, onOpenTask: ((String) -> Void)? = nil) {
        self.controller = controller
        self.onOpenTask = onOpenTask
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Turn into task")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(RoadmapColors.ink)
                    if let itemId = controller.promoteItemId {
                        Text("Creates a task linked to \(itemId)")
                            .font(.system(size: 11.5))
                            .foregroundStyle(muted)
                    }
                }
                Spacer()
                Button("Cancel") { dismiss() }
                    .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
            }

            ScrollView { previewFields.padding(4) }.padding(-4)
        }
        .padding(18)
        .frame(width: 520, height: 520)
        .onChange(of: controller.promotePreview?.proposalDigest) { _, _ in
            hydrateFromPreview()
        }
        .onAppear { hydrateFromPreview() }
    }

    private var previewFields: some View {
        VStack(alignment: .leading, spacing: 12) {
            if controller.isPromoteLoading {
                ProgressView("Preparing task preview…")
                    .padding(.vertical, 20)
            } else if let preview = controller.promotePreview {
                if let err = controller.promoteError {
                    HStack(spacing: 8) {
                        Text(err)
                            .font(.system(size: 12))
                            .foregroundStyle(RoadmapColors.danger)
                        Spacer()
                        if controller.promoteStale, let id = controller.promoteItemId {
                            Button("Reload preview") {
                                Task { await controller.beginPromote(itemId: id) }
                            }
                            .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                        }
                    }
                }

                if preview.quarantined {
                    Text("This item includes agent or external text. Toolroll will always ask for your approval before code runs.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(RoadmapColors.ink)
                        .padding(8)
                        .background(colors.surfaceWindow, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }

                Picker("Project", selection: $repo) {
                    ForEach(preview.projects, id: \.path) { p in
                        Text(p.name).tag(p.path)
                    }
                }

                TextField("Task title", text: $title)
                    .toolrollField()

                VStack(alignment: .leading, spacing: 4) {
                    Text("Goal")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(muted)
                    TextEditor(text: $goal)
                        .scrollContentBackground(themed ? .hidden : .automatic)
                        .font(.system(size: 12))
                        .frame(height: 76)
                        .padding(5)
                        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text("Acceptance checks (one per line)")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(muted)
                    TextEditor(text: $acceptanceText)
                        .scrollContentBackground(themed ? .hidden : .automatic)
                        .font(.system(size: 12))
                        .frame(height: 60)
                        .padding(5)
                        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }

                HStack(spacing: 10) {
                    Picker("Planning", selection: $planning) {
                        Text("Auto").tag("auto")
                        Text("Always plan first").tag("required")
                        Text("Skip plan").tag("skip")
                    }
                    Picker("Deliverable", selection: $deliverable) {
                        Text("Code changes").tag("branch")
                        Text("Report only").tag("report")
                    }
                }

                if preview.requiresAdditionalAck {
                    Toggle("Create an additional task (already linked to \(preview.existingTaskIds.joined(separator: ", ")))", isOn: $allowAdditionalTask)
                        .font(.system(size: 12))
                }

                HStack {
                    Spacer()
                    Button(busy ? "Creating…" : "Create task") {
                        submit()
                    }
                    .buttonStyle(RoadmapButtonStyle(.primary, compact: false))
                    .disabled(busy || repo.isEmpty || (preview.requiresAdditionalAck && !allowAdditionalTask))
                    .keyboardShortcut(.return, modifiers: [.command])
                }
            } else if let err = controller.promoteError {
                Text(err)
                    .font(.system(size: 12))
                    .foregroundStyle(RoadmapColors.danger)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func hydrateFromPreview() {
        guard let preview = controller.promotePreview else { return }
        repo = preview.repo ?? preview.projects.first?.path ?? ""
        title = preview.title
        goal = preview.goal
        acceptanceText = preview.acceptance.map(\.statement).joined(separator: "\n")
        planning = preview.planning
        deliverable = preview.deliverable
        checks = preview.checks ?? ""
        allowAdditionalTask = preview.allowAdditionalTask
    }

    private func submit() {
        let lines = acceptanceText
            .split(separator: "\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let acceptance = lines.enumerated().map { idx, line in
            RoadmapPromoteAcceptance(id: "c\(idx + 1)", statement: line, how: nil, evidence: ["manual-review"])
        }
        busy = true
        Task {
            let taskId = await controller.commitPromote(
                repo: repo,
                title: title,
                goal: goal,
                acceptance: acceptance,
                planning: planning,
                deliverable: deliverable,
                checks: checks.isEmpty ? nil : checks,
                allowAdditionalTask: allowAdditionalTask
            )
            busy = false
            if let taskId {
                dismiss()
                onOpenTask?(taskId)
            }
        }
    }
}

public struct RoadmapDisplayPopover: View {
    @ObservedObject public var controller: RoadmapController

    public init(controller: RoadmapController) {
        self.controller = controller
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Display")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(RoadmapColors.ink)

            Picker("Grouping", selection: Binding(
                get: { controller.query.groupBy },
                set: { next in
                    var q = controller.query
                    q.groupBy = next
                    Task { await controller.applyQuery(q, recordFilterHistory: false) }
                }
            )) {
                Text("Column").tag("column")
                Text("Priority").tag("priority")
                Text("Project").tag("project")
                Text("Label key").tag("label")
                Text("Actor").tag("actor")
            }

            if controller.query.groupBy == "label" {
                TextField("Label key (e.g. area)", text: Binding(
                    get: { controller.query.groupLabelKey },
                    set: { next in
                        var q = controller.query
                        q.groupLabelKey = next.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        Task { await controller.applyQuery(q, recordFilterHistory: false) }
                    }
                ))
                .toolrollField()
            }

            Picker("Ordering", selection: Binding(
                get: { controller.query.sort },
                set: { next in
                    var q = controller.query
                    q.sort = next
                    Task { await controller.applyQuery(q, recordFilterHistory: false) }
                }
            )) {
                Text("Manual").tag("manual")
                Text("Priority").tag("priority")
                Text("Updated").tag("updated")
                Text("Created").tag("created")
                Text("Due date").tag("due")
            }

            Toggle("Order completed by recency", isOn: Binding(
                get: { controller.query.orderCompletedByRecency },
                set: { next in
                    var q = controller.query
                    q.orderCompletedByRecency = next
                    Task { await controller.applyQuery(q, recordFilterHistory: false) }
                }
            ))
            Toggle("Show completed items", isOn: Binding(
                get: { controller.query.showCompleted == "all" },
                set: { next in
                    var q = controller.query
                    q.showCompleted = next ? "all" : "hide"
                    Task { await controller.applyQuery(q, recordFilterHistory: false) }
                }
            ))
            Toggle("Show sub-items", isOn: Binding(
                get: { controller.query.showSubItems },
                set: { next in
                    var q = controller.query
                    q.showSubItems = next
                    Task { await controller.applyQuery(q, recordFilterHistory: false) }
                }
            ))
            Toggle("Show empty groups", isOn: Binding(
                get: { controller.query.showEmptyGroups },
                set: { next in
                    var q = controller.query
                    q.showEmptyGroups = next
                    Task { await controller.applyQuery(q, recordFilterHistory: false) }
                }
            ))
        }
        .font(.system(size: 12))
        .padding(14)
        .frame(width: 280)
    }
}

public struct RoadmapFilterPopover: View {
    @ObservedObject public var controller: RoadmapController
    @State private var labelDraft: String = ""

    public init(controller: RoadmapController) {
        self.controller = controller
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Filter")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(RoadmapColors.ink)

            Picker("Column", selection: Binding(
                get: { controller.query.columns.first ?? "" },
                set: { v in
                    var q = controller.query
                    q.columns = v.isEmpty ? [] : [v]
                    Task { await controller.applyQuery(q) }
                }
            )) {
                Text("Any column").tag("")
                ForEach(controller.board?.columns ?? [], id: \.id) { c in
                    Text(c.name).tag(c.id)
                }
            }

            Picker("Priority", selection: Binding(
                get: { controller.query.priorities.first.map(String.init) ?? "" },
                set: { v in
                    var q = controller.query
                    q.priorities = Int(v).map { [$0] } ?? []
                    Task { await controller.applyQuery(q) }
                }
            )) {
                Text("Any priority").tag("")
                Text("High").tag("3")
                Text("Medium").tag("2")
                Text("Low").tag("1")
                Text("None").tag("0")
            }

            Picker("Project", selection: Binding(
                get: { controller.query.repo ?? "" },
                set: { v in
                    var q = controller.query
                    q.repo = v.isEmpty ? nil : v
                    Task { await controller.applyQuery(q) }
                }
            )) {
                Text("All projects").tag("")
                ForEach(controller.board?.projects ?? [], id: \.path) { p in
                    Text(p.name).tag(p.path)
                }
            }

            Picker("Linked tasks", selection: Binding(
                get: { controller.query.hasLinks ?? "" },
                set: { v in
                    var q = controller.query
                    q.hasLinks = v.isEmpty ? nil : v
                    Task { await controller.applyQuery(q) }
                }
            )) {
                Text("Any").tag("")
                Text("Has linked task").tag("any")
                Text("Waiting on you").tag("needs-you")
                Text("No linked task").tag("none")
            }

            HStack(spacing: 6) {
                TextField("Label (area=mac)", text: $labelDraft)
                    .toolrollField()
                Button("Add") {
                    let raw = labelDraft.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    guard !raw.isEmpty else { return }
                    let token = raw.contains("=") ? raw : "tag=\(raw)"
                    var q = controller.query
                    if !q.whereLabels.contains(token) { q.whereLabels.append(token) }
                    labelDraft = ""
                    Task { await controller.applyQuery(q) }
                }
                .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            }

            Toggle("Include archived", isOn: Binding(
                get: { controller.query.includeArchived },
                set: { on in
                    var q = controller.query
                    q.includeArchived = on
                    Task { await controller.applyQuery(q) }
                }
            ))

            HStack {
                Button("Clear all") {
                    Task { await controller.clearAllFilters() }
                }
                .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                Spacer()
                Button("Done") { controller.showFilterPopover = false }
                    .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
            }
        }
        .font(.system(size: 12))
        .padding(14)
        .frame(width: 280)
    }
}

public struct RoadmapQuickActionPopover: View {
    @ObservedObject public var controller: RoadmapController
    public let prompt: RoadmapQuickActionPrompt
    @State private var text: String = ""
    @State private var dateDraft: Date = Date()

    public init(controller: RoadmapController, prompt: RoadmapQuickActionPrompt) {
        self.controller = controller
        self.prompt = prompt
    }

    private var targetCard: RoadmapCard? {
        guard let id = prompt.itemId else { return nil }
        return controller.flatCards.first(where: { $0.id == id })
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(prompt.itemId.map { "\(prompt.kind.title) · \($0)" } ?? prompt.kind.title)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(RoadmapColors.ink)

            content
        }
        .padding(14)
        .frame(width: 260)
        .onAppear {
            let matchingDetail = controller.selectedDetail?.item.id == prompt.itemId ? controller.selectedDetail?.item : nil
            if prompt.kind == .rename { text = targetCard?.title ?? matchingDetail?.title ?? "" }
            else if prompt.kind == .assign { text = targetCard?.assignee ?? matchingDetail?.assignee ?? "" }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch prompt.kind {
        case .status:
            if let itemId = prompt.itemId {
                ForEach(controller.board?.columns ?? [], id: \.id) { col in
                    Button(col.name) {
                        controller.activeQuickAction = nil
                        Task { _ = await controller.moveItem(itemId: itemId, toColumnId: col.id) }
                    }
                    .buttonStyle(RoadmapButtonStyle(targetCard?.columnId == col.id ? .outline : .ghost, compact: true))
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

        case .priority:
            if let itemId = prompt.itemId {
                ForEach([3, 2, 1, 0], id: \.self) { p in
                    Button(RoadmapController.priorityName(p)) {
                        controller.activeQuickAction = nil
                        Task { _ = await controller.updatePriority(itemId: itemId, priority: p) }
                    }
                    .buttonStyle(RoadmapButtonStyle(targetCard?.priority == p ? .outline : .ghost, compact: true))
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

        case .labelAdd:
            if let itemId = prompt.itemId {
                TextField("area=mac", text: $text)
                    .toolrollField()
                    .onSubmit {
                        let vals = text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                        guard !vals.isEmpty else { return }
                        controller.activeQuickAction = nil
                        Task { _ = await controller.mutateLabels(itemId: itemId, add: vals) }
                    }
            }

        case .labelRemove:
            if let itemId = prompt.itemId {
                let labels = controller.selectedDetail?.item.id == itemId ? (controller.selectedDetail?.item.allLabels ?? []) : (targetCard?.labels ?? [])
                ForEach(labels, id: \.k) { lbl in
                    Button("Remove \(lbl.k)=\(lbl.v)") {
                        controller.activeQuickAction = nil
                        Task { _ = await controller.mutateLabels(itemId: itemId, remove: ["\(lbl.k)=\(lbl.v)"]) }
                    }
                    .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                }
                TextField("key=value", text: $text)
                    .toolrollField()
                    .onSubmit {
                        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !clean.isEmpty else { return }
                        controller.activeQuickAction = nil
                        Task { _ = await controller.mutateLabels(itemId: itemId, remove: [clean]) }
                    }
            }

        case .assign:
            if let itemId = prompt.itemId {
                TextField("username", text: $text)
                    .toolrollField()
                    .onSubmit {
                        controller.activeQuickAction = nil
                        Task { _ = await controller.updateAssignee(itemId: itemId, assignee: text) }
                    }
                HStack {
                    Button("Unassign") {
                        controller.activeQuickAction = nil
                        Task { _ = await controller.updateAssignee(itemId: itemId, assignee: nil) }
                    }
                    .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                    Spacer()
                    Button("Assign") {
                        controller.activeQuickAction = nil
                        Task { _ = await controller.updateAssignee(itemId: itemId, assignee: text) }
                    }
                    .buttonStyle(RoadmapButtonStyle(.primary, compact: true))
                }
            }

        case .rename:
            if let itemId = prompt.itemId {
                TextField("New title", text: $text)
                    .toolrollField()
                    .onSubmit {
                        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !clean.isEmpty else { return }
                        controller.activeQuickAction = nil
                        Task { _ = await controller.updateTitleAndBody(itemId: itemId, title: clean, body: nil) }
                    }
            }

        case .due:
            if let itemId = prompt.itemId {
                DatePicker("Due date", selection: $dateDraft, displayedComponents: .date)
                    .labelsHidden()
                HStack {
                    Button("Clear") {
                        controller.activeQuickAction = nil
                        Task { _ = await controller.updateDueDate(itemId: itemId, dueAt: nil) }
                    }
                    .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                    Spacer()
                    Button("Set date") {
                        let fmt = DateFormatter()
                        fmt.locale = Locale(identifier: "en_US_POSIX")
                        fmt.timeZone = TimeZone(secondsFromGMT: 0)
                        fmt.dateFormat = "yyyy-MM-dd"
                        let iso = "\(fmt.string(from: dateDraft))T00:00:00.000Z"
                        controller.activeQuickAction = nil
                        Task { _ = await controller.updateDueDate(itemId: itemId, dueAt: iso) }
                    }
                    .buttonStyle(RoadmapButtonStyle(.primary, compact: true))
                }
            }

        case .project:
            if let itemId = prompt.itemId {
                Button("No project") {
                    controller.activeQuickAction = nil
                    Task { _ = await controller.updateProject(itemId: itemId, repo: nil) }
                }
                .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                ForEach(controller.board?.projects ?? [], id: \.path) { p in
                    Button(p.name) {
                        controller.activeQuickAction = nil
                        Task { _ = await controller.updateProject(itemId: itemId, repo: p.path) }
                    }
                    .buttonStyle(RoadmapButtonStyle(targetCard?.repo == p.path ? .outline : .ghost, compact: true))
                }
            }

        case .depRelates, .depBlocks, .depBlockedBy:
            if let itemId = prompt.itemId {
                TextField("Target item ID (rm-2)", text: $text)
                    .toolrollField()
                    .onSubmit {
                        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !clean.isEmpty else { return }
                        controller.activeQuickAction = nil
                        let kind = prompt.kind == .depRelates ? "relates" : "blocks"
                        Task {
                            _ = await controller.addDependency(
                                itemId: itemId,
                                kind: kind,
                                targetItemId: clean,
                                reversed: prompt.kind == .depBlockedBy
                            )
                        }
                    }
            }

        case .goProject:
            Button("All projects") {
                controller.activeQuickAction = nil
                var q = controller.query
                q.repo = nil
                Task { await controller.applyQuery(q) }
            }
            .buttonStyle(RoadmapButtonStyle(controller.query.repo == nil ? .outline : .ghost, compact: true))
            ForEach(controller.board?.projects ?? [], id: \.path) { p in
                Button(p.name) {
                    controller.activeQuickAction = nil
                    var q = controller.query
                    q.repo = p.path
                    Task { await controller.applyQuery(q) }
                }
                .buttonStyle(RoadmapButtonStyle(controller.query.repo == p.path ? .outline : .ghost, compact: true))
            }

        case .goViews:
            Button("All items") {
                controller.activeQuickAction = nil
                Task { await controller.selectSavedView(nil) }
            }
            .buttonStyle(RoadmapButtonStyle(controller.activeViewId == nil ? .outline : .ghost, compact: true))
            ForEach(controller.viewsMeta?.views ?? [], id: \.id) { v in
                Button(v.name) {
                    controller.activeQuickAction = nil
                    Task { await controller.selectSavedView(v) }
                }
                .buttonStyle(RoadmapButtonStyle(controller.activeViewId == v.id ? .outline : .ghost, compact: true))
            }
        }
    }
}

public struct RoadmapShortcutsHelpPopover: View {
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollSecondary) private var muted
    public init() {}

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Roadmap keyboard shortcuts")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(RoadmapColors.ink)
            ScrollView {
                VStack(spacing: 4) {
                    ForEach(RoadmapKeymap.allBindings) { binding in
                        HStack {
                            Text(binding.displayKeys)
                                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                .foregroundStyle(RoadmapColors.ink)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(colors.surfaceRaised, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                            Text(binding.says)
                                .font(.system(size: 12))
                                .foregroundStyle(muted)
                            Spacer()
                        }
                    }
                }
            }
            .frame(maxHeight: 340)
        }
        .padding(14)
        .frame(width: 320)
    }
}
