import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI
import UniformTypeIdentifiers

// The iPad (and any regular-width window: full screen, Stage Manager, the wider side of Split View): a sidebar with the
// Work inbox and the Lead threads, and the task, its diff or the conversation beside it. A compact window (Slide Over,
// a narrow split) uses the iPhone's tabs. Every act is the same one the iPhone has; only the layout differs.

/// What the detail column shows.
enum IPadSelection: Hashable {
    case task(String)
    case thread(ChatThread)
    case threads
    case roadmap
    case deck
    case allMacs
}

/// Keyboard commands from the menu bar (iPadOS) or a hardware keyboard, handled by whichever root is on screen.
@MainActor
@Observable
final class AppCommands {
    static let shared = AppCommands()

    enum Command: Equatable {
        case newTask
        case jump
        case refresh
        case settings
        case filter(WorkFilter)
        case lead
        case roadmap
        case allMacs
    }

    private(set) var last: Command?
    private(set) var generation = 0

    func send(_ command: Command) {
        last = command
        generation += 1
    }
}

/// The menu bar's Toolroll commands (shown on iPadOS; on iPhone a hardware keyboard reaches them too).
struct ToolrollCommands: Commands {
    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Task") { AppCommands.shared.send(.newTask) }
                .keyboardShortcut("n", modifiers: .command)
        }
        CommandMenu("Go") {
            Button("Jump to…") { AppCommands.shared.send(.jump) }
                .keyboardShortcut("k", modifiers: .command)
            Divider()
            Button("Needs You") { AppCommands.shared.send(.filter(.needsYou)) }
                .keyboardShortcut("1", modifiers: .command)
            Button("Running") { AppCommands.shared.send(.filter(.running)) }
                .keyboardShortcut("2", modifiers: .command)
            Button("Done") { AppCommands.shared.send(.filter(.done)) }
                .keyboardShortcut("3", modifiers: .command)
            Button("All Work") { AppCommands.shared.send(.filter(.all)) }
                .keyboardShortcut("4", modifiers: .command)
            Divider()
            Button("Lead") { AppCommands.shared.send(.lead) }
                .keyboardShortcut("l", modifiers: [.command, .shift])
            Button("Roadmap") { AppCommands.shared.send(.roadmap) }
                .keyboardShortcut("r", modifiers: [.command, .shift])
            Button("All Macs") { AppCommands.shared.send(.allMacs) }
                .keyboardShortcut("m", modifiers: [.command, .shift])
            Divider()
            Button("Refresh") { AppCommands.shared.send(.refresh) }
                .keyboardShortcut("r", modifiers: .command)
        }
        CommandGroup(replacing: .appSettings) {
            Button("Settings…") { AppCommands.shared.send(.settings) }
                .keyboardShortcut(",", modifiers: .command)
        }
    }
}

@MainActor
private final class DetailHistory {
    static let shared = DetailHistory()
    var paths: [String: [String: [Route]]] = [:]
    var lastTask: [String: String] = [:]

    func prune(_ app: CompanionAppState) {
        let paired = Set(app.macs.map(\.scope))
        paths = paths.filter { paired.contains($0.key) }
        lastTask = lastTask.filter { paired.contains($0.key) }
    }

    func remember(_ path: [Route], task: String, scope: String) {
        lastTask[scope] = task
        let safe = path.prefix { route in
            switch route {
            case .task: true
            case .diff(let file): !file.isLiveRun
            default: false
            }
        }
        paths[scope, default: [:]][task] = safe.isEmpty ? nil : Array(safe)
    }
}

struct IPadRootView: View {
    let appState: CompanionAppState
    @Bindable var chat: LeadChatModel
    @State private var selection: IPadSelection?
    @State private var filter: WorkFilter = .needsYou
    @State private var path: [Route] = []
    @State private var restoration: Task<Void, Never>?
    private let history = DetailHistory.shared
    @State private var sidebarFrame = CGRect.zero
    @State private var detailFrame = CGRect.zero
    @State private var columns: NavigationSplitViewVisibility = .all
    @State private var showSettings = false
    @State private var showNewTask = false
    /// A workflow just started, opened once the New task sheet is gone.
    @State private var startedRun: String?
    @State private var showCanvas = false
    @State private var showBrowser = false
    @State private var showJump = false
    @State private var showScanner = false
    @State private var confirmRemove = false
    @State private var refreshed = 0
    @State private var watchTarget: WorkInboxView.LiveWatchTarget?
    @Bindable private var commands = AppCommands.shared
    @Bindable private var router = SystemRouter.shared

    init(appState: CompanionAppState) {
        self.appState = appState
        chat = appState.leadChat
    }

    var body: some View {
        NavigationSplitView(columnVisibility: $columns) {
            IPadSidebar(
                appState: appState, chat: chat, selection: Binding(get: { selection }, set: { if let next = $0 { router.cancelAlert(); select(next) } }), filter: $filter,
                forYou: {
                    router.cancelAlert()
                    if let scope = appState.chatScope, let task = history.lastTask[scope],
                       appState.inbox(filter.view).value?.rows.contains(where: { $0.id == task }) == true {
                        select(.task(task))
                    } else {
                        restoration?.cancel()
                        restoration = nil
                        filter = .needsYou
                        selection = nil
                        chat.tab = .work
                    }
                },
                newTask: { dismissKeyboard(); showNewTask = true }, canvas: { showCanvas = true }, browser: { showBrowser = true }, settings: { dismissKeyboard(); showSettings = true },
                jump: { showJump = true }, pairAnother: { dismissKeyboard(); showScanner = true }, pairAgain: { dismissKeyboard(); showScanner = true },
                remove: { confirmRemove = true },
                watchLive: { taskId, runId, title in
                    watchTarget = WorkInboxView.LiveWatchTarget(taskId: taskId, run: runId, title: title)
                }
            )
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { sidebarFrame = $0 }
            .onDisappear { sidebarFrame = .zero }
            .navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 440)
            .toolbar(.hidden, for: .navigationBar)
        } detail: {
            detail
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { detailFrame = $0 }
                .environment(\.threadCovered, showSettings || showNewTask || showJump || showScanner || watchTarget != nil
                    || showCanvas || showBrowser || detailFrame.isEmpty
                    || (columns != .detailOnly && sidebarFrame.intersection(detailFrame).width > 1))
        }
        .navigationSplitViewStyle(.balanced)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .sheet(isPresented: $showSettings) { SettingsView(appState: appState) }
        .sheet(isPresented: $showNewTask, onDismiss: {
            guard let href = startedRun else { return }
            startedRun = nil
            Task { if let error = await appState.openFlowDecision(href: href) { appState.notice = error } }
        }) {
            NewTaskView(appState: appState) { made in
                if let task = made.task { select(.task(task)) } else { startedRun = made.flowHref }
                Task { await appState.loadInbox(filter.view, quiet: true) }
            }
        }
        .fullScreenCover(isPresented: $showCanvas) { CanvasHomeView(appState: appState, openProject: nil, openScreen: nil) }
        .fullScreenCover(isPresented: $showBrowser) { BrowserHomeView(appState: appState) }
        .sheet(isPresented: $showJump) {
            JumpView(appState: appState, chat: chat) { target in
                showJump = false
                switch target {
                case .select(let selection): select(selection)
                case .mac(let id): appState.switchMac(to: id)
                }
            }
        }
        .sheet(isPresented: $showScanner) {
            PairingScannerSheet(deviceName: Binding(get: { appState.deviceName }, set: { appState.deviceName = $0 })) { payload in
                showScanner = false
                appState.startPairing(payload: payload)
            }
        }
        .fullScreenCover(item: $watchTarget) { target in
            LiveWatchView(
                appState: appState,
                taskId: target.taskId,
                run: target.run,
                title: target.title
            )
        }
        .onChange(of: showScanner) { _, shown in appState.presentingSystemUI = shown }
        .confirmationDialog("Remove from this \(CompanionDeviceName.current)?", isPresented: $confirmRemove, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { Task { await appState.unpairThisPhone() } }
        } message: {
            Text("This \(CompanionDeviceName.current) forgets the pairing and its keys. Your Mac already removed it.")
        }
        .onChange(of: commands.generation) { _, _ in router.cancelAlert(); handle(commands.last) }
        .onChange(of: path) { _, routes in
            router.cancelAlert()
            if case .task(let task) = selection, let scope = appState.chatScope, restoration == nil {
                history.remember(routes, task: task, scope: scope)
            }
        }
        .onChange(of: appState.macs.map(\.scope), initial: true) { history.prune(appState) }
        .onDisappear { restoration?.cancel() }
        .onChange(of: appState.isTerminal) {
            if appState.isTerminal {
                restoration?.cancel()
                if let scope = appState.chatScope { history.paths[scope] = nil; history.lastTask[scope] = nil }
                selection = nil
                path = []
            }
        }
        .onChange(of: filter) { router.cancelAlert() }
        .cancelAlertOnPresentation(showSettings || showNewTask || showCanvas || showBrowser || showJump || showScanner || watchTarget != nil)
        .onChange(of: router.generation) { _, _ in takeRoutes() }
        .modifier(ThreadUpdates(appState: appState, chat: chat, sidebar: true))
        .onChange(of: chat.tab, initial: true) { _, tab in
            // Siri's "Ask the lead" and the Lead/Roadmap routes pick the tab on iPhone; here they open the view.
            if tab == .lead, !isThread { select(.thread(chat.thread)) }
            if tab == .threads, selection != .threads { select(.threads) }
            if tab == .work, selection == .threads { selection = nil }
            if tab == .roadmap, selection != .roadmap { select(.roadmap) }
        }
        .onChange(of: chat.thread) { _, thread in
            if isThread { selection = .thread(thread) }
        }
        .onAppear {
            takeRoutes()
            applyDebugScreen()
        }
        .environment(\.openRoute, { route in
            restoration?.cancel()
            restoration = nil
            if case .diff = path.last { path.removeLast() }
            path.append(route)
        })
        .environment(\.replaceTaskRoute, { nextTaskId in
            select(.task(nextTaskId))
        })
        .discardingLinks()
    }

    private var isThread: Bool {
        if case .thread = selection { return true }
        return false
    }

    @ViewBuilder
    private var detail: some View {
        switch selection {
        case .threads:
            ThreadsView(app: appState, chat: chat, sidebar: true)
        case .thread:
            // The conversation keeps its own navigation; files dropped on it go into the composer.
            // A readable measure on a wide window; the paper runs edge to edge.
            LeadChatView(appState: appState, chat: chat)
                .frame(maxWidth: 860)
                .frame(maxWidth: .infinity)
                .background(ToolrollTheme.paper.ignoresSafeArea())
                .modifier(ComposerDropTarget(chat: chat, enabled: appState.canRunActions))
        case .task(let id):
            NavigationStack(path: $path) {
                TaskDetailView(appState: appState, taskId: id)
                    .navigationDestination(for: Route.self) { route in
                        switch route {
                        case .task(let other): TaskDetailView(appState: appState, taskId: other)
                        case .diff(let diff): DiffFileView(appState: appState, route: diff)
                        case .terminals(let project):
                            TerminalsListView(store: appState.phoneTerminals, initialProjectName: project)
                        case .taskTerminal(let target):
                            TaskTerminalsView(
                                store: appState.phoneTerminals,
                                taskID: target.taskID,
                                taskTitle: target.taskTitle,
                                projectName: target.projectName,
                                runNumber: target.runNumber,
                                commitShort: target.commitShort,
                                commitFull: target.commitFull,
                                commitIsResult: target.commitIsResult
                            )
                        case .terminalSession(let id, let direction):
                            InteractiveTerminalScreen(store: appState.phoneTerminals, sessionID: id, direction: direction)
                        }
                    }
            }
            .id(id)
        case .allMacs:
            NavigationStack {
                AllMacsView(appState: appState)
            }
        case .roadmap:
            IPadRoadmapView(
                appState: appState,
                onOpenTask: { taskId in router.cancelAlert(); select(.task(taskId)) }
            )
        case .deck:
            NavigationStack {
                DecideDeckView(
                    appState: appState,
                    onOpenTask: { taskId in router.cancelAlert(); select(.task(taskId)) },
                    onOpenFlow: { href in Task { if let error = await appState.openFlowDecision(href: href) { appState.notice = error } } }
                )
            }
        case nil:
            IPadEmptyDetail(appState: appState, reviewNext: {
                if let row = appState.inbox(.needsYou).value?.waitingRows.first { select(.task(row.id), fresh: true) }
                else { select(.deck) }
            }, newTask: { dismissKeyboard(); showNewTask = true })
        }
    }

    private func select(_ next: IPadSelection, fresh: Bool = false) {
        guard !appState.isTerminal else { return }
        restoration?.cancel()
        restoration = nil
        if case .task(let task) = next {
            guard let scope = appState.chatScope else { return }
            let saved = fresh ? [] : history.paths[scope]?[task] ?? []
            history.lastTask[scope] = task
            if fresh { history.paths[scope]?[task] = nil }
            if case .diff(let file) = saved.last {
                let base = Array(saved.dropLast())
                path = base
                restoration = Task {
                    await appState.loadDiff(file.task, quiet: true)
                    guard !Task.isCancelled, appState.chatScope == scope, selection == next, path == base else { return }
                    restoration = nil
                    let read = appState.diff(file.task)
                    guard read.failure == nil, let latest = read.value, latest.run == file.run, latest.current == true,
                          latest.files.contains(where: { $0.file == file.file && $0.path == file.path && !$0.binary }) else {
                        history.remember(base, task: task, scope: scope)
                        return
                    }
                    path = saved
                }
            } else {
                path = saved
            }
        }
        selection = next
        switch next {
        case .threads:
            chat.tab = .threads
        case .thread(let thread):
            if chat.thread != thread { chat.open(thread) }
            chat.tab = .lead
        case .roadmap:
            chat.tab = .roadmap
        case .task, .deck, .allMacs:
            chat.tab = .work
        }
    }

    private func handle(_ command: AppCommands.Command?) {
        switch command {
        case .newTask?:
            if appState.canRunActions || appState.isDemoMode { dismissKeyboard(); showNewTask = true }
        case .jump?: showJump = true
        case .refresh?:
            Task {
                await appState.loadInbox(filter.view)
                if filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
                if filter != .running { await appState.loadInbox(.running, quiet: true) }
                refreshed += 1
            }
            appState.refreshOtherMacs(force: true)
        case .settings?: dismissKeyboard(); showSettings = true
        case .filter(let next)?: filter = next
        case .lead?: select(.thread(chat.thread))
        case .roadmap?: select(.roadmap)
        case .allMacs?: if appState.hasSeveralMacs { select(.allMacs) }
        case nil: break
        }
    }

    /// Widgets, the Live Activity, Siri: the Work routes pick the filter or open the task here.
    private func takeRoutes() {
        let route = router.take {
            switch $0 {
            case .needsYou, .running, .task: return true
            case .alert, .taskAlert, .threads, .direct, .lead, .macTask, .roadmap, .roadmapPendingDraft, .roadmapItem, .macRoadmapItem, .updates, .macUpdates: return false
            }
        }.last
        switch route {
        case .needsYou:
            filter = .needsYou
            columns = .all
            if selection == .allMacs { selection = nil }
        case .running: filter = .running
        case .task(let id): select(.task(id), fresh: true)
        default: break
        }
    }

    private func applyDebugScreen() {
        #if DEBUG
        guard let screen = appState.debugScreen else { return }
        appState.debugScreen = nil
        let parts = screen.split(separator: ":").map(String.init)
        switch parts.first {
        case "task" where parts.count >= 2: select(.task(parts[1]))
        case "lead": select(.thread(.lead))
        case "roadmap": select(.roadmap)
        case "allmacs": select(.allMacs)
        case "jump": showJump = true
        case "settings": showSettings = true
        case "diff" where parts.count >= 3:
            let task = parts[1], file = Int(parts[2]) ?? 0
            select(.task(task))
            Task {
                await appState.loadDiff(task)
                if let diff = appState.diff(task).value, let run = diff.run, let entry = diff.files.first(where: { $0.file == file }) {
                    path = [.diff(DiffRoute(task: task, run: run, file: entry.file, path: entry.path, additions: entry.additions, deletions: entry.deletions))]
                }
            }
        default: break
        }
        #endif
    }
}

// MARK: - Sidebar

private struct IPadSidebar: View {
    let appState: CompanionAppState
    @Bindable var chat: LeadChatModel
    @Binding var selection: IPadSelection?
    @Binding var filter: WorkFilter
    let forYou: () -> Void
    let newTask: () -> Void
    let canvas: () -> Void
    let browser: () -> Void
    let settings: () -> Void
    let jump: () -> Void
    let pairAnother: () -> Void
    let pairAgain: () -> Void
    let remove: () -> Void
    let watchLive: (String, Int, String) -> Void
    @State private var folds = ForYouFolds()
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.toolrollAppearance) private var appearance

    private var page: Loadable<InboxPage> { appState.inbox(filter.view) }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 8) {
                header.padding(.bottom, 4)
                if let notice = appState.notice, appState.isPaired {
                    MacNoticeCard(text: notice) { appState.notice = nil }
                }
                if case .unreachable(let hint) = appState.connection {
                    if appState.isRestartingUpdate { RestartingCard(appState: appState) }
                    else if appState.localNetworkDenied { LocalNetworkCard() }
                    else { OfflineCard(appState: appState, hint: hint, pairAgain: pairAgain) }
                }
                if appState.isTerminal {
                    terminalCard
                } else {
                    primaryDestinations
                    if appState.hasSeveralMacs { allMacsRow }
                    Button {
                        selection = .roadmap
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "rectangle.split.3x1")
                                .font(.subheadline.weight(.medium))
                            Text("Roadmap")
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                            if let total = appState.roadmapBoardState.value?.totalCount, total > 0 {
                                Text("\(total)")
                                    .font(.caption.monospacedDigit())
                                    .opacity(selection == .roadmap ? 0.85 : 0.65)
                            }
                        }
                        .foregroundStyle(selection == .roadmap ? appearance.onTint : ToolrollTheme.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .frame(minHeight: 44)
                        .background(
                            selection == .roadmap ? appearance.tint : ToolrollTheme.surface,
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                        .overlay {
                            if selection != .roadmap {
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(ToolrollTheme.border, lineWidth: 1)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("ipad.sidebar.roadmap")
                    Button {
                        selection = .deck
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "rectangle.stack")
                                .font(.subheadline.weight(.medium))
                            Text("Decisions")
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                        }
                        .foregroundStyle(selection == .deck ? appearance.onTint : ToolrollTheme.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .frame(minHeight: 44)
                        .background(
                            selection == .deck ? appearance.tint : ToolrollTheme.surface,
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                        .overlay {
                            if selection != .deck {
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(ToolrollTheme.border, lineWidth: 1)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("work.openDeck")
                    if appState.approvalsNeedPasskey { ApprovalsNeedPasskeyCard(appState: appState) }
                    if !appState.isOffline {
                        // Newest / Oldest first and Project filter beside the filters (never a row of its own).
                        HStack(spacing: 8) {
                            filterPicker
                            if appState.workProjectChoices.count >= 2 {
                                WorkProjectMenu(project: Binding(get: { appState.workProject }, set: { appState.workProject = $0 }), choices: appState.workProjectChoices)
                            }
                            if sortable { NeedsOrderMenu(order: Binding(get: { appState.needsOrder }, set: { appState.needsOrder = $0 }), compact: true) }
                        }
                        .padding(.vertical, 4)
                    }
                    rows
                    if !chat.recents.isEmpty {
                        SectionLabel("Recent chats").padding(.top, 14)
                        ForEach(chat.recents) { recent in
                            threadRow(recent.thread, title: recent.title, symbol: "text.bubble")
                        }
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 10)
            .padding(.bottom, 24)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .scrollPauseGate(appState.scrollGate, surface: "ipad-sidebar")
        .environment(\.showsStaleData, appState.isOffline || appState.connection == .connecting)
        .onChange(of: appState.chatScope) { _, _ in folds = ForYouFolds() }
        .onChange(of: page.value?.groups?.groups ?? [], initial: true) { _, groups in folds.keep(groups) }
        .refreshable {
            guard !appState.isTerminal else { return }
            await appState.loadInbox(filter.view)
            if filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
            if filter == .needsYou { await appState.loadInbox(.running, quiet: true) }
            await appState.loadWorkProjects()
            await appState.loadLiveFleet(afterAction: true)
            appState.refreshOtherMacs(force: true)
        }
        .task(id: "\(filter.rawValue)#\(appState.refreshTick)#\(appState.isDemoMode)#\(appState.workProject?.id ?? "")") {
            await appState.loadInbox(filter.view, quiet: page.value != nil)
            guard !Task.isCancelled else { return }
            await CompanionRelayClient.$speculative.withValue(true) {
                async let fleet: Void = appState.loadLiveFleet(quiet: true)
                if filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
                if filter == .needsYou {
                    async let running: Void = appState.loadInbox(.running, quiet: true)
                    await appState.loadInbox(.completed, quiet: true)
                    await running
                }
                await fleet
                await prefetch()
            }
        }
        .task(id: "\(appState.refreshTick)#\(appState.isDemoMode)") { await appState.loadWorkProjects() }
        .task(id: "\(filter.rawValue)#\(appState.isDemoMode)#\(appState.workProject?.id ?? "")") {
            // The Mac pushes changes (workspace.events): a timed read runs only while that stream is down.
            while !Task.isCancelled {
                try? await Task.sleep(for: appState.fallbackPoll(legacy: filter == .running ? 5 : 15))
                guard !Task.isCancelled else { return }
                if appState.needsTimedRefresh { await reloadQuietly() }
            }
        }
        .background {
            LiveWorkTickObserver(app: appState) {
                guard appState.canAutoRefresh else { return }
                Task { await reloadQuietly(fromLive: true) }
            }
        }
    }

    /// The lists on show and the running fleet, read again without a loading state.
    private func reloadQuietly(fromLive: Bool = false) async {
        if !fromLive || filter != .needsYou { await appState.loadInbox(filter.view, quiet: true) }
        if !fromLive && filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
        if filter == .needsYou { await appState.loadInbox(.running, quiet: true) }
        await appState.loadLiveFleet(quiet: true)
    }

    private func prefetch() async {
        guard !appState.isOffline else { return }
        let rows = (page.value?.rows ?? []) + (appState.inbox(.running).value?.rows ?? [])
        var seen = Set<String>()
        let ids = rows.filter { ($0.kind.isNeedsYou || $0.kind == .running) && seen.insert($0.id).inserted }
            .prefix(6).map(\.id).filter { appState.steps($0).value == nil }
        let app = appState
        await withTaskGroup(of: Void.self) { group in
            for (index, id) in ids.enumerated() {
                if index >= 2 { await group.next() }
                guard !Task.isCancelled else { break }
                group.addTask { await app.loadSteps(id, quiet: true) }
            }
        }
    }

    // MARK: Header

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                BrandMark(size: 34)
                MacSwitcherMenu(appState: appState, showAllMacs: { selection = .allMacs }, pairAnother: pairAnother) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(macName)
                            .font(.system(size: 17, weight: .semibold))
                            .tracking(-0.2)
                            .foregroundStyle(ToolrollTheme.ink)
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            if appState.isReconnecting {
                                ProgressView().controlSize(.mini).accessibilityHidden(true)
                            } else {
                                Circle().fill(appState.connection.dotColor).frame(width: 7, height: 7).accessibilityHidden(true)
                            }
                            Text(appState.connection.shortStatus(hosted: appState.connectedPath?.kind == .hosted, reconnecting: appState.isReconnecting))
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.muted)
                                .lineLimit(1)
                            if appState.isPaired {
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .accessibilityHidden(true)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                    .hoverEffect(.highlight)
                }
                .buttonStyle(.plain)
                if !canStartWork { tools }
                iconButton("slider.horizontal.3", label: "Settings", hint: "⌘,", action: settings)
            }
            // The one ink act of the sidebar, as on the Mac's console; search and Canvas beside it.
            if canStartWork {
                HStack(spacing: 8) {
                    Button(action: newTask) {
                        Label("New task", systemImage: "square.and.pencil")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(SignalButtonStyle(compact: true))
                    .hoverEffect(.lift)
                    .help("New task (⌘N)")
                    tools
                }
            }
        }
    }

    @ViewBuilder
    private var tools: some View {
        iconButton("magnifyingglass", label: "Jump to", hint: "⌘K", action: jump)
        if !appState.isTerminal {
            iconButton("globe", label: "Browser", hint: nil, action: browser)
            iconButton("square.grid.2x2", label: "Canvas", hint: nil, action: canvas)
        }
    }

    private var macName: String { appState.isDemoMode ? "Demo workspace" : appState.workspaceLabel }

    private var canStartWork: Bool {
        guard !appState.isTerminal, !appState.isOffline else { return false }
        return appState.isDemoMode || appState.macFeatures?.contains(WorkFeature.flag) == true
    }

    private func iconButton(_ symbol: String, label: String, hint: String?, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol) }
            .buttonStyle(RoundIconButtonStyle())
            .hoverEffect(.highlight)
            .accessibilityLabel(label)
            .help(hint.map { "\(label) (\($0))" } ?? label)
    }

    private var allMacsRow: some View {
        let summaries = appState.macSummaries
        return sidebarRow(selected: selection == .allMacs) {
            selection = .allMacs
        } content: {
            Image(systemName: "square.stack").frame(width: 22).foregroundStyle(ToolrollTheme.ink)
            Text("All Macs").font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink)
            Spacer(minLength: 6)
            Text(MacWords.total(summaries)).font(.footnote).foregroundStyle(ToolrollTheme.muted).lineLimit(1)
        }
    }

    // MARK: Filter

    /// Needs you lists two or more: the sort is offered.
    private var sortable: Bool {
        guard filter == .needsYou, let value = page.value else { return false }
        return value.rows.filter { $0.kind.isNeedsYou }.count + value.otherNeeds.count > 1
    }

    @ViewBuilder
    private var filterPicker: some View {
        let options = WorkFilter.allCases.filter { $0 != .archived && ($0 != .queued || filter == .queued) }
        ViewThatFits(in: .horizontal) {
            Picker("Show", selection: $filter) {
                ForEach(options) { item in Text(label(item)).tag(item) }
            }
            .pickerStyle(.segmented)
            .fixedSize()
            Menu {
                Picker("Show", selection: $filter) {
                    ForEach(options) { item in Text(label(item)).tag(item) }
                }
            } label: {
                HStack {
                    Text(label(filter))
                    Image(systemName: "chevron.up.chevron.down").font(.caption)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
        }
    }

    private func label(_ item: WorkFilter) -> String {
        let count: Int? = switch item {
        case .needsYou: appState.needsCount
        case .running: appState.inbox(.running).value?.rows.count
        default: nil
        }
        // The sidebar is narrow: the short words, with the count.
        let title = item.compactTitle
        if let count, count > 0 { return "\(title) \(count)" }
        return title
    }

    // MARK: Rows

    @ViewBuilder
    private var rows: some View {
        if let value = page.value {
            let groups = filter == .needsYou || filter == .all ? value.groups : nil
            let ungrouped = groups == nil ? value.rows : value.otherRows
            let shown = filter == .needsYou ? ungrouped.filter { $0.kind.isNeedsYou } : ungrouped
            let running = filter == .needsYou ? (appState.inbox(.running).value?.rows ?? []).filter { $0.kind == .running } : []
            if groups == nil && shown.isEmpty && value.otherNeeds.isEmpty && running.isEmpty {
                if let failure = page.failure, !appState.isOffline {
                    message("Couldn't load your work", failure, retry: true)
                } else if page.phase == .loaded {
                    message(emptyTitle, nil, retry: false)
                } else {
                    ProgressView().frame(maxWidth: .infinity).padding(.vertical, 32)
                }
            } else {
                if appState.isOffline, let saved = appState.lastUpdated {
                    SectionLabel("Saved · \(saved.formatted(date: .omitted, time: .shortened))").padding(.horizontal, 4).padding(.top, 4)
                }
                if let groups {
                    let sections = value.sections(needsOnly: filter == .needsYou, order: appState.needsOrder, unifiedDeck: true)
                    upFirst(groups, others: sections.first { $0.id == .decide }?.entries.count ?? 0)
                    ForEach(sections) { section in
                        if section.id != .decide { SectionLabel(section.id.rawValue).padding(.horizontal, 4).padding(.top, 10) }
                        entries(section.entries)
                    }
                } else if filter == .needsYou {
                    entries(NeedsEntry.sorted(tasks: shown, asks: value.otherNeeds, order: appState.needsOrder))
                } else {
                    ForEach(shown) { row in taskRow(row, includeDiff: true) }
                    ForEach(value.otherNeeds) { need in requestRow(need) }
                }
                if !running.isEmpty {
                    SectionLabel("Running").padding(.horizontal, 4).padding(.top, 10)
                    ForEach(running) { row in taskRow(row, includeDiff: false) }
                }
                if value.next != nil {
                    Button(value.moreFailure == nil ? "Load more" : "Try loading more") { Task { await appState.loadMore(filter.view) } }
                        .buttonStyle(PillButtonStyle())
                        .frame(maxWidth: .infinity)
                        .disabled(page.isLoading)
                }
            }
        } else if let failure = page.failure {
            message("Couldn't load your work", failure, retry: !appState.isOffline)
        } else {
            ProgressView().frame(maxWidth: .infinity).padding(.vertical, 32)
        }
    }

    private func entries(_ entries: [NeedsEntry]) -> some View {
        ForEach(entries) { entry in
            switch entry {
            case .task(let row): taskRow(row, includeDiff: true)
            case .ask(let need): requestRow(need)
            }
        }
    }

    /// Linked tasks as one item each (ForYouView.swift), then the name of the rest.
    @ViewBuilder
    private func upFirst(_ forYou: ForYou, others: Int) -> some View {
        let lead = forYou.groups.first?.id
        SectionLabel(forYou.labels.first).padding(.horizontal, 4).padding(.top, 4)
        ForEach(forYou.groups, id: \.id) { group in
            ForYouCard(group, lead: group.id == lead, folds: $folds, act: { openTask(group.id) }) { link in
                switch link {
                case .task(let id): openTask(id)
                case .queued: filter = .queued
                }
            }
            .overlay {
                if selection == .task(group.id) {
                    RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous).strokeBorder(ToolrollTheme.ink, lineWidth: 1.5)
                }
            }
        }
        let count = forYou.others(apart: 0, shown: others)
        if count > 0 { SectionLabel("\(forYou.labels.other) \(count)").padding(.horizontal, 4).padding(.top, 10) }
    }

    private func requestRow(_ need: NeedRow) -> some View {
        NeedOnlyRow(need: need, onOpenTask: openTask, onOpenChat: { id in
            chat.open(.lead)
            selection = .thread(.lead)
            chat.direct.id = id
        }, onDismiss: appState.dismissHarnessProblem(needId:), onDecide: appState.openFlowDecision)
    }

    private func openTask(_ id: String) {
        selection = .task(id)
        chat.tab = .work
    }

    private func taskRow(_ row: WorkRow, includeDiff: Bool) -> some View {
        IPadTaskRow(
            appState: appState,
            taskBox: appState.taskBox(row.id),
            fallbackRow: row,
            includeDiff: includeDiff,
            selected: selection == .task(row.id),
            openTask: openTask,
            watchLive: watchLive
        )
    }

    private var emptyTitle: String {
        switch filter {
        case .needsYou: return "Nothing waiting on you"
        case .all: return "No tasks yet"
        case .running: return "Nothing running"
        case .queued: return "Nothing queued"
        case .archived: return "Nothing archived"
        case .done: return "Nothing finished yet"
        }
    }

    private func message(_ title: String, _ detail: String?, retry: Bool) -> some View {
        VStack(spacing: 8) {
            Text(title).font(.headline).foregroundStyle(ToolrollTheme.ink)
            if let detail { Text(detail).font(.subheadline).foregroundStyle(ToolrollTheme.muted).multilineTextAlignment(.center) }
            if retry {
                Button("Try again") { Task { await appState.loadInbox(filter.view) } }.buttonStyle(PillButtonStyle(filled: true))
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity)
        .card()
    }

    // MARK: Lead

    private var primaryDestinations: some View {
        VStack(alignment: .leading, spacing: 6) {
            sidebarRow(selected: selection == nil, action: forYou) {
                Label("For you", systemImage: "tray").font(.subheadline.weight(.medium))
                Spacer(minLength: 0)
            }
            threadRow(.lead, title: "Lead", symbol: "bubble.left.and.bubble.right")
            sidebarRow(selected: selection == .threads) { chat.showThreadList() } content: {
                Label(Vocabulary.Phone.threads, systemImage: "bubble.left.and.bubble.right")
                    .font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink)
                Spacer(minLength: 0)
            }
        }
    }

    private func threadRow(_ thread: ChatThread, title: String, symbol: String) -> some View {
        sidebarRow(selected: selection == .thread(thread)) {
            if chat.thread != thread { chat.open(thread, title: title) }
            selection = .thread(thread)
            chat.tab = .lead
        } content: {
            Image(systemName: symbol).frame(width: 22).foregroundStyle(ToolrollTheme.ink)
            Text(title).font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink).lineLimit(1)
            Spacer(minLength: 0)
        }
    }

    private func sidebarRow<Content: View>(selected: Bool, action: @escaping () -> Void, @ViewBuilder content: () -> Content) -> some View {
        Button(action: action) {
            HStack(spacing: 10) { content() }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background {
                    RoundedRectangle(cornerRadius: 10, style: .continuous).fill(selected ? ToolrollTheme.surface : Color.clear)
                }
                .overlay {
                    if selected { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    // MARK: Terminal

    private var terminalCard: some View {
        let copy = appState.pairingFailure
        return VStack(alignment: .leading, spacing: 12) {
            Text(copy.title).font(.headline).foregroundStyle(ToolrollTheme.ink).accessibilityAddTraits(.isHeader)
            Text(copy.body).font(.callout).foregroundStyle(ToolrollTheme.body).fixedSize(horizontal: false, vertical: true)
            CardActionRow(stacked: true) {
                Button("Pair again", action: pairAgain)
                Button("Remove from this iPad", action: remove)
                    .buttonStyle(ThemeButtonStyle(.stop))
            }
        }
        .padding(16)
        .card()
    }
}

extension CompanionConnectionState {
    var dotColor: Color {
        switch self {
        case .connected: return ToolrollTheme.success
        case .unreachable, .refused, .damaged: return ToolrollTheme.danger
        default: return ToolrollTheme.subtle
        }
    }

    func shortStatus(hosted: Bool, reconnecting: Bool) -> String {
        if reconnecting, self != .demo { return "Reconnecting…" }
        switch self {
        case .demo: return "Sample data"
        case .connecting: return "Connecting…"
        case .connected: return hosted ? "Connected through the relay" : "Connected"
        case .unreachable: return "Can't reach"
        case .refused, .damaged: return "Not connected"
        case .unpaired: return "Not paired"
        }
    }
}

// MARK: - Empty detail

private struct IPadEmptyDetail: View {
    let appState: CompanionAppState
    let reviewNext: () -> Void
    let newTask: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            BrandMark(size: 44)
            Text(title).font(.title3.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
            if (appState.needsCount ?? 0) > 0 {
                Button("Review next", action: reviewNext).buttonStyle(ThemeButtonStyle())
            } else if appState.canRunActions || appState.isDemoMode {
                Button("New task", action: newTask).buttonStyle(ThemeButtonStyle())
            }
        }
        .frame(maxWidth: 320)
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollTheme.paper.ignoresSafeArea())
    }

    private var title: String {
        if let count = appState.needsCount, count > 0 { return count == 1 ? "1 thing needs you" : "\(count) things need you" }
        return appState.needsCount == nil ? "For you" : "Nothing waiting on you"
    }
}

// MARK: - Jump (⌘K)

private struct JumpView: View {
    enum Target {
        case select(IPadSelection)
        case mac(String)
    }

    let appState: CompanionAppState
    let chat: LeadChatModel
    let go: (Target) -> Void
    @State private var query = ""
    @FocusState private var focused: Bool
    @Environment(\.dismiss) private var dismiss

    private struct Item: Identifiable {
        let id: String
        let title: String
        let detail: String
        let symbol: String
        let target: Target
    }

    private var items: [Item] {
        var seen = Set<String>()
        var out: [Item] = []
        for view in [WorkView.needsYou, .running, .all, .completed] {
            for row in appState.inbox(view).value?.rows ?? [] where seen.insert(row.id).inserted {
                out.append(Item(id: "t:\(row.id)", title: row.title, detail: [row.project, row.status.label].compactMap { $0 }.joined(separator: " · "),
                                symbol: row.kind.isNeedsYou ? "exclamationmark.circle" : "doc.text", target: .select(.task(row.id))))
            }
        }
        out.append(Item(id: "c:lead", title: "Lead", detail: "Conversation", symbol: "bubble.left.and.bubble.right", target: .select(.thread(.lead))))
        out.append(Item(id: "r:roadmap", title: "Roadmap", detail: "Board & grouped list", symbol: "rectangle.split.3x1", target: .select(.roadmap)))
        for recent in chat.recents {
            out.append(Item(id: "c:\(recent.id)", title: recent.title, detail: "Conversation", symbol: "text.bubble", target: .select(.thread(recent.thread))))
        }
        if appState.hasSeveralMacs {
            out.append(Item(id: "m:all", title: "All Macs", detail: MacWords.total(appState.macSummaries), symbol: "square.stack", target: .select(.allMacs)))
            for mac in appState.macs where mac.id != appState.activeMacID {
                out.append(Item(id: "m:\(mac.id)", title: mac.displayLabel, detail: "Switch to this Mac", symbol: "laptopcomputer", target: .mac(mac.id)))
            }
        }
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return out }
        return out.filter { $0.title.localizedCaseInsensitiveContains(q) || $0.detail.localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        NavigationStack {
            List(items) { item in
                Button {
                    go(item.target)
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: item.symbol).frame(width: 22).foregroundStyle(ToolrollTheme.ink)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title).font(.body).foregroundStyle(ToolrollTheme.ink).lineLimit(1)
                            if !item.detail.isEmpty {
                                Text(item.detail).font(.footnote).foregroundStyle(ToolrollTheme.muted).lineLimit(1)
                            }
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .themedRowSurface()
            }
            .listStyle(.plain)
            .themedGroupedSurface()
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Tasks, conversations, Macs")
            .modifier(SearchFocus(focused: $focused))
            .onSubmit(of: .search) { if let first = items.first { go(first.target) } }
            .navigationTitle("Jump to")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }.keyboardShortcut(.cancelAction)
                }
            }
            .onAppear { focused = true }
        }
        .themedSheetBackground()
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

/// Puts the cursor in the search field on iOS 18 and later (⌘K, then type).
private struct SearchFocus: ViewModifier {
    var focused: FocusState<Bool>.Binding

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.searchFocused(focused)
        } else {
            content
        }
    }
}

// MARK: - Dropping files into the Lead composer

/// Files and images dropped on the conversation go into the composer through the same preparation and upload as the
/// + menu (photos re-encoded and stripped, files checked and bounded); nothing is sent until Send.
struct ComposerDropTarget: ViewModifier {
    let chat: LeadChatModel
    let enabled: Bool
    @State private var targeted = false

    static let types: [UTType] = [.image, .pdf, .plainText, .json, .text, .fileURL]
        + [UTType(filenameExtension: "md"), UTType(filenameExtension: "log")].compactMap { $0 }

    func body(content: Content) -> some View {
        content
            .onDrop(of: Self.types, isTargeted: $targeted) { providers in
                guard enabled else { return false }
                accept(providers)
                return true
            }
            .overlay {
                if targeted && enabled {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(ToolrollTheme.ink, style: StrokeStyle(lineWidth: 2, dash: [8, 6]))
                        .background(ToolrollTheme.paper.opacity(0.6), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay {
                            Label("Drop to attach", systemImage: "paperclip")
                                .font(.headline)
                                .foregroundStyle(ToolrollTheme.ink)
                        }
                        .padding(12)
                        .allowsHitTesting(false)
                        .transition(.opacity)
                }
            }
            .animation(interactionSpring, value: targeted)
    }

    /// Room is reserved first (the composer's photos and files left); each item's bytes are read in place, bounded, and
    /// added only if the conversation they were dropped on is still the one on screen (same Mac, same thread, same
    /// generation). Nothing is copied to disk.
    private func accept(_ providers: [NSItemProvider]) {
        let ticket = chat.ticket()
        let thread = chat.thread
        let images = providers.filter { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
        let files = providers.filter { !$0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
        let plan = ChatDrops.plan(photos: images.count, files: files.count, photoRoom: chat.photosLeft, fileRoom: chat.filesLeft)
        if plan.refused > 0 { chat.notice = "A message takes up to \(ChatLimits.maxImages) photos and \(ChatLimits.maxFiles) files." }
        let chat = self.chat
        let admit: @MainActor () -> Bool = { chat.admits(ticket) && chat.thread == thread }
        for provider in images.prefix(plan.photos) {
            let name = provider.suggestedName ?? "photo"
            _ = provider.loadFileRepresentation(for: .image, openInPlace: false) { url, _, _ in
                // Bounded before anything is loaded: the size is checked on the file, then read with the bound.
                guard let url, let data = try? ChatDrops.read(url, limit: ChatDrops.maxPhotoBytes) else { return }
                Task { @MainActor in
                    guard admit() else { return }
                    chat.addPhotos([(data, name)])
                }
            }
        }
        for provider in files.prefix(plan.files) {
            let type = [UTType.pdf, .json, .plainText, .text].first { provider.hasItemConformingToTypeIdentifier($0.identifier) }
                ?? Self.types.first { provider.hasItemConformingToTypeIdentifier($0.identifier) }
            guard let type else { continue }
            let suggested = provider.suggestedName
            _ = provider.loadFileRepresentation(for: type, openInPlace: false) { url, _, _ in
                // The system's copy lives only for this callback: read it here, bounded; nothing is kept on disk.
                guard let url, let data = try? ChatDrops.read(url, limit: ChatAttachmentLimits.pdfBytes) else { return }
                let name = url.lastPathComponent.isEmpty ? (suggested ?? "file") : url.lastPathComponent
                Task { @MainActor in
                    guard admit() else { return }
                    chat.addFileData([(data, name)])
                }
            }
        }
    }
}

private struct IPadTaskRow: View {
    let appState: CompanionAppState
    let taskBox: TaskItemBox
    let fallbackRow: WorkRow
    let includeDiff: Bool
    let selected: Bool
    let openTask: (String) -> Void
    let watchLive: (String, Int, String) -> Void

    var body: some View {
        let row = taskBox.row ?? fallbackRow
        let steps = taskBox.steps.value
        let tile = taskBox.liveTile
        let diff = includeDiff ? taskBox.diff.value : nil
        Group {
            if let waits = row.waitsFor {
                WaitingRow(row: row, waits: waits, steps: steps, tile: tile, offline: appState.isOffline, chevron: false, open: openTask)
            } else {
                Button { openTask(row.id) } label: {
                    WorkRowCard(row: row, steps: steps, diff: diff, liveTile: tile, defaultHost: appState.workspaceLabel, offline: appState.isOffline, notificationPreferences: appState.notificationPreferences)
                        .equatable()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .card(radius: DesignTokens.radiusCard)
                }
                .buttonStyle(.plain)
            }
        }
        .overlay {
            if selected {
                RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(ToolrollTheme.ink, lineWidth: 1.5)
            }
        }
        .hoverEffect(.lift)
        .opacity(appState.isOffline ? 0.72 : 1)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .modifier(WorkRowPeekContextMenu(
            appState: appState,
            row: row,
            steps: steps,
            liveTile: tile,
            onOpen: { openTask(row.id) },
            onWatchLive: { runId in
                watchLive(row.id, runId, row.title)
            },
            allowFiling: false
        ))
    }
}
