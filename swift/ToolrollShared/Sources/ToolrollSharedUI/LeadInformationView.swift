import Charts
import SwiftUI
import ToolrollShared

/// Read-only records. The surrounding chat supplies its card surface and handles navigation.
public struct LeadInformationView: View {
    private let card: ChatCard
    private let open: (ChatCardButton) -> Void

    public init(card: ChatCard, open: @escaping (ChatCardButton) -> Void) {
        self.card = card
        self.open = open
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let activity = card.activity {
                WorkInProgress(activity: activity, open: open)
            } else {
                Text(verbatim: card.title).font(.headline).accessibilityAddTraits(.isHeader)
                ForEach(card.blocks.indices, id: \.self) { index in
                    block(card.blocks[index])
                }
            }
            ForEach(card.buttons.indices, id: \.self) { index in
                let button = card.buttons[index]
                InformationButton(label: button.label) { open(button) }
            }
            if let date = RelativeTime.date(card.asOf) {
                TimelineView(.everyMinute) { context in
                    if card.activity == nil || context.date.timeIntervalSince(date) > 300 {
                        Text("Updated \(RelativeTime.ago(date, now: context.date))")
                    }
                }
                .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .font(.body)
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private func heading(_ title: String, origin: String = "records") -> some View {
        if title != card.title {
            Text(verbatim: title).font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
        }
        if origin == "report" {
            Text("Reported by the agent").font(.footnote).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private func block(_ block: ChatCardBlock) -> some View {
        switch block {
        case .divider:
            Color.clear.frame(height: 0).accessibilityHidden(true)
        case .text(let text):
            VStack(alignment: .leading, spacing: 4) {
                Text("Lead’s note").font(.footnote).foregroundStyle(.secondary)
                Text(verbatim: text)
            }
        case let .facts(title, items):
            heading(title)
            ForEach(items.indices, id: \.self) { index in
                fact(items[index].label, items[index].value)
            }
        case let .notes(title, origin, items, more):
            heading(title, origin: origin)
            ForEach(items.indices, id: \.self) { index in Text(verbatim: items[index]) }
            remainder(more)
        case let .table(title, origin, columns, rows, more):
            heading(title, origin: origin)
            if rows.isEmpty {
                if more == 0 { Text("No records").foregroundStyle(.secondary) }
            } else {
                InformationTable(columns: columns, rows: rows)
            }
            remainder(more)
        case let .chart(title, style, points):
            heading(title)
            plot(style, points)
            ForEach(points.indices, id: \.self) { index in
                fact(points[index].label, points[index].shown)
            }
        case .other:
            Text("This part can’t be shown.").foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private func remainder(_ count: Int) -> some View {
        if count > 0 { Text("\(count) more not shown").font(.footnote).foregroundStyle(.secondary) }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(verbatim: label).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            Text(verbatim: value).monospacedDigit().multilineTextAlignment(.trailing)
        }
        .accessibilityElement(children: .combine)
    }

    private func plot(_ style: String, _ points: [ChatCardChartPoint]) -> some View {
        Chart(points.indices, id: \.self) { index in
            let point = points[index]
            switch style {
            case "pie":
                SectorMark(angle: .value("Value", point.value), angularInset: 1)
                    .opacity(1 - Double(index) * 0.65 / Double(max(1, points.count - 1)))
            case "line":
                LineMark(x: .value("Label", index), y: .value("Value", point.value)).symbol(.circle)
            case "area":
                AreaMark(x: .value("Label", index), y: .value("Value", point.value)).opacity(0.35)
                LineMark(x: .value("Label", index), y: .value("Value", point.value))
            default:
                BarMark(x: .value("Label", String(index)), y: .value("Value", point.value))
            }
        }
        .foregroundStyle(Color.accentColor)
        .chartLegend(.hidden)
        .chartXAxis(.hidden)
        .frame(height: 140)
        // The following rows expose each formatted value once, including its units.
        .accessibilityHidden(true)
    }
}

private struct WorkInProgress: View {
    let activity: CardActivity
    let open: (ChatCardButton) -> Void
    @Environment(\.dynamicTypeSize) private var type
    @ScaledMetric(relativeTo: .body) private var minimumNameWidth = 80
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            VStack(alignment: .leading, spacing: 4) {
                Text("\(activity.running) running").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                if !(activity.counts.failure + activity.counts.detail).isEmpty { counts(activity.counts) }
            }
            if let unblock = activity.unblock {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: unblock.line).font(DesignTokens.typeHeadline)
                    Text(verbatim: unblock.title).foregroundStyle(.secondary)
                    Button(unblock.label) { open(ChatCardButton(label: unblock.label, path: unblock.path)) }
                        .buttonStyle(ThemeButtonStyle(.secondary, expand: false))
                        .accessibilityLabel("\(unblock.label), \(unblock.title)")
                        .accessibilityIdentifier("lead-unblock")
                        .padding(.top, 4)
                }
            }
            if !activity.computers.isEmpty {
                VStack(alignment: .leading, spacing: 16) {
                    ForEach(activity.computers.indices, id: \.self) { index in
                        computer(activity.computers[index])
                    }
                }
            }
            if !activity.projects.isEmpty || !activity.idle.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(activity.projects.indices, id: \.self) { index in
                        let project = activity.projects[index]
                        row(project.name, counts(project.counts))
                            .accessibilityElement(children: .combine)
                    }
                    if !activity.idle.isEmpty { idleProjects }
                }
            }
        }
    }

    private func row(_ name: String, _ detail: Text, bold: Bool = false) -> some View {
        let label = Text(verbatim: name).fontWeight(bold ? .semibold : .regular)
        let value = detail.foregroundStyle(.secondary).monospacedDigit()
        return ViewThatFits(in: .horizontal) {
            if !type.isAccessibilitySize {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    label.frame(minWidth: minimumNameWidth, maxWidth: .infinity, alignment: .leading)
                    value.fixedSize(horizontal: true, vertical: false)
                }
            }
            VStack(alignment: .leading, spacing: 3) {
                label
                value
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func counts(_ counts: CardCounts) -> Text {
        var value = AttributedString(counts.failure)
        value.foregroundColor = .red
        value.append(AttributedString(counts.detail))
        return Text(value).foregroundColor(.secondary)
    }

    private func computer(_ item: CardComputer) -> some View {
        let slots = item.online && item.capacity > 0
        let load = slots ? "\(item.running) of \(item.capacity)"
            : !item.online ? "Offline" : item.running > 0 ? "\(item.running) running" : "Paused"
        return VStack(alignment: .leading, spacing: 8) {
            row(item.name, Text(verbatim: load), bold: true)
            if slots {
                HStack(spacing: 3) {
                    if item.capacity > 16 {
                        Capsule().fill(DesignTokens.surfaceRaised)
                            .overlay(alignment: .leading) {
                                GeometryReader { size in
                                    Capsule().fill(.primary)
                                        .frame(width: size.size.width * min(1, CGFloat(item.running) / CGFloat(item.capacity)))
                                }
                            }
                    } else {
                        ForEach(0..<item.capacity, id: \.self) { index in
                            Capsule().fill(index < item.running ? Color.primary : DesignTokens.surfaceRaised)
                        }
                    }
                }
                .frame(height: 6)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: "\(item.name), \(load)" + (slots ? " running" : "")))
    }

    @ViewBuilder private var idleProjects: some View {
        Button { expanded.toggle() } label: {
            HStack {
                Text("\(activity.idle.count) more")
                Spacer()
                Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.footnote)
                    .accessibilityHidden(true)
            }
            .foregroundStyle(.secondary)
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        if expanded {
            ForEach(activity.idle.indices, id: \.self) { index in
                Text(verbatim: activity.idle[index])
            }
        }
    }
}

private struct InformationButton: View {
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(verbatim: label).foregroundStyle(.tint)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct InformationTable: View {
    let columns: [ChatCardColumn]
    let rows: [[String]]
    @State private var expanded = false

    var body: some View {
        #if os(macOS)
        ViewThatFits(in: .horizontal) {
            grid.fixedSize(horizontal: true, vertical: true)
            compact
        }
        #else
        compact
        #endif
    }

    #if os(macOS)
    private var grid: some View {
        Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
            GridRow {
                ForEach(columns.indices, id: \.self) { index in
                    Text(verbatim: columns[index].label).font(.footnote).foregroundStyle(.secondary)
                        .gridColumnAlignment(columns[index].numeric ? .trailing : .leading)
                }
            }
            ForEach(rows.indices, id: \.self) { index in
                GridRow {
                    ForEach(rows[index].indices, id: \.self) { cell in
                        Text(verbatim: rows[index][cell]).monospacedDigit()
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: zip(columns, rows[index]).map { "\($0.label) \($1)" }.joined(separator: ", ")))
            }
        }
    }
    #endif

    private var compact: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(rows.indices.prefix(expanded ? rows.count : 5), id: \.self) { index in
                let row = rows[index]
                let detail = summary(row)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: row.first ?? "").monospacedDigit()
                    if !detail.isEmpty {
                        Text(verbatim: detail).font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            if rows.count > 5 && !expanded {
                InformationButton(label: "Show all \(rows.count)") { expanded = true }
            }
        }
    }

    private func summary(_ row: [String]) -> String {
        let fields = zip(columns, row).dropFirst().filter { !$0.1.isEmpty }
        let meaningful = fields.filter { $0.1 != "0" && $0.1.lowercased() != "none" }
        let values = meaningful.isEmpty ? fields : meaningful
        let words = values.filter { !$0.0.numeric }.map(\.1)
        let numbers = values.filter { $0.0.numeric }
        // A busy builder's state already gives both numbers.
        if let running = numbers.first(where: { $0.0.label == "Running" })?.1,
           let capacity = numbers.first(where: { $0.0.label == "Capacity" })?.1,
           words.contains("\(running) of \(capacity) running") {
            return words.joined(separator: " · ")
        }
        return (words + numbers.map { $0.label == "Capacity" ? "up to \($1) at once" : "\($1) \($0.label.lowercased())" })
            .joined(separator: " · ")
    }
}
