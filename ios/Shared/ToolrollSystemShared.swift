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
    /// Pending Roadmap draft handed off from ToolrollShareExtension (consumed once; never silent-submits).
    static var shareDraftStore: CompanionShareDraftStore? { .appGroup(identifier) }
    /// "Show nothing" while an old glance couldn't be replaced or removed (CompanionGlanceWriter).
    static var scrubFlag: AppGroupScrubFlag? { identifier.flatMap(AppGroupScrubFlag.init(group:)) }

    /// What a widget or intent may show: nothing while a scrub is pending, or without the group.
    static func loadGlance() -> CompanionGlance? {
        guard let store = glanceStore, let flag = scrubFlag else { return nil }
        return CompanionGlanceWriter.read(files: store, flag: flag)
    }

    static let accentStorageKey = "appearance.accentHex.v1"

    static var sharedDefaults: UserDefaults? {
        guard let group = identifier, !group.isEmpty, !group.hasPrefix("$(") else { return nil }
        return UserDefaults(suiteName: group)
    }

    static func saveSharedAccent(_ hex: String) {
        sharedDefaults?.set(hex, forKey: accentStorageKey)
    }

    static func loadSharedAccent() -> String {
        ToolrollAccent.normalHex(sharedDefaults?.string(forKey: accentStorageKey)) ?? ToolrollAccent.defaultHex
    }
}

/// The scrub flag in the App Group's preferences: separate from the glance file, so it still works when that file
/// can't be written or removed (a full disk).
final class AppGroupScrubFlag: CompanionScrubFlag, @unchecked Sendable {
    private static let key = "glance.scrubPending.v1"
    private let defaults: UserDefaults

    init?(group: String) {
        guard !group.isEmpty, !group.hasPrefix("$("), let defaults = UserDefaults(suiteName: group) else { return nil }
        self.defaults = defaults
    }

    var pending: Bool {
        get { defaults.bool(forKey: Self.key) }
        set { defaults.set(newValue, forKey: Self.key) }
    }
}

/// The app and ActivityKit pushes share the same content state.
struct ToolrollWorkAttributes: ActivityAttributes {
    typealias ContentState = CompanionActivityContent
    // A single Mac cannot replace a combined count. Older activities lack this field.
    var combined: Bool?
}

/// Where the next system route goes inside the app. Set by deep links and App Intents running in the app; the app's
/// tabs read it once they're on screen (so a route never skips the unlock cover).
@MainActor
@Observable
final class SystemRouter {
    static let shared = SystemRouter()

    /// Routes the app hasn’t opened yet, in order (bounded; drafts kept over navigation).
    private(set) var pending = CompanionRouteQueue()
    /// The last route asked for, kept after it's handled (which tab to show).
    private(set) var latest: CompanionSystemRoute?
    private(set) var generation = 0
    /// "Ask the lead" text that didn't fit with the unsent draft, waiting for the person to choose (bounded).
    var held = CompanionHeldDrafts()
    /// The Mac the person picked for "Ask the lead" drafts now on their way to it (several Macs paired): those drafts
    /// fill that Mac's composer once it is on screen, and no other's.
    var draftMac: String?
    /// "Ask the lead" drafts waiting for the person to say which Mac they're for (several Macs paired). Kept here, not
    /// in a view: the root views are rebuilt per Mac and when the unlock cover lifts, and a view's state would drop them.
    var choosingMac: [String] = []
    /// The Mac picked for a pending Roadmap draft when several Macs are paired.
    var roadmapDraftMac: String?
    /// Roadmap drafts from Share extension or AddToRoadmapIntent waiting for the person to pick a Mac.
    var choosingRoadmapMac: [CompanionRoadmapDraft] = []

    /// Room for one more "Ask the lead" draft (queued or held).
    var acceptsDraft: Bool { CompanionHeldDrafts.acceptsDraft(queue: pending, held: held) }

    /// False when the route was refused (the queue is full of drafts): the caller says so.
    @discardableResult
    func route(_ route: CompanionSystemRoute) -> Bool {
        guard pending.push(route) else { return false }
        latest = route
        generation += 1
        return true
    }

    /// A `toolroll://` link. Unknown links are ignored.
    @discardableResult
    func open(_ url: URL) -> Bool {
        guard let route = CompanionSystemRoute(url: url) else { return false }
        self.route(route)
        return true
    }

    func markAlertSwitched() { pending.markAlertSwitched() }
    func cancelAlert() {
        guard case .alert = latest else { return }
        pending.cancelAlert()
        latest = nil
    }

    /// Hands over every waiting route `accept` takes, oldest first.
    func take(_ accept: (CompanionSystemRoute) -> Bool) -> [CompanionSystemRoute] {
        pending.takeAll(accept)
    }
}

/// The Control Center control opens For you.
enum ToolrollPlace: String, AppEnum {
    case needsYou
    case running
    case lead
    case threads
    case roadmap

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Toolroll place"
    static let caseDisplayRepresentations: [ToolrollPlace: DisplayRepresentation] = [
        .needsYou: DisplayRepresentation(title: "For you", image: .init(systemName: "tray.full")),
        .running: DisplayRepresentation(title: "Running", image: .init(systemName: "circle.dashed")),
        .lead: DisplayRepresentation(title: "Lead", image: .init(systemName: "bubble.left.and.bubble.right")),
        .threads: DisplayRepresentation(title: "Threads", image: .init(systemName: "bubble.left.and.bubble.right")),
        .roadmap: DisplayRepresentation(title: "Roadmap", image: .init(systemName: "rectangle.split.3x1")),
    ]

    var route: CompanionSystemRoute {
        switch self {
        case .needsYou: return .needsYou
        case .running: return .running
        case .lead: return .lead(draft: nil)
        case .threads: return .threads
        case .roadmap: return .roadmap(draft: nil)
        }
    }
}

/// Opens the app on a place. In both targets so the Control Center control can run it; it only navigates.
struct OpenToolrollIntent: OpenIntent {
    static let title: LocalizedStringResource = "Open Toolroll"
    static let description = IntentDescription("Opens For you, Running, Lead, Threads or Roadmap.")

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
