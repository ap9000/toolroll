import SwiftUI
import ToolrollCompanionCore
import ToolrollShared
import UIKit

// MARK: - Shared Signal Primitives for Roadmap (monochrome paper/ground, hairlines, zero amber)

struct RoadmapStatusGlyph: View {
    let role: String

    var needsYou = false

    var body: some View {
        Group {
            if needsYou {
                StatusGlyph(tone: .needs)
            } else {
                switch role {
                case "inbox": Image(systemName: "tray").foregroundStyle(.secondary)
                case "in_progress": StatusGlyph(tone: .live)
                case "done": StatusGlyph(tone: .done)
                default: StatusGlyph(tone: .neutral)
                }
            }
        }
        .font(.footnote)
        .accessibilityHidden(true)
    }
}

struct RoadmapPriorityBars: View {
    let priority: Int

    var body: some View {
        if priority > 0 {
            HStack(alignment: .bottom, spacing: 1.5) {
                ForEach(1...3, id: \.self) { level in
                    RoundedRectangle(cornerRadius: 0.75)
                        .fill(barColor(level: level))
                        .frame(width: 2.5, height: CGFloat(level * 3 + 2))
                }
            }
            .accessibilityLabel(RoadmapPriorityLabel.name(priority))
        }
    }

    private func barColor(level: Int) -> Color {
        guard priority >= level else { return ToolrollTheme.border }
        return priority == 3 ? ToolrollTheme.danger : ToolrollTheme.ink
    }
}

enum RoadmapPriorityLabel {
    static func name(_ priority: Int) -> String {
        switch priority {
        case 3: return "Urgent"
        case 2: return "High"
        case 1: return "Medium"
        default: return "No priority"
        }
    }

    static func nextCycle(_ priority: Int) -> Int {
        (priority + 1) % 4
    }
}

func roadmapShortDate(_ iso: String?) -> String {
    guard let iso, iso.count >= 10 else { return "" }
    let parts = iso.prefix(10).split(separator: "-")
    guard parts.count == 3, let month = Int(parts[1]), let day = Int(parts[2]), (1...12).contains(month) else { return "" }
    let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    return "\(months[month - 1]) \(day)"
}

func roadmapActorLabel(_ actor: RoadmapActor) -> String {
    if let agent = actor.agent, !agent.isEmpty {
        return "\(agent) via \(actor.person)"
    }
    return actor.person
}

/// Signal-styled Roadmap card for board columns (iPhone pager & iPad multi-column board).
/// Zero descriptions or inline action buttons directly on cards; solid ink border ONLY when `card.needsYou`.
struct RoadmapBoardCardView: View {
    let card: RoadmapCard
    let columnRole: String
    var isSelected: Bool = false
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 6) {
                RoadmapStatusGlyph(role: columnRole, needsYou: card.needsYou)
                    .padding(.top, 2)
                Text(card.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if card.priority > 0 {
                    RoadmapPriorityBars(priority: card.priority)
                        .padding(.top, 3)
                }
            }

            HStack(spacing: 6) {
                if card.needsYou {
                    Text("Needs you").font(.caption).foregroundStyle(.secondary)
                }
                if let project = card.projectName, !project.isEmpty {
                    Text(project)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(ToolrollTheme.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        .lineLimit(1)
                }
                if let firstLabel = card.labels.first {
                    let text = firstLabel.k.isEmpty ? firstLabel.v : "\(firstLabel.k)=\(firstLabel.v)"
                    Text(text)
                        .font(.caption2)
                        .foregroundStyle(ToolrollTheme.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .overlay(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .strokeBorder(ToolrollTheme.border, lineWidth: 1)
                        )
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if card.subItemsTotal > 0 {
                    Label("\(card.subItemsDone)/\(card.subItemsTotal)", systemImage: "checklist")
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(ToolrollTheme.muted)
                }
                if card.commentsCount > 0 {
                    Label("\(card.commentsCount)", systemImage: "text.bubble")
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(ToolrollTheme.muted)
                }
                if let task = card.linkedTasks.first {
                    Circle()
                        .fill(task.needsYou ? appearance.signal : (task.statusTone == "info" ? ToolrollTheme.info : ToolrollTheme.success))
                        .frame(width: 6, height: 6)
                        .accessibilityLabel("Linked task \(task.statusWord)")
                }
            }
        }
        .padding(12)
        .background(isSelected ? ToolrollTheme.raised : ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(
                    card.needsYou ? appearance.signal : (isSelected ? ToolrollTheme.ink : ToolrollTheme.border),
                    lineWidth: card.needsYou || isSelected ? 1.5 : 1
                )
        )
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("roadmap.card.\(card.id)")
    }
}

// MARK: - Item Detail (pushed on iPhone, right inspector on iPad)

struct RoadmapDetailView: View {
    let appState: CompanionAppState
    let itemId: String
    var reloadRequest: CompanionRoadmapBoardRequest = .init()
    var onOpenTask: (String) -> Void
    var onDismissInspector: (() -> Void)? = nil

    @State private var showPromote = false
    @State private var showAddLabel = false
    @State private var newLabelText = ""
    @State private var commentText = ""
    @State private var sendingComment = false
    @State private var showProvenance = false
    @State private var actionMessage: String?
    @State private var actionFeedback = 0
    @Environment(\.toolrollAppearance) private var appearance

    private var state: Loadable<RoadmapItemDetailResponse> { appState.roadmapDetail(itemId) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let detail = state.value {
                    detailContent(detail)
                } else if state.isLoading {
                    ProgressView("Loading item…")
                        .frame(maxWidth: .infinity, minHeight: 160)
                } else if let failure = state.failure {
                    VStack(spacing: 10) {
                        Text(failure)
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.muted)
                            .multilineTextAlignment(.center)
                        Button("Try again") {
                            Task { await appState.loadRoadmapItem(id: itemId) }
                        }
                        .buttonStyle(OutlineButtonStyle())
                    }
                    .frame(maxWidth: .infinity, minHeight: 160)
                }
            }
            .padding(16)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let detail = state.value, detail.canEdit {
                let trimmed = commentText.trimmingCharacters(in: .whitespacesAndNewlines)
                InlineComposer(text: $commentText, prompt: "Add a comment…", action: "Post",
                               busy: sendingComment, enabled: !trimmed.isEmpty) {
                    guard !sendingComment else { return }
                    sendingComment = true
                    Task {
                        let res = await appState.addRoadmapComment(itemId: detail.item.id, body: trimmed)
                        sendingComment = false
                        if res.ok {
                            commentText = ""
                            actionFeedback += 1
                        } else {
                            actionMessage = res.message
                        }
                    }
                }
                .composerDock()
            }
        }
        .navigationTitle("Item")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            if let onDismissInspector {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        onDismissInspector()
                    } label: {
                        Image(systemName: "xmark")
                    }
                    .accessibilityLabel("Close inspector")
                }
            }
        }
        .task(id: itemId) {
            await appState.loadRoadmapItem(id: itemId, quiet: state.value != nil)
        }
        .onChange(of: appState.liveRoadmapTick) { _, _ in
            Task { await appState.loadRoadmapItem(id: itemId, quiet: true) }
        }
        .sheet(isPresented: $showPromote) {
            if let detail = state.value {
                RoadmapPromoteSheet(
                    appState: appState,
                    itemId: detail.item.id,
                    defaultRepo: detail.item.repo,
                    reloadRequest: reloadRequest
                ) { taskId in
                    showPromote = false
                    onOpenTask(taskId)
                }
            }
        }
        .alert("Add label", isPresented: $showAddLabel) {
            TextField("area=ios", text: $newLabelText)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
            Button("Add") {
                let raw = newLabelText.trimmingCharacters(in: .whitespacesAndNewlines)
                newLabelText = ""
                guard !raw.isEmpty else { return }
                Task {
                    let res = await appState.mutateRoadmapLabel(itemId: itemId, add: [raw], reload: reloadRequest)
                    if !res.ok { actionMessage = res.message } else { actionFeedback += 1 }
                }
            }
            Button("Cancel", role: .cancel) { newLabelText = "" }
        } message: {
            Text("Use key=value (for example area=ios) or a short tag.")
        }
        .sensoryFeedback(.impact(weight: .light), trigger: actionFeedback)
    }

    @ViewBuilder
    private func detailContent(_ detail: RoadmapItemDetailResponse) -> some View {
        let item = detail.item
        let colRole = detail.columns.first(where: { $0.id == item.columnId })?.role ?? "inbox"

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                RoadmapStatusGlyph(role: colRole, needsYou: item.needsYou)
                Text(item.id)
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
                if item.needsYou {
                    Text("Needs you").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button {
                    UIPasteboard.general.string = item.id
                    actionMessage = "Copied \(item.id)."
                    actionFeedback += 1
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                .accessibilityLabel("Copy item ID")
            }

            Text(item.title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let msg = actionMessage {
                Text(msg)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
            }
        }

        // Sole primary CTA on item detail: Turn into task (opens TaskDetailView for Gate 2 passkey approval).
        if detail.canPromote {
            Button {
                dismissKeyboard()
                showPromote = true
            } label: {
                Label("Turn into task", systemImage: "arrow.right.circle")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(SignalButtonStyle())
            .accessibilityIdentifier("roadmap.detail.promote")
        }

        // Properties card
        VStack(spacing: 0) {
            propertyRow(title: "Status") {
                if detail.canEdit {
                    Menu {
                        ForEach(detail.columns) { col in
                            Button {
                                Task {
                                    let res = await appState.moveRoadmapItem(
                                        itemId: item.id, toColumn: col.id, version: item.version, reload: reloadRequest
                                    )
                                    if !res.ok { actionMessage = res.message } else { actionFeedback += 1 }
                                }
                            } label: {
                                Label(col.name, systemImage: col.id == item.columnId ? "checkmark" : "circle")
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(detail.columns.first(where: { $0.id == item.columnId })?.name ?? item.columnId)
                            Image(systemName: "chevron.up.chevron.down").font(.caption2)
                        }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                    }
                } else {
                    Text(detail.columns.first(where: { $0.id == item.columnId })?.name ?? item.columnId)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.muted)
                }
            }

            Divider().background(ToolrollTheme.hairline)

            propertyRow(title: "Priority") {
                if detail.canEdit {
                    Menu {
                        ForEach([3, 2, 1, 0], id: \.self) { level in
                            Button {
                                Task {
                                    let req = CompanionRoadmapUpdateRequest(
                                        itemId: item.id, version: item.version, priority: level, idempotencyKey: UUID().uuidString
                                    )
                                    let res = await appState.updateRoadmapItem(req, reload: reloadRequest)
                                    if !res.ok { actionMessage = res.message } else { actionFeedback += 1 }
                                }
                            } label: {
                                Label(RoadmapPriorityLabel.name(level), systemImage: item.priority == level ? "checkmark" : "line.3.horizontal")
                            }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            RoadmapPriorityBars(priority: item.priority)
                            Text(RoadmapPriorityLabel.name(item.priority))
                            Image(systemName: "chevron.up.chevron.down").font(.caption2)
                        }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                    }
                } else {
                    Text(RoadmapPriorityLabel.name(item.priority))
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.muted)
                }
            }

            if !detail.projects.isEmpty || item.projectName != nil {
                Divider().background(ToolrollTheme.hairline)
                propertyRow(title: "Project") {
                    if detail.canEdit && !detail.projects.isEmpty {
                        Menu {
                            ForEach(detail.projects, id: \.path) { proj in
                                Button {
                                    Task {
                                        let req = CompanionRoadmapUpdateRequest(
                                            itemId: item.id, version: item.version, repo: proj.path, idempotencyKey: UUID().uuidString
                                        )
                                        let res = await appState.updateRoadmapItem(req, reload: reloadRequest)
                                        if !res.ok { actionMessage = res.message } else { actionFeedback += 1 }
                                    }
                                } label: {
                                    Label(proj.name, systemImage: item.repo == proj.path ? "checkmark" : "folder")
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Text(item.projectName ?? "Choose project")
                                Image(systemName: "chevron.up.chevron.down").font(.caption2)
                            }
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                        }
                    } else {
                        Text(item.projectName ?? "Workspace")
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
            }

            if let due = item.dueAt, !due.isEmpty {
                Divider().background(ToolrollTheme.hairline)
                propertyRow(title: "Due") {
                    Text(roadmapShortDate(due))
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.ink)
                }
            }
        }
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))

        // Labels
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Labels")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                Spacer()
                if detail.canEdit {
                    Button {
                        showAddLabel = true
                    } label: {
                        Label("Add", systemImage: "plus")
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(ToolrollTheme.ink)
                }
            }
            if item.allLabels.isEmpty {
                Text("None")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
            } else {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 90), spacing: 6)], alignment: .leading, spacing: 6) {
                    ForEach(Array(item.allLabels.enumerated()), id: \.offset) { _, label in
                        let raw = label.k.isEmpty ? label.v : "\(label.k)=\(label.v)"
                        HStack(spacing: 4) {
                            Text(raw)
                                .font(.caption)
                                .foregroundStyle(ToolrollTheme.ink)
                                .lineLimit(1)
                            if detail.canEdit {
                                Button {
                                    Task {
                                        let res = await appState.mutateRoadmapLabel(itemId: item.id, remove: [raw], reload: reloadRequest)
                                        if !res.ok { actionMessage = res.message } else { actionFeedback += 1 }
                                    }
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 9, weight: .semibold))
                                        .foregroundStyle(ToolrollTheme.muted)
                                }
                                .accessibilityLabel("Remove \(raw)")
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(ToolrollTheme.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(ToolrollTheme.border, lineWidth: 1))
                    }
                }
            }
        }

        // Body & links
        if !item.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Notes")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                Text(item.body)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.body)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
            }
        }

        if !item.links.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Links")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                ForEach(Array(item.links.enumerated()), id: \.offset) { _, link in
                    if let url = URL(string: link.url) {
                        Link(destination: url) {
                            HStack(spacing: 8) {
                                Image(systemName: "link")
                                    .font(.caption)
                                Text(link.label.isEmpty ? link.url : link.label)
                                    .font(.subheadline)
                                    .lineLimit(1)
                                Spacer()
                                Image(systemName: "arrow.up.right")
                                    .font(.caption2)
                            }
                            .foregroundStyle(ToolrollTheme.ink)
                            .padding(10)
                            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
                        }
                    }
                }
            }
        }

        // Linked tasks -> tap opens TaskDetailView (including Gate 2 passkey approval)
        if !item.allLinkedTasks.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Linked tasks")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                ForEach(item.allLinkedTasks, id: \.taskId) { task in
                    Button {
                        onOpenTask(task.taskId)
                    } label: {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(task.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .multilineTextAlignment(.leading)
                                Text(task.statusWord)
                                    .font(.caption)
                                    .foregroundStyle(task.needsYou ? appearance.signalText : ToolrollTheme.muted)
                            }
                            Spacer()
                            if task.needsYou {
                                StatusLabel(word: "Open", tone: .needs)
                            } else {
                                Image(systemName: "chevron.right")
                                    .font(.caption)
                                    .foregroundStyle(ToolrollTheme.muted)
                            }
                        }
                        .padding(12)
                        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(task.needsYou ? appearance.signal : ToolrollTheme.border, lineWidth: task.needsYou ? 1.5 : 1)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
        }

        // Sub-items & Dependencies
        if !detail.subItems.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Sub-items (\(item.subItemsDone)/\(item.subItemsTotal))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                ForEach(detail.subItems) { sub in
                    HStack(spacing: 8) {
                        RoadmapStatusGlyph(role: detail.columns.first(where: { $0.id == sub.columnId })?.role ?? "inbox")
                        Text(sub.title)
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.ink)
                        Spacer()
                    }
                    .padding(10)
                    .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
                }
            }
        }

        if !detail.deps.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Dependencies")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                ForEach(Array(detail.deps.enumerated()), id: \.offset) { _, dep in
                    HStack(spacing: 8) {
                        Text(dep.direction == "blocked_by" ? "Blocked by" : dep.kind.capitalized)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(ToolrollTheme.muted)
                        Text(dep.title)
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.ink)
                        Spacer()
                    }
                    .padding(10)
                    .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
                }
            }
        }

        // Provenance disclosure (secondary detail on demand)
        DisclosureGroup("Provenance", isExpanded: $showProvenance) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Created by \(roadmapActorLabel(item.actor)) via \(item.createdVia)")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                Text("Source trust: \(item.contentProvenance)")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                Text("Updated \(RelativeTime.date(item.updatedAt).map { RelativeTime.ago($0) } ?? roadmapShortDate(item.updatedAt))")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(ToolrollTheme.muted)
        .padding(12)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))

        // Comments
        VStack(alignment: .leading, spacing: 10) {
            Text("Comments (\(detail.comments.count))")
                .font(.caption.weight(.semibold))
                .foregroundStyle(ToolrollTheme.muted)

            ForEach(detail.comments) { comment in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(roadmapActorLabel(comment.actor))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.ink)
                        Spacer()
                        Text(RelativeTime.date(comment.createdAt).map { RelativeTime.ago($0) } ?? roadmapShortDate(comment.createdAt))
                            .font(.caption2)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    Text(comment.body)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
            }
        }
    }

    private func propertyRow<Content: View>(title: String, @ViewBuilder value: () -> Content) -> some View {
        HStack {
            Text(title)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
            Spacer()
            value()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }
}

// MARK: - Quick-Add Composer (always explicit tap to submit; never silent-submits)

struct RoadmapQuickAddComposer: View {
    let cancel: () -> Void
    let appState: CompanionAppState
    let columns: [RoadmapColumnView]
    let projects: [RoadmapProjectOption]
    let reloadRequest: CompanionRoadmapBoardRequest
    var onCreated: (String?) -> Void

    @State private var title: String
    @State private var notes: String
    @State private var linkURL: String
    @State private var columnId: String
    @State private var priority: Int = 0
    @State private var selectedRepo: String
    @State private var errorMessage: String?
    @State private var saving = false
    @State private var expanded: Bool

    init(
        appState: CompanionAppState,
        cancel: @escaping () -> Void,
        initialDraft: CompanionRoadmapDraft?,
        columns: [RoadmapColumnView],
        projects: [RoadmapProjectOption],
        defaultColumnId: String? = nil,
        reloadRequest: CompanionRoadmapBoardRequest,
        onCreated: @escaping (String?) -> Void
    ) {
        self.cancel = cancel
        _expanded = State(initialValue: initialDraft != nil)
        self.appState = appState
        self.columns = columns
        self.projects = projects
        self.reloadRequest = reloadRequest
        self.onCreated = onCreated
        _title = State(initialValue: initialDraft?.title ?? "")
        _notes = State(initialValue: initialDraft?.body ?? "")
        _linkURL = State(initialValue: initialDraft?.url ?? "")
        _columnId = State(initialValue: defaultColumnId ?? columns.first(where: { $0.role == "inbox" })?.id ?? columns.first?.id ?? "inbox")
        _selectedRepo = State(initialValue: initialDraft?.repo ?? projects.first?.path ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            DisclosureGroup("Details", isExpanded: $expanded) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        TextField("Notes", text: $notes, axis: .vertical)
                            .lineLimit(1...4)
                            .accessibilityIdentifier("roadmap.quickadd.notes")
                        TextField("Link", text: $linkURL)
                            .keyboardType(.URL)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .accessibilityIdentifier("roadmap.quickadd.url")
                        if !columns.isEmpty {
                            LabeledContent("Column") {
                                Picker("Column", selection: $columnId) {
                                    ForEach(columns) { Text($0.name).tag($0.id) }
                                }
                            }
                        }
                        LabeledContent("Priority") {
                            Picker("Priority", selection: $priority) {
                                Text("None").tag(0)
                                Text("Medium").tag(1)
                                Text("High").tag(2)
                                Text("Urgent").tag(3)
                            }
                        }
                        if !projects.isEmpty {
                            LabeledContent("Project") {
                                Picker("Project", selection: $selectedRepo) {
                                    Text("Workspace").tag("")
                                    ForEach(projects, id: \.path) { Text($0.name).tag($0.path) }
                                }
                            }
                        }
                    }
                    .textFieldStyle(.plain)
                    .pickerStyle(.menu)
                }
                .frame(maxHeight: 180)
                .scrollBounceBehavior(.basedOnSize)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .disabled(saving)
            if let errorMessage {
                Text(errorMessage).font(.footnote).foregroundStyle(ToolrollTheme.danger)
            }
            InlineComposer(text: $title, prompt: "New roadmap item", action: "Add",
                           identifier: "roadmap.quickadd", fieldIdentifier: "roadmap.quickadd.title", busy: saving,
                           enabled: !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                           cancel: cancel, submit: submit)
        }
        .composerDock()
    }

    private func submit() {
        guard !saving else { return }
        errorMessage = nil
        let cleanURL = linkURL.trimmingCharacters(in: .whitespacesAndNewlines)
        switch CompanionRoadmapDraft.validate(title: title, body: notes, url: cleanURL.isEmpty ? nil : cleanURL, repo: selectedRepo.isEmpty ? nil : selectedRepo) {
        case .failure(let problem):
            errorMessage = problem.message
            return
        case .success(let valid):
            saving = true
            let links: [RoadmapLink]? = valid.url.map { [RoadmapLink(label: "Link", url: $0)] }
            let req = CompanionRoadmapCreateRequest(
                columnId: columnId,
                repo: valid.repo,
                title: valid.title,
                body: valid.body.isEmpty ? nil : valid.body,
                priority: priority,
                links: links,
                idempotencyKey: UUID().uuidString
            )
            Task {
                let res = await appState.createRoadmapItem(req, reload: reloadRequest)
                saving = false
                if res.ok {
                    onCreated(res.itemId)
                } else {
                    errorMessage = res.message ?? "Couldn't add roadmap item."
                }
            }
        }
    }
}

// MARK: - Promote to Task Sheet (routes straight to TaskDetailView for Gate 2 passkey approval)

struct RoadmapPromoteSheet: View {
    let appState: CompanionAppState
    let itemId: String
    let defaultRepo: String?
    let reloadRequest: CompanionRoadmapBoardRequest
    var onPromoted: (String) -> Void

    @State private var preview: RoadmapPromotePreviewResponse?
    @State private var repo: String = ""
    @State private var title: String = ""
    @State private var goal: String = ""
    @State private var allowAdditional = false
    @State private var loading = true
    @State private var submitting = false
    @State private var errorMessage: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        FittedSheet {
            HStack {
                Text("Turn into task").font(.headline)
                Spacer()
                Button("Cancel") { dismiss() }.frame(minHeight: 44).disabled(submitting)
            }
            if loading {
                ProgressView("Preparing task…").frame(maxWidth: .infinity)
            } else if let preview {
                if preview.quarantined {
                    Text("This item came from an agent or external source. Review the goal before creating a task.")
                        .font(.footnote).foregroundStyle(ToolrollTheme.dangerInk)
                }
                if !preview.projects.isEmpty {
                    LabeledContent("Project") {
                        Picker("Project", selection: $repo) {
                            ForEach(preview.projects, id: \.path) { Text($0.name).tag($0.path) }
                        }
                        .pickerStyle(.menu)
                        .labelsHidden()
                        .onChange(of: repo) { _, newRepo in
                            guard !newRepo.isEmpty, newRepo != preview.repo else { return }
                            Task { await loadPreview(repo: newRepo) }
                        }
                    }
                }
                TextField("Task title", text: $title)
                    .font(.headline)
                    .padding(12)
                    .composerFill()
                TextField("Goal", text: $goal, axis: .vertical)
                    .lineLimit(4, reservesSpace: true)
                    .padding(12)
                    .composerFill()
                if preview.requiresAdditionalAck {
                    Toggle("Create another linked task", isOn: $allowAdditional)
                    Text("Linked tasks: \(preview.existingTaskIds.count)").font(.footnote)
                }
                Text("Review and approve the plan with your passkey before work starts.")
                    .font(.footnote).foregroundStyle(.secondary)
                Button("Create task") { promote() }
                    .buttonStyle(SignalButtonStyle(compact: true))
                    .disabled(submitting || repo.isEmpty || (preview.requiresAdditionalAck && !allowAdditional))
                    .accessibilityIdentifier("roadmap.promote.confirm")
            }
            if let errorMessage {
                Text(errorMessage).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                if preview == nil {
                    Button("Try again") { Task { await loadPreview(repo: defaultRepo) } }
                }
            }
        }
        .disabled(submitting)
        .interactiveDismissDisabled(submitting)
        .task { await loadPreview(repo: defaultRepo) }
    }

    private func loadPreview(repo targetRepo: String?) async {
        loading = true
        preview = nil
        errorMessage = nil
        do {
            let p = try await appState.previewPromoteRoadmapItem(itemId: itemId, repo: targetRepo)
            preview = p
            repo = p.repo ?? p.projects.first?.path ?? ""
            title = p.title
            goal = p.goal
            allowAdditional = !p.requiresAdditionalAck
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func promote() {
        guard let preview, !repo.isEmpty, !submitting else { return }
        submitting = true
        errorMessage = nil
        let req = CompanionRoadmapPromoteRequest(
            itemId: preview.itemId,
            itemVersion: preview.itemVersion,
            proposalDigest: preview.proposalDigest,
            repo: repo,
            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
            goal: goal.trimmingCharacters(in: .whitespacesAndNewlines),
            acceptance: preview.acceptance,
            planning: preview.planning,
            deliverable: preview.deliverable,
            checks: preview.checks,
            allowAdditionalTask: allowAdditional,
            idempotencyKey: UUID().uuidString
        )
        Task {
            let res = await appState.promoteRoadmapItem(req, reload: reloadRequest)
            submitting = false
            if res.ok, let taskId = res.taskId {
                onPromoted(taskId)
            } else {
                errorMessage = res.message ?? "Couldn't create task proposal."
            }
        }
    }
}

// MARK: - Display & Filter Sheet (server-side 0.9.162 grouping & ordering)

struct RoadmapDisplaySheet: View {
    @Binding var groupBy: RoadmapGroupBy
    @Binding var sort: RoadmapOrdering
    @Binding var showCompleted: Bool
    @Binding var selectedRepo: String?
    @Binding var selectedPriority: Int?
    let projects: [RoadmapProjectOption]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        FittedSheet {
            HStack {
                Text("Display and filter").font(.headline)
                Spacer()
                Button("Done") { dismiss() }.frame(minHeight: 44)
            }
            VStack(alignment: .leading, spacing: 10) {
                LabeledContent("Group by") {
                    Picker("Group by", selection: $groupBy) {
                        ForEach(RoadmapGroupBy.allCases) { option in
                            Text(option.label).tag(option)
                        }
                    }
                    .labelsHidden()
                }
                LabeledContent("Sort by") {
                    Picker("Sort by", selection: $sort) {
                        ForEach(RoadmapOrdering.allCases) { option in
                            Text(option.label).tag(option)
                        }
                    }
                    .labelsHidden()
                }
                Toggle("Show completed", isOn: $showCompleted)
                Divider()
                if !projects.isEmpty {
                    LabeledContent("Project") {
                        Picker("Project", selection: Binding(
                            get: { selectedRepo ?? "" },
                            set: { selectedRepo = $0.isEmpty ? nil : $0 }
                        )) {
                            Text("All projects").tag("")
                            ForEach(projects, id: \.path) { proj in
                                Text(proj.name).tag(proj.path)
                            }
                        }
                        .labelsHidden()
                    }
                }
                LabeledContent("Priority") {
                    Picker("Priority", selection: Binding(
                        get: { selectedPriority ?? -1 },
                        set: { selectedPriority = $0 < 0 ? nil : $0 }
                    )) {
                        Text("Any priority").tag(-1)
                        Text("Urgent").tag(3)
                        Text("High").tag(2)
                        Text("Medium").tag(1)
                        Text("None").tag(0)
                    }
                    .labelsHidden()
                }
                if selectedRepo != nil || selectedPriority != nil || groupBy != .column || sort != .manual || !showCompleted {
                    Button("Reset view") {
                        groupBy = .column
                        sort = .manual
                        showCompleted = true
                        selectedRepo = nil
                        selectedPriority = nil
                    }
                    .frame(minHeight: 44)
                }
            }
            .pickerStyle(.menu)
        }
    }
}

// MARK: - iPad Keyboard Shortcuts Legend (`?`)

struct RoadmapShortcutsSheet: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List(CompanionRoadmapKeymap.allBindings) { binding in
                HStack {
                    Text(binding.says)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.ink)
                    Spacer()
                    Text(binding.displayKeys)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(ToolrollTheme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
            }
            .navigationTitle("Roadmap shortcuts")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
