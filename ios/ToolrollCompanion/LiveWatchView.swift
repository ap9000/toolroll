import SwiftUI
import ToolrollCompanionCore
import class ToolrollShared.ScrollPauseGate
import ToolrollSharedUI

/// One watch supplies Activity and read-only Output. Changes loads the same run’s diff.
/// - `Activity`: paired command/output blocks (including expandable `done.out` lines), expandable inline Helpers (`file=sub`),
///   deduplicated timestamps, and sticky footer controls (`Pause`/`Resume`, `Stop`, `Steer`).
/// - `Changes`: live in-progress worktree file diffs (`run.diff`) opening into the existing `DiffFileView`.
/// Closing the sheet ends the stream (CANCEL), which stops watching only; the agent keeps running.
struct LiveWatchView: View {
    let appState: CompanionAppState
    let taskId: String
    let run: Int
    let title: String
    var steer: StepSteer? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance

    @State private var segment: Segment = .activity
    @State private var feedBuilder = LiveWatchFeedBuilder()
    @State private var output = WatchOutput()
    @State private var helperBuilder = LiveWatchHelperBuilder()
    @State private var streamBuffer = LiveWatchStreamBuffer()
    @State private var helperVisibility: [Int: Bool] = [:]
    @State private var phase: Phase = .connecting
    @State private var watchGeneration = 0
    @State private var atBottom = true
    @State private var hasUnseen = false
    @State private var wasBackgrounded = false
    @State private var steerDraft = ""
    @State private var steerFeedback: (text: String, isError: Bool)?
    @State private var steerInFlight = false
    @State private var pauseInFlight = false
    @State private var isPaused = false
    @State private var controlFeedback: (text: String, isError: Bool)?
    @State private var showStopConfirm = false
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

    typealias Entry = LiveWatchEntry

    enum Phase: Equatable {
        case connecting
        case watching
        case finished
        case failed(String)
    }

    private static let keep = LiveWatchFeedBuilder.defaultKeep

    private var liveDiff: Loadable<LiveRunDiff> {
        appState.liveRunDiff(run)
    }

    private var currentRunTile: LiveFleetTile? {
        guard let tile = appState.runBox(run).tile,
              CompanionObservedStore.tileMatchesTask(tile, taskId: taskId) else { return nil }
        return tile
    }

    /// Incrementally built command/output blocks with deduplicated minute stamps.
    private var blocks: [DisplayBlock] {
        feedBuilder.blocks
    }

    /// Incrementally grouped `file=sub` helper streams for inline Helpers disclosure rows.
    private var helperGroups: [HelperGroup] {
        helperBuilder.groups
    }

    private var activeHelperCount: Int {
        helperBuilder.activeCount
    }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("LiveWatchView")
            #endif
        }()
        NavigationStack {
            VStack(spacing: 0) {
                streamSubheader
                segmentPicker
                switch segment {
                case .activity:
                    activityContent
                case .output:
                    TerminalOutputView(output: output, phase: phase) {
                        segment = .activity
                    }
                    .id(output.id)
                case .changes:
                    changesContent
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .composerBar(surface: ToolrollTheme.terminalBg) {
                if segment != .output, shouldShowControlBar { liveControlBar }
            }
            .background(ToolrollTheme.terminalBg.ignoresSafeArea())
            .navigationTitle(segment == .output ? "Read-only output" : "Live output")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: DiffRoute.self) { route in
                DiffFileView(appState: appState, route: route)
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .disabled(steerInFlight)
                        .fontWeight(.semibold)
                        .foregroundStyle(ToolrollTheme.terminalInk)
                }
            }
            .confirmationDialog("Stop run #\(run)?", isPresented: $showStopConfirm, titleVisibility: .visible) {
                Button("Stop run", role: .destructive) {
                    Task { await requestStop() }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Stops when the agent confirms. Its work is kept, and other tasks keep running.")
            }
            .task(id: watchGeneration) {
                isPaused = appState.liveTile(for: taskId)?.isPaused == true
                // A current Mac carries the helpers' log on the same watch, leaving room for the Lead tab's.
                if appState.supportsCombinedWatch { await watchAll() } else { await watch() }
            }
            .task(id: "sub-\(watchGeneration)") {
                guard !appState.supportsCombinedWatch else { return }
                await watchSubagents()
            }
            .task(id: "\(segment.rawValue)#\(watchGeneration)") {
                if segment == .changes {
                    await appState.loadLiveRunDiff(runId: run, taskId: taskId)
                }
            }
            .onChange(of: scenePhase) { _, newPhase in
                switch newPhase {
                case .background:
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
            .onAppear { streamBuffer.active = true }
            .onDisappear {
                streamBuffer.active = false
                streamBuffer.queue.clear()
                appState.scrollGate.dropDeferred(key: "live-watch:\(run)")
            }
            .discardingLinks()
        }
        .interactiveDismissDisabled(steerInFlight)
        .preferredColorScheme(appearance.model.value.colorScheme)
    }

    private var shouldShowControlBar: Bool {
        phase == .watching || isPaused || stopRequested || controlFeedback != nil || steerFeedback != nil || !steerDraft.isEmpty
    }

    private var segmentPicker: some View {
        Picker("Run view", selection: $segment) {
            ForEach(Segment.allCases) { item in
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

    private var activityContent: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if let tile = currentRunTile, let steps = tile.planSteps {
                        PlanProgress(steps, agent: ThreadCard.agentName(tile.provider), asking: tile.state == "needs-you",
                                     paused: tile.isPaused || appState.isOffline)
                            .padding(.horizontal, 14).padding(.vertical, 4).card()
                    }
                    if !helperGroups.isEmpty {
                        helpersSection
                    }
                    ForEach(blocks) { block in
                        switch block {
                        case .timestamp(_, let label):
                            Text(label)
                                .font(.caption2)
                                .foregroundStyle(ToolrollTheme.terminalMuted)
                                .padding(.top, 4)
                        case .command(let cmd):
                            TerminalCommandCard(block: cmd)
                                .equatable()
                        case .note(let note):
                            TerminalNoteRow(note: note)
                                .equatable()
                        }
                    }
                    Color.clear.frame(height: 1)
                        .id("end")
                        .onAppear {
                            atBottom = true
                            hasUnseen = false
                        }
                        .onDisappear { atBottom = false }
                }
                .padding(16)
            }
            .scrollPauseGate(appState.scrollGate, surface: "live:\(run)")
            .background(ToolrollTheme.terminalBg)
            .onChange(of: feedBuilder.lastEntryId) { _, _ in
                if atBottom {
                    withAnimation(reduceMotion ? nil : .spring()) { proxy.scrollTo("end", anchor: .bottom) }
                } else {
                    hasUnseen = true
                }
            }
            .overlay(alignment: .bottom) {
                if hasUnseen && !atBottom {
                    Button {
                        hasUnseen = false
                        withAnimation(reduceMotion ? nil : .spring()) { proxy.scrollTo("end", anchor: .bottom) }
                    } label: {
                        Label("Jump to latest", systemImage: "arrow.down")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(appearance.onTint)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 38)
                            .background(appearance.tint, in: Capsule())
                    }
                    .padding(.bottom, 12)
                    .transition(.opacity)
                }
            }
        }
    }

    // MARK: - Expandable Inline Helpers (`file=sub`)

    private var helpersSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "person.2")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(appearance.tintText)
                    .accessibilityHidden(true)
                Text(activeHelperCount > 0 ? "Helpers · \(activeHelperCount) active" : "Helpers · \(helperGroups.count)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.terminalInk)
                Spacer(minLength: 0)
            }
            ForEach(helperGroups) { helper in
                HelperDisclosureRow(
                    helper: helper,
                    isExpanded: Binding(
                        get: { helperVisibility[helper.stream] ?? helper.isActive },
                        set: { helperVisibility[helper.stream] = $0 }
                    )
                )
            }
        }
        .padding(12)
        .background(ToolrollTheme.terminalSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(appearance.tint.opacity(0.28), lineWidth: 1)
        )
    }

    // MARK: - Changes Segment (`run.diff` → `DiffFileView`)

    private var changesContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if let diff = liveDiff.value {
                    HStack(spacing: 8) {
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
                        Spacer(minLength: 4)
                        Button {
                            Task { await appState.loadLiveRunDiff(runId: run, taskId: taskId) }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.terminalInk)
                                .frame(width: 28, height: 28)
                        }
                        .accessibilityLabel("Refresh live diff")
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(ToolrollTheme.terminalSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(ToolrollTheme.terminalBorder, lineWidth: 1)
                    )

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
                            Text("In-progress edits appear here as the agent modifies files in its worktree.")
                                .font(.caption)
                                .foregroundStyle(ToolrollTheme.terminalMuted)
                                .multilineTextAlignment(.center)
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
        .background(ToolrollTheme.terminalSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(ToolrollTheme.terminalBorder, lineWidth: 1)
        )
        .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    // MARK: - Sticky Footer (`Pause`/`Resume` + `Stop` + `Steer`)

    private var liveControlBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            Divider().overlay(ToolrollTheme.terminalBorder)
            if let feedback = steerFeedback ?? controlFeedback {
                HStack(spacing: 6) {
                    Image(systemName: feedback.isError ? "exclamationmark.circle" : "checkmark.circle.fill")
                        .font(.caption)
                    Text(feedback.text)
                        .font(.caption)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(feedback.isError ? ToolrollTheme.terminalRed : ToolrollTheme.terminalGreen)
                .padding(.horizontal, 16)
                .padding(.top, 2)
            }

            // Quick lifecycle controls: Pause/Resume alongside Stop.
            if phase == .watching || isPaused {
                CardActionRow {
                    Button { Task { await togglePause() } } label: {
                        Label(isPaused ? "Resume" : "Pause", systemImage: isPaused ? "play.fill" : "pause.fill")
                    }
                    .buttonStyle(ThemeButtonStyle(busy: pauseInFlight))
                    .disabled(pauseInFlight || !appState.canRunActions)

                    if appState.supportsWorkV2 && !stopRequested {
                        Button { showStopConfirm = true } label: { Label("Stop", systemImage: "stop.fill") }
                            .buttonStyle(ThemeButtonStyle(.stop, busy: stopInFlight))
                            .disabled(stopInFlight || !appState.canRunActions)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.top, controlFeedback == nil && steerFeedback == nil ? 6 : 0)
            }

            let watching = appState.supportsWorkV2 && phase == .watching
            if watching || !steerDraft.isEmpty {
                if steer?.canSteer == false {
                    Text(steer?.reason ?? "This attempt doesn't take steering notes while running.")
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.terminalMuted)
                        .padding(.horizontal, 16)
                        .padding(.bottom, 10)
                }
                if steer?.canSteer != false || !steerDraft.isEmpty {
                    let steerFailed = steerFeedback?.isError == true
                    let sendDisabled = !watching || steer?.canSteer == false || steerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || steerInFlight || !appState.canRunActions
                    InlineComposer(text: $steerDraft, prompt: "Guide this agent…",
                                   action: steerFailed ? "Retry steering note" : "Send steering note",
                                   busy: steerInFlight, enabled: !sendDisabled) {
                        Task { await sendSteer() }
                    }
                    .onChange(of: steerDraft) { _, words in
                        if !words.isEmpty || steerFeedback?.isError == true { steerFeedback = nil }
                    }
                    .padding(.horizontal, 14)
                    .padding(.bottom, 10)
                }
            } else {
                Spacer().frame(height: 6)
            }
        }
        .background(ToolrollTheme.terminalSurface)
    }

    // MARK: - Actions

    private func togglePause() async {
        guard !pauseInFlight else { return }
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
        let note = steerDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !note.isEmpty, !steerInFlight, phase == .watching, appState.supportsWorkV2,
              steer?.canSteer != false, appState.canRunActions else { return }
        steerInFlight = true
        controlFeedback = nil
        steerFeedback = nil
        defer { steerInFlight = false }
        do {
            _ = try await appState.steerTask(taskId: taskId, run: run, note: note)
            steerDraft = ""
            steerFeedback = (appState.usesDemoData ? "Demo note recorded." : "Sent to your Mac", false)
        } catch {
            steerFeedback = ((error as? CompanionRPCError)?.message ?? loadFailureMessage(error), true)
        }
    }

    private func requestStop() async {
        guard !stopInFlight else { return }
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
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ToolrollTheme.terminalInk)
                .lineLimit(2)
            if case .watching = phase, let overlap = currentRunTile?.fileOverlap {
                Text(verbatim: overlap).font(.footnote).foregroundStyle(ToolrollTheme.terminalMuted)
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
                    } else if let line = currentRunTile?.watchLine {
                        Text(verbatim: line)
                            .font(.callout)
                            .textSelection(.enabled)
                    } else {
                        Text("Waiting for the first update")
                    }
                case .finished:
                    Label("Run #\(run) finished", systemImage: "stop.circle")
                case .failed(let message):
                    Text(message)
                        .foregroundStyle(ToolrollTheme.terminalRed)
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
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.terminalSurface)
    }

    // MARK: - Stream Loops

    private func replaceMain(_ window: [LiveRecord]) {
        streamBuffer.queue.clearMain()
        let entries = window.suffix(Self.keep).map { streamBuffer.makeEntry($0) }
        appState.scrollGate.applyImmediately(clearingKey: "live-watch:\(run)") {
            drainBufferedRecords()
            feedBuilder.replace(with: entries)
            output = WatchOutput(window)
        }
    }

    private func replaceSub(_ window: [LiveRecord]) {
        streamBuffer.queue.clearSub()
        let entries = window.suffix(Self.keep).map { streamBuffer.makeEntry($0) }
        appState.scrollGate.applyImmediately(clearingKey: "live-watch:\(run)") {
            drainBufferedRecords()
            helperBuilder.replace(with: entries)
        }
    }

    private func appendMain(_ record: LiveRecord) {
        streamBuffer.queue.appendMain(record)
        if LiveWatchFeedBuilder.recordRequiresImmediateFlush(record) {
            appState.scrollGate.applyImmediately(clearingKey: "live-watch:\(run)") {
                drainBufferedRecords()
            }
        } else {
            scheduleBufferedFlush()
        }
    }

    private func appendSub(_ record: LiveRecord) {
        streamBuffer.queue.appendSub(record)
        if LiveWatchFeedBuilder.recordRequiresImmediateFlush(record) {
            appState.scrollGate.applyImmediately(clearingKey: "live-watch:\(run)") {
                drainBufferedRecords()
            }
        } else {
            scheduleBufferedFlush()
        }
    }

    private func scheduleBufferedFlush() {
        let holdScope = appState.currentScrollScope
        appState.scrollGate.applyOrDefer(key: "live-watch:\(run)", scope: holdScope) {
            drainBufferedRecords()
        }
    }

    private func drainBufferedRecords() {
        guard streamBuffer.active else { return }
        let mainBatch = streamBuffer.queue.takeMainBatch()
        if mainBatch.dropped > 0 {
            feedBuilder.noteSkipped(mainBatch.dropped)
            output.append(LiveRecord(kind: .cut, dropped: mainBatch.dropped))
        }
        if !mainBatch.records.isEmpty {
            let entries = mainBatch.records.map { streamBuffer.makeEntry($0) }
            feedBuilder.append(contentsOf: entries)
            for record in mainBatch.records {
                output.append(record)
                announce(record)
            }
        }
        let subBatch = streamBuffer.queue.takeSubBatch()
        for (stream, dropped) in subBatch.droppedByStream.sorted(by: { $0.key < $1.key }) {
            helperBuilder.noteSkipped(dropped, stream: stream)
        }
        if !subBatch.records.isEmpty {
            let entries = subBatch.records.map { streamBuffer.makeEntry($0) }
            helperBuilder.append(contentsOf: entries)
        }
    }

    private func watch() async {
        phase = .connecting
        do {
            let opened = try await appState.openWatch(run: run, file: .main)
            try Task.checkCancellation()
            replaceMain(opened.records)
            phase = .watching
            for try await record in opened.stream {
                try Task.checkCancellation()
                appendMain(record)
            }
            if !Task.isCancelled {
                appState.scrollGate.applyImmediately(clearingKey: "live-watch:\(run)") {
                    drainBufferedRecords()
                }
                phase = .finished
                AccessibilityNotification.Announcement("This run finished").post()
            }
        } catch is CancellationError {
            // Watching stopped; the run continues on the Mac.
        } catch {
            guard !Task.isCancelled else { return }
            if scenePhase != .active || !appState.isActive {
                phase = .connecting
            } else {
                phase = .failed(loadFailureMessage(error))
            }
        }
    }

    /// The main log and the helpers' on one watch (`watches.v2`).
    private func watchAll() async {
        phase = .connecting
        do {
            let opened = try await appState.openWatchAll(run: run)
            try Task.checkCancellation()
            replaceMain(opened.main)
            replaceSub(opened.sub)
            phase = .watching
            for try await tagged in opened.stream {
                try Task.checkCancellation()
                if tagged.file == .sub {
                    appendSub(tagged.record)
                } else {
                    appendMain(tagged.record)
                }
            }
            if !Task.isCancelled {
                appState.scrollGate.applyImmediately(clearingKey: "live-watch:\(run)") {
                    drainBufferedRecords()
                }
                phase = .finished
                AccessibilityNotification.Announcement("This run finished").post()
            }
        } catch is CancellationError {
            // Watching stopped; the run continues on the Mac.
        } catch {
            guard !Task.isCancelled else { return }
            if scenePhase != .active || !appState.isActive {
                phase = .connecting
            } else {
                phase = .failed(loadFailureMessage(error))
            }
        }
    }

    private func watchSubagents() async {
        do {
            let opened = try await appState.openWatch(run: run, file: .sub)
            try Task.checkCancellation()
            replaceSub(opened.records)
            for try await record in opened.stream {
                try Task.checkCancellation()
                appendSub(record)
            }
        } catch {
            // Older Macs or runs without subagents silently omit helpers.
        }
    }

    private func announce(_ record: LiveRecord) {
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

/// Non-observable bounded queue holding incoming watch records while scrolling so zero SwiftUI state
/// writes occur under a moving finger.
@MainActor
private final class LiveWatchStreamBuffer {
    var active = true
    private var nextId = 0
    var queue = LiveWatchPendingBuffer(limit: LiveWatchFeedBuilder.defaultKeep)

    func makeEntry(_ record: LiveRecord) -> LiveWatchEntry {
        defer { nextId += 1 }
        return LiveWatchEntry(id: nextId, record: record)
    }
}

private typealias HelperGroup = LiveWatchHelperGroup
private typealias DisplayBlock = LiveWatchDisplayBlock
private typealias CommandBlock = LiveWatchCommandBlock
private typealias NoteTone = LiveWatchNoteTone
private typealias NoteBlock = LiveWatchNoteBlock

/// Expandable inline helper disclosure row (`file=sub`).
private struct HelperDisclosureRow: View {
    let helper: HelperGroup
    @Binding var isExpanded: Bool
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(interactionSpring) { isExpanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    statusIcon
                    VStack(alignment: .leading, spacing: 2) {
                        Text(helper.desc)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.terminalInk)
                            .lineLimit(1)
                        if let latest = helper.latestLine, !latest.isEmpty, !isExpanded {
                            Text(latest)
                                .font(.caption2.monospaced())
                                .foregroundStyle(ToolrollTheme.terminalMuted)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.terminalMuted)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(ToolrollTheme.terminalBg, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    if helper.blocks.isEmpty {
                        Text("Waiting for helper steps…")
                            .font(.caption)
                            .foregroundStyle(ToolrollTheme.terminalMuted)
                    } else {
                        ForEach(helper.blocks) { block in
                            switch block {
                            case .timestamp(_, let label):
                                Text(label)
                                    .font(.caption2)
                                    .foregroundStyle(ToolrollTheme.terminalMuted)
                            case .command(let cmd):
                                TerminalCommandCard(block: cmd)
                                    .equatable()
                            case .note(let note):
                                TerminalNoteRow(note: note)
                                    .equatable()
                            }
                        }
                    }
                }
                .padding(.leading, 10)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(appearance.tint.opacity(0.4))
                        .frame(width: 2)
                }
            }
        }
    }

    @ViewBuilder
    private var statusIcon: some View {
        switch helper.status {
        case .running:
            ProgressView().controlSize(.mini)
        case .passed:
            Image(systemName: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(ToolrollTheme.terminalGreen)
        case .failed:
            Image(systemName: "xmark.circle.fill")
                .font(.caption)
                .foregroundStyle(ToolrollTheme.terminalRed)
        }
    }
}

/// Paired terminal block: `$ command` or `edit file` header, expandable `done.out` output lines, and status indicator.
private struct TerminalCommandCard: View, Equatable {
    let block: CommandBlock
    @State private var expanded = false
    @Environment(\.toolrollAppearance) private var appearance

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.block == rhs.block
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
                Text(block.target.isEmpty ? block.kind : block.target)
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
                            withAnimation(interactionSpring) { expanded.toggle() }
                        } label: {
                            Text(expanded ? "Hide output" : "Show \(hiddenCount) more \(hiddenCount == 1 ? "line" : "lines")")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(appearance.tintText)
                                .padding(.top, 2)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.terminalSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(ToolrollTheme.terminalBorder, lineWidth: 1)
        )
    }

    private var prefix: String {
        switch block.kind.lowercased() {
        case "command", "shell", "bash": return "$"
        default: return block.kind
        }
    }

    @ViewBuilder
    private var statusBadge: some View {
        switch block.status {
        case .running:
            ProgressView().controlSize(.mini)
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
            Text(note.text)
                .font(.subheadline)
                .foregroundStyle(color)
                .fixedSize(horizontal: false, vertical: true)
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
