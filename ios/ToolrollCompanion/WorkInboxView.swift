import SwiftUI
import struct ToolrollShared.HomePriority
import struct ToolrollShared.LiveShelfModel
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
    @State private var filter: WorkFilter = .all
    @State private var interacting = false
    @State private var editing = false
    @State private var finishItem: FinishSheetItem?
    @State private var showSettings = false
    @State private var showDeck = false
    @State private var showCanvas = false
    @State private var showBrowser = false
    @State private var showWorkflows = false
    @State private var showNewTask = false
    /// A workflow just started, opened once the New task sheet is gone.
    @State private var startedRun: String?
    @FocusState private var promptFocused: Bool
    @State private var filingPrompt = ""
    @State private var filingScope: String?
    @State private var homeReceipt: (scope: String, task: String, title: String, version: String?, id: UUID)?
    @State private var leadFigure: (key: String, image: HomeFigure)?
    @State private var showActivity = false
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
    @State private var stepsRefresh = StepsRefresh()
    @State private var confirmRemove = false
    @State private var pairedFromHere = false
    @State private var showAllMacs = false
    @State private var watchTarget: LiveWatchTarget?
    /// Which "Up first" lists are open.
    @State private var folds = ForYouFolds()
    @State private var workReload = LiveRead()
    @State private var rowDialogs = RowActionDialogs()
    @State private var collapsedSectionNames: Set<String> = ["Done", "Finished", "Settled"]
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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

    /// One slim line over the first card. A section header, because a row's rounded corners would cut into the words.
    private var scopeLine: some View {
        HStack(spacing: DesignTokens.spaceSm) {
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: [headerTitle, headerSubtitle].compactMap { $0 }.joined(separator: "\u{a0}· "))
                    .font(DesignTokens.typeFootnote).foregroundStyle(.secondary).lineLimit(2)
                    .accessibilityIdentifier("home.scope")
                SessionIndicator().dynamicTypeSize(...DynamicTypeSize.xLarge)
            }
            Spacer(minLength: 0)
            if !appState.isTerminal, !appState.isOffline || filter == .archived { filterControl }
        }
        .foregroundStyle(DesignTokens.textPrimary)
        // Stops growing where the bar above it does, so the filter stays on screen.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .frame(minHeight: DesignTokens.targetTouch)
        .textCase(nil)
        .background { DisableListPrefetch().allowsHitTesting(false).accessibilityHidden(true) }
        .listRowInsets(EdgeInsets())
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
        } header: { scopeLine }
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
                        if !selection.active, let sent = homeReceipt, sent.scope == appState.chatScope, let notice = appState.notice(for: sent.task), notice.id == sent.id {
                            Text(verbatim: [sent.title, sent.version, notice.text].compactMap { $0 }.joined(separator: " · "))
                                .font(.callout).fixedSize(horizontal: false, vertical: true)
                                .listRowBackground(Color.clear)
                        }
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
                                            selecting: selection.active
                                        ) {
                                            appState.leadChat.openThread(.direct(item.id), from: .work)
                                        }
                                        .selectionDisabled()
                                        .opacity(selection.active ? 0.5 : 1)
                                        .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
                                    }
                                }
                            } header: {
                                CollapsibleBucketHeader(title: "Threads", count: chats.count, isExpanded: expanded)
                                    .textCase(nil)
                            }
                        }
                    }
                }
                .homeTracking($interacting)
                .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidBeginEditingNotification)) { _ in editing = true }
                .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidEndEditingNotification)) { _ in editing = false }
                .onReceive(NotificationCenter.default.publisher(for: UITextView.textDidBeginEditingNotification)) { _ in editing = true }
                .onReceive(NotificationCenter.default.publisher(for: UITextView.textDidEndEditingNotification)) { _ in editing = false }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .listSectionSpacing(.compact)
                .scrollPauseGate(appState.scrollGate, surface: "for-you")
                .onChange(of: filter, initial: true) { _, next in appState.activeWorkView = next.view }
                .onChange(of: appState.chatScope) { _, _ in folds = ForYouFolds() }
                .onChange(of: page.value?.groups?.groups ?? [], initial: true) { _, groups in folds.keep(groups) }
                .contentMargins(.top, 0, for: .scrollContent)
                .contentMargins(.bottom, 12, for: .scrollContent)
                .environment(\.showsStaleData, appState.isOffline)
                .refreshable {
                    guard !appState.isTerminal else { return }
                    await appState.loadInbox(filter.view)
                    if filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
                    if shouldRefreshRunning { await appState.loadInbox(.running, quiet: true) }
                    await appState.loadLists()
                    await appState.leadChat.readDirectList()
                    await appState.loadWorkProjects()
                    await appState.loadLiveFleet(afterAction: true)
                    if page.phase == .loaded { refreshed += 1 }
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .softTopScrollEdge(toolbarBackdrop: false)
            .composerBar(softEdge: true) {
                if !appState.isTerminal && !selection.active {
                    HomeWorkComposer(app: appState, chat: appState.leadChat, canStartWork: canStartWork,
                                     promptFocused: $promptFocused, openRun: openWorkflowRun)
                        .id([appState.chatScope, appState.workProject?.id])
                }
            }
            .onDisappear { promptFocused = false }
            .onChange(of: appState.chatScope, initial: true) { _, _ in
                showActivity = false
                activity = nil
                leadFigure = nil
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
                showActivity = false
            }
            .systemInboxRoutes(filter: $filter, path: $path)
            .onChange(of: path) { SystemRouter.shared.cancelAlert() }
            .onChange(of: filter) { SystemRouter.shared.cancelAlert() }
            .cancelAlertOnPresentation(watchTarget != nil || showSettings || showDeck || showCanvas || showBrowser || showWorkflows ||
                      showNewTask || showActivity || showScanner || showAllMacs)
            .onChange(of: appState.needsOrder) { _, _ in
                // Changing the order reloads Needs you in AppState. All also uses that order.
                if filter == .all { Task { await appState.loadInbox(.all) } }
            }
            .task(id: "\(filter.rawValue)#\(appState.refreshTick)#\(appState.isDemoMode)#\(appState.workProject?.id ?? "")#\(appState.leadChat.tab == .work)") {
                guard appState.leadChat.tab == .work, !appState.isTerminal else { return }
                if filter != .needsYou && filter != .all { await appState.loadInbox(.needsYou, quiet: true) }
                await appState.loadInbox(filter.view, quiet: page.value != nil)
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
            .sheet(item: $finishItem) { item in
                FinishSheet(appState: appState, request: item.request)
                    .onDisappear {
                        let id = item.request.task
                        if let scope = appState.chatScope, let notice = appState.notice(for: id), notice.kind == .confirmed {
                            homeReceipt = (scope, id, appState.taskBox(id).row?.title ?? id, nil, notice.id)
                        }
                    }
            }
            .sheet(isPresented: $showActivity) {
                activitySheet
            }
            .sheet(isPresented: $showSettings) {
                SettingsView(appState: appState)
            }
            .sheet(isPresented: $showWorkflows) {
                PhoneWorkflowSheet(app: appState, onOpenRun: openWorkflowRun)
            }
            .fullScreenCover(isPresented: $showDeck) {
                NavigationStack {
                    DecideDeckView(
                        appState: appState,
                        onOpenTask: { taskId in
                            showDeck = false
                            openTask(taskId)
                        },
                        onOpenFlow: { href in
                            showDeck = false
                            Task { if let error = await appState.openFlowDecision(href: href) { appState.notice = error } }
                        },
                        onDismiss: { showDeck = false }
                    )
                }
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
                group.addTask { await app.loadSteps(row.id, quiet: true) }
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
            Menu {
                Picker("Project", selection: $appState.workProject) {
                    Text("All projects").tag(WorkProject?.none)
                    ForEach(appState.workProjectChoices) { one in Text(one.name).tag(WorkProject?.some(one)) }
                }
                .pickerStyle(.inline)
            } label: {
                Label("Projects", systemImage: "folder")
                Text(appState.workProject?.name ?? "All projects")
            }
        }
        if appState.hasSeveralMacs {
            Menu { macMenuItems } label: {
                Label("Macs", systemImage: "desktopcomputer")
                Text(appState.workspaceLabel)
            }
        }
    }

    @ViewBuilder private var macMenuItems: some View {
        Section {
            ForEach(appState.macSummaries) { summary in
                Button {
                    promptFocused = false
                    appState.switchMac(to: summary.id)
                } label: {
                    if summary.id == appState.activeMacID {
                        Label(summary.label, systemImage: "checkmark")
                    } else {
                        Text(summary.label)
                    }
                    Text(MacWords.line(summary))
                }
                .accessibilityLabel("\(summary.label), \(MacWords.line(summary))")
            }
        }
        Section {
            Button { promptFocused = false; showAllMacs = true } label: { Label("All Macs", systemImage: "square.stack") }
            Button { promptFocused = false; showScanner = true } label: { Label("Pair another Mac", systemImage: "plus") }
        }
    }

    @ToolbarContentBuilder
    private var workToolbar: some ToolbarContent {
        if !appState.isTerminal && !appState.isOffline {
            ToolbarItem(placement: .topBarLeading) {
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
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
            if !appState.isTerminal {
                HomeCrewTitleSlot(count: appState.needsCount) {
                    promptFocused = false
                    appState.leadChat.open(.lead)
                }
                PagesButton(app: appState).accessibilityLabel("Pages")
                Menu("More", systemImage: "ellipsis") {
                    if canStartWork { Button("New task", systemImage: "square.and.pencil", action: startTask) }
                    if appearance.swipeToDecide, (appState.needsCount ?? 0) > 1 { reviewAll }
                    if allowsSelection {
                        Button("Select", systemImage: "checkmark.circle") { selection.enter() }
                            .disabled(!appState.canSelectThreads)
                    }
                    Button("Settings", systemImage: "slider.horizontal.3") { promptFocused = false; showSettings = true }
                    if canFilterProjects || appState.hasSeveralMacs { Section { titleMenuItems } }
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
                            Section("Sort waiting tasks") {
                                Picker("Sort", selection: $appState.needsOrder) {
                                    ForEach(NeedsOrder.allCases) { one in Text(one.title).tag(one) }
                                }
                                .pickerStyle(.inline)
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
            .listRowInsets(EdgeInsets(top: 12, leading: 14, bottom: 12, trailing: 14))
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
                              select: allowsSelection ? { selection.enter(need.listKey) } : nil,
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

    private var reviewAll: some View {
        Button("Review all") { promptFocused = false; showDeck = true }
            .font(.subheadline)
            .textCase(nil)
            .accessibilityIdentifier("work.openDeck")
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
            // Selecting keeps the cards, so the one under the finger stays where it is.
            let front = !isStatusNarrowed
            let sections = front ? display.sections.compactMap { section -> WorkSection? in
                guard !section.waiting else { return nil }
                guard section.name == "Pinned" else { return section }
                var remaining = section
                remaining.entries.removeAll(where: isWaiting)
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
                    frontCards(display, page: value)
                }
                ForEach(sections, id: \.name) { section in
                    workSection(section, below: groups)
                }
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

    private func isWaiting(_ entry: NeedsEntry) -> Bool {
        if case .task(let row) = entry { return row.isWaiting }
        return true
    }

    private func frontCards(_ display: Display, page: InboxPage) -> some View {
        let groups = page.groups?.groups ?? []
        let pinned = display.sections.first { $0.name == "Pinned" }?.entries.filter(isWaiting) ?? []
        let entries = page.waitingRows.prefix(groups.count).map(NeedsEntry.task) + pinned
            + (display.sections.first(where: \.waiting)?.entries ?? [])
        let lanes = PhoneLiveShelf(app: appState).feed.agents
        return HomeStack(entries, lanes: lanes, paused: interacting || editing || promptFocused, priority: { item in
            switch item {
            case .task(let row):
                let group = groups.first { $0.id == row.id }
                return HomePriority(item.id, ask: row.need?.ask?.rawValue ?? group?.kind.rawValue,
                                    at: item.raisedAt ?? group?.at, question: row.need?.question != nil,
                                    blocked: row.kind == .unblock || row.check == .failed || row.problem != nil, review: row.kind == .review)
            case .ask(let need):
                return HomePriority(item.id, ask: need.ask?.rawValue, at: need.at, question: need.question != nil)
            }
        }) { item, first in
            Section {
                switch item {
                case .task(let row):
                    let group = groups.first { $0.id == row.id }
                    let target = ThreadTarget.task(appState.taskBox(row.id).row ?? row)
                    let eligible = target.item(demo: appState.usesDemoData) != nil
                    decisionLink(row, visible: first, group: group?.id)
                        .tag(target.id)
                        .selectionDisabled(!eligible)
                        .opacity(selection.active && !eligible ? 0.5 : 1)
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(!first && row.need?.question != nil ? DesignTokens.surfaceQuestion : ToolrollTheme.surface)
                    if let group {
                        ForEach(groupedItems(group, in: display.rows).dropFirst()) { entry in
                            if selection.active {
                                if let row = entry.row { selectionRow(row) }
                                else { inactiveGroupItem(entry.item, group: group) }
                            } else {
                                ForYouItemView(entry.item, of: group, lead: false, folds: $folds,
                                               act: { openTask(group.id) }, open: openLink)
                                    .modifier(GroupedRowActions(app: appState, row: entry.row, dialogs: rowDialogs,
                                        select: allowsSelection ? { selection.enter("task:" + $0) } : nil,
                                        open: openTask) { task, run in
                                            watchTarget = LiveWatchTarget(taskId: task.id, run: run, title: task.title)
                                        })
                            }
                        }
                    }
                case .ask(let need):
                    if let id = need.turboThread {
                        turboLink(need, id: id).disabled(selection.active).selectionDisabled(selection.active)
                    } else {
                        askRow(need)
                    }
                }
            } header: {
                if case .task = item, appState.lists[item.filingKey] == .pinned {
                    Text("Pinned").font(DesignTokens.typeFootnote.weight(.semibold)).foregroundStyle(DesignTokens.textSecondary)
                        .textCase(nil).accessibilityAddTraits(.isHeader)
                }
            }
            .listRowSeparator(.hidden)
            .listRowBackground(ToolrollTheme.surface)
        }
        .id([appState.chatScope, appState.workProject?.id, filter.rawValue])
    }

    private func decisionLink(_ row: WorkRow, visible: Bool, group: String?) -> some View {
        let loaded = appState.steps(row.id)
        let steps = row.homeSteps(loaded.value)
        // Nothing can be approved, answered or merged on terms that were read for an earlier ask.
        let reads = row.kind == .review || row.need?.ask == .answer || row.need?.ask == .approve
        let stepsAsked = appState.taskBox(row.id).stepsAsked
        let current = !reads || stepsAsked == row.need?.asked
        let diff = appState.diff(row.id).value
        let tile = appState.liveTile(for: row.id)
        let action = row.kind == .review ? "Open result" : row.kind == .decide
            ? ([.approve, nil].contains(row.need?.ask) ? "Review plan" : row.kind.word(for: row)) : "Open task"
        let terms = steps?.waitingTerms
        let issue = row.checkIssue(steps)
        let blockers = steps?.review?.accept?.blockers ?? []
        let problem = row.problem ?? blockers.first
        let failed = issue == .failed
        let build = steps?.cards?.first { $0.key == .build && $0.state == .done }?.sentence
        let outcome = row.kind == .review ? build : terms?.decision?.summary.first
        let message = failed ? "Review the failed checks before continuing." : "Check the latest result."
        let answer = row.need?.question?.text ?? problem
            ?? (failed || issue != nil ? message : outcome ?? row.askLine)
        var facts = [String]()
        if let files = terms?.rows.first(where: { $0.label == "Files" })?.words {
            facts.append(files)
        }
        if let run = steps?.review?.run { facts.append("Build #\(run)") }
        let failures = failed ? steps?.cards?.filter { $0.key == .checks && $0.state == .stuck }.map(\.sentence) ?? [] : []
        let warnings = blockers.filter { $0 != answer }
        let failedTask = row.workStatus(steps: steps) == .failed
        let decision = HomeDecision(kind: failedTask || row.kind == .unblock || problem != nil ? .attention : .decision,
                                    summary: answer, facts: facts, caveats: warnings, check: issue,
                                    passed: steps?.passedChecks,
                                    pr: steps?.finish?.run == steps?.review?.run ? steps?.finish?.pr : nil, failures: failures)
        let scope = appState.chatScope
        let run = steps?.review?.run
        let showFigure = visible && row.kind == .review && !appState.isOffline && appState.supportsResultEvidence
            && diff?.current != false
        let key = ResultEvidenceDisplay.loadKey(scope: scope, task: row.id, run: run, latestRun: steps?.latestRun, supported: showFigure)
        let inline = scope != nil && loaded.failure == nil && appState.canRunActions &&
            InboxActions.available(appState, row: row, steps: steps)
        let offer = steps.flatMap { cards in
            FinishOffer.from(cards.finish, task: row.id, review: cards.review, behind: cards.behindMain,
                             phoneMerge: appState.supportsChangeSessions || appState.isDemoMode)
        }
        let merge = steps?.finish?.step == "merge" && offer?.isAct == true && loaded.failure == nil &&
            row.movedToRoadmap == nil && steps?.movedToRoadmap == nil && appState.canRunActions
        let ready = merge && steps?.finish?.anyway == nil && !failed && !failedTask && problem == nil
        let heading = (ready ? "Ready to merge · " : inline && terms != nil ? "Plan ready · " : "") + row.title
        let label = HomeDecisionLabel(title: heading, decision: decision, action: inline || merge ? nil : action, lead: visible,
                                      metadata: row.metadata(steps: steps, diff: diff, tile: tile, offline: appState.isOffline, pr: decision.pr),
                                      tone: failed || failedTask ? .failed : .needs, ready: ready,
                                      compactPlan: inline && terms != nil && problem == nil && issue == nil && !failedTask,
                                      paper: .clear)
        let name = group.map { "for-you-" + $0 } ?? "work.task." + row.id
        func actions(_ part: RowActionPart) -> WorkRowPeekContextMenu {
            WorkRowPeekContextMenu(
                appState: appState, row: row, steps: current ? steps : nil, liveTile: tile, dialogs: rowDialogs, part: part,
                onOpen: { openTask(row.id) },
                onWatchLive: { runId in watchTarget = LiveWatchTarget(taskId: row.id, run: runId, title: row.title) },
                select: allowsSelection ? { selection.enter("task:" + row.id) } : nil
            )
        }
        return VStack(alignment: .leading, spacing: 0) {
            if selection.active {
                label.accessibilityIdentifier(name)
            } else {
                Button { openTask(row.id) } label: { label }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(name)
                    .modifier(actions(.hold))
            }
            // While selecting, a tap anywhere on the card picks it.
            Group {
                if merge, case .act(let label, let request, _, let detail) = offer {
                    VStack(alignment: .leading) {
                        if let detail { Text(verbatim: detail).font(DesignTokens.typeCallout) }
                        CardActionRow {
                            Button(label) {
                                guard scope == appState.chatScope, appState.steps(row.id).value == steps,
                                      appState.latestInbox(appState.activeWorkView).value?.waitingRows.contains(where: { $0.id == row.id && $0.need == row.need }) == true else {
                                    appState.notice = "The result changed. Review it again."
                                    return
                                }
                                finishItem = FinishSheetItem(request: request)
                            }.buttonStyle(ThemeButtonStyle()).accessibilityIdentifier("home.merge")
                                .environment(\.toolrollButtonAccent, ready ? DesignTokens.statusDone : DesignTokens.tintAction)
                            Button("Open result") { openTask(row.id) }.buttonStyle(ThemeButtonStyle(.secondary))
                        }
                    }.padding([.horizontal, .bottom], DesignTokens.spaceLg)
                }
                if inline, let scope, let details = steps {
                    InboxActions(appState: appState, row: row, steps: details, scope: scope) { version, id in
                        homeReceipt = (scope, row.id, row.title, version, id)
                    }
                    .id([scope, row.id, details.task.id, String(details.question?.id ?? 0)])
                    .padding([.horizontal, .bottom], DesignTokens.spaceLg)
                }
                if showFigure, let run {
                    ResultEvidenceSection(appState: appState, task: row.id, run: run, latestRun: run, onDemand: true,
                                          figure: leadFigure?.key == key ? leadFigure?.image : nil).id(key)
                        .padding(.horizontal, DesignTokens.spaceLg).padding(.bottom, DesignTokens.spaceXs)
                }
            }
            .disabled(!current)
            .opacity(selection.active ? 0.5 : 1)
            .allowsHitTesting(!selection.active)
            .accessibilityHidden(selection.active)
        }
        // Inside the swipe: a borderless style around a row's swipe actions keeps the list from ever starting them.
        .buttonStyle(.borderless)
        .modifier(actions(.swipe))
        .task(id: [scope, row.id, row.need?.asked, stepsAsked, String(appState.isOffline), String(appState.refreshTick), String(refreshed)]) {
            // One read for each refresh or reconnect, so a failed one is tried again then and never in a loop.
            let refresh = [scope, String(appState.refreshTick), String(refreshed)]
            guard !appState.isOffline, reads, steps == nil || !current || stepsRefresh.read[row.id, default: refresh] != refresh else {
                if !appState.isOffline { stepsRefresh.read[row.id] = refresh }
                return
            }
            let asked = row.need?.asked
            await appState.loadSteps(row.id, quiet: true, asked: asked)
            if !Task.isCancelled || appState.taskBox(row.id).stepsAsked == asked { stepsRefresh.read[row.id] = refresh }
        }
        .task(id: key) {
            guard showFigure, let run, leadFigure?.key != key,
                  let evidence = try? await appState.resultEvidence(task: row.id, run: run, scope: scope),
                  let shot = evidence.homeScreenshot(task: row.id, run: run), !Task.isCancelled,
                  let data = try? await appState.resultImage(task: row.id, run: run, artifact: shot.artifact, scope: scope),
                  !Task.isCancelled, scope == appState.chatScope,
                  let image = HomeFigure(data: data, caption: shot.caption) else { return }
            leadFigure = (key, image)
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
        appState.leadChat.openThread(.route(.task(id)), from: .work)
    }

    private func selectionRow(_ row: WorkRow) -> some View {
        let target = ThreadTarget.task(appState.taskBox(row.id).row ?? row)
        let eligible = target.item(demo: appState.usesDemoData) != nil
        return ForYouSelectionTaskRow(
            appState: appState,
            taskBox: appState.taskBox(row.id),
            fallbackRow: row
        )
        .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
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
            onSelect: { id in selection.enter(id) }
        )
        .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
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
            if let detail = emptyDetail {
                Text(detail)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
            }
            if filter != .all || appState.workProject != nil {
                VStack(spacing: 0) {
                    if filter != .all {
                        Button("Show all work") { filter = .all }
                            .buttonStyle(.borderless)
                            .frame(minHeight: 44)
                    }
                    if appState.workProject != nil {
                        Button("Show all projects") { appState.workProject = nil }
                            .buttonStyle(.borderless)
                            .frame(minHeight: 44)
                    }
                }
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

    private var emptyDetail: String? {
        if let project = appState.workProject {
            switch filter {
            case .needsYou: return "Nothing is waiting on you in \(project.name)."
            case .all: return "No tasks in \(project.name)."
            case .running: return "Nothing is running in \(project.name)."
            case .queued: return "Nothing is queued in \(project.name)."
            case .archived: return nil
            case .done: return "Nothing has finished in \(project.name)."
            }
        }
        return filter == .needsYou ? "Nothing is waiting on you." : nil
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

/// The refresh each row's steps were last read for. Nothing draws from it.
private final class StepsRefresh { var read: [String: [String?]] = [:] }

/// Isolated home composer so typing into `chat.homeDraft` does not redraw the Work inbox list.
private struct HomeWorkComposer: View {
    let app: CompanionAppState
    @Bindable var chat: LeadChatModel
    let canStartWork: Bool
    @FocusState.Binding var promptFocused: Bool
    let openRun: (String) -> Void
    @AppStorage("home.destination") private var mode = "lead"
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var promptWidth: CGFloat = 108
    @State private var form: NewTaskModel?
    @State private var sending = false
    @State private var problem: String?
    @State private var receipt: String?
    @State private var receiptProject: String?

    var body: some View {
        let lanes = PhoneLiveShelf(app: app).feed.agents
        let scope = app.chatScope
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            HomeAgents(lanes) { lane, note in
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
            if let receipt {
                Button(receipt.isEmpty ? "Sent · Open Lead" : "Started · Open thread") {
                    if receipt.isEmpty { chat.open(receiptProject.map { .project($0) } ?? .lead) } else { openRun(receipt) }
                }
                .padding(.horizontal, DesignTokens.spaceMd).frame(minHeight: DesignTokens.targetTouch)
                .homeSolid(DesignTokens.Radius.field, field: false).accessibilityIdentifier("home.receipt")
            }
            if let problem {
                Text(verbatim: problem).font(DesignTokens.typeFootnote).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, DesignTokens.spaceMd).padding(.vertical, DesignTokens.spaceSm)
                    .homeSolid(DesignTokens.Radius.field, field: false)
            }
            VStack(spacing: 0) {
                // The largest text keeps the choices on Send's own line, so the cards keep the screen.
                let slim = typeSize.isAccessibilitySize
                if !slim { projectPicker.disabled(sending) }
                if mode == "workflow", let form, let project = form.project {
                    TaskWorkflowField(form.workflows, project: project, source: app.taskSource(form.projects), customize: nil)
                        .task(id: project) { await form.loadPresets(app: app) }
                        .disabled(sending)
                }
                HStack(spacing: DesignTokens.spaceXs) {
                    TextField(mode == "lead" ? "Ask the Lead…" : "Describe the task…", text: $chat.homeDraft, axis: .vertical)
                        // Disabling a field that has the keyboard gives the keyboard back to it once it's enabled again.
                        .focused($promptFocused).textFieldStyle(.plain).accessibilityIdentifier("work.prompt")
                        .lineLimit(1...(slim ? 2 : 4)).frame(minWidth: slim ? nil : promptWidth, minHeight: DesignTokens.targetTouch)
                    if promptFocused {
                        Button { promptFocused = false } label: {
                            Image(systemName: "keyboard.chevron.compact.down").frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                        }.accessibilityLabel("Dismiss keyboard")
                    }
                    if !slim { modelChip(scope).layoutPriority(1).disabled(sending) }
                }
                HStack(spacing: DesignTokens.spaceXs) {
                    if canStartWork { HomeModes(chosen).layoutPriority(slim ? 1 : 0) }
                    if slim {
                        modelChip(scope)
                        projectPicker.lineLimit(1).homeControlSize("Project")
                    }
                    Spacer(minLength: 0)
                    Button { send(scope) } label: {
                        Image(systemName: "arrow.up.circle.fill").font(.title).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                            .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                    }
                    .layoutPriority(1)
                    .accessibilityLabel("Send").accessibilityIdentifier("home.send")
                    .disabled(!app.canRunActions || chat.homeDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                              (mode != "lead" && (!canStartWork || form?.verified != true)) ||
                              (mode == "workflow" && form?.preset == nil))
                }.disabled(sending)
            }
            .padding(.horizontal, DesignTokens.spaceMd).padding(.vertical, DesignTokens.spaceXs)
            .composerFill()
        }
        .onAppear { app.shelfHosts += 1 }
        .onDisappear { app.shelfHosts = max(0, app.shelfHosts - 1) }
        .task(id: [mode, String(canStartWork)]) {
            problem = nil
            guard mode != "lead", canStartWork else { return }
            let model = form ?? NewTaskModel(scope: scope, cached: app.workProjectChoices, selected: app.workProject?.id)
            if !model.verified { await model.load(app: app) }
            guard !Task.isCancelled else { return }
            model.plainTask = mode == "task"
            form = model
            if case .unavailable(let why) = model.phase { problem = why }
            else if !model.verified { problem = model.refreshFailure ?? "Couldn’t load projects. Choose Task again." }
        }
        .padding(.horizontal, DesignTokens.spaceLg).padding(.vertical, DesignTokens.spaceXs)
    }

    /// A tap on Task or Workflow with nothing written yet goes straight to writing. Nothing else opens the keyboard.
    private var chosen: Binding<String> {
        Binding(get: { mode }, set: {
            mode = $0
            if $0 != "lead", chat.homeDraft.isEmpty { promptFocused = true }
        })
    }

    @ViewBuilder private func modelChip(_ scope: String?) -> some View {
        if mode == "lead" && (app.supportsModels || app.isDemoMode) {
            PhoneLeadModel(app: app, project: "all", pairing: scope, working: chat.isWorking, onDemand: true)
        }
    }

    @ViewBuilder private var projectPicker: some View {
        if mode != "lead", let form, form.project != nil, form.projects.count > 1, app.workProject == nil {
            Picker("Project", selection: Bindable(form).project) {
                ForEach(form.projects) { Text(verbatim: $0.name).tag(Optional($0.id)) }
            }
        }
    }

    private func send(_ scope: String?) {
        guard !sending, scope == app.chatScope else { return }
        sending = true
        promptFocused = false
        receipt = nil
        receiptProject = nil
        problem = nil
        let text = chat.homeDraft
        Task {
            defer { sending = false }
            guard scope == app.chatScope else { return }
            if mode == "lead" {
                problem = await chat.askFromHome(text)
                guard problem == nil else { return }
                receipt = ""
            } else if let form {
                let words = HomeTaskPrompt(text)
                form.title = words.title
                form.details = words.details
                form.plainTask = mode == "task"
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

/// Stops UIKit's `UICollectionView` idle prefetching from batch-creating and self-sizing offscreen
/// SwiftUI rows in one main-thread turn mid-scroll; rows instead materialize as they enter view.
private struct DisableListPrefetch: UIViewRepresentable {
    final class ProbeView: UIView {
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
                    liveTile: taskBox.liveTile, defaultHost: appState.workspaceLabel,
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

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            StatusGlyph(tone: tone)
            Text(word).foregroundStyle(.secondary)
        }
        .font(size)
        .accessibilityElement(children: .combine)
    }
}

private extension WorkRow {
    @MainActor func metadata(steps: StepCards?, diff: ResultDiff?, tile: LiveFleetTile?, offline: Bool, pr: Int? = nil) -> WorkMetadata {
        let changes = homeChanges(steps: steps, diff: diff, tile: tile)
        return WorkMetadata(changes, project: project, age: offline ? nil : age, pr: pr)
    }
}

struct WorkRowCard: View, Equatable {
    let row: WorkRow
    let steps: StepCards?
    let diff: ResultDiff?
    var liveTile: LiveFleetTile? = nil
    var defaultHost: String? = nil
    var host: String? = nil
    var offline = false
    var archived = false
    var notificationPreferences: NotificationStatePreferences = .default
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row
            && lhs.steps == rhs.steps
            && lhs.diff == rhs.diff
            && lhs.liveTile == rhs.liveTile
            && lhs.defaultHost == rhs.defaultHost
            && lhs.host == rhs.host
            && lhs.offline == rhs.offline
            && lhs.archived == rhs.archived
            && lhs.notificationPreferences == rhs.notificationPreferences
    }

    private var isArchived: Bool { archived || row.archived != nil }
    private var paused: Bool { row.kind == .running && (liveTile?.isPaused == true || row.status.token.contains("paused")) }

    private var summary: String {
        if offline && row.kind == .decide { return "\(row.kind.word(for: row)) when your Mac is back" }
        if paused { return "Paused" }
        if offline && row.kind == .running { return "Running when last connected" }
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
        let workStatus = row.workStatus(steps: steps)
        let tone = paused || ((offline || liveTile?.isQuietOrOffline == true) && row.kind == .running) ? WorkTone.neutral : workStatus
        let badgeTone = (tone == .done && row.kind.isNeedsYou) ? WorkTone.needs : tone
        let showsGlyph = !isArchived && badgeTone != .neutral && notificationPreferences.showsListBadge(for: badgeTone)
        let compactAge = offline ? "" : RepoPill.compactAge(row.age)
        let hostBadge = HostBadgePolicy.nonDefaultHost(host: host, defaultHost: defaultHost)
        let unread = !isArchived && row.isUnread
        let summaryText = summary
        let preview = isArchived ? "Archived" : (liveTile?.fileOverlap ?? row.fileOverlap ?? summaryText)

        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 6) {
                if showsGlyph {
                    StatusGlyph(badgeTone, size: 12)
                }
                Text(verbatim: row.title)
                    .font(.subheadline.weight(unread ? .semibold : .regular))
                    .foregroundStyle(isArchived || row.seen == true ? DesignTokens.textSecondaryOpaque : ToolrollTheme.ink)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    .truncationMode(.tail)
                Spacer(minLength: 6)
                if !compactAge.isEmpty {
                    Text(compactAge)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                        .fixedSize()
                }
            }

            HStack(alignment: .center, spacing: 6) {
                RepoPillView(project: row.project, size: .compact)
                    .equatable()
                Text(verbatim: preview)
                    .font(.footnote)
                    .foregroundStyle(workStatus == .failed ? ToolrollTheme.danger : ToolrollTheme.muted)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    .truncationMode(.tail)
                if let hostBadge {
                    Spacer(minLength: 4)
                    HostBadgeView(host: hostBadge)
                }
            }
        }
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue([unread ? "Unread" : nil, accessibilityDetails(summary: summaryText)].compactMap { $0 }.joined(separator: ", "))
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
    @State private var showDetails = false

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
                Button(showDetails ? "Hide" : "Details") { withAnimation(interactionSpring) { showDetails.toggle() } }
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
            + Text(saved.formatted(date: .omitted, time: .shortened))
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

/// Only the visible task's current steps can supply a question or a plan to sign.
private struct InboxActions: View {
    let appState: CompanionAppState
    let row: WorkRow
    let steps: StepCards
    let scope: String
    let showNotice: (String?, UUID) -> Void
    @State private var sending = false
    @State private var previousNotice: UUID?
    @State private var previousPlan: ApprovalTerms?
    @State private var stale = false

    static func available(_ state: CompanionAppState, row: WorkRow, steps: StepCards?) -> Bool {
        guard let steps, !steps.approvesRelease else { return false }
        switch NextStep(row: row, steps: steps, diff: nil, supportsWorkV2: state.supportsWorkV2) {
        case .answerQuestion:
            guard row.need?.ask == .answer, let question = steps.question, !question.options.isEmpty else { return false }
            return row.need?.question?.id == question.id || row.need?.action?.href == "/d/\(question.id)"
        case .approvePlan:
            guard row.need?.ask == .approve, let terms = steps.waitingTerms, !terms.key.isEmpty, !terms.rows.isEmpty else { return false }
            return state.isDemoMode || state.passkeyStatus?.registered != false
        default: return false
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if sending, let notice = appState.notice(for: row.id), notice.id != previousNotice, notice.kind == .confirmed {
                Text(verbatim: notice.text).font(.callout)
            } else if let terms = steps.waitingTerms {
                let notice = appState.notice(for: row.id)
                let before = previousPlan ?? notice?.shownTerms
                let changed = before.map { ApprovalTermsChange.changedLabels(old: $0, new: terms) } ?? []
                if let notice, notice.kind != .confirmed {
                    Text(verbatim: notice.text).font(.subheadline).foregroundStyle(ToolrollTheme.danger)
                }
                if notice?.kind != .changed && (stale || !changed.isEmpty || (before != nil && before?.key != terms.key)) {
                    Text("The plan changed. Review it again.").font(.subheadline).foregroundStyle(ToolrollTheme.danger)
                }
                TaskPlanView(terms: terms, cards: steps, changed: changed, cardTitle: row.title)
                HomePlanActions { note in
                    submit(version: nil) { await appState.planDifferently(taskId: row.id, cards: steps, note: note) }
                } approve: {
                    Button(steps.task.state == "done" ? "Approve plan" : "Approve and build") {
                        submit(version: "Version \(terms.key.prefix(12))") {
                            await appState.approveAndBuild(taskId: row.id, terms: terms, note: nil)
                        }
                    }
                    .buttonStyle(ThemeButtonStyle(busy: sending)).accessibilityIdentifier("home.approve")
                }
                .id(terms.key)
            } else if let question = steps.question {
                if row.need?.question?.text != question.text { Text(verbatim: question.text).font(.headline) }
                HomeReply(question) { option, note in
                    submit(version: nil) {
                        await appState.answerDecision(taskId: row.id, decisionId: question.id, choice: option.id,
                                                      label: option.label, note: note, confirm: !option.reversible)
                    }
                }
            }
        }
        .disabled(sending || appState.actionInFlight)
        .onChange(of: steps.waitingTerms) { old, _ in previousPlan = old }
    }

    private func submit(version: String?, action: @escaping @MainActor () async -> Bool) {
        guard !sending, !appState.actionInFlight else { return }
        previousNotice = appState.notice(for: row.id)?.id
        sending = true
        Task {
            defer { sending = false }
            guard scope == appState.chatScope, appState.canRunActions, !appState.actionInFlight else { return }
            guard appState.steps(row.id).value == steps, appState.steps(row.id).failure == nil,
                  appState.latestInbox(appState.activeWorkView).value?.waitingRows.contains(where: { $0.id == row.id && $0.need == row.need }) == true else {
                if steps.waitingTerms != nil { stale = true }
                else { appState.notice = "This task changed. Review it again." }
                await appState.loadSteps(row.id, quiet: true)
                return
            }
            _ = await action()
            guard scope == appState.chatScope else { return }
            if let notice = appState.notice(for: row.id), notice.id != previousNotice { showNotice(version, notice.id) }
        }
    }
}
