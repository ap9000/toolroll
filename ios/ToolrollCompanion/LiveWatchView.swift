import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// Watches a running build in a 2-segment sheet (`Activity` | `Changes`):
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
    @State private var records: [Entry] = []
    @State private var subRecords: [Entry] = []
    @State private var expandedHelpers: Set<Int> = []
    @State private var phase: Phase = .connecting
    @State private var watchGeneration = 0
    @State private var nextId = 0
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
        case changes

        var id: String { rawValue }
        var title: String {
            switch self {
            case .activity: return "Activity"
            case .changes: return "Changes"
            }
        }
    }

    struct Entry: Identifiable {
        let id: Int
        let record: LiveRecord
    }

    enum Phase: Equatable {
        case connecting
        case watching
        case finished
        case failed(String)
    }

    private static let keep = 500

    private var liveDiff: Loadable<LiveRunDiff> {
        appState.liveRunDiff(run)
    }

    /// Groups consecutive step + output + `done.out` records into crisp terminal blocks, and deduplicates minute stamps.
    private var blocks: [DisplayBlock] {
        Self.buildBlocks(from: records)
    }

    /// Groups `file=sub` records by subagent stream id (`s`) for expandable inline Helpers disclosure rows.
    private var helperGroups: [HelperGroup] {
        Self.buildHelperGroups(from: subRecords)
    }

    private var activeHelperCount: Int {
        helperGroups.filter(\.isActive).count
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                streamSubheader
                segmentPicker
                Divider().overlay(ToolrollTheme.terminalBorder)
                switch segment {
                case .activity:
                    activityContent
                case .changes:
                    changesContent
                }
                if shouldShowControlBar {
                    liveControlBar
                }
            }
            .background(ToolrollTheme.terminalBg.ignoresSafeArea())
            .navigationTitle("Live output")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(ToolrollTheme.terminalBg, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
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
                Text("Pauses this task once the agent acknowledges the stop. Saved work stays on your Mac and other tasks keep running.")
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
            .discardingLinks()
        }
        .interactiveDismissDisabled(steerInFlight)
        .preferredColorScheme(.dark)
    }

    private var shouldShowControlBar: Bool {
        phase == .watching || isPaused || stopRequested || controlFeedback != nil || steerFeedback != nil || !steerDraft.isEmpty
    }

    // MARK: - 2-Segment Picker (`Activity` | `Changes`)

    private var segmentPicker: some View {
        HStack(spacing: 4) {
            ForEach(Segment.allCases) { item in
                let isSelected = segment == item
                Button {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
                        segment = item
                    }
                } label: {
                    HStack(spacing: 6) {
                        Text(item.title)
                        if item == .changes, let count = liveDiff.value?.files.count, count > 0 {
                            Text("\(count)")
                                .font(.caption2.monospacedDigit().weight(.semibold))
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(
                                    Capsule().fill(isSelected ? appearance.onSignal.opacity(0.18) : ToolrollTheme.terminalBg)
                                )
                        }
                    }
                    .font(.subheadline.weight(isSelected ? .semibold : .medium))
                    .foregroundStyle(isSelected ? appearance.onSignal : ToolrollTheme.terminalMuted)
                    .frame(maxWidth: .infinity, minHeight: 34)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(isSelected ? appearance.signal : Color.clear)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .padding(3)
        .background(ToolrollTheme.terminalBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollTheme.terminalBorder, lineWidth: 1)
        )
        .padding(.horizontal, 16)
        .padding(.bottom, 10)
        .background(ToolrollTheme.terminalSurface)
    }

    // MARK: - Activity Segment

    private var activityContent: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if !helperGroups.isEmpty {
                        helpersSection
                    }
                    ForEach(blocks) { block in
                        switch block {
                        case .timestamp(_, let label):
                            Text(label)
                                .font(.caption2.monospaced())
                                .foregroundStyle(ToolrollTheme.terminalMuted)
                                .padding(.top, 4)
                        case .command(let cmd):
                            TerminalCommandCard(block: cmd)
                        case .note(let note):
                            TerminalNoteRow(note: note)
                        }
                    }
                    Text("Closing stops watching only. The agent keeps running on your Mac.")
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.terminalMuted)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.top, 10)
                        .id("end")
                        .onAppear {
                            atBottom = true
                            hasUnseen = false
                        }
                        .onDisappear { atBottom = false }
                }
                .padding(16)
            }
            .background(ToolrollTheme.terminalBg)
            .onChange(of: records.last?.id) { _, _ in
                if atBottom {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { proxy.scrollTo("end", anchor: .bottom) }
                } else {
                    hasUnseen = true
                }
            }
            .overlay(alignment: .bottom) {
                if hasUnseen && !atBottom {
                    Button {
                        hasUnseen = false
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.25)) { proxy.scrollTo("end", anchor: .bottom) }
                    } label: {
                        Label("Jump to latest", systemImage: "arrow.down")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(appearance.onSignal)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 38)
                            .background(appearance.signal, in: Capsule())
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
                    .foregroundStyle(appearance.signalText)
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
                        get: { expandedHelpers.contains(helper.stream) },
                        set: { open in
                            if open { expandedHelpers.insert(helper.stream) } else { expandedHelpers.remove(helper.stream) }
                        }
                    )
                )
            }
        }
        .padding(12)
        .background(ToolrollTheme.terminalSurface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(appearance.signal.opacity(0.28), lineWidth: 1)
        )
    }

    // MARK: - Changes Segment (`run.diff` → `DiffFileView`)

    private var changesContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if let diff = liveDiff.value {
                    HStack(spacing: 8) {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(diff.live ? ToolrollTheme.terminalBlue : ToolrollTheme.terminalGreen)
                                .frame(width: 7, height: 7)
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
                        .foregroundStyle(appearance.onSignal)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(appearance.signal, in: Capsule())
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
                    .font(.caption.monospaced())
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
                HStack(spacing: 8) {
                    Button {
                        Task { await togglePause() }
                    } label: {
                        HStack(spacing: 6) {
                            if pauseInFlight {
                                ProgressView().controlSize(.mini).tint(ToolrollTheme.terminalInk)
                            } else {
                                Image(systemName: isPaused ? "play.fill" : "pause.fill")
                                    .font(.caption.weight(.semibold))
                            }
                            Text(isPaused ? "Resume" : "Pause")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(ToolrollTheme.terminalInk)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 34)
                        .background(ToolrollTheme.terminalBg, in: Capsule())
                        .overlay(Capsule().strokeBorder(ToolrollTheme.terminalBorder, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(pauseInFlight || !appState.canRunActions)

                    if appState.supportsWorkV2 && !stopRequested {
                        Button {
                            showStopConfirm = true
                        } label: {
                            HStack(spacing: 6) {
                                if stopInFlight {
                                    ProgressView().controlSize(.mini).tint(ToolrollTheme.terminalRed)
                                } else {
                                    Image(systemName: "stop.fill")
                                        .font(.caption.weight(.semibold))
                                }
                                Text("Stop")
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(ToolrollTheme.terminalRed)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 34)
                            .background(ToolrollTheme.terminalBg, in: Capsule())
                            .overlay(Capsule().strokeBorder(ToolrollTheme.terminalRed.opacity(0.4), lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(stopInFlight || !appState.canRunActions)
                    }

                    Spacer(minLength: 0)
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
                    HStack(alignment: .bottom, spacing: 8) {
                        TextField("Guide this agent…", text: $steerDraft, axis: .vertical)
                            .lineLimit(1...4)
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.terminalInk)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .background(ToolrollTheme.terminalBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.terminalBorder, lineWidth: 1))
                            .disabled(steerInFlight)
                            .onChange(of: steerDraft) { _, words in
                                if !words.isEmpty || steerFeedback?.isError == true { steerFeedback = nil }
                            }
                        Button {
                            Task { await sendSteer() }
                        } label: {
                            if steerInFlight {
                                ProgressView().controlSize(.small).tint(appearance.onSignal)
                                    .frame(width: 44, height: 44)
                            } else if steerFailed {
                                Text("Retry")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(appearance.onSignal)
                                    .padding(.horizontal, 14)
                                    .frame(minHeight: 44)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.subheadline.weight(.bold))
                                    .foregroundStyle(sendDisabled ? ToolrollTheme.terminalBg : appearance.onSignal)
                                    .frame(width: 44, height: 44)
                            }
                        }
                        .background(
                            sendDisabled ? ToolrollTheme.terminalMuted.opacity(0.4) : appearance.signal,
                            in: Capsule()
                        )
                        .disabled(sendDisabled)
                        .accessibilityLabel(steerFailed ? "Retry steering note" : "Send steering note")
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
            steerFeedback = (appState.usesDemoData ? "Demo note recorded." : "Delivered to run #\(run).", false)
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
                    } else {
                        LivePulseBars(color: ToolrollTheme.terminalBlue, height: 10, animate: true)
                        Text("Streaming run #\(run)")
                            .foregroundStyle(ToolrollTheme.terminalBlue)
                    }
                case .finished:
                    Image(systemName: "checkmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.terminalGreen)
                    Text("Run #\(run) finished")
                        .foregroundStyle(ToolrollTheme.terminalGreen)
                case .failed(let message):
                    Text(message)
                        .foregroundStyle(ToolrollTheme.terminalRed)
                    Spacer()
                    Button("Retry") { watchGeneration += 1 }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.terminalInk)
                }
            }
            .font(.caption.monospaced())
            .foregroundStyle(ToolrollTheme.terminalMuted)
            .accessibilityElement(children: .combine)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.terminalSurface)
    }

    // MARK: - Stream Loops

    private func watch() async {
        phase = .connecting
        do {
            let opened = try await appState.openWatch(run: run, file: .main)
            records = opened.records.map(makeEntry)
            phase = .watching
            for try await record in opened.stream {
                records.append(makeEntry(record))
                if records.count > Self.keep { records.removeFirst(records.count - Self.keep) }
                announce(record)
            }
            if !Task.isCancelled {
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
            records = opened.main.map(makeEntry)
            subRecords = opened.sub.map(makeEntry)
            phase = .watching
            for try await tagged in opened.stream {
                if tagged.file == .sub {
                    subRecords.append(makeEntry(tagged.record))
                    if subRecords.count > Self.keep { subRecords.removeFirst(subRecords.count - Self.keep) }
                } else {
                    records.append(makeEntry(tagged.record))
                    if records.count > Self.keep { records.removeFirst(records.count - Self.keep) }
                    announce(tagged.record)
                }
            }
            if !Task.isCancelled {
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
            subRecords = opened.records.map(makeEntry)
            for try await record in opened.stream {
                subRecords.append(makeEntry(record))
                if subRecords.count > Self.keep { subRecords.removeFirst(subRecords.count - Self.keep) }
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

    private func makeEntry(_ record: LiveRecord) -> Entry {
        defer { nextId += 1 }
        return Entry(id: nextId, record: record)
    }

    // MARK: - Record Block Builders

    private static func noteText(for record: LiveRecord) -> String {
        switch record.kind {
        case .say, .you: return (record.text ?? []).joined(separator: "\n")
        case .open, .start: return "Session started"
        case .cut: return record.dropped.map { "\($0) lines skipped to keep up" } ?? "Some lines were skipped"
        case .cap: return "Output limit reached; later lines aren't shown"
        case .child: return record.desc ?? "A helper agent started"
        case .end: return "A helper agent finished"
        case .over: return "The run finished"
        default: return ""
        }
    }

    private static func noteTone(for record: LiveRecord) -> NoteTone {
        switch record.kind {
        case .over, .end: return .done
        case .cut, .cap: return .muted
        default: return .plain
        }
    }

    /// Groups records into terminal blocks, preserving `done.out` command output lines.
    private static func buildBlocks(from records: [Entry]) -> [DisplayBlock] {
        var result: [DisplayBlock] = []
        var activeStep: CommandBlock?
        var lastMinute: String?

        func flushStep() {
            if let step = activeStep {
                result.append(.command(step))
                activeStep = nil
            }
        }

        func minuteStamp(for iso: String?) -> String? {
            guard let date = RelativeTime.date(iso) else { return nil }
            let formatted = date.formatted(date: .omitted, time: .shortened)
            if formatted == lastMinute { return nil }
            lastMinute = formatted
            return formatted
        }

        for entry in records where entry.record.kind != .other {
            let rec = entry.record
            switch rec.kind {
            case .step:
                flushStep()
                if let stamp = minuteStamp(for: rec.at) {
                    result.append(.timestamp(id: "ts-\(entry.id)", label: stamp))
                }
                activeStep = CommandBlock(
                    id: entry.id,
                    stepId: rec.stepId,
                    kind: rec.stepKind ?? "step",
                    target: rec.target ?? "",
                    lines: [],
                    status: .running
                )
            case .say where activeStep != nil:
                let lines = (rec.text ?? []).filter { !$0.isEmpty }
                activeStep?.lines.append(contentsOf: lines)
            case .done:
                let outLines = (rec.out ?? []).filter { !$0.isEmpty }
                let nextStatus: CommandBlock.Status = rec.ok == false ? .failed : .passed
                if var step = activeStep, rec.stepId == nil || step.stepId == nil || step.stepId == rec.stepId {
                    step.lines.append(contentsOf: outLines)
                    step.status = nextStatus
                    result.append(.command(step))
                    activeStep = nil
                } else if let targetId = rec.stepId,
                          let idx = result.lastIndex(where: {
                              if case .command(let cmd) = $0 { return cmd.stepId == targetId }
                              return false
                          }),
                          case .command(var matched) = result[idx] {
                    matched.lines.append(contentsOf: outLines)
                    matched.status = nextStatus
                    result[idx] = .command(matched)
                } else if var step = activeStep {
                    step.lines.append(contentsOf: outLines)
                    step.status = nextStatus
                    result.append(.command(step))
                    activeStep = nil
                } else {
                    if let stamp = minuteStamp(for: rec.at) {
                        result.append(.timestamp(id: "ts-\(entry.id)", label: stamp))
                    }
                    let summary = outLines.isEmpty
                        ? (rec.ok == false ? "Step failed" : "Step finished")
                        : outLines.joined(separator: "\n")
                    result.append(.note(NoteBlock(
                        id: entry.id,
                        text: summary,
                        tone: rec.ok == false ? .failed : .done
                    )))
                }
            default:
                flushStep()
                if let stamp = minuteStamp(for: rec.at) {
                    result.append(.timestamp(id: "ts-\(entry.id)", label: stamp))
                }
                let text = noteText(for: rec)
                if !text.isEmpty {
                    result.append(.note(NoteBlock(id: entry.id, text: text, tone: noteTone(for: rec))))
                }
            }
        }
        flushStep()
        return result
    }

    private static func buildHelperGroups(from subRecords: [Entry]) -> [HelperGroup] {
        var order: [Int] = []
        var byStream: [Int: [Entry]] = [:]
        for entry in subRecords {
            guard let stream = entry.record.stream else { continue }
            if byStream[stream] == nil { order.append(stream) }
            byStream[stream, default: []].append(entry)
        }
        return order.map { stream in
            let entries = byStream[stream] ?? []
            let desc = entries.first(where: { $0.record.kind == .child })?.record.desc ?? "Helper #\(stream)"
            let endRec = entries.last(where: { $0.record.kind == .end })?.record
            let status: CommandBlock.Status
            if let endRec {
                status = endRec.ok == false ? .failed : .passed
            } else {
                status = .running
            }
            let bodyEntries = entries.filter { $0.record.kind != .child && $0.record.kind != .end }
            let blocks = buildBlocks(from: bodyEntries)
            let latestLine = blocks.reversed().compactMap { block -> String? in
                switch block {
                case .command(let cmd):
                    return cmd.target.isEmpty ? cmd.kind : "\(cmd.kind): \(cmd.target)"
                case .note(let note):
                    return note.text
                case .timestamp:
                    return nil
                }
            }.first
            return HelperGroup(
                stream: stream,
                desc: desc,
                status: status,
                latestLine: latestLine,
                blocks: blocks
            )
        }
    }
}

// MARK: - Supporting Models & Subviews

private struct HelperGroup: Identifiable {
    let stream: Int
    let desc: String
    let status: CommandBlock.Status
    let latestLine: String?
    let blocks: [DisplayBlock]

    var id: Int { stream }
    var isActive: Bool { status == .running }
}

private enum DisplayBlock: Identifiable {
    case timestamp(id: String, label: String)
    case command(CommandBlock)
    case note(NoteBlock)

    var id: String {
        switch self {
        case .timestamp(let id, _): return id
        case .command(let cmd): return "cmd-\(cmd.id)"
        case .note(let note): return "note-\(note.id)"
        }
    }
}

private struct CommandBlock {
    let id: Int
    let stepId: String?
    let kind: String
    let target: String
    var lines: [String]
    var status: Status

    enum Status { case running, passed, failed }
}

private enum NoteTone { case plain, done, failed, muted }

private struct NoteBlock {
    let id: Int
    let text: String
    let tone: NoteTone
}

/// Expandable inline helper disclosure row (`file=sub`).
private struct HelperDisclosureRow: View {
    let helper: HelperGroup
    @Binding var isExpanded: Bool
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeOut(duration: 0.16)) { isExpanded.toggle() }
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
                            .font(.caption.monospaced())
                            .foregroundStyle(ToolrollTheme.terminalMuted)
                    } else {
                        ForEach(helper.blocks) { block in
                            switch block {
                            case .timestamp(_, let label):
                                Text(label)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(ToolrollTheme.terminalMuted)
                            case .command(let cmd):
                                TerminalCommandCard(block: cmd)
                            case .note(let note):
                                TerminalNoteRow(note: note)
                            }
                        }
                    }
                }
                .padding(.leading, 10)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(appearance.signal.opacity(0.4))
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
private struct TerminalCommandCard: View {
    let block: CommandBlock
    @State private var expanded = false
    @Environment(\.toolrollAppearance) private var appearance

    private static let previewLimit = 4

    var body: some View {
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
                            withAnimation(.easeOut(duration: 0.14)) { expanded.toggle() }
                        } label: {
                            Text(expanded ? "Hide output" : "Show \(hiddenCount) more \(hiddenCount == 1 ? "line" : "lines")")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(appearance.signalText)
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

private struct TerminalNoteRow: View {
    let note: NoteBlock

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
