import SwiftUI
import ToolrollCompanionCore
import ToolrollShared
import UIKit

// MARK: - Shared Signal Primitives for Roadmap (monochrome paper/ground, hairlines, zero amber)

struct RoadmapStatusGlyph: View {
    let role: String

    var body: some View {
        Image(systemName: symbolName)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(glyphColor)
            .accessibilityHidden(true)
    }

    private var symbolName: String {
        switch role {
        case "inbox": return "circle.dashed"
        case "next_up": return "circle"
        case "in_progress": return "circle.lefthalf.filled"
        case "done": return "checkmark.circle"
        default: return "square"
        }
    }

    private var glyphColor: Color {
        switch role {
        case "in_progress": return ToolrollTheme.info
        case "done": return ToolrollTheme.success
        default: return ToolrollTheme.muted
        }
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
                RoadmapStatusGlyph(role: columnRole)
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
                    InkChip(text: "Needs you")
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
        .navigationTitle("Item")
        .navigationBarTitleDisplayMode(.inline)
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
                RoadmapStatusGlyph(role: colRole)
                Text(item.id)
                    .font(.caption.monospaced())
                    .foregroundStyle(ToolrollTheme.muted)
                if item.needsYou {
                    InkChip(text: "Needs you")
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
                                InkChip(text: "Open")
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

            if detail.canEdit {
                HStack(spacing: 8) {
                    TextField("Add a comment…", text: $commentText, axis: .vertical)
                        .lineLimit(1...4)
                        .font(.subheadline)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))

                    Button {
                        let trimmed = commentText.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty, !sendingComment else { return }
                        sendingComment = true
                        Task {
                            let res = await appState.addRoadmapComment(itemId: item.id, body: trimmed)
                            sendingComment = false
                            if res.ok {
                                commentText = ""
                                actionFeedback += 1
                            } else {
                                actionMessage = res.message
                            }
                        }
                    } label: {
                        if sendingComment {
                            ProgressView()
                        } else {
                            Text("Post")
                        }
                    }
                    .buttonStyle(OutlineButtonStyle())
                    .disabled(commentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sendingComment)
                }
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

struct RoadmapQuickAddSheet: View {
    let appState: CompanionAppState
    let initialDraft: CompanionRoadmapDraft?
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
    @Environment(\.dismiss) private var dismiss

    init(
        appState: CompanionAppState,
        initialDraft: CompanionRoadmapDraft?,
        columns: [RoadmapColumnView],
        projects: [RoadmapProjectOption],
        defaultColumnId: String? = nil,
        reloadRequest: CompanionRoadmapBoardRequest,
        onCreated: @escaping (String?) -> Void
    ) {
        self.appState = appState
        self.initialDraft = initialDraft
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
        NavigationStack {
            Form {
                if initialDraft != nil {
                    Section {
                        Text("Review this draft before adding it to your roadmap. Nothing is saved until you tap Add.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }

                Section {
                    TextField("Title", text: $title)
                        .accessibilityIdentifier("roadmap.quickadd.title")
                    TextField("Notes (optional)", text: $notes, axis: .vertical)
                        .lineLimit(3...8)
                        .accessibilityIdentifier("roadmap.quickadd.notes")
                    TextField("Link URL (optional)", text: $linkURL)
                        .keyboardType(.URL)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .accessibilityIdentifier("roadmap.quickadd.url")
                }

                Section {
                    if !columns.isEmpty {
                        Picker("Column", selection: $columnId) {
                            ForEach(columns) { col in
                                Text(col.name).tag(col.id)
                            }
                        }
                    }
                    Picker("Priority", selection: $priority) {
                        Text("None").tag(0)
                        Text("Medium").tag(1)
                        Text("High").tag(2)
                        Text("Urgent").tag(3)
                    }
                    if !projects.isEmpty {
                        Picker("Project", selection: $selectedRepo) {
                            Text("Workspace").tag("")
                            ForEach(projects, id: \.path) { proj in
                                Text(proj.name).tag(proj.path)
                            }
                        }
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.danger)
                    }
                }
            }
            .navigationTitle("New roadmap item")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        submit()
                    } label: {
                        if saving {
                            ProgressView()
                        } else {
                            Text("Add")
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(saving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("roadmap.quickadd.submit")
                }
            }
        }
    }

    private func submit() {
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
                    dismiss()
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
        NavigationStack {
            Form {
                if loading {
                    HStack {
                        ProgressView()
                        Text("Preparing task proposal…")
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                } else if let preview {
                    if preview.quarantined {
                        Section {
                            Text("This item came from an agent or external source. Review the goal before creating a task.")
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.dangerInk)
                        }
                    }

                    Section("Proposal") {
                        if !preview.projects.isEmpty {
                            Picker("Project", selection: $repo) {
                                ForEach(preview.projects, id: \.path) { proj in
                                    Text(proj.name).tag(proj.path)
                                }
                            }
                            .onChange(of: repo) { _, newRepo in
                                guard !newRepo.isEmpty, newRepo != preview.repo else { return }
                                Task { await loadPreview(repo: newRepo) }
                            }
                        }
                        TextField("Task title", text: $title)
                        TextField("Goal", text: $goal, axis: .vertical)
                            .lineLimit(3...6)
                    }

                    if preview.requiresAdditionalAck {
                        Section {
                            Toggle("Create another linked task", isOn: $allowAdditional)
                        } footer: {
                            Text("This item already has \(preview.existingTaskIds.count) linked task(s).")
                        }
                    }

                    Section {
                        Text("Creates an unapproved task proposal, then opens it so you can review the plan and approve with your passkey.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.danger)
                    }
                }
            }
            .navigationTitle("Turn into task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        promote()
                    } label: {
                        if submitting {
                            ProgressView()
                        } else {
                            Text("Create task")
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(loading || submitting || preview == nil || repo.isEmpty || (preview?.requiresAdditionalAck == true && !allowAdditional))
                    .accessibilityIdentifier("roadmap.promote.confirm")
                }
            }
            .task {
                await loadPreview(repo: defaultRepo)
            }
        }
    }

    private func loadPreview(repo targetRepo: String?) async {
        loading = true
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
        guard let preview, !repo.isEmpty else { return }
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
        NavigationStack {
            Form {
                Section("Layout") {
                    Picker("Group by", selection: $groupBy) {
                        ForEach(RoadmapGroupBy.allCases) { option in
                            Text(option.label).tag(option)
                        }
                    }
                    Picker("Sort by", selection: $sort) {
                        ForEach(RoadmapOrdering.allCases) { option in
                            Text(option.label).tag(option)
                        }
                    }
                    Toggle("Show completed", isOn: $showCompleted)
                }

                Section("Filter") {
                    if !projects.isEmpty {
                        Picker("Project", selection: Binding(
                            get: { selectedRepo ?? "" },
                            set: { selectedRepo = $0.isEmpty ? nil : $0 }
                        )) {
                            Text("All projects").tag("")
                            ForEach(projects, id: \.path) { proj in
                                Text(proj.name).tag(proj.path)
                            }
                        }
                    }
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
                }

                if selectedRepo != nil || selectedPriority != nil || groupBy != .column || sort != .manual || !showCompleted {
                    Section {
                        Button("Reset view") {
                            groupBy = .column
                            sort = .manual
                            showCompleted = true
                            selectedRepo = nil
                            selectedPriority = nil
                        }
                    }
                }
            }
            .navigationTitle("Display & Filter")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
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
                        .font(.caption.monospaced().weight(.medium))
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
