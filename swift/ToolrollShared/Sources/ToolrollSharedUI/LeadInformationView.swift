import Charts
import SwiftUI
import ToolrollShared

/// Read-only records. The surrounding chat supplies its card surface and handles navigation.
public struct LeadInformationView: View {
    private let card: ChatCard
    private let open: (ChatCardButton) -> Void
    @Environment(\.toolrollThemeColors) private var colors

    public init(card: ChatCard, open: @escaping (ChatCardButton) -> Void) {
        self.card = card
        self.open = open
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let activity = card.activity {
                WorkInProgress(activity: activity, open: open)
            } else {
                Text(verbatim: card.title)
                    .font(.headline)
                    .foregroundStyle(DesignTokens.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                ForEach(card.blocks.indices, id: \.self) { index in
                    block(card.blocks[index])
                }
            }
            if !card.buttons.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(card.buttons.indices, id: \.self) { index in
                        let button = card.buttons[index]
                        InformationButton(label: button.label) { open(button) }
                    }
                }
                .padding(.top, 2)
            }
            if let date = RelativeTime.date(card.asOf) {
                TimelineView(.everyMinute) { context in
                    if card.activity == nil || context.date.timeIntervalSince(date) > 300 {
                        Text("Updated \(RelativeTime.ago(date, now: context.date))")
                    }
                }
                .font(.caption)
                .foregroundStyle(DesignTokens.textSecondaryOpaque)
            }
        }
        .font(.body)
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private func heading(_ title: String, origin: String = "records") -> some View {
        if title != card.title || origin == "report" {
            VStack(alignment: .leading, spacing: 2) {
                if title != card.title {
                    Text(verbatim: title)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.textSecondaryOpaque)
                        .accessibilityAddTraits(.isHeader)
                }
                if origin == "report" {
                    Text("Reported by the agent")
                        .font(.caption)
                        .foregroundStyle(DesignTokens.textSecondaryOpaque)
                }
            }
        }
    }

    @ViewBuilder private func block(_ block: ChatCardBlock) -> some View {
        switch block {
        case .divider:
            Divider().overlay(DesignTokens.separator.opacity(0.5)).accessibilityHidden(true)
        case .text(let text):
            VStack(alignment: .leading, spacing: 4) {
                Text("Lead’s note")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(DesignTokens.textSecondaryOpaque)
                Text(verbatim: text)
                    .font(.subheadline)
                    .foregroundStyle(DesignTokens.textPrimary)
            }
            .padding(.leading, 10)
            .overlay(alignment: .leading) {
                RoundedRectangle(cornerRadius: 1)
                    .fill(colors.tint.opacity(0.55))
                    .frame(width: 2.5)
            }
        case let .facts(title, items):
            VStack(alignment: .leading, spacing: 6) {
                heading(title)
                if !items.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(items.indices, id: \.self) { index in
                            fact(items[index].label, items[index].value)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                            if index < items.count - 1 {
                                Divider()
                                    .overlay(DesignTokens.separator.opacity(0.5))
                                    .padding(.leading, 12)
                            }
                        }
                    }
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                            .strokeBorder(DesignTokens.separator.opacity(0.4), lineWidth: 0.5)
                    )
                }
            }
        case let .notes(title, origin, items, more):
            VStack(alignment: .leading, spacing: 6) {
                heading(title, origin: origin)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(items.indices, id: \.self) { index in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Circle()
                                .fill(colors.tint.opacity(0.75))
                                .frame(width: 5, height: 5)
                                .accessibilityHidden(true)
                            Text(verbatim: items[index])
                                .font(.subheadline)
                                .foregroundStyle(DesignTokens.textPrimary)
                        }
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                remainder(more)
            }
        case let .table(title, origin, columns, rows, more):
            VStack(alignment: .leading, spacing: 6) {
                heading(title, origin: origin)
                if rows.isEmpty {
                    if more == 0 {
                        Text("No records")
                            .font(.footnote)
                            .foregroundStyle(DesignTokens.textSecondaryOpaque)
                    }
                } else {
                    InformationTable(columns: columns, rows: rows)
                }
                remainder(more)
            }
        case let .chart(title, style, points):
            VStack(alignment: .leading, spacing: 8) {
                heading(title)
                plot(style, points)
                    .padding(12)
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                            .strokeBorder(DesignTokens.separator.opacity(0.4), lineWidth: 0.5)
                    )
                if !points.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(points.indices, id: \.self) { index in
                            fact(points[index].label, points[index].shown)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                            if index < points.count - 1 {
                                Divider()
                                    .overlay(DesignTokens.separator.opacity(0.5))
                                    .padding(.leading, 12)
                            }
                        }
                    }
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                            .strokeBorder(DesignTokens.separator.opacity(0.4), lineWidth: 0.5)
                    )
                }
            }
        case .other:
            Text("This part can’t be shown.").font(.footnote).foregroundStyle(DesignTokens.textSecondaryOpaque)
        }
    }

    @ViewBuilder private func remainder(_ count: Int) -> some View {
        if count > 0 { Text("\(count) more not shown").font(.caption).foregroundStyle(DesignTokens.textSecondaryOpaque) }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(verbatim: label)
                .font(.subheadline)
                .foregroundStyle(DesignTokens.textSecondaryOpaque)
            Spacer(minLength: 0)
            Text(verbatim: value)
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(DesignTokens.textPrimary)
                .multilineTextAlignment(.trailing)
        }
        .accessibilityElement(children: .combine)
    }

    private func plot(_ style: String, _ points: [ChatCardChartPoint]) -> some View {
        Chart(points.indices, id: \.self) { index in
            let point = points[index]
            switch style {
            case "pie":
                SectorMark(
                    angle: .value("Value", point.value),
                    innerRadius: .ratio(0.54),
                    angularInset: 1.5
                )
                .cornerRadius(4)
                .opacity(1 - Double(index) * 0.65 / Double(max(1, points.count - 1)))
            case "line":
                AreaMark(x: .value("Label", index), y: .value("Value", point.value))
                    .interpolationMethod(.catmullRom)
                    .foregroundStyle(
                        LinearGradient(
                            colors: [colors.tint.opacity(0.24), colors.tint.opacity(0.02)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                LineMark(x: .value("Label", index), y: .value("Value", point.value))
                    .interpolationMethod(.catmullRom)
                    .lineStyle(StrokeStyle(lineWidth: 2.2, lineCap: .round))
                    .symbol(.circle)
                    .symbolSize(26)
            case "area":
                AreaMark(x: .value("Label", index), y: .value("Value", point.value))
                    .interpolationMethod(.catmullRom)
                    .foregroundStyle(
                        LinearGradient(
                            colors: [colors.tint.opacity(0.36), colors.tint.opacity(0.04)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                LineMark(x: .value("Label", index), y: .value("Value", point.value))
                    .interpolationMethod(.catmullRom)
                    .lineStyle(StrokeStyle(lineWidth: 2.2, lineCap: .round))
            default:
                BarMark(x: .value("Label", String(index)), y: .value("Value", point.value))
                    .cornerRadius(5)
            }
        }
        .foregroundStyle(colors.tint)
        .chartLegend(.hidden)
        .chartXAxis(.hidden)
        .frame(height: 144)
        // The following rows expose each formatted value once, including its units.
        .accessibilityHidden(true)
    }
}

private struct WorkInProgress: View {
    let activity: CardActivity
    let open: (ChatCardButton) -> Void
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.toolrollThemeColors) private var colors
    @ScaledMetric(relativeTo: .body) private var minimumNameWidth = 80
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 10) {
                    if activity.running > 0 {
                        ActiveWorkRing(size: 18, lineWidth: 2.2, color: DesignTokens.statusWorking)
                    }
                    Text("\(activity.running) running")
                        .font(.title2.bold())
                        .foregroundStyle(DesignTokens.textPrimary)
                        .accessibilityAddTraits(.isHeader)
                }
                if !(activity.counts.failure + activity.counts.detail).isEmpty { counts(activity.counts).font(.subheadline) }
            }
            if let unblock = activity.unblock {
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: unblock.line)
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(DesignTokens.textPrimary)
                    Text(verbatim: unblock.title)
                        .font(.subheadline)
                        .foregroundStyle(DesignTokens.textSecondaryOpaque)
                    InformationButton(label: unblock.label) { open(ChatCardButton(label: unblock.label, path: unblock.path)) }
                        .accessibilityLabel("\(unblock.label), \(unblock.title)")
                        .accessibilityIdentifier("lead-unblock")
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(DesignTokens.statusNeeds)
                        .frame(width: 3)
                        .padding(.vertical, 10)
                }
            }
            if !activity.computers.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(activity.computers.indices, id: \.self) { index in
                        computer(activity.computers[index])
                    }
                }
                .padding(12)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                        .strokeBorder(DesignTokens.separator.opacity(0.4), lineWidth: 0.5)
                )
            }
            if !activity.projects.isEmpty || !activity.idle.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(activity.projects.indices, id: \.self) { index in
                        let project = activity.projects[index]
                        row(project.name, counts(project.counts))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .accessibilityElement(children: .combine)
                        if index < activity.projects.count - 1 || !activity.idle.isEmpty {
                            Divider()
                                .overlay(DesignTokens.separator.opacity(0.5))
                                .padding(.leading, 12)
                        }
                    }
                    if !activity.idle.isEmpty {
                        idleProjects
                            .padding(.horizontal, 12)
                    }
                }
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                        .strokeBorder(DesignTokens.separator.opacity(0.4), lineWidth: 0.5)
                )
            }
        }
    }

    private func row(_ name: String, _ detail: Text, bold: Bool = false) -> some View {
        let label = Text(verbatim: name)
            .font(.subheadline.weight(bold ? .semibold : .medium))
            .foregroundStyle(DesignTokens.textPrimary)
        let value = detail
            .font(.footnote)
            .foregroundStyle(DesignTokens.textSecondaryOpaque)
            .monospacedDigit()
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
        value.foregroundColor = DesignTokens.textFailed
        value.append(AttributedString(counts.detail))
        return Text(value).foregroundColor(DesignTokens.textSecondaryOpaque)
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
                        Capsule().fill(colors.surfaceRaised)
                            .overlay(alignment: .leading) {
                                GeometryReader { size in
                                    Capsule().fill(colors.tint)
                                        .frame(width: size.size.width * min(1, CGFloat(item.running) / CGFloat(item.capacity)))
                                }
                            }
                    } else {
                        ForEach(0..<item.capacity, id: \.self) { index in
                            Capsule().fill(index < item.running ? colors.tint : colors.surfaceRaised)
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
                    .font(.footnote.weight(.medium))
                Spacer()
                Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(DesignTokens.textSecondaryOpaque)
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        if expanded {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(activity.idle.indices, id: \.self) { index in
                    Text(verbatim: activity.idle[index])
                        .font(.footnote)
                        .foregroundStyle(DesignTokens.textSecondaryOpaque)
                }
            }
            .padding(.bottom, 10)
        }
    }
}

private struct InformationButton: View {
    let label: String
    let action: () -> Void
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text(verbatim: label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(DesignTokens.textPrimary)
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(DesignTokens.textSecondaryOpaque)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(colors.surfaceRaised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct InformationTable: View {
    let columns: [ChatCardColumn]
    let rows: [[String]]
    @State private var expanded = false
    @Environment(\.toolrollThemeColors) private var colors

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
                    Text(verbatim: columns[index].label).font(.footnote.weight(.semibold)).foregroundStyle(DesignTokens.textSecondaryOpaque)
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
        .padding(12)
        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
    }
    #endif

    private var compact: some View {
        VStack(alignment: .leading, spacing: 8) {
            let shownCount = min(rows.count, expanded ? rows.count : 5)
            VStack(alignment: .leading, spacing: 0) {
                ForEach(0..<shownCount, id: \.self) { index in
                    let row = rows[index]
                    let detail = summary(row)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: row.first ?? "")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(DesignTokens.textPrimary)
                            .monospacedDigit()
                        if !detail.isEmpty {
                            Text(verbatim: detail)
                                .font(.footnote)
                                .monospacedDigit()
                                .foregroundStyle(DesignTokens.textSecondaryOpaque)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                    if index < shownCount - 1 {
                        Divider()
                            .overlay(DesignTokens.separator.opacity(0.5))
                            .padding(.leading, 12)
                    }
                }
            }
            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                    .strokeBorder(DesignTokens.separator.opacity(0.4), lineWidth: 0.5)
            )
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
