import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI
import UIKit
import WidgetKit

// Signal on the Home and Lock Screen: paper and ink, one ink accent for what waits on a person, blue only for running,
// green only for a finished result. Numbers are accentable so tinted and clear Home Screens keep them legible.

enum WidgetPalette {
    static let paper = ToolrollColor.dynamic(light: 0xFFFFFF, dark: 0x18181B)
    static let ink = ToolrollColor.dynamic(light: 0x111113, dark: 0xEDEDEA)
    /// Signal accent synced via App Group from the app (defaults to Ink).
    static var signal: Color {
        ToolrollColor.signal(for: ToolrollAppGroup.loadSharedAccent(), fallback: ink)
    }
    static let body = ToolrollColor.dynamic(light: 0x3B3B38, dark: 0xC9C9C4)
    static let muted = ToolrollColor.dynamic(light: 0x5F5F5B, dark: 0xA1A19B)
    static let hairline = ToolrollColor.dynamic(light: 0xE4E4E0, dark: 0x2A2A2E)
    static let info = ToolrollColor.dynamic(light: 0x1D5FD1, dark: 0x6EA2FF)
    static let success = ToolrollColor.dynamic(light: 0x1A7348, dark: 0x3DD68C)
    /// The Dynamic Island is always dark.
    static let islandInk = ToolrollColor.hex(0xEDEDEA)
    static let islandMuted = ToolrollColor.hex(0xA1A19B)
    static let islandInfo = ToolrollColor.hex(0x6EA2FF)
}

/// The Toolroll mark at widget size: three slanted bars on ink.
struct MiniMark: View {
    var size: CGFloat = 18
    var onDark = false

    var body: some View {
        ToolrollBrandTile(
            size: size,
            background: onDark ? Color.white.opacity(0.14) : WidgetPalette.ink,
            foreground: onDark ? WidgetPalette.islandInk : Color(uiColor: .systemBackground)
        )
        .widgetAccentable()
    }
}

/// "Updated 9:41" (today) or "Updated Nov 28": the time the app last saw this, which never drifts between reloads.
struct UpdatedLine: View {
    let date: Date
    var color: Color = WidgetPalette.muted

    var body: some View {
        Text("Updated \(Calendar.current.isDateInToday(date) ? Text(date, style: .time) : Text(date, format: .dateTime.month(.abbreviated).day()))")
            .font(.caption2)
            .foregroundStyle(color)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
    }
}

enum RowKind {
    case needs, running, done

    var color: Color {
        switch self {
        case .needs: return WidgetPalette.ink
        case .running: return WidgetPalette.info
        case .done: return WidgetPalette.success
        }
    }
}

/// One row: its state colour, title (titles on) or state, and a second line with the state and age.
struct GlanceRow: View {
    let item: CompanionGlance.Item
    let kind: RowKind

    var body: some View {
        HStack(spacing: 8) {
            Group {
                if kind == .needs {
                    Circle().strokeBorder(kind.color, lineWidth: 1.5)
                } else {
                    Circle().fill(kind.color)
                }
            }
            .frame(width: 7, height: 7)
            .widgetAccentable()
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title ?? item.status)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(WidgetPalette.ink)
                    .lineLimit(1)
                    .privacySensitive()
                Text(detail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(WidgetPalette.muted)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    private var detail: String {
        let age = item.age.map { " · \($0)" } ?? ""
        if item.title == nil { return (item.taskId == nil ? "Open to see" : "Tap to open") + age }
        return item.status + age
    }
}

private func needsWord(_ count: Int) -> String {
    switch count {
    case 0: return "Nothing needs you"
    case 1: return "needs you"
    default: return "need you"
    }
}

/// Before the app has written anything.
struct EmptyGlanceView: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            MiniMark(size: 22)
            Spacer(minLength: 0)
            Text("Open Toolroll to see your work here.")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(WidgetPalette.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .widgetURL(CompanionSystemRoute.needsYou.url)
    }
}

// MARK: - Home Screen

struct SmallGlanceView: View {
    let glance: CompanionGlance?

    var body: some View {
        if let glance {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    MiniMark(size: 18)
                    Spacer()
                    if glance.runningCount > 0 || glance.runningMore {
                        HStack(spacing: 4) {
                            Circle().fill(WidgetPalette.info).frame(width: 6, height: 6).widgetAccentable()
                            Text(CompanionGlanceWords.runningHeadline(glance.runningCount, more: glance.runningMore))
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(WidgetPalette.body)
                        }
                    }
                }
                Spacer(minLength: 4)
                if glance.needsCount > 0 {
                    Text("\(glance.needsCount)")
                        .font(.system(size: 42, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(WidgetPalette.ink)
                        .widgetAccentable()
                    Text(needsWord(glance.needsCount))
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(WidgetPalette.ink)
                } else {
                    Text("Nothing needs you")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(WidgetPalette.ink)
                }
                if let line = topLine(glance) {
                    Text(line)
                        .font(.system(size: 12))
                        .foregroundStyle(WidgetPalette.muted)
                        .lineLimit(2)
                        .privacySensitive()
                        .padding(.top, 2)
                }
                Spacer(minLength: 4)
                UpdatedLine(date: glance.savedAt)
            }
            .widgetURL((glance.needs.first?.route ?? .needsYou).url)
        } else {
            EmptyGlanceView()
        }
    }

    private func topLine(_ glance: CompanionGlance) -> String? {
        if let first = glance.needs.first { return first.title ?? first.status }
        if let last = glance.lastResult { return "Last: " + (last.title ?? last.status) }
        return nil
    }
}

struct CountsColumn: View {
    let glance: CompanionGlance

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MiniMark(size: 18)
            Spacer(minLength: 4)
            Text("\(glance.needsCount)")
                .font(.system(size: 38, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(WidgetPalette.ink)
                .widgetAccentable()
            Text(glance.needsCount == 0 ? "need you" : needsWord(glance.needsCount))
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(WidgetPalette.ink)
            HStack(spacing: 4) {
                Circle().fill(WidgetPalette.info).frame(width: 6, height: 6).widgetAccentable()
                Text(CompanionGlanceWords.runningHeadline(glance.runningCount, more: glance.runningMore))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(WidgetPalette.body)
            }
            .padding(.top, 6)
            Spacer(minLength: 4)
            UpdatedLine(date: glance.savedAt)
        }
    }
}

struct MediumGlanceView: View {
    let glance: CompanionGlance?

    var body: some View {
        if let glance {
            HStack(alignment: .top, spacing: 14) {
                CountsColumn(glance: glance)
                    .frame(width: 96, alignment: .leading)
                    .widgetURL(CompanionSystemRoute.needsYou.url)
                Rectangle().fill(WidgetPalette.hairline).frame(width: 1)
                VStack(alignment: .leading, spacing: 9) {
                    let rows = Array((glance.needs.map { ($0, RowKind.needs) } + glance.running.map { ($0, RowKind.running) }).prefix(3))
                    if rows.isEmpty {
                        Spacer()
                        Text(glance.lastResult.map { "Last: " + ($0.title ?? $0.status) } ?? "All clear")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(WidgetPalette.muted)
                            .privacySensitive()
                        Spacer()
                    } else {
                        ForEach(Array(rows.enumerated()), id: \.offset) { _, pair in
                            Link(destination: route(pair.0, kind: pair.1).url) { GlanceRow(item: pair.0, kind: pair.1) }
                        }
                        Spacer(minLength: 0)
                    }
                }
            }
        } else {
            EmptyGlanceView()
        }
    }
}

struct LargeGlanceView: View {
    let glance: CompanionGlance?

    var body: some View {
        if let glance {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    MiniMark(size: 20)
                    Text(glance.workspaceLabel)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(WidgetPalette.ink)
                        .lineLimit(1)
                        .privacySensitive()
                    Spacer()
                    UpdatedLine(date: glance.savedAt)
                }
                section(CompanionGlanceWords.needsHeadline(glance.needsCount), route: .needsYou) {
                    ForEach(glance.needs) { item in
                        Link(destination: route(item, kind: .needs).url) { GlanceRow(item: item, kind: .needs) }
                    }
                }
                section(CompanionGlanceWords.runningHeadline(glance.runningCount, more: glance.runningMore), route: .running) {
                    ForEach(glance.running) { item in
                        Link(destination: route(item, kind: .running).url) { GlanceRow(item: item, kind: .running) }
                    }
                }
                if let last = glance.lastResult {
                    section("Last result", route: route(last, kind: .done)) {
                        Link(destination: route(last, kind: .done).url) { GlanceRow(item: last, kind: .done) }
                    }
                }
                Spacer(minLength: 0)
            }
        } else {
            EmptyGlanceView()
        }
    }

    private func section<Rows: View>(_ title: String, route: CompanionSystemRoute, @ViewBuilder rows: () -> Rows) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Link(destination: route.url) {
                Text(title.uppercased())
                    .font(.system(size: 10.5, weight: .semibold))
                    .tracking(0.4)
                    .foregroundStyle(WidgetPalette.muted)
            }
            rows()
        }
    }
}

private func route(_ item: CompanionGlance.Item, kind: RowKind) -> CompanionSystemRoute {
    // Its task on the Mac it belongs to (the app switches there first).
    if let route = item.route { return route }
    switch kind {
    case .needs: return .needsYou
    case .running: return .running
    case .done: return .needsYou
    }
}

// MARK: - Lock Screen

struct AccessoryCircularView: View {
    let glance: CompanionGlance?

    var body: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 0) {
                Image(systemName: "tray.full").font(.system(size: 11, weight: .semibold))
                Text(glance.map { "\($0.needsCount)" } ?? "–")
                    .font(.system(size: 20, weight: .semibold))
                    .monospacedDigit()
                    .widgetAccentable()
            }
        }
        .accessibilityLabel(glance.map { CompanionGlanceWords.needsHeadline($0.needsCount) } ?? "Toolroll")
        .widgetURL(CompanionSystemRoute.needsYou.url)
    }
}

struct AccessoryRectangularView: View {
    let glance: CompanionGlance?

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("Toolroll").font(.headline).widgetAccentable()
            if let glance {
                Text(CompanionGlanceWords.needsHeadline(glance.needsCount)).font(.system(size: 14, weight: .medium))
                if let title = glance.needs.first?.title {
                    Text(title).font(.system(size: 13)).lineLimit(1).privacySensitive()
                } else {
                    Text(CompanionGlanceWords.runningHeadline(glance.runningCount, more: glance.runningMore)).font(.system(size: 13))
                }
            } else {
                Text("Open the app to start").font(.system(size: 13))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(CompanionSystemRoute.needsYou.url)
    }
}

struct AccessoryInlineView: View {
    let glance: CompanionGlance?

    var body: some View {
        if let glance {
            Label(
                "\(CompanionGlanceWords.needsHeadline(glance.needsCount)) · \(CompanionGlanceWords.runningHeadline(glance.runningCount, more: glance.runningMore))",
                systemImage: "tray.full"
            )
        } else {
            Label("Toolroll", systemImage: "tray.full")
        }
    }
}

// MARK: - Optional Roadmap Next-up Widget (obeys showsTitles; counts-only when off; scrubbed on unpair)

struct RoadmapSmallNextUpView: View {
    let glance: CompanionGlance?

    var body: some View {
        if let glance, let nextUp = glance.roadmapNextUp {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    MiniMark(size: 18)
                    Spacer()
                    Image(systemName: "rectangle.split.3x1")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(WidgetPalette.muted)
                }
                Spacer(minLength: 4)
                Text("\(nextUp.count)")
                    .font(.system(size: 40, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(WidgetPalette.ink)
                    .widgetAccentable()
                Text(nextUp.count == 1 ? "Next up" : "Next up")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(WidgetPalette.ink)
                if glance.showsTitles, let first = nextUp.items.first, let title = first.title {
                    Text(title)
                        .font(.system(size: 12))
                        .foregroundStyle(WidgetPalette.muted)
                        .lineLimit(2)
                        .privacySensitive()
                        .padding(.top, 2)
                } else {
                    Text(nextUp.count == 0 ? "Nothing queued" : "Open Toolroll to view")
                        .font(.system(size: 12))
                        .foregroundStyle(WidgetPalette.muted)
                        .lineLimit(1)
                        .padding(.top, 2)
                }
                Spacer(minLength: 4)
                UpdatedLine(date: glance.savedAt)
            }
            .widgetURL(CompanionSystemRoute.roadmap(draft: nil).url)
        } else {
            EmptyGlanceView()
                .widgetURL(CompanionSystemRoute.roadmap(draft: nil).url)
        }
    }
}

struct RoadmapMediumNextUpView: View {
    let glance: CompanionGlance?

    var body: some View {
        if let glance, let nextUp = glance.roadmapNextUp {
            HStack(alignment: .top, spacing: 14) {
                VStack(alignment: .leading, spacing: 0) {
                    MiniMark(size: 18)
                    Spacer(minLength: 4)
                    Text("\(nextUp.count)")
                        .font(.system(size: 38, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(WidgetPalette.ink)
                        .widgetAccentable()
                    Text("Next up")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(WidgetPalette.ink)
                    Spacer(minLength: 4)
                    UpdatedLine(date: glance.savedAt)
                }
                .frame(width: 92, alignment: .leading)
                .widgetURL(CompanionSystemRoute.roadmap(draft: nil).url)

                Rectangle().fill(WidgetPalette.hairline).frame(width: 1)

                VStack(alignment: .leading, spacing: 8) {
                    if !glance.showsTitles {
                        Spacer()
                        Text(nextUp.count == 0 ? "Nothing queued in Next up" : "\(nextUp.count) in Next up")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(WidgetPalette.ink)
                        Text("Titles hidden · tap to open Roadmap")
                            .font(.system(size: 11.5))
                            .foregroundStyle(WidgetPalette.muted)
                        Spacer()
                    } else if nextUp.items.isEmpty {
                        Spacer()
                        Text("Nothing queued in Next up")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(WidgetPalette.muted)
                        Spacer()
                    } else {
                        ForEach(nextUp.items.prefix(3)) { item in
                            Link(destination: item.route.url) {
                                HStack(spacing: 8) {
                                    Circle()
                                        .strokeBorder(item.needsYou ? WidgetPalette.ink : WidgetPalette.muted, lineWidth: 1.5)
                                        .frame(width: 7, height: 7)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(item.title ?? "Next up item")
                                            .font(.system(size: 13, weight: .medium))
                                            .foregroundStyle(WidgetPalette.ink)
                                            .lineLimit(1)
                                            .privacySensitive()
                                        if let project = item.project {
                                            Text(project)
                                                .font(.system(size: 11))
                                                .foregroundStyle(WidgetPalette.muted)
                                                .lineLimit(1)
                                                .privacySensitive()
                                        }
                                    }
                                    Spacer(minLength: 0)
                                }
                            }
                        }
                        Spacer(minLength: 0)
                    }
                }
            }
        } else {
            EmptyGlanceView()
                .widgetURL(CompanionSystemRoute.roadmap(draft: nil).url)
        }
    }
}

struct RoadmapAccessoryNextUpView: View {
    let glance: CompanionGlance?

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("Roadmap").font(.headline).widgetAccentable()
            if let glance, let nextUp = glance.roadmapNextUp {
                Text("\(nextUp.count) next up").font(.system(size: 14, weight: .medium))
                if glance.showsTitles, let title = nextUp.items.first?.title {
                    Text(title).font(.system(size: 13)).lineLimit(1).privacySensitive()
                } else {
                    Text("Open Toolroll").font(.system(size: 13))
                }
            } else {
                Text("Open the app to start").font(.system(size: 13))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(CompanionSystemRoute.roadmap(draft: nil).url)
    }
}
