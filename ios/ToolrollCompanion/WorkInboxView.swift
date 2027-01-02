import SwiftUI
import enum ToolrollShared.SendSetup
import UIKit
import ToolrollCompanionCore
import enum ToolrollShared.HostBadgePolicy
import class ToolrollShared.LiveRead
import enum ToolrollShared.RepoPill
import enum ToolrollShared.ThreadBucket
import ToolrollSharedUI

enum WorkFilter: String, CaseIterable, Identifiable {
    case needsYou
    case running
    case queued
    case done
    case archived
    case all

    var id: String { rawValue }

    var title: String {
        switch self {
        case .needsYou: return Vocabulary.Groups.you
        case .all: return "All"
        case .running: return "Running"
        case .queued: return "Queued"
        case .archived: return "Archived"
        case .done: return Vocabulary.Groups.done
        }
    }

    var compactTitle: String {
        switch self {
        case .needsYou: return "Needs"
        case .all: return "All"
        case .running: return "Running"
        case .queued: return "Queued"
        case .archived: return "Archived"
        case .done: return Vocabulary.Groups.done
        }
    }

    var view: WorkView {
        switch self {
        case .needsYou: return .needsYou
        case .all: return .all
        case .running: return .running
        case .queued: return .queued
        case .archived: return .archived
        case .done: return .completed
        }
    }
}

struct WorkInboxView: View {
    @Bindable var appState: CompanionAppState
    @State private var selection = ThreadPicker()
    @State private var rowPosition = SelectionPosition()
    @State private var filter: WorkFilter = .all
    @State private var showSettings = false
    @State private var showCanvas = false
    @State private var showBrowser = false
    @State private var showWorkflows = false
    @State private var showNewTask = false
    /// A workflow just started, opened once the New task sheet is gone.
    @State private var startedRun: String?
    @State private var promptFocused = false
    @State private var composerHeight: CGFloat = 0
    @State private var filingPrompt = ""
    @State private var filingScope: String?
    @State private var showActivity = false
    @State private var showPages = false
    @State private var activity: [WorkRow]?
    @State private var activityFailure: String?
    @State private var activityRetry = 0
    @State private var activityCached = false
    @Environment(\.scenePhase) private var scenePhase
    /// DEBUG `--screen canvas:<project id>:<name>[:<screen id>[@dark][@pin]]` opens that project's screens (and one of them).
    @State private var canvasDebugProject: CanvasProject?
    @State private var canvasDebugScreen: String?
    @State private var showScanner = false
    @State private var path: [Route] = []
    @State private var refreshed = 0
    @State private var confirmRemove = false
    @State private var pairedFromHere = false
    @State private var showAllMacs = false
    @State private var showProjects = false
    @State private var showAdvice = false
    @State private var adviceCount = 0
    @State private var adviceFailed = false
    @State private var adviceRead = UUID()
    @State private var watchTarget: LiveWatchTarget?
    /// Which "Up first" lists are open.
    @State private var folds = ForYouFolds()
    @State private var workReload = LiveRead()
    @State private var rowDialogs = RowActionDialogs()
    @State private var collapsedSectionNames: Set<String> = ["Done", "Finished", "Settled"]

    struct LiveWatchTarget: Identifiable {
        let taskId: String
        let run: Int
        let title: String
        var id: String { "\(taskId)#\(run)" }
    }

    private func openWorkflowRun(_ href: String) {
        if href.hasPrefix("/t/") {
            let taskId = String(href.dropFirst(3)).split(separator: "?").first.map(String.init) ?? ""
            if !taskId.isEmpty { openTask(taskId); return }
        }
        Task {
            if let error = await appState.openFlowDecision(href: href) {
                appState.notice = error
            }
        }
    }

    private var page: Loadable<InboxPage> { appState.inbox(filter.view) }

    #if DEBUG
    private static let homeTestWidth = [320, 375, 390].first { ProcessInfo.processInfo.arguments.contains("--home-width-\($0)") }.map { CGFloat($0) }
    #endif

    /// Compact project scope control placed directly in the single navigation bar row.
    @ViewBuilder
    private var navScopeControl: some View {
        let shortTitle = appState.workProject?.name ?? (appState.isDemoMode ? "Demo" : headerTitle)
        if canFilterProjects || appState.isPaired {
            Menu {
                titleMenuItems
            } label: {
                HStack(spacing: 2) {
                    Text(verbatim: shortTitle)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.textPrimary)
                        .lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(DesignTokens.textSecondaryOpaque)
                        .accessibilityHidden(true)
                }
                .dynamicTypeSize(...DynamicTypeSize.large)
                .contentShape(Rectangle())
            }
            .accessibilityLabel([headerTitle, headerSubtitle].compactMap { $0 }.joined(separator: ", "))
            .accessibilityIdentifier("home.scope")
        } else {
            Text(verbatim: shortTitle)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(DesignTokens.textPrimary)
                .lineLimit(1)
                .accessibilityIdentifier("home.scope")
        }
    }

    private var listHeader: some View {
        Section {
            if let notice = appState.notice, appState.isPaired {
                MacNoticeCard(text: notice) { appState.notice = nil }
            }
            if case .unreachable(let hint) = appState.connection {
                if appState.isRestartingUpdate {
                    RestartingCard(appState: appState)
                } else if appState.localNetworkDenied {
                    LocalNetworkCard()
                } else {
                    OfflineCard(appState: appState, hint: hint) { promptFocused = false; showScanner = true }
                }
            }
            if appState.isTerminal {
                terminalCard
            } else {
                if appState.approvalsNeedPasskey { ApprovalsNeedPasskeyCard(appState: appState) }
                if isStatusNarrowed, !appState.isOffline || filter == .archived { statusFilterLine }
            }
        }
        .background { DisableListPrefetch(position: rowPosition).allowsHitTesting(false).accessibilityHidden(true) }
        .buttonStyle(.borderless)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: DesignTokens.spaceSm, trailing: 0))
        .listRowBackground(Color.clear)
        .listSectionSpacing(DesignTokens.spaceXs)
    }

    private struct Display {
        let page: InboxPage?
        let sections: [WorkSection]
        let rows: [String: WorkRow]
    }

    private var display: Display {
        let value = displayedPage
        let grouped = value?.groups == nil ? [] : value?.rows ?? []
        return Display(page: value, sections: value.map(visibleSections) ?? [],
                       rows: Dictionary(grouped.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last }))
    }

    private func selectionBars(_ display: Display) -> ThreadSelectionBars {
        ThreadSelectionBars(app: appState, picker: selection, title: "For you",
                            targets: selection.active ? selectionTargets(display) : [], showsTitle: false, keyboardVisible: promptFocused,
                            place: filter.rawValue) { promptFocused = false }
    }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("WorkInboxView")
            DebugScrollBenchMetrics.mark("WorkInboxView.body")
            #endif
        }()
        let shown: Display = {
            #if DEBUG
            DebugScrollBenchMetrics.withSpan("WorkInboxView.display") { display }
            #else
            display
            #endif
        }()
        let chats = activeChats
        return NavigationStack(path: $path) {
            VStack(spacing: 0) {
                ThreadList(picker: selection) {
                    listHeader
                        .disabled(selection.active)
                        .selectionDisabled()
                    if !appState.isTerminal {
                        content(shown, hasChats: !chats.isEmpty)
                        if !chats.isEmpty {
                            let expanded = sectionExpansionBinding(for: "Threads")
                            Section {
                                if expanded.wrappedValue {
                                    ForEach(chats) { item in
                                        LiveDirectThreadRow(
                                            box: appState.leadChat.directItemBox(item.id),
                                            fallback: item,
                                            defaultHost: appState.workspaceLabel,
                                            offline: appState.isOffline,
                                            selecting: selection.active
                                        ) {
                                            appState.leadChat.openThread(.direct(item.id), from: .work)
                                        }
                                        .environment(\.showsStaleData, appState.connection == .connecting || appState.leadChat.directListStale)
                                        .selectionDisabled()
                                        .opacity(selection.active ? 0.5 : 1)
                                        .listRowInsets(EdgeInsets(top: 6, leading: DesignTokens.spaceLg, bottom: 6, trailing: DesignTokens.spaceLg))
                                    }
                                }
                            } header: {
                                CollapsibleBucketHeader(title: "Threads", count: chats.count, isExpanded: expanded)
                                    .textCase(nil)
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .listSectionSpacing(.compact)
                .scrollPauseGate(appState.scrollGate, surface: "for-you")
                .onChange(of: filter, initial: true) { _, next in appState.activeWorkView = next.view }
                .onChange(of: appState.chatScope) { _, _ in
                    rowPosition.clear()
                    folds = ForYouFolds()
                }
                .onChange(of: appState.workProject?.id) { rowPosition.clear() }
                .onChange(of: page.value?.groups?.groups ?? [], initial: true) { _, groups in folds.keep(groups) }
                .listGutter()
                .contentMargins(.top, 0, for: .scrollContent)
                .contentMargins(.bottom, DesignTokens.spaceMd + (selection.active ? composerHeight : 0), for: .scrollContent)
                .environment(\.showsStaleData, appState.isOffline || appState.connection == .connecting)
                .refreshable {
                    guard !appState.isTerminal else { return }
                    await appState.loadInbox(filter.view)
                    await loadAdvice()
                    if filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
                    if shouldRefreshRunning { await appState.loadInbox(.running, quiet: true) }
                    await appState.loadDecideDeck(quiet: appState.decideDeckState.value != nil)
                    await appState.loadLists()
                    await appState.leadChat.readDirectList()
                    await appState.loadWorkProjects()
                    await appState.loadLiveFleet(afterAction: true)
                    if page.phase == .loaded { refreshed += 1 }
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .softTopScrollEdge(toolbarBackdrop: false)
            .safeAreaInset(edge: .top, spacing: 0) {
                SessionIndicatorBar()
            }
            .composerBar(softEdge: true) {
                VStack(spacing: 0) {
                    DecisionUndoBar(desk: appState.decisions)
                    if !appState.isTerminal && !selection.active {
                        HomeWorkComposer(app: appState, chat: appState.leadChat, canStartWork: canStartWork,
                                         promptFocused: $promptFocused, openRun: openWorkflowRun)
                            .id([appState.chatScope, appState.workProject?.id])
                            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerHeight = $0 }
                    }
                }
            }
            .modifier(DecisionsOnScreen(desk: appState.decisions, open: appState.leadChat.tab == .work && path.isEmpty && !showAllMacs
                                        && !isStatusNarrowed && !selection.active && !appState.isTerminal))
            .onDisappear { promptFocused = false; rowPosition.clear() }
            .onChange(of: appState.chatScope, initial: true) { _, _ in
                showActivity = false
                activity = nil
                appState.leadChat.prepareHomeDraft()
                if filingScope != appState.chatScope {
                    filingScope = nil
                    filingPrompt = ""
                    showNewTask = false
                }
            }
            .sensoryFeedback(.success, trigger: refreshed)
            .modifier(CountDownFeedback(count: appState.needsCount ?? 0, muted: appState.archiveVisibility.refreshing))
            .navigationBarTitleDisplayMode(.inline)
            .modifier(selectionBars(shown))
            .rowActionDialogs(rowDialogs, app: appState)
            .toolbar { if !selection.active { workToolbar } }
            .onChange(of: appState.isOffline) { _, offline in if offline { showActivity = false } }
            .navigationDestination(for: Route.self) { route in
                RouteScreen(appState: appState, route: route)
            }
            .onChange(of: SystemRouter.shared.generation) { _, _ in
                showAllMacs = false
                showProjects = false
                showAdvice = false
                showActivity = false
            }
            .systemInboxRoutes(filter: $filter, path: $path)
            .onChange(of: path) { SystemRouter.shared.cancelAlert() }
            .onChange(of: filter) { rowPosition.clear(); SystemRouter.shared.cancelAlert() }
            .cancelAlertOnPresentation(watchTarget != nil || showSettings || showCanvas || showBrowser || showWorkflows ||
                      showNewTask || showActivity || showScanner || showAllMacs || showProjects || showAdvice)
            .onChange(of: appState.needsOrder) { _, _ in
                // Changing the order reloads Needs you in AppState. All also uses that order.
                if filter == .all { Task { await appState.loadInbox(.all) } }
                Task { await appState.loadDecideDeck(quiet: appState.decideDeckState.value != nil) }
            }
            .onChange(of: appState.needsCount) { _, _ in
                guard appState.leadChat.tab == .work, !appState.isOffline else { return }
                Task { await appState.loadDecideDeck(quiet: true) }
            }
            .task(id: "\(filter.rawValue)#\(appState.refreshTick)#\(appState.isDemoMode)#\(appState.workProject?.id ?? "")#\(appState.leadChat.tab == .work)") {
                guard appState.leadChat.tab == .work, !appState.isTerminal else { return }
                if filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
                async let advice: Void = loadAdvice()
                async let deck = appState.loadDecideDeck(quiet: appState.decideDeckState.value != nil)
                await appState.loadInbox(filter.view, quiet: page.value != nil)
                _ = await (deck, advice)
                if shouldRefreshRunning {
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
                    if appState.leadChat.tab == .work && appState.needsTimedRefresh { await reloadQuietly() }
                }
            }
            .background {
                LiveWorkTickObserver(app: appState) {
                    guard appState.leadChat.tab == .work, appState.canAutoRefresh else { return }
                    Task { await reloadQuietly(fromLive: true) }
                }
            }
            #if DEBUG
            // DEBUG only, for screenshots: `--screen settings` opens Settings once.
            .task { if appState.debugScreen == "settings" { appState.debugScreen = nil; promptFocused = false; showSettings = true } }
            #endif
            .sheet(isPresented: $showActivity) {
                activitySheet
            }
            .modifier(PagesSheet(app: appState, showing: $showPages))
            .sheet(isPresented: $showSettings) {
                SettingsView(appState: appState)
            }
            .sheet(isPresented: $showWorkflows) {
                PhoneWorkflowSheet(app: appState, onOpenRun: openWorkflowRun)
            }
            .sheet(isPresented: $showNewTask, onDismiss: {
                if let href = startedRun { startedRun = nil; openWorkflowRun(href) }
            }) {
                NewTaskView(appState: appState, prompt: filingPrompt, onPromptFiled: {
                    if filingScope == appState.chatScope, appState.leadChat.homeDraft == filingPrompt {
                        appState.leadChat.homeDraft = ""
                    }
                }) { made in
                    guard filingScope == appState.chatScope else { return }
                    if let task = made.task { openTask(task) } else { startedRun = made.flowHref }
                    Task { await appState.loadInbox(filter.view, quiet: true) }
                }
            }
            .fullScreenCover(isPresented: $showCanvas) {
                CanvasHomeView(appState: appState, openProject: canvasDebugProject, openScreen: canvasDebugScreen)
            }
            .fullScreenCover(isPresented: $showBrowser) {
                BrowserHomeView(appState: appState)
            }
            .sheet(isPresented: $showScanner) {
                PairingScannerSheet(deviceName: $appState.deviceName) { payload in
                    showScanner = false
                    appState.startPairing(payload: payload)
                }
            }
            .sheet(isPresented: $showProjects) { ProjectsSheet(appState: appState) }
            .sheet(isPresented: $showAdvice, onDismiss: { Task { await loadAdvice() } }) {
                let scope = appState.chatScope
                AdviceReview(requests: {
                    try await appState.chatFetch(scope: scope) { try await $0.pendingRequests() }
                }) { id, send in
                    guard scope == appState.chatScope, appState.canRunActions else { throw CompanionMacRoutingError.notActive }
                    try await appState.chatFetch(scope: scope) { try await $0.decideAdvice(id: id, send: send) }
                }.id(scope)
            }
            .navigationDestination(isPresented: $showAllMacs) {
                AllMacsView(appState: appState) { showAllMacs = false }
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
        #if DEBUG
        .frame(width: appState.isDemoMode ? Self.homeTestWidth : nil)
        // UIKit measures the title's margin from the window edge, so a narrow test screen has to start there.
        .frame(maxWidth: .infinity, alignment: .leading)
        #endif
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

    /// Whether Running should be refreshed alongside the active inbox so Live Activity never relies
    /// on a stale Running page or an All page that truncated before finishing running rows.
    private var shouldRefreshRunning: Bool {
        if filter == .needsYou { return true }
        guard filter == .all else { return false }
        if appState.latestInbox(.running).value != nil { return true }
        if let allPage = appState.latestInbox(.all).value,
           allPage.next != nil,
           !allPage.rows.contains(where: { ($0.rank ?? 0) > 1 }) {
            return true
        }
        return false
    }

    /// The lists on show and the running fleet, coalesced into at most one read per visible resource.
    private func reloadQuietly(fromLive: Bool = false) async {
        await workReload.request {
            await appState.loadLists(quiet: true)
            if !isStatusNarrowed {
                await appState.loadDecideDeck(quiet: true)
                await loadAdvice()
            }
            if !fromLive || filter != .needsYou { await appState.loadInbox(filter.view, quiet: true) }
            if !fromLive && filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
            if shouldRefreshRunning { await appState.loadInbox(.running, quiet: true) }
            await appState.loadLiveFleet(quiet: true)
        }.value
    }

    /// Waiting cards load as they become visible. Keep the running rows ready below the deck.
    private func prefetchRowDetails() async {
        guard !appState.isOffline else { return }
        let runningRows = filter == .all ? [] : (appState.inbox(.running).value?.rows ?? [])
        let rows = (page.value?.rows ?? []) + runningRows
        var seen = Set<String>()
        let wanted = rows.filter { $0.kind == .running && seen.insert($0.id).inserted }.prefix(6)
        let app = appState
        await withTaskGroup(of: Void.self) { group in
            for row in wanted where app.steps(row.id).value == nil {
                group.addTask {
                    await CompanionRelayClient.$speculative.withValue(true) {
                        await app.loadSteps(row.id, quiet: true)
                    }
                }
            }
        }
    }

    // MARK: Header

    private var activitySheet: some View {
        NavigationStack {
            Group {
                if let activityFailure {
                    VStack(spacing: 12) {
                        Text(verbatim: activityFailure)
                        Button("Try again") { activityRetry += 1 }.buttonStyle(PillButtonStyle())
                    }.padding()
                } else if let activity {
                    activityList(activity)
                        .disabled(activityCached)
                        .safeAreaInset(edge: .top, spacing: 0) {
                            if activityCached { StaleDataBanner(lastUpdated: nil) }
                        }
                } else {
                    ProgressView()
                }
            }
            .runningUsage(appState, visible: showActivity)
            .phoneTitle("Activity")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showActivity = false }
                }
            }
        }
        .themedSheetBackground()
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task(id: scenePhase == .active ? "\(activityRetry)-\(appState.refreshTick)-\(appState.liveWorkTick)" : nil) {
            guard scenePhase == .active else {
                activityCached = activity != nil
                return
            }
            let scope = appState.chatScope
            activityFailure = nil
            do {
                let response = try await appState.chatFetch(scope: scope) { source in
                    try await source.workRows(view: .all, cursor: nil)
                }
                guard !Task.isCancelled, appState.chatScope == scope else { return }
                activity = response.rows
                activityCached = false
            } catch {
                guard !Task.isCancelled, appState.chatScope == scope else { return }
                activityFailure = loadFailureMessage(error)
            }
        }
    }

    private func activityList(_ rows: [WorkRow]) -> some View {
        let lists = appState.lists
        let entries = rows.compactMap { row -> (row: WorkRow, item: WorkActivity)? in
            if appState.usesDemoData && lists["task:" + row.id].hidden { return nil }
            guard let item = WorkActivity(task: row.id, title: row.title, project: row.project,
                                          tone: row.workStatus(steps: nil), waiting: row.kind.isNeedsYou) else { return nil }
            return (row, item)
        }
        return List {
            if entries.isEmpty {
                ContentUnavailableView("No recent activity", systemImage: "tray")
                    .listRowBackground(Color.clear)
            }
            ForEach(WorkActivity.Section.allCases, id: \.self) { section in
                let group = entries.filter { $0.item.section == section }
                if !group.isEmpty {
                    Section(section.rawValue) {
                        ForEach(lists.ordered(group) { "task:" + $0.row.id }, id: \.row.id) { entry in
                            activityButton(entry.row, item: entry.item)
                                .themedRowSurface()
                        }
                    }
                }
            }
        }
        .themedGroupedSurface()
    }

    private func activityButton(_ row: WorkRow, item: WorkActivity) -> some View {
        let open = { showActivity = false; openTask(row.id) }
        return Button(action: open) {
            HStack {
                WorkStatusSymbol(item.tone)
                VStack(alignment: .leading) {
                    Text(item.title).font(.body.weight(.medium))
                    if let project = item.project { Text(project).font(.footnote).foregroundStyle(.secondary) }
                    if row.kind == .running, let tile = appState.liveTile(for: row.id), tile.isActive {
                        SessionUsageLabel(run: tile.runId)
                    }
                }
                Spacer(minLength: 0)
                RowPin(appState.lists["task:" + row.id] == .pinned)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("activity.task." + row.id)
        .accessibilityValue(item.tone == .failed ? "Failed" : item.section.rawValue)
        .modifier(WorkRowPeekContextMenu(appState: appState, row: row, steps: appState.steps(row.id).value,
                                         liveTile: appState.liveTile(for: row.id), onOpen: open, onWatchLive: { run in
            showActivity = false
            watchTarget = LiveWatchTarget(taskId: row.id, run: run, title: row.title)
        }, onFiled: { activity?.removeAll { $0.id == row.id } }))
    }

    private func startTask() {
        promptFocused = false
        filingScope = appState.chatScope
        filingPrompt = appState.leadChat.homeDraft
        showNewTask = true
    }

    /// New task shows once the Mac says it takes filings from the phone (work.v1), and in the demo (which says it can't).
    private var canStartWork: Bool {
        guard !appState.isTerminal, !appState.isOffline else { return false }
        return appState.isDemoMode || appState.macFeatures?.contains(WorkFeature.flag) == true
    }

    private var canFilterProjects: Bool {
        !appState.isOffline && !appState.isTerminal && (appState.workProjectChoices.count >= 2 || appState.workProject != nil)
    }

    private var showsMacAsTitle: Bool {
        if !appState.isPaired && !appState.isDemoMode { return false }
        if appState.isTerminal || appState.connection == .connecting { return true }
        if !appState.isDemoMode, appState.workProject == nil, appState.workProjectChoices.isEmpty,
           let features = appState.macFeatures, !features.contains(WorkFeature.flag) {
            return true
        }
        return false
    }

    private var headerTitle: String {
        if !appState.isPaired && !appState.isDemoMode { return "Not paired" }
        if showsMacAsTitle { return appState.workspaceLabel }
        if let project = appState.workProject { return project.name }
        if appState.workProjectChoices.count == 1, let only = appState.workProjectChoices.first {
            return only.name
        }
        return "All projects"
    }

    private var headerSubtitle: String? {
        guard appState.isPaired || appState.isDemoMode else { return nil }
        if appState.isTerminal { return "Not connected" }
        if appState.isOffline {
            let state = appState.isRestartingUpdate ? "Restarting…" : appState.isReconnecting ? "Reconnecting…" : "Can't reach"
            return appState.isDemoMode ? state : "\(appState.workspaceLabel) · \(state)"
        }
        if appState.connection == .connecting { return "Connecting…" }
        if appState.isReconnecting && !appState.isDemoMode {
            return "\(appState.workspaceLabel) · Reconnecting…"
        }
        if appState.isDemoMode { return "Demo" }
        if appState.hasSeveralMacs && !showsMacAsTitle { return appState.workspaceLabel }
        return nil
    }

    @ViewBuilder private var titleMenuItems: some View {
        if canFilterProjects {
            Button { promptFocused = false; showProjects = true } label: {
                Label("Projects", systemImage: "folder")
                Text(appState.workProject?.name ?? "All projects")
            }
        }
        if appState.isPaired {
            MacSwitcherItems(appState: appState, showAllMacs: { promptFocused = false; showAllMacs = true },
                             pairAnother: { promptFocused = false; showScanner = true })
        }
    }

    @ToolbarContentBuilder
    private var workToolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            navScopeControl
        }
        if !appState.isTerminal, !appState.isOffline || filter == .archived {
            ToolbarItem(placement: .principal) {
                filterControl
                    .dynamicTypeSize(...DynamicTypeSize.xLarge)
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            if !appState.isTerminal {
                Menu("More", systemImage: "ellipsis") {
                    if !appState.isOffline {
                        Button("Activity", systemImage: "waveform.path.ecg") {
                            if activity == nil, appState.workProject == nil, appState.needsOrder == .newest,
                               let page = appState.latestInbox(.all).value, !page.firstPageIds.isEmpty {
                                let firstPage = Set(page.firstPageIds)
                                activity = page.rows.filter { firstPage.contains($0.id) }
                            }
                            activityCached = activity != nil
                            activityFailure = nil
                            promptFocused = false
                            showActivity.toggle()
                        }
                        .keyboardShortcut(".", modifiers: .command)
                    }
                    if appState.canOpenPages {
                        PagesButton(app: appState, showing: $showPages)
                    }
                    Divider()
                    Button("Roadmap", systemImage: "rectangle.split.3x1") {
                        promptFocused = false
                        appState.leadChat.selectTab(.roadmap)
                    }
                    if canStartWork { Button("New task", systemImage: "square.and.pencil", action: startTask) }
                    if allowsSelection {
                        Button("Select", systemImage: "checkmark.circle") { selection.enter() }
                            .disabled(!appState.canSelectThreads)
                    }
                    Button("Settings", systemImage: "slider.horizontal.3") { promptFocused = false; showSettings = true }
                    if !appState.isOffline {
                        Section("Status") {
                            // Needs you and All live on the segmented control; this narrows All.
                            Picker("Status", selection: $filter) {
                                Text("Any status").tag(scope.wrappedValue)
                                Text("Running").tag(WorkFilter.running)
                                Text("Queued").tag(WorkFilter.queued)
                                Text("Finished").tag(WorkFilter.done)
                                if appState.supportsLists { Text("Archived").tag(WorkFilter.archived) }
                            }
                            .pickerStyle(.inline)
                        }
                        if InboxTicket.ordered(filter.view) {
                            Menu("Sort waiting tasks", systemImage: "arrow.up.arrow.down") {
                                Picker("Sort", selection: $appState.needsOrder) {
                                    ForEach(NeedsOrder.allCases) { one in Text(one.title).tag(one) }
                                }
                            }
                        }
                    }
                    Section("Tools") {
                        PhoneWorkflowToolbarButton(app: appState, presented: $showWorkflows)
                        if appState.supportsPhoneTerminals {
                            Button("Terminals", systemImage: "terminal") {
                                promptFocused = false
                                path.append(.terminals(project: appState.workProject?.name))
                            }
                        }
                        Button("Browser", systemImage: "globe") { promptFocused = false; showBrowser = true }
                        Button("Canvas", systemImage: "square.grid.2x2") { promptFocused = false; showCanvas = true }
                    }
                }
                .accessibilityLabel("More")
                .accessibilityValue([headerTitle, headerSubtitle, moreMenuValue].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", "))
            } else {
                Button("Settings", systemImage: "slider.horizontal.3") { promptFocused = false; showSettings = true }
            }
        }
    }

    private var allowsSelection: Bool { UIDevice.current.userInterfaceIdiom == .phone && filter != .archived && appState.supportsLists }

    private var displayedPage: InboxPage? {
        var value = page.value
        if filter != .archived { value?.removeArchived(appState.archiveVisibility.pending) }
        return value
    }

    private func selectionTargets(_ display: Display) -> [ThreadTarget] {
        guard let value = display.page else { return [] }
        let groups = filter == .needsYou || filter == .all ? value.groups : nil
        var targets = [ThreadTarget]()
        for group in groups?.groups ?? [] {
            for item in folds.items(group) {
                if let row = groupedRow(item, of: group, in: display.rows) {
                    targets.append(.task(appState.taskBox(row.id).row ?? row))
                }
            }
        }
        for section in display.sections
        where (section.waiting && !isStatusNarrowed) || !collapsedSectionNames.contains(section.title(below: groups)) {
            for entry in section.entries {
                switch entry {
                case .task(let row): targets.append(.task(appState.taskBox(row.id).row ?? row))
                case .ask(let need): if need.turboThread == nil { targets.append(.request(need)) }
                }
            }
        }
        return targets
    }

    private struct WorkSection {
        let name: String
        var waiting = false
        var entries: [NeedsEntry]
        var pinnedNeeds = 0

        func title(below groups: ForYou?) -> String {
            waiting ? (groups?.labels.other ?? ThreadBucket.needsYou.rawValue) : (name == "Done" || name == "Finished" ? ThreadBucket.settled.rawValue : name)
        }
    }

    private func visibleSections(_ page: InboxPage) -> [WorkSection] {
        let lists = appState.lists
        if filter == .archived {
            let tasks = page.rows.filter { !appState.usesDemoData || lists["task:" + $0.id].hidden }
            let asks = appState.inbox(.needsYou).value?.otherNeeds ?? []
            let entries = tasks.map(NeedsEntry.task) + asks.filter { lists[$0.listKey].hidden }.map(NeedsEntry.ask)
            var archived = [NeedsEntry](), deleted = [NeedsEntry]()
            for entry in entries {
                let removed: Bool
                switch entry {
                case .task(let row): removed = row.archived?.reason == "Deleted from iPhone" || lists[entry.id] == .deleted
                case .ask(let ask): removed = lists[ask.listKey] == .deleted
                }
                if removed { deleted.append(entry) } else { archived.append(entry) }
            }
            return [WorkSection(name: "", entries: archived), WorkSection(name: "Deleted", entries: deleted)]
                .filter { !$0.entries.isEmpty }
        }
        var groups = [WorkSection](), pinned = [NeedsEntry]()
        var waitingCount = 0
        var asking = Set<String>()
        let baseSections = appState.inboxBox(filter.view).cachedSections(
            for: page,
            pendingArchived: appState.archiveVisibility.pending,
            needsOnly: filter == .needsYou,
            order: appState.needsOrder,
            unifiedDeck: true
        )
        for section in baseSections {
            var entries = [NeedsEntry]()
            for entry in section.entries {
                if case .ask(let need) = entry, let thread = need.turboThread, !asking.insert(thread).inserted { continue }
                let key = entry.filingKey
                if appState.archiveVisibility.pending.contains(key) { continue }
                switch lists[key] {
                case .pinned: pinned.append(entry)
                case .normal: entries.append(entry)
                case .archived, .deleted:
                    // Only the family archive can hide a real task.
                    if case .task = entry, !appState.usesDemoData { entries.append(entry) }
                }
            }
            if section.id == .decide { waitingCount = entries.count + pinned.count }
            if !entries.isEmpty { groups.append(WorkSection(name: section.id.rawValue, waiting: section.id == .decide, entries: entries)) }
        }
        if !pinned.isEmpty {
            if groups.first?.waiting == true { groups[0].pinnedNeeds = waitingCount - groups[0].entries.count }
            let at = groups.first?.waiting == true ? 1 : 0
            groups.insert(WorkSection(name: "Pinned", entries: pinned), at: at)
        }
        return groups
    }

    private func turboLink(_ need: NeedRow, id: String) -> some View {
        let chat = appState.leadChat
        let title = chat.directList?.first { $0.id == id }?.title ?? need.line ?? "Direct Chat"
        let count = page.value?.otherNeeds.filter { $0.turboThread == id }.count ?? 1
        return Button {
            chat.openThread(.direct(id), from: .work)
        } label: {
            HStack(spacing: 12) {
                AgentFace(agent: "Claude", status: .asking)
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: need.title).font(.body.weight(.medium))
                    Text(verbatim: title).font(.footnote).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if count > 1 { Text("\(count) steps").font(.footnote).foregroundStyle(.secondary) }
                if !selection.active {
                    Image(systemName: "chevron.right").font(.footnote.bold()).foregroundStyle(.tertiary).accessibilityHidden(true)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(selection.active ? "" : "Open chat")
        .accessibilityIdentifier("work.turbo." + id)
        .listRowBackground(ToolrollTheme.surface)
    }

    @ViewBuilder private func askRow(_ need: NeedRow) -> some View {
        if selection.active {
            VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                Text(verbatim: need.title).font(DesignTokens.typeHeadline)
                if let line = need.line { Text(verbatim: line).font(DesignTokens.typeFootnote).foregroundStyle(.secondary) }
            }
            .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
            .contentShape(Rectangle())
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("work.request." + need.id)
            .listRowInsets(EdgeInsets(top: 12, leading: DesignTokens.spaceLg, bottom: 12, trailing: DesignTokens.spaceLg))
            .themedRowSurface()
            .tag(need.listKey)
        } else {
            askLink(need)
        }
    }

    private func askLink(_ need: NeedRow) -> some View {
        let archived = filter == .archived
        return NeedOnlyRow(
            need: need,
            pinned: !archived && appState.lists[need.listKey] == .pinned,
            onOpenTask: { if !selection.active { openTask($0) } },
            onDismiss: { id in
                guard !selection.active else { return (false, "") }
                return await appState.dismissHarnessProblem(needId: id)
            },
            onDecide: { need in
                guard !selection.active else { return nil }
                return await appState.openFlowDecision(need)
            }
        )
        .buttonStyle(.borderless)
        .listRowBackground(ToolrollTheme.surface)
        .modifier(ListActions(app: appState, id: need.listKey, title: need.title, link: appState.listURL(need.href),
                              archived: archived, canFile: appState.supportsLists,
                              select: allowsSelection ? { selectRow(need.listKey) } : nil,
                              deleteDetail: "Removes this request from your list. It stays unanswered and can be restored from Archived.",
                              dialogs: rowDialogs) {
            RequestCommands(appState: appState, need: need)
        } preview: { EmptyView() })
    }

    private func inactiveGroupItem(_ item: ForYouItem, group: ForYouGroup) -> some View {
        let title: String = switch item {
        case .head: group.title
        case .row(let row): row.title
        case .fold(let words, _), .seeAll(let words): words
        case .more(let action): action.label
        }
        return Text(verbatim: title)
            .frame(minHeight: DesignTokens.targetTouch)
            .opacity(0.5)
            .selectionDisabled()
            .themedRowSurface()
    }

    /// Its id is what the list picks: a task's own, never a name every group shares.
    private struct GroupedItem: Identifiable {
        let id: String
        let item: ForYouItem
        let row: WorkRow?
    }

    private func groupedItems(_ group: ForYouGroup, in rows: [String: WorkRow]) -> [GroupedItem] {
        folds.items(group).map { item in
            let row = groupedRow(item, of: group, in: rows)
            return GroupedItem(id: row.map { "task:" + $0.id } ?? "\(group.id):\(item.id)", item: item, row: row)
        }
    }

    private func groupedRow(_ item: ForYouItem, of group: ForYouGroup, in rows: [String: WorkRow]) -> WorkRow? {
        switch item {
        case .head: rows[group.id]
        case .row(let one): rows[one.id]
        default: nil
        }
    }

    private func openLink(_ link: EngineLink) {
        guard !selection.active else { return }
        switch link {
        case .task(let id): openTask(id)
        case .queued: filter = .queued
        }
    }

    private func sectionExpansionBinding(for key: String) -> Binding<Bool> {
        Binding(
            get: { !collapsedSectionNames.contains(key) },
            set: { expanded in
                if expanded {
                    collapsedSectionNames.remove(key)
                } else {
                    collapsedSectionNames.insert(key)
                }
            }
        )
    }

    private func workSection(_ section: WorkSection, below groups: ForYou?) -> some View {
        let entries = section.entries
        let count = groups?.others(apart: section.pinnedNeeds, shown: entries.count) ?? entries.count
        let sectionTitle = section.title(below: groups)
        let hasHeader = !sectionTitle.isEmpty || section.waiting
        let expanded = hasHeader ? sectionExpansionBinding(for: sectionTitle) : .constant(true)
        let rowSurface = ToolrollTheme.surface
        return Section {
            if expanded.wrappedValue {
                ForEach(entries, id: \.filingKey) { entry in
                    Group {
                        switch entry {
                        case .task(let row):
                            if selection.active { selectionRow(row) } else { rowLink(row, surface: rowSurface) }
                        case .ask(let need):
                            if let id = need.turboThread {
                                turboLink(need, id: id).disabled(selection.active).selectionDisabled(selection.active)
                            } else {
                                askRow(need)
                            }
                        }
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).midY } action: { [selecting = selection.active] y in
                        rowPosition.place(entry.filingKey, at: y, selecting: selecting)
                    }
                    .onDisappear { rowPosition.remove(entry.filingKey) }
                }
            }
        } header: {
            if hasHeader {
                HStack(spacing: 6) {
                    CollapsibleBucketHeader(
                        title: sectionTitle,
                        count: count,
                        isExpanded: expanded
                    )
                }
            }
        }
        .listRowSeparator(.automatic)
        .listSectionSeparator(.automatic)
        .textCase(nil)
    }

    private var terminalCard: some View {
        let copy = appState.pairingFailure
        return VStack(alignment: .leading, spacing: 12) {
            Text(copy.title)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
                .accessibilityAddTraits(.isHeader)
            Text(copy.body)
                .font(.callout)
                .foregroundStyle(ToolrollTheme.body)
                .fixedSize(horizontal: false, vertical: true)
            CardActionRow(stacked: true) {
                Button("Pair again") { promptFocused = false; showScanner = true }
                Button("Remove from this \(CompanionDeviceName.current)") { confirmRemove = true }
                    .buttonStyle(ThemeButtonStyle(.stop))
            }
        }
        .padding(16)
        .card()
    }

    // MARK: Filters

    /// Running and Finished narrow All. Selecting Needs you or following a system route resets that choice.
    private var scope: Binding<WorkFilter> {
        Binding(get: { filter == .needsYou ? .needsYou : .all }, set: { filter = $0 })
    }

    private var isStatusNarrowed: Bool {
        filter == .running || filter == .queued || filter == .done || filter == .archived
    }

    private var moreMenuValue: String {
        guard !appState.isOffline else { return "" }
        let status = filter == .archived ? "Archived" : filter == .running ? "Running" : filter == .queued ? "Queued" : filter == .done ? "Finished" : nil
        let order = InboxTicket.ordered(filter.view) && appState.needsOrder != .newest ? appState.needsOrder.title : nil
        return [status, order].compactMap { $0 }.joined(separator: ", ")
    }

    private var filterControl: some View {
        Picker("Show", selection: scope) {
            Text("Needs you").tag(WorkFilter.needsYou)
            Text("All").tag(WorkFilter.all)
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .fixedSize()
        .accessibilityHint(appState.needsCount.map { "\($0) waiting" } ?? "")
    }

    private var statusFilterLine: some View {
        let label = Text(filter == .archived ? "Archived" : filter == .running ? "Running only" : filter == .queued ? "Queued only" : "Finished only")
            .font(.footnote)
            .foregroundStyle(ToolrollTheme.muted)
        let clear = Button("Show all") { filter = .all }
            .font(.footnote.weight(.medium))
            .frame(minHeight: 44)
            .accessibilityHint("Shows all statuses")
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                label
                Spacer(minLength: 8)
                clear
            }
            VStack(alignment: .leading, spacing: 0) {
                label
                clear
            }
        }
        .padding(.horizontal, 4)
    }

    // MARK: Rows

    @ViewBuilder
    private func content(_ display: Display, hasChats: Bool) -> some View {
        if let value = display.page {
            let front = !isStatusNarrowed
            let sections = front ? display.sections.compactMap { section -> WorkSection? in
                guard !section.waiting else { return nil }
                guard section.name == "Pinned", showsStack(value) else { return section }
                var remaining = section
                remaining.entries = section.entries.pinned(beside: appState.decideDeckState.value?.cards)
                return remaining.entries.isEmpty ? nil : remaining
            } : display.sections
            let groups = filter == .needsYou || filter == .all ? value.groups : nil
            if selection.active && display.sections.isEmpty && groups == nil && !hasChats {
                ContentUnavailableView("No threads to select", systemImage: "tray").selectionDisabled()
            } else if !front && sections.isEmpty && groups == nil && value.next == nil && !hasChats {
                if let failure = page.failure {
                    failedState(failure)
                } else if page.phase == .loaded {
                    emptyState
                } else {
                    loadingState
                }
            } else {
                if let failure = page.failure, !appState.isOffline {
                    inlineFailure(failure).disabled(selection.active).selectionDisabled(selection.active)
                }
                if appState.isOffline, appState.localNetworkDenied || appState.isRestartingUpdate, let saved = appState.lastUpdated {
                    Text("Saved · \(saved.formatted(date: .omitted, time: .shortened))")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if front {
                    decisions(display, page: value)
                }
                ForEach(sections, id: \.name) { section in
                    workSection(section, below: groups)
                }
                if front, let groups { behind(groups.groups, rows: display.rows) }
                if !selection.active, value.next != nil {
                    loadMore(failure: value.moreFailure)
                }
            }
        } else if let failure = page.failure {
            failedState(failure).disabled(selection.active).selectionDisabled(selection.active)
        } else {
            loadingState
        }
    }

    /// The stack takes the place of the waiting rows. They come back as rows to pick several, and while there are no cards
    /// to show (an older Mac, or one that can't be reached).
    private func showsStack(_ page: InboxPage) -> Bool {
        guard !isStatusNarrowed, !selection.active, appState.showsDeck else { return false }
        let deck = appState.decideDeckState
        return deck.value != nil || (deck.failure == nil && !appState.isOffline)
    }

    @ViewBuilder private func decisions(_ display: Display, page: InboxPage) -> some View {
        let heads = page.waitingRows.prefix(page.groups?.groups.count ?? 0).map(NeedsEntry.task)
        let entries = heads + (display.sections.first(where: \.waiting)?.entries ?? [])
        let hasAdvice = !selection.active && !appState.isOffline && (adviceCount > 0 || adviceFailed)
        if hasAdvice {
            Button {
                promptFocused = false
                showAdvice = true
            } label: {
                HStack {
                    Label(adviceFailed ? "Check advice requests" : "Advice requests", systemImage: "person.2.wave.2")
                    Spacer()
                    if appState.workProject != nil { Text("Workspace").foregroundStyle(.secondary) }
                    if !adviceFailed { Text("\(adviceCount)").monospacedDigit() }
                    Image(systemName: "chevron.right").font(.footnote).foregroundStyle(.secondary)
                }
                .frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityIdentifier("work.advice")
        }
        if showsStack(page) {
            let cards = appState.decideDeckState.value.map { shownCards($0, page: page) }
            if cards?.isEmpty != true || !hasAdvice {
                Section {
                    if let cards {
                        DecisionStack(app: appState, cards: cards, open: open) { card in
                            DecisionMenu(content: menu(for: card, page: page))
                        }
                        .disabled(appState.isOffline)
                    } else {
                        ProgressView().frame(maxWidth: .infinity, minHeight: 200)
                    }
                } header: {
                    if let cards {
                        DecisionHeading(app: appState, cards: cards)
                            .textCase(nil)
                            .listRowInsets(EdgeInsets())
                            .disabled(appState.isOffline)
                    }
                }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
            if let deck = appState.decideDeckState.value {
                let left = appState.decisions.rows(entries, beside: deck.cards)
                if !left.isEmpty { workSection(WorkSection(name: "Needs you", waiting: true, entries: left), below: nil) }
            }
        } else {
            if !entries.isEmpty { workSection(WorkSection(name: "Needs you", waiting: true, entries: entries), below: nil) }
        }
    }

    private func loadAdvice() async {
        guard !isStatusNarrowed, !appState.isOffline, !appState.isTerminal, let scope = appState.chatScope else { return }
        let read = UUID()
        adviceRead = read
        do {
            let requests = try await appState.chatFetch(scope: scope) { try await $0.pendingRequests() }
            guard !Task.isCancelled, scope == appState.chatScope, read == adviceRead else { return }
            adviceCount = requests.count
            adviceFailed = false
        } catch {
            guard !Task.isCancelled, scope == appState.chatScope, read == adviceRead else { return }
            adviceFailed = true
        }
    }

    /// Pinned cards first, then the Mac's order. What was archived or put away here is left out.
    private func shownCards(_ deck: DecideDeckResponse, page: InboxPage) -> [DecideCard] {
        let lists = appState.lists
        var pinned = [DecideCard](), rest = [DecideCard]()
        for card in deck.cards {
            let key = page.otherNeeds.first { $0.id == card.id }?.listKey ?? card.listedTask.map { "task:" + $0 } ?? card.id
            // Only the Mac's own archive hides a task, as in the lists.
            guard !appState.isArchiving(card), !lists[key].hidden || (card.listedTask != nil && !appState.usesDemoData) else { continue }
            if lists[key] == .pinned { pinned.append(card) } else { rest.append(card) }
        }
        return pinned + rest
    }

    private func open(_ card: DecideCard) {
        promptFocused = false
        guard !selection.active else { return }
        card.open(in: appState, task: showTask) { href in
            Task { if let error = await appState.openFlowDecision(href: href) { appState.notice = error } }
        }
    }

    /// Pin, Archive, Delete and Select, behind press and hold: the card's own swipes answer it.
    private func menu(for card: DecideCard, page: InboxPage) -> DecisionMenu.Item? {
        if let need = page.otherNeeds.first(where: { $0.id == card.id }) {
            guard need.turboThread == nil else { return nil }
            return .ask(ListActions(app: appState, id: need.listKey, title: need.title, part: .hold, link: appState.listURL(need.href),
                                    canFile: appState.supportsLists,
                                    deleteDetail: "Removes this request from your list. It stays unanswered and can be restored from Archived.",
                                    dialogs: rowDialogs) {
                AnyView(Group {
                    RequestCommands(appState: appState, need: need)
                    if allowsSelection { Button("Select", systemImage: "checkmark.circle") { selection.enter(need.listKey) } }
                })
            } preview: { EmptyView() })
        }
        if let choice = card.otherChoices.first(where: { $0.actKind == "roadmap-archive" }) {
            return .idea(archive: { DecisionActs(app: appState, open: open, sheet: { _ in }).act(card, DecideDeckPolicy.press(card: card, choice: choice)) })
        }
        guard let id = card.listedTask else { return nil }
        guard let row = page.rows.first(where: { $0.id == id }) ?? appState.row(id) else {
            // A finished task isn't among what waits. Its card says enough to pin and archive it.
            let stamp = card.familyStamp
            return .ask(ListActions(app: appState, id: "task:" + id, title: card.headline, part: .hold, link: appState.handoffURL(task: id),
                                    canFile: appState.supportsLists && (stamp?.isEmpty == false || appState.usesDemoData),
                                    deleteDetail: "Moves all versions to Archived for everyone. You can restore the task there.",
                                    dialogs: rowDialogs,
                                    file: { operation, _ in try await appState.fileTask(id, stamp: stamp, operation: operation) }) {
                AnyView(Button("Open", systemImage: "arrow.right.circle") { openTask(id) })
            } preview: { EmptyView() })
        }
        return .task(WorkRowPeekContextMenu(
            appState: appState, row: row, steps: appState.steps(id).value, liveTile: appState.liveTile(for: id), dialogs: rowDialogs, part: .hold,
            onOpen: { openTask(id) },
            onWatchLive: { run in watchTarget = LiveWatchTarget(taskId: id, run: run, title: row.title) },
            menuSelect: allowsSelection && ThreadTarget.task(row).item(demo: appState.usesDemoData) != nil
                ? { selection.enter("task:" + id) } : nil
        ))
    }

    /// What waits on a decision above, one list for each.
    private func behind(_ groups: [ForYouGroup], rows: [String: WorkRow]) -> some View {
        ForEach(groups, id: \.id) { group in
            let items = groupedItems(group, in: rows).dropFirst()
            if !items.isEmpty {
                Section {
                    ForEach(items) { entry in
                        if selection.active {
                            if let row = entry.row { selectionRow(row) } else { inactiveGroupItem(entry.item, group: group) }
                        } else {
                            ForYouItemView(entry.item, of: group, lead: false, folds: $folds, act: { openTask(group.id) }, open: openLink)
                                .modifier(GroupedRowActions(app: appState, row: entry.row, dialogs: rowDialogs,
                                    select: allowsSelection ? { selection.enter("task:" + $0) } : nil,
                                    open: openTask) { task, run in
                                        watchTarget = LiveWatchTarget(taskId: task.id, run: run, title: task.title)
                                    })
                        }
                    }
                } header: {
                    Text(verbatim: "After " + group.title).font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.textSecondary).textCase(nil).accessibilityAddTraits(.isHeader)
                }
                .listRowBackground(ToolrollTheme.surface)
            }
        }
    }

    private var activeChats: [DirectChatSummary] {
        guard !appState.isOffline, filter != .archived, filter != .done, filter != .queued, appState.workProject == nil else { return [] }
        let asking = Set(page.value?.otherNeeds.compactMap(\.turboThread) ?? [])
        return (appState.leadChat.directLayoutList ?? []).filter {
            guard !asking.contains($0.id), !$0.readOnly else { return false }
            if UIDevice.current.userInterfaceIdiom != .phone {
                return ($0.live?.status == .working && filter != .needsYou) || ($0.live?.status == .stuck && filter != .running)
            }
            let status = $0.threadStatus
            return (status == .working && filter != .needsYou) || ((status == .stuck || status == .asking) && filter != .running)
        }
    }

    private func openTask(_ id: String) {
        guard !selection.active else { return }
        let about: TaskArrival.About?
        if let need = appState.taskBox(id).row?.need {
            if let question = need.question { about = .question(String(question.id)) }
            else if need.ask == .approve || need.ask == .release { about = .plan }
            else { about = .note(need.id) }
        } else {
            about = nil
        }
        appState.taskArrival = about.map { TaskArrival(task: id, about: $0, settled: nil) }
        showTask(id)
    }

    private func showTask(_ id: String) {
        appState.leadChat.openThread(.route(.task(id)), from: .work)
    }

    private func selectRow(_ id: String) {
        rowPosition.hold(id)
        selection.enter(id)
    }

    private func selectionRow(_ row: WorkRow) -> some View {
        let target = ThreadTarget.task(appState.taskBox(row.id).row ?? row)
        let eligible = target.item(demo: appState.usesDemoData) != nil
        return ForYouSelectionTaskRow(
            appState: appState,
            taskBox: appState.taskBox(row.id),
            fallbackRow: row
        )
        .listRowInsets(EdgeInsets(top: 6, leading: DesignTokens.spaceLg, bottom: 6, trailing: DesignTokens.spaceLg))
        .themedRowSurface()
        .accessibilityHint("")
        .accessibilityIdentifier("work.task." + row.id)
        .tag(target.id)
        .selectionDisabled(!eligible)
        .opacity(eligible ? 1 : 0.5)
    }

    private func rowLink(_ row: WorkRow, surface: Color) -> some View {
        ForYouTaskRow(
            appState: appState,
            taskBox: appState.taskBox(row.id),
            fallbackRow: row,
            filter: filter,
            allowsSelection: allowsSelection,
            dialogs: rowDialogs,
            openTask: openTask,
            onWatchLive: { taskId, runId, title in
                watchTarget = LiveWatchTarget(taskId: taskId, run: runId, title: title)
            },
            onSelect: selectRow
        )
        .listRowInsets(EdgeInsets(top: 6, leading: DesignTokens.spaceLg, bottom: 6, trailing: DesignTokens.spaceLg))
        .listRowBackground(surface)
        .accessibilityIdentifier("work.task.\(row.id)")
    }

    private var loadingState: some View {
        HStack {
            Spacer()
            ProgressView().padding(.vertical, 48)
            Spacer()
        }
        .listRowBackground(Color.clear)
        .accessibilityLabel("Loading")
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            if filter == .needsYou {
                CaughtUpMark()
            } else {
                Image(systemName: "tray")
                    .font(.title)
                    .foregroundStyle(ToolrollTheme.muted)
                    .accessibilityHidden(true)
            }
            Text(emptyTitle)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
            if appState.workProject != nil {
                Button("Show all projects") { appState.workProject = nil }
                    .buttonStyle(.borderless).controlSize(.large)
            } else if filter != .all {
                Button("Show all work") { filter = .all }
                    .buttonStyle(.borderless).controlSize(.large)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .listRowBackground(Color.clear)
    }

    private var emptyTitle: String {
        switch filter {
        case .needsYou: return "All caught up"
        case .all: return "No tasks yet"
        case .running: return "Nothing running"
        case .queued: return "Nothing queued"
        case .archived: return "Nothing archived"
        case .done: return "Nothing finished yet"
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
                    .buttonStyle(SignalButtonStyle(compact: true))
            }
            .padding(24)
            .frame(maxWidth: .infinity)
            .themedRowSurface()
        }
    }

    private func inlineFailure(_ message: String) -> some View {
        HStack(spacing: 8) {
            Text("Couldn't refresh. \(message)")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.ink)
            Spacer(minLength: 8)
            Button("Retry") { Task { await appState.loadInbox(filter.view) } }
                .buttonStyle(.borderless)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .themedRowSurface()
    }

    private func loadMore(failure: String?) -> some View {
        VStack(spacing: 4) {
            if page.isLoading {
                ProgressView().frame(minHeight: 44)
            } else {
                Button(failure == nil ? "Load more" : "Try loading more") { Task { await appState.loadMore(filter.view) } }
                    .buttonStyle(.borderless)
            }
            if let failure, !page.isLoading {
                Text(failure)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .listRowBackground(Color.clear)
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
            promptFocused = false; showSettings = true
        case "canvas":
            canvasDebugProject = parts.count >= 2 ? CanvasProject(id: parts[1], name: parts.count >= 3 ? parts[2] : "toolroll", hasCanvas: true) : nil
            canvasDebugScreen = parts.count >= 4 ? parts[3...].joined(separator: ":") : nil
            promptFocused = false; showCanvas = true
        case "home-task":
            if appState.isDemoMode { appState.leadChat.homeDraft = "Show live output for a running build" }
        case "all":
            appState.leadChat.selectTab(.work)
            filter = .all
        case "threads":
            appState.leadChat.selectTab(.threads)
        case "direct":
            let threadId = parts.count >= 2 ? parts[1] : (appState.leadChat.directList?.first?.id ?? "deca0000000000000000000000000001")
            appState.leadChat.openThread(.direct(threadId), from: .threads)
        case "newtask":
            startTask()
        case "terminal":
            guard appState.isDemoMode else { break }
            promptFocused = false
            let mode = parts.count >= 2 ? parts[1] : "list"
            let store = appState.phoneTerminals
            store.applyScenario(mode)
            switch mode {
            case "list", "empty", "unreachable":
                path = [.terminals(project: nil)]
            case "watch":
                path = [.terminals(project: nil), .terminalSession(id: "7a31c4e8a201", direction: .fullWidth)]
            case "watch-b":
                path = [.terminals(project: nil), .terminalSession(id: "7a31c4e8a201", direction: .insetWorkspace)]
            case "alt":
                path = [.terminals(project: nil), .terminalSession(id: "9fb24c0106ed", direction: .fullWidth)]
            case "writing", "reconnecting", "input-stopped", "ended", "locked":
                path = [.terminals(project: nil), .terminalSession(id: "7a31c4e8a201", direction: .fullWidth)]
            case "task-empty":
                path = [.taskTerminal(TaskTerminalRoute(
                    taskID: "t-restore-wipe",
                    taskTitle: "Fix export retry",
                    projectName: "Atlas",
                    runNumber: 18,
                    commitShort: "e2a07bd",
                    commitFull: "e2a07bd41f089c41f084a284284ee25232b3b5e1",
                    commitIsResult: true
                ))]
            default:
                path = [.terminals(project: nil)]
            }
        #if targetEnvironment(simulator)
        case "walk-harness":
            appState.leadChat.selectTab(.work)
            filter = .needsYou
            _ = appState.loadWalkRead("harness")
        case "walk-flow" where parts.count == 2:
            _ = appState.loadWalkRead("flow:" + parts[1])
        #endif
        case "task" where parts.count >= 2:
            appState.leadChat.selectTab(.work)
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

/// Isolated home composer so typing into `chat.homeDraft` does not redraw the Work inbox list.
private struct HomeWorkComposer: View {
    let app: CompanionAppState
    @Bindable var chat: LeadChatModel
    let canStartWork: Bool
    @Binding var promptFocused: Bool
    /// The field's own focus, passed to the page as a plain value.
    @FocusState private var focused: Bool
    let openRun: (String) -> Void
    @AppStorage("home.destination") private var mode = "lead"
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var form: NewTaskModel?
    @State private var sending = false
    @State private var problem: String?
    @State private var plan: SendSetup?
    @State private var swarmRoster = SwarmRoster()
    @State private var showSwarmRoster = false
    @State private var swarmChoices: [SwarmModelChoice] = []
    @State private var modelProblem: String?
    @State private var receipt: String?
    @State private var receiptProject: String?

    private var command: (destination: String, text: String)? {
        let raw = chat.homeDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.hasPrefix("/") else { return nil }
        let parts = raw.dropFirst().split(maxSplits: 1, whereSeparator: \.isWhitespace)
        guard let name = parts.first?.lowercased(), ["goal", "task", "swarm", "workflow"].contains(name) else { return nil }
        let rest = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
        return (name == "goal" ? "task" : name, rest)
    }

    private var recipient: String? {
        guard !chat.homeDraft.isEmpty else { return nil }
        switch command?.destination ?? mode {
        case "lead": return app.workProject == nil ? nil : "Workspace Lead"
        case "task" where mode != "task":
            let project = app.workProject ?? form?.projects.first(where: { $0.id == form?.project }) ?? app.workProjectChoices.first
            return project.map { "Task · " + $0.name }
        default: return nil
        }
    }

    var body: some View {
        let lanes = PhoneLiveShelf(app: app).feed.agents
        let scope = app.chatScope
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            HomeAgents(lanes, compact: promptFocused, open: { lane in
                switch lane.thread {
                case .task(let id):
                    openRun("/t/" + id)
                case .direct(let id):
                    chat.openThread(.direct(id), from: .work)
                }
            }) { lane, note in
                guard scope == app.chatScope, app.canRunActions, PhoneLiveShelf(app: app).feed.agents.contains(where: { $0.id == lane.id && $0.thread == lane.thread && $0.task == lane.task })
                else { throw CompanionMacRoutingError.notActive }
                switch lane.thread {
                case .task(let root):
                    let id = lane.task ?? root
                    guard let run = lane.run else { throw ApprovalLocalRefusal("Open this task to check the current run.") }
                    if let note { _ = try await app.steerTask(taskId: id, run: run, note: note) }
                    else { _ = try await app.stopTask(taskId: id, run: run) }
                case .direct(let id):
                    if let note { _ = try await chat.sendDirect(note, thread: id, scope: scope) }
                    else { try await app.chatFetch(scope: scope) { try await $0.directStop(id) } }
                    await chat.readDirectList(pushed: true)
                }
                return note == nil ? "Stop requested" : "Note sent"
            }
            .modifier(CrewMarks())
            if let receipt {
                Button(receipt.isEmpty ? "Sent · Open Lead" : "Started · Open thread") {
                    if receipt.isEmpty { chat.open(receiptProject.map { .project($0) } ?? .lead) } else { openRun(receipt) }
                }
                .padding(.horizontal, DesignTokens.spaceMd).frame(minHeight: DesignTokens.targetTouch)
                .homeSolid(DesignTokens.Radius.field, field: false).accessibilityIdentifier("home.receipt")
            }
            if let problem = problem ?? (mode == "lead" ? modelProblem : nil) {
                Text(verbatim: problem).font(DesignTokens.typeFootnote).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, DesignTokens.spaceMd).padding(.vertical, DesignTokens.spaceSm)
                    .homeSolid(DesignTokens.Radius.field, field: false)
            }
            VStack(spacing: 0) {
                // The largest text keeps the choices on Send's own line, so the cards keep the screen.
                let slim = typeSize.isAccessibilitySize
                if let q = SlashCommandItem.query(in: chat.homeDraft) {
                    let matches = SlashCommandItem.filter(SlashCommandItem.homeCommands(includeWorkspace: false), query: q)
                    if !matches.isEmpty {
                        SlashCommandMenu(items: matches, onSelect: { item in
                            mode = item.name == "goal" ? "task" : item.name
                            chat.homeDraft = ""
                            promptFocused = true
                        })
                    }
                }
                if let recipient {
                    Text(verbatim: recipient).font(.footnote).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if !slim { projectPicker.disabled(sending) }
                if mode == "workflow", let form, let project = form.project {
                    TaskWorkflowField(form.workflows, project: project, source: app.taskSource(form.projects), customize: nil)
                        .task(id: project) { await form.loadPresets(app: app) }
                        .disabled(sending)
                }
                HStack(spacing: DesignTokens.spaceXs) {
                    let promptLabel = mode == "lead" ? (app.workProject == nil ? "Ask the Lead…" : "Ask the Workspace Lead…") : (mode == "swarm" || mode == "crew") ? "Describe the swarm…" : "Describe the task…"
                    TextField(
                        text: $chat.homeDraft,
                        prompt: Text(promptLabel).foregroundStyle(DesignTokens.textSecondaryOpaque),
                        axis: .vertical
                    ) {
                        Text(promptLabel)
                    }
                        // Disabling a field that has the keyboard gives the keyboard back to it once it's enabled again.
                        .composerInput(lines: slim ? 2 : 4, focus: $focused).accessibilityIdentifier("work.prompt")
                        .onChange(of: focused) { promptFocused = focused }
                        .onChange(of: promptFocused) { focused = promptFocused }
                        .padding(.vertical, slim ? 0 : DesignTokens.spaceXs)
                        .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch)
                    if promptFocused {
                        Button { promptFocused = false } label: {
                            Image(systemName: "keyboard.chevron.compact.down").frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                        }.accessibilityLabel("Dismiss keyboard")
                    }
                }
                HStack(spacing: DesignTokens.spaceXs) {
                    if canStartWork { HomeModes(chosen).layoutPriority(slim ? 1 : 0) }
                    if mode == "lead", promptFocused || !chat.homeDraft.isEmpty { PlanAndCrewMenu(plan: $plan).layoutPriority(1) }
                    if slim { projectPicker.lineLimit(1).homeControlSize("Project") }
                    Spacer(minLength: 0)
                    modelChip(scope).fixedSize(horizontal: false, vertical: true).layoutPriority(1)
                    Button { send(scope) } label: {
                        ComposerSendIcon(busy: sending)
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(focused ? KeyboardShortcut(.return, modifiers: .command) : nil)
                    .layoutPriority(1)
                    .accessibilityLabel("Send").accessibilityIdentifier("home.send")
                    .disabled(!app.canRunActions || chat.homeDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                              (mode != "lead" && mode != "swarm" && mode != "crew" && (!canStartWork || form?.verified != true)) ||
                              (mode == "workflow" && form?.preset == nil))
                }.disabled(sending)
            }
            .padding(.horizontal, DesignTokens.spaceMd).padding(.vertical, DesignTokens.spaceXs)
            .composerFill()
            .accessibilityElement(children: .contain).accessibilityIdentifier("composer.box")
        }
        .onChange(of: chat.homeDraft.isEmpty) { if chat.homeDraft.isEmpty { plan = nil } }
        .onChange(of: scope) { plan = nil }
        .onAppear { app.shelfHosts += 1 }
        .onDisappear { app.shelfHosts = max(0, app.shelfHosts - 1) }
        .task(id: [mode, String(canStartWork), app.workProject?.id]) {
            guard !sending else { return }
            problem = nil
            guard mode != "lead", canStartWork else { return }
            _ = await taskForm(scope, project: app.workProject?.id, plain: mode == "task")
        }
        .pageGutter().padding(.vertical, DesignTokens.spaceXs)
    }

    /// A tap on Task or Workflow with nothing written yet goes straight to writing. Nothing else opens the keyboard.
    private var chosen: Binding<String> {
        Binding(get: { mode }, set: {
            plan = nil
            mode = $0
            if $0 != "lead", chat.homeDraft.isEmpty { promptFocused = true }
        })
    }

    @ViewBuilder private func modelChip(_ scope: String?) -> some View {
        if mode == "lead" && (app.supportsModels || app.isDemoMode) {
            PhoneLeadModel(app: app, project: "all", pairing: scope, working: chat.isWorking, onDemand: !promptFocused, told: { modelProblem = $0 }, short: false)
        } else if mode == "swarm" || mode == "crew" {
            Button {
                showSwarmRoster = true
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "person.3")
                        .font(.caption.weight(.semibold))
                    Text(swarmRoster.chipTitle(defaultLead: nil, defaultWorker: nil, defaultReviewer: nil))
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                }
                .foregroundStyle(ToolrollTheme.ink)
                .padding(.horizontal, 10)
                .frame(minHeight: 32)
                .background(DesignTokens.surfaceRaised, in: Capsule())
                .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Swarm roster")
            .sheet(isPresented: $showSwarmRoster) {
                SwarmRosterPanel(
                    roster: $swarmRoster,
                    choices: swarmChoices,
                    onClose: { showSwarmRoster = false }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .task {
                    guard swarmChoices.isEmpty else { return }
                    if let settings = try? await app.agentSettings(project: "all", check: false) {
                        swarmChoices = settings.catalog.flatMap { group in
                            group.options.map { option in
                                SwarmModelChoice(
                                    provider: group.provider,
                                    providerLabel: group.label,
                                    model: option.value,
                                    title: option.title
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private var projectPicker: some View {
        if mode != "lead", let form, form.project != nil, form.projects.count > 1, app.workProject == nil {
            Picker("Project", selection: Bindable(form).project) {
                ForEach(form.projects) { Text(verbatim: $0.name).tag(Optional($0.id)) }
            }
        }
    }

    private func taskForm(_ scope: String?, project: String?, plain: Bool) async -> NewTaskModel? {
        guard canStartWork, scope == app.chatScope else { return nil }
        let model = form ?? NewTaskModel(scope: scope, cached: app.workProjectChoices, selected: project)
        if !model.verified { await model.load(app: app) }
        guard !Task.isCancelled, scope == app.chatScope, project == app.workProject?.id else { return nil }
        model.plainTask = plain
        form = model
        if case .unavailable(let why) = model.phase { problem = why }
        else if !model.verified { problem = model.refreshFailure ?? "Couldn’t load projects. Choose Task again." }
        else if let project, model.project != project { problem = "Choose an available project." }
        else { return model }
        return nil
    }

    private func send(_ scope: String?) {
        guard !sending, scope == app.chatScope else { return }
        sending = true
        promptFocused = false
        receipt = nil
        receiptProject = nil
        problem = nil
        let command = self.command
        let destination = command?.destination ?? mode
        let text = command?.text ?? chat.homeDraft
        if command != nil {
            mode = destination
            chat.homeDraft = text
            if text.isEmpty { sending = false; promptFocused = true; return }
        }
        let project = app.workProject?.id
        Task {
            defer { sending = false }
            guard scope == app.chatScope else { return }
            if destination == "lead" || destination == "swarm" || destination == "crew" {
                let isSwarm = destination == "swarm" || destination == "crew"
                let finalText: String
                if isSwarm, let directive = swarmRoster.promptDirective(), !text.contains(directive) {
                    finalText = "\(directive)\n\n\(text)"
                } else {
                    finalText = text
                }
                problem = await chat.askFromHome(finalText, setup: plan ?? (isSwarm ? .both : nil))
                guard problem == nil else { return }
                plan = nil
                receipt = ""
            } else {
                guard canStartWork, app.canRunActions else { problem = "Can’t start tasks here."; return }
                guard let form = await taskForm(scope, project: project, plain: destination == "task"),
                      scope == app.chatScope, app.canRunActions, mode == destination else { return }
                let words = HomeTaskPrompt(text)
                form.title = words.title
                form.details = words.details
                guard form.plainTask || form.preset != nil, let made = await form.file(app: app) else {
                    problem = form.problem ?? "Check the project and task details."
                    return
                }
                if made.queued == true { receiptProject = made.project }
                receipt = made.task.map { "/t/" + $0 } ?? made.flowHref ?? (made.queued == true ? "" : nil)
                await app.loadInbox(app.activeWorkView, quiet: true)
            }
            if scope == app.chatScope, receipt != nil { chat.homeDraft = HomeTaskPrompt.left(in: chat.homeDraft, sent: text) }
        }
    }
}

/// Per-row observer for For you task rows: observes only this task's `TaskItemBox` so updates to
/// a single running build redraw only that row and never the enclosing list or sibling rows.
private struct ForYouTaskRow: View {
    let appState: CompanionAppState
    let taskBox: TaskItemBox
    let fallbackRow: WorkRow
    let filter: WorkFilter
    let allowsSelection: Bool
    let dialogs: RowActionDialogs
    let openTask: (String) -> Void
    let onWatchLive: (String, Int, String) -> Void
    let onSelect: (String) -> Void

    var body: some View {
        let row = taskBox.row ?? fallbackRow
        let steps = taskBox.steps.value
        let tile = taskBox.liveTile
        let state = taskBox.listState
        HStack(spacing: 8) {
            if let waits = row.waitsFor, filter != .archived {
                WaitingRow(row: row, waits: waits, steps: steps, tile: tile, offline: appState.isOffline, open: openTask)
            } else if row.kind == .running && filter != .archived {
                LiveThreadCard(card: ThreadCard(row, tile: tile), defaultHost: appState.workspaceLabel, offline: appState.isOffline) {
                    openTask(row.id)
                }
                .equatable()
            } else {
                Button { openTask(row.id) } label: {
                    HStack(spacing: 10) {
                        WorkRowCard(row: row, steps: steps, diff: taskBox.diff.value, liveTile: tile,
                                    defaultHost: appState.workspaceLabel,
                                    offline: appState.isOffline, archived: filter == .archived,
                                    notificationPreferences: appState.notificationPreferences)
                            .equatable()
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
            RowPin(filter != .archived && state == .pinned)
        }
        .modifier(WorkRowHostedActions(
            appState: appState,
            row: row,
            steps: steps,
            liveTile: tile,
            listState: state,
            dialogs: dialogs,
            onOpen: { openTask(row.id) },
            onWatchLive: { runId in
                onWatchLive(row.id, runId, row.title)
            },
            select: allowsSelection ? { onSelect("task:" + row.id) } : nil
        ))
    }
}

@MainActor
private final class SelectionPosition {
    weak var list: UICollectionView?
    private var visible: [String: CGFloat] = [:]
    private var held: (id: String, y: CGFloat, selecting: Bool)?

    func hold(_ id: String) {
        held = visible[id].map { (id, $0, false) }
    }

    func clear() {
        held = nil
        visible.removeAll()
    }

    func remove(_ id: String) { visible[id] = nil }

    func place(_ id: String, at y: CGFloat, selecting: Bool) {
        visible[id] = y
        guard let old = held, old.id == id, let list else { return }
        if list.isDragging || list.isDecelerating {
            held = nil
            return
        }
        guard selecting != old.selecting else { return }
        held = selecting ? (id, old.y, true) : nil
        let start = -list.adjustedContentInset.top
        let end = list.contentSize.height + list.adjustedContentInset.bottom - list.bounds.height
        let offset = max(start, min(end, list.contentOffset.y + y - old.y))
        list.setContentOffset(CGPoint(x: list.contentOffset.x, y: offset), animated: false)
    }
}

/// Stops UIKit's `UICollectionView` idle prefetching from batch-creating and self-sizing offscreen
/// SwiftUI rows in one main-thread turn mid-scroll; rows instead materialize as they enter view.
private struct DisableListPrefetch: UIViewRepresentable {
    let position: SelectionPosition
    final class ProbeView: UIView {
        weak var position: SelectionPosition?
        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            disablePrefetch()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            disablePrefetch()
        }

        func disablePrefetch() {
            var ancestor = superview
            while let view = ancestor {
                if let collectionView = view as? UICollectionView {
                    position?.list = collectionView
                    if collectionView.isPrefetchingEnabled {
                        collectionView.isPrefetchingEnabled = false
                    }
                    return
                }
                ancestor = view.superview
            }
        }
    }

    func makeUIView(context: Context) -> ProbeView {
        let view = ProbeView(frame: .zero)
        view.position = position
        view.isUserInteractionEnabled = false
        view.isAccessibilityElement = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ uiView: ProbeView, context: Context) {
        uiView.disablePrefetch()
    }
}

/// Per-row observer for For you rows in multi-select mode.
private struct ForYouSelectionTaskRow: View {
    let appState: CompanionAppState
    let taskBox: TaskItemBox
    let fallbackRow: WorkRow

    var body: some View {
        let row = taskBox.row ?? fallbackRow
        WorkRowCard(row: row, steps: taskBox.steps.value, diff: taskBox.diff.value,
                    liveTile: taskBox.liveTile, defaultHost: appState.workspaceLabel, offline: appState.isOffline,
                    notificationPreferences: appState.notificationPreferences)
            .equatable()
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
                    .frame(width: 44, height: 44)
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
                    Label("Set up passkey", systemImage: "faceid")
                }
                .buttonStyle(ThemeButtonStyle(busy: appState.actionInFlight))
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

struct StatusLabel: View {
    let word: String
    let tone: WorkTone
    var size: Font = .caption
    @ScaledMetric(relativeTo: .body) private var glyph: CGFloat = 16

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if tone.systemImage != nil {
                // A figure stands as tall as a capital, so the mark centres on the first line's letters.
                Text(verbatim: "0").hidden().frame(width: glyph).overlay { StatusGlyph(tone: tone) }.accessibilityHidden(true)
            }
            Text(word).foregroundStyle(.secondary)
        }
        .font(size)
        .accessibilityElement(children: .combine)
    }
}

struct WorkRowCard: View, Equatable {
    let row: WorkRow
    let steps: StepCards?
    let diff: ResultDiff?
    var liveTile: LiveFleetTile? = nil
    var defaultHost: String? = nil
    var host: String? = nil
    let offline: Bool
    @Environment(\.showsStaleData) private var stale
    var linkedSummary: String?
    var archived = false
    var notificationPreferences: NotificationStatePreferences = .default

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row
            && lhs.steps == rhs.steps
            && lhs.diff == rhs.diff
            && lhs.liveTile == rhs.liveTile
            && lhs.defaultHost == rhs.defaultHost
            && lhs.host == rhs.host
            && lhs.offline == rhs.offline
            && lhs.linkedSummary == rhs.linkedSummary
            && lhs.archived == rhs.archived
            && lhs.notificationPreferences == rhs.notificationPreferences
    }

    private var isArchived: Bool { archived || row.archived != nil }
    private var paused: Bool { row.kind == .running && (liveTile?.isPaused == true || row.status.token.contains("paused")) }

    private var summary: String {
        if paused { return "Paused" }
        if row.kind == .running && !paused && !offline && row.workStatus(steps: steps) == .live, let watchLine = liveTile?.watchLine, !watchLine.isEmpty {
            return watchLine
        }
        return row.workSummary(steps: steps, diff: diff)
    }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("WorkRowCard")
            #endif
        }()
        let cached = ThreadRowState.cached(offline: offline, stale: stale)
        let workStatus = row.workStatus(steps: steps)
        let tone = paused || (liveTile?.isQuietOrOffline == true && row.kind == .running) ? WorkTone.neutral : workStatus
        let badgeTone = (tone == .done && row.kind.isNeedsYou) ? WorkTone.needs : tone
        let colored = !isArchived && (badgeTone == .failed || notificationPreferences.showsListBadge(for: badgeTone))
        let compactAge = cached != nil ? "" : RepoPill.compactAge(row.age)
        let hostBadge = HostBadgePolicy.nonDefaultHost(host: host, defaultHost: defaultHost)
        let unread = !isArchived && row.isUnread
        let summaryText = summary == linkedSummary ? "" : summary
        let preview = cached?.state ?? (isArchived ? "Archived" : (liveTile?.fileOverlap ?? row.fileOverlap ?? summaryText))

        ThreadRowLabel(mark: (row.threadAgent ?? liveTile?.provider)?.lowercased(), title: row.title, unread: unread,
                       read: isArchived || row.seen == true, age: compactAge, project: row.project, state: preview, spoken: preview,
                       tone: cached?.tone ?? (colored ? badgeTone : .neutral), cached: cached != nil, host: hostBadge)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue([unread ? "Unread" : nil, cached == nil ? accessibilityDetails(summary: summaryText) : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityHint("Opens the task")
    }

    private func face(_ tone: WorkTone) -> ThreadStatus {
        switch tone {
        case .needs: .asking
        case .live: .working
        case .done: .fine
        case .failed: .stuck
        case .neutral: .waiting
        }
    }

    private func accessibilityDetails(summary text: String) -> String {
        let action = !isArchived && row.kind.isNeedsYou ? row.kind.word(for: row) : nil
        return [action, row.project, liveTile?.agentLabel].compactMap { $0 }
            .filter { !$0.isEmpty && !text.contains($0) }
            .joined(separator: ", ")
    }
}

/// Mac unreachable: what's shown is saved, approvals are paused, nothing is queued — and the one useful act.
struct OfflineCard: View {
    let appState: CompanionAppState
    let hint: CompanionUnreachableHint
    let pairAgain: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Can't reach \(appState.workspaceLabel)")
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)
                    .accessibilityAddTraits(.isHeader)
                savedLine
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.body)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text(CompanionConnectionPolicy.hintMessage(hint))
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.body)
                .fixedSize(horizontal: false, vertical: true)
            if hint == .generic || hint == .macOffline {
                DisclosureGroup("Connection options") {
                    Text(
                        "Away from its Wi‑Fi? Turn on the hosted relay on your Mac, or use Tailscale.",
                        comment: "Remote connection options"
                    ).font(.footnote)
                }
                .frame(minHeight: 44)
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
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    private var savedLine: Text {
        let tail = "Approvals are paused. Nothing is queued."
        guard let saved = appState.lastUpdated else { return Text(tail) }
        return Text("Last updated at ")
            + Text(saved.formatted(date: .omitted, time: .shortened))
            + Text(". " + tail)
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
            .frame(minHeight: 44)
            .background(RoundedRectangle(cornerRadius: DesignTokens.radiusMd).fill(ToolrollTheme.surface))
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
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
            .frame(minHeight: 44)
            .background(RoundedRectangle(cornerRadius: DesignTokens.radiusMd).fill(ToolrollTheme.surface))
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
        }
        .accessibilityLabel("Project")
        .accessibilityValue(project?.name ?? "All projects")
    }
}

/// A waiting request that isn't a task.
struct NeedOnlyRow: View {
    let need: NeedRow
    var pinned = false
    let onOpenTask: (String) -> Void
    var onOpenChat: ((String) -> Void)?
    var onOpenInbox: (() -> Void)?
    var onDismiss: (@MainActor (String) async -> (ok: Bool, message: String))? = nil
    /// Opens a workflow card's decision; a refusal comes back as words.
    var onDecide: (@MainActor (NeedRow) async -> String?)? = nil
    @State private var dismissal: LoadPhase = .idle
    @State private var opening: LoadPhase = .idle

    private var decidable: Bool { onDecide != nil && flowCardRef(need.action?.href ?? need.href) != nil }

    var body: some View {
        if decidable { flowRow } else { askRow }
    }

    /// A workflow decision reads like a task waiting on you: glyph, title, project and age, what it waits for; the row
    /// opens its decision sheet.
    private var flowRow: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                guard opening != .loading, let onDecide else { return }
                opening = .loading
                Task {
                    let refused = await onDecide(need)
                    opening = refused.map(LoadPhase.failed) ?? .idle
                }
            } label: {
                HStack(alignment: .center, spacing: 13) {
                    AgentFace(agent: "Lead", status: .asking)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: need.title)
                            .font(.body.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        WorkMetadata(nil, project: need.project, age: need.age)
                            .foregroundStyle(ToolrollTheme.muted)
                        Text(verbatim: opening == .loading ? "Opening…" : (need.line ?? "Waiting for your decision"))
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .lineLimit(2)
                    }
                    RowPin(pinned)
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.vertical, 5)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the workflow decision")
            if case .failed(let message) = opening {
                Text(verbatim: message)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var askRow: some View {
        VStack(alignment: .leading, spacing: 6) {
            let canDismiss = onDismiss != nil && need.id.hasPrefix("harness-problem:")
            let decision = HomeDecision(kind: need.ask == .wrong || canDismiss ? .attention : .note,
                                        summary: need.line ?? need.reason)
            HomeDecisionLabel(title: need.title, decision: decision, action: nil,
                              metadata: WorkMetadata(nil, project: need.project, age: need.age),
                              tone: need.ask == .wrong ? .failed : .needs,
                              paper: ToolrollTheme.surface)
                .overlay(alignment: .topTrailing) {
                    RowPin(pinned).padding(.top, 2)
                }
            if let quote = need.agentQuote {
                let byLine = (quote.count ?? 1) > 1
                    ? "\(quote.attribution) (\(quote.count ?? 1) reports)"
                    : quote.attribution
                HStack(alignment: .top, spacing: 8) {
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
            if let onDismiss, need.id.hasPrefix("harness-problem:") {
                Button("Dismiss") {
                    dismissal = .loading
                    Task {
                        let result = await onDismiss(need.id)
                        dismissal = result.ok ? .idle : .failed(result.message)
                    }
                }
                .buttonStyle(ThemeButtonStyle(.secondary, busy: dismissal == .loading))
                .padding(.horizontal, 16)
                .disabled(dismissal == .loading)
                .accessibilityIdentifier("harness.dismiss")
                if case .failed(let message) = dismissal {
                    Text(verbatim: message)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else if let taskID = need.linkedTaskID {
                Button("Open task") { onOpenTask(taskID) }
                    .frame(minHeight: DesignTokens.targetTouch)
            } else if let onOpenChat, let thread = need.turboThread {
                Button("Open chat") { onOpenChat(thread) }
                    .frame(minHeight: DesignTokens.targetTouch)
            } else if let onOpenInbox, need.id.hasPrefix("harness-problem:") || flowCardRef(need.action?.href ?? need.href) != nil {
                Button("Open inbox", action: onOpenInbox)
                    .frame(minHeight: DesignTokens.targetTouch)
            } else {
                Label("Open Toolroll on your Mac to answer", systemImage: "lock")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
            }
        }
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }

}

/// Zero-`@State` row actions for `ForYouTaskRow` when the enclosing list owns `RowActionDialogs`.
private struct WorkRowHostedActions: ViewModifier {
    let appState: CompanionAppState
    let row: WorkRow
    let steps: StepCards?
    let liveTile: LiveFleetTile?
    let listState: ListState
    let dialogs: RowActionDialogs
    let onOpen: () -> Void
    let onWatchLive: (Int) -> Void
    var select: (() -> Void)?

    func body(content: Content) -> some View {
        let id = "task:" + row.id
        let archived = row.archived != nil || (appState.usesDemoData && listState.hidden)
        content.modifier(HostedListActions(
            app: appState,
            id: id,
            title: row.title,
            link: appState.handoffURL(task: row.id),
            archived: archived,
            pinnedOverride: listState == .pinned,
            canPin: true,
            canFile: appState.supportsLists && (row.familyStamp?.isEmpty == false || appState.usesDemoData),
            select: select,
            deleteDetail: "Moves all versions to Archived for everyone. You can restore the task there.",
            dialogs: dialogs,
            file: { operation, _ in
                try await appState.fileTask(row.id, stamp: row.familyStamp, operation: operation)
            }
        ) {
            TaskCommands(
                appState: appState,
                row: row,
                steps: steps,
                liveTile: liveTile,
                onOpen: onOpen,
                onWatchLive: onWatchLive,
                stop: { run in
                    dialogs.requestStop(taskId: row.id, title: row.title, run: run)
                },
                failed: { title, message in
                    dialogs.reportFailure(title: title, message: message)
                }
            )
        } preview: {
            PeekSummaryPreviewCard(row: row, steps: steps, liveTile: liveTile)
        })
    }
}

/// Long-press Peek preview + quick actions (`Watch live`, `Pause`/`Resume`, `Stop`, `Open`).
struct WorkRowPeekContextMenu: ViewModifier {
    let appState: CompanionAppState
    let row: WorkRow
    let steps: StepCards?
    let liveTile: LiveFleetTile?
    var listState: ListState? = nil
    var dialogs: RowActionDialogs? = nil
    var part = RowActionPart.all
    let onOpen: () -> Void
    let onWatchLive: (Int) -> Void
    var onFiled: (() -> Void)? = nil
    var allowFiling = true
    var select: (() -> Void)?
    /// Select as a menu item, where a hold opens the menu.
    var menuSelect: (() -> Void)?
    /// The run a Stop was tapped for, waiting on the confirmation (used only when no list-level `dialogs` host is supplied).
    @State private var stopRun: Int?
    @State private var failure: Failure?

    @ViewBuilder
    func body(content: Content) -> some View {
        let id = "task:" + row.id
        let effectiveState = listState ?? appState.listState(for: id)
        let archived = row.archived != nil || (appState.usesDemoData && effectiveState.hidden)
        let base = content.modifier(ListActions(
            app: appState,
            id: id,
            title: row.title,
            part: part,
            link: appState.handoffURL(task: row.id),
            archived: archived,
            pinnedOverride: listState.map { $0 == .pinned },
            canPin: allowFiling,
            canFile: allowFiling && appState.supportsLists && (row.familyStamp?.isEmpty == false || appState.usesDemoData),
            select: select,
            deleteDetail: "Moves all versions to Archived for everyone. You can restore the task there.",
            dialogs: dialogs,
            file: { operation, _ in
                try await appState.fileTask(row.id, stamp: row.familyStamp, operation: operation)
                onFiled?()
            }
        ) {
            TaskCommands(
                appState: appState,
                row: row,
                steps: steps,
                liveTile: liveTile,
                onOpen: onOpen,
                onWatchLive: onWatchLive,
                stop: { run in
                    if let dialogs {
                        dialogs.requestStop(taskId: row.id, title: row.title, run: run)
                    } else {
                        stopRun = run
                    }
                },
                failed: { title, message in
                    if let dialogs {
                        dialogs.reportFailure(title: title, message: message)
                    } else {
                        failure = Failure(title: title, message: message)
                    }
                }
            )
            if let menuSelect { Button("Select", systemImage: "checkmark.circle", action: menuSelect) }
        } preview: {
            PeekSummaryPreviewCard(row: row, steps: steps, liveTile: liveTile)
        })
        if dialogs != nil {
            base
        } else {
            // Stop ends the attempt: ask first, and send only after the person confirms.
            base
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
    }

    /// What the Mac said when Pause, Resume or Stop didn't go through (its plain message, never swallowed).
    private struct Failure: Equatable {
        let title: String
        let message: String
    }
}

/// Concise Layer-1 Peek preview card rendered on long-press.
struct PeekSummaryPreviewCard: View {
    let row: WorkRow
    let steps: StepCards?
    let liveTile: LiveFleetTile?

    private var summary: PeekSummary {
        if let tile = liveTile { return tile.peekSummary }
        let buildCard = steps?.cards?.first(where: { $0.key == .build })
        let agentParts: [String] = [buildCard?.agent?.provider, buildCard?.agent?.modelChange ?? buildCard?.agent?.model]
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
            if liveTile?.isQuietOrOffline != true {
                StatusLabel(word: liveTile?.isPaused == true ? "Paused" : row.kind.word(for: row),
                            tone: liveTile?.isPaused == true ? .neutral : row.workStatus(steps: steps), size: .subheadline)
            }
            let context = [row.project, summary.agentLine].compactMap { $0 }.joined(separator: " · ")
            if !context.isEmpty {
                Text(context).font(.footnote).foregroundStyle(.secondary)
            }

            Text(summary.title)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let overlap = liveTile?.fileOverlap ?? row.fileOverlap {
                Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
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
                        Label(helpers, systemImage: "person.2").font(.footnote)
                    }
                    if let files = summary.filesPillText {
                        Label(files, systemImage: "doc.text").font(.footnote)
                    }
                    if let ins = summary.insertions, let del = summary.deletions, ins > 0 || del > 0 {
                        HStack(spacing: 4) {
                            Text("+\(ins)").foregroundStyle(ToolrollTheme.success)
                            Text("−\(del)").foregroundStyle(ToolrollTheme.danger)
                        }
                        .font(.caption.weight(.semibold))
                        .padding(.leading, 2)
                    }
                    Spacer(minLength: 0)
                }
            }

            if let started = RelativeTime.date(summary.startedAt) {
                Text("Started \(RelativeTime.ago(started))")
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
            }
        }
        .padding(16)
        .frame(width: 320, alignment: .leading)
        .background(ToolrollTheme.surface)
    }
}


private struct CaughtUpMark: View {
    var body: some View {
        Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 44))
            .foregroundStyle(ToolrollTheme.success)
            .accessibilityHidden(true)
    }
}

/// A success tap only when the number of things waiting on you goes down.
private struct CountDownFeedback: ViewModifier {
    let count: Int
    let muted: Bool

    func body(content: Content) -> some View {
        content.sensoryFeedback(trigger: count) { old, new in !muted && new < old ? .success : nil }
    }
}

/// A card's press-and-hold menu: a task's, or a request's.
private struct DecisionMenu: ViewModifier {
    enum Item {
        case ask(ListActions<AnyView, EmptyView>)
        case task(WorkRowPeekContextMenu)
        /// An idea for the Roadmap is only ever archived from here. It has no row to pin or select.
        case idea(archive: () -> Void)
    }
    let content: Item?

    @ViewBuilder func body(content view: Content) -> some View {
        switch content {
        case .ask(let actions): view.modifier(actions)
        case .task(let actions): view.modifier(actions)
        case .idea(let archive):
            view.contextMenu { Button("Archive", systemImage: "archivebox", action: archive) }
                .accessibilityActions { Button("Archive", action: archive) }
        case nil: view
        }
    }
}
