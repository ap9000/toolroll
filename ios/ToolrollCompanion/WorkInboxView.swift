import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

enum WorkFilter: String, CaseIterable, Identifiable {
    case needsYou
    case running
    case done
    case all

    var id: String { rawValue }

    var title: String {
        switch self {
        case .needsYou: return "Needs you"
        case .all: return "All"
        case .running: return "Running"
        case .done: return "Done"
        }
    }

    var compactTitle: String {
        switch self {
        case .needsYou: return "Needs"
        case .all: return "All"
        case .running: return "Running"
        case .done: return "Done"
        }
    }

    var view: WorkView {
        switch self {
        case .needsYou: return .needsYou
        case .all: return .all
        case .running: return .running
        case .done: return .completed
        }
    }
}

struct WorkInboxView: View {
    @Bindable var appState: CompanionAppState
    @State private var filter: WorkFilter = .needsYou
    @State private var showSettings = false
    @State private var showDeck = false
    @State private var showCanvas = false
    @State private var showBrowser = false
    @State private var showNewTask = false
    /// DEBUG `--screen canvas:<project id>:<name>[:<screen id>[@dark][@pin]]` opens that project's screens (and one of them).
    @State private var canvasDebugProject: CanvasProject?
    @State private var canvasDebugScreen: String?
    @State private var showScanner = false
    @State private var path: [Route] = []
    @State private var refreshed = 0
    @State private var confirmRemove = false
    @State private var pairedFromHere = false
    @State private var showAllMacs = false
    @State private var watchTarget: LiveWatchTarget?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance

    struct LiveWatchTarget: Identifiable {
        let taskId: String
        let run: Int
        let title: String
        var id: String { "\(taskId)#\(run)" }
    }

    private var page: Loadable<InboxPage> { appState.inbox(filter.view) }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    topHeader
                        .padding(.bottom, 6)
                    if let notice = appState.notice, appState.isPaired {
                        MacNoticeCard(text: notice) { appState.notice = nil }
                    }
                    if case .unreachable(let hint) = appState.connection {
                        if appState.isRestartingUpdate {
                            RestartingCard(appState: appState)
                        } else if appState.localNetworkDenied {
                            LocalNetworkCard()
                        } else {
                            OfflineCard(appState: appState, hint: hint) { showScanner = true }
                        }
                    }
                    if appState.isTerminal {
                        terminalCard
                    } else {
                        if appState.approvalsNeedPasskey { ApprovalsNeedPasskeyCard(appState: appState) }
                        if !appState.isOffline { filterControl.padding(.bottom, 6) }
                        content
                        AskLeadEntry(appState: appState).padding(.top, 8)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .environment(\.showsStaleData, appState.isOffline)
            .refreshable {
                guard !appState.isTerminal else { return }
                await appState.loadInbox(filter.view)
                if filter != .running { await appState.loadInbox(.running, quiet: true) }
                await appState.loadWorkProjects()
                await appState.loadLiveFleet(quiet: true)
                if page.phase == .loaded { refreshed += 1 }
            }
            .sensoryFeedback(.success, trigger: refreshed)
            .sensoryFeedback(.selection, trigger: filter)
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .task(let id):
                    TaskDetailView(appState: appState, taskId: id)
                        .id(id)
                case .diff(let diff):
                    DiffFileView(appState: appState, route: diff)
                }
            }
            .systemInboxRoutes(filter: $filter, path: $path)
            .task(id: "\(filter.rawValue)#\(appState.refreshTick)#\(appState.isDemoMode)#\(appState.workProject?.id ?? "")") {
                await appState.loadInbox(filter.view)
                if filter != .running {
                    await appState.loadInbox(.running, quiet: true)
                }
                await appState.loadLiveFleet(quiet: true)
                await prefetchRowDetails()
            }
            // The projects the filter offers: once per Mac (and again on pull to refresh).
            .task(id: "\(appState.refreshTick)#\(appState.isDemoMode)") { await appState.loadWorkProjects() }
            .task(id: "\(filter.rawValue)#\(appState.isDemoMode)#\(appState.workProject?.id ?? "")") {
                // The Mac pushes changes (workspace.events): a timed read runs only while that stream is down.
                while !Task.isCancelled {
                    try? await Task.sleep(for: appState.fallbackPoll(legacy: filter == .running ? 5 : 15))
                    guard !Task.isCancelled else { return }
                    if appState.needsTimedRefresh { await reloadQuietly() }
                }
            }
            .onChange(of: appState.liveWorkTick) { _, _ in
                guard appState.canAutoRefresh else { return }
                Task { await reloadQuietly() }
            }
            #if DEBUG
            // DEBUG only, for screenshots: `--screen settings` opens Settings once.
            .task { if appState.debugScreen == "settings" { appState.debugScreen = nil; showSettings = true } }
            #endif
            .sheet(isPresented: $showSettings) {
                SettingsView(appState: appState)
            }
            .fullScreenCover(isPresented: $showDeck) {
                NavigationStack {
                    DecideDeckView(
                        appState: appState,
                        onOpenTask: { taskId in
                            showDeck = false
                            path.append(.task(taskId))
                        },
                        onDismiss: { showDeck = false }
                    )
                }
            }
            .sheet(isPresented: $showNewTask) {
                NewTaskView(appState: appState) { made in
                    path = [.task(made.task)]
                    Task { await appState.loadInbox(filter.view, quiet: true) }
                }
            }
            .sheet(isPresented: $showCanvas) {
                CanvasHomeView(appState: appState, openProject: canvasDebugProject, openScreen: canvasDebugScreen)
            }
            .sheet(isPresented: $showBrowser) {
                BrowserHomeView(appState: appState)
            }
            .sheet(isPresented: $showScanner) {
                PairingScannerSheet(deviceName: $appState.deviceName) { payload in
                    showScanner = false
                    appState.startPairing(payload: payload)
                }
            }
            .sheet(isPresented: $showAllMacs) {
                NavigationStack {
                    AllMacsView(appState: appState) { showAllMacs = false }
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) { Button("Done") { showAllMacs = false } }
                        }
                }
            }
            .sheet(item: $watchTarget) { target in
                LiveWatchView(
                    appState: appState,
                    taskId: target.taskId,
                    run: target.run,
                    title: target.title,
                    steer: appState.steps(target.taskId).value?.steer
                )
            }
            .onChange(of: showScanner) { _, shown in appState.presentingSystemUI = shown }
            .confirmationDialog("Remove from this \(CompanionDeviceName.current)?", isPresented: $confirmRemove, titleVisibility: .visible) {
                Button("Remove", role: .destructive) { Task { await appState.unpairThisPhone() } }
            } message: {
                Text("This \(CompanionDeviceName.current) forgets the pairing and its keys. Your Mac already removed it.")
            }
            .alert(
                appState.pairingErrorTitle,
                isPresented: Binding(
                    // Only while a new scan from this screen is the context (not over an unrelated inbox later).
                    get: {
                        appState.pairingError != nil && appState.isPaired
                            && (showScanner || appState.isTerminal || pairedFromHere || appState.pairingFromPairedApp)
                    },
                    set: { if !$0 { appState.pairingError = nil; appState.pairingFromPairedApp = false } }
                )
            ) {
                Button("OK", role: .cancel) { appState.pairingError = nil; appState.pairingFromPairedApp = false }
            } message: {
                Text(appState.pairingError ?? "")
            }
            .onChange(of: showScanner) { _, shown in if shown { pairedFromHere = true } }
        }
        .environment(\.openRoute, { route in
            // A send-back's revision takes the diff's place: Back goes to the task, not to drafts already sent.
            if case .diff = path.last { path.removeLast() }
            path.append(route)
        })
        .environment(\.replaceTaskRoute, { nextTaskId in
            if let index = path.lastIndex(where: {
                if case .task = $0 { return true }
                return false
            }) {
                path = Array(path.prefix(index)) + [.task(nextTaskId)]
            } else {
                path = [.task(nextTaskId)]
            }
        })
        .discardingLinks()
        .onAppear(perform: applyDebugScreen)
    }

    /// The lists on show and the running fleet, read again without a loading state.
    private func reloadQuietly() async {
        await appState.loadInbox(filter.view, quiet: true)
        if filter != .running { await appState.loadInbox(.running, quiet: true) }
        await appState.loadLiveFleet(quiet: true)
    }

    private enum PrefetchRead: Sendable {
        case steps(String)
        case diff(String)
    }

    /// Loads the step cards (and a review's file list) of the rows on screen that don't have them yet, so a row can
    /// say files and budget, or a running task's progress, from data the Mac already sends.
    private func prefetchRowDetails() async {
        guard !appState.isOffline else { return }
        let rows = (page.value?.rows ?? []) + (appState.inbox(.running).value?.rows ?? [])
        var seen = Set<String>()
        let wanted = rows.filter { ($0.kind.isNeedsYou || $0.kind == .running) && seen.insert($0.id).inserted }.prefix(6)
        // Every read not loaded yet, at the same time, at most six in flight (one slow row no longer holds up the rest).
        let reads: [PrefetchRead] = wanted.filter { appState.steps($0.id).value == nil }.map { .steps($0.id) }
            + wanted.filter { $0.kind == .review && appState.diff($0.id).value == nil }.map { .diff($0.id) }
        guard !reads.isEmpty else { return }
        let app = appState
        await withTaskGroup(of: Void.self) { group in
            var index = 0
            while index < min(6, reads.count) {
                let read = reads[index]
                index += 1
                group.addTask {
                    switch read {
                    case .steps(let id): await app.loadSteps(id, quiet: true)
                    case .diff(let id): await app.loadDiff(id, quiet: true)
                    }
                }
            }
            while await group.next() != nil {
                guard index < reads.count else { continue }
                let read = reads[index]
                index += 1
                group.addTask {
                    switch read {
                    case .steps(let id): await app.loadSteps(id, quiet: true)
                    case .diff(let id): await app.loadDiff(id, quiet: true)
                    }
                }
            }
        }
    }

    // MARK: Header

    private var topHeader: some View {
        HStack(spacing: 12) {
            BrandMark(size: 40)
            // With several Macs, the status line is the switcher (switch, All Macs, pair another).
            MacSwitcherMenu(appState: appState, showAllMacs: { showAllMacs = true }, pairAnother: { showScanner = true }) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Toolroll")
                        .font(.system(size: 20, weight: .semibold))
                        .tracking(-0.3)
                        .foregroundStyle(ToolrollTheme.ink)
                    HStack(spacing: 6) {
                        if appState.isReconnecting {
                            ProgressView().controlSize(.mini).accessibilityHidden(true)
                        } else {
                            Circle().fill(statusDot).frame(width: 7, height: 7).accessibilityHidden(true)
                        }
                        Text(statusText)
                            .font(.footnote)
                            .foregroundStyle(statusTextColor)
                            .lineLimit(1)
                        if appState.hasSeveralMacs {
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.muted)
                                .accessibilityHidden(true)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Spacer(minLength: 8)
            if canStartWork {
                Button {
                    showNewTask = true
                } label: {
                    Image(systemName: "square.and.pencil")
                }
                .buttonStyle(RoundIconButtonStyle())
                .accessibilityLabel("New task")
            }
            if !appState.isTerminal {
                Button {
                    showBrowser = true
                } label: {
                    Image(systemName: "globe")
                }
                .buttonStyle(RoundIconButtonStyle())
                .accessibilityLabel("Browser")
                .accessibilityHint("Open or take over shared browser sessions on your Mac")

                Button {
                    showCanvas = true
                } label: {
                    Image(systemName: "square.grid.2x2")
                }
                .buttonStyle(RoundIconButtonStyle())
                .accessibilityLabel("Canvas")
                .accessibilityHint("Screens your Mac captured for each project")
            }
            Button {
                showSettings = true
            } label: {
                Image(systemName: "slider.horizontal.3")
            }
            .buttonStyle(RoundIconButtonStyle())
            .accessibilityLabel("Settings")
        }
    }

    /// New task shows once the Mac says it takes filings from the phone (work.v1), and in the demo (which says it can't).
    private var canStartWork: Bool {
        guard !appState.isTerminal, !appState.isOffline else { return false }
        return appState.isDemoMode || appState.macFeatures?.contains(WorkFeature.flag) == true
    }

    private var macName: String { appState.isDemoMode ? "Demo workspace" : appState.workspaceLabel }

    private var statusText: String {
        if appState.isReconnecting, !appState.isDemoMode { return "\(macName) · Reconnecting…" }
        switch appState.connection {
        case .demo: return "Demo workspace · Sample data"
        case .connecting: return "\(macName) · Connecting…"
        case .connected:
            if let path = appState.connectedPath, path.kind == .hosted { return "\(macName) · Connected through the relay" }
            return "\(macName) · Connected"
        case .unreachable: return "\(macName) · Can't reach"
        case .refused, .damaged: return "\(macName) · Not connected"
        case .unpaired: return "Not paired"
        }
    }

    private var statusDot: Color {
        switch appState.connection {
        case .connected: return ToolrollTheme.success
        case .unreachable, .refused, .damaged: return ToolrollTheme.danger
        default: return ToolrollTheme.subtle
        }
    }

    private var statusTextColor: Color {
        switch appState.connection {
        case .unreachable, .refused, .damaged: return ToolrollTheme.danger
        default: return ToolrollTheme.muted
        }
    }

    private var terminalCard: some View {
        let copy: (title: String, body: String)
        if case .refused(let reason) = appState.connection {
            copy = CompanionConnectionPolicy.refusedMessage(reason: reason)
        } else {
            copy = CompanionConnectionPolicy.damagedMessage
        }
        return VStack(alignment: .leading, spacing: 12) {
            Text(copy.title)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
                .accessibilityAddTraits(.isHeader)
            Text(copy.body)
                .font(.callout)
                .foregroundStyle(ToolrollTheme.body)
                .fixedSize(horizontal: false, vertical: true)
            Button("Pair again") { showScanner = true }
                .buttonStyle(SignalButtonStyle(compact: true))
            Button("Remove from this \(CompanionDeviceName.current)") { confirmRemove = true }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ToolrollTheme.danger)
                .frame(maxWidth: .infinity, minHeight: 40)
        }
        .padding(16)
        .card()
    }

    // MARK: Filter pills

    /// Needs you lists two or more: the sort is offered.
    private var sortable: Bool {
        guard filter == .needsYou, let value = page.value else { return false }
        return value.rows.filter { $0.kind.isNeedsYou }.count + value.otherNeeds.count > 1
    }

    /// One project or all of them: offered only when there are two or more to choose from.
    private var showsProjects: Bool { appState.workProjectChoices.count >= 2 }

    @ViewBuilder
    private var filterControl: some View {
        if dynamicTypeSize.isAccessibilitySize {
            Menu {
                Picker("Show", selection: $filter) {
                    ForEach(WorkFilter.allCases) { item in
                        Text(label(for: item)).tag(item)
                    }
                }
                if sortable {
                    Picker("Sort", selection: $appState.needsOrder) {
                        ForEach(NeedsOrder.allCases) { one in Text(one.title).tag(one) }
                    }
                }
                if showsProjects {
                    Picker("Project", selection: $appState.workProject) {
                        Text("All projects").tag(WorkProject?.none)
                        ForEach(appState.workProjectChoices) { one in Text(one.name).tag(WorkProject?.some(one)) }
                    }
                }
            } label: {
                HStack {
                    Text("Show: \(label(for: filter))")
                        .font(.headline)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.up.chevron.down").font(.subheadline)
                }
                .foregroundStyle(ToolrollTheme.ink)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .card()
            }
            .accessibilityLabel("Show \(label(for: filter))")
        } else {
            // Newest / Oldest first ends the same row, always in view, while two or more wait (never a row of its own).
            HStack(spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(WorkFilter.allCases) { item in pill(item) }
                        if appearance.swipeToDecide {
                            Button {
                                showDeck = true
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "rectangle.stack")
                                        .font(.caption.weight(.semibold))
                                    Text("Deck")
                                        .font(.subheadline.weight(.medium))
                                }
                                .foregroundStyle(ToolrollTheme.ink)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 36)
                                .background(ToolrollTheme.surface, in: Capsule())
                                .overlay {
                                    Capsule().strokeBorder(ToolrollTheme.controlLine, lineWidth: 1)
                                }
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Deck")
                            .accessibilityIdentifier("work.openDeck")
                        }
                    }
                }
                .scrollClipDisabled(!sortable && !showsProjects)
                if showsProjects { WorkProjectMenu(project: $appState.workProject, choices: appState.workProjectChoices) }
                if sortable { NeedsOrderMenu(order: $appState.needsOrder, compact: true) }
            }
        }
    }

    private func label(for item: WorkFilter) -> String {
        if let count = count(for: item), count > 0 { return "\(item.title) (\(count))" }
        return item.title
    }

    private func count(for item: WorkFilter) -> Int? {
        switch item {
        case .needsYou: return appState.needsCount
        case .running: return appState.inbox(.running).value?.rows.count
        default: return nil
        }
    }

    private func pill(_ item: WorkFilter) -> some View {
        let selected = filter == item
        return Button {
            withAnimation(.easeOut(duration: 0.16)) { filter = item }
        } label: {
            HStack(spacing: 6) {
                Text(item.title).lineLimit(1).fixedSize()
                if let count = count(for: item), count > 0 {
                    Text("\(count)")
                        .font(.caption.monospaced().weight(.medium))
                        .foregroundStyle(selected ? ToolrollTheme.ink : ToolrollTheme.muted)
                        .padding(.horizontal, selected ? 6 : 0)
                        .padding(.vertical, 1)
                        .background { if selected { Capsule().fill(ToolrollTheme.onInk) } }
                }
            }
            .font(.subheadline.weight(selected ? .semibold : .medium))
            .foregroundStyle(selected ? ToolrollTheme.onInk : ToolrollTheme.ink)
            .padding(.horizontal, 14)
            .frame(minHeight: 36)
            .background(Capsule().fill(selected ? ToolrollTheme.ink : ToolrollTheme.surface))
            .overlay { if !selected { Capsule().strokeBorder(ToolrollTheme.border, lineWidth: 1) } }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label(for: item))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    // MARK: Rows

    @ViewBuilder
    private var content: some View {
        if let value = page.value {
            if value.rows.isEmpty && value.otherNeeds.isEmpty && runningRows.isEmpty {
                if let failure = page.failure {
                    failedState(failure)
                } else if page.phase == .loaded {
                    emptyState
                } else {
                    loadingState
                }
            } else {
                if let failure = page.failure, !appState.isOffline {
                    inlineFailure(failure)
                }
                if appState.isOffline, let saved = appState.lastUpdated {
                    SectionLabel("Saved · \(saved.formatted(date: .omitted, time: .shortened))")
                        .padding(.top, 8)
                        .padding(.horizontal, 2)
                }
                let rows = filter == .needsYou ? value.rows.filter { $0.kind.isNeedsYou } : value.rows
                Group {
                    if filter == .needsYou {
                        // Every waiting task and ask in one list, in the order this device keeps.
                        ForEach(NeedsEntry.sorted(tasks: rows, asks: value.otherNeeds, order: appState.needsOrder)) { entry in
                            switch entry {
                            case .task(let row): rowLink(row)
                            case .ask(let need): NeedOnlyRow(need: need, onDismiss: appState.dismissHarnessProblem(needId:))
                            }
                        }
                    } else {
                        ForEach(rows) { row in rowLink(row) }
                        ForEach(value.otherNeeds) { need in
                            NeedOnlyRow(need: need, onDismiss: appState.dismissHarnessProblem(needId:))
                        }
                    }
                }
                .opacity(appState.isOffline ? 0.72 : 1)

                if filter == .needsYou && !runningRows.isEmpty {
                    SectionLabel("Running")
                        .padding(.top, 14)
                        .padding(.horizontal, 2)
                    ForEach(runningRows) { row in
                        rowLink(row, includeDiff: false)
                    }
                    .opacity(appState.isOffline ? 0.72 : 1)
                }

                if filter == .needsYou && !appState.isOffline {
                    HStack {
                        Text(doneLine).font(.subheadline).foregroundStyle(ToolrollTheme.muted)
                        Spacer()
                        Button("Show") { withAnimation(.easeOut(duration: 0.16)) { filter = .done } }
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                            .frame(minHeight: 44)
                    }
                    .padding(.top, 8)
                    .padding(.horizontal, 2)
                }

                if value.next != nil {
                    loadMore(failure: value.moreFailure)
                }
            }
        } else if let failure = page.failure {
            failedState(failure)
        } else {
            loadingState
        }
    }

    private func rowLink(_ row: WorkRow, includeDiff: Bool = true) -> some View {
        let steps = appState.steps(row.id).value
        let tile = appState.liveTile(for: row.id)
        return NavigationLink(value: Route.task(row.id)) {
            WorkRowCard(
                row: row,
                steps: steps,
                diff: includeDiff ? appState.diff(row.id).value : nil,
                liveTile: tile,
                offline: appState.isOffline
            )
        }
        .buttonStyle(.plain)
        .modifier(WorkRowPeekContextMenu(
            appState: appState,
            row: row,
            steps: steps,
            liveTile: tile,
            onOpen: { path.append(.task(row.id)) },
            onWatchLive: { runId in
                watchTarget = LiveWatchTarget(taskId: row.id, run: runId, title: row.title)
            }
        ))
    }

    private var runningRows: [WorkRow] {
        guard filter == .needsYou else { return [] }
        return (appState.inbox(.running).value?.rows ?? []).filter { $0.kind == .running }
    }

    private var doneLine: String {
        if let count = appState.inbox(.completed).value?.rows.count, count > 0 {
            return count == 1 ? "Done · 1 task" : "Done · \(count) tasks"
        }
        return "Finished work"
    }

    private var loadingState: some View {
        HStack {
            Spacer()
            ProgressView().padding(.vertical, 48)
            Spacer()
        }
        .accessibilityLabel("Loading")
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            Image(systemName: filter == .needsYou ? "checkmark.circle" : "tray")
                .font(.system(size: 28))
                .foregroundStyle(filter == .needsYou ? ToolrollTheme.success : ToolrollTheme.muted)
                .accessibilityHidden(true)
            Text(emptyTitle)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
            Text(emptySubtitle)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
                .multilineTextAlignment(.center)
            if filter == .needsYou {
                Button("Show all work") { withAnimation(.easeOut(duration: 0.16)) { filter = .all } }
                    .buttonStyle(PillButtonStyle())
                    .padding(.top, 4)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .card()
    }

    private var emptyTitle: String {
        switch filter {
        case .needsYou: return "Nothing waiting on you"
        case .all: return "No tasks yet"
        case .running: return "Nothing running"
        case .done: return "Nothing finished yet"
        }
    }

    private var emptySubtitle: String {
        switch filter {
        case .needsYou: return "When an agent needs a decision or a review, it shows up here."
        case .all: return "Tasks you start on your Mac show up here."
        case .running: return "Tasks agents are working on show up here."
        case .done: return "Finished work shows up here."
        }
    }

    @ViewBuilder
    private func failedState(_ message: String) -> some View {
        if appState.isOffline {
            // The offline card above already says what's wrong and what to do.
            EmptyView()
        } else {
            VStack(spacing: 12) {
                Text("Couldn't load your work")
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
                Button("Try again") { Task { await appState.loadInbox(filter.view) } }
                    .buttonStyle(PillButtonStyle(filled: true))
            }
            .padding(24)
            .frame(maxWidth: .infinity)
            .card()
        }
    }

    private func inlineFailure(_ message: String) -> some View {
        HStack(spacing: 8) {
            Text("Couldn't refresh. \(message)")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.ink)
            Spacer(minLength: 8)
            Button("Retry") { Task { await appState.loadInbox(filter.view) } }
                .buttonStyle(PillButtonStyle())
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .card()
    }

    private func loadMore(failure: String?) -> some View {
        VStack(spacing: 4) {
            if page.isLoading {
                ProgressView().frame(minHeight: 44)
            } else {
                Button(failure == nil ? "Load more" : "Try loading more") { Task { await appState.loadMore(filter.view) } }
                    .buttonStyle(PillButtonStyle())
            }
            if let failure, !page.isLoading {
                Text(failure)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .onAppear {
            guard failure == nil else { return }
            Task { await appState.loadMore(filter.view) }
        }
    }

    private func applyDebugScreen() {
        #if DEBUG
        guard let screen = appState.debugScreen else { return }
        appState.debugScreen = nil
        let parts = screen.split(separator: ":").map(String.init)
        switch parts.first {
        case "settings":
            showSettings = true
        case "canvas":
            canvasDebugProject = parts.count >= 2 ? CanvasProject(id: parts[1], name: parts.count >= 3 ? parts[2] : "toolroll", hasCanvas: true) : nil
            canvasDebugScreen = parts.count >= 4 ? parts[3...].joined(separator: ":") : nil
            showCanvas = true
        case "all":
            filter = .all
        case "newtask":
            showNewTask = true
        case "task" where parts.count >= 2:
            path = [.task(parts[1])]
        case "exception" where parts.count >= 2:
            path = [.task(parts[1])]
            appState.debugScreen = "exception"
        case "finish" where parts.count >= 2:
            path = [.task(parts[1])]
            appState.debugScreen = "finish"
        case "live" where parts.count >= 2:
            path = [.task(parts[1])]
            appState.debugScreen = "openLive"
        case "diff" where parts.count >= 3:
            let task = parts[1], file = Int(parts[2]) ?? 0
            Task {
                await appState.loadDiff(task)
                if let diff = appState.diff(task).value, let run = diff.run,
                   let entry = diff.files.first(where: { $0.file == file }) {
                    path = [.task(task), .diff(DiffRoute(task: task, run: run, file: entry.file, path: entry.path,
                                                        additions: entry.additions, deletions: entry.deletions))]
                }
            }
        default:
            break
        }
        #endif
    }
}

/// One line about what just happened to a Mac (removed, pairing outcome), with a close button.
struct MacNoticeCard: View {
    let text: String
    let dismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Text(text)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button(action: dismiss) {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.vertical, 8)
        .card()
    }
}

struct LocalNetworkCard: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Allow Local Network for Toolroll")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
            Text("This \(CompanionDeviceName.current) can't reach your Mac on your Wi-Fi until Local Network is on for Toolroll.")
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
            Button("Open Settings") {
                if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            }
            .buttonStyle(OutlineButtonStyle(compact: true))
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }
}

/// Paired, but the account has no passkey yet: approvals can't work until one is set up. Says how to finish, with the
/// Set up act when the Mac's setup window is open for this iPhone. Shown in Work and in place of Approve / Accept.
struct ApprovalsNeedPasskeyCard: View {
    let appState: CompanionAppState

    private var open: Bool { appState.passkeyStatus?.enrollmentOpen == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Approvals need a passkey")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
                .accessibilityAddTraits(.isHeader)
            Text(open
                ? "Your Mac is ready. Save a passkey on this \(CompanionDeviceName.current) to approve plans and accept results here."
                : "On your Mac, open Settings → Phone → Passkey approvals → Set up.")
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.body)
                .fixedSize(horizontal: false, vertical: true)
            if open {
                Button {
                    Task { _ = await appState.enrollPasskey() }
                } label: {
                    if appState.actionInFlight {
                        ProgressView().tint(ToolrollTheme.onInk)
                    } else {
                        Label("Set up passkey", systemImage: "faceid")
                    }
                }
                .buttonStyle(SignalButtonStyle(compact: true))
                .disabled(appState.actionInFlight || !appState.canRunActions)
            }
            if let message = appState.passkeyMessage, message.isError {
                Text(message.text)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
        // Learns when the Mac opens setup (the person clicks Set up there): checks every few seconds while shown.
        .task(id: open) {
            guard !open else { return }
            while !Task.isCancelled {
                if appState.canAutoRefresh { await appState.refreshPasskeyStatus() }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }
}

extension CompanionConnectionState {
    var isUnreachable: Bool {
        if case .unreachable = self { return true }
        return false
    }
}

/// One Work row as a card: an ink chip for what waits on you (or a blue live dot while running), the project and age,
/// the title, and one line of facts (enriched with live `Now`, helper pill, and `+N files` pill when `agents.live` is active).
struct WorkRowCard: View {
    let row: WorkRow
    let steps: StepCards?
    let diff: ResultDiff?
    var liveTile: LiveFleetTile? = nil
    var offline = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        let kind = row.kind
        VStack(alignment: .leading, spacing: kind == .running ? 8 : 6) {
            HStack(spacing: 8) {
                if kind == .running {
                    LiveDot()
                    Text(liveTile?.isPaused == true ? "Paused" : (progress?.label ?? "Running"))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(liveTile?.isPaused == true ? ToolrollTheme.muted : ToolrollTheme.info)
                        .lineLimit(1)
                } else if let chip = kind.chip(for: row) {
                    InkChip(text: chip)
                } else {
                    StatusDotLabel(word: kind.word(for: row), tone: kind.tone, size: .footnote)
                }
                if let project = row.project, !project.isEmpty {
                    Text(project)
                        .font(.footnote.monospaced())
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if kind == .running, let agent = liveTile?.agentLabel {
                    Text(agent)
                        .font(.caption.monospaced())
                        .foregroundStyle(ToolrollTheme.subtle)
                        .lineLimit(1)
                } else if !row.age.isEmpty, !offline {
                    Text(row.age.replacingOccurrences(of: " ago", with: ""))
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
            }

            Text(row.title)
                .font(.system(size: kind.isNeedsYou ? 17 : 16, weight: kind.isNeedsYou ? .semibold : .medium))
                .tracking(kind.isNeedsYou ? -0.2 : 0)
                .foregroundStyle(ToolrollTheme.ink)
                .multilineTextAlignment(.leading)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? 4 : 2)
                .frame(maxWidth: .infinity, alignment: .leading)

            if kind == .running, let tile = liveTile, !offline {
                if let nowLine = tile.peekSummary.now, !nowLine.isEmpty {
                    Text(nowLine)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.body)
                        .lineLimit(1)
                }
                if tile.peekSummary.helperPillText != nil || tile.peekSummary.filesPillText != nil {
                    HStack(spacing: 6) {
                        if let helpers = tile.peekSummary.helperPillText {
                            FleetMetaPill(text: helpers, symbol: "person.2", accent: true)
                        }
                        if let files = tile.peekSummary.filesPillText {
                            FleetMetaPill(text: files, symbol: "doc.text", accent: false)
                        }
                        Spacer(minLength: 0)
                    }
                }
            }

            if kind == .running, let progress {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(ToolrollTheme.raised)
                        Capsule().fill(ToolrollTheme.info)
                            .frame(width: geo.size.width * CGFloat(Double(progress.done) + 0.5) / CGFloat(max(progress.total, 1)))
                    }
                }
                .frame(height: 4)
                .accessibilityLabel("Step \(progress.done + 1) of \(progress.total)")
            } else if let meta {
                HStack(spacing: 6) {
                    if meta.passed { Image(systemName: "checkmark.circle").accessibilityHidden(true) }
                    Text(meta.text).lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
                }
                .font(.subheadline)
                .foregroundStyle(meta.passed ? ToolrollTheme.success : ToolrollTheme.muted)
            }

            if let check = row.checkLine {
                Label(check.text, systemImage: check.symbol)
                    .font(.caption.monospaced())
                    .foregroundStyle(check.tone.hue)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens the task")
    }

    private var progress: (label: String, done: Int, total: Int)? {
        steps.flatMap(PlanSteps.progress)
    }

    /// One line of facts from data the phone has: files and budget for a plan, checks and changes for a result.
    private var meta: (text: String, passed: Bool)? {
        let kind = row.kind
        if offline, kind == .decide { return ("You can read it now and approve when your Mac is back", false) }
        if offline { return nil }
        var parts: [String] = []
        var passed = false
        if kind == .decide, let terms = steps?.waitingTerms {
            if let files = terms.rows.first(where: { $0.label.lowercased() == "files" }), !files.lines.isEmpty {
                parts.append(files.lines.count == 1 ? "1 file" : "\(files.lines.count) files")
            }
            if let cost = terms.rows.first(where: { ["may cost", "budget", "cost"].contains($0.label.lowercased()) }),
               let range = cost.words.range(of: #"\$[0-9]+(?:\.[0-9]+)?"#, options: .regularExpression) {
                parts.append("≤ \(cost.words[range])")
            }
            parts.append("Build starts when you approve")
        } else if kind == .review {
            if let ask = row.askLine?.replacingOccurrences(of: "The result is ready. ", with: "").trimmingTrailingPeriod, !ask.isEmpty {
                parts.append(ask.replacingOccurrences(of: "All ", with: ""))
                passed = ask.localizedCaseInsensitiveContains("passed")
            }
            if let diff, !diff.files.isEmpty {
                let added = diff.files.reduce(0) { $0 + max($1.additions, 0) }
                let removed = diff.files.reduce(0) { $0 + max($1.deletions, 0) }
                parts.append(diff.files.count == 1 ? "1 file" : "\(diff.files.count) files")
                parts.append("+\(added) −\(removed)")
            }
        } else if let ask = row.askLine?.trimmingTrailingPeriod, !ask.isEmpty {
            parts.append(ask)
        }
        return parts.isEmpty ? nil : (parts.joined(separator: " · "), passed)
    }
}

/// Mac unreachable: what's shown is saved, approvals are paused, nothing is queued — and the one useful act.
struct OfflineCard: View {
    let appState: CompanionAppState
    let hint: CompanionUnreachableHint
    let pairAgain: () -> Void
    @State private var showDetails = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Can't reach \(appState.workspaceLabel)")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .accessibilityAddTraits(.isHeader)
                savedLine
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.body)
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: 6) {
                ForEach(hints, id: \.self) { line in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("•").foregroundStyle(ToolrollTheme.muted)
                        Text(line).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .font(.footnote)
            .foregroundStyle(ToolrollTheme.body)
            if showDetails {
                Text(CompanionConnectionPolicy.hintMessage(hint))
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                if appState.isReconnecting {
                    HStack(spacing: 8) { ProgressView(); Text("Trying…") }
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 46)
                } else if hint == .differentMachine {
                    Button("Pair again", action: pairAgain)
                        .buttonStyle(SignalButtonStyle(compact: true))
                } else {
                    Button("Try again") { Task { await appState.retry() } }
                        .buttonStyle(SignalButtonStyle(compact: true))
                        .accessibilityHint("Tries to reach your Mac again.")
                }
                Button(showDetails ? "Hide" : "Details") { withAnimation(.easeOut(duration: 0.16)) { showDetails.toggle() } }
                    .buttonStyle(PillButtonStyle())
                    .frame(minHeight: 44)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    private var savedLine: Text {
        let tail = "Approvals are paused until your Mac is back. Nothing is queued."
        guard let saved = appState.lastUpdated else { return Text(tail) }
        return Text("Showing what you last saw at ")
            + Text(saved.formatted(date: .omitted, time: .shortened)).font(.subheadline.monospaced())
            + Text(". " + tail)
    }

    private var hints: [String] {
        switch hint {
        case .generic, .macOffline, .noPath:
            return [
                "Is your Mac awake and Toolroll open?",
                "Away from its Wi‑Fi? Turn on the hosted relay on your Mac, or use Tailscale.",
            ]
        default:
            return [CompanionConnectionPolicy.hintMessage(hint)]
        }
    }
}

/// Needs you's sort: Newest first or Oldest first, by when each was raised (the Mac sorts and pages it; kept on this
/// device). A pill like the filters beside it; `compact`: the arrows alone, for a narrow sidebar.
struct NeedsOrderMenu: View {
    @Binding var order: NeedsOrder
    var compact = false

    var body: some View {
        Menu {
            Picker("Sort", selection: $order) {
                ForEach(NeedsOrder.allCases) { one in Text(one.title).tag(one) }
            }
        } label: {
            HStack(spacing: 4) {
                if !compact { Text(order.title) }
                Image(systemName: compact ? "arrow.up.arrow.down" : "chevron.up.chevron.down")
                    .font(compact ? .subheadline.weight(.medium) : .caption2.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ToolrollTheme.ink)
            .padding(.horizontal, compact ? 10 : 14)
            .frame(minHeight: 36)
            .background(Capsule().fill(ToolrollTheme.surface))
            .overlay { Capsule().strokeBorder(ToolrollTheme.border, lineWidth: 1) }
            .contentShape(Capsule())
        }
        .accessibilityLabel("Sort")
        .accessibilityValue(order.title)
    }
}

/// Work's project filter: every project, or one (its name on the button while chosen).
struct WorkProjectMenu: View {
    @Binding var project: WorkProject?
    let choices: [WorkProject]

    var body: some View {
        Menu {
            Picker("Project", selection: $project) {
                Text("All projects").tag(WorkProject?.none)
                ForEach(choices) { one in Text(one.name).tag(WorkProject?.some(one)) }
            }
        } label: {
            HStack(spacing: 4) {
                if let project {
                    Text(project.name).lineLimit(1).truncationMode(.middle).frame(maxWidth: 120)
                } else {
                    Image(systemName: "folder").accessibilityHidden(true)
                }
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ToolrollTheme.ink)
            .padding(.horizontal, 10)
            .frame(minHeight: 36)
            .background(Capsule().fill(ToolrollTheme.surface))
            .overlay { Capsule().strokeBorder(project == nil ? ToolrollTheme.border : ToolrollTheme.ink, lineWidth: 1) }
            .contentShape(Capsule())
        }
        .accessibilityLabel("Project")
        .accessibilityValue(project?.name ?? "All projects")
    }
}

/// A waiting ask inside the grouped Needs you card that isn't a task.
struct NeedOnlyRow: View {
    let need: NeedRow
    var onDismiss: (@MainActor (String) async -> (ok: Bool, message: String))? = nil
    @State private var dismissal: LoadPhase = .idle

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                InkChip(text: word)
                if let project = need.project, !project.isEmpty {
                    Text(project)
                        .font(.caption.monospaced())
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if !need.age.isEmpty {
                    Text(need.age)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(ToolrollTheme.subtle)
                }
            }
            Text(verbatim: need.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
            if let quote = need.agentQuote {
                let byLine = (quote.count ?? 1) > 1
                    ? "\(quote.attribution) (\(quote.count ?? 1) reports)"
                    : quote.attribution
                HStack(alignment: .top, spacing: 8) {
                    Rectangle()
                        .fill(ToolrollTheme.hairline)
                        .frame(width: 2)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: byLine)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(ToolrollTheme.muted)
                        Text(verbatim: quote.text)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            if let line = (need.line ?? need.reason)?.trimmingTrailingPeriod {
                Text(verbatim: line)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .lineLimit(2)
            }
            if let onDismiss, need.id.hasPrefix("harness-problem:") {
                Button(dismissal == .loading ? "Dismissing…" : "Dismiss") {
                    dismissal = .loading
                    Task {
                        let result = await onDismiss(need.id)
                        dismissal = result.ok ? .idle : .failed(result.message)
                    }
                }
                .buttonStyle(OutlineButtonStyle(compact: true))
                .disabled(dismissal == .loading)
                if case .failed(let message) = dismissal {
                    Text(verbatim: message)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                Label("Open Toolroll on your Mac to answer", systemImage: "lock")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.subtle)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
        .accessibilityElement(children: need.id.hasPrefix("harness-problem:") ? .contain : .combine)
    }

    private var word: String {
        switch need.group {
        case .review: return "Review"
        case .unblock: return "Unblock"
        default: return "Decide"
        }
    }
}

/// Compact pill for live fleet metrics (`2 helpers`, `+4 files`) tinted with the user's Signal accent.
struct FleetMetaPill: View {
    let text: String
    let symbol: String
    var accent: Bool = false
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.caption2.weight(.semibold))
                .accessibilityHidden(true)
            Text(text)
                .font(.caption.monospacedDigit().weight(.medium))
                .lineLimit(1)
        }
        .foregroundStyle(accent ? appearance.signalText : ToolrollTheme.ink)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(
            Capsule().fill(accent ? appearance.signalSoft : ToolrollTheme.raised)
        )
        .overlay(
            Capsule().strokeBorder(accent ? appearance.signal.opacity(0.28) : ToolrollTheme.border, lineWidth: 1)
        )
    }
}

/// Long-press Peek preview + quick actions (`Watch live`, `Pause`/`Resume`, `Stop`, `Open`).
struct WorkRowPeekContextMenu: ViewModifier {
    let appState: CompanionAppState
    let row: WorkRow
    let steps: StepCards?
    let liveTile: LiveFleetTile?
    let onOpen: () -> Void
    let onWatchLive: (Int) -> Void
    /// The run a Stop was tapped for, waiting on the confirmation.
    @State private var stopRun: Int?
    @State private var failure: Failure?

    private var activeRunId: Int? {
        if let run = liveTile?.runId, run > 0 { return run }
        if let run = steps?.liveRun { return run }
        return nil
    }

    private var isPaused: Bool {
        liveTile?.isPaused == true || row.status.token.contains("paused")
    }

    func body(content: Content) -> some View {
        content.contextMenu {
            if let runId = activeRunId, !appState.isOffline {
                Button {
                    onWatchLive(runId)
                } label: {
                    Label("Watch live", systemImage: "waveform.path.ecg")
                }
            }
            if let runId = activeRunId, row.kind == .running || liveTile?.isActive == true, appState.canRunActions {
                let resuming = isPaused
                Button {
                    Task {
                        do {
                            if resuming {
                                _ = try await appState.resumeLiveTask(taskId: row.id, run: runId)
                            } else {
                                _ = try await appState.pauseTask(taskId: row.id, run: runId)
                            }
                        } catch {
                            failure = Failure(title: resuming ? "Couldn't resume" : "Couldn't pause", message: loadFailureMessage(error))
                        }
                    }
                } label: {
                    Label(resuming ? "Resume" : "Pause", systemImage: resuming ? "play.fill" : "pause.fill")
                }
            }
            if let runId = activeRunId, appState.canRunActions {
                Button(role: .destructive) {
                    stopRun = runId
                } label: {
                    Label("Stop", systemImage: "stop.fill")
                }
            }
            Button(action: onOpen) {
                Label("Open", systemImage: "arrow.up.right.square")
            }
        } preview: {
            PeekSummaryPreviewCard(row: row, steps: steps, liveTile: liveTile)
        }
        // Stop ends the attempt: ask first, and send only after the person confirms.
        .confirmationDialog("Stop this task?", isPresented: Binding(get: { stopRun != nil }, set: { if !$0 { stopRun = nil } }), titleVisibility: .visible, presenting: stopRun) { run in
            Button("Stop task", role: .destructive) {
                stopRun = nil
                Task {
                    do {
                        _ = try await appState.stopTask(taskId: row.id, run: run)
                    } catch {
                        failure = Failure(title: "Couldn't stop", message: loadFailureMessage(error))
                    }
                }
            }
            Button("Cancel", role: .cancel) { stopRun = nil }
        } message: { _ in
            Text(row.title)
        }
        .alert(failure?.title ?? "", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } }), presenting: failure) { _ in
            Button("OK", role: .cancel) { failure = nil }
        } message: { failure in
            Text(failure.message)
        }
    }

    /// What the Mac said when Pause, Resume or Stop didn't go through (its plain message, never swallowed).
    private struct Failure: Equatable {
        let title: String
        let message: String
    }
}

/// Concise Layer-1 Peek preview card rendered on long-press (Signal design language, zero amber).
struct PeekSummaryPreviewCard: View {
    let row: WorkRow
    let steps: StepCards?
    let liveTile: LiveFleetTile?
    @Environment(\.toolrollAppearance) private var appearance

    private var summary: PeekSummary {
        if let tile = liveTile { return tile.peekSummary }
        let buildCard = steps?.cards?.first(where: { $0.key == .build })
        let agentParts: [String] = [buildCard?.agent?.provider, buildCard?.agent?.model]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
        let agent = agentParts.joined(separator: " / ")
        return PeekSummary(
            title: row.title,
            state: row.status.label,
            role: "builder",
            agentLine: agent.isEmpty ? nil : agent,
            now: row.detail ?? row.askLine,
            subagentCount: 0,
            changedFiles: 0,
            startedAt: buildCard?.startedAt
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if row.kind == .running {
                    LiveDot()
                    Text(liveTile?.isPaused == true ? "Paused" : summary.role.capitalized)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(liveTile?.isPaused == true ? ToolrollTheme.muted : ToolrollTheme.info)
                } else {
                    StatusDotLabel(word: row.status.label, tone: row.kind.tone, size: .caption)
                }
                if let project = row.project, !project.isEmpty {
                    Text(project)
                        .font(.caption.monospaced())
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                if let agent = summary.agentLine {
                    Text(agent)
                        .font(.caption.monospaced())
                        .foregroundStyle(ToolrollTheme.subtle)
                        .lineLimit(1)
                }
            }

            Text(summary.title)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let now = summary.now, !now.isEmpty {
                Text(now)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.body)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if summary.helperPillText != nil || summary.filesPillText != nil || (summary.insertions != nil && summary.deletions != nil) {
                HStack(spacing: 6) {
                    if let helpers = summary.helperPillText {
                        FleetMetaPill(text: helpers, symbol: "person.2", accent: true)
                    }
                    if let files = summary.filesPillText {
                        FleetMetaPill(text: files, symbol: "doc.text", accent: false)
                    }
                    if let ins = summary.insertions, let del = summary.deletions, ins > 0 || del > 0 {
                        HStack(spacing: 4) {
                            Text("+\(ins)").foregroundStyle(ToolrollTheme.success)
                            Text("−\(del)").foregroundStyle(ToolrollTheme.danger)
                        }
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .padding(.leading, 2)
                    }
                    Spacer(minLength: 0)
                }
            }

            if let started = RelativeTime.date(summary.startedAt) {
                Text("Started \(RelativeTime.ago(started))")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.subtle)
            }
        }
        .padding(16)
        .frame(width: 320, alignment: .leading)
        .background(ToolrollTheme.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(appearance.signal.opacity(0.22), lineWidth: 1)
        )
    }
}

