import Observation
import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct RequestCommands: View {
    let appState: CompanionAppState
    let need: NeedRow
    var beforeAction: () -> Void = {}
    var failed: ((String) -> Void)?

    private func perform(_ action: @escaping @MainActor () async throws -> String?) {
        let scope = appState.canvasSession
        beforeAction()
        Task {
            guard scope == appState.canvasSession else { return }
            let message: String?
            do { message = try await action() }
            catch is CancellationError { return }
            catch { message = (error as? ApprovalLocalRefusal)?.message ?? loadFailureMessage(error) }
            guard let message, scope == appState.canvasSession else { return }
            if let failed { failed(message) } else { appState.notice = message }
        }
    }

    var body: some View {
        if let task = need.restoreTask, appState.canRunActions {
            Button("Restore task", systemImage: "arrow.uturn.backward") {
                perform {
                    try await appState.fileTask(task, stamp: need.familyStamp, operation: .restore)
                    return nil
                }
            }
        }
        if flowCardRef(need.action?.href ?? need.href) != nil {
            Button("Open", systemImage: "arrow.up.right.square") {
                perform { await appState.openFlowDecision(need) }
            }
        }
        if need.id.hasPrefix("harness-problem:"), appState.canRunActions {
            Button("Dismiss", systemImage: "checkmark") {
                perform {
                    let result = await appState.dismissHarnessProblem(needId: need.id)
                    return result.ok ? nil : result.message
                }
            }
        }
    }
}

struct TaskCommands: View {
    let appState: CompanionAppState
    let row: WorkRow
    let steps: StepCards?
    let liveTile: LiveFleetTile?
    let onOpen: () -> Void
    let onWatchLive: (Int) -> Void
    let stop: (Int) -> Void
    let failed: (String, String) -> Void
    var beforeControl: () -> Void = {}

    private var activeRunId: Int? {
        if let expected = row.threadRun {
            if let run = liveTile?.runId, run == expected { return run }
            if let run = steps?.liveRun, run == expected { return run }
            return nil
        }
        if let run = liveTile?.runId, run > 0 { return run }
        if let run = steps?.liveRun { return run }
        return nil
    }

    private func controls(_ run: Int) -> LiveControls {
        if let steps, steps.liveRun == run {
            return LiveControls(run: run, steer: steps.steer)
        }
        return LiveControls(run: run, pause: liveTile?.pause, canSteer: liveTile?.canSteer, stopRun: liveTile?.stopRun)
    }

    private var isPaused: Bool {
        liveTile?.isPaused == true || row.status.token.contains("paused")
    }

    var body: some View {
        if let runId = activeRunId, !appState.isOffline {
            Button("Watch live", systemImage: "waveform.path.ecg") { onWatchLive(runId) }
        }
        if let runId = activeRunId, row.kind == .running || liveTile?.isActive == true, appState.canRunActions,
           controls(runId).pause {
            let resuming = isPaused
            Button(resuming ? "Resume" : "Pause", systemImage: resuming ? "play.fill" : "pause.fill") {
                let scope = appState.canvasSession
                beforeControl()
                Task {
                    guard scope == appState.canvasSession else { return }
                    do {
                        if resuming {
                            _ = try await appState.resumeLiveTask(taskId: row.id, run: runId)
                        } else {
                            _ = try await appState.pauseTask(taskId: row.id, run: runId)
                        }
                    } catch {
                        guard scope == appState.canvasSession else { return }
                        failed(resuming ? "Couldn't resume" : "Couldn't pause", loadFailureMessage(error))
                    }
                }
            }
        }
        if let runId = activeRunId, appState.canRunActions,
           let target = controls(runId).stopRun {
            Button(target == runId ? "Stop" : "Stop this attempt", systemImage: "stop.fill", role: .destructive) { stop(target) }
        }
        Button("Open", systemImage: "arrow.up.right.square", action: onOpen)
    }
}

struct HoldToSelect: ViewModifier {
    let app: CompanionAppState
    let enabled: Bool
    let select: () -> Void

    func body(content: Content) -> some View {
        content.contentShape(Rectangle()).simultaneousGesture(
            LongPressGesture(minimumDuration: 0.4).onEnded { _ in
                guard enabled, app.canSelectThreads else { return }
                select()
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        )
    }
}

enum ThreadTarget {
    case task(WorkRow)
    case request(NeedRow)
    case direct(String, archivable: Bool)

    var id: String {
        switch self {
        case .task(let row): "task:" + row.id
        case .request(let need): need.listKey
        case .direct(let id, _): "direct:" + id
        }
    }

    func item(demo: Bool) -> ArchiveItem? {
        if case .direct(_, false) = self { return nil }
        if case .task(let row) = self, !demo {
            guard row.archived == nil, let stamp = row.familyStamp, !stamp.isEmpty else { return nil }
            return .task(row.id, stamp: stamp)
        }
        return .list(id)
    }
}

// Rows depend on entering edit mode. Only the list binding and bars need each changed set of IDs.
@MainActor @Observable
final class ThreadPicker {
    private(set) var active = false
    var value = ThreadSelection() {
        didSet { if active != value.active { active = value.active } }
    }

    func enter(_ id: String? = nil) { value.enter(id) }
}

struct ThreadList<Rows: View>: View {
    let picker: ThreadPicker
    @ViewBuilder let rows: () -> Rows

    var body: some View {
        let ids = Binding(get: { picker.value.ids }, set: { picker.value.selectAll($0) })
        List(selection: picker.active ? ids : nil, content: rows)
    }
}

struct ThreadSelectionBars: ViewModifier {
    let app: CompanionAppState
    let picker: ThreadPicker
    private var selection: ThreadSelection {
        get { picker.value }
        nonmutating set { picker.value = newValue }
    }
    let title: String
    let targets: [ThreadTarget]
    var showsTitle = true
    var keyboardVisible = false
    /// The filter on show: another one ends the selection.
    var place = ""
    var started: () -> Void = {}
    @State private var editMode: EditMode = .inactive
    @State private var deleting: ThreadTarget?
    @State private var stopping: (row: WorkRow, run: Int)?
    @State private var watching: WorkInboxView.LiveWatchTarget?
    @State private var failure: String?
    @State private var actionScope: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View { dialogs(bars(content)) }

    private func bars(_ content: Content) -> some View {
        let items = targets.compactMap { $0.item(demo: app.usesDemoData) }
        let visible = Set(items.map(\.id))
        let count = selection.ids.count
        let all = !visible.isEmpty && selection.ids == visible
        return content
            .environment(\.editMode, $editMode)
            .phoneTitle(selection.active ? (count == 0 ? "Select threads" : "\(count) selected") : title,
                        shown: showsTitle || selection.active)
            .toolbar(selection.active || keyboardVisible ? .hidden : .automatic, for: .tabBar)
            .toolbar {
                if selection.active {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Cancel") { selection.end() }.keyboardShortcut(.cancelAction)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(all ? "Deselect All" : "Select All") {
                            selection.selectAll(all ? [] : visible)
                        }.disabled(visible.isEmpty)
                    }
                    ToolbarItemGroup(placement: .bottomBar) {
                        Button {
                            var remaining = selection.ids
                            let chosen = items.filter { remaining.remove($0.id) != nil }
                            selection.end()
                            app.archiveThreads(chosen)
                        } label: {
                            Text("Archive (\(count))")
                                .monospacedDigit()
                                .contentTransition(reduceMotion || app.scrollGate.isScrolling ? .identity : .numericText(value: Double(count)))
                                .animation(ToolrollMotion.fast(reduceMotion: reduceMotion || app.scrollGate.isScrolling), value: count)
                        }
                        .disabled(!selection.canArchive || !app.canSelectThreads)
                        Spacer()
                        if count == 1, let target = targets.first(where: { selection.ids.contains($0.id) }) {
                            Menu("More", systemImage: "ellipsis") { commands(target) }
                        }
                    }
                }
            }
            // Not as selecting starts: the rows it can pick are only listed from the next update.
            .onChange(of: visible) { selection.prune(visible) }
            .onChange(of: selection.active) {
                withAnimation(ToolrollMotion.quick(reduceMotion: reduceMotion || app.scrollGate.isScrolling)) {
                    editMode = selection.active ? .active : .inactive
                }
                if selection.active { started() }
            }
            .onChange(of: place) { selection.end() }
            .onChange(of: app.leadChat.tab) { selection.end() }
            .onChange(of: app.workProject?.id) { selection.end() }
            .onChange(of: app.canvasSession) { selection.end(); deleting = nil; stopping = nil; watching = nil; failure = nil }
            .onChange(of: app.canSelectThreads) { if !app.canSelectThreads { selection.end() } }
            .onDisappear { selection.end() }
    }

    private func dialogs(_ content: some View) -> some View {
        content
            .alert(deleteTitle, isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { target in
                Button("Delete", role: .destructive) {
                    perform {
                        switch target {
                        case .task(let row): try await app.fileTask(row.id, stamp: row.familyStamp, operation: .delete)
                        case .request(let need): try await app.setListItem(need.listKey, to: .deleted)
                        case .direct: break
                        }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: { target in
                if case .task = target {
                    Text("Moves all versions to Archived for everyone. You can restore the task there.")
                } else {
                    Text("Removes this request from your list. It stays unanswered and can be restored from Archived.")
                }
            }
            .confirmationDialog("Stop this task?", isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }),
                                titleVisibility: .visible, presenting: stopping) { target in
                Button("Stop task", role: .destructive) {
                    perform { _ = try await app.stopTask(taskId: target.row.id, run: target.run) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { target in Text(target.row.title) }
            .alert("Couldn’t change this item", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(failure ?? "") }
            .cancelAlertOnPresentation(watching != nil)
            .fullScreenCover(item: $watching) { target in
                LiveWatchView(appState: app, taskId: target.taskId, run: target.run, title: target.title)
            }
    }

    private var deleteTitle: String {
        switch deleting {
        case .task(let row): "Delete “\(row.title)”?"
        case .request(let need): "Delete “\(need.title)”?"
        default: "Delete?"
        }
    }

    @ViewBuilder private func commands(_ target: ThreadTarget) -> some View {
        switch target {
        case .direct(let id, _):
            Button("Open", systemImage: "arrow.up.right.square") {
                selection.end()
                app.leadChat.openThread(.direct(id), from: .threads)
            }
        case .task(let row):
            TaskCommands(appState: app, row: row, steps: app.steps(row.id).value, liveTile: app.liveTile(for: row.id),
                         onOpen: {
                selection.end()
                app.leadChat.openThread(.route(.task(row.id)), from: app.leadChat.tab)
            }, onWatchLive: { run in
                selection.end()
                watching = .init(taskId: row.id, run: run, title: row.title)
            }, stop: { run in
                actionScope = app.canvasSession
                selection.end()
                stopping = (row, run)
            }, failed: { _, message in failure = message }, beforeControl: { selection.end() })
            filing(target, link: app.handoffURL(task: row.id))
        case .request(let need):
            RequestCommands(appState: app, need: need, beforeAction: { selection.end() }, failed: { failure = $0 })
            filing(target, link: app.listURL(need.href))
        }
    }

    @ViewBuilder private func filing(_ target: ThreadTarget, link: URL?) -> some View {
        let pinned = app.lists[target.id] == .pinned
        Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
            actionScope = app.canvasSession
            selection.end()
            perform { try await app.setListItem(target.id, to: pinned ? .normal : .pinned) }
        }
        if let link {
            Button("Copy link", systemImage: "link") { UIPasteboard.general.url = link }
        }
        Divider()
        Button("Delete", systemImage: "trash", role: .destructive) {
            actionScope = app.canvasSession
            selection.end()
            deleting = target
        }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        let scope = actionScope
        Task {
            guard scope == app.canvasSession, app.canRunActions, app.lockState == .open else { return }
            do { try await action() }
            catch is CancellationError {}
            catch {
                if scope == app.canvasSession { failure = (error as? CompanionRPCError)?.message ?? loadFailureMessage(error) }
            }
        }
    }
}

struct ArchiveFeedback: ViewModifier {
    let app: CompanionAppState

    func body(content: Content) -> some View {
        let scope = app.canvasSession
        let project = app.workProject?.id
        let result = app.archiveFailure
        let title = "Couldn’t archive \(result?.failed.count ?? 0) of \(result?.items.count ?? 0)"
        content.alert(title, isPresented: Binding(get: { app.archiveFailure != nil }, set: { if !$0 { app.archiveFailure = nil } }),
                      presenting: result) { batch in
            Button("Try again") {
                if scope == app.canvasSession, project == app.workProject?.id { app.archiveThreads(batch.failed) }
            }.disabled(!app.canSelectThreads)
            Button("OK", role: .cancel) {}
        } message: { batch in
            Text(batch.reasons.joined(separator: "\n"))
        }
    }
}
