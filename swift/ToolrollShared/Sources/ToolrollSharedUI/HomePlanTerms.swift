import SwiftUI
import ToolrollShared

struct PlanExpansion {
    private var version: String?
    private var document: String?
    var keys: Set<String> = []

    mutating func refresh(version: String, document: String?) {
        if self.version != version || self.document != document { keys.removeAll() }
        self.version = version
        self.document = document
    }
}

public struct HomePlanTerms: View {
    private let version: String
    private let plan: PlanReview
    private let waiting: String?
    private var cardTitle: String?
    private let taskPage: TaskPlanOverview?
    @State private var expanded = PlanExpansion()
    @ScaledMetric(relativeTo: .body) private var iconWidth: CGFloat = 22
    private var adaptiveRow: AnyLayout {
        size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
    }
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.toolrollThemeColors) private var colors

    public init(version: String, plan: PlanReview, waiting: String? = nil, cardTitle: String? = nil,
                taskPage: TaskPlanOverview? = nil) {
        self.taskPage = taskPage
        self.cardTitle = cardTitle
        self.version = version
        self.plan = plan
        self.waiting = waiting
    }

    init(version: String, plan: PlanReview, opening keys: Set<String>) {
        self.init(version: version, plan: plan)
        var state = PlanExpansion()
        state.refresh(version: version, document: plan.reading?.documentHash)
        state.keys = keys
        _expanded = State(initialValue: state)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: cardTitle == nil ? DesignTokens.spaceXl : DesignTokens.spaceSm) {
            if cardTitle != nil {
                if !plan.builderAndLimit.isEmpty {
                    Text(verbatim: plan.builderAndLimit).font(DesignTokens.typeFootnote.weight(.medium)).foregroundStyle(.secondary)
                }
                if !plan.summary.isEmpty, plan.summary != cardTitle {
                    Text(verbatim: plan.summary).font(DesignTokens.typeCallout).lineLimit(2)
                }
                warnings
                planningNotes
                fullPlan
            } else {
                detail
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .foregroundStyle(DesignTokens.textPrimary)
        .onChange(of: [version, plan.reading?.documentHash], initial: true) {
            expanded.refresh(version: version, document: plan.reading?.documentHash)
        }
    }

    @ViewBuilder private var warnings: some View {
        if !plan.warnings.isEmpty {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(DesignTokens.statusFailed)
                    .accessibilityLabel("Review before approving")
                lines(plan.warnings)
            }
            .padding(cardTitle == nil ? DesignTokens.spaceLg : DesignTokens.spaceSm).frame(maxWidth: .infinity, alignment: .leading)
            .background(DesignTokens.diffRemovedFill, in: RoundedRectangle(cornerRadius: 16))
        }
    }

    @ViewBuilder private var planningNotes: some View {
        ForEach(Array(plan.planningNotes.enumerated()), id: \.offset) { _, note in
            Text(verbatim: note.words).font(DesignTokens.typeFootnote)
                .foregroundStyle(DesignTokens.textSecondaryOpaque)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var fullPlan: some View {
        disclosure("Full plan") {
            VStack(alignment: .leading, spacing: 16) {
                if cardTitle != nil {
                    if let waiting { Text(verbatim: waiting).font(.footnote).foregroundStyle(.secondary) }
                    if let brief = plan.reading?.brief { Text(verbatim: brief.lead) }
                    if plan.reading?.document == nil {
                        ForEach(plan.steps.indices, id: \.self) { index in Text(verbatim: plan.steps[index].detail) }
                    }
                }
                lines(plan.terms)
                if !plan.usual.isEmpty {
                    if let label = plan.usualLabel, !label.isEmpty { section(label) }
                    lines(plan.usual)
                }
                if let document = plan.reading?.document {
                    Text(verbatim: document).font(DesignTokens.typeCallout).textSelection(.enabled)
                }
                if let stamp = plan.reading?.plannedAt, let date = try? Date(stamp, strategy: .iso8601.time(includingFractionalSeconds: true)) {
                    Text("Planned \(date, style: .relative) ago").font(.footnote).foregroundStyle(.secondary)
                }
                if !plan.details.isEmpty { lines(plan.details).foregroundStyle(.secondary) }
                Text(verbatim: version).font(DesignTokens.typeMono).foregroundStyle(.secondary).textSelection(.enabled)
            }.padding(.bottom, 16)
        }
    }

    @ViewBuilder private var detail: some View {
        VStack(alignment: .leading, spacing: 8) {
            adaptiveRow {
                HStack {
                    StatusGlyph(.needs, size: 18)
                    Text("Plan ready").font(DesignTokens.typeCallout.weight(.semibold))
                }.frame(maxWidth: .infinity, alignment: .leading)
                if let waiting { Text(verbatim: waiting).font(.footnote).foregroundStyle(.secondary) }
            }
            if taskPage == nil { warnings }
            if plan.reading?.brief != nil || plan.summary != taskPage?.request {
                Text(verbatim: plan.title).font(DesignTokens.typeTitle2.bold()).accessibilityAddTraits(.isHeader)
            }
            if let brief = plan.reading?.brief {
                Text(verbatim: brief.lead).font(DesignTokens.typeBody).foregroundStyle(.secondary)
                    .accessibilityLabel("Planner’s summary. \(brief.lead)")
            } else if let taskPage, let goal = plan.groups.first?.checks.first?.statement, goal != taskPage.request {
                Text(verbatim: goal).font(DesignTokens.typeBody).fixedSize(horizontal: false, vertical: true)
            }
        }
        if let brief = plan.reading?.brief {
            benefits("What you’ll get", brief.gains)
            if !brief.keeps.isEmpty { benefits("Stays the same", brief.keeps, keep: true) }
        }
        if let taskPage {
            taskTerms(taskPage)
        } else if !plan.visible.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                section("Before you approve")
                group { lines(plan.visible).padding(.vertical, 16) }
            }
        }
        VStack(spacing: 12) {
            if plan.checkCount > 0 {
                group {
                    disclosure("Done when", plan.checkCount == 1 ? "1 check" : "\(plan.checkCount) checks") {
                        ForEach(plan.groups, id: \.title) { group in
                            HStack(alignment: .top, spacing: 8) {
                                symbol(group.symbol)
                                VStack(alignment: .leading, spacing: 6) {
                                    section(group.title)
                                    ForEach(Array(group.checks.enumerated()), id: \.offset) { _, check in
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(verbatim: check.name).font(DesignTokens.typeCallout.weight(.semibold))
                                            if check.statement != check.name {
                                                Text(verbatim: check.statement).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                                            }
                                        }.accessibilityElement(children: .combine)
                                    }
                                }
                            }.padding(.bottom, 16)
                        }
                    }
                }
            }
            if !plan.steps.isEmpty {
                group {
                    disclosure("Steps", plan.steps.count == 1 ? "1 step" : "\(plan.steps.count) steps") {
                        let count = expanded.keys.contains("all") ? plan.steps.count : min(4, plan.steps.count)
                        ForEach(0..<count, id: \.self) { index in
                            let step = plan.steps[index]
                            disclosure(step.title, id: "step-\(index)", number: index + 1) {
                                Text(verbatim: step.detail).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                                    .padding(.leading, iconWidth + 8).padding(.bottom, 12)
                            }
                        }
                        if plan.steps.count > count {
                            Button { expanded.keys.insert("all") } label: {
                                Text("Show \(plan.steps.count - count) more")
                                    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                                    .padding(.leading, iconWidth + 8).contentShape(Rectangle())
                            }.buttonStyle(.plain).foregroundStyle(DesignTokens.tintAction)
                                .accessibilityIdentifier("plan.more")
                        }
                    }
                }
            }
            group {
                if taskPage == nil, !plan.access.isEmpty {
                    disclosure("Files and access") { lines(plan.access).padding(.bottom, 16) }
                    Divider()
                }
                if taskPage == nil, !plan.cost.isEmpty {
                    disclosure("Cost") { lines(plan.costRows).padding(.bottom, 16) }
                    Divider()
                }
                fullPlan
            }
            if taskPage == nil { planningNotes }
        }
    }

    private func taskTerms(_ page: TaskPlanOverview) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            ForEach(Array(page.risks.enumerated()), id: \.offset) { _, risk in
                Label {
                    Text(verbatim: risk.term.label + " · " + risk.term.words)
                        .font(DesignTokens.typeCallout.weight(.semibold))
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(risk.high ? DesignTokens.statusFailed : DesignTokens.textSecondaryOpaque)
                }
                .padding(risk.high ? DesignTokens.spaceSm : 0)
                .background(risk.high ? DesignTokens.diffRemovedFill : Color.clear, in: RoundedRectangle(cornerRadius: DesignTokens.spaceSm))
            }
            let hasTerms = !plan.access.isEmpty || !plan.cost.isEmpty || !page.details.isEmpty
            if hasTerms || !page.notices.isEmpty || !page.visible.isEmpty { section("Before you approve") }
            if !page.notices.isEmpty { lines(page.notices) }
            if hasTerms {
                group {
                    if !plan.access.isEmpty {
                        termDisclosure("Files and access", preview: page.access, rows: plan.access)
                    }
                    if !plan.cost.isEmpty {
                        if !plan.access.isEmpty { Divider() }
                        termDisclosure("Cost", preview: page.cost, rows: plan.costRows)
                    }
                    if !page.details.isEmpty {
                        if !plan.access.isEmpty || !plan.cost.isEmpty { Divider() }
                        disclosure("Details") { lines(page.details).padding(.bottom, DesignTokens.spaceLg) }
                    }
                }
            }
            if !page.visible.isEmpty { lines(page.visible) }
            planningNotes
        }
    }

    private func termDisclosure(_ title: String, preview: [String], rows: [ApprovalTerm]) -> some View {
        let summary = preview.isEmpty || expanded.keys.contains(title) ? nil : preview.joined(separator: "\n")
        return disclosure(title, summary, stacked: true) {
            lines(rows).padding(.bottom, DesignTokens.spaceLg)
        }
    }

    private func section(_ title: String) -> some View {
        Text(verbatim: title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary).accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private func group<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        let rows = VStack(alignment: .leading, spacing: 0, content: content)
            .frame(maxWidth: .infinity, alignment: .leading)
        rows.padding(.horizontal, DesignTokens.spaceLg)
            #if os(macOS)
            .background(DesignTokens.textPrimary.opacity(0.05), in: RoundedRectangle(cornerRadius: 16))
            #endif
            .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: 16))
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name).font(.body).frame(width: iconWidth)
            .foregroundStyle(colors.tint).accessibilityHidden(true)
    }

    private func icon(_ title: String) -> String {
        let symbols = [("garden", "leaf"), ("sound", "waveform"), ("camera", "camera"),
                       ("fire", "flame"), ("phone", "iphone"), ("time", "clock"), ("day", "clock"), ("sign-out", "rectangle.portrait.and.arrow.right"), ("sign", "key")]
        return symbols.first { title.localizedCaseInsensitiveContains($0.0) }?.1 ?? "square.stack"
    }

    private func benefits(_ title: String, _ items: [PlanBenefit], keep: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            adaptiveRow {
                section(title).accessibilityLabel("\(title). Planner’s summary")
                    .frame(maxWidth: .infinity, alignment: .leading)
                if !keep { Text("Summary").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true) }
            }
            group {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        HStack(alignment: .top, spacing: 12) {
                            symbol(keep ? "lock" : icon(item.title))
                            VStack(alignment: .leading, spacing: 3) {
                                Text(verbatim: item.title).font(DesignTokens.typeCallout.weight(.semibold))
                                Text(verbatim: item.line).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                            }
                        }.frame(minHeight: 48, alignment: .leading).accessibilityElement(children: .combine)
                    }
                }.padding(.vertical, 16)
            }
        }
    }

    @ViewBuilder
    private func disclosure<Detail: View>(_ title: String, _ count: String? = nil, id: String? = nil,
                                          number: Int? = nil, stacked: Bool = false, @ViewBuilder detail: () -> Detail) -> some View {
        let key = id ?? title
        let open = expanded.keys.contains(key)
        Button {
            if open { expanded.keys.remove(key) } else { expanded.keys.insert(key) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let number { Text("\(number)").monospacedDigit().frame(minWidth: iconWidth).foregroundStyle(.secondary) }
                let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: DesignTokens.spaceXs)) : adaptiveRow
                layout {
                    Text(verbatim: title).font(DesignTokens.typeCallout.weight(.semibold)).multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let count {
                        Text(verbatim: count).font(.subheadline)
                            .foregroundStyle(stacked ? DesignTokens.textSecondaryOpaque : DesignTokens.textSecondary)
                    }
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, stacked ? DesignTokens.spaceSm : 0)
                Image(systemName: open ? "chevron.down" : "chevron.right").font(.footnote)
                    .foregroundStyle(.secondary).accessibilityHidden(true)
            }.frame(minHeight: cardTitle == nil ? 48 : homeTarget).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel([number.map(String.init), title, count].compactMap { $0 }.joined(separator: ", "))
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("plan." + key)
        if open { detail() }
    }

    private func lines(_ terms: [ApprovalTerm]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(terms.enumerated()), id: \.offset) { _, term in
                VStack(alignment: .leading, spacing: 3) {
                    if !term.label.isEmpty {
                        let title = term.label == "Usual" ? plan.usualLabel ?? term.label : term.label
                        Text(verbatim: title).font(DesignTokens.typeCallout.weight(.semibold))
                    }
                    Text(verbatim: term.words).font(DesignTokens.typeCallout).textSelection(.enabled)
                }.accessibilityElement(children: .combine)
            }
        }
    }
}

public struct HomePlanActions<Approve: View>: View {
    private let request: (String) -> Void
    private let approve: Approve
    @State private var editing = false
    @State private var draft = ""
    @FocusState private var focused: Bool
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.toolrollThemeColors) private var colors

    private var noteAxis: Axis {
        #if os(macOS)
        .horizontal
        #else
        .vertical
        #endif
    }

    public init(request: @escaping (String) -> Void, @ViewBuilder approve: () -> Approve) {
        self.request = request
        self.approve = approve()
    }

    public var body: some View {
        let note = FeedbackNote(draft)
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            if editing {
                TextField("What should change?", text: $draft, axis: noteAxis)
                    .textFieldStyle(.plain).lineLimit(1...5).modifier(NoteFocus(focus: $focused))
                    .padding(.horizontal, DesignTokens.spaceMd).frame(minHeight: homeTarget)
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
                    .accessibilityIdentifier("home.plan.note")
                FeedbackCount(note)
            }
            layout {
                if editing {
                    Button("Request changes") { request(note.text) }
                        .buttonStyle(ThemeButtonStyle()).disabled(!note.canSend).accessibilityIdentifier("home.plan.request")
                    Button("Cancel") { editing = false }.buttonStyle(ThemeButtonStyle(.secondary))
                } else {
                    approve
                    Button("Edit") { editing = true }
                        .buttonStyle(ThemeButtonStyle(.secondary)).accessibilityIdentifier("home.edit")
                }
            }
            .environment(\.inlineCardActions, true)
        }
    }
}
