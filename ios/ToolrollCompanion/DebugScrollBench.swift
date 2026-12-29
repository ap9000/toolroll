#if DEBUG
import Foundation
import QuartzCore
import SwiftUI
import ToolrollCompanionCore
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
        var startTime: CFTimeInterval = 0
        var busyStart: CFTimeInterval = 0
        var totalBusySeconds: CFTimeInterval = 0
        var longestStallMs: Double = 0
        var lastFrameTimestamp: CFTimeInterval = 0
        var maxFrameMs: Double = 0
        var frames = 0
        var droppedFrames = 0

        func onWake(_ now: CFTimeInterval) {
            guard active else { return }
            if busyStart == 0 {
                busyStart = now
            }
        }

        func onSleep(_ now: CFTimeInterval) {
            guard active, busyStart > 0 else { return }
            let span = max(0, now - busyStart)
            busyStart = 0
            totalBusySeconds += span
            let ms = span * 1000.0
            if ms > longestStallMs { longestStallMs = ms }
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

    func start() {
        stopObserverAndLink()
        let now = CACurrentMediaTime()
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
            let ts = CACurrentMediaTime()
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
    }

    func stop() -> Summary {
        let now = CACurrentMediaTime()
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
        fflush(stdout)
        try? await Task.sleep(for: .milliseconds(150))
        exit(0)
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
        DebugScrollBenchMetrics.shared.beginScreen(target.rawValue)
        probe.start()

        let scrollDuration: CFTimeInterval = 5.0
        let deadline = CACurrentMediaTime() + scrollDuration
        var direction: CGFloat = (target == .leadChat || target == .liveOutput) ? -1.0 : 1.0
        let stepDelta: CGFloat = 240

        while CACurrentMediaTime() < deadline {
            if let sv = scrollView ?? findPrimaryScrollView() {
                scrollView = sv
                let minY = -sv.adjustedContentInset.top
                let maxY = max(minY, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)
                if maxY > minY + 10 {
                    var nextY = sv.contentOffset.y + direction * stepDelta
                    if nextY >= maxY {
                        nextY = maxY
                        direction = -1.0
                    } else if nextY <= minY {
                        nextY = minY
                        direction = 1.0
                    }
                    sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: nextY), animated: true)
                }
            }
            try? await Task.sleep(for: .milliseconds(220))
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
            maxFrameMs: summary.maxFrameMs,
            frames: summary.frames,
            droppedFrames: summary.droppedFrames,
            initialOffsetY: initialOffsetY,
            endOffsetY: endOffsetY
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
