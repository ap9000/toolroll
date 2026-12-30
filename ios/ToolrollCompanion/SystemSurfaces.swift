import ActivityKit
import Foundation
import Observation
import SwiftUI
import ToolrollCompanionCore
import UIKit
import WidgetKit

/// Feeds the iPhone's system surfaces from the app's last-seen snapshots, one per paired Mac: the App Group glance
/// (widgets, Siri, Shortcuts) and the Live Activity. AppState calls `publish(sources:)` with every Mac's snapshot
/// wherever it saves or drops one, so the surfaces never outlive a pairing or show a removed Mac's work.
@MainActor
@Observable
final class SystemSurfaces {
    static let shared = SystemSurfaces()

    private static let showTitlesKey = "surfaces.showTitles.v1"
    private static let liveActivityKey = "surfaces.liveActivity.v1"

    /// "Show task titles": titles and project names on widgets, the Lock Screen, the Live Activity and Siri. Off by
    /// default, so anyone holding the iPhone sees counts only.
    var showsTitles: Bool {
        didSet {
            UserDefaults.standard.set(showsTitles, forKey: Self.showTitlesKey)
            titlesChanged()
        }
    }

    /// "Live Activity while work runs".
    var liveActivityEnabled: Bool {
        didSet {
            UserDefaults.standard.set(liveActivityEnabled, forKey: Self.liveActivityKey)
            lastPublishedGlance = nil
            if let lastSources {
                publish(sources: lastSources)
            } else {
                activities.apply(readable(), enabled: liveActivityEnabled)
            }
        }
    }

    /// Set when a write or removal of the glance stopped part-way: widgets and Siri show nothing meanwhile, and
    /// Settings says so (with Try again). Restored at launch from what's on disk.
    private(set) var scrubProblem: String?

    @ObservationIgnored private let store = ToolrollAppGroup.glanceStore
    @ObservationIgnored private let flag = ToolrollAppGroup.scrubFlag
    @ObservationIgnored private let orderedWriter = CompanionGlanceOrderedWriter()
    @ObservationIgnored private let activities = LiveActivityController()
    /// Every Mac's snapshot as last published (the Mac on screen first).
    @ObservationIgnored private var lastSources: [(mac: String, snapshot: CompanionSnapshot)]?
    @ObservationIgnored private var lastReloaded: CompanionGlance?
    @ObservationIgnored private var lastPublishedGlance: CompanionGlance?
    @ObservationIgnored private var writeGeneration: UInt64 = 0
    @ObservationIgnored private var writeTask: Task<Void, Never>?

    @ObservationIgnored private var activeObserver: (any NSObjectProtocol)?

    private init() {
        showsTitles = UserDefaults.standard.bool(forKey: Self.showTitlesKey)
        liveActivityEnabled = UserDefaults.standard.object(forKey: Self.liveActivityKey) as? Bool ?? true
        if let store, let flag, CompanionGlanceWriter.needsCleanup(files: store, flag: flag) {
            scrubProblem = Self.problemText(.hidden)
        }
        // A Live Activity can only start while the app is in front: each time it comes forward, offer the last glance
        // (the first save of a session may have landed a moment before the app was active).
        activeObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated { SystemSurfaces.shared.offerActivity() }
        }
    }

    private func offerActivity() {
        // Never start one on old news: a glance past the stale mark waits for the next fresh read.
        guard let glance = readable(), Date().timeIntervalSince(glance.savedAt) < LiveActivityController.staleAfter
        else { return }
        activities.apply(glance, enabled: liveActivityEnabled)
    }

    /// The glance readers may see (nil while a cleanup is unfinished).
    private func readable() -> CompanionGlance? {
        guard let store, let flag else { return nil }
        return orderedWriter.read(files: store, flag: flag)
    }

    /// Every paired Mac's last snapshot (the one on screen first). With none left, the surfaces are cleared.
    func publish(sources: [(mac: String, snapshot: CompanionSnapshot)]) {
        guard let glance = CompanionGlance(sources: sources, showTitles: showsTitles) else {
            if lastSources != nil || readable() != nil { clear() }
            return
        }
        lastSources = sources
        write(glance)
    }

    /// Every pairing is gone (removed, refused, damaged): nothing of them stays on a system surface.
    func clear() {
        writeGeneration = 0
        writeTask?.cancel()
        writeTask = nil
        lastSources = nil
        lastReloaded = nil
        lastPublishedGlance = nil
        if let store, let flag { note(orderedWriter.remove(files: store, flag: flag)) }
        ToolrollAppGroup.shareDraftStore?.clear()
        WidgetCenter.shared.reloadAllTimelines()
        activities.endAll()
    }

    /// Settings → Try again. With a snapshot read since the app was last paired, write it; otherwise only remove. The
    /// old file is never read back and rewritten, so a removed pairing's glance can't come back.
    func retryScrub() {
        guard let store, let flag else { return }
        writeGeneration = 0
        writeTask?.cancel()
        writeTask = nil
        let fresh = lastSources.flatMap { CompanionGlance(sources: $0, showTitles: showsTitles) }
        note(orderedWriter.refresh(fresh: fresh, files: store, flag: flag))
        lastReloaded = nil
        lastPublishedGlance = fresh
        WidgetCenter.shared.reloadAllTimelines()
        if fresh == nil { activities.endAll() }
    }

    /// Titles on or off. With a fresh snapshot, rewrite from it. Without one, turning titles off removes the glance
    /// (and ends the Live Activity, whose content may hold a title) until the next read; turning them on waits for it.
    private func titlesChanged() {
        lastPublishedGlance = nil
        if let lastSources {
            publish(sources: lastSources)
        } else if !showsTitles, let store, let flag {
            writeGeneration = 0
            writeTask?.cancel()
            writeTask = nil
            note(orderedWriter.refresh(fresh: nil, files: store, flag: flag))
            lastReloaded = nil
            WidgetCenter.shared.reloadAllTimelines()
            activities.endAll()
        }
    }

    private func note(_ outcome: CompanionGlanceWriter.Outcome) {
        scrubProblem = outcome.needsAttention ? Self.problemText(outcome) : nil
    }

    private static func problemText(_ outcome: CompanionGlanceWriter.Outcome) -> String {
        outcome == .exposed
            ? "Couldn't change the widgets' copy of your work, so they may still show the old version. Free up some space on this \(CompanionDeviceName.current), then try again."
            : "Couldn't finish updating the widgets' copy of your work. Widgets and Siri show nothing until it's done."
    }

    private func write(_ glance: CompanionGlance) {
        // Skip redundant App Group disk writes and ActivityKit IPC when nothing displayed changed.
        guard Self.needsReload(old: lastPublishedGlance, new: glance) else { return }
        lastPublishedGlance = glance
        // A write that stops part-way leaves nothing readable (CompanionGlanceWriter's generation marker).
        if let store, let flag {
            let rev = orderedWriter.nextRevision()
            writeGeneration = rev
            let writer = orderedWriter
            let previous = writeTask
            writeTask = Task.detached(priority: .utility) { [weak self] in
                await previous?.value
                guard !Task.isCancelled else { return }
                guard let outcome = writer.writeIfCurrent(glance, revision: rev, files: store, flag: flag) else { return }
                await MainActor.run {
                    guard let self, self.writeGeneration == rev else { return }
                    self.note(outcome)
                    if Self.needsReload(old: self.lastReloaded, new: glance) {
                        self.lastReloaded = glance
                        WidgetCenter.shared.reloadAllTimelines()
                    }
                }
            }
        }
        activities.apply(glance, enabled: liveActivityEnabled)
    }

    nonisolated static func needsReload(old: CompanionGlance?, new: CompanionGlance) -> Bool {
        guard var old else { return true }
        let moved = new.savedAt.timeIntervalSince(old.savedAt) > 5 * 60
        old.savedAt = new.savedAt
        return old != new || moved
    }

    #if DEBUG
    /// DEBUG only, for screenshots: `--surfaces-demo` writes the demo fixtures' glance (titles on) and starts the
    /// Live Activity, without pairing.
    func publishDemoIfAsked() {
        guard ProcessInfo.processInfo.arguments.contains("--surfaces-demo"),
              let rows = try? CompanionDemoFixtures.workRows()
        else { return }
        let page = { (rank: Int) in InboxPage(rows: rows.rows.filter { $0.rank == rank }, otherNeeds: [], next: nil) }
        let snapshot = CompanionSnapshot(
            machineId: "demo", deviceId: "demo", savedAt: Date(), workspaceLabel: "Studio Mac",
            needsCount: rows.rows.filter { $0.rank == 0 }.count,
            inbox: ["needs-you": page(0), "running": page(1), "completed": page(3)]
        )
        showsTitles = !ProcessInfo.processInfo.arguments.contains("--surfaces-counts-only")
        var sources: [(mac: String, snapshot: CompanionSnapshot)] = [("demo0000demo0000", snapshot)]
        // `--surfaces-two-macs`: a second Mac's work beside it ("2 Macs").
        if ProcessInfo.processInfo.arguments.contains("--surfaces-two-macs") {
            let other = CompanionSnapshot(
                machineId: "demo-2", deviceId: "demo", savedAt: Date(), workspaceLabel: "Build Mac",
                needsCount: 1, inbox: ["needs-you": page(0), "running": page(1)]
            )
            sources.append(("demo1111demo1111", other))
        }
        publish(sources: sources)
    }

    /// DEBUG only, for ios/scripts/run-ui-journeys.sh: `--end-live-activities` ends them all, says how many are left and
    /// quits. One left behind ends at the next install, and iOS then opens the app before a test can.
    func endActivitiesIfAsked() async {
        guard ProcessInfo.processInfo.arguments.contains("--end-live-activities") else { return }
        liveActivityEnabled = false
        let open = Activity<ToolrollWorkAttributes>.activities.map(\.id)
        for id in open { await LiveActivityController.finish(id) }
        let left = Activity<ToolrollWorkAttributes>.activities.filter { [.active, .stale].contains($0.activityState) }.count
        print("live activities: \(open.count) open, \(left) left")
        exit(left == 0 ? 0 : 1)
    }
    #endif
}

/// Starts, updates and ends the one Live Activity. Local updates come from the app while it runs; when the APNs key
/// exists, `LiveActivityPush` hands the activity's push token to the Mac and the same content arrives remotely.
@MainActor
final class LiveActivityController {
    /// The Mac also supplies this stale date on remote updates.
    static let staleAfter: TimeInterval = 15 * 60

    private var tokenTasks: [String: Task<Void, Never>] = [:]

    func apply(_ glance: CompanionGlance?, enabled: Bool) {
        let running = Activity<ToolrollWorkAttributes>.activities
        // Switch to local updates for a combined glance. A push token belongs to one activity for its lifetime.
        let combined = (glance?.macCount ?? 1) > 1
        let current = running.first { ($0.attributes.combined ?? false) == combined }
        for extra in running where extra.id != current?.id { end(extra) }
        let canStart = UIApplication.shared.applicationState == .active && ActivityAuthorizationInfo().areActivitiesEnabled
        let plan = CompanionActivityPlan.decide(
            current: current?.content.state, next: glance.map(CompanionActivityContent.init(glance:)),
            enabled: enabled, canStart: canStart
        )
        switch plan {
        case .none:
            break
        case .start(let content):
            start(content, combined: combined)
        case .update(let content):
            guard let id = current?.id else { return }
            let update = ActivityContent(state: content, staleDate: content.updatedAt.addingTimeInterval(Self.staleAfter))
            Task.detached { await Self.activity(id)?.update(update) }
        case .end:
            endAll()
        }
    }

    func endAll() {
        for activity in Activity<ToolrollWorkAttributes>.activities { end(activity) }
    }

    private func end(_ activity: Activity<ToolrollWorkAttributes>) {
        let id = activity.id
        tokenTasks.removeValue(forKey: id)?.cancel()
        if LiveActivityPush.isEnabled {
            Task.detached { await LiveActivityPush.registrar.unregister(activityId: id) }
        }
        Task.detached { await Self.finish(id) }
    }

    nonisolated static func finish(_ id: String) async {
        await activity(id)?.end(nil, dismissalPolicy: .immediate)
    }

    /// Activities aren't Sendable: each task looks its own up by id.
    nonisolated private static func activity(_ id: String) -> Activity<ToolrollWorkAttributes>? {
        Activity<ToolrollWorkAttributes>.activities.first { $0.id == id }
    }

    private func start(_ content: CompanionActivityContent, combined: Bool) {
        let push = LiveActivityPush.isEnabled && !combined
        let initial = ActivityContent(state: content, staleDate: content.updatedAt.addingTimeInterval(Self.staleAfter))
        do {
            let activity = try Activity.request(
                attributes: ToolrollWorkAttributes(combined: combined),
                content: initial,
                pushType: push ? .token : nil
            )
            if push { observeToken(activity) }
        } catch {
            // Not allowed right now (turned off in iOS Settings, too many activities): the widgets still show it.
        }
    }

    private func observeToken(_ activity: Activity<ToolrollWorkAttributes>) {
        let id = activity.id
        tokenTasks[id] = Task.detached {
            guard let activity = Self.activity(id) else { return }
            for await token in activity.pushTokenUpdates {
                await LiveActivityPush.registrar.register(activityToken: token, activityId: id)
            }
        }
    }
}

/// Remote Live Activity updates (`TOOLROLL_LIVE_ACTIVITY_PUSH = YES` and the Push Notifications capability).
/// The registrar forwards ActivityKit push tokens to the paired Mac over the Noise E2EE session (`push.register.v1`)
/// while keeping tokens out of logs, disk, and the App Group.
enum LiveActivityPush {
    static var isEnabled: Bool {
        (Bundle.main.object(forInfoDictionaryKey: "ToolrollLiveActivityPush") as? String)?.uppercased() == "YES"
    }

    static let registrar: any LiveActivityPushRegistrar = CompanionLiveActivityPushRegistrar()
}

protocol LiveActivityPushRegistrar: Sendable {
    func register(activityToken: Data, activityId: String) async
    func unregister(activityId: String) async
}

/// Settings → "Widgets and Live Activity".
struct SystemSurfacesSettingsSection: View {
    @Bindable private var surfaces = SystemSurfaces.shared

    var body: some View {
        Section {
            Toggle(isOn: $surfaces.showsTitles) {
                labelStack("Show task titles", "On widgets, the Lock Screen, the Live Activity and Siri. Off shows counts only.")
            }.id("titles")
            Toggle(isOn: $surfaces.liveActivityEnabled) {
                labelStack("Live Activity while work runs", "Show progress on the Lock Screen and in the Dynamic Island while Toolroll is open.")
            }.id("activity")
            if let problem = surfaces.scrubProblem {
                Text(problem).foregroundStyle(ToolrollTheme.danger)
                Button("Try again") { surfaces.retryScrub() }
            }
        } header: {
            Text("Widgets and Live Activity")
        } footer: {
            Text("Decisions always happen in the app.")
        }
        .tint(ToolrollTheme.toggleOn)
    }

    private func labelStack(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            Text(detail).font(.footnote).foregroundStyle(.secondary)
        }
    }
}
