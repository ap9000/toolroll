import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct LiveWatchView: View {
    @Environment(\.dismiss) private var dismiss
    let appState: CompanionAppState
    let taskId: String
    let run: Int
    let title: String
    enum Phase: Equatable {
        case connecting
        case watching
        case finished
        case failed(String)
    }

    private struct Identity: Hashable {
        let pairing: String?
        let task: String
        let run: Int
    }

    var body: some View {
        LiveWatchSession(appState: appState, taskId: taskId, run: run, title: title)
            .id(Identity(pairing: appState.chatScope, task: taskId, run: run))
            .onChange(of: appState.chatScope) { _, _ in dismiss() }
    }
}

// A run owns its feed, scroll position and controls, even if the sheet stays presented.
private struct LiveWatchSession: View {
    let appState: CompanionAppState
    let taskId: String
    let run: Int
    let title: String
    private var current: StepCards? {
        guard let cards = appState.steps(taskId).value, cards.liveRun == run else { return nil }
        return cards
    }
    private var steer: StepSteer? { current?.steer }
    private var capabilities: LiveControls {
        if let current {
            return LiveControls(run: run, steer: current.steer, changes: current.liveProgress?.changes)
        }
        return LiveControls(run: run, pause: tile?.pause, canSteer: tile?.canSteer, stopRun: tile?.stopRun)
    }
    private var segments: [Segment] {
        var result: [Segment] = [.activity]
        if streamBuffer.output.offset > 0 { result.append(.output) }
        if capabilities.changes && waitingForWorker == nil { result.append(.changes) }
        return result
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance

    @State private var segment: Segment = .activity
    @State private var streamBuffer = LiveWatchStreamBuffer(announce: LiveWatchSession.announce)
    @State private var phase: LiveWatchView.Phase = .connecting
    @State private var helperCache = WatchCache<WatchEntry, HelperShelf>(HelperShelf.init(entries:live:))
    @State private var helperSelection = HelperShelf.Selection.folded
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.verticalSizeClass) private var heightClass
    @State private var watchGeneration = 0
    @State private var scrollFollow = ChatScrollFollowModel()
    @State private var scrollThrottler = ChatScrollThrottler()
    @State private var scrollActivity = ScrollActivityFlag()
    @GestureState private var dragging = false
    private var userScrolling: Bool { scrollActivity.isScrolling || dragging }
    @State private var wasBackgrounded = false
    @State private var steerDraft = ""
    @State private var steerFeedback: (text: String, isError: Bool)?
    @State private var steerInFlight = false
    @State private var pauseInFlight = false
    @State private var isPaused = false
    @State private var controlFeedback: (text: String, isError: Bool)?
    @State private var stopTarget: Int?
    @State private var stopInFlight = false
    @State private var stopRequested = false

    enum Segment: String, CaseIterable, Identifiable {
        case activity
        case output
        case changes

        var id: String { rawValue }
        var title: String {
            switch self {
            case .activity: return "Activity"
            case .output: return "Output"
            case .changes: return "Changes"
            }
        }
    }

    private var liveDiff: Loadable<LiveRunDiff> {
        appState.liveRunDiff(run)
    }

    private var waitingForWorker: String? {
        appState.steps(taskId).value?.cards?.first { $0.key == .review && $0.mark == .wait && $0.runs.contains(run) }?.sentence
    }
    private var live: Bool { phase == .watching && tile?.endedAt == nil && waitingForWorker == nil }
    private var moving: Bool { live && !isPaused && tile?.isPaused != true && !appState.isOffline }
    private var blocks: [LiveWatchDisplayBlock] { streamBuffer.feed.displayBlocks(live: live) }
    private var helpers: HelperShelf { helperCache.value(streamBuffer.helperEntries, live: live) }

    private var tile: LiveFleetTile? {
        guard let tile = appState.runBox(run).tile,
              CompanionObservedStore.tileMatchesTask(tile, taskId: taskId) else { return nil }
        return tile
    }

    private var newestActivity: String {
        if let tile, tile.isQuietOrOffline || tile.state == "needs-you", let warning = tile.watchLine { return warning }
        let line = streamBuffer.feed.latestActivity(live: live)
        let helper = helpers.latestActivity
        if (helper?.latestAt ?? "") > (line?.latestAt ?? ""), let helper { return helper.latestLine }
        return line?.latestLine ?? helper?.latestLine ?? current?.liveProgress?.title ?? tile?.watchLine ?? "Working"
    }

    private var compact: Bool { appState.shelfKeyboardUp || heightClass == .compact }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("LiveWatchView")
            #endif
        }()
        NavigationStack {
            GeometryReader { pane in
                let hasNotice = steerFeedback != nil || controlFeedback != nil || (!capabilities.canSteer && !steerDraft.isEmpty)
                let short = pane.size.height < (typeSize.isAccessibilitySize ? (hasNotice ? 470 : 370) : 270)
                let inline = short || (compact && (!typeSize.isAccessibilitySize || pane.size.width >= 480))
                VStack(spacing: 0) {
                    if !short || !shouldShowControlBar || segment == .output || phase != .watching { streamSubheader }
                    if segments.count > 1 && (pane.size.height >= 200 || !shouldShowControlBar || segment == .output) { segmentPicker }
                    VStack(spacing: 0) {
                        switch segment {
                        case .activity: activityContent
                        case .output:
                            TerminalOutputView(output: streamBuffer.output, phase: phase) { segment = .activity }.id(streamBuffer.output.id)
                        case .changes: changesContent
                        }
                        if segment != .output {
                            HelperShelfView(helpers, selection: $helperSelection, compact: appState.shelfKeyboardUp,
                                            dismissInput: { dismissKeyboard() })
                                .padding(.horizontal, 14)
                        }
                    }
                    .liveShelfBounds()
                    .clipped()
                    if segment != .output, shouldShowControlBar {
                        liveControlBar(inline: inline, short: short)
                            .layoutPriority(2)
                    }
                }
                .frame(width: pane.size.width, height: pane.size.height)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(ToolrollTheme.terminalBg.ignoresSafeArea())
            .navigationTitle(segment == .output ? "Read-only output" : "Live output")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: DiffRoute.self) { route in
                DiffFileView(appState: appState, route: route, closeWatch: { dismiss() })
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .disabled(steerInFlight)
                        .fontWeight(.semibold)
                        .foregroundStyle(ToolrollTheme.terminalInk)
                }
            }
            .confirmationDialog("Stop run #\(stopTarget ?? run)?", isPresented: Binding(
                get: { stopTarget != nil }, set: { if !$0 { stopTarget = nil } }
            ), titleVisibility: .visible, presenting: stopTarget) { target in
                Button("Stop run", role: .destructive) {
                    Task { await requestStop(target) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("Stops when the agent confirms. Its work is kept, and other tasks keep running.")
            }
            .onChange(of: segments) { _, available in
                if !available.contains(segment) { segment = .activity }
            }
            .task(id: run) {
                while !Task.isCancelled && phase != .finished && !appState.usesDemoData {
                    try? await Task.sleep(for: appState.fallbackPoll(legacy: 15))
                    guard !Task.isCancelled, phase != .finished else { return }
                    let steps = appState.steps(taskId)
                    if steps.isLoading { continue }
                    guard steps.value == nil || current != nil else { return }
                    await appState.loadSteps(taskId, quiet: true)
                }
            }
            .task(id: "\(appState.currentScrollScope)#\(watchGeneration)") {
                guard !Task.isCancelled else { return }
                streamBuffer.start(run: run, gate: appState.scrollGate, scope: appState.currentScrollScope)
                streamBuffer.setDragging(dragging)
                if case .steps = helperSelection { helperSelection = .list }
                isPaused = tile?.isPaused == true
                if appState.supportsCombinedWatch {
                    await watch(combined: true)
                } else {
                    async let helpers: Void = watchSubagents()
                    await watch(combined: false)
                    await helpers
                }
            }
            .task(id: "\(segment.rawValue)#\(watchGeneration)") {
                if segment == .changes {
                    await appState.loadLiveRunDiff(runId: run, taskId: taskId)
                }
            }
            .onChange(of: scenePhase) { _, newPhase in
                switch newPhase {
                case .background:
                    scrollThrottler.reset()
                    wasBackgrounded = true
                case .active:
                    if wasBackgrounded, phase != .finished { watchGeneration += 1 }
                    wasBackgrounded = false
                default:
                    break
                }
            }
            .onChange(of: appState.refreshTick) { _, _ in
                if phase != .watching, phase != .finished { watchGeneration += 1 }
            }
            .onDisappear {
                streamBuffer.stop()
                scrollThrottler.reset()
            }
            .discardingLinks()
        }
        .interactiveDismissDisabled(steerInFlight)
        .preferredColorScheme(appearance.model.value.colorScheme)
    }

    private var canControl: Bool {
        live && (capabilities.pause || (appState.supportsWorkV2 && capabilities.stopRun != nil && !stopRequested))
    }

    private var shouldShowControlBar: Bool {
        canControl || (live && appState.supportsWorkV2 && capabilities.canSteer) || controlFeedback != nil || steerFeedback != nil || !steerDraft.isEmpty
    }

    private var segmentPicker: some View {
        Picker("Run view", selection: $segment) {
            ForEach(segments) { item in
                if item == .changes, let count = liveDiff.value?.files.count, count > 0 {
                    Text("Changes (\(count))").tag(item)
                } else {
                    Text(item.title).tag(item)
                }
            }
        }
        .pickerStyle(.segmented)
        .frame(minHeight: DesignTokens.targetTouch)
        .padding(.horizontal, 16)
        .padding(.bottom, 4)
    }

    // MARK: - Activity Segment

    private func followOutput(_ proxy: ScrollViewProxy) {
        scrollThrottler.request(throttled: phase == .watching) {
            guard scenePhase == .active, scrollFollow.followingBottom, !userScrolling, segment == .activity else { return }
            proxy.scrollTo("end", anchor: .bottom)
        }
    }

    private var activityContent: some View {
        let blocks = blocks
        return ScrollViewReader { proxy in
            ShelfThreadScroll(proxy) {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if blocks.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            if phase == .finished {
                                Text("No activity was recorded for this run.")
                            } else if case .failed(let message) = phase {
                                Text(verbatim: message)
                            } else if phase == .watching || current?.liveProgress != nil || tile?.watchLine != nil {
                                Text(verbatim: current?.liveProgress?.title ?? tile?.watchLine ?? helpers.latestActivity?.latestLine ?? "Waiting for activity…")
                                    .font(.headline)
                                if let start = RelativeTime.date(current?.liveProgress == nil ? tile?.startedAt : current?.liveProgress?.startedAt) {
                                    Text("Started at \(start, style: .time)")
                                }
                            }
                        }
                        .foregroundStyle(ToolrollTheme.terminalInk)
                    }
                    if current?.cards?.contains(where: { $0.key == .review && $0.state == .current }) != true,
                       let tile, let steps = tile.planSteps {
                        PlanProgress(steps, agent: ThreadCard.agentName(tile.provider), asking: live && tile.state == "needs-you",
                                     paused: !moving)
                            .padding(14)
                            .background(ToolrollTheme.subtleFill, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
                    }
                    ForEach(blocks) { block in
                        switch block {
                        case .timestamp(_, let label):
                            Text(label)
                                .font(.caption2)
                                .foregroundStyle(ToolrollTheme.terminalMuted)
                                .padding(.top, 4)
                        case .command(let cmd):
                            TerminalCommandCard(block: cmd, moving: moving, live: live)
                                .equatable()
                        case .note(let note):
                            TerminalNoteRow(note: note)
                                .equatable()
                        }
                    }
                    if let cards = current, cards.cards?.contains(where: { $0.key == .checks && $0.state == .current }) == true,
                       let detail = cards.liveProgress?.detail, !detail.isEmpty {
                        Text(verbatim: detail).foregroundStyle(ToolrollTheme.terminalInk)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(16)
                .modifier(ChatScrollContentProbe(coordinateSpaceName: "liveWatchScroll"))
            }
            .modifier(EndAnchor(following: scrollFollow.followingBottom && !dragging, activity: scrollActivity))
            .modifier(BottomTracker(
                follow: Bindable(scrollFollow).state,
                userScrolling: { userScrolling },
                shelfResizing: { false },
                coordinateSpaceName: "liveWatchScroll",
                onResize: { proxy.scrollTo("end", anchor: .bottom) },
                onCatchUp: { followOutput(proxy) }
            ))
            .modifier(UserScrollTracker(scrollActivity: scrollActivity, dragging: $dragging) {
                scrollThrottler.cancel()
            })
            .scrollPauseGate(appState.scrollGate, surface: "live:\(run)")
            .background(ToolrollTheme.terminalBg)
            .onChange(of: dragging) { _, scrolling in
                if scrolling { scrollThrottler.cancel() }
                streamBuffer.setDragging(scrolling)
            }
            .onDisappear {
                streamBuffer.setDragging(false)
                scrollThrottler.reset()
            }
            .onChange(of: streamBuffer.feed.lastEntryId) { _, _ in
                guard scrollFollow.state.noteReplyUpdate(userScrolling: userScrolling) else {
                    scrollThrottler.cancel()
                    return
                }
                followOutput(proxy)
            }
            .overlay(alignment: .bottom) {
                let showJump = scrollFollow.showsJumpButton
                Group {
                    if showJump {
                        Button {
                            streamBuffer.flush()
                            scrollFollow.state.jumpToBottom()
                            scrollThrottler.reset()
                            withAnimation(ToolrollMotion.page(reduceMotion: reduceMotion || userScrolling)) {
                                proxy.scrollTo("end", anchor: .bottom)
                            }
                        } label: {
                            Label("Jump to latest", systemImage: "arrow.down")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(appearance.onTint)
                                .padding(.horizontal, 14)
                                .frame(minHeight: DesignTokens.targetTouch)
                                .background(appearance.tint, in: Capsule())
                        }
                        .padding(.bottom, 12)
                        .transition(.opacity)
                    }
                }
                .animation(ToolrollMotion.fast(reduceMotion: reduceMotion || userScrolling), value: showJump)
            }
        }
    }

    // MARK: - Changes Segment (`run.diff` → `DiffFileView`)

    private var changesContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if let diff = liveDiff.value {
                    let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
                    layout {
                        HStack(spacing: 5) {
                            Image(systemName: diff.live ? "circle.dotted" : "lock")
                                .foregroundStyle(diff.live ? ToolrollTheme.terminalBlue : ToolrollTheme.terminalGreen)
                                .accessibilityHidden(true)
                            Text(diff.live ? "Live worktree" : "Sealed diff")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(diff.live ? ToolrollTheme.terminalBlue : ToolrollTheme.terminalGreen)
                        }
                        if let totals = diff.totals {
                            Text("· \(totals.files == 1 ? "1 file" : "\(totals.files) files")")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(ToolrollTheme.terminalMuted)
                            Text("+\(totals.additions)")
                                .font(.caption.monospacedDigit().weight(.semibold))
                                .foregroundStyle(ToolrollTheme.terminalGreen)
                            Text("−\(totals.deletions)")
                                .font(.caption.monospacedDigit().weight(.semibold))
                                .foregroundStyle(ToolrollTheme.terminalRed)
                        }
                        if !typeSize.isAccessibilitySize { Spacer(minLength: 4) }
                        Button {
                            Task { await appState.loadLiveRunDiff(runId: run, taskId: taskId) }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.terminalInk)
                                .frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Refresh live diff")
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(ToolrollTheme.subtleFill, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))

                    if diff.patchTruncated || diff.totals?.filesTruncated == true {
                        FullDiffButton(app: appState, task: nil, run: run, file: nil)
                    }
                    if let problem = diff.problem, !problem.isEmpty {
                        Text(DiffPhoneCopy.problem(problem))
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.terminalMuted)
                            .padding(.top, 8)
                    } else if diff.files.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "doc.text")
                                .font(.title3)
                                .foregroundStyle(ToolrollTheme.terminalMuted)
                                .accessibilityHidden(true)
                            Text("No file edits yet")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.terminalInk)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(24)
                    } else {
                        ForEach(diff.files) { entry in
                            let route = DiffRoute(
                                task: diff.task.isEmpty ? taskId : diff.task,
                                run: diff.run ?? run,
                                file: entry.file,
                                path: entry.path,
                                additions: entry.additions,
                                deletions: entry.deletions,
                                isLiveRun: diff.live
                            )
                            if entry.binary {
                                liveDiffFileRow(entry: entry, tappable: false)
                            } else {
                                NavigationLink(value: route) {
                                    liveDiffFileRow(entry: entry, tappable: true)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                } else if liveDiff.isLoading {
                    HStack {
                        Spacer()
                        ProgressView().tint(ToolrollTheme.terminalInk).padding(.vertical, 40)
                        Spacer()
                    }
                } else if let failure = liveDiff.failure {
                    VStack(spacing: 10) {
                        Text("Live changes unavailable")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.terminalInk)
                        Text(failure)
                            .font(.caption)
                            .foregroundStyle(ToolrollTheme.terminalMuted)
                            .multilineTextAlignment(.center)
                        Button("Try again") {
                            Task { await appState.loadLiveRunDiff(runId: run, taskId: taskId) }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(appearance.onTint)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(appearance.tint, in: Capsule())
                    }
                    .frame(maxWidth: .infinity)
                    .padding(24)
                } else {
                    HStack {
                        Spacer()
                        ProgressView().tint(ToolrollTheme.terminalInk).padding(.vertical, 40)
                        Spacer()
                    }
                }
            }
            .padding(16)
        }
        .background(ToolrollTheme.terminalBg)
        .refreshable {
            await appState.loadLiveRunDiff(runId: run, taskId: taskId)
        }
    }

    private func liveDiffFileRow(entry: ResultDiffEntry, tappable: Bool) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text((entry.path as NSString).lastPathComponent)
                    .font(.subheadline.monospaced().weight(.medium))
                    .foregroundStyle(ToolrollTheme.terminalInk)
                    .lineLimit(1)
                let dir = (entry.path as NSString).deletingLastPathComponent
                if !dir.isEmpty && dir != "." {
                    Text(dir)
                        .font(.caption2.monospaced())
                        .foregroundStyle(ToolrollTheme.terminalMuted)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
            }
            Spacer(minLength: 6)
            if entry.binary {
                Text("binary")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.terminalMuted)
            } else {
                HStack(spacing: 5) {
                    Text("+\(entry.additions)").foregroundStyle(ToolrollTheme.terminalGreen)
                    Text("−\(entry.deletions)").foregroundStyle(ToolrollTheme.terminalRed)
                }
                .font(.caption.monospacedDigit().weight(.semibold))
            }
            if tappable {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.terminalMuted)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(ToolrollTheme.subtleFill, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
    }

    // MARK: - Sticky Footer (`Pause`/`Resume` + `Stop` + `Steer`)

    private func liveControlBar(inline: Bool, short: Bool) -> some View {
        VStack(alignment: .leading, spacing: short ? 2 : 8) {
            let feedback = steerFeedback ?? controlFeedback
            let explain = !capabilities.canSteer && !steerDraft.isEmpty
            if feedback != nil || explain {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        if let feedback {
                            Label(feedback.text, systemImage: feedback.isError ? "exclamationmark.circle" : "checkmark.circle.fill")
                                .foregroundStyle(feedback.isError ? ToolrollTheme.terminalRed : ToolrollTheme.terminalGreen)
                        }
                        if explain {
                            Text(steer?.reason ?? "This attempt doesn't take steering notes while running.")
                                .foregroundStyle(ToolrollTheme.terminalMuted)
                        }
                    }
                    .font(.caption).frame(maxWidth: .infinity, alignment: .leading)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: short ? 32 : 64).fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
            }
            let layout = inline ? AnyLayout(HStackLayout(spacing: 8)) : AnyLayout(VStackLayout(spacing: 8))
            layout { controls(inline: inline) }
                .padding(.horizontal, 14)
                .dynamicTypeSize(...(short ? DynamicTypeSize.xLarge : .accessibility5))
                .layoutPriority(1)
        }
        .padding(.vertical, compact ? 2 : 8)
        .background(ToolrollTheme.terminalSurface)
    }

    @ViewBuilder private func controls(inline: Bool) -> some View {
        if canControl {
            HStack(spacing: 8) {
                if capabilities.pause {
                    Button { Task { await togglePause() } } label: {
                        Label(isPaused ? "Resume" : "Pause", systemImage: isPaused ? "play.fill" : "pause.fill")
                    }
                    .buttonStyle(ThemeButtonStyle(expand: !inline, busy: pauseInFlight))
                    .disabled(pauseInFlight || !appState.canRunActions)
                }

                if appState.supportsWorkV2 && capabilities.stopRun != nil && !stopRequested {
                    Button { stopTarget = capabilities.stopRun } label: { Label(steer?.stopLabel ?? "Stop", systemImage: "stop.fill") }
                        .buttonStyle(ThemeButtonStyle(.stop, expand: !inline, busy: stopInFlight))
                        .disabled(stopInFlight || !appState.canRunActions)
                }
            }
            .labelStyle(LiveControlLabel(compact: inline || typeSize.isAccessibilitySize))
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .fixedSize(horizontal: inline, vertical: true)
        }

        let watching = appState.supportsWorkV2 && live
        if watching || !steerDraft.isEmpty {
            if capabilities.canSteer || !steerDraft.isEmpty {
                let steerFailed = steerFeedback?.isError == true
                let sendDisabled = !watching || !capabilities.canSteer || steerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || steerInFlight || !appState.canRunActions
                InlineComposer(text: $steerDraft, prompt: "Guide this agent…",
                               action: steerFailed ? "Retry steering note" : "Send steering note",
                               busy: steerInFlight, enabled: !sendDisabled, liveWatch: true) {
                    Task { await sendSteer() }
                }
                .onChange(of: steerDraft) { _, words in
                    if !words.isEmpty || steerFeedback?.isError == true { steerFeedback = nil }
                }
            }
        }
    }

    private struct LiveControlLabel: LabelStyle {
        let compact: Bool
        func makeBody(configuration: Configuration) -> some View {
            if compact { Label(configuration).labelStyle(.iconOnly) }
            else { Label(configuration).labelStyle(.titleAndIcon).lineLimit(1) }
        }
    }

    // MARK: - Actions

    private func togglePause() async {
        guard capabilities.pause, canControl, appState.canRunActions, !pauseInFlight else { return }
        pauseInFlight = true
        controlFeedback = nil
        steerFeedback = nil
        defer { pauseInFlight = false }
        do {
            if isPaused {
                _ = try await appState.resumeLiveTask(taskId: taskId, run: run)
                isPaused = false
                controlFeedback = ("Resumed run #\(run).", false)
            } else {
                _ = try await appState.pauseTask(taskId: taskId, run: run)
                isPaused = true
                controlFeedback = ("Paused run #\(run).", false)
            }
        } catch {
            controlFeedback = (loadFailureMessage(error), true)
        }
    }

    private func sendSteer() async {
        let original = steerDraft
        let note = original.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !note.isEmpty, !steerInFlight, phase == .watching, appState.supportsWorkV2,
              capabilities.canSteer, appState.canRunActions else { return }
        steerInFlight = true
        controlFeedback = nil
        steerFeedback = nil
        defer { steerInFlight = false }
        do {
            _ = try await appState.steerTask(taskId: taskId, run: run, note: note, typed: true)
            guard steerDraft.utf8.elementsEqual(original.utf8) else { return }
            steerDraft = ""
            steerFeedback = (appState.usesDemoData ? "Demo note recorded." : "Sent to your Mac", false)
        } catch {
            steerFeedback = ((error as? CompanionRPCError)?.message ?? loadFailureMessage(error), true)
        }
    }

    private func requestStop(_ run: Int) async {
        guard capabilities.stopRun == run, canControl, appState.canRunActions, !stopInFlight else { return }
        stopInFlight = true
        controlFeedback = nil
        steerFeedback = nil
        defer { stopInFlight = false }
        do {
            _ = try await appState.stopTask(taskId: taskId, run: run)
            stopRequested = true
            controlFeedback = ("Stop requested for run #\(run). Waiting for the agent to settle.", false)
        } catch {
            controlFeedback = (loadFailureMessage(error), true)
        }
    }

    // MARK: - Subheader

    private var streamSubheader: some View {
        VStack(alignment: .leading, spacing: 5) {
            if !compact {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.terminalInk)
                    .lineLimit(typeSize.isAccessibilitySize ? 1 : 2)
            }
            if !compact, live, let overlap = tile?.fileOverlap {
                Text(verbatim: overlap).font(.footnote).foregroundStyle(ToolrollTheme.terminalMuted).lineLimit(2)
            }
            HStack(spacing: 6) {
                switch phase {
                case .connecting:
                    ProgressView().controlSize(.mini)
                    Text("Connecting to run #\(run)…")
                case .watching:
                    if isPaused {
                        Image(systemName: "pause.circle.fill")
                            .font(.caption)
                            .foregroundStyle(ToolrollTheme.terminalMuted)
                        Text("Run #\(run) paused")
                            .foregroundStyle(ToolrollTheme.terminalMuted)
                    } else if !blocks.isEmpty {
                        Text(verbatim: newestActivity)
                            .lineLimit(1)
                            .textSelection(.enabled)
                    }
                case .finished:
                    if let waitingForWorker {
                        Text(verbatim: waitingForWorker).fixedSize(horizontal: false, vertical: true)
                    } else {
                        Label("Run #\(run) finished", systemImage: "stop.circle")
                    }
                case .failed(let message):
                    if segment != .activity || !blocks.isEmpty {
                        Text(verbatim: message).lineLimit(2)
                            .foregroundStyle(ToolrollTheme.terminalRed)
                    }
                    Spacer()
                    Button("Retry") { watchGeneration += 1 }
                        .fixedSize()
                        .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.terminalInk)
                }
            }
            .font(.caption)
            .foregroundStyle(ToolrollTheme.terminalMuted)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, compact ? 2 : 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.terminalSurface)
    }

    // MARK: - Stream Loops

    private func watch(combined: Bool) async {
        phase = .connecting
        do {
            try Task.checkCancellation()
            if combined {
                let opened = try await appState.openWatchAll(run: run)
                try Task.checkCancellation()
                streamBuffer.replace(main: opened.main, sub: opened.sub)
                phase = opened.live && tile?.endedAt == nil ? .watching : .finished
                for try await tagged in opened.stream {
                    try Task.checkCancellation()
                    streamBuffer.append(tagged.record, file: tagged.file)
                }
            } else {
                let opened = try await appState.openWatch(run: run, file: .main)
                try Task.checkCancellation()
                streamBuffer.replace(main: opened.records)
                phase = opened.live && tile?.endedAt == nil ? .watching : .finished
                for try await record in opened.stream {
                    try Task.checkCancellation()
                    streamBuffer.append(record, file: .main)
                }
            }
            try Task.checkCancellation()
            var announceEnd = false
            streamBuffer.finish { announceEnd = true }
            guard phase != .finished else { return }
            phase = .finished
            await appState.loadSteps(taskId, quiet: true)
            if announceEnd, !Task.isCancelled {
                AccessibilityNotification.Announcement(waitingForWorker ?? "The run finished").post()
            }
        } catch {
            guard !Task.isCancelled else { return }
            streamBuffer.flush()
            if error is CancellationError || scenePhase != .active || !appState.isActive {
                phase = .connecting
            } else {
                phase = .failed(loadFailureMessage(error))
            }
        }
    }

    private func watchSubagents() async {
        do {
            try Task.checkCancellation()
            let opened = try await appState.openWatch(run: run, file: .sub)
            try Task.checkCancellation()
            streamBuffer.replace(sub: opened.records)
            for try await record in opened.stream {
                try Task.checkCancellation()
                streamBuffer.append(record, file: .sub)
            }
        } catch {
            // Older Macs or runs without subagents silently omit helpers.
        }
    }

    private static func announce(_ record: LiveRecord) {
        let words: String?
        switch record.kind {
        case .done where record.ok == false: words = "A step failed"
        case .over: words = "The run finished"
        case .child: words = "A helper agent started"
        default: words = nil
        }
        if let words { AccessibilityNotification.Announcement(words).post() }
    }
}

// MARK: - Supporting Models & Subviews

private typealias CommandBlock = LiveWatchCommandBlock
private typealias NoteBlock = LiveWatchNoteBlock

private struct TerminalCommandCard: View, Equatable {
    let block: CommandBlock
    let moving: Bool
    let live: Bool
    @State private var expanded = false
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.block == rhs.block && lhs.moving == rhs.moving && lhs.live == rhs.live
    }

    private static let previewLimit = 4

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("TerminalCommandCard")
            #endif
        }()
        let truncated = !expanded && block.lines.count > Self.previewLimit
        let visibleLines = truncated ? Array(block.lines.prefix(3)) : block.lines
        let hiddenCount = block.lines.count - visibleLines.count

        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(prefix)
                    .font(.caption.monospaced().weight(.bold))
                    .foregroundStyle(ToolrollTheme.terminalBlue)
                Text(verbatim: block.target.isEmpty ? block.kind : block.target)
                    .font(.caption.monospaced().weight(.medium))
                    .foregroundStyle(ToolrollTheme.terminalInk)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                statusBadge
            }

            if !visibleLines.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(Array(visibleLines.enumerated()), id: \.offset) { _, line in
                        Text(line)
                            .font(.caption.monospaced())
                            .foregroundStyle(ToolrollTheme.terminalMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if block.lines.count > Self.previewLimit {
                        Button {
                            withAnimation(ToolrollMotion.quick(reduceMotion: reduceMotion)) { expanded.toggle() }
                        } label: {
                            Text(expanded ? "Hide output" : "Show \(hiddenCount) more \(hiddenCount == 1 ? "line" : "lines")")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(appearance.tintText)
                                .frame(minHeight: 44)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.subtleFill, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
    }

    private var prefix: String {
        switch block.kind.lowercased() {
        case "command", "shell", "bash": return "$"
        default: return block.target.isEmpty ? "" : block.kind
        }
    }

    @ViewBuilder
    private var statusBadge: some View {
        switch block.status {
        case .running where block.once: EmptyView()
        case .stopped,
             .running where !live:
            Image(systemName: "stop.circle").accessibilityLabel("Stopped")
        case .running:
            if moving { ProgressView().controlSize(.mini) } else { Image(systemName: "pause.circle") }
        case .passed:
            Image(systemName: "checkmark")
                .font(.caption2.weight(.bold))
                .foregroundStyle(ToolrollTheme.terminalGreen)
        case .failed:
            Image(systemName: "xmark")
                .font(.caption2.weight(.bold))
                .foregroundStyle(ToolrollTheme.terminalRed)
        }
    }
}

private struct TerminalNoteRow: View, Equatable {
    let note: NoteBlock

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.note == rhs.note
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if note.tone == .done {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.terminalGreen)
            } else if note.tone == .failed {
                Image(systemName: "xmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.terminalRed)
            }
            VStack(alignment: .leading, spacing: 2) {
                if let author = note.author {
                    Text(verbatim: author).font(.caption.weight(.semibold))
                }
                Text(verbatim: note.text)
                    .font(.subheadline)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(color)
        }
        .padding(.horizontal, 2)
        .accessibilityElement(children: .combine)
    }

    private var color: Color {
        switch note.tone {
        case .done: return ToolrollTheme.terminalGreen
        case .failed: return ToolrollTheme.terminalRed
        case .muted: return ToolrollTheme.terminalMuted
        case .plain: return ToolrollTheme.terminalInk
        }
    }
}
