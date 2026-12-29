#if DEBUG
import Foundation
import QuartzCore
import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI
import UIKit

enum DebugScrollBench {
    static let isEnabled = ProcessInfo.processInfo.arguments.contains("--scroll-bench")

    enum Screen: String, CaseIterable {
        case forYou = "for_you"
        case threads = "threads"
        case leadChat = "lead_chat"
        case taskDetail = "task_detail"
        case liveOutput = "live_output"
    }
}

/// Measures main-thread busy time and longest stalls during a scroll window using both a
/// `CFRunLoopObserver` on the main run loop and a `CADisplayLink`.
@MainActor
final class DebugScrollBenchProbe {
    struct Summary {
        let durationSeconds: Double
        let mainBusyMsPerS: Double
        let longestStallMs: Double
        let maxFrameMs: Double
        let frames: Int
        let droppedFrames: Int
    }

    /// Main-thread-only mutable state shared between CFRunLoopObserver and CADisplayLink callbacks.
    private final class State: @unchecked Sendable {
        var active = false
        var startTime: Double = 0
        var busyStart: Double = 0
        var totalBusySeconds: Double = 0
        var longestStallMs: Double = 0
        var lastFrameTimestamp: CFTimeInterval = 0
        var maxFrameMs: Double = 0
        var frames = 0
        var droppedFrames = 0

        func onWake(_ now: Double) {
            guard active else { return }
            if busyStart == 0 {
                busyStart = now
            }
        }

        func onSleep(_ now: Double) {
            guard active, busyStart > 0 else { return }
            let start = busyStart
            let span = max(0, now - start)
            busyStart = 0
            totalBusySeconds += span
            let ms = span * 1000.0
            if ms > longestStallMs { longestStallMs = ms }
            DebugScrollBenchMetrics.shared.onRunLoopTurn(startUptime: start, endUptime: now)
        }

        func onFrame(_ link: CADisplayLink) {
            guard active else { return }
            let now = link.timestamp
            if lastFrameTimestamp > 0 {
                let delta = max(0, now - lastFrameTimestamp)
                let deltaMs = delta * 1000.0
                if deltaMs > maxFrameMs { maxFrameMs = deltaMs }
                let expected = link.targetTimestamp > now ? (link.targetTimestamp - now) : (1.0 / 60.0)
                if delta > expected * 1.5 {
                    droppedFrames += 1
                }
            }
            lastFrameTimestamp = now
            frames += 1
        }
    }

    private final class LinkProxy: NSObject {
        let state: State
        init(state: State) { self.state = state }
        @objc func tick(_ link: CADisplayLink) { state.onFrame(link) }
    }

    private let state = State()
    private var observer: CFRunLoopObserver?
    private var displayLink: CADisplayLink?
    private var proxy: LinkProxy?

    @discardableResult
    func start() -> Double {
        stopObserverAndLink()
        let now = ProcessInfo.processInfo.systemUptime
        state.startTime = now
        state.busyStart = now
        state.totalBusySeconds = 0
        state.longestStallMs = 0
        state.lastFrameTimestamp = 0
        state.maxFrameMs = 0
        state.frames = 0
        state.droppedFrames = 0
        state.active = true

        let stateBox = state
        let activities: CFRunLoopActivity = [.entry, .afterWaiting, .beforeWaiting, .exit]
        let obs = CFRunLoopObserverCreateWithHandler(kCFAllocatorDefault, activities.rawValue, true, 0) { _, activity in
            let ts = ProcessInfo.processInfo.systemUptime
            if activity.contains(.beforeWaiting) || activity.contains(.exit) {
                stateBox.onSleep(ts)
            } else if activity.contains(.entry) || activity.contains(.afterWaiting) {
                stateBox.onWake(ts)
            }
        }
        if let obs {
            CFRunLoopAddObserver(CFRunLoopGetMain(), obs, .commonModes)
            observer = obs
        }

        let linkProxy = LinkProxy(state: state)
        let link = CADisplayLink(target: linkProxy, selector: #selector(LinkProxy.tick(_:)))
        link.add(to: .main, forMode: .common)
        proxy = linkProxy
        displayLink = link
        return now
    }

    func stop() -> Summary {
        let now = ProcessInfo.processInfo.systemUptime
        state.onSleep(now)
        state.active = false
        stopObserverAndLink()
        let elapsed = max(0.001, now - state.startTime)
        let busyMsPerS = (state.totalBusySeconds * 1000.0) / elapsed
        return Summary(
            durationSeconds: elapsed,
            mainBusyMsPerS: busyMsPerS,
            longestStallMs: state.longestStallMs,
            maxFrameMs: state.maxFrameMs,
            frames: state.frames,
            droppedFrames: state.droppedFrames
        )
    }

    private func stopObserverAndLink() {
        if let obs = observer {
            CFRunLoopRemoveObserver(CFRunLoopGetMain(), obs, .commonModes)
            observer = nil
        }
        displayLink?.invalidate()
        displayLink = nil
        proxy = nil
    }
}

/// Hosts each screen in isolation inside the real app chrome (`ThreadUpdates`), scrolls it for 5 s while
/// 10 live events/s arrive, prints one JSON line per screen, and exits in under a minute.
struct DebugScrollBenchHost: View {
    @Bindable var appState: CompanionAppState
    @State private var screen: DebugScrollBench.Screen = .forYou
    @State private var started = false

    var body: some View {
        Group {
            switch screen {
            case .forYou:
                WorkInboxView(appState: appState)
                    .id("bench-for-you")
            case .threads:
                ThreadsView(app: appState, chat: appState.leadChat)
                    .id("bench-threads")
            case .leadChat:
                LeadChatView(appState: appState, chat: appState.leadChat)
                    .id("bench-lead-chat")
            case .taskDetail:
                NavigationStack {
                    TaskDetailView(appState: appState, taskId: DebugScrollBenchFixtures.reviewTaskId)
                }
                .id("bench-task-detail")
            case .liveOutput:
                LiveWatchView(
                    appState: appState,
                    taskId: DebugScrollBenchFixtures.runningTaskId,
                    run: DebugScrollBenchFixtures.runningRunId,
                    title: DebugScrollBenchFixtures.runningTitle
                )
                .id("bench-live-output")
            }
        }
        .modifier(ThreadUpdates(appState: appState, chat: appState.leadChat, sidebar: false))
        .task {
            guard !started else { return }
            started = true
            await runAllScreens()
        }
    }

    @MainActor
    private func runAllScreens() async {
        for target in DebugScrollBench.Screen.allCases {
            configureTab(for: target)
            screen = target
            await runSingleScreen(target)
            try? await Task.sleep(for: .milliseconds(250))
        }
        await verifyViewState()
        fflush(stdout)
        try? await Task.sleep(for: .milliseconds(150))
        exit(0)
    }

    // The package tests can't import the app views. Keep these fixtures outside the timed intervals.
    @MainActor
    private func verifyViewState() async {
        let project = WorkProject(id: "books", name: "Books")
        let other = WorkProject(id: "music", name: "Music")
        let model = NewTaskModel(scope: "fixture", cached: [project], selected: project.id)
        model.title = "Show tax before checkout"
        precondition(model.phase == .ready && !model.canFile)
        model.apply(WorkProjects(canCreate: false, problem: nil, projects: [project]))
        precondition(!model.canFile)
        model.apply(WorkProjects(canCreate: true, problem: nil, projects: [other]))
        precondition(model.project == nil && !model.canFile && model.title == "Show tax before checkout")
        model.apply(WorkProjects(canCreate: true, problem: nil, projects: [other]))
        precondition(model.project == nil && !model.canFile)
        model.project = other.id
        precondition(!model.canFile)
        await model.workflows.load(.demo([(other.id, other.name)]), project: other.id)
        precondition(model.canFile)

        var query: String? = "books"
        await RoadmapSearch.apply("obsolete", wait: { _ in throw CancellationError() }) { query = $0 }
        precondition(query == "books")
        await RoadmapSearch.apply("music", wait: { _ in }) { query = $0 }
        precondition(query == "music")
        await RoadmapSearch.apply("", wait: { _ in preconditionFailure("Clearing search must be immediate") }) { query = $0 }
        precondition(query == nil)

        let drafts = TaskDetailDrafts()
        drafts.showQuestion(7)
        drafts.answerNote = "Keep the existing link"
        drafts.showQuestion(7)
        precondition(drafts.answerNote == "Keep the existing link")
        drafts.showQuestion(8)
        precondition(drafts.answerNote.isEmpty)

        let prefix = StreamingText(source: "**Ready**", parsed: AttributedString("Ready"))
        for (source, expected) in [("**Ready** ✅", "Ready ✅"), ("Stopped", "Stopped"), ("", "")] {
            precondition(String(prefix.display(source).characters) == expected)
        }

        let loader = ChatAttachmentLoader()
        let old = loader.imageBox("photo", variant: .full)
        old.image = UIImage()
        loader.remember("photo", data: Data([1]))
        precondition(old.image == nil)
        old.image = UIImage()
        loader.clearMemory()
        precondition(old.image == nil && loader.cached("photo", variant: .full) == nil)
        precondition(loader.imageBox("photo", variant: .full) !== old)

        let cache = DiffFileRenderCache()
        let review = DiffReview(task: "fixture", run: 1, scope: nil, file: nil)
        for (version, text) in ["café", "cafe\u{301}", "a longer replacement"].enumerated() {
            let line = DiffRowLine(id: "same", kind: .addition, text: text, oldLine: nil,
                                   newLine: 1, words: [], tokens: [], key: nil)
            precondition(String(cache.styled(line).characters).utf8.elementsEqual(text.utf8))
            precondition(cache.widest(for: [.line(line)], review: review, file: 1, version: version) == text.count)
        }
    }

    @MainActor
    private func configureTab(for target: DebugScrollBench.Screen) {
        switch target {
        case .forYou:
            appState.leadChat.tab = .work
            appState.leadChat.threadPath = []
            appState.leadChat.direct.id = nil
        case .threads:
            appState.leadChat.tab = .threads
            appState.leadChat.threadPath = []
            appState.leadChat.direct.id = nil
        case .leadChat:
            appState.leadChat.tab = .lead
            appState.leadChat.threadPath = []
            appState.leadChat.direct.id = nil
        case .taskDetail:
            appState.leadChat.tab = .work
            appState.leadChat.threadPath = []
            appState.leadChat.direct.id = nil
        case .liveOutput:
            appState.leadChat.tab = .work
            appState.leadChat.threadPath = []
            appState.leadChat.direct.id = nil
        }
    }

    @MainActor
    private func runSingleScreen(_ target: DebugScrollBench.Screen) async {
        // Wait for initial render and first load to settle before starting measurement.
        try? await Task.sleep(for: .milliseconds(900))
        var scrollView = findPrimaryScrollView()
        var waitRetries = 0
        while scrollView == nil, waitRetries < 10 {
            try? await Task.sleep(for: .milliseconds(100))
            scrollView = findPrimaryScrollView()
            waitRetries += 1
        }

        let initialOffsetY: Double = scrollView.map { Double($0.contentOffset.y + $0.adjustedContentInset.top) } ?? 0

        let probe = DebugScrollBenchProbe()
        let startUptime = ProcessInfo.processInfo.systemUptime
        DebugScrollBenchMetrics.shared.beginScreen(target.rawValue, startUptime: startUptime)
        probe.start()

        let scrollDuration: Double = 5.0
        let deadline = startUptime + scrollDuration
        var direction: CGFloat = (target == .leadChat || target == .liveOutput) ? -1.0 : 1.0
        let stepDelta: CGFloat = 240
        var stepIndex = 0
        var previousOffsetY: CGFloat? = scrollView?.contentOffset.y
        var totalScrollPt: Double = 0
        var scrollableRangePt: Double = 0

        while ProcessInfo.processInfo.systemUptime < deadline {
            stepIndex += 1
            if let sv = scrollView ?? findPrimaryScrollView() {
                scrollView = sv
                if let prev = previousOffsetY {
                    totalScrollPt += Double(abs(sv.contentOffset.y - prev))
                }
                previousOffsetY = sv.contentOffset.y
                let minY = -sv.adjustedContentInset.top
                let maxY = max(minY, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)
                scrollableRangePt = max(scrollableRangePt, Double(maxY - minY))
                if maxY > minY + 10 {
                    var nextY = sv.contentOffset.y + direction * stepDelta
                    if nextY >= maxY {
                        nextY = maxY
                        direction = -1.0
                        DebugScrollBenchMetrics.mark("scroll_bounce_bottom")
                    } else if nextY <= minY {
                        nextY = minY
                        direction = 1.0
                        DebugScrollBenchMetrics.mark("scroll_bounce_top")
                    }
                    DebugScrollBenchMetrics.withSpan("scroll_step", detail: "#\(stepIndex)") {
                        sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: nextY), animated: true)
                    }
                }
            }
            try? await Task.sleep(for: .milliseconds(220))
        }
        // Keep measuring until scroll deceleration/animation settles and held-back updates land.
        let settleDeadline = ProcessInfo.processInfo.systemUptime + 1.0
        var settledSamples = 0
        while ProcessInfo.processInfo.systemUptime < settleDeadline {
            try? await Task.sleep(for: .milliseconds(40))
            if let sv = scrollView {
                let delta = abs(sv.contentOffset.y - (previousOffsetY ?? sv.contentOffset.y))
                totalScrollPt += Double(delta)
                previousOffsetY = sv.contentOffset.y
                if delta < 0.5 && !sv.isDecelerating && !sv.isDragging
                    && !appState.scrollGate.isScrolling && appState.scrollGate.pendingCount == 0 {
                    settledSamples += 1
                    if settledSamples >= 3 { break }
                } else {
                    settledSamples = 0
                }
            } else if !appState.scrollGate.isScrolling && appState.scrollGate.pendingCount == 0 {
                break
            }
        }

        let summary = probe.stop()
        let collected = DebugScrollBenchMetrics.shared.stopCollecting()
        let endOffsetY: Double = scrollView.map { Double($0.contentOffset.y + $0.adjustedContentInset.top) } ?? 0

        let line = DebugScrollBenchMetrics.shared.formatJSONLine(
            screen: collected.screen,
            durationSeconds: summary.durationSeconds,
            events: collected.events,
            reads: collected.reads,
            redraws: collected.redraws,
            mainBusyMsPerS: summary.mainBusyMsPerS,
            longestStallMs: summary.longestStallMs,
            longestStallAtMs: collected.longestStallAtMs,
            longestStallWhat: collected.longestStallWhat,
            stallsOver16ms: collected.stallsOver16ms,
            topSpans: collected.topSpans,
            maxFrameMs: summary.maxFrameMs,
            frames: summary.frames,
            droppedFrames: summary.droppedFrames,
            initialOffsetY: initialOffsetY,
            endOffsetY: endOffsetY,
            scrollableRangePt: scrollableRangePt,
            totalScrollPt: totalScrollPt
        )
        print(line)
        fflush(stdout)
    }

    @MainActor
    private func findPrimaryScrollView() -> UIScrollView? {
        let windows = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .filter { !$0.isHidden && $0.alpha > 0.01 }
        var candidates: [UIScrollView] = []
        for window in windows {
            collectScrollViews(in: window, into: &candidates)
        }
        return candidates.max { lhs, rhs in
            let lhsRange = max(0, lhs.contentSize.height - lhs.bounds.height)
            let rhsRange = max(0, rhs.contentSize.height - rhs.bounds.height)
            return lhsRange < rhsRange
        }
    }

    @MainActor
    private func collectScrollViews(in view: UIView, into out: inout [UIScrollView]) {
        guard !view.isHidden, view.alpha > 0.01 else { return }
        if let sv = view as? UIScrollView, sv.bounds.height > 150, sv.contentSize.height > sv.bounds.height + 20 {
            out.append(sv)
        }
        for sub in view.subviews {
            collectScrollViews(in: sub, into: &out)
        }
    }
}
#endif
