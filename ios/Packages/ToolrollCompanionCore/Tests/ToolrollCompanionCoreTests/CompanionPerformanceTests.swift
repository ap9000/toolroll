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
        #expect(!triggersObservation({ (store.fleet.taskBucketOverrides, store.fleet.families, runBox.groupingTile) }) {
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

        var window = LiveWatchHelperBuilder(keep: 2)
        window.noteSkipped(3, stream: 1)
        window.append(entries[4])
        for id in 7...8 {
            window.append(.init(id: id, record: .init(kind: .say, text: ["Late output"], stream: 1)))
        }
        #expect(window.activeCount == 0)
        #expect(window.groups.first?.status == .passed)
        window.append(contentsOf: [entries[1], entries[5]])
        #expect(window.groups.map(\.stream) == [2])
        #expect(window.activeCount == 1)
    }

    @Test("Full 500-record main and helper windows evict incrementally with zero full rebuilds")
    func fullWindowEvictionZeroRebuilds() {
        #if DEBUG
        let initial = DebugScrollBenchFixtures.initialLiveRecords()
        #expect(initial.main.count == LiveWatchFeedBuilder.defaultKeep)
        #expect(initial.sub.count == LiveWatchFeedBuilder.defaultKeep)
        #endif

        var allMain: [LiveWatchEntry] = []
        var feed = LiveWatchFeedBuilder(keep: LiveWatchFeedBuilder.defaultKeep, formatMinute: Self.utcMinute)
        var nextId = 0

        #if DEBUG
        for rec in initial.main {
            let entry = LiveWatchEntry(id: nextId, record: rec)
            nextId += 1
            allMain.append(entry)
            feed.append(entry)
        }
        #else
        for i in 0..<LiveWatchFeedBuilder.defaultKeep {
            let at = String(format: "2026-12-28T18:%02d:%02dZ", 10 + i / 20, (i * 3) % 60)
            let rec: LiveRecord = i % 2 == 0
                ? LiveRecord(kind: .step, at: at, stepId: "init-\(i)", stepKind: "shell", target: "cmd \(i)")
                : LiveRecord(kind: .done, at: at, stepId: "init-\(i - 1)", ok: true, out: ["ok \(i)"])
            let entry = LiveWatchEntry(id: nextId, record: rec)
            nextId += 1
            allMain.append(entry)
            feed.append(entry)
        }
        #endif

        #expect(feed.recordCount == LiveWatchFeedBuilder.defaultKeep)
        #expect(feed.fullRebuildCount == 0)

        // Stream 150 more records past the 500-record cap across steps, say, done, and minute boundaries.
        for seq in 0..<150 {
            let at = String(format: "2026-12-28T18:%02d:%02dZ", 35 + seq / 20, (seq * 3) % 60)
            let rec: LiveRecord
            switch seq % 3 {
            case 0:
                rec = LiveRecord(kind: .step, at: at, stepId: "live-\(seq / 3)", stepKind: "shell", target: "swift test \(seq)")
            case 1:
                rec = LiveRecord(kind: .say, at: at, text: ["Streaming line \(seq)"])
            default:
                rec = LiveRecord(kind: .done, at: at, stepId: "live-\(seq / 3)", ok: seq % 9 != 8, out: ["result \(seq)"])
            }
            let entry = LiveWatchEntry(id: nextId, record: rec)
            nextId += 1
            allMain.append(entry)
            feed.append(entry)
        }

        #expect(feed.recordCount == LiveWatchFeedBuilder.defaultKeep)
        #expect(feed.fullRebuildCount == 0, "Full-window streaming must evict incrementally without rebuilding all 500 records")
        let expectedMain = LiveWatchFeedBuilder.buildBlocks(
            from: Array(allMain.suffix(LiveWatchFeedBuilder.defaultKeep)),
            keep: LiveWatchFeedBuilder.defaultKeep,
            formatMinute: Self.utcMinute
        )
        #expect(feed.blocks == expectedMain)

        // Full 500-record helper window streaming 150 more records across streams (including exhausting stream 1).
        var allSub: [LiveWatchEntry] = []
        var helper = LiveWatchHelperBuilder(keep: LiveWatchFeedBuilder.defaultKeep, formatMinute: Self.utcMinute)
        var subId = 0
        #if DEBUG
        for rec in initial.sub {
            let entry = LiveWatchEntry(id: subId, record: rec)
            subId += 1
            allSub.append(entry)
            helper.append(entry)
        }
        #else
        for stream in 1...4 {
            let child = LiveWatchEntry(id: subId, record: LiveRecord(kind: .child, at: "2026-12-28T18:10:00Z", stream: stream, desc: "Helper \(stream)"))
            subId += 1
            allSub.append(child)
            helper.append(child)
            for s in 1...62 {
                let at = String(format: "2026-12-28T18:%02d:%02dZ", 10 + s / 10, (s * 5) % 60)
                let step = LiveWatchEntry(id: subId, record: LiveRecord(kind: .step, at: at, stepId: "s-\(stream)-\(s)", stepKind: "read", target: "F\(s).swift", stream: stream))
                subId += 1
                allSub.append(step)
                helper.append(step)
                let done = LiveWatchEntry(id: subId, record: LiveRecord(kind: .done, at: at, stepId: "s-\(stream)-\(s)", ok: true, out: ["ok"], stream: stream))
                subId += 1
                allSub.append(done)
                helper.append(done)
            }
        }
        #endif

        for seq in 0..<150 {
            let stream = (seq % 3) + 2 // streams 2..4 so stream 1 completely evicts out of the 500 window
            let at = String(format: "2026-12-28T18:%02d:%02dZ", 40 + seq / 20, (seq * 3) % 60)
            let rec: LiveRecord = seq % 2 == 0
                ? LiveRecord(kind: .step, at: at, stepId: "sub-live-\(seq)", stepKind: "read", target: "M\(seq).swift", stream: stream)
                : LiveRecord(kind: .done, at: at, stepId: "sub-live-\(seq - 1)", ok: true, out: ["ok \(seq)"], stream: stream)
            let entry = LiveWatchEntry(id: subId, record: rec)
            subId += 1
            allSub.append(entry)
            helper.append(entry)
        }

        #expect(helper.recordCount == LiveWatchFeedBuilder.defaultKeep)
        #expect(helper.fullRebuildCount == 0, "Full-window helper streaming must evict per-stream with zero full rebuilds")
        let expectedSub = LiveWatchHelperBuilder.buildHelperGroups(
            from: Array(allSub.suffix(LiveWatchFeedBuilder.defaultKeep)),
            keep: LiveWatchFeedBuilder.defaultKeep,
            formatMinute: Self.utcMinute
        )
        #expect(helper.groups == expectedSub)
    }

    @Test("Scrolling holds both logs until idle or an urgent record and preserves arrival order")
    @MainActor
    func liveWatchDelivery() {
        let gate = ScrollPauseGate(scope: "studio")
        var announced: [LiveRecord] = []
        let watch = LiveWatchStreamBuffer { announced.append($0) }
        watch.start(run: 41, gate: gate, scope: gate.scope)
        let first = LiveRecord(kind: .say, text: ["Opening the project"])
        let helper = LiveRecord(kind: .say, text: ["Reading the plan"], stream: 3)
        let progress = LiveRecord(kind: .say, text: ["Checking the changes"])
        let question = LiveRecord(kind: .you, text: ["Keep the screenshots?"])
        watch.replace(main: [first], sub: [])
        let initialID = watch.output.id
        let offset = watch.output.offset

        gate.setScrolling(true, surface: "live")
        let changed = triggersObservation({
            (watch.feed.lastEntryId, watch.helpers.groups, watch.output.offset)
        }) {
            watch.append(helper, file: .sub)
            watch.append(progress, file: .main)
            watch.append(progress, file: .main)
        }
        #expect(!changed)
        #expect(announced.isEmpty)
        #expect(gate.pendingCount == 1)

        watch.append(question, file: .main)
        #expect(gate.isScrolling)
        #expect(gate.pendingCount == 0)
        #expect(watch.feed.blocks == LiveWatchFeedBuilder.buildBlocks(from: [
            LiveWatchEntry(id: 0, record: first),
            LiveWatchEntry(id: 2, record: progress),
            LiveWatchEntry(id: 3, record: progress),
            LiveWatchEntry(id: 4, record: question)
        ]))
        #expect(watch.helpers.groups == LiveWatchHelperBuilder.buildHelperGroups(from: [
            LiveWatchEntry(id: 1, record: helper)
        ]))
        #expect(watch.output.id == initialID)
        #expect(watch.output.replay(after: offset) == WatchOutput([progress, progress, question]).replay(after: 0))
        #expect(announced == [progress, progress, question])

        let end = LiveRecord(kind: .end, ok: false, stream: 3)
        watch.append(progress, file: .main)
        watch.append(end, file: .sub)
        #expect(watch.helpers.groups.first?.status == .failed)
        #expect(watch.feed.recordCount == 5)
        #expect(gate.pendingCount == 0)

        let next = LiveRecord(kind: .say, text: ["Saving the report"])
        watch.append(next, file: .main)
        #expect(watch.feed.recordCount == 5)
        gate.setScrolling(false, surface: "live")
        #expect(watch.feed.recordCount == 6)
        #expect(watch.output.replay(after: offset) == WatchOutput([progress, progress, question, progress, next]).replay(after: 0))

        watch.setDragging(true)
        watch.append(progress, file: .main)
        #expect(watch.feed.recordCount == 6)
        watch.setDragging(false)
        #expect(watch.feed.recordCount == 7)
        let over = LiveRecord(kind: .over, ok: true)
        gate.setScrolling(true, surface: "live")
        watch.append(next, file: .main)
        watch.append(over, file: .main)
        #expect(watch.feed.recordCount == 9)
        watch.finish { Issue.record("The end record already announced completion") }
        gate.setScrolling(false, surface: "live")
        #expect(announced == [progress, progress, question, progress, next, progress, next, over])
        #expect(watch.output.offset == 9)
    }

    @Test("Replacement windows, cancellation and a new watch cannot replay a stale backlog")
    @MainActor
    func liveWatchLifetime() {
        let gate = ScrollPauseGate(scope: "studio")
        let watch = LiveWatchStreamBuffer()
        watch.start(run: 41, gate: gate, scope: gate.scope)
        gate.setScrolling(true, surface: "live")
        let old = LiveRecord(kind: .say, text: ["Earlier changes"])
        let main = LiveRecord(kind: .say, text: ["Reviewing the diff"])
        let sub = LiveRecord(kind: .say, text: ["Reviewing tests"], stream: 1)
        watch.append(old, file: .main)
        watch.append(sub, file: .sub)
        watch.replace(main: [main])
        #expect(watch.output.replay(after: 0) == WatchOutput([main]).replay(after: 0))
        #expect(watch.helpers.recordCount == 1)

        let id = watch.output.id
        watch.append(main, file: .main)
        watch.append(sub, file: .sub)
        watch.replace(sub: [])
        #expect(watch.helpers.groups.isEmpty)
        #expect(watch.output.id == id)
        #expect(watch.output.offset == 2)
        watch.append(old, file: .main)
        watch.append(sub, file: .sub)
        watch.replace(main: [main], sub: [])
        #expect(watch.output.id != id)
        #expect(watch.output.offset == 1)
        #expect(watch.helpers.groups.isEmpty)

        watch.append(old, file: .main)
        watch.append(sub, file: .sub)
        watch.stop()
        watch.append(.init(kind: .over), file: .main)
        #expect(gate.pendingCount == 0)
        #expect(watch.output.offset == 1)
        watch.start(run: 42, gate: gate, scope: gate.scope)
        watch.replace(main: [])
        watch.append(main, file: .main)
        var finished = false
        watch.finish { finished = true }
        #expect(finished)
        #expect(watch.output.replay(after: 0) == WatchOutput([main]).replay(after: 0))
        #expect(watch.helpers.groups.isEmpty)
        #expect(gate.pendingCount == 0)

        watch.start(run: 43, gate: gate, scope: gate.scope)
        watch.replace(main: [])
        watch.append(old, file: .main)
        gate.reset(scope: "other", clearSurfaces: true)
        watch.append(.init(kind: .over), file: .main)
        watch.flush()
        #expect(watch.output.offset == 0)
    }

    @Test("LiveWatchPendingBuffer bounds scroll queues at 500 and emits explicit cut records on drain")
    func pendingBufferBoundsQueuesAndRecordsDrops() {
        var buffer = LiveWatchPendingBuffer(limit: LiveWatchFeedBuilder.defaultKeep)
        for i in 0..<1_200 {
            buffer.appendMain(LiveRecord(kind: .say, at: "2026-12-28T18:10:00Z", text: ["line \(i)"]))
        }
        #expect(buffer.pendingMainCount == 500)
        #expect(buffer.droppedMain == 700)

        let drainedMain = buffer.takeMain()
        #expect(buffer.pendingMainCount == 0)
        #expect(buffer.droppedMain == 0)
        #expect(drainedMain.count == 501)
        #expect(drainedMain.first?.kind == .cut)
        #expect(drainedMain.first?.dropped == 700)
        #expect(drainedMain[1].text == ["line 700"])
        #expect(drainedMain.last?.text == ["line 1199"])

        for i in 0..<900 {
            let stream = (i % 2) + 1
            buffer.appendSub(LiveRecord(kind: .step, at: "2026-12-28T18:10:00Z", stepId: "s\(i)", target: "f\(i)", stream: stream))
        }
        #expect(buffer.pendingSubCount == 500)
        #expect(buffer.droppedSub == 400)

        let drainedSub = buffer.takeSub()
        #expect(buffer.pendingSubCount == 0)
        #expect(buffer.droppedSub == 0)
        let cuts = drainedSub.filter { $0.kind == .cut }
        #expect(cuts.count == 2)
        #expect(cuts.reduce(0) { $0 + ($1.dropped ?? 0) } == 400)
        #expect(drainedSub.count == 502)
        #expect(drainedSub.last?.stepId == "s899")
    }
}

private final class InMemoryGlanceFiles: CompanionGlanceFiles, @unchecked Sendable {
    var glance: CompanionGlance?
    var marker: UInt64?

    func saveGlance(_ glance: CompanionGlance) throws { self.glance = glance }
    func loadGlance() -> CompanionGlance? { glance }
    func glanceExists() -> Bool { glance != nil }
    func deleteGlance() throws { glance = nil }
    func saveMarker(_ generation: UInt64) throws { self.marker = generation }
    func loadMarker() -> UInt64? { marker }
    func deleteMarker() throws { marker = nil }
}

private final class InMemoryScrubFlag: CompanionScrubFlag, @unchecked Sendable {
    var pending = false
}

@Suite("Ordered persistence, urgent updates, exact run binding, and glance freshness")
struct CompanionOrderingAndSafetyTests {

    private static func makeGlance(label: String, needsCount: Int) -> CompanionGlance {
        CompanionGlance(
            savedAt: Date(timeIntervalSince1970: 1_800_000_000),
            workspaceLabel: label,
            showsTitles: true,
            needsCount: needsCount,
            needs: [],
            runningCount: 0,
            runningMore: false,
            running: [],
            lastResult: nil,
            roadmapNextUp: nil
        )
    }

    private static func makeWorkRow(
        id: String,
        title: String = "Task",
        group: WorkRowGroup = .building,
        rank: Int = 1,
        detail: String? = "Working",
        statusToken: String = "running",
        threadRun: Int? = nil,
        check: WorkCheck? = nil, problem: String? = nil, tone: WorkWordTone? = nil, label: String? = nil
    ) -> WorkRow {
        let statusTone: WorkStatusTone = switch statusToken {
        case "running": .live
        case "finished", "completed": .done
        case "stopped": .problem
        default: .attention
        }
        let wordTone: WorkWordTone = switch statusToken {
        case "running": .live
        case "finished", "completed": .done
        case "stopped": .failed
        default: .needs
        }
        var row = WorkRow(
            seen: false,
            id: id,
            title: title,
            href: "/t/\(id)",
            project: "toolroll",
            age: "1m",
            status: WorkStatus(label: label ?? statusToken, tone: statusTone, token: statusToken),
            word: WorkWord(word: statusToken, tone: tone ?? wordTone),
            chip: nil,
            group: group,
            rank: rank, check: check,
            detail: detail, problem: problem
        )
        row.threadRun = threadRun
        return row
    }

    private static func makeFleetTile(runId: Int, taskId: String, state: String = "working", now: String = "Running") -> LiveFleetTile {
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
            changedFiles: 1,
            insertions: 5,
            deletions: 2,
            startedAt: "2026-12-28T18:00:00Z",
            stepStates: ["in_progress"],
            signalAt: "2026-12-28T18:02:00Z",
            activity: now,
            local: true
        )
    }

    @Test("CompanionGlanceOrderedWriter drops older detached writes after remove, newer write, or refresh")
    func glanceOrderedWriterPreventsResurrectionAndClobber() {
        let writer = CompanionGlanceOrderedWriter()
        let files = InMemoryGlanceFiles()
        let flag = InMemoryScrubFlag()
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)

        // 1. Detached write claimed before unpair/remove must never resurrect glance after remove().
        let revBeforeUnpair = writer.nextRevision()
        let removed = writer.remove(files: files, flag: flag)
        #expect(removed == .removed)

        let lateAfterRemove = writer.writeIfCurrent(
            Self.makeGlance(label: "Old Mac", needsCount: 3),
            revision: revBeforeUnpair,
            files: files,
            flag: flag,
            now: t0
        )
        #expect(lateAfterRemove == nil)
        #expect(writer.read(files: files, flag: flag) == nil)
        #expect(!files.glanceExists())

        // 2. Older detached revision arriving after a newer detached revision is dropped.
        let revOld = writer.nextRevision()
        let revNew = writer.nextRevision()
        #expect(writer.writeIfCurrent(Self.makeGlance(label: "Newer", needsCount: 2), revision: revNew, files: files, flag: flag, now: t0.addingTimeInterval(1)) == .written)
        #expect(writer.writeIfCurrent(Self.makeGlance(label: "Older", needsCount: 9), revision: revOld, files: files, flag: flag, now: t0) == nil)
        #expect(writer.read(files: files, flag: flag)?.workspaceLabel == "Newer")
        #expect(writer.read(files: files, flag: flag)?.needsCount == 2)

        // 3. Synchronous refresh(fresh:) advances watermark so earlier detached revision cannot overwrite it.
        let revBeforeRefresh = writer.nextRevision()
        #expect(writer.refresh(fresh: Self.makeGlance(label: "Refreshed", needsCount: 1), files: files, flag: flag, now: t0.addingTimeInterval(2)) == .written)
        #expect(writer.writeIfCurrent(Self.makeGlance(label: "Stale", needsCount: 7), revision: revBeforeRefresh, files: files, flag: flag, now: t0) == nil)
        #expect(writer.read(files: files, flag: flag)?.workspaceLabel == "Refreshed")
    }

    @Test("CompanionChatBookStore and CompanionSnapshotStore drop stale detached writes after newer saves or deletes")
    func diskStoresPreventStaleOverwriteAndResurrection() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ordered-stores-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let chatStore = CompanionChatBookStore(
            directory: dir.appendingPathComponent("chat", isDirectory: true),
            tombstones: CompanionPairingTombstones(),
            writeGate: CompanionThreadSnapshotWriteGate()
        )

        var oldBook = CompanionChatBook(machineId: "mac-a", deviceId: "dev-1")
        oldBook.setDraft("old draft", for: ChatThread.lead.key)
        var newBook = CompanionChatBook(machineId: "mac-a", deviceId: "dev-1")
        newBook.setDraft("newer draft", for: ChatThread.lead.key)

        // Delayed detached rev1 cannot overwrite newer synchronous save.
        let chatRev1 = chatStore.nextRevision(machineId: "mac-a", deviceId: "dev-1")
        try chatStore.save(newBook)
        #expect(try chatStore.save(oldBook, revision: chatRev1) == false)
        #expect(chatStore.load(machineId: "mac-a", deviceId: "dev-1").drafts[ChatThread.lead.key] == "newer draft")

        let (started, signal) = AsyncStream<Void>.makeStream()
        let release = DispatchSemaphore(value: 0)
        let busy = chatStore.writeGate.enqueueLatest("busy") {
            signal.yield()
            signal.finish()
            return release.wait(timeout: .now() + 5) == .success
        }
        for await _ in started { break }
        let stale = chatStore.enqueue(oldBook)
        newBook.hold(ChatThread.lead.key)
        newBook.send(ChatOutboxEntry(key: "original", threadKey: "lead", text: "private words",
                                     createdAt: .now, attempts: 1), from: ChatThread.lead.key)
        newBook.send(ChatOutboxEntry(key: "retry", threadKey: "lead", text: "hello", createdAt: .now))
        let latest = chatStore.enqueue(newBook)
        release.signal()
        #expect(await busy.value)
        #expect(await stale.value)
        #expect(await latest.value)
        let saved = chatStore.load(machineId: "mac-a", deviceId: "dev-1")
        #expect(saved.drafts.isEmpty)
        #expect(saved.outbox.first?.isDropped == true)
        #expect(saved.outbox.first?.state == .unconfirmed)
        #expect(saved.outbox.first?.key == "original")
        #expect(saved.nextRetry(excluding: [])?.key == "retry")
        let data = try Data(contentsOf: dir.appendingPathComponent("chat").appendingPathComponent(
            CompanionChatBookStore.fileName(machineId: "mac-a", deviceId: "dev-1")))
        #expect(!String(decoding: data, as: UTF8.self).contains("private words"))

        // Delayed detached rev2 cannot resurrect book after delete(machineId:deviceId:).
        let chatRev2 = chatStore.nextRevision(machineId: "mac-a", deviceId: "dev-1")
        let pending = chatStore.enqueue(newBook)
        chatStore.delete(machineId: "mac-a", deviceId: "dev-1")
        #expect(await pending.value)
        #expect(await !chatStore.enqueue(oldBook).value)
        #expect(try chatStore.save(newBook, revision: chatRev2) == false)
        #expect(chatStore.load(machineId: "mac-a", deviceId: "dev-1").drafts.isEmpty)

        // Delayed detached rev3 on another pairing cannot resurrect after deleteAll().
        var bookB = CompanionChatBook(machineId: "mac-b", deviceId: "dev-1")
        bookB.setDraft("secret draft", for: ChatThread.lead.key)
        let chatRev3 = chatStore.nextRevision(machineId: "mac-b", deviceId: "dev-1")
        chatStore.deleteAll()
        #expect(try chatStore.save(bookB, revision: chatRev3) == false)
        #expect(chatStore.load(machineId: "mac-b", deviceId: "dev-1").drafts.isEmpty)

        // Same invariants for CompanionSnapshotStore.
        let snapStore = CompanionSnapshotStore(
            directory: dir.appendingPathComponent("snap", isDirectory: true),
            tombstones: CompanionPairingTombstones(),
            writeGate: CompanionThreadSnapshotWriteGate()
        )
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let oldSnap = CompanionSnapshot(machineId: "mac-a", deviceId: "dev-1", savedAt: t0, workspaceLabel: "Old", needsCount: 4)
        let newSnap = CompanionSnapshot(machineId: "mac-a", deviceId: "dev-1", savedAt: t0.addingTimeInterval(5), workspaceLabel: "New", needsCount: 1)

        let threads = CompanionThreadSnapshotStore(directory: dir.appendingPathComponent("threads"),
                                                  tombstones: CompanionPairingTombstones(), writeGate: .init())
        try snapStore.save(oldSnap)
        try threads.save(.init(machineId: "mac-a", deviceId: "dev-1"))
        let freshBooks = CompanionChatBookStore(directory: dir.appendingPathComponent("new-books"),
                                                tombstones: .init(), writeGate: .init())
        try freshBooks.save(newBook)
        let restored = await CompanionLaunchSnapshot.load(machineId: "mac-a", deviceId: "dev-1",
                                                           snapshots: snapStore, books: freshBooks, threads: threads)
        #expect(restored?.workspace == oldSnap)
        #expect(restored?.book == saved)
        #expect(restored?.threads?.deviceId == "dev-1")
        let removed = await CompanionLaunchSnapshot.load(machineId: "mac-a", deviceId: "dev-1",
                                                          snapshots: snapStore, books: chatStore, threads: threads)
        #expect(removed == nil)
        let snapRev1 = snapStore.nextRevision(machineId: "mac-a", deviceId: "dev-1")
        try snapStore.save(newSnap)
        #expect(try snapStore.save(oldSnap, revision: snapRev1) == false)
        #expect(snapStore.load(machineId: "mac-a", deviceId: "dev-1")?.workspaceLabel == "New")

        let snapRev2 = snapStore.nextRevision(machineId: "mac-a", deviceId: "dev-1")
        snapStore.delete(machineId: "mac-a", deviceId: "dev-1")
        #expect(try snapStore.save(newSnap, revision: snapRev2) == false)
        #expect(snapStore.load(machineId: "mac-a", deviceId: "dev-1") == nil)

        let snapB = CompanionSnapshot(machineId: "mac-b", deviceId: "dev-1", savedAt: t0, workspaceLabel: "Mac B", needsCount: 2)
        let snapRev3 = snapStore.nextRevision(machineId: "mac-b", deviceId: "dev-1")
        snapStore.deleteAll()
        #expect(try snapStore.save(snapB, revision: snapRev3) == false)
        #expect(snapStore.load(machineId: "mac-b", deviceId: "dev-1") == nil)
    }

    @Test("DirectChatAccessCoordinator enforces monotonic deferred list reads and detects immediate access/urgency changes")
    func directListOrderingAndImmediateUrgency() {
        var fence = CompanionSessionFence()
        fence.enter("mac-a\0dev-1")
        let pairingTicket = fence.ticket()
        var coord = DirectChatAccessCoordinator()
        var persisted: CompanionThreadSnapshot? = CompanionThreadSnapshot(machineId: "mac-a", deviceId: "dev-1")
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)

        let d1 = DirectChatSummary(id: "d-1", agent: "Claude", title: "One", project: "toolroll", changed: 0, readOnly: false, live: ThreadLive(state: "running", activity: "Step 1"))
        let d2 = DirectChatSummary(id: "d-2", agent: "Codex", title: "Two", project: "toolroll", changed: 0, readOnly: false, live: ThreadLive(state: "completed", activity: nil))
        let initialTicket = coord.beginListRead()
        #expect(coord.applyList([d1, d2], ticket: initialTicket, pairingTicket: pairingTicket, fence: fence, at: t0, persisted: &persisted).applied)

        // Cosmetic activity update can wait while scrolling.
        let d1Progress = DirectChatSummary(id: "d-1", agent: "Claude", title: "One", project: "toolroll", changed: 0, readOnly: false, live: ThreadLive(state: "running", activity: "Step 2"))
        #expect(!coord.listRequiresImmediateApply([d1Progress, d2], persisted: persisted))

        // Revoked/vanished thread, readOnly access change, asking, or stuck must apply immediately.
        #expect(coord.listRequiresImmediateApply([d1], persisted: persisted))
        let d2ReadOnly = DirectChatSummary(id: "d-2", agent: "Codex", title: "Two", project: "toolroll", changed: 0, readOnly: true, live: ThreadLive(state: "completed", activity: nil))
        #expect(coord.listRequiresImmediateApply([d1, d2ReadOnly], persisted: persisted))
        let d1Asking = DirectChatSummary(id: "d-1", agent: "Claude", title: "One", project: "toolroll", changed: 0, readOnly: false, live: ThreadLive(state: "asking", activity: "Question"))
        #expect(coord.listRequiresImmediateApply([d1Asking, d2], persisted: persisted))
        let d1Stuck = DirectChatSummary(id: "d-1", agent: "Claude", title: "One", project: "toolroll", changed: 0, readOnly: false, live: ThreadLive(state: "stopped", activity: nil))
        #expect(coord.listRequiresImmediateApply([d1Stuck, d2], persisted: persisted))

        // Concurrent list reads: #2 finishes first and is accepted before buffering; older #1 finishing later is rejected.
        let ticket1 = coord.beginListRead()
        let ticket2 = coord.beginListRead()
        #expect(coord.acceptListRead(ticket2, pairingTicket: pairingTicket, fence: fence) == true)
        #expect(coord.acceptListRead(ticket1, pairingTicket: pairingTicket, fence: fence) == false)

        // When scroll ends, applying #2 succeeds and #1 is rejected.
        let res1 = coord.applyAcceptedList([d1, d2], ticket: ticket1, pairingTicket: pairingTicket, fence: fence, at: t0.addingTimeInterval(2), persisted: &persisted)
        #expect(!res1.applied)
        let res2 = coord.applyAcceptedList([d1Progress, d2], ticket: ticket2, pairingTicket: pairingTicket, fence: fence, at: t0.addingTimeInterval(3), persisted: &persisted)
        #expect(res2.applied)
        #expect(coord.directList?.first?.live?.activity == "Step 2")

        // A refusal purge while a read is buffered invalidates it so refused threads never reappear.
        let ticket3 = coord.beginListRead()
        #expect(coord.acceptListRead(ticket3, pairingTicket: pairingTicket, fence: fence) == true)
        _ = coord.purge(.allDirect, pairingTicket: pairingTicket, fence: fence, persisted: &persisted)
        let res3 = coord.applyAcceptedList([d1, d2], ticket: ticket3, pairingTicket: pairingTicket, fence: fence, at: t0.addingTimeInterval(4), persisted: &persisted)
        #expect(!res3.applied)
        #expect(coord.directList == [])
    }

    @Test("A list read overtaken by a batch archive cannot restore a thread")
    @MainActor
    func archiveSupersedesHeldRead() {
        let store = CompanionObservedStore()
        let gate = ScrollPauseGate()
        let ticket = store.listRevision
        let id = "direct:one"
        var saved = ListPreferences()
        saved[id] = .pinned
        gate.setScrolling(true, surface: "threads")
        gate.applyOrDefer(key: "lists") {
            store.applyLists(saved, demo: false, ticket: ticket)
        }
        store.setListItem(id, to: .archived, demo: false)
        gate.setScrolling(false, surface: "threads")
        #expect(store.lists.preferences[id] == .archived)
    }

    @Test("CompanionUrgentChange distinguishes immediate removals/approvals/stops from cosmetic refreshes")
    func urgentChangePredicates() {
        let r1 = Self.makeWorkRow(id: "t-1", detail: "Step 1", threadRun: 41)
        let r1Progress = Self.makeWorkRow(id: "t-1", detail: "Step 2", threadRun: 41)
        let r1Stopped = Self.makeWorkRow(id: "t-1", group: .rest, rank: 3, detail: "Stopped", statusToken: "stopped", threadRun: 41)
        let page1 = InboxPage(rows: [r1], otherNeeds: [], next: nil)
        for row in [
            Self.makeWorkRow(id: r1.id, threadRun: 41, check: .failed),
            Self.makeWorkRow(id: r1.id, threadRun: 41, problem: "Unavailable"),
            Self.makeWorkRow(id: r1.id, threadRun: 41, tone: .failed),
            Self.makeWorkRow(id: r1.id, threadRun: 41, label: "Checking")
        ] {
            let next = InboxPage(rows: [row], otherNeeds: [], next: nil)
            #expect(CompanionUrgentChange.inboxRequiresImmediateApply(current: page1, next: next))
        }
        let pageProgress = InboxPage(rows: [r1Progress], otherNeeds: [], next: nil)
        let pageRemoved = InboxPage(rows: [], otherNeeds: [], next: nil)
        let pageStopped = InboxPage(rows: [r1Stopped], otherNeeds: [], next: nil)

        #expect(!CompanionUrgentChange.inboxRequiresImmediateApply(current: page1, next: pageProgress))
        #expect(CompanionUrgentChange.inboxRequiresImmediateApply(current: page1, next: pageRemoved))
        #expect(CompanionUrgentChange.inboxRequiresImmediateApply(current: page1, next: pageStopped))

        let t1 = Self.makeFleetTile(runId: 41, taskId: "t-1", state: "working", now: "Running 1")
        let t1Progress = Self.makeFleetTile(runId: 41, taskId: "t-1", state: "working", now: "Running 2")
        let t1Paused = Self.makeFleetTile(runId: 41, taskId: "t-1", state: "paused", now: "Paused")
        #expect(!CompanionUrgentChange.fleetRequiresImmediateApply(current: [t1], next: [t1Progress]))
        #expect(CompanionUrgentChange.fleetRequiresImmediateApply(current: [t1], next: []))
        #expect(CompanionUrgentChange.fleetRequiresImmediateApply(current: [t1], next: [t1Paused]))

        let task = StepTask(id: r1.id, root: r1.id, title: r1.title, state: "building")
        typealias Steps = ToolrollCompanionCore.StepCards
        let current = Steps(task: task, chain: .justCode)
        let changes: [Steps] = [
            .init(task: task, chain: .justCode, failure: .init(line: "Build failed", failedInARow: 1)),
            .init(task: task, chain: .justCode, held: .init(id: 1, reason: "Paused")),
            .init(task: task, chain: .justCode, stopped: .init(run: 1)),
            .init(task: task, chain: .justCode, retry: .init(run: 1, digest: "new")),
            .init(task: task, chain: .justCode, check: .failed),
            .init(task: task, chain: .justCode, passkey: .init(protectedPaths: ["deploy"])),
            .init(task: task, chain: .justCode, cards: [.init(key: .plan, label: "Plan", state: .current,
                  mark: .needs, sentence: "Review plan", needsYou: true, inChain: true)]),
            .init(task: task, chain: .justCode, plan: .init(source: "Changed scope")),
            .init(task: task, chain: .justCode, messages: [.init(answer: true, text: "Ready", agent: nil, receipt: "sent")])
        ]
        for (index, change) in changes.enumerated() {
            let immediate = CompanionUrgentChange.stepsRequiresImmediateApply(current: current, next: change)
            #expect(immediate, "Task change \(index)")
        }

        let listsA = ListPreferences()
        var listsPinned = ListPreferences()
        listsPinned["task:t-1"] = .pinned
        var listsArchived = ListPreferences()
        listsArchived["task:t-1"] = .archived
        #expect(CompanionUrgentChange.listsRequiresImmediateApply(current: listsA, next: listsPinned))
        #expect(CompanionUrgentChange.listsRequiresImmediateApply(current: listsA, next: listsArchived))

        let m1 = PhoneChatMessage(id: 1, role: .assistant, text: "Working on it", createdAt: "2026-12-28T18:00:00Z")
        let m2 = PhoneChatMessage(id: 2, role: .assistant, text: "Still working", createdAt: "2026-12-28T18:01:00Z")
        let chat1 = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead"), leadName: "Lead", canSend: true, busy: true, earlier: false, messages: [m1])
        let chatProgress = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead"), leadName: "Lead", canSend: true, busy: true, earlier: false, messages: [m1, m2])
        let chatRevoked = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead"), leadName: "Lead", canSend: false, busy: true, earlier: false, messages: [m1])
        let chatStopped = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead"), leadName: "Lead", canSend: true, busy: false, earlier: false, messages: [m1])
        #expect(!CompanionUrgentChange.chatRequiresImmediateApply(current: chat1, next: chat1))
        #expect(CompanionUrgentChange.chatRequiresImmediateApply(current: chat1, next: chatProgress))
        for message in [
            PhoneChatMessage(id: 1, role: m1.role, text: "Stopped", createdAt: m1.createdAt),
            PhoneChatMessage(id: 1, role: m1.role, text: m1.text, createdAt: m1.createdAt, delivery: .init(state: .notSent))
        ] {
            let edited = PhoneChat(key: "lead", thread: chat1.thread, busy: true, messages: [message])
            #expect(CompanionUrgentChange.chatRequiresImmediateApply(current: chat1, next: edited))
        }
        #expect(CompanionUrgentChange.chatRequiresImmediateApply(current: chat1, next: chatRevoked))
        #expect(CompanionUrgentChange.chatRequiresImmediateApply(current: chat1, next: chatStopped))

        #expect(!LiveWatchFeedBuilder.recordRequiresImmediateFlush(LiveRecord(kind: .say, text: ["hi"])))
        #expect(!LiveWatchFeedBuilder.recordRequiresImmediateFlush(LiveRecord(kind: .done, ok: true)))
        #expect(LiveWatchFeedBuilder.recordRequiresImmediateFlush(LiveRecord(kind: .done, ok: false)))
        #expect(LiveWatchFeedBuilder.recordRequiresImmediateFlush(LiveRecord(kind: .over)))
        #expect(LiveWatchFeedBuilder.recordRequiresImmediateFlush(LiveRecord(kind: .cut, dropped: 5)))
    }

    @Test("A run that ends keeps the page watching it")
    @MainActor
    func endedRunKeepsItsBox() {
        let store = CompanionObservedStore()
        store.applyLiveFleet([Self.makeFleetTile(runId: 41, taskId: "t-1", state: "working", now: "Editing")])
        let watched = store.runBox(41)
        store.applyLiveFleet([])
        #expect(store.runBox(41) === watched)
    }

    @Test("CompanionObservedStore binds live tiles strictly to threadRun when set and never falls back to another run")
    @MainActor
    func exactRunBindingNeverTargetsWrongRun() {
        let store = CompanionObservedStore()
        let rowPinnedTo41 = Self.makeWorkRow(id: "t-1", threadRun: 41)
        let page = InboxPage(rows: [rowPinnedTo41], otherNeeds: [], next: nil)
        let tile42 = Self.makeFleetTile(runId: 42, taskId: "t-1", state: "working", now: "New run 42")

        // Run 41 is gone; fleet only has run 42 for t-1. Store must NOT attach run 42 to the row showing run 41.
        _ = store.applyInbox(.all, page: page, phase: .loaded, updatedAt: Date(), needsCount: 0, alertBadge: 0, updateCounts: true, demo: false)
        _ = store.applyLiveFleet([tile42])
        #expect(store.taskBox("t-1").liveTile == nil)

        // When exact run 41 is present alongside 42, it binds strictly to run 41.
        let tile41 = Self.makeFleetTile(runId: 41, taskId: "t-1", state: "working", now: "Exact run 41")
        _ = store.applyLiveFleet([tile41, tile42])
        #expect(store.taskBox("t-1").liveTile?.runId == 41)
        let done = Self.makeFleetTile(runId: 41, taskId: "t-1", state: "done")
        store.applyLiveFleet([done, tile42])
        #expect(store.fleet.taskBucketOverrides["t-1"] == .settled)
        let repinned = Self.makeWorkRow(id: "t-1", threadRun: 42)
        store.applyInbox(.all, page: .init(rows: [repinned], otherNeeds: [], next: nil),
                         updatedAt: nil, needsCount: nil, alertBadge: nil, updateCounts: false, demo: false)
        #expect(store.fleet.taskBucketOverrides["t-1"] == nil)

        // When threadRun is nil, falling back to byTask is allowed.
        let unpinnedRow = Self.makeWorkRow(id: "t-2", threadRun: nil)
        let tile99 = Self.makeFleetTile(runId: 99, taskId: "t-2", state: "working", now: "Run 99")
        _ = store.applyInbox(.all, page: InboxPage(rows: [unpinnedRow], otherNeeds: [], next: nil), phase: .loaded, updatedAt: Date(), needsCount: 0, alertBadge: 0, updateCounts: true, demo: false)
        _ = store.applyLiveFleet([tile99])
        #expect(store.taskBox("t-2").liveTile?.runId == 99)
    }

    @Test("CompanionGlance uses fresher All page over stale Running page so finished tasks clear from Live Activity")
    func glancePrefersFresherAllOverStaleRunning() {
        let tOld = Date(timeIntervalSince1970: 1_800_000_100)
        let tNew = Date(timeIntervalSince1970: 1_800_000_200)
        let runningRow = Self.makeWorkRow(id: "t-run", title: "Finished build", group: .building, rank: 1, statusToken: "running")
        let doneRow = Self.makeWorkRow(id: "t-run", title: "Finished build", group: .rest, rank: 3, statusToken: "finished")

        // Stale Running page still shows t-run; newer All page shows t-run is now completed (0 running).
        let snapAllNewer = CompanionSnapshot(
            machineId: "mac-a",
            deviceId: "dev-1",
            savedAt: tNew,
            workspaceLabel: "Studio",
            needsCount: 0,
            inbox: [
                WorkView.running.rawValue: InboxPage(rows: [runningRow], otherNeeds: [], next: nil),
                WorkView.all.rawValue: InboxPage(rows: [doneRow], otherNeeds: [], next: nil),
            ],
            inboxSavedAt: [
                WorkView.running.rawValue: tOld,
                WorkView.all.rawValue: tNew,
            ]
        )
        let glanceAllNewer = CompanionGlance(snapshot: snapAllNewer, showTitles: true)
        #expect(glanceAllNewer.runningCount == 0)
        #expect(glanceAllNewer.running.isEmpty)

        // Conversely, when Running page is fresher than All, Running page wins.
        let snapRunningNewer = CompanionSnapshot(
            machineId: "mac-a",
            deviceId: "dev-1",
            savedAt: tNew.addingTimeInterval(100),
            workspaceLabel: "Studio",
            needsCount: 0,
            inbox: [
                WorkView.running.rawValue: InboxPage(rows: [runningRow], otherNeeds: [], next: nil),
                WorkView.all.rawValue: InboxPage(rows: [doneRow], otherNeeds: [], next: nil),
            ],
            inboxSavedAt: [
                WorkView.running.rawValue: tNew.addingTimeInterval(100),
                WorkView.all.rawValue: tNew,
            ]
        )
        let glanceRunningNewer = CompanionGlance(snapshot: snapRunningNewer, showTitles: true)
        #expect(glanceRunningNewer.runningCount == 1)
        #expect(glanceRunningNewer.running.first?.taskId == "t-run")
    }

    @Test("DirectListBox isolates live direct-chat activity ticks to that single item box without invalidating list layout")
    @MainActor
    func directListBoxIsolatesPerItemUpdates() {
        let box = DirectListBox()
        let live1 = DirectChatSummary(
            id: "d-live", agent: "Claude", title: "Live thread", project: "toolroll",
            changed: 1, readOnly: false, live: ThreadLive(state: "running", activity: "Pass 1")
        )
        let settled = DirectChatSummary(
            id: "d-done", agent: "Codex", title: "Done thread", project: "toolroll",
            changed: 0, readOnly: false, live: ThreadLive(state: "completed", activity: "Done")
        )
        _ = box.apply([live1, settled])
        let liveItem = box.itemBox("d-live")
        let settledItem = box.itemBox("d-done")

        // Activity-only change on running direct chat must NOT invalidate layoutList or sibling item.
        let live2 = DirectChatSummary(
            id: "d-live", agent: "Claude", title: "Live thread", project: "toolroll",
            changed: 2, readOnly: false, live: ThreadLive(state: "running", activity: "Pass 2")
        )
        #expect(!triggersObservation({ box.layoutList }) {
            _ = box.apply([live2, settled])
        })
        let live3 = DirectChatSummary(
            id: "d-live", agent: "Claude", title: "Live thread", project: "toolroll",
            changed: 3, readOnly: false, live: ThreadLive(state: "running", activity: "Pass 3")
        )
        #expect(triggersObservation({ liveItem.summary }) {
            _ = box.apply([live3, settled])
        })
        #expect(liveItem.summary?.live?.activity == "Pass 3")
        #expect(!triggersObservation({ settledItem.summary }) {
            let live4 = DirectChatSummary(
                id: "d-live", agent: "Claude", title: "Live thread", project: "toolroll",
                changed: 4, readOnly: false, live: ThreadLive(state: "running", activity: "Pass 4")
            )
            _ = box.apply([live4, settled])
        })

        // Status transition to asking or removal DOES invalidate layoutList immediately.
        let liveAsking = DirectChatSummary(
            id: "d-live", agent: "Claude", title: "Live thread", project: "toolroll",
            changed: 4, readOnly: false, live: ThreadLive(state: "asking", activity: "Need answer")
        )
        #expect(triggersObservation({ box.layoutList }) {
            _ = box.apply([liveAsking, settled])
        })
        #expect(triggersObservation({ box.layoutList }) {
            _ = box.apply([liveAsking])
        })
        #expect(settledItem.summary == nil)
        #expect(box.itemBox(settled.id) !== settledItem)

        box.reset()
        #expect(box.layoutList == nil)
        #expect(liveItem.summary == nil)
    }

    @Test("Scroll bench metrics attribute stalls with timestamps and spans, and task detail fixture has full scrollable content")
    func scrollBenchMetricsAttributionAndTaskContent() throws {
        #if DEBUG
        let metrics = DebugScrollBenchMetrics.shared
        metrics.beginScreen("for_you", startUptime: 100.0)
        DebugScrollBenchMetrics.mark("scroll_phase:idle")
        DebugScrollBenchMetrics.withSpan("scroll_gate.release", detail: "for-you") {}
        metrics.onRunLoopTurn(startUptime: 101.25, endUptime: 101.30)
        let snap = metrics.stopCollecting()
        #expect(snap.longestStallAtMs >= 1249.0 && snap.longestStallAtMs <= 1251.0)
        #expect(snap.longestStallWhat.contains("scroll_phase:idle"))
        #expect(snap.stallsOver16ms.count == 1)
        #expect(snap.topSpans.contains { $0.name == "scroll_gate.release" })

        let json = metrics.formatJSONLine(
            screen: snap.screen,
            durationSeconds: 5.0,
            events: snap.events,
            reads: snap.reads,
            redraws: snap.redraws,
            mainBusyMsPerS: 12.0,
            longestStallMs: 50.0,
            longestStallAtMs: snap.longestStallAtMs,
            longestStallWhat: snap.longestStallWhat,
            stallsOver16ms: snap.stallsOver16ms,
            topSpans: snap.topSpans,
            maxFrameMs: 16.7,
            frames: 300,
            droppedFrames: 0,
            initialOffsetY: 0,
            endOffsetY: 3200,
            scrollableRangePt: 4000,
            totalScrollPt: 4200
        )
        #expect(json.contains("\"longest_stall_at_ms\":1250"))
        #expect(json.contains("\"longest_stall_what\""))
        #expect(json.contains("\"scrollable_range_pt\":4000"))

        let steps = try DebugScrollBenchFixtures.reviewSteps()
        let diff = DebugScrollBenchFixtures.reviewDiff()
        let result = DebugScrollBenchFixtures.reviewResult()
        #expect(steps.review?.run == 38)
        #expect(diff.run == 38)
        #expect(result.run == 38)
        #expect(diff.files.count == 60)
        #expect((steps.findings?.count ?? 0) == 10)
        #endif
    }

    @Test("Revision live tiles match inbox rows by family rootId alongside exact threadRun, never another run")
    @MainActor
    func revisionTileMatchesFamilyRootAndExactRun() {
        let store = CompanionObservedStore()
        let inboxRow = Self.makeWorkRow(id: "t-root", title: "Task family", detail: "Building rev 2", threadRun: 55)
        let revTile = LiveFleetTile(runId: 55, taskId: "t-rev-2", rootId: "t-root", state: "working", now: "Running revision")
        let otherRunTile = LiveFleetTile(runId: 56, taskId: "t-rev-3", rootId: "t-root", state: "working", now: "Different run")

        _ = store.applyInbox(
            .all,
            page: InboxPage(rows: [inboxRow], otherNeeds: [], next: nil),
            updatedAt: nil,
            needsCount: 0,
            alertBadge: 0,
            updateCounts: true,
            demo: false
        )
        _ = store.applyLiveFleet([revTile, otherRunTile])

        // Exact run 55 belongs to family root t-root -> must resolve and expose live progress/controls.
        #expect(store.taskBox("t-root").liveTile?.runId == 55)
        #expect(store.taskBox("t-root").liveTile?.now == "Running revision")

        // When exact run 55 ends/disappears, must NOT fall back to different run 56 of the same family.
        _ = store.applyLiveFleet([otherRunTile])
        #expect(store.taskBox("t-root").liveTile == nil)
    }

    @Test("CompanionGlance never reports 0+ running or keeps Live Activity alive from later completed All pages")
    func glanceRunningEndsWhenNothingRunsEvenWithMoreAllPages() {
        let tOld = Date(timeIntervalSince1970: 1_800_000_100)
        let tNew = Date(timeIntervalSince1970: 1_800_000_200)
        let oldRunning = Self.makeWorkRow(id: "t-run", title: "Finished build", group: .building, rank: 1, statusToken: "running")
        let doneRow = Self.makeWorkRow(id: "t-done-1", title: "Shipped patch", group: .rest, rank: 3, statusToken: "finished")

        // All page is newer, has zero running rows, has completed rows, and has more completed pages (next != nil).
        let snap = CompanionSnapshot(
            machineId: "mac-a",
            deviceId: "dev-1",
            savedAt: tNew,
            workspaceLabel: "Studio",
            needsCount: 0,
            inbox: [
                WorkView.running.rawValue: InboxPage(rows: [oldRunning], otherNeeds: [], next: nil),
                WorkView.all.rawValue: InboxPage(rows: [doneRow], otherNeeds: [], next: "page-2-completed"),
            ],
            inboxSavedAt: [
                WorkView.running.rawValue: tOld,
                WorkView.all.rawValue: tNew,
            ]
        )
        let glance = CompanionGlance(snapshot: snap, showTitles: true)
        #expect(glance.runningCount == 0)
        #expect(!glance.runningMore)
        let activity = CompanionActivityContent(glance: glance)
        #expect(!activity.isActive)
        #expect(CompanionActivityPlan.decide(
            current: CompanionActivityContent(
                needsCount: 0, runningCount: 1, runningMore: false,
                topTaskId: "t-run", topTitle: "Finished build", topStatus: "Building",
                topNeedsYou: false, updatedAt: tOld, workspaceLabel: "Studio"
            ),
            next: activity,
            enabled: true,
            canStart: true
        ) == .end)
    }

    @Test("Skipped-records note survives draining a full 500-record window in both main and helper builders")
    @MainActor
    func skippedRecordsNoteSurvivesFullWindow() {
        var buffer = LiveWatchPendingBuffer(limit: LiveWatchFeedBuilder.defaultKeep)
        for i in 0..<700 {
            buffer.appendMain(LiveRecord(kind: .say, at: "2026-12-28T18:10:00Z", text: ["msg \(i)"]))
        }
        let drainedMain = buffer.takeMain()
        var feed = LiveWatchFeedBuilder(keep: LiveWatchFeedBuilder.defaultKeep)
        feed.append(contentsOf: drainedMain.enumerated().map { LiveWatchEntry(id: $0.offset, record: $0.element) })
        let hasSkipNote = feed.blocks.contains { block in
            if case .note(let note) = block { return note.text.contains("200") && note.text.contains("skipped") }
            return false
        }
        #expect(hasSkipNote, "Skipped-records banner must survive draining 500 retained records")
        #expect(feed.blocks.contains { if case .note(let n) = $0 { return n.text == "msg 699" }; return false })

        for i in 0..<650 {
            buffer.appendSub(LiveRecord(kind: .say, at: "2026-12-28T18:10:00Z", text: ["sub \(i)"], stream: 1))
        }
        let drainedSub = buffer.takeSub()
        var helpers = LiveWatchHelperBuilder(keep: LiveWatchFeedBuilder.defaultKeep)
        helpers.append(contentsOf: drainedSub.enumerated().map { LiveWatchEntry(id: $0.offset, record: $0.element) })
        let helperHasSkip = helpers.groups.first?.blocks.contains { block in
            if case .note(let note) = block { return note.text.contains("150") && note.text.contains("skipped") }
            return false
        } == true
        #expect(helperHasSkip, "Helper skipped-records banner must survive draining 500 retained records")

        let gate = ScrollPauseGate()
        let watch = LiveWatchStreamBuffer()
        watch.start(run: 41, gate: gate, scope: gate.scope)
        watch.replace(main: [.init(kind: .say, text: ["Starting"])], sub: [])
        let before = watch.output.offset
        gate.setScrolling(true, surface: "live")
        for i in 0..<700 {
            watch.append(.init(kind: .say, text: ["main \(i)"]), file: .main)
            watch.append(.init(kind: .say, text: ["helper \(i)"], stream: i % 2), file: .sub)
        }
        #expect(watch.feed.recordCount == 1)
        #expect(watch.helpers.recordCount == 0)
        gate.setScrolling(false, surface: "live")
        #expect(watch.feed.recordCount == 500)
        #expect(watch.feed.skippedBeforeWindow == 200)
        #expect(watch.helpers.recordCount == 500)
        #expect(watch.helpers.groups.count == 2)
        for group in watch.helpers.groups {
            #expect(group.blocks.count == 251)
            #expect(group.blocks.first?.id == "note-\(LiveWatchFeedBuilder.skippedNoteId)")
            if case .note(let note)? = group.blocks.first { #expect(note.text.contains("100")) }
        }
        let replay = String(decoding: watch.output.replay(after: before), as: UTF8.self)
        let lines = replay.components(separatedBy: "\r\n")
        #expect(lines.first?.contains("200") == true)
        #expect(Array(lines.dropFirst().dropLast()) == (200..<700).map { "main \($0)" })
        #expect(watch.output.replay(after: watch.output.offset).isEmpty)
    }

    @Test("Task-page scroll bench emits task-room events and mutates shown review task non-urgently")
    func taskPageBenchEmitsChangingTaskRoomEvents() async throws {
        #if DEBUG
        let source = DebugScrollBenchSource()
        let taskId = DebugScrollBenchFixtures.reviewTaskId
        let taskRoom = "task:\(taskId)"
        let initialSteps = try await source.taskSteps(task: taskId)

        let stream = try await source.workspaceEvents(rooms: ["workspace", "agent:\(DebugScrollBenchFixtures.runningRunId)", taskRoom])
        var sawTaskRoom = false
        var liveChanges = 0
        var seenJoinRooms: Set<String> = []
        for try await event in stream {
            if case .change(let room) = event {
                if !seenJoinRooms.contains(room) {
                    seenJoinRooms.insert(room)
                    continue
                }
                liveChanges += 1
                if room == taskRoom { sawTaskRoom = true }
                if liveChanges >= 12 { break }
            }
        }
        #expect(sawTaskRoom, "Bench workspaceEvents must emit live changes on the displayed task's room")
        let updatedSteps = try await source.taskSteps(task: taskId)
        #expect(updatedSteps != initialSteps, "Bench review task steps must change while scrolling")
        #expect(!CompanionUrgentChange.stepsRequiresImmediateApply(current: initialSteps, next: updatedSteps),
                "Cosmetic bench updates must defer while scrolling instead of triggering immediate redraws")
        #endif
    }

    @Test("ChatReadGate preserves buffered conversation as stale on transient failure and clears on refusal")
    func chatReadGatePreservesBufferedOnTransientFailureAndClearsOnRefusal() {
        var gate = ChatReadGate()
        let ticket = gate.ticket()

        // Read #1 succeeds while scrolling and is buffered awaiting scroll idle.
        let r1 = gate.beginRead(ticket: ticket)!
        let accepted1 = gate.acceptRead(r1, ticket: ticket)
        #expect(accepted1)
        #expect(gate.hasPendingBuffered)

        // Read #2 fails with a passing network error -> buffered read #1 stays queued and is marked stale.
        let r2 = gate.beginRead(ticket: ticket)!
        let transient = gate.handleFailure(r2, ticket: ticket, isRefusal: false, isUnsupported: false, hasShown: false)
        #expect(transient == .keepBufferedAndMarkStale)

        // Scrolling ends: read #1 commits and keeps stale == true because newer read #2 failed.
        let commit1 = gate.commitRead(r1, ticket: ticket)
        #expect(commit1.commit)
        #expect(commit1.markStale)

        // Later read #3 succeeds and commits cleanly -> stale clears.
        let r3 = gate.beginRead(ticket: ticket)!
        let accepted3 = gate.acceptRead(r3, ticket: ticket)
        #expect(accepted3)
        let commit3 = gate.commitRead(r3, ticket: ticket)
        #expect(commit3.commit)
        #expect(!commit3.markStale)

        // Access refusal drops buffered reads and clears immediately.
        let r4 = gate.beginRead(ticket: ticket)!
        let accepted4 = gate.acceptRead(r4, ticket: ticket)
        #expect(accepted4)
        let r5 = gate.beginRead(ticket: ticket)!
        let refusal = gate.handleFailure(r5, ticket: ticket, isRefusal: true, isUnsupported: false, hasShown: true)
        #expect(refusal == .dropAndFail)
        gate.invalidate()
        let commitAfterRefusal = gate.commitRead(r4, ticket: ticket)
        #expect(!commitAfterRefusal.commit)
    }

    @Test("Archived DirectChatItemBox hydrates lazily and updates title and read status without redrawing list layout")
    @MainActor
    func archivedDirectChatUpdatesTitleAndReadStatus() throws {
        func decodeChat(title: String, seen: Bool) throws -> ToolrollCompanionCore.DirectChatSummary {
            let json = """
            {"id":"d-arch","agent":"Claude","title":"\(title)","project":"toolroll","changed":0,"readOnly":false,"seen":\(seen),"live":{"state":"completed","activity":"Done"}}
            """
            return try JSONDecoder().decode(ToolrollCompanionCore.DirectChatSummary.self, from: Data(json.utf8))
        }
        let box = DirectListBox()
        let initial = try decodeChat(title: "Original title", seen: false)
        _ = box.apply([initial])

        // Accessing itemBox lazily after apply already reflects the latest summary.
        let itemBox = box.itemBox("d-arch")
        #expect(itemBox.summary?.title == "Original title")
        #expect(itemBox.summary?.seen == false)

        // Updating title and seen updates only this item box (archived rows observe it via LiveDirectThreadRow).
        let renamed = try decodeChat(title: "Renamed archived chat", seen: true)
        #expect(!triggersObservation({ box.layoutList }) {
            _ = box.apply([renamed])
        })
        #expect(itemBox.summary?.title == "Renamed archived chat")
        #expect(itemBox.summary?.seen == true)
    }

    @Test("LiveWatchFeedBuilder bounds both UTC-prefix and epoch minute caches across hundreds of distinct minutes")
    func liveWatchMinuteCacheStaysBounded() {
        var feed = LiveWatchFeedBuilder(keep: LiveWatchFeedBuilder.defaultKeep) { date in
            "\(Int(date.timeIntervalSince1970 / 60))"
        }
        for i in 0..<400 {
            let hour = (i / 60) % 24
            let minute = i % 60
            let day = 1 + (i / (24 * 60))
            let iso = String(format: "2026-12-%02dT%02d:%02d:05Z", day, hour, minute)
            feed.append(LiveWatchEntry(id: i, record: LiveRecord(kind: .say, at: iso, text: ["m\(i)"])))
        }
        let counts = feed.minuteCacheCounts
        #expect(counts.utc <= 256)
        #expect(counts.epoch <= 256)
        #expect(counts.utc > 0 && counts.epoch > 0)
    }
}

@Test("Idle output batches on one frame deadline and urgent records cancel it")
@MainActor
func idleRecordDelivery() async throws {
    let clock = ManualClock()
    let gate = ScrollPauseGate(scope: "studio")
    let buffer = LiveWatchStreamBuffer(sleep: { try await clock.sleep($0) })
    buffer.start(run: 1, gate: gate, scope: gate.scope)
    let line = LiveRecord(kind: .say, text: ["Reading the project"])
    for _ in 0..<100 { buffer.append(line, file: .main) }
    try await waitUntil("one timer") { clock.deadlines == [.milliseconds(40)] }
    clock.advance(by: .milliseconds(39))
    #expect(buffer.feed.recordCount == 0)
    clock.advance(by: .milliseconds(1))
    try await waitUntil("whole batch delivered") { await buffer.feed.recordCount == 100 }
    buffer.append(line, file: .main)
    buffer.append(.init(kind: .you, text: ["Which project?"]), file: .main)
    #expect(buffer.feed.recordCount == 102)
    buffer.stop()
}

@Test("Attachment and diff eviction keep active files and drop only disposable bytes")
func pinnedCacheEviction() {
    var cache = ByteBudget<String>(limit: 10)
    cache.record("draft", cost: 4)
    cache.record("recent", cost: 3)
    cache.record("old", cost: 3)
    cache.touch("recent")
    cache.record("viewing", cost: 3)
    #expect(cache.trim(pinned: ["draft", "viewing"]) == ["old"])
    #expect(cache.bytes == 10)
    #expect(cache.trim(pinned: ["draft", "viewing"], pressure: true) == ["recent"])
    #expect(cache.trim(pressure: true) == ["draft", "viewing"])
    var files = ByteBudget<Int>(limit: 10)
    files.record(1, cost: 5)
    files.record(2, cost: 4)
    files.record(2, cost: 8)
    #expect(files.trim(pinned: [2]) == [1])
    #expect(files.bytes == 8)
    files.record(3, cost: 12)
    #expect(files.trim(pinned: [3]) == [2])
    #expect(files.trim() == [3])
}

@Test("Cached task history preserves a step ending in the live tail and its row identity")
func liveHistoryLayout() {
    let items: [ConversationItem] = [
        .agent(key: "a", at: "", run: 4, text: "Reading"),
        .step(key: "first", at: "", run: 4, tool: "read", endedAt: nil, ok: nil, live: "opening"),
        .agent(key: "b", at: "", run: 4, text: "Checking"),
        .step(key: "next", at: "", run: 4, tool: "edit", endedAt: nil, ok: nil)
    ]
    let history = (0..<800).map { ConversationItem.agent(key: String($0), at: "", run: 3, text: "Checked the project.") }
    var chat = TaskChat(TaskConversation(task: "build", root: "root", items: history + items, live: .init(run: 4, cursor: "cursor")))
    let layout = TaskChatRows.Layout(chat, elsewhere: .init())
    let records: [LiveRecord] = [.init(kind: .step, stepId: "second"), .init(kind: .done, stepId: "opening"),
                                 .init(kind: .say, text: ["Ready"])]
    for record in records {
        chat.append(record)
        #expect(Array(layout.rows(tail: chat.tail)) == chat.rows())
    }
    var baseline = chat, actual = chat
    var before = 0, after = 0
    let full = ContinuousClock().measure {
        for i in 0..<100 {
            baseline.append(.init(kind: .say, text: ["Step \(i)"]))
            before += baseline.rows().count
        }
    }
    let incremental = ContinuousClock().measure {
        let cached = TaskChatRows.Layout(actual, elsewhere: .init())
        for i in 0..<100 {
            actual.append(.init(kind: .say, text: ["Step \(i)"]))
            after += cached.rows(tail: actual.tail).count
        }
    }
    #expect(before == after)
    print("Task chat 804 items, 100 updates: full \(full), cached \(incremental)")
}

@Test("Streaming Markdown reuses finished prose and fenced code, and resets on a replacement")
func streamingMarkdownBenchmark() {
    let fence = String(repeating: "`", count: 3)
    let paragraph = "Reviewed **the order** and checked the [report](https://example.com). No changes needed.\n\n"
    let sample = paragraph + fence + "swift\nlet total = 42\n\nprint(total)\n" + fence + "\n\n"
    let source = String(repeating: sample, count: 130)
    let ticks = stride(from: 0, to: source.utf8.count, by: 192).map { String(source.prefix(min($0 + 192, source.utf8.count))) }
    #expect((15000...20480).contains(source.utf8.count))
    var baseline: [ChatMarkdownCache.ParsedBlock] = []
    let full = ContinuousClock().measure {
        for tick in ticks { baseline = ChatMarkdownCache.parseBlocks(tick) }
    }
    var parser = StreamingMarkdown()
    var result: [ChatMarkdownCache.ParsedBlock] = []
    let incremental = ContinuousClock().measure {
        for tick in ticks { result = parser.render(tick) }
        result = ChatMarkdownCache.parseBlocks(source)
    }
    print("Markdown \(source.utf8.count) bytes, \(ticks.count) ticks: full \(full), incremental plus settle \(incremental)")
    #expect(baseline == result)
    #expect(parser.render(source) == baseline)
    #expect(parser.render("Changed **reply**") == ChatMarkdownCache.parseBlocks("Changed **reply**"))
    #expect(parser.render("Changed **reply**\n\n" + fence + "swift\nlet name = \"👋\"").count == 2)
}

@Test("Streaming direct previews remain non-authoritative and never retain a superseded disk tail")
func directPreviewBenchmark() throws {
    var fence = CompanionSessionFence()
    fence.enter("studio")
    let ticket = try #require(fence.ticket())
    var coordinator = DirectChatAccessCoordinator()
    let read = coordinator.beginThreadRead()
    let summary = DirectChatSummary(id: "thread", agent: "Lead", title: "Updates", project: "Work", changed: 0, readOnly: false)
    let history = (0..<29).map { DirectTurn(id: $0, prompt: "Check the order", reply: "The order is ready for review.") }
    let ticks = (1...20).map { index in
        DirectSnapshot(chat: summary, version: String(index), running: true, stopping: false, earlier: false,
                       turns: history + [DirectTurn(id: 29, prompt: "Check again", reply: "Update \(index)")])
    }
    let now = Date(timeIntervalSince1970: 0)
    var saved = CompanionThreadSnapshot(machineId: "studio", deviceId: "phone")
    var memory = DirectSnapshotMemoryCache()
    let full = ContinuousClock().measure {
        for tick in ticks {
            memory.store(tick, at: now)
            saved.updateDirectTail(from: tick, at: now)
        }
    }
    var persisted: CompanionThreadSnapshot? = saved
    let optimized = ContinuousClock().measure {
        for tick in ticks {
            coordinator.recordSnapshot(tick, readTicket: read, pairingTicket: ticket, fence: fence, at: now, persisted: &persisted)
        }
    }
    let preview = try #require(coordinator.cachedSnapshot(for: summary.id, persisted: persisted)?.snapshot)
    #expect(!preview.running && preview.version.isEmpty)
    #expect(preview.turns.last?.reply == memory.peek(for: summary.id)?.snapshot.turns.last?.reply)
    #expect(persisted?.directTails.isEmpty == true)
    print("Direct chat 30 turns, 20 updates: sanitize all \(full), memory preview \(optimized)")
}
