import Foundation
import Observation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

private final class ObservationFiredBox: @unchecked Sendable {
    var fired = false
}

/// Synchronously observes whether `mutation` triggers `withObservationTracking`'s `onChange` callback.
@MainActor
private func triggersObservation<T>(_ read: () -> T, during mutation: () -> Void) -> Bool {
    let box = ObservationFiredBox()
    withObservationTracking {
        _ = read()
    } onChange: {
        box.fired = true
    }
    mutation()
    return box.fired
}

@Suite("Companion observed store isolation and change detection")
struct CompanionObservedStoreTests {

    private static func makeRow(
        id: String,
        title: String,
        group: WorkRowGroup = .building,
        rank: Int = 1,
        detail: String? = nil,
        statusToken: String = "running",
        seen: Bool? = false,
        threadRun: Int? = nil
    ) -> WorkRow {
        var row = WorkRow(
            seen: seen,
            id: id,
            title: title,
            href: "/t/\(id)",
            project: "toolroll",
            age: "2m",
            status: WorkStatus(label: statusToken == "running" ? "Building" : "Review", tone: statusToken == "running" ? .live : .attention, token: statusToken),
            word: WorkWord(word: statusToken == "running" ? "Building" : "Review", tone: statusToken == "running" ? .live : .needs),
            chip: nil,
            group: group,
            rank: rank,
            detail: detail
        )
        row.threadRun = threadRun
        return row
    }

    private static func makeTile(runId: Int, taskId: String, now: String, state: String = "working") -> LiveFleetTile {
        LiveFleetTile(
            runId: runId,
            taskId: taskId,
            title: "Build",
            project: "toolroll",
            role: "builder",
            provider: "claude",
            model: "Claude",
            seen: false,
            state: state,
            now: now,
            subagentCount: 0,
            changedFiles: 2,
            insertions: 10,
            deletions: 3,
            startedAt: "2026-12-28T18:00:00Z",
            stepStates: ["completed", "in_progress"],
            signalAt: "2026-12-28T18:02:00Z",
            activity: now,
            local: true
        )
    }

    @Test("Identical writes to inbox, fleet, lists, and task boxes fire zero observation notifications")
    @MainActor
    func equalityChecksSuppressNoOpNotifications() {
        let store = CompanionObservedStore()
        let runRow = Self.makeRow(id: "t-run", title: "Run build", detail: "Step 1", threadRun: 41)
        let siblingRow = Self.makeRow(id: "t-review", title: "Review result", group: .review, rank: 0, detail: "Ready", statusToken: "review")
        let page = InboxPage(rows: [siblingRow, runRow], otherNeeds: [], next: nil)
        let tile = Self.makeTile(runId: 41, taskId: "t-run", now: "Running tests")

        var pinnedPrefs = ListPreferences()
        pinnedPrefs["task:t-review"] = .pinned
        _ = store.applyInbox(.all, page: page, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        _ = store.applyLiveFleet([tile])
        _ = store.applyLists(pinnedPrefs, demo: false)

        let inboxBox = store.inboxBox(.all)
        let runBox = store.taskBox("t-run")
        let siblingBox = store.taskBox("t-review")
        let liveRunBox = store.runBox(41)

        #expect(!triggersObservation({ inboxBox.layoutPage }) {
            _ = store.applyInbox(.all, page: page, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        })
        #expect(!triggersObservation({ runBox.row }) {
            _ = store.applyInbox(.all, page: page, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        })
        #expect(!triggersObservation({ siblingBox.row }) {
            _ = store.applyInbox(.all, page: page, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        })
        #expect(!triggersObservation({ liveRunBox.tile }) {
            _ = store.applyLiveFleet([tile])
        })
        #expect(!triggersObservation({ store.lists.preferences }) {
            _ = store.applyLists(pinnedPrefs, demo: false)
        })
        #expect(!triggersObservation({ store.counts.visibleNeeds }) {
            _ = store.applyInbox(.all, page: page, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        })
    }

    @Test("Updating one running task notifies only that task box and neither sibling rows nor the list layout")
    @MainActor
    func contentUpdateIsolatesSingleRow() {
        let store = CompanionObservedStore()
        let runRow1 = Self.makeRow(id: "t-run", title: "Run build", detail: "Step 1", threadRun: 41)
        let siblingRow = Self.makeRow(id: "t-review", title: "Review result", group: .review, rank: 0, detail: "Ready", statusToken: "review")
        let page1 = InboxPage(rows: [siblingRow, runRow1], otherNeeds: [], next: nil)
        let tile1 = Self.makeTile(runId: 41, taskId: "t-run", now: "Step 1")

        _ = store.applyInbox(.all, page: page1, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        _ = store.applyLiveFleet([tile1])

        let inboxBox = store.inboxBox(.all)
        let runBox = store.taskBox("t-run")
        let siblingBox = store.taskBox("t-review")
        let liveRunBox = store.runBox(41)

        // Running row's detail and live tile progress change, while list structure stays identical.
        let runRow2 = Self.makeRow(id: "t-run", title: "Run build", detail: "Step 2", threadRun: 41)
        let page2 = InboxPage(rows: [siblingRow, runRow2], otherNeeds: [], next: nil)
        let tile2 = Self.makeTile(runId: 41, taskId: "t-run", now: "Step 2")

        #expect(!triggersObservation({ inboxBox.layoutPage }) {
            _ = store.applyInbox(.all, page: page2, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        }, "Content-only update to a running row must not invalidate list layout")

        // Apply another content change and verify only the running task's box notifies, not its sibling.
        let runRow3 = Self.makeRow(id: "t-run", title: "Run build", detail: "Step 3", threadRun: 41)
        let page3 = InboxPage(rows: [siblingRow, runRow3], otherNeeds: [], next: nil)
        #expect(triggersObservation({ runBox.row }) {
            _ = store.applyInbox(.all, page: page3, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        })
        #expect(runBox.row?.detail == "Step 3")
        #expect(!triggersObservation({ siblingBox.row }) {
            let runRow4 = Self.makeRow(id: "t-run", title: "Run build", detail: "Step 4", threadRun: 41)
            let page4 = InboxPage(rows: [siblingRow, runRow4], otherNeeds: [], next: nil)
            _ = store.applyInbox(.all, page: page4, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        })

        // Fleet progress update notifies the running task & run box, not sibling rows or bucket overrides.
        #expect(triggersObservation({ runBox.liveTile }) {
            _ = store.applyLiveFleet([tile2])
        })
        let tile3 = Self.makeTile(runId: 41, taskId: "t-run", now: "Step 3")
        #expect(triggersObservation({ liveRunBox.tile }) {
            _ = store.applyLiveFleet([tile3])
        })
        let tile4 = Self.makeTile(runId: 41, taskId: "t-run", now: "Step 4")
        #expect(!triggersObservation({ siblingBox.liveTile }) {
            _ = store.applyLiveFleet([tile4])
        })
        let tile5 = Self.makeTile(runId: 41, taskId: "t-run", now: "Step 5")
        #expect(!triggersObservation({ store.fleet.taskBucketOverrides }) {
            _ = store.applyLiveFleet([tile5])
        })
        #expect(!triggersObservation({ store.counts.hasActiveLocalRun }) {
            let tile6 = Self.makeTile(runId: 41, taskId: "t-run", now: "Step 6")
            _ = store.applyLiveFleet([tile6])
        })
    }

    @Test("Structural change (moving a task into Needs you) updates list layout and counts, and reset drops held boxes")
    @MainActor
    func structuralChangeAndResetWorkImmediately() {
        let store = CompanionObservedStore()
        let runRow = Self.makeRow(id: "t-run", title: "Run build", group: .building, rank: 1, statusToken: "running", threadRun: 41)
        let page1 = InboxPage(rows: [runRow], otherNeeds: [], next: nil)
        _ = store.applyInbox(.all, page: page1, phase: .loaded, updatedAt: Date(), needsCount: 0, alertBadge: 0, updateCounts: true, demo: false)

        let inboxBox = store.inboxBox(.all)
        let taskBox = store.taskBox("t-run")

        // Moving the task from Building to Needs you changes structure and counts.
        let readyRow = Self.makeRow(id: "t-run", title: "Run build", group: .review, rank: 0, statusToken: "review", threadRun: 41)
        let page2 = InboxPage(rows: [readyRow], otherNeeds: [], next: nil)
        #expect(triggersObservation({ inboxBox.layoutPage }) {
            _ = store.applyInbox(.all, page: page2, phase: .loaded, updatedAt: Date(), needsCount: 1, alertBadge: 1, updateCounts: true, demo: false)
        })
        #expect(store.counts.visibleNeeds == 1)

        // Mac / account switch resets existing held boxes immediately.
        store.reset()
        #expect(inboxBox.layoutPage == nil)
        #expect(inboxBox.latestPage == nil)
        #expect(taskBox.row == nil)
        #expect(taskBox.liveTile == nil)
        #expect(store.counts.visibleNeeds == nil)
    }
}

@Suite("Live output incremental feed and helper builders")
struct LiveWatchFeedBuilderTests {

    private static let utcMinute: @Sendable (Date) -> String = { date in
        let seconds = Int(date.timeIntervalSince1970)
        let minuteOfDay = (seconds / 60) % (24 * 60)
        return String(format: "%02d:%02d", minuteOfDay / 60, minuteOfDay % 60)
    }

    @Test("Incremental appends produce identical blocks to one-shot build across steps, outputs, out-of-order done, notes, and minute dedup")
    func incrementalMatchesBatchBuild() {
        let records: [LiveWatchEntry] = [
            LiveWatchEntry(id: 0, record: LiveRecord(kind: .open, at: "2026-12-28T18:10:01Z")),
            LiveWatchEntry(id: 1, record: LiveRecord(kind: .step, at: "2026-12-28T18:10:05Z", stepId: "s1", stepKind: "shell", target: "swift test")),
            LiveWatchEntry(id: 2, record: LiveRecord(kind: .say, at: "2026-12-28T18:10:06Z", text: ["Building target...", ""])),
            LiveWatchEntry(id: 3, record: LiveRecord(kind: .step, at: "2026-12-28T18:10:15Z", stepId: "s2", stepKind: "edit", target: "AppState.swift")),
            // Out-of-order completion for earlier step s1 while s2 is active.
            LiveWatchEntry(id: 4, record: LiveRecord(kind: .done, at: "2026-12-28T18:10:20Z", stepId: "s1", ok: true, out: ["42 passed"])),
            LiveWatchEntry(id: 5, record: LiveRecord(kind: .done, at: "2026-12-28T18:11:02Z", stepId: "s2", ok: false, out: ["conflict"])),
            // Orphan done with no active step.
            LiveWatchEntry(id: 6, record: LiveRecord(kind: .done, at: "2026-12-28T18:11:05Z", stepId: "orphan", ok: true, out: ["clean"])),
            LiveWatchEntry(id: 7, record: LiveRecord(kind: .cut, at: "2026-12-28T18:11:10Z", dropped: 12)),
            LiveWatchEntry(id: 8, record: LiveRecord(kind: .over, at: "2026-12-28T18:12:00Z")),
        ]

        var incremental = LiveWatchFeedBuilder(formatMinute: Self.utcMinute)
        for entry in records {
            incremental.append(entry)
        }
        let batch = LiveWatchFeedBuilder.buildBlocks(from: records, formatMinute: Self.utcMinute)
        #expect(incremental.blocks == batch)

        // Verify out-of-order s1 was patched in place and s2 was marked failed.
        let commands = incremental.blocks.compactMap { block -> LiveWatchCommandBlock? in
            if case .command(let cmd) = block { return cmd }
            return nil
        }
        #expect(commands.count == 2)
        #expect(commands[0].stepId == "s1")
        #expect(commands[0].status == .passed)
        #expect(commands[0].lines == ["Building target...", "42 passed"])
        #expect(commands[1].stepId == "s2")
        #expect(commands[1].status == .failed)
        #expect(commands[1].lines == ["conflict"])

        // Verify timestamps deduplicated per minute (18:10, 18:11, 18:12).
        let stamps = incremental.blocks.compactMap { block -> String? in
            if case .timestamp(_, let label) = block { return label }
            return nil
        }
        #expect(stamps == ["18:10", "18:11", "18:12"])
    }

    @Test("Rolling 500-record window eviction matches batch build of the retained suffix")
    func rollingWindowParity() {
        var all: [LiveWatchEntry] = []
        var incremental = LiveWatchFeedBuilder(keep: 20, formatMinute: Self.utcMinute)
        for i in 0..<35 {
            let at = String(format: "2026-12-28T18:%02d:%02dZ", 10 + i / 10, (i * 5) % 60)
            let entry: LiveWatchEntry
            if i % 2 == 0 {
                entry = LiveWatchEntry(id: i, record: LiveRecord(kind: .step, at: at, stepId: "st-\(i)", stepKind: "shell", target: "cmd \(i)"))
            } else {
                entry = LiveWatchEntry(id: i, record: LiveRecord(kind: .done, at: at, stepId: "st-\(i - 1)", ok: true, out: ["ok \(i)"]))
            }
            all.append(entry)
            incremental.append(entry)
        }
        #expect(incremental.recordCount == 20)
        let expected = LiveWatchFeedBuilder.buildBlocks(from: Array(all.suffix(20)), keep: 20, formatMinute: Self.utcMinute)
        #expect(incremental.blocks == expected)
    }

    @Test("Helper stream builder incrementally tracks activeCount, latestLine, and per-stream blocks")
    func helperBuilderIncrementalParity() {
        let entries: [LiveWatchEntry] = [
            LiveWatchEntry(id: 1, record: LiveRecord(kind: .child, at: "2026-12-28T18:10:00Z", stream: 1, desc: "Codebase researcher")),
            LiveWatchEntry(id: 2, record: LiveRecord(kind: .child, at: "2026-12-28T18:10:01Z", stream: 2, desc: "Test runner")),
            LiveWatchEntry(id: 3, record: LiveRecord(kind: .step, at: "2026-12-28T18:10:02Z", stepId: "h1", stepKind: "read", target: "AppState.swift", stream: 1)),
            LiveWatchEntry(id: 4, record: LiveRecord(kind: .done, at: "2026-12-28T18:10:05Z", stepId: "h1", ok: true, out: ["ok"], stream: 1)),
            LiveWatchEntry(id: 5, record: LiveRecord(kind: .end, at: "2026-12-28T18:10:06Z", ok: true, stream: 1)),
            LiveWatchEntry(id: 6, record: LiveRecord(kind: .step, at: "2026-12-28T18:10:08Z", stepId: "h2", stepKind: "shell", target: "swift test", stream: 2)),
        ]

        var incremental = LiveWatchHelperBuilder(formatMinute: Self.utcMinute)
        for entry in entries {
            incremental.append(entry)
        }
        let batch = LiveWatchHelperBuilder.buildHelperGroups(from: entries, formatMinute: Self.utcMinute)

        #expect(incremental.groups == batch)
        #expect(incremental.activeCount == 1)
        #expect(incremental.groups.count == 2)
        #expect(incremental.groups[0].desc == "Codebase researcher")
        #expect(incremental.groups[0].status == .passed)
        #expect(incremental.groups[0].latestLine == "read: AppState.swift")
        #expect(incremental.groups[1].desc == "Test runner")
        #expect(incremental.groups[1].status == .running)
        #expect(incremental.groups[1].latestLine == "shell: swift test")
    }
}
