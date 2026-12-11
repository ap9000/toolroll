import AppIntents
import SwiftUI
import ToolrollCompanionCore
import WidgetKit

// The widget extension: Home and Lock Screen widgets, the Live Activity, and the Control Center control. It reads the
// glance the app wrote to the App Group and opens the app; it holds no keys and opens no connection.

@main
struct ToolrollWidgetsBundle: WidgetBundle {
    var body: some Widget {
        WorkGlanceWidget()
        RoadmapNextUpWidget()
        WorkLiveActivity()
        if #available(iOS 18.0, *) {
            OpenNeedsYouControl()
        }
    }
}

// MARK: - Timeline

struct GlanceEntry: TimelineEntry {
    let date: Date
    /// Nil before the app has written anything (not paired yet, or an unsigned build).
    let glance: CompanionGlance?
}

struct GlanceProvider: TimelineProvider {
    func placeholder(in context: Context) -> GlanceEntry {
        GlanceEntry(date: Date(), glance: .widgetSample)
    }

    func getSnapshot(in context: Context, completion: @escaping (GlanceEntry) -> Void) {
        let glance = ToolrollAppGroup.loadGlance()
        completion(GlanceEntry(date: Date(), glance: glance ?? (context.isPreview ? .widgetSample : nil)))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<GlanceEntry>) -> Void) {
        // The app reloads timelines when what it saw changes; this refresh only keeps "Updated" honest.
        let now = Date()
        completion(Timeline(entries: [GlanceEntry(date: now, glance: ToolrollAppGroup.loadGlance())], policy: .after(now.addingTimeInterval(30 * 60))))
    }
}

extension CompanionGlance {
    /// The widget gallery's preview (made-up work; never shown once the app has written a glance).
    static var widgetSample: CompanionGlance {
        CompanionGlance(
            savedAt: Date(), workspaceLabel: "Your Mac", showsTitles: true, needsCount: 2,
            needs: [
                .init(id: "s1", taskId: nil, title: "Add retry to uploads", project: "app", status: "Plan ready", age: "4m"),
                .init(id: "s2", taskId: nil, title: "Tighten login limits", project: "api", status: "Ready to review", age: "12m"),
            ],
            runningCount: 1, runningMore: false,
            running: [.init(id: "s3", taskId: nil, title: "Speed up CI", project: "infra", status: "Building", age: "2m")],
            lastResult: .init(id: "s4", taskId: nil, title: "Fix session refresh", project: "api", status: "Landed", age: "1h"),
            roadmapNextUp: .init(count: 3, items: [
                .init(id: "rm_s1", title: "Tighten webhook replay window", priority: 3, project: "api", needsYou: true),
                .init(id: "rm_s2", title: "Add iPad multi-column board drag", priority: 2, project: "ios", needsYou: false),
            ])
        )
    }
}

// MARK: - The widget

struct WorkGlanceWidget: Widget {
    static let kind = "dev.toolroll.ios.widget.work"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: GlanceProvider()) { entry in
            WorkGlanceView(entry: entry)
                .containerBackground(for: .widget) { WidgetPalette.paper }
        }
        .configurationDisplayName("Toolroll")
        .description("What needs you, what's running and the last result. Tap to open; decisions happen in the app.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

struct WorkGlanceView: View {
    let entry: GlanceEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        switch family {
        case .accessoryCircular: AccessoryCircularView(glance: entry.glance)
        case .accessoryRectangular: AccessoryRectangularView(glance: entry.glance)
        case .accessoryInline: AccessoryInlineView(glance: entry.glance)
        case .systemMedium: MediumGlanceView(glance: entry.glance)
        case .systemLarge: LargeGlanceView(glance: entry.glance)
        default: SmallGlanceView(glance: entry.glance)
        }
    }
}

/// Optional Next-up Roadmap widget: reads `CompanionGlance.roadmapNextUp`, strictly obeys `SystemSurfaces.showsTitles`
/// (counts-only when off) and is scrubbed on unpair when the glance file is removed.
struct RoadmapNextUpWidget: Widget {
    static let kind = "dev.toolroll.ios.widget.roadmap-next-up"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: GlanceProvider()) { entry in
            RoadmapNextUpWidgetView(entry: entry)
                .containerBackground(for: .widget) { WidgetPalette.paper }
        }
        .configurationDisplayName("Roadmap Next up")
        .description("Items queued in Next up on your Roadmap. Shows counts only unless Show task titles is on.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular])
    }
}

struct RoadmapNextUpWidgetView: View {
    let entry: GlanceEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        switch family {
        case .accessoryRectangular:
            RoadmapAccessoryNextUpView(glance: entry.glance)
        case .systemMedium:
            RoadmapMediumNextUpView(glance: entry.glance)
        default:
            RoadmapSmallNextUpView(glance: entry.glance)
        }
    }
}

// MARK: - Control Center

@available(iOS 18.0, *)
struct OpenNeedsYouControl: ControlWidget {
    static let kind = "dev.toolroll.ios.control.needs-you"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenToolrollIntent(target: .needsYou)) {
                Label("Needs you", systemImage: "tray.full")
            }
        }
        .displayName("Open Needs you")
        .description("Opens Toolroll on what needs you.")
    }
}
