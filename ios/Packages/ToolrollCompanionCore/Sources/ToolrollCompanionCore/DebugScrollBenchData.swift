#if DEBUG
import Foundation
import os.signpost
import ToolrollShared

/// Thread-safe counters, `os_signpost` emitter, turn-level stall attribution, and JSON formatter
/// for the DEBUG-only `--scroll-bench` runner.
public final class DebugScrollBenchMetrics: @unchecked Sendable {
    public static let shared = DebugScrollBenchMetrics()

    public struct StallRecord: Sendable {
        public let atMs: Double
        public let ms: Double
        public let what: [String]
    }

    public struct SpanStat: Sendable {
        public let name: String
        public let count: Int
        public let totalMs: Double
        public let maxMs: Double
    }

    public struct Snapshot: Sendable {
        public let screen: String
        public let events: Int
        public let reads: [String: Int]
        public let redraws: [String: Int]
        public let longestStallAtMs: Double
        public let longestStallWhat: [String]
        public let stallsOver16ms: [StallRecord]
        public let topSpans: [SpanStat]
    }

    private let signpostLog = OSLog(subsystem: "dev.toolroll.companion", category: "ScrollBench")
    private let lock = NSLock()
    private var active = false
    private var screenName = ""
    private var screenStartTime: Double = 0
    private var redraws: [String: Int] = [:]
    private var reads: [String: Int] = [:]
    private var events = 0
    private var openSpans: [String] = []
    private var currentTurnWhat: [String] = []
    private var spanTotals: [String: (count: Int, totalMs: Double, maxMs: Double)] = [:]
    private var longestStallMs: Double = 0
    private var longestStallAtMs: Double = 0
    private var longestStallWhat: [String] = []
    private var stallsOver16ms: [StallRecord] = []

    private init() {}

    public static func recordRedraw(_ viewKind: String) {
        let box = shared
        box.lock.lock()
        guard box.active else {
            box.lock.unlock()
            return
        }
        box.redraws[viewKind, default: 0] += 1
        box.lock.unlock()
    }

    public static func recordRead(_ readKind: String) {
        let box = shared
        box.lock.lock()
        guard box.active else {
            box.lock.unlock()
            return
        }
        box.reads[readKind, default: 0] += 1
        if box.currentTurnWhat.count < 24 {
            box.currentTurnWhat.append("read:\(readKind)")
        }
        box.lock.unlock()
    }

    public static func recordEvent() {
        let box = shared
        box.lock.lock()
        guard box.active else {
            box.lock.unlock()
            return
        }
        box.events += 1
        box.lock.unlock()
    }

    public static func mark(_ label: String) {
        let box = shared
        box.lock.lock()
        guard box.active else {
            box.lock.unlock()
            return
        }
        if box.currentTurnWhat.count < 24 {
            box.currentTurnWhat.append(label)
        }
        box.lock.unlock()
    }

    @inline(__always)
    public static func withSpan<T>(_ name: StaticString, detail: String? = nil, _ body: () throws -> T) rethrows -> T {
        let box = shared
        let active = box.lock.withLock { box.active }
        guard active else { return try body() }
        let label = detail.map { "\(name)(\($0))" } ?? "\(name)"
        let spid = OSSignpostID(log: box.signpostLog)
        os_signpost(.begin, log: box.signpostLog, name: name, signpostID: spid)
        let t0 = ProcessInfo.processInfo.systemUptime
        box.lock.withLock {
            if box.active {
                box.openSpans.append(label)
            }
        }
        defer {
            let elapsedMs = max(0, (ProcessInfo.processInfo.systemUptime - t0) * 1000.0)
            os_signpost(.end, log: box.signpostLog, name: name, signpostID: spid)
            box.lock.withLock {
                if let idx = box.openSpans.lastIndex(of: label) {
                    box.openSpans.remove(at: idx)
                }
                guard box.active else { return }
                let key = "\(name)"
                var stat = box.spanTotals[key] ?? (count: 0, totalMs: 0, maxMs: 0)
                stat.count += 1
                stat.totalMs += elapsedMs
                if elapsedMs > stat.maxMs { stat.maxMs = elapsedMs }
                box.spanTotals[key] = stat
                if box.currentTurnWhat.count < 24 {
                    if elapsedMs >= 0.5 {
                        box.currentTurnWhat.append(String(format: "%@:%.1fms", label, elapsedMs))
                    } else {
                        box.currentTurnWhat.append(label)
                    }
                }
            }
        }
        return try body()
    }

    public func onRunLoopTurn(startUptime: Double, endUptime: Double) {
        lock.lock()
        guard active else {
            lock.unlock()
            return
        }
        let ms = max(0, (endUptime - startUptime) * 1000.0)
        let atMs = max(0, (startUptime - screenStartTime) * 1000.0)
        var what = currentTurnWhat
        if !openSpans.isEmpty {
            what.append(contentsOf: openSpans.map { "open:\($0)" })
        }
        currentTurnWhat.removeAll(keepingCapacity: true)
        if ms > longestStallMs {
            longestStallMs = ms
            longestStallAtMs = atMs
            longestStallWhat = what.isEmpty ? ["ui_layout_or_render"] : what
        }
        if ms >= 16.0 {
            let record = StallRecord(
                atMs: atMs,
                ms: ms,
                what: what.isEmpty ? ["ui_layout_or_render"] : what
            )
            stallsOver16ms.append(record)
            if stallsOver16ms.count > 12 {
                stallsOver16ms.sort { $0.ms > $1.ms }
                stallsOver16ms.removeLast(stallsOver16ms.count - 8)
            }
        }
        lock.unlock()
    }

    public func beginScreen(_ screen: String, startUptime: Double = ProcessInfo.processInfo.systemUptime) {
        lock.withLock {
            screenName = screen
            screenStartTime = startUptime
            redraws = [:]
            reads = [:]
            events = 0
            openSpans = []
            currentTurnWhat = []
            spanTotals = [:]
            longestStallMs = 0
            longestStallAtMs = 0
            longestStallWhat = []
            stallsOver16ms = []
            active = true
        }
    }

    public func stopCollecting() -> Snapshot {
        lock.withLock {
            active = false
            let sortedStalls = stallsOver16ms.sorted { $0.ms > $1.ms }.prefix(8)
            let sortedSpans = spanTotals
                .map { SpanStat(name: $0.key, count: $0.value.count, totalMs: $0.value.totalMs, maxMs: $0.value.maxMs) }
                .sorted { $0.maxMs > $1.maxMs }
                .prefix(8)
            return Snapshot(
                screen: screenName,
                events: events,
                reads: reads,
                redraws: redraws,
                longestStallAtMs: longestStallAtMs,
                longestStallWhat: longestStallWhat,
                stallsOver16ms: Array(sortedStalls),
                topSpans: Array(sortedSpans)
            )
        }
    }

    public func formatJSONLine(
        screen: String,
        durationSeconds: Double,
        events: Int,
        reads: [String: Int],
        redraws: [String: Int],
        mainBusyMsPerS: Double,
        longestStallMs: Double,
        longestStallAtMs: Double = 0,
        longestStallWhat: [String] = [],
        stallsOver16ms: [StallRecord] = [],
        topSpans: [SpanStat] = [],
        maxFrameMs: Double,
        frames: Int,
        droppedFrames: Int,
        initialOffsetY: Double,
        endOffsetY: Double,
        scrollableRangePt: Double = 0,
        totalScrollPt: Double = 0
    ) -> String {
        let stallsPayload: [[String: Any]] = stallsOver16ms.map { item in
            [
                "at_ms": (item.atMs * 10).rounded() / 10,
                "ms": (item.ms * 10).rounded() / 10,
                "what": item.what,
            ]
        }
        let spansPayload: [[String: Any]] = topSpans.map { stat in
            [
                "name": stat.name,
                "count": stat.count,
                "total_ms": (stat.totalMs * 10).rounded() / 10,
                "max_ms": (stat.maxMs * 10).rounded() / 10,
            ]
        }
        let payload: [String: Any] = [
            "screen": screen,
            "duration_s": (durationSeconds * 100).rounded() / 100,
            "events": events,
            "reads": reads.values.reduce(0, +),
            "reads_by_kind": reads,
            "redraws": redraws,
            "redraws_total": redraws.values.reduce(0, +),
            "main_busy_ms_per_s": (mainBusyMsPerS * 100).rounded() / 100,
            "longest_stall_ms": (longestStallMs * 100).rounded() / 100,
            "longest_stall_at_ms": (longestStallAtMs * 10).rounded() / 10,
            "longest_stall_what": longestStallWhat,
            "stalls_over_16ms": stallsPayload,
            "top_spans": spansPayload,
            "max_frame_ms": (maxFrameMs * 100).rounded() / 100,
            "frames": frames,
            "dropped_frames": droppedFrames,
            "initial_offset_y": (initialOffsetY * 10).rounded() / 10,
            "end_offset_y": (endOffsetY * 10).rounded() / 10,
            "scrollable_range_pt": (scrollableRangePt * 10).rounded() / 10,
            "total_scroll_pt": (totalScrollPt * 10).rounded() / 10,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
              let json = String(data: data, encoding: .utf8)
        else {
            return "{\"screen\":\"\(screen)\",\"error\":\"encode_failed\"}"
        }
        return json
    }
}

/// Deterministic large fixtures for `--scroll-bench`:
/// 60 For you rows (1 running build, 44 needs-you, 15 queued), 300 settled rows, 30 direct threads,
/// a 44-message Lead chat, a rich review task, and 500 main + 500 helper live output records.
public enum DebugScrollBenchFixtures {
    public static let runningTaskId = "t-bench-run"
    public static let runningRunId = 9001
    public static let runningTitle = "Stream live build output without stalling scroll"
    public static let reviewTaskId = "t-bench-review"
    public static let reviewTitle = "Cap message size and pace large replies"

    private static let projects = ["payments-api", "web-console", "toolroll-ios"]
    private static let staticNeedsRows: [WorkRow] = buildNeedsRows()
    private static let staticQueuedRows: [WorkRow] = buildQueuedRows()
    private static let staticSettledRows: [WorkRow] = buildSettledRows()
    private static let staticLeadMessages: [PhoneChatMessage] = buildLeadMessages()
    private static let staticDirectThreads: [DirectChatSummary] = buildStaticDirectThreads()
    private static let staticReviewDiff: ResultDiff = buildReviewDiff()
    private static let staticReviewSteps: StepCards? = try? buildReviewSteps()
    private static let staticInitialMainRecords: [LiveRecord] = buildInitialMainRecords()
    private static let staticInitialSubRecords: [LiveRecord] = buildInitialSubRecords()

    private static func buildNeedsRows() -> [WorkRow] {
        var rows: [WorkRow] = []
        rows.reserveCapacity(44)
        let review = WorkRow(
            seen: false,
            id: reviewTaskId,
            title: reviewTitle,
            href: "/t/\(reviewTaskId)",
            project: "payments-api",
            age: "6m",
            status: WorkStatus(label: "Ready to check", tone: .attention, token: "ready"),
            word: WorkWord(word: "Ready to check", tone: .needs),
            ask: "Review result",
            chip: "Review",
            group: .review,
            rank: 0,
            check: nil,
            detail: "Rate limits now apply per account instead of per address",
            need: NeedRow(
                id: "need-\(reviewTaskId)",
                title: reviewTitle,
                href: "/t/\(reviewTaskId)",
                project: "payments-api",
                age: "6m",
                at: "2026-12-28T18:00:00Z",
                state: .needs,
                ask: .review,
                group: .review,
                reason: "Checks passed on 18 files",
                line: "Checks passed — ready to accept or send back"
            )
        )
        rows.append(review)

        for i in 1...43 {
            let id = String(format: "t-bench-need-%02d", i)
            let project = projects[i % projects.count]
            let isPlan = i % 2 == 0
            let title = isPlan
                ? "Plan #\(i): Tighten retry budget and request timeouts in \(project)"
                : "Review #\(i): Validate scroll performance and memory bounds in \(project)"
            let group: WorkRowGroup = isPlan ? .decide : .review
            let age = "\(10 + i)m"
            let row = WorkRow(
                seen: i > 12,
                id: id,
                title: title,
                href: "/t/\(id)",
                project: project,
                age: age,
                status: WorkStatus(label: isPlan ? "Plan waiting" : "Ready to check", tone: .attention, token: isPlan ? "plan" : "ready"),
                word: WorkWord(word: isPlan ? "Plan waiting" : "Ready to check", tone: .needs),
                ask: isPlan ? "Approve plan" : "Review result",
                chip: isPlan ? "Plan" : "Review",
                group: group,
                rank: 0,
                detail: isPlan ? "3 files in scope · up to $2.50" : "42 tests passed · +140 -38",
                need: NeedRow(
                    id: "need-\(id)",
                    title: title,
                    href: "/t/\(id)",
                    project: project,
                    age: age,
                    at: String(format: "2026-12-28T17:%02d:00Z", max(0, 59 - i)),
                    state: .needs,
                    ask: isPlan ? .approve : .review,
                    group: isPlan ? .decide : .review,
                    reason: isPlan ? "Plan ready for approval" : "Result ready for review",
                    line: isPlan ? "Touches \(project) transport and tests" : "All checks passed"
                )
            )
            rows.append(row)
        }
        return rows
    }

    private static func buildQueuedRows() -> [WorkRow] {
        (1...15).map { (i: Int) in
            let id = String(format: "t-bench-queued-%02d", i)
            let project = projects[i % projects.count]
            return WorkRow(
                seen: true,
                id: id,
                title: "Queued #\(i): Audit error recovery paths in \(project)",
                href: "/t/\(id)",
                project: project,
                age: "\(i + 1)h",
                status: WorkStatus(label: "Queued", tone: .muted, token: "queued"),
                word: WorkWord(word: "Queued", tone: .none),
                chip: "Queued",
                group: .rest,
                rank: 2,
                detail: "Waiting for builder slot"
            )
        }
    }

    private static func buildSettledRows() -> [WorkRow] {
        (1...300).map { (i: Int) in
            let id = String(format: "t-bench-done-%03d", i)
            let project = projects[i % projects.count]
            return WorkRow(
                seen: true,
                id: id,
                title: "Settled #\(i): Ship verified patch for \(project) module \(i % 19 + 1)",
                href: "/t/\(id)",
                project: project,
                age: "\(1 + i / 24)d",
                status: WorkStatus(label: "Finished", tone: .done, token: "finished"),
                word: WorkWord(word: "Finished", tone: .done),
                group: .rest,
                rank: 3,
                check: nil,
                landed: "main",
                detail: "Merged cleanly"
            )
        }
    }

    public static func runningRow(tick: Int) -> WorkRow {
        var row = WorkRow(
            seen: false,
            id: runningTaskId,
            title: runningTitle,
            href: "/t/\(runningTaskId)",
            project: "toolroll-ios",
            age: "2m",
            status: WorkStatus(label: "Building", tone: .live, token: "running"),
            word: WorkWord(word: "Building", tone: .live),
            chip: "Building",
            group: .building,
            rank: 1,
            detail: "Running step \(tick + 1): swift test --filter ScrollPerformance"
        )
        row.threadAgent = "claude"
        row.threadRun = runningRunId
        return row
    }

    public static func workRows(view: WorkView, tick: Int) -> WorkRows {
        let running = runningRow(tick: tick)
        let rows: [WorkRow]
        switch view {
        case .all:
            rows = staticNeedsRows + [running] + staticQueuedRows + staticSettledRows
        case .needsYou:
            rows = staticNeedsRows
        case .running:
            rows = [running]
        case .queued:
            rows = staticQueuedRows
        case .completed:
            rows = staticSettledRows
        case .archived:
            rows = []
        }
        return WorkRows(
            alertBadge: 13,
            version: 1,
            project: nil,
            projectName: "All projects",
            needsCount: staticNeedsRows.count,
            groups: nil,
            rows: rows,
            needs: [],
            next: nil,
            room: "workspace"
        )
    }

    public static func fleet(tick: Int) -> LiveFleetResponse {
        let tile = LiveFleetTile(
            runId: runningRunId,
            taskId: runningTaskId,
            title: runningTitle,
            project: "toolroll-ios",
            role: "builder",
            provider: "claude",
            model: "Claude Opus 5.5",
            seen: false,
            rootId: runningTaskId,
            activeStepAt: "2026-12-28T18:20:00Z",
            state: "working",
            now: "Checking frame timings pass #\(tick + 1) on For you list",
            subagentCount: 4,
            changedFiles: 4 + (tick % 3),
            insertions: 180 + tick,
            deletions: 42,
            startedAt: "2026-12-28T18:18:00Z",
            stepStates: ["done", "done", "working", "pending"],
            signalAt: "2026-12-28T18:20:00Z",
            activity: "Running verification step #\(tick + 1)",
            local: true
        )
        return LiveFleetResponse(version: 1, tiles: [tile])
    }

    private static func buildStaticDirectThreads() -> [DirectChatSummary] {
        (1...29).map { i in
            let project = projects[i % projects.count]
            return DirectChatSummary(
                id: String(format: "bench-direct-%02d", i),
                agent: i % 2 == 0 ? "Claude" : "Codex",
                title: "Investigate frame pacing case #\(i) in \(project)",
                project: project,
                changed: i % 4,
                readOnly: false,
                live: ThreadLive(
                    state: "completed",
                    activity: "Checked \(i + 2) files and summarized findings",
                    startedAt: "2026-12-28T17:00:00Z",
                    signalAt: "2026-12-28T17:05:00Z"
                )
            )
        }
    }

    public static func directThreads(tick: Int) -> [DirectChatSummary] {
        let liveThread = DirectChatSummary(
            id: "bench-direct-live",
            agent: "Claude",
            title: "Profile scroll coalescing under 10/s live stream",
            project: "toolroll-ios",
            changed: 3,
            readOnly: false,
            live: ThreadLive(
                state: "running",
                activity: "Inspecting run loop sample #\(tick / 5 + 1)",
                startedAt: "2026-12-28T18:18:00Z",
                signalAt: "2026-12-28T18:20:00Z"
            )
        )
        return [liveThread] + staticDirectThreads
    }

    private static func buildLeadMessages() -> [PhoneChatMessage] {
        var messages: [PhoneChatMessage] = []
        messages.reserveCapacity(44)
        for pair in 0..<22 {
            let baseId = pair * 2 + 1
            let tsUser = String(format: "2026-12-28T17:%02d:10Z", min(59, pair * 2))
            let tsLead = String(format: "2026-12-28T17:%02d:45Z", min(59, pair * 2 + 1))
            messages.append(
                PhoneChatMessage(
                    id: baseId,
                    role: .operatorRole,
                    text: "Check batch #\(pair + 1): how are scrolling latency, live event coalescing, and task cache invalidation behaving across the workspace?",
                    createdAt: tsUser,
                    delivery: ChatDelivery(state: .answered)
                )
            )

            let cards: [PhoneChatCard]
            if pair == 18 {
                cards = [
                    PhoneChatCard(
                        id: 901,
                        kind: "control",
                        label: runningTitle,
                        state: "pending",
                        task: runningTaskId,
                        taskHeadline: "Building"
                    ),
                    PhoneChatCard(
                        id: 902,
                        kind: "control",
                        label: reviewTitle,
                        state: "pending",
                        task: reviewTaskId,
                        taskHeadline: "Needs you"
                    ),
                ]
            } else if pair == 21 {
                cards = [
                    PhoneChatCard(
                        id: 903,
                        kind: "task_action",
                        label: "Stop task",
                        state: "pending",
                        lines: [runningTitle, "Stops when the agent confirms. Work stays saved."],
                        task: runningTaskId,
                        canConfirm: true,
                        actionLabel: "Stop task"
                    ),
                ]
            } else {
                cards = []
            }

            let work = ChatWork(
                ms: 4_800 + Double(pair * 350),
                parts: [
                    .say(id: "bench-s-\(pair)", text: "Checked recent builds and live updates for batch #\(pair + 1)."),
                    .work(id: "bench-w-\(pair)", summary: "Read 3 tasks, checked live fleet", calls: [
                        LeadWorkCall(id: "bench-c-\(pair)-0", label: "Read \(runningTitle)", found: "building", state: "succeeded"),
                        LeadWorkCall(id: "bench-c-\(pair)-1", label: "Read \(reviewTitle)", found: "ready to check", state: "succeeded"),
                    ]),
                ]
            )

            let body = """
            Batch **#\(pair + 1)** summary:

            - **For you** keeps 60 active rows ahead of 300 settled rows without rewriting untouched row state.
            - **Live updates** coalesce bursts so one burst triggers at most one read per visible resource.
            - **Scroll hold** buffers incoming refreshes while a finger is moving and lands them once idle.

            ```swift
            let changed = nextValue != previousValue
            ```
            """
            messages.append(
                PhoneChatMessage(
                    id: baseId + 1,
                    role: .assistant,
                    text: body,
                    createdAt: tsLead,
                    activity: "Read 3 tasks",
                    work: work,
                    cards: cards
                )
            )
        }
        return messages
    }

    public static func leadChat() -> PhoneChat {
        PhoneChat(
            key: "lead",
            thread: PhoneChatThreadInfo(kind: "lead"),
            leadName: "Lead",
            canSend: true,
            busy: false,
            messages: staticLeadMessages
        )
    }

    private static func buildReviewDiff() -> ResultDiff {
        // 60 changed files + 10 findings gives TaskDetailView >4,000 pt of scrollable content so
        // the 5-second scroll bench scrolls continuously from top instead of reversing early.
        let files = (0..<60).map { i in
            let folder = ["ios/ToolrollCompanion", "ios/Packages/ToolrollCompanionCore/Sources", "swift/ToolrollShared/Sources"][i % 3]
            return ResultDiffEntry(
                file: i,
                path: "\(folder)/BenchModule\(i + 1).swift",
                additions: 24 + (i * 7) % 45,
                deletions: 8 + (i * 5) % 21,
                binary: false,
                hunks: 3
            )
        }
        return ResultDiff(
            version: 1,
            task: reviewTaskId,
            run: 38,
            totals: ResultDiffTotals(
                files: files.count,
                additions: files.reduce(0) { $0 + $1.additions },
                deletions: files.reduce(0) { $0 + $1.deletions },
                binary: 0,
                filesTruncated: false
            ),
            files: files,
            patchTruncated: false,
            source: "result",
            current: true
        )
    }

    private static func buildReviewSteps() throws -> StepCards {
        let base = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.reviewTask)
        let findings: [StepFinding] = (1...10).map { i in
            StepFinding(
                id: 900 + i,
                source: "review",
                from: "Codex",
                severity: i <= 3 ? "HIGH" : "MEDIUM",
                file: "ios/ToolrollCompanion/BenchModule\(i).swift",
                line: 40 + i * 17,
                summary: "Finding #\(i): Verify scroll-hold release ordering, per-row observation isolation, and bounded cache eviction under burst load.",
                state: i % 2 == 0 ? "accepted" : "with-person"
            )
        }
        return StepCards(
            version: base.version,
            task: StepTask(id: reviewTaskId, root: reviewTaskId, title: reviewTitle, state: base.task.state, project: base.task.project),
            chain: base.chain,
            headline: base.headline,
            liveRun: base.liveRun,
            latestRun: base.latestRun,
            familyBuilds: base.familyBuilds,
            models: base.models,
            cards: base.cards,
            review: base.review,
            shell: base.shell,
            failure: base.failure,
            waiting: base.waiting,
            held: base.held,
            retry: base.retry,
            planStopped: base.planStopped,
            plan: base.plan,
            planQueued: base.planQueued,
            approval: base.approval,
            scopeDigest: base.scopeDigest,
            agentChoices: base.agentChoices,
            pendingAgentChange: base.pendingAgentChange,
            landing: base.landing,
            check: base.check,
            runChecks: base.runChecks,
            behindMain: base.behindMain,
            findings: findings,
            stopped: base.stopped,
            movedToRoadmap: base.movedToRoadmap,
            room: "task:\(reviewTaskId)",
            passkey: base.passkey,
            finish: base.finish,
            question: base.question,
            messages: base.messages,
            steer: base.steer
        )
    }

    public static func reviewSteps(tick: Int = 0) throws -> StepCards {
        let base = try (staticReviewSteps ?? buildReviewSteps())
        guard tick > 0 else { return base }
        let baseHeadline = base.headline ?? "Ready to check"
        return StepCards(
            version: base.version,
            task: base.task,
            chain: base.chain,
            headline: "\(baseHeadline) · check #\(tick)",
            liveRun: base.liveRun,
            latestRun: base.latestRun,
            familyBuilds: base.familyBuilds,
            models: base.models,
            cards: base.cards,
            review: base.review,
            shell: base.shell,
            failure: base.failure,
            waiting: base.waiting,
            held: base.held,
            retry: base.retry,
            planStopped: base.planStopped,
            plan: base.plan,
            planQueued: base.planQueued,
            approval: base.approval,
            scopeDigest: base.scopeDigest,
            agentChoices: base.agentChoices,
            pendingAgentChange: base.pendingAgentChange,
            landing: base.landing,
            check: base.check,
            runChecks: base.runChecks,
            behindMain: base.behindMain,
            findings: base.findings,
            stopped: base.stopped,
            movedToRoadmap: base.movedToRoadmap,
            room: base.room,
            passkey: base.passkey,
            finish: base.finish,
            question: base.question,
            messages: base.messages,
            steer: base.steer
        )
    }

    public static func reviewDiff() -> ResultDiff {
        staticReviewDiff
    }

    public static func reviewResult() -> PhoneTaskResult {
        PhoneTaskResult(
            task: reviewTaskId,
            deliverable: "code",
            run: 38,
            summary: "Rate limits now apply per account instead of per address, with full regression coverage across 60 files and zero scroll-time main-thread stalls.",
            report: nil,
            handoff: TaskResultHandoff(
                conclusion: "Rate limits now apply per account instead of per address, with the old limits kept as the default, per-row observation isolation verified across For you and Threads, and streaming backpressure bounded under load.",
                changes: [
                    "Moved the limiter key from client address to authenticated account id",
                    "Added bounded reply pacing so large responses never stall main-thread rendering",
                    "Verified backwards compatibility with older Mac daemons and empty state recovery",
                    "Split observed state caches so background refreshes never redraw untouched rows",
                    "Hoisted row confirmation dialogs and alerts out of individual list rows",
                    "Isolated direct chat item updates so live activity never invalidates enclosing lists",
                ],
                verification: [
                    "swift test --package-path ios/Packages/ToolrollCompanionCore: passed",
                    "swift test --package-path swift/ToolrollShared: passed",
                    "ios/scripts/check-release-hooks.sh: passed",
                ],
                notDone: [
                    "Admin dashboard still aggregates historical per-address totals from before migration",
                ],
                risks: [
                    "Account quota reset boundaries align to UTC midnight instead of local session start",
                ]
            ),
            screenshots: []
        )
    }

    private static func buildInitialMainRecords() -> [LiveRecord] {
        // Full 500-record window so the live output benchmark immediately exercises steady-state rolling eviction.
        var out: [LiveRecord] = []
        out.reserveCapacity(500)
        out.append(LiveRecord(kind: .open, at: "2026-12-28T18:09:50Z"))
        out.append(LiveRecord(kind: .say, at: "2026-12-28T18:09:55Z", text: ["Loaded full 500-record live output window."]))
        for i in 0..<166 {
            let minute = 10 + (i / 10)
            let sec = (i * 6) % 60
            let at = String(format: "2026-12-28T18:%02d:%02dZ", minute, sec)
            let stepId = "bench-step-\(i)"
            out.append(LiveRecord(
                kind: .step,
                at: at,
                stepId: stepId,
                stepKind: "shell",
                target: "swift test --filter BenchSuite.case\(i)"
            ))
            out.append(LiveRecord(
                kind: .done,
                at: at,
                stepId: stepId,
                ok: true,
                out: [
                    "Test Case 'BenchSuite.case\(i)' started.",
                    "Measured frame budget: 4.2ms avg, 8.1ms max.",
                    "Test Case 'BenchSuite.case\(i)' passed (0.012 seconds).",
                ]
            ))
            out.append(LiveRecord(
                kind: .say,
                at: at,
                text: ["Verified invariant #\(i + 1) across cached row models and live scroll phase transitions."]
            ))
        }
        return out
    }

    private static func buildInitialSubRecords() -> [LiveRecord] {
        // Full 500-record helper window (4 streams × 125 records) to exercise full-window helper eviction too.
        var out: [LiveRecord] = []
        out.reserveCapacity(500)
        for stream in 1...4 {
            out.append(LiveRecord(
                kind: .child,
                at: "2026-12-28T18:10:00Z",
                stream: stream,
                desc: "Helper #\(stream): audit view invalidation paths"
            ))
            for step in 1...62 {
                let minute = 10 + (step / 10)
                let sec = (step * 5) % 60
                let at = String(format: "2026-12-28T18:%02d:%02dZ", minute, sec)
                let stepId = "sub-\(stream)-\(step)"
                out.append(LiveRecord(
                    kind: .step,
                    at: at,
                    stepId: stepId,
                    stepKind: "read",
                    target: "ios/ToolrollCompanion/Module\(stream)_\(step).swift",
                    stream: stream
                ))
                out.append(LiveRecord(
                    kind: .done,
                    at: at,
                    stepId: stepId,
                    ok: true,
                    out: ["Verified module \(stream)_\(step)"],
                    stream: stream
                ))
            }
        }
        return out
    }

    public static func initialLiveRecords() -> (main: [LiveRecord], sub: [LiveRecord]) {
        (staticInitialMainRecords, staticInitialSubRecords)
    }

    public static func liveRecord(seq: Int) -> TaggedLiveRecord {
        let minute = 20 + ((seq / 60) % 30)
        let sec = seq % 60
        let at = String(format: "2026-12-28T18:%02d:%02dZ", minute, sec)
        if seq % 5 == 4 {
            let stream = (seq / 5) % 4 + 1
            return TaggedLiveRecord(
                file: .sub,
                record: LiveRecord(
                    kind: .step,
                    at: at,
                    stepId: "sub-live-\(seq)",
                    stepKind: "read",
                    target: "ios/ToolrollCompanion/ScrollCheck\(seq).swift",
                    stream: stream
                )
            )
        }
        switch seq % 3 {
        case 0:
            return TaggedLiveRecord(
                file: .main,
                record: LiveRecord(
                    kind: .step,
                    at: at,
                    stepId: "live-step-\(seq / 3)",
                    stepKind: "shell",
                    target: "swift test --filter LiveBench.step\(seq / 3)"
                )
            )
        case 1:
            return TaggedLiveRecord(
                file: .main,
                record: LiveRecord(
                    kind: .done,
                    at: at,
                    stepId: "live-step-\(seq / 3)",
                    ok: true,
                    out: [
                        "Running live check #\(seq / 3)...",
                        "All assertions passed in 0.008s",
                    ]
                )
            )
        default:
            return TaggedLiveRecord(
                file: .main,
                record: LiveRecord(
                    kind: .say,
                    at: at,
                    text: ["Completed live pass #\(seq / 3) without stalling main thread."]
                )
            )
        }
    }
}

/// CompanionDataSource for `--scroll-bench`: counts every read and emits 10 live events/sec for the running build.
public final class DebugScrollBenchSource: CompanionDataSource, @unchecked Sendable {
    private let fallback = DemoCompanionSource(latency: .milliseconds(4), recordInterval: .milliseconds(100))
    private let lock = NSLock()
    private var tickCount = 0
    private var eventRateHz = 10

    public init() {}

    private var currentTick: Int {
        lock.withLock { tickCount }
    }

    @discardableResult
    private func bumpTick() -> Int {
        lock.withLock {
            tickCount += 1
            return tickCount
        }
    }

    public func workRows(view: WorkView, cursor: String?) async throws -> WorkRows {
        try await workRows(view: view, cursor: cursor, order: .newest, project: nil)
    }

    public func workRows(view: WorkView, cursor: String?, order: NeedsOrder) async throws -> WorkRows {
        try await workRows(view: view, cursor: cursor, order: order, project: nil)
    }

    public func workRows(view: WorkView, cursor: String?, order: NeedsOrder, project: String?) async throws -> WorkRows {
        DebugScrollBenchMetrics.recordRead("workRows.\(view.rawValue)")
        return DebugScrollBenchFixtures.workRows(view: view, tick: currentTick)
    }

    public func listPreferences() async throws -> ListPreferences {
        DebugScrollBenchMetrics.recordRead("listPreferences")
        return ListPreferences()
    }

    public func agentsLive() async throws -> LiveFleetResponse {
        DebugScrollBenchMetrics.recordRead("agentsLive")
        return DebugScrollBenchFixtures.fleet(tick: currentTick)
    }

    public func agentsLiveWithUsage() async throws -> LiveFleetResponse {
        DebugScrollBenchMetrics.recordRead("agentsLiveWithUsage")
        return DebugScrollBenchFixtures.fleet(tick: currentTick)
    }

    public func directList() async throws -> [DirectChatSummary] {
        DebugScrollBenchMetrics.recordRead("directList")
        return DebugScrollBenchFixtures.directThreads(tick: currentTick)
    }

    public func chatRead(thread: ChatThread) async throws -> PhoneChat {
        DebugScrollBenchMetrics.recordRead("chatRead")
        return DebugScrollBenchFixtures.leadChat()
    }

    public func watchChat(thread: ChatThread) async throws -> AsyncThrowingStream<ChatWatchRecord, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(60))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    public func taskSteps(task: String) async throws -> StepCards {
        DebugScrollBenchMetrics.recordRead("taskSteps")
        if task == DebugScrollBenchFixtures.reviewTaskId {
            return try DebugScrollBenchFixtures.reviewSteps(tick: currentTick)
        }
        return try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.runningTask)
    }

    public func taskDiff(task: String, run: Int?) async throws -> ResultDiff {
        DebugScrollBenchMetrics.recordRead("taskDiff")
        if task == DebugScrollBenchFixtures.reviewTaskId {
            return DebugScrollBenchFixtures.reviewDiff()
        }
        return try CompanionDemoFixtures.diff(task: CompanionDemoFixtures.reviewTask)
    }

    public func taskResult(task: String) async throws -> PhoneTaskResult {
        DebugScrollBenchMetrics.recordRead("taskResult")
        if task == DebugScrollBenchFixtures.reviewTaskId {
            return DebugScrollBenchFixtures.reviewResult()
        }
        return PhoneTaskResult(task: task, deliverable: "code", run: nil, summary: nil, report: nil, handoff: nil, screenshots: [])
    }

    public func taskResult(task: String, run: Int?) async throws -> TaskResultEvidence {
        DebugScrollBenchMetrics.recordRead("taskResultEvidence")
        return try CompanionDemoResult.evidence(task: CompanionDemoFixtures.reviewTask)
    }

    public func liveRunDiff(runId: Int) async throws -> LiveRunDiff {
        DebugScrollBenchMetrics.recordRead("liveRunDiff")
        let diff = DebugScrollBenchFixtures.reviewDiff()
        return LiveRunDiff(
            version: 1,
            task: DebugScrollBenchFixtures.runningTaskId,
            run: runId,
            totals: diff.totals,
            files: diff.files,
            patchTruncated: false,
            problem: nil,
            live: true
        )
    }

    public func runWindow(run: Int, cursor: String?) async throws -> LiveSessionWindow {
        try await runWindow(run: run, cursor: cursor, file: .main)
    }

    public func runWindow(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> LiveSessionWindow {
        DebugScrollBenchMetrics.recordRead("runWindow.\(file?.rawValue ?? "main")")
        let initial = DebugScrollBenchFixtures.initialLiveRecords()
        let records = file == .sub ? initial.sub : initial.main
        return LiveSessionWindow(
            session: LiveSessionRef(kind: "run", id: .run(run), task: DebugScrollBenchFixtures.runningTaskId),
            room: "agent:\(run)",
            live: true,
            file: file?.rawValue ?? "main",
            window: LiveWindow(ok: true, records: records, cursor: "bench-0")
        )
    }

    public func watchRun(run: Int, cursor: String?) async throws -> AsyncThrowingStream<LiveRecord, Error> {
        try await watchRun(run: run, cursor: cursor, file: .main)
    }

    public func watchRun(run: Int, cursor: String?, file: LiveStreamFile?) async throws -> AsyncThrowingStream<LiveRecord, Error> {
        let want: LiveStreamFile = file ?? .main
        let (stream, continuation) = AsyncThrowingStream<LiveRecord, Error>.makeStream()
        let task = Task {
            var seq = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(100))
                if Task.isCancelled { break }
                let tagged = DebugScrollBenchFixtures.liveRecord(seq: seq)
                seq += 1
                if tagged.file == want {
                    DebugScrollBenchMetrics.recordEvent()
                    continuation.yield(tagged.record)
                }
            }
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }

    public func watchRunAll(run: Int, cursor: String?, subCursor: String?) async throws -> AsyncThrowingStream<TaggedLiveRecord, Error> {
        let (stream, continuation) = AsyncThrowingStream<TaggedLiveRecord, Error>.makeStream()
        let task = Task {
            var seq = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(100))
                if Task.isCancelled { break }
                let tagged = DebugScrollBenchFixtures.liveRecord(seq: seq)
                seq += 1
                DebugScrollBenchMetrics.recordEvent()
                continuation.yield(tagged)
            }
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }

    public func workspaceEvents(rooms: [String]) async throws -> AsyncThrowingStream<LiveRoomEvent, Error> {
        let intervalMs = max(20, 1000 / eventRateHz)
        let (stream, continuation) = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
        let task = Task { [weak self] in
            // Initial join snapshot for each room (LiveEventsLoop consumes these once without refreshing).
            for room in rooms {
                continuation.yield(.change(room: room))
            }
            continuation.yield(.tick)
            let taskRoom = rooms.first { $0.hasPrefix("task:") }
            var step = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(intervalMs))
                if Task.isCancelled { break }
                _ = self?.bumpTick()
                DebugScrollBenchMetrics.recordEvent()
                let room: String
                switch step % 10 {
                case 2, 6:
                    room = taskRoom ?? "workspace"
                case 0, 4, 8:
                    room = "workspace"
                case 1, 3, 5, 7:
                    room = "agent:\(DebugScrollBenchFixtures.runningRunId)"
                default:
                    if rooms.contains("threads") {
                        room = "threads"
                    } else {
                        room = taskRoom ?? "workspace"
                    }
                }
                step += 1
                continuation.yield(.change(room: room))
            }
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }

    public func workProjects() async throws -> WorkProjects {
        DebugScrollBenchMetrics.recordRead("workProjects")
        return try await fallback.workProjects()
    }

    public func teamLeads() async throws -> TeamLeadsRead {
        DebugScrollBenchMetrics.recordRead("teamLeads")
        return try await fallback.teamLeads()
    }

    // MARK: Pass-through requirements to DemoCompanionSource

    public var supportsApprovalsUnlock: Bool { fallback.supportsApprovalsUnlock }
    public func appearance(_ value: AppearancePreference?, migrate: Bool) async throws -> AppearancePreference { try await fallback.appearance(value, migrate: migrate) }
    public func setListItem(_ item: String, state: ListState, key: String) async throws { try await fallback.setListItem(item, state: state, key: key) }
    public func fileTask(_ task: String, stamp: String, operation: TaskFiling, key: String) async throws { try await fallback.fileTask(task, stamp: stamp, operation: operation, key: key) }
    public func taskDiffFile(task: String, run: Int, file: Int) async throws -> ResultDiffFile { try await fallback.taskDiffFile(task: task, run: run, file: file) }
    public func openedThread(_ opening: String) async throws { try await fallback.openedThread(opening) }
    public func liveRunDiffFile(runId: Int, file: Int) async throws -> LiveRunDiffFile { try await fallback.liveRunDiffFile(runId: runId, file: file) }
    public func pauseTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult { try await fallback.pauseTask(request) }
    public func resumeLiveTask(_ request: TaskPauseRequest) async throws -> TaskPauseResumeResult { try await fallback.resumeLiveTask(request) }
    public func passkeyStatus() async throws -> PasskeyStatus { try await fallback.passkeyStatus() }
    public func passkeyLock() async throws -> PasskeyLockResponse { try await fallback.passkeyLock() }
    public func passkeyRegisterBegin() async throws -> PasskeyRegisterBeginResponse { try await fallback.passkeyRegisterBegin() }
    public func passkeyRegisterFinish(challenge: String, credentialId: String, clientDataJSON: String, attestationObject: String, label: String?) async throws -> PasskeyRegisterFinishResponse { try await fallback.passkeyRegisterFinish(challenge: challenge, credentialId: credentialId, clientDataJSON: clientDataJSON, attestationObject: attestationObject, label: label) }
    public func approvalChallenge(verb: PasskeyApprovalVerb, task: String, digest: String?, runId: Int?, receiptDigest: String?, note: String?, publish: Bool?, forceFresh: Bool?) async throws -> ApprovalChallengeResponse { try await fallback.approvalChallenge(verb: verb, task: task, digest: digest, runId: runId, receiptDigest: receiptDigest, note: note, publish: publish, forceFresh: forceFresh) }
    public func approveTask(task: String, digest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskApproveResponse { try await fallback.approveTask(task: task, digest: digest, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion, useFreshSession: useFreshSession) }
    public func acceptTask(task: String, runId: Int?, receiptDigest: String, note: String?, publish: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskAcceptResponse { try await fallback.acceptTask(task: task, runId: runId, receiptDigest: receiptDigest, note: note, publish: publish, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion, useFreshSession: useFreshSession) }
    public func finishChallenge(_ request: FinishRequest) async throws -> ApprovalChallengeResponse { try await fallback.finishChallenge(request) }
    public func landTask(task: String, key: String, into: String?, undo: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskLandResponse { try await fallback.landTask(task: task, key: key, into: into, undo: undo, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion) }
    public func shipTask(runId: Int, anyway: Bool, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskShipResponse { try await fallback.shipTask(runId: runId, anyway: anyway, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion) }
    public func registerPushToken(_ request: PushRegisterRequest) async throws -> PushRegisterResponse { try await fallback.registerPushToken(request) }
    public func readLink(project: String, url: String) async throws -> LinkPreview { try await fallback.readLink(project: project, url: url) }
    public func createTask(_ request: TaskCreateRequest) async throws -> TaskCreateResult { try await fallback.createTask(request) }
    public func reviseTask(_ request: TaskReviseRequest) async throws -> TaskReviseResult { try await fallback.reviseTask(request) }
    public func taskDiffFilePart(task: String, run: Int, file: Int, part: Int) async throws -> ResultDiffFilePart { try await fallback.taskDiffFilePart(task: task, run: run, file: file, part: part) }
    public func taskDiffContext(task: String, run: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext { try await fallback.taskDiffContext(task: task, run: run, file: file, from: from, count: count) }
    public func taskResultImage(task: String, run: Int, artifact: Int) async throws -> Data { try await fallback.taskResultImage(task: task, run: run, artifact: artifact) }
    public func answerDecision(_ request: DecisionAnswerRequest) async throws -> DecisionAnswerResult { try await fallback.answerDecision(request) }
    public func unholdTask(_ request: TaskUnholdRequest) async throws -> TaskUnholdResult { try await fallback.unholdTask(request) }
    public func requeueTask(_ request: TaskRequeueRequest) async throws -> TaskRequeueResult { try await fallback.requeueTask(request) }
    public func planTaskAgain(_ request: TaskPlanAgainRequest) async throws -> TaskPlanAgainResult { try await fallback.planTaskAgain(request) }
    public func steerTask(_ request: TaskSteerRequest) async throws -> TaskSteerResult { try await fallback.steerTask(request) }
    public func stopTask(_ request: TaskStopRequest) async throws -> TaskStopResult { try await fallback.stopTask(request) }
    public func replanTask(_ request: TaskReplanRequest) async throws -> TaskReplanResult { try await fallback.replanTask(request) }
    public func declineTask(_ request: TaskDeclineRequest) async throws -> TaskDeclineResult { try await fallback.declineTask(request) }
    public func directTurbo(_ id: String, action: TurboAction) async throws { try await fallback.directTurbo(id, action: action) }
    public func directSteps(_ id: String, before: Int?) async throws -> DirectChatStepsResponse { try await fallback.directSteps(id, before: before) }
    public func directRead(_ id: String, version: String?) async throws -> DirectRead { try await fallback.directRead(id, version: version) }
    public func directDiff(_ id: String) async throws -> DirectDiff { try await fallback.directDiff(id) }
    public func directStart(card: Int, stamp: String, key: String) async throws -> String { try await fallback.directStart(card: card, stamp: stamp, key: key) }
    public func directSend(_ id: String, message: String, key: String, asking: DirectChat.Asking?) async throws -> DirectChatStartedResponse { try await fallback.directSend(id, message: message, key: key, asking: asking) }
    public func directStop(_ id: String) async throws { try await fallback.directStop(id) }
    public func directTerminalChallenge(_ id: String) async throws -> PhoneTerminalReview { try await fallback.directTerminalChallenge(id) }
    public func directTerminalCommit(review: PhoneTerminalReview, assertion: WebAuthnAssertion, wait: Bool) async throws -> DirectTerminalStartResult { try await fallback.directTerminalCommit(review: review, assertion: assertion, wait: wait) }
    public func directTerminalClose(_ id: String) async throws -> DirectTerminalCloseResult { try await fallback.directTerminalClose(id) }
    public func confirmChatCard(_ request: ChatCardActRequest) async throws -> ChatCardConfirmResult { try await fallback.confirmChatCard(request) }
    public func dismissChatCard(_ request: ChatCardActRequest) async throws -> ChatCardDismissResult { try await fallback.dismissChatCard(request) }
    public func dismissHarnessProblem(_ request: HarnessProblemDismissRequest) async throws -> HarnessProblemDismissResult { try await fallback.dismissHarnessProblem(request) }
    public func approvalsUnlockChallenge(minutes: Int) async throws -> ApprovalChallengeResponse { try await fallback.approvalsUnlockChallenge(minutes: minutes) }
    public func approvalsUnlock(minutes: Int, challenge: String, assertion: WebAuthnAssertion) async throws -> ApprovalsUnlockResponse { try await fallback.approvalsUnlock(minutes: minutes, challenge: challenge, assertion: assertion) }
    public func chatReorder(thread: ChatThread, expected: [Int], order: [Int]) async throws -> Bool { try await fallback.chatReorder(thread: thread, expected: expected, order: order) }
    public func chatQueuedRemove(thread: ChatThread, message: Int) async throws -> Bool { try await fallback.chatQueuedRemove(thread: thread, message: message) }
    public func chatStop(thread: ChatThread, turn: Int) async throws -> Bool { try await fallback.chatStop(thread: thread, turn: turn) }
    public func chatNew(thread: ChatThread) async throws -> ChatNewResult { try await fallback.chatNew(thread: thread) }
    public func createTeamLead(name: String, projects: [String], idempotencyKey: String) async throws -> TeamLeadCreated { try await fallback.createTeamLead(name: name, projects: projects, idempotencyKey: idempotencyKey) }
    public func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult { try await fallback.chatSend(thread: thread, text: text, idempotencyKey: idempotencyKey) }
    public func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String) async throws -> ChatSendResult { try await fallback.chatSend(thread: thread, text: text, attachments: attachments, idempotencyKey: idempotencyKey) }
    public func chatUploadBegin(_ promise: ChatUploadPromise) async throws -> ChatUploadState { try await fallback.chatUploadBegin(promise) }
    public func chatUploadPart(uploadId: String, offset: Int, data: Data) async throws -> ChatUploadPartResult { try await fallback.chatUploadPart(uploadId: uploadId, offset: offset, data: data) }
    public func chatUploadFinish(uploadId: String) async throws -> ChatUploadFinishResult { try await fallback.chatUploadFinish(uploadId: uploadId) }
    public func chatUploadCancel(uploadId: String) async throws { try await fallback.chatUploadCancel(uploadId: uploadId) }
    public func chatAttachmentRead(id: String, offset: Int, variant: ChatAttachmentVariant) async throws -> ChatAttachmentPiece { try await fallback.chatAttachmentRead(id: id, offset: offset, variant: variant) }
    public func resumeTask(task: String, runId: Int, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion?, useFreshSession: Bool) async throws -> TaskResumeResponse { try await fallback.resumeTask(task: task, runId: runId, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion, useFreshSession: useFreshSession) }
    public func fastChallenge(on: Bool, digest: String) async throws -> ApprovalChallengeResponse { try await fallback.fastChallenge(on: on, digest: digest) }
    public func changeFast(on: Bool, digest: String, challenge: String, assertion: WebAuthnAssertion) async throws -> PhoneApprovalPolicyResponse { try await fallback.changeFast(on: on, digest: digest, challenge: challenge, assertion: assertion) }
    public func policyChallenge(minutes: Int) async throws -> ApprovalChallengeResponse { try await fallback.policyChallenge(minutes: minutes) }
    public func setApprovalPolicy(minutes: Int, challenge: String?, assertion: WebAuthnAssertion?) async throws -> PhoneApprovalPolicyResponse { try await fallback.setApprovalPolicy(minutes: minutes, challenge: challenge, assertion: assertion) }
    public func releaseCard(task: String) async throws -> ReleaseCard { try await fallback.releaseCard(task: task) }
    public func releaseChallenge(task: String, cardDigest: String) async throws -> ApprovalChallengeResponse { try await fallback.releaseChallenge(task: task, cardDigest: cardDigest) }
    public func approveRelease(task: String, cardDigest: String, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> TaskApproveResponse { try await fallback.approveRelease(task: task, cardDigest: cardDigest, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion) }
    public func workflowList(project: String?, offset: Int) async throws -> WorkflowList { try await fallback.workflowList(project: project, offset: offset) }
    public func workflowOpen(project: String, id: String) async throws -> WorkflowEdit { try await fallback.workflowOpen(project: project, id: id) }
    public func workflowSay(_ ask: WorkflowAsk) async throws -> WorkflowSaid { try await fallback.workflowSay(ask) }
    public func workflowSay(_ read: WorkflowAskRead) async throws -> WorkflowSaid { try await fallback.workflowSay(read) }
    public func workflowAdjust(_ ask: WorkflowAdjustAsk) async throws -> WorkflowAdjusted { try await fallback.workflowAdjust(ask) }
    public func workflowAdjust(_ read: WorkflowAdjustRead) async throws -> WorkflowAdjusted { try await fallback.workflowAdjust(read) }
    public func workflowPresets(project: String?) async throws -> WorkflowPresetsResponse { try await fallback.workflowPresets(project: project) }
    public func workflowSkillRead(flow: Int, card: Int) async throws -> SkillStepReadResponse { try await fallback.workflowSkillRead(flow: flow, card: card) }
    public func workflowSkillAct(flow: Int, card: Int, action: SkillStepAction) async throws -> SkillStepActionResponse { try await fallback.workflowSkillAct(flow: flow, card: card, action: action) }
    public func workflowChange(_ tap: WorkflowTap, key: String) async throws -> WorkflowTapped { try await fallback.workflowChange(tap, key: key) }
    public func workflowPreview(_ input: WorkflowInput) async throws -> WorkflowReview { try await fallback.workflowPreview(input) }
    public func workflowChallenge(_ input: WorkflowInput, review: WorkflowReview) async throws -> ApprovalChallengeResponse { try await fallback.workflowChallenge(input, review: review) }
    public func workflowConfirm(_ input: WorkflowInput, review: WorkflowReview, challenge: String, assertion: WebAuthnAssertion) async throws -> WorkflowResult { try await fallback.workflowConfirm(input, review: review, challenge: challenge, assertion: assertion) }
    public func flowCard(flow: Int, card: Int) async throws -> FlowCardRead { try await fallback.flowCard(flow: flow, card: card) }
    public func flowChallenge(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?) async throws -> ApprovalChallengeResponse { try await fallback.flowChallenge(read, choice: choice, note: note) }
    public func flowAct(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?, challenge: String, idempotencyKey: String, assertion: WebAuthnAssertion) async throws -> FlowActResponse { try await fallback.flowAct(read, choice: choice, note: note, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion) }
    public func decideDeck(_ asked: DecideDeckQuery) async throws -> DecideDeckResponse { try await fallback.decideDeck(asked) }
    public func roadmapMove(_ request: CompanionRoadmapMoveRequest) async throws -> CompanionRoadmapMutationResult { try await fallback.roadmapMove(request) }
    public func roadmapArchive(_ request: CompanionRoadmapArchiveRequest) async throws -> CompanionRoadmapMutationResult { try await fallback.roadmapArchive(request) }
    public func roadmapPromotePreview(itemId: String, repo: String?) async throws -> RoadmapPromotePreviewResponse { try await fallback.roadmapPromotePreview(itemId: itemId, repo: repo) }
    public func roadmapPromote(_ request: CompanionRoadmapPromoteRequest) async throws -> CompanionRoadmapPromoteResult { try await fallback.roadmapPromote(request) }
    public func roadmapBoard(_ request: CompanionRoadmapBoardRequest) async throws -> RoadmapBoardResponse { try await fallback.roadmapBoard(request) }
    public func roadmapColumn(_ request: CompanionRoadmapColumnRequest) async throws -> RoadmapColumnPageResponse { try await fallback.roadmapColumn(request) }
    public func roadmapItem(id: String) async throws -> RoadmapItemDetailResponse { try await fallback.roadmapItem(id: id) }
    public func roadmapEvents(boardId: String, since: Int, limit: Int?) async throws -> RoadmapEventsResponse { try await fallback.roadmapEvents(boardId: boardId, since: since, limit: limit) }
    public func roadmapSchema(boardId: String) async throws -> RoadmapSchemaResponse { try await fallback.roadmapSchema(boardId: boardId) }
    public func roadmapViews(boardId: String) async throws -> RoadmapViewsResponse { try await fallback.roadmapViews(boardId: boardId) }
    public func roadmapCreate(_ request: CompanionRoadmapCreateRequest) async throws -> RoadmapMutatedResponse { try await fallback.roadmapCreate(request) }
    public func roadmapUpdate(_ request: CompanionRoadmapUpdateRequest) async throws -> RoadmapMutatedResponse { try await fallback.roadmapUpdate(request) }
    public func roadmapLabel(_ request: CompanionRoadmapLabelRequest) async throws -> RoadmapMutatedResponse { try await fallback.roadmapLabel(request) }
    public func roadmapDep(_ request: CompanionRoadmapDepRequest) async throws -> RoadmapMutatedResponse { try await fallback.roadmapDep(request) }
    public func roadmapComment(_ request: CompanionRoadmapCommentRequest) async throws -> RoadmapMutatedResponse { try await fallback.roadmapComment(request) }
    public func agentSettings(project: String, check: Bool) async throws -> AgentSettings { try await fallback.agentSettings(project: project, check: check) }
    public func modelChallenge(_ change: ModelChange) async throws -> ApprovalChallengeResponse { try await fallback.modelChallenge(change) }
    public func setModel(_ change: ModelChange, challenge: String, assertion: WebAuthnAssertion) async throws -> AgentSettings { try await fallback.setModel(change, challenge: challenge, assertion: assertion) }
    public func updateStatus() async throws -> UpdateStatus { try await fallback.updateStatus() }
    public func updateChallenge(action: UpdateActionKind, attemptId: String?, from: String?, to: String?, when: UpdateWhen?, at: String?, escalate: Bool?) async throws -> ApprovalChallengeResponse { try await fallback.updateChallenge(action: action, attemptId: attemptId, from: from, to: to, when: when, at: at, escalate: escalate) }
    public func startUpdate(when: UpdateWhen, at: String?, version: String?, escalate: Bool, attemptId: String?, challenge: String, assertion: WebAuthnAssertion) async throws -> UpdateActedResponse { try await fallback.startUpdate(when: when, at: at, version: version, escalate: escalate, attemptId: attemptId, challenge: challenge, assertion: assertion) }
    public func cancelUpdate(to: String?, attemptId: String?, challenge: String, assertion: WebAuthnAssertion) async throws -> UpdateActedResponse { try await fallback.cancelUpdate(to: to, attemptId: attemptId, challenge: challenge, assertion: assertion) }
    public func rollbackUpdate(to: String?, attemptId: String?, challenge: String, assertion: WebAuthnAssertion) async throws -> UpdateActedResponse { try await fallback.rollbackUpdate(to: to, attemptId: attemptId, challenge: challenge, assertion: assertion) }
}
#endif
