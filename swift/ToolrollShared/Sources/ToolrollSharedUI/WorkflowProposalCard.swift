import SwiftUI
import ToolrollShared

public enum ProposalStatus: Sendable, Equatable {
    case pending, waitingForPasskey, approvedElsewhere, replaced, expired, refused(String)

    var message: String? {
        switch self {
        case .pending: nil
        case .waitingForPasskey: "Waiting for your passkey…"
        case .approvedElsewhere: "Already approved on another device."
        case .replaced: "Replaced by a newer draft."
        case .expired: "Draft expired. Ask the Lead to draft it again."
        case .refused(let message): message
        }
    }
}

public struct WorkflowProposalCard: View {
    public typealias Preview = @MainActor (WorkflowInput) async throws -> WorkflowReview
    public typealias Confirm = @MainActor (WorkflowInput, WorkflowReview) async throws -> WorkflowResult
    private let proposal: Int
    private let title: String
    private let snapshot: LeadWorkflowDraft
    private let offline: Bool
    private let status: ProposalStatus
    private let preview: Preview
    private let confirm: Confirm
    private let openWorkflowSteps: (String) -> Void
    private let refresh: () -> Void
    @State private var loaded: ProposalReview?
    @State private var result: WorkflowResult?
    @State private var problem: String?
    @State private var editing = false
    @State private var busy = false
    @State private var attempt = UUID()
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(proposal: Int, title: String, draft: LeadWorkflowDraft, offline: Bool, status: ProposalStatus = .pending,
                preview: @escaping Preview, confirm: @escaping Confirm,
                openWorkflowSteps: @escaping (String) -> Void, refresh: @escaping () -> Void) {
        self.proposal = proposal
        self.title = title
        self.status = status
        snapshot = draft
        self.offline = offline
        self.preview = preview
        self.confirm = confirm
        self.openWorkflowSteps = openWorkflowSteps
        self.refresh = refresh
    }

    private var draft: LeadWorkflowDraft { loaded?.summary ?? snapshot }

    // The Mac's page is already cell-colored, so the card sits on a soft raised fill there.
    private var surface: Color {
        #if os(macOS)
        colors.surfaceRaised.opacity(0.5)
        #else
        colors.surfaceCell
        #endif
    }

    private var open: Bool { result == nil && status == .pending }

    private var heading: String {
        if let change = draft.change { return change.button + " crew chat?" }
        return draft.replaces == nil ? loaded?.review.title ?? title : "Change the plan?"
    }

    private var summary: String {
        if draft.kind == "draft" { return draft.setupLine }
        return [draft.replaces == nil ? nil : "Work already started stays.", open ? "Nothing changes until you approve." : nil]
            .compactMap { $0 }.joined(separator: " ")
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                Text(verbatim: heading).font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
                if !summary.isEmpty { quiet(summary).accessibilityIdentifier("proposal.setup") }
            }
            if draft.change == nil { ProposalTimeline(draft: draft, drawing: loaded?.drawing, loading: open && !offline && problem == nil) }
            Divider()
            price
            VStack(alignment: .leading, spacing: 0) {
                VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                    Text(verbatim: draft.reason).accessibilityIdentifier("proposal.reason")
                    ForEach(Array((draft.outside ?? []).enumerated()), id: \.offset) { index, line in
                        Text(verbatim: line).foregroundStyle(index == 0 ? DesignTokens.textSecondaryOpaque : DesignTokens.textPrimary)
                            .accessibilityIdentifier("proposal.outside")
                    }
                }.font(.footnote).foregroundStyle(DesignTokens.textSecondaryOpaque)
                ProposalDetails(name: loaded?.review.title ?? title, draft: draft, review: loaded)
            }
            controls
        }
        .fixedSize(horizontal: false, vertical: true)
        #if os(macOS)
        .frame(maxWidth: 520, alignment: .leading)
        #else
        .frame(maxWidth: .infinity, alignment: .leading)
        #endif
        .padding(DesignTokens.spaceLg)
        .background(surface, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.09), lineWidth: 1)
        )
        .transaction { if reduceMotion { $0.disablesAnimations = true } }
        .task(id: attempt) {
            guard !offline, status == .pending, result == nil, loaded == nil else { return }
            do {
                let next = try await ProposalReview.load(.init(proposal: proposal), fetch: preview)
                try Task.checkCancellation()
                loaded = next
            } catch where !Task.isCancelled { problem = proposalIssue(error) }
            catch {}
        }
        .onChange(of: status) { _, _ in editing = false; reload() }
        .onChange(of: offline) { _, _ in reload() }
        .onChange(of: snapshot) { _, _ in editing = false; reload() }
        .sheet(isPresented: $editing) {
            if let loaded {
                ProposalEditor(proposal: proposal, base: loaded, drawing: loaded.drawing, preview: preview, confirm: confirm) {
                    editing = false
                    reload()
                    refresh()
                }
            }
        }
    }

    private func quiet(_ words: String) -> some View {
        Text(verbatim: words).font(.subheadline).foregroundStyle(DesignTokens.textSecondaryOpaque)
    }

    private var price: some View {
        let cost = draft.price(cap: loaded?.drawing.caps.spendMicrousd)
        let amount = HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceXs) {
            Text(cost.amount).font(.body.weight(.semibold))
            if cost.estimated { quiet("estimated") }
        }
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                amount.fixedSize()
                Spacer(minLength: 0)
                if let stop = cost.stop { quiet(stop).fixedSize() }
            }
            VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                amount.fixedSize()
                if let stop = cost.stop { quiet(stop) }
            }
            VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                Text(cost.amount).font(.body.weight(.semibold))
                quiet([cost.estimated ? "estimated" : nil, cost.stop].compactMap { $0 }.joined(separator: " · "))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("proposal.cost")
    }

    @ViewBuilder private var controls: some View {
        if let result {
            Text(result.said).accessibilityIdentifier("proposal.result")
            if let href = result.href { Button("View steps") { openWorkflowSteps(href) }.buttonStyle(ThemeButtonStyle(.secondary)) }
        } else if let message = status.message {
            Text(message).accessibilityIdentifier("proposal.status")
        } else if offline {
            Label("Offline. Reconnect to approve or edit.", systemImage: "wifi.slash")
        } else if busy {
            #if os(iOS)
            Text("Waiting for your passkey…")
            #else
            Text("Confirming…")
            #endif
        } else if let problem {
            Text(problem)
            Button("Refresh") { refresh(); reload() }.buttonStyle(ThemeButtonStyle(.secondary))
        } else {
            let layout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: DesignTokens.spaceSm))
                : AnyLayout(LeadingWide(spacing: DesignTokens.spaceSm))
            layout {
                Button(action: approve) { Text(draft.change?.button ?? (draft.replaces == nil ? "Approve and start" : "Approve")).frame(maxWidth: .infinity) }
                    .buttonStyle(ThemeButtonStyle(.primary, compact: false)).accessibilityIdentifier("proposal.approve")
                if draft.change == nil {
                    Button { editing = true } label: { Text("Edit").frame(maxWidth: .infinity) }
                        .buttonStyle(ThemeButtonStyle(.secondary, compact: false)).accessibilityIdentifier("proposal.edit")
                }
            }
            .disabled(loaded == nil)
        }
    }

    private func approve() {
        guard let loaded, !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                result = try await confirm(.init(proposal: proposal), loaded.review)
                refresh()
            } catch { problem = proposalIssue(error); refresh() }
        }
    }

    private func reload() {
        loaded = nil
        problem = nil
        attempt = UUID()
    }
}

private func proposalIssue(_ error: Error) -> String {
    let message = (error as? WorkflowEditError)?.said ?? error.localizedDescription
    let lower = message.lowercased()
    if lower.contains("already approved") { return "Already approved on another device." }
    if ["changed", "replaced", "expired"].contains(where: lower.contains) {
        return "This draft expired or was replaced. Refresh to see its status."
    }
    if lower.contains("crew chat") || lower.contains("chat choice") {
        return "Check crew chat in Edit or send again with Drafted workflow to keep agents separate."
    }
    if (lower.contains("agent") || lower.contains("model")) && lower.contains("unavailable") {
        return "An agent or model isn’t available. Check Agents & Models, then refresh."
    }
    if lower.contains("draft is unavailable") || lower.contains("no longer pending") {
        return "This draft is no longer available. Refresh to check whether it was approved or replaced."
    }
    if lower.contains("mac") { return "The workflow is unavailable. Refresh or ask the Lead for a new draft." }
    if error is CancellationError { return "Approval canceled. Refresh before trying again." }
    return message
}

/// The steps top to bottom, each beside whoever does it. The person's own step is theirs to decide.
private struct ProposalTimeline: View {
    let draft: LeadWorkflowDraft
    let drawing: ProposalDrawing?
    let loading: Bool
    @ScaledMetric(relativeTo: .body) private var scaled: CGFloat = 28

    private struct Row: Identifiable {
        let id: String
        let step: LeadWorkflowStep
        let drawn: ProposalDrawing.Step?
        var removed = false
    }

    private var rows: [Row] {
        var rows = draft.steps.map { step in Row(id: step.id, step: step, drawn: drawing?.steps.first { $0.id == step.id }) }
        let gone = (draft.removed ?? []).enumerated().map {
            Row(id: "removed-\($0.offset)", step: LeadWorkflowStep(id: "removed-\($0.offset)", title: $0.element, kind: "removed"), drawn: nil, removed: true)
        }
        rows.insert(contentsOf: gone, at: max(0, rows.count - 1))
        return rows
    }

    var body: some View {
        let rows = rows, size = min(scaled, DesignTokens.targetTouch)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                let last = index == rows.count - 1
                HStack(alignment: .top, spacing: DesignTokens.spaceMd) {
                    VStack(spacing: DesignTokens.spaceXs) {
                        mark(row, size).frame(width: size, height: size)
                        if !last { Rectangle().fill(DesignTokens.separator).frame(width: 1).frame(maxHeight: .infinity) }
                    }
                    .padding(.bottom, last ? 0 : DesignTokens.spaceXs)
                    .accessibilityHidden(true)
                    words(row).frame(minHeight: size).padding(.bottom, last ? 0 : DesignTokens.spaceLg)
                }
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("proposal.step." + row.id)
            }
        }
    }

    @ViewBuilder private func mark(_ row: Row, _ size: CGFloat) -> some View {
        let agents = (row.drawn?.agents ?? []).map { String($0.prefix { $0 != " " }) }
        if let first = agents.first {
            if let second = agents.first(where: { $0 != first }) {
                ZStack {
                    AgentFace(agent: first, status: .fine, size: size * 0.62, badge: false)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    AgentFace(agent: second, status: .fine, size: size * 0.62, badge: false)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                }
            } else { AgentFace(agent: first, status: .fine, size: size, badge: false) }
        } else {
            Image(systemName: symbol(row.step.kind))
                .font(.system(size: size * 0.46, weight: .semibold))
                .foregroundStyle(DesignTokens.textSecondaryOpaque)
                .frame(width: size, height: size)
                .background(DesignTokens.surfaceRaised, in: Circle())
        }
    }

    private func symbol(_ kind: String) -> String {
        switch kind {
        case "removed": "minus"
        case "approval", "choose": "person.fill"
        case "repeat": "arrow.clockwise"
        case "report": "doc.text.fill"
        case "fan-out": "list.bullet"
        case "parallel": "square.on.square"
        default: "hammer.fill"
        }
    }

    private func decides(_ row: Row) -> Bool { row.step.kind == "approval" || row.step.kind == "choose" }

    private func words(_ row: Row) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                Text(verbatim: row.step.title).font(.body.weight(.medium))
                    .foregroundStyle(row.removed ? DesignTokens.textSecondaryOpaque : DesignTokens.textPrimary)
                Spacer(minLength: 0)
                if let change = row.removed ? "Removed" : ["new": "New", "changed": "Changed"][row.step.change ?? ""] { quiet(change) }
            }
            if decides(row) { quiet("You decide") }
            else if row.step.kind == "repeat" { quiet(row.drawn?.until.map { "Repeats until " + $0 } ?? "Repeats") }
            else if let drawn = row.drawn {
                ForEach(drawn.agents.indices, id: \.self) { quiet(drawn.agents[$0]) }
                if draft.communication == "crew", drawn.crew?.isOn != true { quiet("Works separately") }
            } else if loading, !row.removed { quiet("Loading agent…") }
            if let names = row.step.uncappedAgents, !names.isEmpty {
                Label("No spending limit for " + names.map(ProposalDrawing.name).joined(separator: ", "), systemImage: "exclamationmark.triangle")
                    .font(.subheadline)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func quiet(_ words: String) -> some View {
        Text(verbatim: words).font(.subheadline).foregroundStyle(DesignTokens.textSecondaryOpaque)
    }
}

/// Everything behind the draft: why it fits, the setups not chosen, and the exact terms the approval covers.
private struct ProposalDetails: View {
    let name: String
    let draft: LeadWorkflowDraft
    let review: ProposalReview?
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceLg) {
            Button { open.toggle() } label: {
                HStack {
                    Text("All terms").font(.subheadline)
                    Spacer(minLength: DesignTokens.spaceSm)
                    Image(systemName: open ? "chevron.up" : "chevron.down").imageScale(.small)
                        .foregroundStyle(DesignTokens.textSecondaryOpaque).accessibilityHidden(true)
                }
                #if os(iOS)
                .frame(minHeight: DesignTokens.targetTouch)
                #else
                .frame(minHeight: DesignTokens.targetDesktop)
                #endif
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "Expanded" : "Collapsed").accessibilityIdentifier("proposal.details")
            if open {
                group(nil, draft.kind == "draft" ? [] : [name, draft.setupLine])
                group("Based on", draft.evidence)
                if let options = draft.alternatives, !options.isEmpty {
                    VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                        title("Other options").accessibilityIdentifier("proposal.alternatives")
                        ForEach(options.indices, id: \.self) { index in
                            HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                                Text(JobSetup(planning: options[index].planning, communication: options[index].communication).label)
                                Spacer(minLength: 0)
                                Text(LeadWorkflowDraft.dollars(options[index].estimateMicrousd.map { Double($0) }))
                                    .foregroundStyle(DesignTokens.textSecondaryOpaque)
                            }.accessibilityElement(children: .combine)
                        }
                    }
                }
                if let review {
                    group("Exact steps and limits", ["Project: " + review.review.project] + review.terms)
                        .textSelection(.enabled).accessibilityIdentifier("proposal.terms")
                }
            }
        }
        .font(.subheadline)
    }

    private func title(_ words: String) -> some View { Text(words).fontWeight(.semibold).accessibilityAddTraits(.isHeader) }

    @ViewBuilder private func group(_ heading: String?, _ lines: [String]) -> some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                if let heading { title(heading) }
                ForEach(lines.indices, id: \.self) { Text(verbatim: lines[$0]) }
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The first button takes two thirds of the row, and the second never less than its own words need.
private struct LeadingWide: Layout {
    let spacing: CGFloat

    private func widths(_ width: CGFloat, _ views: Subviews) -> [CGFloat] {
        guard views.count > 1 else { return [width] }
        let second = max((width - spacing) / 3, views[1].sizeThatFits(.unspecified).width)
        return [max(0, width - spacing - second), second]
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions(by: CGSize(width: 340, height: 0)).width
        let heights = zip(subviews, widths(width, subviews)).map { $0.sizeThatFits(.init(width: $1, height: nil)).height }
        return CGSize(width: width, height: heights.max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        for (view, width) in zip(subviews, widths(bounds.width, subviews)) {
            view.place(at: CGPoint(x: x, y: bounds.midY), anchor: .leading, proposal: .init(width: width, height: bounds.height))
            x += width + spacing
        }
    }
}

private struct ProposalEditor: View {
    let proposal: Int
    let base: ProposalReview
    @State var drawing: ProposalDrawing
    let preview: WorkflowProposalCard.Preview
    let confirm: WorkflowProposalCard.Confirm
    let saved: () -> Void
    @State private var issue: String?
    @State private var busy = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                if let issue { Section { Text(issue).accessibilityIdentifier("proposal.issue") } }
                ForEach($drawing.steps) { $step in
                    Section {
                        TextField("Step name", text: $step.title, axis: .vertical)
                            .font(.headline).labelsHidden().accessibilityIdentifier("proposal.title." + step.id)
                        ForEach(step.prompts.indices, id: \.self) { index in
                            VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                                if step.agents.indices.contains(index) {
                                    Text(step.agents[index]).font(.footnote).foregroundStyle(DesignTokens.textSecondaryOpaque)
                                }
                                TextField("Instructions", text: Binding(get: { step.prompts[index] },
                                    set: { step.setPrompt($0, index: index) }), axis: .vertical).labelsHidden()
                            }
                        }
                        if !step.agents.isEmpty {
                            Toggle("Use crew chat", isOn: Binding(get: { step.crew != nil }, set: { step.share($0) }))
                        }
                    }
                }
            }
            .formStyle(.grouped)
            .disabled(busy)
            .navigationTitle("Edit steps")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }
                        .disabled(busy || drawing == base.drawing).accessibilityIdentifier("proposal.save")
                }
            }
        }
        .interactiveDismissDisabled(busy)
        #if os(macOS)
        .frame(minWidth: 420, minHeight: 460)
        #endif
    }

    private func save() {
        guard !busy else { return }
        busy = true
        issue = nil
        let input = WorkflowInput(proposal: proposal, stamp: base.stamp, replace: drawing)
        Task {
            defer { busy = false }
            do {
                let review = try await ProposalReview.load(input, fetch: preview)
                _ = try await confirm(input, review.review)
                saved()
            } catch { issue = proposalIssue(error) }
        }
    }
}
