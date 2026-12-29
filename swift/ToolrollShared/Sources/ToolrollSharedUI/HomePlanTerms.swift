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
    @State private var expanded = PlanExpansion()
    @ScaledMetric(relativeTo: .body) private var iconWidth: CGFloat = 22
    private var adaptiveRow: AnyLayout {
        size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
    }
    @Environment(\.dynamicTypeSize) private var size

    public init(version: String, plan: PlanReview, waiting: String? = nil) {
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
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                adaptiveRow {
                    HStack {
                        StatusGlyph(.needs, size: 18)
                        Text("Plan ready").font(DesignTokens.typeCallout.weight(.semibold))
                    }.frame(maxWidth: .infinity, alignment: .leading)
                    if let waiting { Text(verbatim: waiting).font(.footnote).foregroundStyle(.secondary) }
                }
                if !plan.warnings.isEmpty {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(DesignTokens.statusFailed)
                            .accessibilityLabel("Review before approving")
                        lines(plan.warnings)
                    }
                    .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                    .background(DesignTokens.diffRemovedFill, in: RoundedRectangle(cornerRadius: 16))
                }
                Text(verbatim: plan.title).font(DesignTokens.typeTitle2.bold()).accessibilityAddTraits(.isHeader)
                if let brief = plan.reading?.brief {
                    Text(verbatim: brief.lead).font(DesignTokens.typeBody).foregroundStyle(.secondary)
                        .accessibilityLabel("Planner’s summary. \(brief.lead)")
                }
            }
            if let brief = plan.reading?.brief {
                benefits("What you’ll get", brief.gains)
                if !brief.keeps.isEmpty { benefits("Stays the same", brief.keeps, keep: true) }
            }
            if !plan.visible.isEmpty {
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
                    if !plan.access.isEmpty {
                        disclosure("Files and access") { lines(plan.access).padding(.bottom, 16) }
                        Divider()
                    }
                    if !plan.cost.isEmpty {
                        disclosure("Cost") { lines(plan.cost).padding(.bottom, 16) }
                        Divider()
                    }
                    disclosure("Full plan") {
                        VStack(alignment: .leading, spacing: 16) {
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
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .foregroundStyle(DesignTokens.textPrimary)
        .onChange(of: [version, plan.reading?.documentHash], initial: true) {
            expanded.refresh(version: version, document: plan.reading?.documentHash)
        }
    }

    private func section(_ title: String) -> some View {
        Text(verbatim: title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary).accessibilityAddTraits(.isHeader)
    }

    private func group<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 0, content: content)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
            #if os(macOS)
            .background(DesignTokens.textPrimary.opacity(0.05), in: RoundedRectangle(cornerRadius: 16))
            #endif
            .background(DesignTokens.surfaceCell, in: RoundedRectangle(cornerRadius: 16))
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name).font(.body).frame(width: iconWidth)
            .foregroundStyle(DesignTokens.tint).accessibilityHidden(true)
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
                                          number: Int? = nil, @ViewBuilder detail: () -> Detail) -> some View {
        let key = id ?? title
        let open = expanded.keys.contains(key)
        Button {
            if open { expanded.keys.remove(key) } else { expanded.keys.insert(key) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let number { Text("\(number)").monospacedDigit().frame(minWidth: iconWidth).foregroundStyle(.secondary) }
                adaptiveRow {
                    Text(verbatim: title).font(DesignTokens.typeCallout.weight(.semibold)).multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let count { Text(verbatim: count).font(.subheadline).foregroundStyle(.secondary) }
                }
                Image(systemName: open ? "chevron.down" : "chevron.right").font(.footnote)
                    .foregroundStyle(.secondary).accessibilityHidden(true)
            }.frame(minHeight: 48).contentShape(Rectangle())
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
