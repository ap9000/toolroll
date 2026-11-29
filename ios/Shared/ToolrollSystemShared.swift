import ActivityKit
import AppIntents
import Foundation
import Observation
import ToolrollCompanionCore

// Compiled into both the app and the widget extension (ToolrollWidgets). Everything here is display or navigation:
// nothing approves, sends or changes work, and nothing opens a connection to the Mac.

/// The App Group both targets share, named by the `TOOLROLL_APP_GROUP` build setting (through each Info.plist).
enum ToolrollAppGroup {
    static var identifier: String? { Bundle.main.object(forInfoDictionaryKey: "ToolrollAppGroup") as? String }
    /// Nil in a build that isn't entitled to the group (an unsigned CI build): the surfaces then show nothing.
    static var glanceStore: CompanionGlanceStore? { .appGroup(identifier) }
    static func loadGlance() -> CompanionGlance? { glanceStore?.load() }
}

/// The Live Activity for running work and what needs you. The content state is `CompanionActivityContent`, the same
/// Codable shape a future ActivityKit push would carry, so remote updates plug in without a new model.
struct ToolrollWorkAttributes: ActivityAttributes {
    typealias ContentState = CompanionActivityContent
    /// The workspace's name, secrets already hidden (CompanionGlance).
    var workspaceLabel: String
}

/// Where the next system route goes inside the app. Set by deep links and App Intents running in the app; the app's
/// tabs read it once they're on screen (so a route never skips the unlock cover).
@MainActor
@Observable
final class SystemRouter {
    static let shared = SystemRouter()

    /// The route not yet handled by the Work tab or the Lead tab.
    private(set) var pending: CompanionSystemRoute?
    /// The last route asked for, kept after it's handled (which tab to show).
    private(set) var latest: CompanionSystemRoute?
    private(set) var generation = 0

    func route(_ route: CompanionSystemRoute) {
        pending = route
        latest = route
        generation += 1
    }

    /// A `toolroll://` link. Unknown links are ignored.
    @discardableResult
    func open(_ url: URL) -> Bool {
        guard let route = CompanionSystemRoute(url: url) else { return false }
        self.route(route)
        return true
    }

    /// Hands over the pending route when `accept` takes it.
    func take(_ accept: (CompanionSystemRoute) -> Bool) -> CompanionSystemRoute? {
        guard let route = pending, accept(route) else { return nil }
        pending = nil
        return route
    }
}

/// The places "Open Toolroll" can land on (the Control Center control uses Needs you).
enum ToolrollPlace: String, AppEnum {
    case needsYou
    case running
    case lead

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Toolroll place"
    static let caseDisplayRepresentations: [ToolrollPlace: DisplayRepresentation] = [
        .needsYou: DisplayRepresentation(title: "Needs you", image: .init(systemName: "tray.full")),
        .running: DisplayRepresentation(title: "Running", image: .init(systemName: "circle.dashed")),
        .lead: DisplayRepresentation(title: "Lead", image: .init(systemName: "bubble.left.and.bubble.right")),
    ]

    var route: CompanionSystemRoute {
        switch self {
        case .needsYou: return .needsYou
        case .running: return .running
        case .lead: return .lead(draft: nil)
        }
    }
}

/// Opens the app on a place. In both targets so the Control Center control can run it; it only navigates.
struct OpenToolrollIntent: OpenIntent {
    static let title: LocalizedStringResource = "Open Toolroll"
    static let description = IntentDescription("Opens Toolroll on what needs you, what's running, or the Lead tab.")

    @Parameter(title: "Place", default: .needsYou)
    var target: ToolrollPlace

    init() {}

    init(target: ToolrollPlace) {
        self.target = target
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        SystemRouter.shared.route(target.route)
        return .result()
    }
}
