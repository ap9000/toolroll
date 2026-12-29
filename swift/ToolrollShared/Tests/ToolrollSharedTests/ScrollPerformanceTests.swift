import XCTest
@testable import ToolrollShared

/// Deterministic manual sleep controller so coalescing tests never use wall-clock sleeps.
@MainActor
private final class ManualClock {
    private var waiters: [CheckedContinuation<Void, Error>] = []
    private var onWaiter: CheckedContinuation<Void, Never>?

    func sleep(_ duration: Duration) async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    cont.resume(throwing: CancellationError())
                } else {
                    waiters.append(cont)
                    if let ready = onWaiter {
                        onWaiter = nil
                        ready.resume()
                    }
                }
            }
        } onCancel: {
            Task { @MainActor in
                self.cancelAll()
            }
        }
    }

    var waitingCount: Int { waiters.count }

    func waitUntilWaiting() async {
        if !waiters.isEmpty { return }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if !waiters.isEmpty {
                cont.resume()
            } else {
                onWaiter = cont
            }
        }
    }

    func fireNext() {
        guard !waiters.isEmpty else { return }
        let next = waiters.removeFirst()
        next.resume()
    }

    func cancelAll() {
        let pending = waiters
        waiters.removeAll()
        for cont in pending {
            cont.resume(throwing: CancellationError())
        }
    }
}

@MainActor
final class ScrollPerformanceTests: XCTestCase {

    // MARK: - ScrollPauseGate

    func testScrollPauseGateHoldsCoalescesAndReleasesInOrder() {
        let gate = ScrollPauseGate(scope: "mac-a")
        var applied: [String] = []

        // Idle updates apply immediately.
        gate.applyOrDefer(key: "inbox:all") { applied.append("idle") }
        XCTAssertEqual(applied, ["idle"])
        XCTAssertEqual(gate.pendingCount, 0)

        // While scrolling, updates are held and coalesced by key.
        gate.setScrolling(true, surface: "for-you")
        XCTAssertTrue(gate.isScrolling)

        gate.applyOrDefer(key: "inbox:all") { applied.append("inbox-1") }
        gate.applyOrDefer(key: "fleet") { applied.append("fleet-1") }
        gate.applyOrDefer(key: "inbox:all") { applied.append("inbox-2") }
        XCTAssertEqual(applied, ["idle"], "No deferred update may run while scrolling")
        XCTAssertEqual(gate.pendingCount, 2)

        // Ending scroll flushes the latest closure per key in update order.
        gate.setScrolling(false, surface: "for-you")
        XCTAssertFalse(gate.isScrolling)
        XCTAssertEqual(applied, ["idle", "fleet-1", "inbox-2"])
        XCTAssertEqual(gate.pendingCount, 0)
    }

    func testScrollPauseGateDropsDeferredUpdatesOnScopeSwitchMidHold() {
        let gate = ScrollPauseGate(scope: "mac-a|proj-1")
        var applied: [String] = []

        gate.setScrolling(true, surface: "for-you")
        gate.applyOrDefer(key: "inbox:all", scope: "mac-a|proj-1") { applied.append("old-mac") }
        XCTAssertEqual(gate.pendingCount, 1)

        // Mac / account / project switch mid-scroll drops old deferred state immediately.
        gate.reset(scope: "mac-b|all", clearSurfaces: true)
        XCTAssertFalse(gate.isScrolling)
        XCTAssertEqual(gate.pendingCount, 0)
        XCTAssertEqual(applied, [])

        // Stale updates tagged with the previous scope are silently dropped even when idle.
        gate.applyOrDefer(key: "inbox:all", scope: "mac-a|proj-1") { applied.append("late-old-mac") }
        XCTAssertEqual(applied, [])

        // Updates for the new scope apply normally.
        gate.applyOrDefer(key: "inbox:all", scope: "mac-b|all") { applied.append("new-mac") }
        XCTAssertEqual(applied, ["new-mac"])
    }

    func testScrollPauseGateExplicitActionAppliesImmediatelyAndSupersedesDeferred() {
        let gate = ScrollPauseGate(scope: "mac-a")
        var applied: [String] = []

        gate.setScrolling(true, surface: "for-you")
        gate.applyOrDefer(key: "inbox:all") { applied.append("stale-quiet") }
        XCTAssertEqual(gate.pendingCount, 1)

        gate.applyImmediately(clearingKey: "inbox:all") { applied.append("explicit-action") }
        XCTAssertEqual(applied, ["explicit-action"])
        XCTAssertEqual(gate.pendingCount, 0)

        gate.setScrolling(false, surface: "for-you")
        XCTAssertEqual(applied, ["explicit-action"])
    }

    func testOnlyMovementRenewsTheScrollHold() throws {
        var time = ContinuousClock.now
        var alarm: (ContinuousClock.Instant, ScrollPauseGate.Wake)?
        let gate = ScrollPauseGate(now: { time }) { alarm = ($0, $1) }
        var changes: [Bool] = []
        var applied: [Int] = []
        gate.addListener { changes.append($0) }
        gate.setScrolling(true, surface: "old-task")
        gate.applyOrDefer(key: "fleet") { applied.append(1) }
        let first = try XCTUnwrap(alarm)
        XCTAssertLessThanOrEqual(time.duration(to: first.0), .milliseconds(500))
        time = first.0 - .milliseconds(10)
        gate.setScrolling(true, surface: "new-task")
        time = first.0
        first.1()
        XCTAssertTrue(gate.isScrolling)
        XCTAssertTrue(applied.isEmpty)
        let last = try XCTUnwrap(alarm)
        time = last.0
        gate.applyOrDefer(key: "fleet") { applied.append(2) }
        last.1()
        XCTAssertFalse(gate.isScrolling)
        XCTAssertEqual(applied, [2])
        XCTAssertEqual(changes, [true, false])
    }

    func testScrollPauseGateTracksMultipleSurfacesIndependently() {
        let gate = ScrollPauseGate(scope: "mac-a")
        var flushed = false

        gate.setScrolling(true, surface: "for-you")
        gate.setScrolling(true, surface: "shelf")
        gate.applyOrDefer(key: "fleet") { flushed = true }

        gate.setScrolling(false, surface: "for-you")
        XCTAssertTrue(gate.isScrolling)
        XCTAssertFalse(flushed)

        gate.setScrolling(false, surface: "shelf")
        XCTAssertFalse(gate.isScrolling)
        XCTAssertTrue(flushed)
    }

    func testFailedReadNeverRetiresAnotherReadsAnswer() {
        let gate = ScrollPauseGate(scope: "mac-a")
        var applied: [String] = []
        gate.applyFailure(key: "steps:t-1", version: 2) { applied.append("read-2 failed") }
        gate.applyImmediately(clearingKey: "steps:t-1", version: 1) { applied.append("read-1") }
        gate.applyImmediately(clearingKey: "steps:t-1", version: 4) { applied.append("read-4") }
        gate.applyFailure(key: "steps:t-1", version: 3) { applied.append("read-3 failed") }
        XCTAssertEqual(applied, ["read-2 failed", "read-1", "read-4"])
    }

    func testScrollPauseGateRejectsOlderOutOfOrderReadsWhileScrollingAndIdle() {
        let gate = ScrollPauseGate(scope: "mac-a")
        var applied: [String] = []

        // While scrolling, newer read #2 arrives first, then slower older read #1 finishes.
        gate.setScrolling(true, surface: "for-you")
        gate.applyOrDefer(key: "inbox:all", version: 2) { applied.append("read-2") }
        gate.applyOrDefer(key: "inbox:all", version: 1) { applied.append("read-1-deferred") }
        gate.applyImmediately(clearingKey: "inbox:all", version: 1) { applied.append("read-1-urgent") }
        XCTAssertEqual(applied, [], "Older read must not clear or overwrite newer buffered read")
        XCTAssertEqual(gate.pendingCount, 1)

        // Ending scroll lands only read #2.
        gate.setScrolling(false, surface: "for-you")
        XCTAssertEqual(applied, ["read-2"])

        // When idle, older read #1 or #2 arriving after #4 is still dropped.
        gate.applyOrDefer(key: "inbox:all", version: 4) { applied.append("read-4") }
        gate.applyOrDefer(key: "inbox:all", version: 3) { applied.append("read-3-deferred") }
        gate.applyImmediately(clearingKey: "inbox:all", version: 3) { applied.append("read-3-urgent") }
        XCTAssertEqual(applied, ["read-2", "read-4"])
    }

    func testScrollPauseGateReleaseAllSurfacesFlushesHeldUpdatesAndUnpausesCoalescer() async {
        let clock = ManualClock()
        var applied: [String] = []
        var flushes: [Set<String>] = []
        var flushSignal: CheckedContinuation<Void, Never>?

        let gate = ScrollPauseGate(scope: "mac-a")
        let coalescer = LiveRefreshCoalescer<String>(
            window: .milliseconds(220),
            sleep: { duration in try await clock.sleep(duration) },
            onFlush: { batch in
                flushes.append(batch)
                flushSignal?.resume()
                flushSignal = nil
            }
        )
        gate.addListener { scrolling in coalescer.setPaused(scrolling) }

        // Scroll view starts scrolling and then unmounts / backgrounds without firing setScrolling(false).
        gate.setScrolling(true, surface: "for-you")
        gate.applyOrDefer(key: "inbox:all", version: 1) { applied.append("buffered-inbox") }
        coalescer.receive("work")
        XCTAssertTrue(gate.isScrolling)
        XCTAssertEqual(applied, [])
        XCTAssertEqual(flushes, [])

        // Tab switch, reconnect, or foreground return clears stuck surfaces and flushes everything immediately.
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            flushSignal = cont
            gate.releaseAllSurfacesAndFlush()
        }

        XCTAssertFalse(gate.isScrolling)
        XCTAssertEqual(gate.pendingCount, 0)
        XCTAssertEqual(applied, ["buffered-inbox"])
        XCTAssertEqual(flushes, [["work"]])
    }

    // MARK: - LiveRefreshCoalescer

    func testCoalescerMergesBurstIntoSingleFlush() async {
        let clock = ManualClock()
        var flushes: [Set<String>] = []
        var flushSignal: CheckedContinuation<Void, Never>?

        let coalescer = LiveRefreshCoalescer<String>(
            window: .milliseconds(220),
            sleep: { duration in try await clock.sleep(duration) },
            onFlush: { batch in
                flushes.append(batch)
                flushSignal?.resume()
                flushSignal = nil
            }
        )

        // Burst of 10 events across overlapping targets schedules only one timer window.
        for i in 0..<10 {
            coalescer.receive("work")
            coalescer.receive("run:41")
            if i == 5 { coalescer.receive("threads") }
        }
        await clock.waitUntilWaiting()
        XCTAssertEqual(clock.waitingCount, 1)
        XCTAssertEqual(flushes.count, 0)

        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            flushSignal = cont
            clock.fireNext()
        }

        XCTAssertEqual(flushes.count, 1)
        XCTAssertEqual(flushes[0], ["work", "run:41", "threads"])
    }

    func testCoalescerPausesDuringScrollAndFlushesImmediatelyOnIdle() async {
        let clock = ManualClock()
        var flushes: [Set<String>] = []
        var flushSignal: CheckedContinuation<Void, Never>?

        let gate = ScrollPauseGate(scope: "mac-a")
        let coalescer = LiveRefreshCoalescer<String>(
            window: .milliseconds(220),
            sleep: { duration in try await clock.sleep(duration) },
            onFlush: { batch in
                flushes.append(batch)
                flushSignal?.resume()
                flushSignal = nil
            }
        )
        gate.addListener { scrolling in coalescer.setPaused(scrolling) }

        gate.setScrolling(true, surface: "for-you")
        for _ in 0..<10 {
            coalescer.receive("work")
            coalescer.receive("run:41")
        }
        await Task.yield()
        XCTAssertEqual(clock.waitingCount, 0, "No refresh timer should run while scrolling")
        XCTAssertEqual(flushes.count, 0)
        XCTAssertEqual(coalescer.pendingTargets, ["work", "run:41"])

        // Returning to idle flushes immediately without waiting for another window.
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            flushSignal = cont
            gate.setScrolling(false, surface: "for-you")
        }

        XCTAssertEqual(flushes.count, 1)
        XCTAssertEqual(flushes[0], ["work", "run:41"])
    }

    func testCoalescerScopeResetMidHoldDropsAllQueuedTargets() async {
        let clock = ManualClock()
        var flushes: [Set<String>] = []

        let gate = ScrollPauseGate(scope: "mac-a")
        let coalescer = LiveRefreshCoalescer<String>(
            window: .milliseconds(220),
            sleep: { duration in try await clock.sleep(duration) },
            onFlush: { batch in flushes.append(batch) }
        )
        gate.addListener { scrolling in coalescer.setPaused(scrolling) }

        gate.setScrolling(true, surface: "for-you")
        coalescer.receive("work")
        coalescer.receive("run:41")

        // Scope switch drops pending targets before unpausing scroll gate.
        coalescer.reset()
        gate.reset(scope: "mac-b", clearSurfaces: true)
        await Task.yield()

        XCTAssertTrue(coalescer.pendingTargets.isEmpty)
        XCTAssertTrue(flushes.isEmpty)
    }

    func testCoalescerRunsSingleTrailingPassWhenEventsArriveMidFlush() async {
        let clock = ManualClock()
        var flushes: [Set<String>] = []
        var firstEntered: CheckedContinuation<Void, Never>?
        var releaseFirst: CheckedContinuation<Void, Never>?
        var secondDone: CheckedContinuation<Void, Never>?

        let coalescer = LiveRefreshCoalescer<String>(
            window: .milliseconds(220),
            sleep: { duration in try await clock.sleep(duration) },
            onFlush: { batch in
                flushes.append(batch)
                if flushes.count == 1 {
                    firstEntered?.resume()
                    firstEntered = nil
                    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                        releaseFirst = cont
                    }
                } else {
                    secondDone?.resume()
                    secondDone = nil
                }
            }
        )

        coalescer.receive("work")
        await clock.waitUntilWaiting()
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            firstEntered = cont
            clock.fireNext()
        }
        XCTAssertEqual(flushes, [["work"]])

        // Multiple events arriving during in-flight flush coalesce into a single trailing pass.
        coalescer.receive("run:41")
        coalescer.receive("run:41")
        coalescer.receive("threads")

        releaseFirst?.resume()
        releaseFirst = nil
        await clock.waitUntilWaiting()
        XCTAssertEqual(clock.waitingCount, 1)

        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            secondDone = cont
            clock.fireNext()
        }
        XCTAssertEqual(flushes, [["work"], ["run:41", "threads"]])
    }

    // MARK: - ShelfScrollResizePolicy

    func testTaskPageOpeningAtTopNeverAutoScrollsToBottomWhenDockShrinksViewport() {
        // Frame 1: TaskDetailView opens at top (offset 0) with short loading body (180 pt < 750 pt viewport).
        let initial = ShelfScrollViewport(offsetY: 0, contentHeight: 180, viewportHeight: 750)
        // Frame 2: Result body loads (1400 pt) and bottom review dock + shelf shrink viewport to 620 pt.
        let loaded = ShelfScrollViewport(offsetY: 0, contentHeight: 1400, viewportHeight: 620)
        XCTAssertFalse(ShelfScrollResizePolicy.shouldKeepBottom(from: initial, to: loaded))

        // Even if content already overflowed at top (offset 0), shrinking the viewport keeps the top visible.
        let tallAtTop = ShelfScrollViewport(offsetY: 0, contentHeight: 1400, viewportHeight: 750)
        XCTAssertFalse(ShelfScrollResizePolicy.shouldKeepBottom(from: tallAtTop, to: loaded))

        // Short content fitting completely in viewport that becomes overflowing on shrink still stays at top.
        let shortFit = ShelfScrollViewport(offsetY: 0, contentHeight: 680, viewportHeight: 750)
        let shortOverflow = ShelfScrollViewport(offsetY: 0, contentHeight: 680, viewportHeight: 520)
        XCTAssertFalse(ShelfScrollResizePolicy.shouldKeepBottom(from: shortFit, to: shortOverflow))
    }

    func testScrolledToBottomPagePreservesBottomAnchorWhenShelfExpands() {
        // User scrolled down to the bottom of a 1400 pt page in a 750 pt viewport (offset = 650).
        let atBottom = ShelfScrollViewport(offsetY: 650, contentHeight: 1400, viewportHeight: 750)
        // Shelf expands, shrinking the viewport to 500 pt (gap below becomes 250 pt).
        let shrunk = ShelfScrollViewport(offsetY: 650, contentHeight: 1400, viewportHeight: 500)
        XCTAssertTrue(ShelfScrollResizePolicy.shouldKeepBottom(from: atBottom, to: shrunk))
        XCTAssertFalse(ShelfScrollResizePolicy.shouldKeepBottom(from: atBottom, to: shrunk, scrolling: true))

        // Mid-page scroll (not at bottom) stays anchored where the user was reading.
        let midPage = ShelfScrollViewport(offsetY: 300, contentHeight: 1400, viewportHeight: 750)
        let midShrunk = ShelfScrollViewport(offsetY: 300, contentHeight: 1400, viewportHeight: 500)
        XCTAssertFalse(ShelfScrollResizePolicy.shouldKeepBottom(from: midPage, to: midShrunk))

        // Quantization: scrolling across the middle of the page produces equal viewport snapshots.
        let midA = ShelfScrollViewport(offsetY: 220, contentHeight: 1400, viewportHeight: 750)
        let midB = ShelfScrollViewport(offsetY: 420, contentHeight: 1400, viewportHeight: 750)
        XCTAssertEqual(midA, midB)
    }

    // MARK: - RelativeTime fast UTC parser

    func testRelativeTimeFastUTCParserMatchesISO8601() {
        let iso = ISO8601DateFormatter()
        let isoFrac = ISO8601DateFormatter()
        isoFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

        let samples = [
            "1970-01-01T00:00:00Z",
            "2024-02-29T23:59:59Z",
            "2026-12-28T18:20:05Z",
            "2026-12-28T18:20:05.250Z",
            "2026-12-28T10:20:05-08:00",
        ]
        for raw in samples {
            let expected = isoFrac.date(from: raw) ?? iso.date(from: raw)
            let actual = RelativeTime.date(raw)
            XCTAssertNotNil(expected)
            XCTAssertNotNil(actual)
            if let expected, let actual {
                XCTAssertEqual(actual.timeIntervalSince1970, expected.timeIntervalSince1970, accuracy: 0.0005, "Mismatch for \(raw)")
            }
        }
        XCTAssertNil(RelativeTime.date("2026-02-31T00:00:00Z"))
        XCTAssertNil(RelativeTime.date("not-a-date"))
    }

    func testOrdinaryConnectedRefreshKeepsScrollHoldWhileRealReconnectFlushes() {
        let gate = ScrollPauseGate(scope: "mac-a")
        var flushed: [String] = []
        var pauseEvents: [Bool] = []
        gate.addListener { pauseEvents.append($0) }

        gate.setScrolling(true, surface: "for-you")
        gate.applyOrDefer(key: "inbox:all", scope: "mac-a", version: 1) { flushed.append("inbox") }
        XCTAssertTrue(gate.isScrolling)
        XCTAssertEqual(gate.pendingCount, 1)

        // Ordinary connected fetch (wasConnected == true -> isNowConnected == true) must NOT release scroll hold.
        gate.handleConnectionTransition(wasConnected: true, isNowConnected: true)
        XCTAssertTrue(gate.isScrolling)
        XCTAssertEqual(gate.pendingCount, 1)
        XCTAssertEqual(flushed, [])
        XCTAssertEqual(pauseEvents, [true])

        // Real reconnect transition (wasConnected == false -> isNowConnected == true) releases and flushes.
        gate.handleConnectionTransition(wasConnected: false, isNowConnected: true)
        XCTAssertFalse(gate.isScrolling)
        XCTAssertEqual(gate.pendingCount, 0)
        XCTAssertEqual(flushed, ["inbox"])
        XCTAssertEqual(pauseEvents, [true, false])
    }
}
