import struct ToolrollShared.LeadPin
import os
import struct ToolrollShared.WorkflowEditError
import PhotosUI
import QuickLook
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import ToolrollCompanionCore
import ToolrollSharedUI
import class ToolrollShared.ThreadOpening
import struct ToolrollShared.LeadTaskMention
#if DEBUG
import enum ToolrollShared.CrewSample
#endif

extension EnvironmentValues {
    @Entry var threadCovered = false
    /// Set for pages inside the Threads tab, which keep the dock.
    @Entry var inThreadsTab = false
}

// A restored navigation destination can load before the person sees it.
struct VisibleThread: UIViewControllerRepresentable {
    let app: CompanionAppState
    let opening: String?
    @Environment(\.scenePhase) private var phase

    @Environment(\.threadCovered) private var covered

    private final class Cover: UIView {
        var closed: (() -> Void)?
        override func didMoveToWindow() {
            if window == nil { closed?() }
        }
    }

    final class Observer: UIViewController {
        var show: (() -> Void)?
        private var appeared = false
        private let reporter = ThreadOpening()
        private weak var cover: Cover?
        private var modeChange: ObjectIdentifier?
        private var layoutCheckPending = false

        override func viewDidLoad() {
            super.viewDidLoad()
            for name in [UIWindow.didBecomeKeyNotification, UIWindow.didResignKeyNotification, UIApplication.didBecomeActiveNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(recheck(_:)), name: name, object: nil)
            }
        }

        @objc private func recheck(_ note: Notification) { show?() }
        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            show?()
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            appeared = true
            show?()
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            appeared = false
            show?()
        }

        private func recheckAfterLayout() {
            guard !layoutCheckPending else { return }
            layoutCheckPending = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                splitViewController?.viewIfLoaded?.layoutIfNeeded()
                show?()
                // Keep the guard through show so a sidebar that stays open cannot schedule itself again.
                layoutCheckPending = false
            }
        }

        private func watchSidebar(_ split: UISplitViewController) {
            if let coordinator = split.transitionCoordinator {
                let id = ObjectIdentifier(coordinator)
                guard modeChange != id else { return }
                modeChange = id
                if coordinator.animate(alongsideTransition: nil, completion: { [weak self] _ in
                    guard let self, modeChange == id else { return }
                    modeChange = nil
                    recheckAfterLayout()
                }) { return }
            }
            modeChange = nil
            recheckAfterLayout()
        }

        private var visible: Bool {
            guard appeared, UIApplication.shared.applicationState == .active,
                  let window = viewIfLoaded?.window, window.isKeyWindow else { return false }
            if let split = splitViewController, split.viewController(for: .secondary).map({ view.isDescendant(of: $0.view) }) == true {
                switch split.displayMode {
                case .oneOverSecondary, .twoOverSecondary, .twoDisplaceSecondary:
                    // SwiftUI can announce detailOnly before UIKit finishes dismissing the overlay.
                    watchSidebar(split)
                    return false
                default: modeChange = nil
                }
            }
            var top = window.rootViewController
            while let next = top?.presentedViewController { top = next }
            guard let front = top?.viewIfLoaded else { return false }
            if view.isDescendant(of: front) { return true }
            if cover?.superview !== front {
                let marker = Cover()
                marker.isHidden = true
                marker.closed = { [weak self] in Task { @MainActor in self?.show?() } }
                front.addSubview(marker)
                cover = marker
            }
            return false
        }

        func update(_ opening: String?, app: CompanionAppState, refresh: Int) {
            reporter.update(opening != nil && visible ? opening : nil, refresh: refresh) { [weak self] in
                guard let opening, self?.visible == true else { throw CancellationError() }
                try await app.openedThread(opening)
            }
        }
    }

    func makeUIViewController(context: Context) -> Observer { Observer() }
    func updateUIViewController(_ controller: Observer, context: Context) {
        let ready = !covered && phase == .active && app.lockState == .open && app.appIsActive && app.connection == .connected && !app.isOffline
        let refresh = app.refreshTick &+ app.threadRefresh &+ Int(truncatingIfNeeded: app.connectionGeneration)
        controller.show = { [weak controller] in controller?.update(ready ? opening : nil, app: app, refresh: refresh) }
        controller.show?()
    }
}

private extension UIView {
    var composingText: Bool {
        if isFirstResponder, let input = self as? UITextInput { return input.markedTextRange != nil }
        return subviews.contains { $0.composingText }
    }
}

private extension View {
    @ViewBuilder func minimizingTabBar() -> some View {
        if #available(iOS 26, *) { tabBarMinimizeBehavior(.onScrollDown) }
        else { self }
    }
}

/// Each tab keeps its own native navigation stack.
struct RootTabs: View {
    let appState: CompanionAppState
    @Bindable var chat: LeadChatModel
    @SceneStorage("companion.tab") private var savedTab = RootTab.work.rawValue

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollThemeColors) private var colors

    init(appState: CompanionAppState) {
        self.appState = appState
        chat = appState.leadChat
    }

    var body: some View {
        let unread = appState.isOffline ? 0 : appState.unreadNeedsCount
        TabView(selection: Binding(get: { chat.tab == .roadmap ? .work : chat.tab }, set: { chat.selectTab($0) })) {
            WorkInboxView(appState: appState)
                .tabItem {
                    Label(Vocabulary.Phone.forYou, systemImage: (appState.needsCount ?? 0) > 0 ? "tray.full.fill" : "tray.full")
                        .accessibilityValue(unread == 0 ? "" : "\(unread) unread")
                }
                .badge(unread)
                .tag(RootTab.work)
            LeadChatView(appState: appState, chat: chat)
                .tabItem { Label(Vocabulary.Phone.lead, systemImage: chat.isStreaming || chat.chat?.busy == true
                                  ? "ellipsis.bubble.fill" : "person.bust") }
                .tag(RootTab.lead)
            ThreadsView(app: appState, chat: chat)
                .tabItem { Label(Vocabulary.Phone.threads, systemImage: "bubble.left.and.bubble.right") }
                .tag(RootTab.threads)
        }
        .minimizingTabBar()
        .fullScreenCover(isPresented: Binding(
            get: { chat.tab == .roadmap },
            set: { if !$0 && chat.tab == .roadmap { chat.tab = .work } }
        )) {
            RoadmapView(appState: appState)
        }
        .background(TabAppearance(tab: chat.tab, reduceMotion: reduceMotion,
                                  returning: chat.tab == .threads && chat.returnTab != .threads ? chat : nil))
        .onAppear {
            chat.usesTabs = true
            chat.prepareHomeDraft()
            if chat.tab == .work, SystemRouter.shared.latest == nil {
                chat.tab = RootTab(rawValue: savedTab) ?? .work
            }
        }
        .onDisappear { chat.usesTabs = false }
        .onChange(of: chat.tab) { _, tab in savedTab = tab.rawValue }
        .modifier(ThreadUpdates(appState: appState, chat: chat, sidebar: false))
        .modifier(ArchiveFeedback(app: appState))
    }
}

/// Both layouts follow visible cards. On iPad the sidebar already reads the fleet.
struct ThreadUpdates: ViewModifier {
    let appState: CompanionAppState
    let chat: LeadChatModel
    let sidebar: Bool
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            .task(id: shelfScope) {
                if shelfScope != nil { await appState.loadLiveFleet() }
            }
            .task(id: shelfTicket) {
                guard shelfTicket != nil else { return }
                await appState.refreshShelfNeeds(pushed: true)
            }
            .task(id: leadTaskTicket) {
                guard leadTaskTicket != nil else { return }
                await chat.refresh()
            }
            .task(id: listTicket) {
                guard listTicket != nil else { return }
                await chat.readDirectList(pushed: true)
                while !Task.isCancelled, !appState.pushesThreads, !appState.isDemoMode,
                      shelfScope != nil || (followsList && appState.macFeatures?.contains(DirectChat.liveFeature) == true) {
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                    guard !Task.isCancelled, !appState.pushesThreads else { return }
                    if shelfScope != nil && appState.needsTimedRefresh {
                        await appState.loadLiveFleet()
                        await appState.refreshShelfNeeds()
                    }
                    await chat.readDirectList()
                    if !Task.isCancelled { await refreshReceipts() }
                }
            }
            .onChange(of: appState.liveThreadsTick) { _, _ in
                if listTicket != nil && chat.tab == .lead { Task { await refreshReceipts() } }
            }
    }

    private func refreshReceipts() async {
        guard chat.tab == .lead, listTicket != nil,
              chat.chat?.messages.contains(where: { message in
                  message.cards.contains { $0.state == "confirmed" && $0.direct?.awaitingReceipt == true }
              }) == true else { return }
        await chat.refresh()
    }

    private var available: Bool {
        phase == .active && (appState.isDemoMode || appState.connection == .connected) && !appState.isTerminal
    }

    private var leadTaskTicket: String? {
        guard available, chat.tab == .lead, chat.direct.id == nil,
              chat.chat?.messages.contains(where: { $0.cards.contains(where: { $0.task != nil }) }) == true else { return nil }
        return "\(chat.thread.key)-\(appState.liveWorkTick)-\(appState.refreshTick)"
    }

    private var shelfScope: String? {
        guard available, appState.hasShelfHost, !appState.isDemoMode, let scope = appState.chatScope else { return nil }
        return scope
    }

    private var shelfTicket: String? {
        // When For you or Threads is on screen with no project filter, its own work refresh already updates shelf tasks.
        if appState.workProject == nil && (chat.tab == .work || (chat.tab == .threads && chat.threadPath.isEmpty)) { return nil }
        return shelfScope.map { "\($0)-\(appState.liveWorkTick)-\(appState.refreshTick)-\(appState.workProject?.id ?? "")" }
    }

    private var followsList: Bool {
        switch chat.tab {
        case .roadmap: return false
        case .work: return !sidebar
        case .threads: return chat.threadPath.isEmpty
        case .lead:
            return chat.direct.id == nil && chat.chat?.messages.contains(where: {
                $0.cards.contains { $0.direct?.threadId != nil }
            }) == true
        }
    }

    private var listTicket: String? {
        guard available, let scope = appState.chatScope, shelfScope != nil || followsList || chat.tab == .threads || chat.tab == .lead else { return nil }
        return "\(scope)-\(shelfScope != nil)-\(chat.tab.rawValue)-\(appState.liveThreadsTick)-\(appState.refreshTick)-\(chat.reloadThreads)-\(appState.macFeatures?.contains(DirectChat.feature) == true)-\(appState.pushesThreads)"
    }
}

/// Animate only the content container. UIKit still owns selection, the highlight, the back gesture and badges.
private struct TabAppearance: UIViewControllerRepresentable {
    let tab: RootTab
    let reduceMotion: Bool
    let returning: LeadChatModel?
    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.selection.chat = returning
        controller.update(tab, reduced: reduceMotion)
    }

    static func dismantleUIViewController(_ controller: Controller, coordinator: ()) {
        controller.selection.detach()
    }

    // A native reselect can pop the stack without writing SwiftUI's selection.
    // Handle it at shouldSelect, before UIKit or SwiftUI can interpret that pop as Back.
    final class Selection: NSObject, UITabBarControllerDelegate {
        weak var chat: LeadChatModel?
        private weak var tabs: UITabBarController?
        private weak var original: UITabBarControllerDelegate?

        func attach(_ controller: UITabBarController) {
            guard controller.delegate !== self else { return }
            detach()
            tabs = controller
            original = controller.delegate
            controller.delegate = self
        }

        func detach() {
            if tabs?.delegate === self { tabs?.delegate = original }
            tabs = nil
            original = nil
        }

        private func showList() -> Bool {
            guard let chat, chat.tab == .threads, !chat.threadPath.isEmpty else { return false }
            chat.showThreadList()
            return true
        }

        func tabBarController(_ controller: UITabBarController, shouldSelect viewController: UIViewController) -> Bool {
            if controller.selectedViewController === viewController, showList() { return false }
            return original?.tabBarController?(controller, shouldSelect: viewController) ?? true
        }

        @available(iOS 18.0, *)
        func tabBarController(_ controller: UITabBarController, shouldSelectTab tab: UITab) -> Bool {
            if controller.selectedTab === tab, showList() { return false }
            return original?.tabBarController?(controller, shouldSelectTab: tab) ?? true
        }

        override nonisolated func responds(to selector: Selector!) -> Bool {
            super.responds(to: selector) || MainActor.assumeIsolated { original?.responds(to: selector) == true }
        }

        override nonisolated func forwardingTarget(for selector: Selector!) -> Any? {
            MainActor.assumeIsolated { original }
        }
    }

    final class Controller: UIViewController {
        let selection = Selection()
        private var previous: RootTab?

        func update(_ tab: RootTab, reduced: Bool) {
            defer { previous = tab }
            if selection.chat == nil { selection.detach() }
            else if isViewLoaded, view.window != nil { apply() }
            guard let previous, previous != tab, previous == .threads || tab == .threads,
                  let tabs = tabBarController ?? findTabs(),
                  var container = tabs.selectedViewController?.viewIfLoaded,
                  container.window != nil else { return }
            // Individual tab wrappers come and go. Slide their shared parent, leaving the system bar still.
            while let parent = container.superview, parent !== tabs.view, !tabs.tabBar.isDescendant(of: parent) {
                container = parent
            }
            let slide = CATransition()
            slide.type = reduced ? .fade : .push
            if !reduced {
                let movingRight = tab == .threads
                slide.subtype = movingRight ? .fromRight : .fromLeft
            }
            slide.duration = reduced ? 0.16 : 0.30
            slide.timingFunction = CAMediaTimingFunction(name: .easeOut)
            container.layer.add(slide, forKey: "threadTransition")
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            apply()
            DispatchQueue.main.async { [weak self] in self?.apply() }
        }

        func apply() {
            guard let tabs = tabBarController ?? findTabs() else { return }
            if selection.chat != nil { selection.attach(tabs) }
            tabs.tabBar.items?.forEach { $0.badgeColor = .systemGray2 }
        }

        private func findTabs() -> UITabBarController? {
            func search(_ controller: UIViewController?) -> UITabBarController? {
                guard let controller else { return nil }
                if let tabs = controller as? UITabBarController { return tabs }
                for child in controller.children { if let bar = search(child) { return bar } }
                return search(controller.presentedViewController)
            }
            return search(view.window?.rootViewController)
        }
    }
}

/// The conversation with the lead: the central thread or one task's, live replies, and a composer whose drafts wait for
/// a tap.
struct LeadChatView: View {
    let appState: CompanionAppState
    @Bindable var chat: LeadChatModel
    @Environment(\.openURL) private var openWorkspace
    @State private var continuation: MacContinuation?
    @State private var showThreads = false
    /// Picked on that page: the conversation follows, and the page stays for its model.
    @State private var pickedInSettings: ChatThread?
    @State private var showAdvice = false
    @State private var showConversations = false
    @State private var pendingLead: LeadPin?
    @State private var workflow: PhoneChatCard?
    @State private var showWorkflows = false
    @State private var showCardSettings = false
    @State private var cardSettings: SettingsPage?
    @State private var linkedWorkflow: (project: String, id: String)?
    @State private var linkedResult: LinkedResult?
    private struct LinkedResult: Hashable {
        let task: String
        let run: Int
    }
    @State private var visibleUpdates: Set<Int> = []
    @State private var showSignIn = false
    @State private var showQuestions = false
    @State private var showArchived = false
    @State private var editingQueue = false
    @State private var queueBefore: [Int] = []
    @State private var queueOrder: [Int] = []
    @State private var queueText: [Int: String] = [:]
    @State private var path: [Route] = []
    private var supportsDirect: Bool {
        appState.macFeatures?.contains(DirectChat.feature) == true || !(chat.directList?.isEmpty ?? true)
    }
    @State private var diffOptions: [DiffRoute] = []
    @State private var showingFiles = false
    @State private var missingDiff = false

    private var replyDiff: ((String) -> Void)? {
        guard case .task(let task) = chat.thread else { return nil }
        return { text in
            Task {
                let scope = appState.chatScope
                await appState.loadDiff(task)
                guard !Task.isCancelled, appState.chatScope == scope, chat.thread == .task(task) else { return }
                guard let diff = appState.diff(task).value, let run = diff.run else { missingDiff = true; return }
                diffOptions = diff.files.filter { DiffReviewEngine.mentions($0.path, in: text) }.map {
                    DiffRoute(task: task, run: run, file: $0.file, path: $0.path, additions: $0.additions, deletions: $0.deletions)
                }
                if let only = diffOptions.first, diffOptions.count == 1 {
                    path = [.diff(only)]
                } else if diffOptions.isEmpty { missingDiff = true }
                else { showingFiles = true }
            }
        }
    }

    @State private var showNewLead = false
    @State private var showNewShell = false
    @State private var terminalUnavailable = false
    @State private var screenID = UUID()
    @State private var scrollFollow = ChatScrollFollowModel()
    @State private var scrollThrottler = ChatScrollThrottler()
    @State private var scrollActivity = ScrollActivityFlag()
    @GestureState private var dragging = false
    private var userScrolling: Bool { scrollActivity.isScrolling || dragging }
    @State private var folds = WorkFolds()
    @State private var replyPages = LeadPageWindow()
    @Environment(\.scenePhase) private var pagePhase

    private var pageRefs: [LeadPageRef] { chat.chat?.messages.flatMap { $0.pageRefs ?? [] } ?? [] }
    private var pageTicket: String {
        "\(appState.canvasSession)-\(chat.thread.key)-\(pagePhase)-\(appState.isOffline)-\(replyPages.revision)-\(replyPages.requested(pageRefs))"
    }
    @State private var showPhotos = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showCamera = false
    @State private var showFiles = false
    @State private var viewing: ViewerTarget?
    @State private var quickLookURL: URL?
    /// The book and thread the photo picker, camera or Files was opened for: what they return is added only there.
    @State private var attachOwner: LeadChatModel.AttachOwner?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let handoffActivity = "dev.toolroll.ios.chat"
    fileprivate static let bottomID = "bottom"
    private static let signposter = OSSignposter(subsystem: "dev.toolroll.ios", category: "LeadChat")

    struct ViewerTarget: Identifiable {
        let id: String
        let images: [PhoneChatAttachment]
    }

    /// The files Files may offer: PDFs, text, Markdown, JSON and logs.
    private static let fileTypes: [UTType] = [.pdf, .plainText, .json, .text] + [UTType(filenameExtension: "md"), UTType(filenameExtension: "log")].compactMap { $0 }

    private func openWorkflowRun(_ href: String) {
        openDestination(PhoneChatDestination.legacy(href))
    }

    private var visibleOpening: String? {
        guard chat.tab == .lead, path.isEmpty, linkedResult == nil, chat.direct.id == nil, chat.phase == .loaded,
              !chat.stale, !chat.isWorking, !showConversations, !configureLead, !showThreads, !showSignIn, !showQuestions,
              chat.chat?.key == chat.thread.key else { return nil }
        return chat.chat?.opening
    }

    @State private var crew = CrewChatModel()
    @State private var composerFocused = false

    // A keyboard in a sheet must not move the conversation behind it.
    private var composerKeyboard: Bool { composerFocused && appState.shelfKeyboardUp }

    @State private var narrowBar = false
    @Environment(\.dynamicTypeSize) private var barSize

    private var compactCrew: Bool { narrowBar || barSize >= .xLarge || crew.agents.count > 3 }
    @State private var showPages = false

    @ToolbarContentBuilder
    private var crewToolbar: some ToolbarContent {
        let workflows = chat.thread == .lead && appState.canOpenWorkflows
        let pages = appState.canOpenPages
        // iOS can reduce a stack of controls in one toolbar item to its first image.
        ToolbarItem(placement: .topBarTrailing) { CrewPile(crew, compact: compactCrew).modifier(CrewMarks()) }
        if workflows || pages {
            ToolbarItem(placement: .topBarTrailing) {
                LeadMoreMenu(workflows: workflows ? $showWorkflows : nil, pages: pages ? $showPages : nil)
            }
        }
    }

    private var crewKey: String {
        "\(appState.chatScope ?? "")-\(chat.chat?.leadId ?? "")-\(chat.savedAt?.timeIntervalSince1970 ?? 0)-\(chat.stale)-\(appState.canRunActions)"
    }

    private var answerActs: LeadAnswerActs {
        let scope = appState.chatScope
        return LeadAnswerActs(send: appState.changesAnswers(), back: { task, note in
            guard scope == appState.chatScope else { return }
            appState.answerToSendBack = AnswerToSendBack(scope: scope, task: task, note: note)
            openCardTask(task)
        }, changed: { await chat.refresh() })
    }

    private func openCrew() async {
        let read = chat.chat
        let anchors = ChatTimeline.anchors(chat.timeline)
        #if DEBUG
        if appState.isDemoMode, let state = CrewDemo.selected {
            let on = read?.messages.flatMap(\.cards).contains { $0.id == CrewSample.card && $0.state == "confirmed" } == true
            await crew.demo(state, messages: CrewSample.inChat(state) ? anchors : [], cardOn: on)
            return
        }
        #endif
        let scope = appState.chatScope
        await crew.open(leadId: read?.leadId, seed: read?.crew, allowed: appState.canRunActions && read?.canSend == true,
                        stale: chat.stale, messages: anchors, scope: scope ?? "") { [weak appState] request in
            guard let appState, let scope, scope == appState.chatScope else { throw URLError(.userAuthenticationRequired) }
            return try await appState.chatFetch(scope: scope) { try await $0.crewChat(request) }
        }
    }

    private var navigation: some View {
        NavigationStack(path: $path) {
            content
                .environment(crew)
                .leadAnswers(key: "\(appState.chatScope ?? "")-\(chat.thread.key)", allowed: appState.canRunActions && !chat.stale, answerActs)
                .task(id: crewKey) { await openCrew() }
                .onChange(of: ChatTimeline.anchors(chat.timeline).map(\.0)) { _, _ in
                    if !crew.isDemo { Task { await crew.follow(ChatTimeline.anchors(chat.timeline)) } }
                }
                .onChange(of: crew.settingsRevision) { _, _ in
                    if !crew.isDemo { Task { await chat.refresh() } }
                }
                .onChange(of: appState.threadRefresh) { _, _ in
                    if crew.active && !chat.stale { Task { await crew.reload() } }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .softTopScrollEdge()
                // Above the toolbar's fade, so the pinned words stay sharp.
                .safeAreaInset(edge: .top, spacing: 0) {
                    VStack(spacing: 0) {
                        if !crew.fanned && !composerKeyboard { shortcuts }
                        CrewBar(crew: crew, status: separateStatus && (!crew.fanned || crew.notice == nil) ? subtitle : nil)
                    }
                }
                .modifier(CrewMarks())
                // A tap anywhere on the conversation (or its empty, loading or offline state) puts the keyboard away,
                // as in Messages. Simultaneous, so links, cards and buttons still get the same tap.
                .contentShape(Rectangle())
                .simultaneousGesture(TapGesture().onEnded { dismissKeyboard(); crew.fanned = false })
            .environment(\.showsStaleData, chat.stale || appState.connection == .connecting || chat.directListStale)
            .background(VisibleThread(app: appState, opening: visibleOpening))
            .onGeometryChange(for: Bool.self) { $0.size.width < 375 } action: { narrowBar = $0 }
            .phoneTitle(navigationTitleText, opensMenu: true) {
                if crew.fanned { CrewFan(crew).modifier(CrewMarks()) }
            }
            .navigationBarTitleDisplayMode(.inline)
            .modifier(LeadNavigationSubtitle(text: crew.fanned || separateStatus ? nil : subtitle))
            .modifier(CrewNotice(crew))
            // Not on the button: a crew that starts or ends swaps the buttons, and the open page must stay.
            .modifier(PagesSheet(app: appState, showing: $showPages))
            .toolbarTitleMenu { if !crew.fanned { conversationMenu } }
            .toolbar(crew.active && composerKeyboard ? .hidden : .automatic, for: .tabBar)
            .sheet(item: $continuation) { review in
                MacContinuationSheet(review: review, app: appState, chat: chat)
            }
            .sheet(isPresented: $showConversations, onDismiss: openPendingLead) { conversationList }
            .sheet(item: $chat.domainLead) { pin in
                if let scope = appState.chatScope { domainSheet(pin, scope: scope) }
            }
            .onChange(of: appState.chatScope) {
                pendingLead = nil
                showNewLead = false
                showConversations = false
                chat.domainLead = nil
            }
            .toolbar {
                if !crew.fanned && (appState.supportsLists || supportsDirect || chat.teamLeads != nil || chat.leadLoadProblem != nil) {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            dismissKeyboard()
                            showArchived = false
                            showConversations = true
                        } label: {
                            AgentFace(identity: currentLeadFace, status: chat.chat?.busy == true ? .working : .unknown, size: 38, badge: false)
                                .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Conversations")
                    }
                }
                if crew.fanned {
                    ToolbarItem(placement: .topBarTrailing) { CrewFanClose(crew).buttonStyle(.plain) }
                } else if !crew.agents.isEmpty {
                    crewToolbar
                } else {
                    if chat.thread == .lead {
                        ToolbarItem(placement: .topBarTrailing) {
                            PhoneWorkflowToolbarButton(app: appState, presented: $showWorkflows)
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) { PagesButton(app: appState, showing: $showPages) }
                }
            }
            .composerBar {
                if chat.thread.isPast {
                    pastFooter
                } else {
                VStack {
                    if let waiting = chat.chat?.waiting, waiting.count > 1 {
                        Button("Edit queue (\(waiting.count))") {
                            queueBefore = waiting
                            queueOrder = waiting
                            queueText = Dictionary(uniqueKeysWithValues: (chat.chat?.messages ?? []).map { ($0.id, $0.text) })
                            dismissKeyboard()
                            editingQueue = true
                        }
                    }
                    composerArea
                }
                }
            }
            .navigationDestination(item: $chat.direct.id) { id in
                DirectChatView(app: appState, chat: chat, id: id, scope: appState.chatScope).id("\(appState.chatScope ?? ""):\(id)")
            }
            .navigationDestination(item: $linkedResult) { result in
                TaskDetailView(appState: appState, taskId: result.task, linkedRun: result.run)
            }
            .navigationDestination(isPresented: $configureLead) {
                AgentsModelsView(appState: appState, project: modelProject, leadOnly: true, focus: "lead")
                    .onDisappear { Task { await chat.refresh() } }
                    .id(appState.chatScope)
            }
            .navigationDestination(isPresented: $showThreads) {
                AgentsModelsView(appState: appState, chat: chat) { picked in
                    pickedInSettings = picked == chat.thread ? nil : picked
                }
                    .id(appState.chatScope)
            }
            .navigationDestination(for: Route.self) { route in
                RouteScreen(appState: appState, route: route)
            }
        }
    }

    private var conversationSheets: some View {
        navigation
        .environment(\.openRoute, { route in
            if case .diff = path.last { path.removeLast() }
            path.append(route)
        })
        .environment(\.replaceTaskRoute, { id in path = [.task(id)] })
        .discardingLinks()
        .onAppear {
            chat.appear(screenID)
            #if DEBUG
            if chat.debugShowThreads { chat.debugShowThreads = false; showThreads = true }
            if chat.debugShowNewLead { chat.debugShowNewLead = false; Task { await chat.loadTeamLeads(); showNewLead = true } }
            #endif
        }
        .onDisappear { chat.disappear(screenID) }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: max(1, chat.photosLeft), matching: .images, preferredItemEncoding: .current)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            let owner = attachOwner
            Task {
                var photos: [(data: Data, name: String)] = []
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self) { photos.append((data, "photo.\(item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg")")) }
                }
                // Another Mac or thread on screen now: nothing picked for this one is added (or uploaded) there.
                guard chat.owns(owner) else { return }
                chat.addPhotos(photos)
            }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { image in if chat.owns(attachOwner) { chat.addImages([image], name: "photo.jpg") } }
                .ignoresSafeArea()
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: Self.fileTypes, allowsMultipleSelection: true) { result in
            if case .success(let urls) = result, chat.owns(attachOwner) { chat.addFiles(urls) }
        }
        .fullScreenCover(item: $viewing) { target in
            AttachmentViewer(images: target.images, loader: chat.attachmentLoader, selection: target.id)
        }
        .quickLookPreview($quickLookURL)
        .onChange(of: chat.attachmentLoader.generation) { _, _ in
            viewing = nil
            quickLookURL = nil
        }
        .onChange(of: chat.timeline.count) { _, _ in debugOpenAttachments() }
        .onChange(of: chat.savedAt) { _, _ in debugOpenAttachments() }
        .onChange(of: appState.connection) { _, _ in chat.connectionChanged() }
        .sensoryFeedback(.impact(weight: .light), trigger: chat.sentCount)
        .sensoryFeedback(.success, trigger: chat.firstTokenCount)
        .sensoryFeedback(.error, trigger: chat.errorCount)
        .sheet(isPresented: $editingQueue) {
            NavigationStack {
                List {
                    ForEach(queueOrder, id: \.self) { id in
                        Text(queueText[id].flatMap { $0.isEmpty ? nil : $0 } ?? "Message #\(id)").lineLimit(3)
                            .themedRowSurface()
                    }
                    .onMove { queueOrder.move(fromOffsets: $0, toOffset: $1) }
                }
                .themedGroupedSurface()
                .environment(\.editMode, .constant(.active))
                .phoneTitle("Queued messages")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { editingQueue = false } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") {
                            let target = chat.thread, expected = queueBefore, order = queueOrder
                            editingQueue = false
                            if expected != order { Task { await chat.reorder(target, expected: expected, order: order) } }
                        }
                    }
                }
            }
            .themedSheetBackground()
            .presentationDetents([.large])
        }
        .confirmationDialog("Open diff", isPresented: $showingFiles) {
            ForEach(diffOptions, id: \.file) { file in
                Button(file.path) { path = [.diff(file)] }
            }
        }
        .alert("No matching file in the current changes.", isPresented: $missingDiff) { Button("OK") {} }
        .alert(chat.alert ?? "", isPresented: Binding(get: { chat.alert != nil }, set: { if !$0 { chat.alert = nil } })) { Button("OK") {} }
        .sheet(isPresented: $showCardSettings, onDismiss: { Task { await chat.refresh() } }) {
            SettingsView(appState: appState, initialPage: cardSettings)
        }
        .sheet(isPresented: $showSignIn, onDismiss: { Task { await chat.refresh() } }) {
            NavigationStack {
                AgentsModelsView(appState: appState, focus: "check")
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Close") { showSignIn = false } }
                    }
            }
        }
        .fullScreenCover(isPresented: $showQuestions) {
            NavigationStack {
                DecideDeckView(appState: appState, onOpenTask: { id in
                    showQuestions = false
                    openCardTask(id)
                }, onOpenFlow: { href in
                    showQuestions = false
                    openWorkflowRun(href)
                }, onDismiss: { showQuestions = false })
            }
        }
        .sheet(isPresented: $showWorkflows, onDismiss: {
            linkedWorkflow = nil
        }) {
            if appState.canOpenWorkflows {
                PhoneWorkflowSheet(app: appState, project: linkedWorkflow?.project, workflowID: appState.editsWorkflows ? linkedWorkflow?.id : nil, onOpenRun: openWorkflowRun)
            } else if appState.supportsUpdates, let mac = appState.activeMacID {
                UpdateSheet(appState: appState, targetMacID: mac)
            } else {
                updateRequired("Workflows")
            }
        }
        .sheet(isPresented: $showNewLead, onDismiss: openPendingLead) {
            let scope = appState.chatScope
            NewLeadSheet(projects: chat.teamLeads?.projects ?? [], starters: chat.teamLeads?.starters ?? []) { request in
                pendingLead = try await chat.addLead(request, scope: scope)
            }
        }
    }

    private var pageSheets: some View {
        conversationSheets
        #if DEBUG
        .frame(width: appState.isDemoMode ? CrewDemo.phoneWidth : nil)
        #endif
        .sheet(item: $workflow, onDismiss: {
            Task { await chat.refresh() }
        }) { card in
            PhoneWorkflowSheet(app: appState, proposal: card.id,
                               dismissDraft: { chat.dismissCard(card.id) })
        }
        .onChange(of: appState.canvasSession) { _, _ in replyPages = LeadPageWindow() }
        .task(id: pageTicket) {
            guard pagePhase == .active, !appState.isOffline else { return }
            await LeadPageWindow.load(replyPages.requested(pageRefs), into: $replyPages, disconnected: { error in
                if error is OfflineError { return true }
                return error is CompanionConnectionError && !CompanionConnectionPolicy.verdict(for: error).dropsSnapshot
            }) { ids in
                try await appState.canvasFetch { try await $0.replyPages(ids) }
            }
        }
        .task(id: appState.macFeatures) { await chat.loadTeamLeads() }
    }

    private var terminalSheet: some View {
        pageSheets
        .sheet(isPresented: $showNewShell) {
            let store = appState.phoneTerminals
            NewShellSheet(store: store, fixedTarget: shellProject.map { .project($0, macName: store.macName) }) { created in
                showNewShell = false
                path.append(.terminalSession(id: created.id, direction: .fullWidth))
            }
        }
        .alert("Terminal unavailable", isPresented: $terminalUnavailable) {
            Button("View terminals") { path.append(.terminals(project: terminalProjectName)) }
        }
    }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("LeadChatView")
            #endif
        }()
        terminalSheet
        .background {
            LeadTaskStepsObserver(appState: appState, chat: chat)
        }
        .task(id: chat.thread) {
            guard appState.supportsPhoneTerminals else { return }
            if appState.phoneTerminals.activeSurface == nil { await appState.phoneTerminals.refresh() }
        }
        .onChange(of: path) { SystemRouter.shared.cancelAlert() }
        .cancelAlertOnPresentation(showConversations || showCardSettings || showWorkflows || showNewLead || showNewShell)
        .cancelAlertOnPresentation(showSignIn || showQuestions || showingFiles)
        .onChange(of: SystemRouter.shared.generation) { _, _ in
            if case .lead = SystemRouter.shared.latest {
                clearDestinations()
            }
        }
        .onChange(of: appState.chatScope) { _, _ in
            viewing = nil
            clearCardNavigation()
            showWorkflows = false
            linkedWorkflow = nil
        }
        .onChange(of: chat.canvasFocusTarget) { _, target in
            guard target == chat.thread else { return }
            clearDestinations()
        }
        .onChange(of: chat.thread) { _, thread in
            let picked = pickedInSettings == thread
            pickedInSettings = nil
            clearCardNavigation(keepingDirect: true, keepingSettings: picked)
            editingQueue = false
        }
        .userActivity(Self.handoffActivity, isActive: chat.handoffURL != nil && chat.tab == .lead && !showConversations) { activity in
            activity.title = chat.threadTitle
            activity.webpageURL = chat.handoffURL
            activity.isEligibleForHandoff = true
            activity.isEligibleForSearch = false
            activity.isEligibleForPublicIndexing = false
        }
    }

    private func clearDestinations(keepingDirect: Bool = false, keepingSettings: Bool = false) {
        if !path.isEmpty { path = [] }
        linkedResult = nil
        configureLead = false
        if !keepingSettings { showThreads = false }
        if !keepingDirect { chat.direct.openLead() }
    }

    private func clearCardNavigation(keepingDirect: Bool = false, keepingSettings: Bool = false) {
        clearDestinations(keepingDirect: keepingDirect, keepingSettings: keepingSettings)
        showQuestions = false
        showSignIn = false
        visibleUpdates = []
        showingFiles = false
        diffOptions = []
    }

    private func openMention(_ item: LeadTaskMention, active: Bool) {
        SystemRouter.shared.cancelAlert()
        dismissKeyboard()
        let scope = appState.chatScope
        let origin = chat.thread
        switch item.destination {
        case .signIn where active: showSignIn = true
        case .questions where active: showQuestions = true
        case .record(let run): linkedResult = LinkedResult(task: item.task, run: run)
        case .diff(let run):
            Task {
                let read = try? await appState.chatFetch(scope: scope) { try await $0.taskDiff(task: item.task, run: run) }
                guard !Task.isCancelled, appState.chatScope == scope, chat.thread == origin else { return }
                guard let diff = read, let actual = diff.run, run == nil || run == actual, !diff.files.isEmpty else {
                    openCardTask(item.task)
                    return
                }
                diffOptions = diff.files.map {
                    DiffRoute(task: item.task, run: actual, file: $0.file, path: $0.path, additions: $0.additions, deletions: $0.deletions)
                }
                if diffOptions.count == 1, let file = diffOptions.first { path = [.diff(file)] }
                else { showingFiles = true }
            }
        default: openCardTask(item.task)
        }
    }

    private func openCardTask(_ id: String) {
        if chat.usesTabs { chat.openThread(.route(.task(id)), from: .lead) }
        else { path = [.task(id)] }
    }

    private func openSettings(_ page: SettingsPage? = nil) {
        dismissKeyboard()
        cardSettings = page
        showCardSettings = true
    }

    private func openDestination(_ destination: PhoneChatDestination?) {
        SystemRouter.shared.cancelAlert()
        dismissKeyboard()
        switch destination {
        case .task(let id): openCardTask(id)
        case .result(let task, let run): linkedResult = LinkedResult(task: task, run: run)
        case .flowCard(let flow, let card):
            let scope = appState.chatScope
            Task {
                guard scope == appState.chatScope else { return }
                if let error = await appState.openFlowDecision(flow: flow, card: card), scope == appState.chatScope {
                    chat.alert = error
                }
            }
        case .workflow(let project, let id):
            linkedWorkflow = (project, String(id))
            showWorkflows = true
        case .screen(let name):
            switch name {
            case .settings: openSettings()
            case .projects: openSettings(.projects)
            case .appearance: openSettings(.appearance)
            case .lead:
                chat.open(.lead)
                if chat.draft.isEmpty { chat.draft = "Change your name to " }
                chat.canvasFocusTarget = .lead
            case .agents: openSettings(.agents)
            case .approvals: openSettings(.approvals)
            case .terminals: openSettings(.terminals)
            case .workflows: showWorkflows = true
            }
        case nil: chat.alert = "This page isn’t available on this phone."
        }
    }

    private func updateRequired(_ feature: String) -> some View {
        EmptyChatState(symbol: "arrow.down.circle", title: "Update Toolroll on your Mac",
                       message: feature + " needs a newer version of Toolroll.")
    }

    private var terminalProjectName: String? {
        if case .project(let project) = chat.thread {
            return appState.workProjectChoices.first { $0.id == project }?.name
        }
        if let task = chat.thread.taskId, let path = appState.steps(task).value?.task.project {
            return (path as NSString).lastPathComponent
        }
        return appState.workProject?.name
    }

    private var shellProject: TerminalProjectOption? {
        let matches = appState.phoneTerminals.startProjects.filter { terminalProjectName == nil || $0.name == terminalProjectName }
        return matches.count == 1 ? matches.first : nil
    }

    private var linkedTerminal: InteractiveTerminalSession? {
        guard let task = chat.thread.taskId, appState.steps(task).phase == .loaded,
              let cards = appState.steps(task).value, let run = cards.liveRun ?? cards.latestRun else { return nil }
        let matches = appState.phoneTerminals.sessions(forTask: task).filter { $0.runNumber == run }
        return matches.count == 1 ? matches.first : nil
    }

    // MARK: Title

    /// The navigation title names the conversation; its menu (the system title menu) switches between the lead, a
    /// project's conversation and recent task conversations, and opens the lead's model and project settings.
    @ViewBuilder
    private var conversationMenu: some View {
        CrewMenu(crew)
        if appState.hasSeveralMacs, !appState.isDemoMode, let scope = appState.chatScope,
           let snapshot = chat.chat, snapshot.key == chat.thread.key, !crew.active {
            MacContinuationMenu(app: appState) { mac in
                continuation = MacContinuation(mac: mac, scope: scope, messages: snapshot.messages,
                    source: appState.workspaceLabel, current: {
                        chat.chat?.key == snapshot.key && chat.chat?.messages == snapshot.messages &&
                        !chat.stale && !chat.isWorking && appState.canRunActions && !crew.active
                    })
            }
        }
        if appState.supportsPhoneTerminals {
            let store = appState.phoneTerminals
            let thread = chat.thread
            let linked = linkedTerminal
            let project = shellProject
            Button(linked == nil ? "Open terminals" : "Open terminal", systemImage: "terminal") {
                dismissKeyboard()
                Task {
                    if let task = thread.taskId { await appState.loadSteps(task) }
                    await store.refresh()
                    guard appState.phoneTerminals === store, thread == chat.thread else { return }
                    if let linked {
                        guard linkedTerminal?.id == linked.id else { terminalUnavailable = true; return }
                        path.append(.terminalSession(id: linked.id, direction: .fullWidth))
                    } else {
                        path.append(.terminals(project: terminalProjectName))
                    }
                }
            }
            if project != nil || (terminalProjectName == nil && !store.startProjects.isEmpty) {
                Button("New shell", systemImage: "plus") {
                    dismissKeyboard()
                    Task {
                        await store.refresh()
                        guard appState.phoneTerminals === store, thread == chat.thread else { return }
                        guard !store.startProjects.isEmpty, shellProject?.id == project?.id else {
                            terminalUnavailable = true
                            return
                        }
                        showNewShell = true
                    }
                }
            }
        }

        if chat.canStartNewConversation || chat.canAddLead {
            Section {
                if chat.canStartNewConversation {
                    Button { dismissKeyboard(); Task { await chat.startNewConversation() } } label: {
                        Label("New Conversation", systemImage: "square.and.pencil")
                    }
                }
                if chat.canAddLead {
                    Button { dismissKeyboard(); showNewLead = true } label: {
                        Label("New Lead…", systemImage: "person.badge.plus")
                    }
                }
            }
        }
        Picker("Conversation", selection: Binding(get: { chat.thread }, set: { openThread($0) })) {
            ForEach(visible(currentChoices), id: \.thread) { item in
                Label(item.title, systemImage: icon(item)).tag(item.thread)
            }
        }
        .pickerStyle(.inline)
        if !visible(taskThreads).isEmpty {
            Section("Tasks") {
                Picker("Task conversation", selection: Binding(get: { chat.thread }, set: { openThread($0) })) {
                    ForEach(visible(taskThreads), id: \.thread) { item in
                        Label(item.title, systemImage: icon(item)).tag(item.thread)
                    }
                }
                .pickerStyle(.inline)
            }
        }
        if !visible(earlierChoices).isEmpty {
            Section("Earlier") {
                ForEach(visible(earlierChoices), id: \.thread) { choice in
                    if let earlier = choice.past {
                        Button { dismissKeyboard(); chat.openEarlier(earlier) } label: {
                            if let place = earlier.place {
                                Text(earlier.title)
                                Text(place)
                            } else {
                                Text(earlier.title)
                            }
                            if chat.thread == .past(earlier.id) { Image(systemName: "checkmark") }
                            RowPin(appState.lists[choice.key] == .pinned)
                        }
                    }
                }
            }
        }
        Section {
            if chat.thread == .lead && appState.canOpenWorkflows {
                Button { dismissKeyboard(); showWorkflows = true } label: {
                    Label("Workflows", systemImage: "arrow.triangle.branch")
                }
            }
            Button { dismissKeyboard(); showThreads = true } label: {
                Label("Lead Model and Projects…", systemImage: "slider.horizontal.3")
            }
        }
    }

    private struct ThreadChoice {
        let thread: ChatThread
        let title: String
        var past: ChatEarlierConversation?
        var key: String { "chat:" + thread.key }
    }

    private var currentChoices: [ThreadChoice] {
        [ThreadChoice(thread: .lead, title: "All projects")] + projectThreads
    }

    private var earlierChoices: [ThreadChoice] {
        chat.earlierConversations.map { ThreadChoice(thread: .past($0.id), title: $0.title, past: $0) }
    }

    private func visible(_ choices: [ThreadChoice], archived: Bool = false) -> [ThreadChoice] {
        let lists = appState.lists
        return lists.ordered(choices.filter { lists[$0.key].hidden == archived }, id: \.key)
    }

    private func threadIcon(_ choice: ThreadChoice) -> String {
        switch choice.thread {
        case .lead: return "bubble.left.and.bubble.right"
        case .project: return "folder"
        case .task: return "checklist"
        case .past: return "clock"
        }
    }

    private func icon(_ choice: ThreadChoice) -> String {
        if appState.lists[choice.key] == .pinned { return "pin.fill" }
        return threadIcon(choice)
    }

    private var currentLeadFace: FaceIdentity {
        if let pin = chat.pinnedLeads.first(where: { $0.id == chat.chat?.leadId }) { return FaceIdentity(pin: pin) }
        return .lead
    }

    private func openPendingLead() {
        if let pendingLead { chat.pickLead(pendingLead) }
        pendingLead = nil
    }

    @ViewBuilder private var shortcuts: some View {
        if !chat.pinnedShortcuts.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: DesignTokens.spaceMd) {
                    ForEach(chat.pinnedShortcuts) { pin in
                        Button { chat.pickLead(pin) } label: {
                            HStack {
                                AgentFace(identity: .init(pin: pin), status: .unknown, size: 26, badge: false)
                                Text(verbatim: pin.name).lineLimit(1).frame(maxWidth: 160)
                            }.frame(minHeight: DesignTokens.targetTouch)
                        }.buttonStyle(.plain)
                    }
                }.padding(.horizontal)
            }
        }
    }

    private func domainSheet(_ pin: LeadPin, scope: String) -> some View {
        let link = CompanionHandoff.leadURL(consoleUrl: appState.consoleUrl, leadId: pin.id)
        let projects = chat.teamLeads?.leads.first { $0.id == pin.id }?.projects ?? []
        return NavigationStack {
            VStack(spacing: 0) {
                shortcuts
                DomainConversation(leadId: pin.id, name: pin.name, projects: projects,
                    draft: { chat.domainDraft($0, scope: scope) },
                    load: { try await appState.domainConversation(leadId: pin.id, room: $0, scope: scope) },
                    send: { try await appState.sendDomainMessage($0, scope: scope) },
                    fallback: link.map { url in
                        {
                            guard scope == appState.chatScope,
                                  url == CompanionHandoff.leadURL(consoleUrl: appState.consoleUrl, leadId: pin.id) else { return }
                            openWorkspace(url)
                        }
                    })
                    .id(pin.id)
            }
            .navigationTitle(pin.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { chat.domainLead = nil } }
            }
        }.id(scope)
    }

    @ViewBuilder private var leadSwitcher: some View {
        let others = (chat.teamLeads?.leads ?? []).filter { lead in
            !chat.pinnedLeads.contains { $0.id == lead.id }
        }
        if let problem = chat.leadLoadProblem {
            Section {
                Button { Task { await chat.loadTeamLeads() } } label: {
                    Label("\(problem). Retry", systemImage: "arrow.clockwise")
                        .frame(minHeight: DesignTokens.targetTouch)
                }
            }
        }
        if !chat.pinnedLeads.isEmpty {
            Section("Pinned Leads") {
                ForEach(chat.pinnedLeads) { pin in leadChoice(pin) }
            }
        }
        if !others.isEmpty {
            Section("Leads") {
                ForEach(others) { lead in leadChoice(LeadPin(id: lead.id, name: lead.name)) }
            }
        }
    }

    @ViewBuilder private func leadChoice(_ pin: LeadPin) -> some View {
        let current = chat.chat?.leadId == pin.id && !chat.thread.isPast
        let label = HStack(spacing: DesignTokens.spaceMd) {
            AgentFace(identity: .init(pin: pin), status: pin.status == "paused" ? .waiting : .unknown, size: 34, badge: false)
            VStack(alignment: .leading) {
                Text(verbatim: pin.name).fixedSize(horizontal: false, vertical: true)
                if pin.status == "paused" { Text("Paused").font(.footnote).foregroundStyle(DesignTokens.textSecondaryOpaque) }
            }
            Spacer(minLength: 0)
            if current { Image(systemName: "checkmark").accessibilityLabel("Current") }
        }
        .frame(minHeight: DesignTokens.targetTouch)
        .contentShape(Rectangle())
        if !pin.personal || chat.personalThread(for: pin) != nil {
            HStack {
                Button {
                    pendingLead = pin
                    showConversations = false
                } label: { label }
                .buttonStyle(.plain)
                let pinned = chat.pinnedLeads.contains { $0.id == pin.id }
                Button(pinned ? "Unpin" : "Pin") {
                    Task { [scope = appState.chatScope] in await chat.changePin(pin, pinned: !pinned, scope: scope) }
                }
                .buttonStyle(.borderless)
                .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch)
                .fixedSize()
                .accessibilityLabel("\(pinned ? "Unpin" : "Pin") \(pin.name)")
                .disabled(chat.changingPin)
            }
            .themedRowSurface()
        } else {
            NavigationLink {
                LeadActivityView(app: appState, pin: pin,
                                 projects: chat.teamLeads?.leads.first { $0.id == pin.id }?.projects ?? [],
                                 openWorkspace: openWorkspace)
            } label: { label }
            .themedRowSurface()
        }
    }

    private var conversationList: some View {
        let choices = visible(currentChoices + taskThreads + earlierChoices, archived: showArchived)
        return NavigationStack {
            List {
                Section {
                    Picker("Show", selection: $showArchived) {
                        Text("Conversations").tag(false)
                        Text("Archived").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
                if !showArchived {
                    Button("Advice requests", systemImage: "person.2.wave.2") { showAdvice = true }
                        .accessibilityIdentifier("advice.requests")
                    leadSwitcher
                }
                if choices.isEmpty {
                    Section {
                        ContentUnavailableView(showArchived ? "Nothing archived" : "No conversations", systemImage: "bubble.left.and.bubble.right")
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                } else if !choices.isEmpty {
                    Section {
                        ForEach(choices, id: \.thread) { choice in
                            conversationRow(choice)
                                .themedRowSurface()
                        }
                    }
                }
                if !chat.usesTabs && supportsDirect && !showArchived {
                    Section("Direct chats") {
                        ForEach(chat.directList ?? []) { item in
                            Button(item.title) { showConversations = false; chat.direct.id = item.id }
                        }
                        if let error = chat.directFailure {
                            Text(error)
                            Button("Try again") { Task { await chat.readDirectList() } }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(.compact)
            .themedGroupedSurface()
            .phoneTitle(chat.pinnedLeads.isEmpty && chat.teamLeads?.leads.isEmpty != false ? "Conversations" : "Leads and chats")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { showConversations = false } }
            .sheet(isPresented: $showAdvice) {
                let scope = appState.chatScope
                AdviceReview(requests: {
                    try await appState.chatFetch(scope: scope) { try await $0.pendingRequests() }
                }) { id, send in
                    try await appState.chatFetch(scope: scope) { try await $0.decideAdvice(id: id, send: send) }
                }.id(scope)
            }
            .task { await appState.loadLists() }
            .task(id: appState.chatScope) { await chat.loadTeamLeads() }
            .task(id: appState.chatScope) { if !chat.usesTabs { await chat.readDirectList() } }
        }
        .id(appState.chatScope)
        .themedSheetBackground()
    }

    private func conversationRow(_ choice: ThreadChoice) -> some View {
        let open = {
            showConversations = false
            if let past = choice.past { chat.openEarlier(past) } else { openThread(choice.thread) }
        }
        return Button(action: open) {
            HStack {
                Label {
                    VStack(alignment: .leading) {
                        Text(choice.title).lineLimit(2)
                        if let place = choice.past?.place { Text(place).font(.footnote).foregroundStyle(.secondary) }
                    }
                } icon: {
                    if appState.lists[choice.key] == .deleted {
                        Image(systemName: "trash").accessibilityLabel("Deleted")
                    } else {
                        Image(systemName: threadIcon(choice))
                    }
                }
                Spacer()
                RowPin(!showArchived && appState.lists[choice.key] == .pinned)
                if choice.thread == chat.thread { Image(systemName: "checkmark").accessibilityLabel("Current") }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("lead.conversation." + choice.thread.key)
        .modifier(ListActions(app: appState, id: choice.key, title: choice.title,
                              link: CompanionHandoff.chatURL(consoleUrl: appState.consoleUrl, thread: choice.thread),
                              archived: showArchived,
                              deleteDetail: "Removes this conversation from your list. Messages and drafts stay available in Archived.") {
            Button("Open", systemImage: "arrow.up.right.square", action: open)
        } preview: { EmptyView() })
    }

    /// Every project on the Mac, plus the project conversation open now if the list hasn't arrived yet.
    private var projectThreads: [ThreadChoice] {
        var out = appState.workProjectChoices.map { ThreadChoice(thread: .project($0.id), title: $0.name) }
        if case .project = chat.thread, !out.contains(where: { $0.thread == chat.thread }) {
            out.insert(ThreadChoice(thread: chat.thread, title: chat.threadTitle), at: 0)
        }
        return out
    }

    /// Recent task conversations, newest first, with the one open now always listed.
    private var taskThreads: [ThreadChoice] {
        var out = chat.recents.map { ThreadChoice(thread: $0.thread, title: $0.title) }
        if chat.thread.taskId != nil, !out.contains(where: { $0.thread == chat.thread }) {
            out.insert(ThreadChoice(thread: chat.thread, title: chat.threadTitle), at: 0)
        }
        return out
    }

    private func openThread(_ thread: ChatThread) {
        guard thread != chat.thread else { return }
        let title = (projectThreads + taskThreads).first { $0.thread == thread }?.title
        chat.open(thread, title: title)
    }

    /// iOS 26 shows the subtitle under the title; earlier systems fold it into the title.
    private var separateStatus: Bool {
        guard crew.active else { return false }
        if #available(iOS 26, *) { return compactCrew }
        return true
    }

    private var navigationTitleText: String {
        if separateStatus { return chat.threadTitle }
        if #available(iOS 26.0, *) { return chat.threadTitle }
        return subtitle.map { "\(chat.threadTitle) · \($0)" } ?? chat.threadTitle
    }

    /// Only what the title alone doesn't say: demo, an unreachable Mac, which Mac, or the kind of conversation.
    private var subtitle: String? {
        if crew.active && crew.notice == nil && crew.filter != .all { return "\(crew.filter.rawValue) only" }
        if let line = crew.line, !appState.isOffline, !chat.stale { return appState.hasSeveralMacs ? "\(line) · \(appState.workspaceLabel)" : line }
        if appState.isDemoMode { return "Demo · scripted replies" }
        // With several Macs, the title names the one this conversation (and anything typed or sent here) belongs to.
        let mac = appState.hasSeveralMacs ? appState.workspaceLabel : nil
        // The banner under the title says how old the saved copy is; the title says why once.
        if appState.isOffline { return "Can't reach \(mac ?? "your Mac")" }
        if appState.connection == .connecting && chat.stale { return mac.map { "\($0) · Updating…" } ?? "Updating…" }
        if chat.stale { return "Can't reach \(mac ?? "your Mac")" }
        if case .project = chat.thread { return mac.map { "\($0) · Project conversation" } ?? "Project conversation" }
        if case .task = chat.thread { return mac.map { "\($0) · This task's conversation" } ?? "This task's conversation" }
        if case .past = chat.thread, chat.threadTitle != "Earlier conversation" { return mac.map { "\($0) · Earlier conversation" } ?? "Earlier conversation" }
        return mac
    }

    /// An earlier conversation in place of the composer: when it ended, and the way back to the current one.
    private var pastFooter: some View {
        VStack(spacing: 8) {
            if let ended = endedText {
                Text(ended)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
            }
            Button {
                chat.backToCurrent()
            } label: {
                Text("Back to Current Conversation")
            }
            .buttonStyle(PillButtonStyle(filled: true))
            .accessibilityIdentifier("lead.backToCurrent")
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
    }

    private var endedText: String? {
        guard let raw = chat.chat?.thread.endedAt, let date = RelativeTime.date(raw) else { return nil }
        return "Ended \(date.formatted(date: .abbreviated, time: .shortened))"
    }

    // MARK: Content

    @ViewBuilder
    private var content: some View {
        switch chat.phase {
        case .notApprover:
            EmptyChatState(symbol: "person.crop.circle.badge.questionmark", title: "Only approvers chat with the lead",
                           message: "Ask an operator to change your role.") {
                Button("Choose a Mac") { openSettings(.macs) }.buttonStyle(PillButtonStyle(filled: true))
            }
        case .unsupported:
            PhoneUpdateLink(appState: appState, feature: "Lead chat") { updateRequired("Lead chat") }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed(let message) where chat.chat == nil:
            EmptyChatState(symbol: "exclamationmark.bubble", title: "Couldn't open this conversation", message: message) {
                Button("Try again") { Task { await chat.manualRefresh() } }
                    .buttonStyle(OutlineButtonStyle(compact: true))
                    .frame(maxWidth: 200)
            }
        case .idle where chat.chat == nil, .loading where chat.chat == nil:
            if appState.isOffline {
                EmptyChatState(symbol: "wifi.slash", title: "Can't reach your Mac",
                               message: "The conversation shows here once your Mac is back. You can write a draft now.")
            } else {
                VStack { Spacer(); ProgressView(); Spacer() }.frame(maxWidth: .infinity)
            }
        default:
            conversation
        }
    }

    private var showsLiveFooter: Bool {
        guard !chat.stale else { return false }
        if chat.isStreaming { return true }
        if let live = chat.live, live.work == nil {
            return !live.done
        }
        return chat.live.map { !$0.done || $0.ok || !$0.workParts.isEmpty } ?? chat.isWorking
    }

    private var conversation: some View {
        let items = chat.timeline
        let crewOnly = crew.active && items.isEmpty && !showsLiveFooter && chat.thread.taskId == nil
        let layout = ChatTimeline.partition(
            items: items,
            hasLive: showsLiveFooter,
            askedKey: chat.asked?.key,
            waitingIDs: Set(chat.chat?.waiting ?? [])
        )
        let newest = LeadTaskMention.newest((layout.beforeLive + layout.afterLive).flatMap { item -> [LeadTaskMention] in
            guard case .message(let message) = item, message.earlierUpdate != true || visibleUpdates.contains(message.id) else { return [] }
            return message.taskShortcuts.compactMap(\.taskMention)
        })
        let before = layout.beforeLive
        let asked = before.firstIndex { $0.sendKey != nil && $0.sendKey == chat.asked?.key }
        let turn = asked ?? before.lastIndex(where: \.isQuestion) ?? 0
        // The last line has nothing below it to hold still: staying at the end shows what it opened.
        let lastRow = layout.afterLive.isEmpty ? before.last.map { "\(chat.thread.key):\($0.id)" } : nil
        let rowOpened = { [folds] in folds.justOpened != nil && folds.justOpened != lastRow }
        return ScrollViewReader { proxy in
            ScrollView {
                // Not lazy: the Mac sends at most 40 messages, and a lazy list guesses the height of those it hasn't drawn.
                // Each corrected guess moved what was being read, or left empty space at the end.
                VStack(alignment: .leading, spacing: LeadSpacing.rows) {
                    if chat.stale && appState.connection != .connecting {
                        StaleDataBanner(lastUpdated: chat.savedAt)
                    }
                    if chat.chat?.earlier == true {
                        if let cursor = chat.chat?.messages.first?.id {
                            EarlierLeadMessages(app: appState, thread: chat.thread, scope: appState.chatScope, before: cursor)
                                .id([appState.chatScope ?? "", chat.thread.key, String(cursor)])
                        } else { Text("Earlier messages couldn’t be loaded.") }
                    }
                    if !crew.active && items.isEmpty && !chat.isStreaming && chat.chat?.busy != true {
                        startHint
                    }
                    CrewPageStart(crew)
                    CrewRows(crew)
                    if !crewOnly {
                        ForEach(before[..<turn]) { conversationRow($0) }
                        LeadTurn(room: asked != nil, answering: chat.isStreaming || chat.live != nil) {
                            ForEach(before[turn...]) { conversationRow($0) }
                            ending
                            ForEach(layout.afterLive) { conversationRow($0) }
                        }
                        #if DEBUG
                        .background {
                            if ProcessInfo.processInfo.arguments.contains("--sample-chat-keyboard") { ChatKeyboardProbe() }
                        }
                        #endif
                    }
                    CrewPageEnd(crew)
                    Color.clear
                        .frame(height: crewOnly ? 1 : LeadSpacing.end)
                        .id(Self.bottomID)
                }
                .environment(\.newestLeadTasks, newest)
                .pageGutter()
                .padding(.top, 20)
                .environment(\.workFolds, folds)
                .containerRelativeFrame(.horizontal, alignment: .leading)
                .modifier(ChatScrollContentProbe(coordinateSpaceName: "leadChatScroll"))
            }
            .modifier(EndAnchor(following: scrollFollow.followingBottom && !rowOpened() && !dragging, activity: scrollActivity))
            .modifier(BottomTracker(
                follow: Bindable(scrollFollow).state,
                userScrolling: { userScrolling },
                rowOpened: rowOpened,
                shelfResizing: { appState.shelfResizing },
                coordinateSpaceName: "leadChatScroll",
                onResize: { proxy.scrollTo(Self.bottomID, anchor: .bottom) },
                onCatchUp: {
                    scrollThrottler.request(throttled: chat.isStreaming) {
                        guard scrollFollow.followingBottom, !userScrolling else { return }
                        proxy.scrollTo(Self.bottomID, anchor: .bottom)
                    }
                }
            ))
            .modifier(UserScrollTracker(scrollActivity: scrollActivity, dragging: $dragging) {
                scrollThrottler.cancel()
            })
            .scrollPauseGate(appState.scrollGate, surface: "lead-chat")
            .modifier(EndOvershootFix { proxy.scrollTo(Self.bottomID, anchor: .bottom) })
            .onAppear { Self.signposter.emitEvent("LeadThreadOpen") }
            .task {
                if #unavailable(iOS 18.0) {
                    await Task.yield()
                    guard !Task.isCancelled, scrollFollow.followingBottom, !userScrolling else { return }
                    proxy.scrollTo(Self.bottomID, anchor: .bottom)
                }
            }
            .onDisappear { scrollThrottler.cancel() }
            #if DEBUG
            .onChange(of: chat.debugScrollTarget) { _, target in
                if let target { proxy.scrollTo(target, anchor: .top) }
            }
            #endif
            .sensoryFeedback(.success, trigger: chat.cardDoneTick)
            .sensoryFeedback(.error, trigger: chat.cardRefusedTick)
            .sheet(item: Binding(get: { chat.pendingApproval }, set: { if $0 == nil { chat.cancelPendingApproval() } })) { pending in
                CardApprovalSheet(pending: pending, onConfirm: { chat.confirmPendingApproval() }, onCancel: { chat.cancelPendingApproval() })
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await chat.manualRefresh(); await crew.reload() }
            .onChange(of: crew.latest) { old, latest in
                guard latest > old, scrollFollow.state.noteReplyUpdate(userScrolling: userScrolling) else { return }
                scroll(proxy, animated: false)
            }
            .overlay(alignment: .bottom) {
                LeadJumpButtonOverlay(scrollFollow: scrollFollow, hasItems: !items.isEmpty || crew.active, scrolling: { userScrolling }, crew: crew.active) { scroll(proxy) }
            }
            .background {
                LeadScrollObserver(
                    chat: chat,
                    lastItemID: items.last?.id,
                    follow: Bindable(scrollFollow).state,
                    throttler: scrollThrottler,
                    dragging: dragging,
                    userScrolling: { userScrolling },
                    reduceMotion: reduceMotion,
                    proxy: proxy
                )
            }
        }
    }

    @ViewBuilder private func conversationRow(_ item: ChatTimelineItem) -> some View {
        row(item)
        if case .message(let message) = item { CrewRows(crew, after: message.id) }
    }

    @ViewBuilder private func row(_ item: ChatTimelineItem) -> some View {
        let itemCardIDs: Set<Int> = {
            if case .message(let message) = item, !message.visibleCards.isEmpty {
                return Set(message.visibleCards.map(\.id))
            }
            return []
        }()
        let itemDirectIDs: Set<String> = {
            if case .message(let message) = item, !message.visibleCards.isEmpty {
                return Set(message.visibleCards.compactMap { $0.direct?.threadId })
            }
            return []
        }()
        let rowThreads: [DirectChatSummary] = itemDirectIDs.isEmpty
            ? []
            : (chat.directList ?? []).filter { itemDirectIDs.contains($0.id) }
        let rowActing: Set<Int> = itemCardIDs.isEmpty || chat.actingCards.isEmpty
            ? []
            : chat.actingCards.intersection(itemCardIDs)
        let rowOutcomes: [Int: LeadChatModel.CardOutcome] = itemCardIDs.isEmpty || chat.cardOutcomes.isEmpty
            ? [:]
            : chat.cardOutcomes.filter { itemCardIDs.contains($0.key) }
        ChatMessageRow(
            item: item,
            leadName: chat.chat?.leadName ?? "Lead",
            onOpenTask: openCardTask,
            onOpenMention: openMention,
            visibleUpdates: $visibleUpdates,
            onDestination: openDestination,
            chatLink: itemCardIDs.isEmpty ? nil : chat.handoffURL,
            consoleURL: itemCardIDs.isEmpty || appState.isDemoMode ? nil : appState.consoleUrl,
            onRetry: { chat.retry($0) },
            lead: chat,
            onEdit: { chat.edit($0) },
            onRemove: { chat.remove($0) },
            onRemoveWaiting: { id in Task { await chat.removeWaiting(id) } },
            loader: chat.attachmentLoader,
            onOpenDiff: replyDiff,
            onOpenAttachment: { open($0) },
            actingCards: rowActing,
            onDirect: supportsDirect ? { id in
                if chat.usesTabs { chat.openThread(.direct(id), from: .lead) }
                else { chat.direct.id = id }
            } : nil,
            threads: rowThreads, offline: appState.isOffline,
            proposalView: { card in
                AnyView(PhoneWorkflowProposal(app: appState, card: card, openWorkflowSteps: openWorkflowRun) {
                    Task { await chat.refresh() }
                })
            },
            onWorkflow: { workflow = $0 },
            onConfirmCard: { chat.confirmCard($0) },
            onDismissCard: { chat.dismissCard($0) },
            onApproveCard: { dismissKeyboard(); chat.approve($0) },
            cardOutcomes: rowOutcomes,
            approvalAsksPasskey: itemCardIDs.isEmpty || chat.approvalAsksPasskey,
            askedAt: { if case .message(let message) = item { return chat.askedAtByMessageId[message.id] } else { return nil } }(),
            onAnswer: { dismissKeyboard(); chat.answer($0, with: $1) },
            cacheScope: chat.thread.key,
            liveRowFollows: item.sendKey != nil && item.sendKey == chat.asked?.key && chat.askedSince != nil
        )
        .equatable()
        .id(item.id)
        .geometryGroup()
        if case .message(let message) = item, let refs = message.pageRefs {
            LeadPageRows(refs, window: $replyPages, inactive: appState.isOffline, undo: { page in
                try await appState.canvasFetch { try await $0.undoReplyPage(page) }
            }) { page in
                PhoneReplyPage(app: appState, page: page, editable: replyPages.canEdit, refresh: { replyPages.revision += 1 })
            }
        }
    }

    /// What follows the last message: a task's own messages, then the answer being written.
    @ViewBuilder private var ending: some View {
        if let task = chat.thread.taskId, let messages = appState.steps(task).value?.messages {
            TaskMessages(messages: messages)
        }
        LeadStreamingFooter(chat: chat)
    }

    /// Every image of the conversation, in order (the viewer swipes through them).
    private var conversationImages: [PhoneChatAttachment] {
        chat.timeline.flatMap { item -> [PhoneChatAttachment] in
            switch item {
            case .message(let message): return message.attachments.filter(\.isImage)
            case .pending(let entry): return entry.attachments.map(\.asMessageAttachment).filter(\.isImage)
            }
        }
    }

    /// An image opens full screen; a file opens in Quick Look (written to a private folder first).
    private func open(_ attachment: PhoneChatAttachment) {
        if attachment.isImage {
            viewing = ViewerTarget(id: attachment.id, images: conversationImages)
        } else {
            let owner = chat.attachOwner()
            Task {
                guard chat.owns(owner) else { return }
                let url = await chat.attachmentLoader.fileURL(attachment)
                // Another Mac or thread on screen now: nothing of this file is shown or said there.
                guard chat.owns(owner) else { return }
                if let url { quickLookURL = url }
                else { chat.notice = "\(attachment.filename) couldn't be opened. Try again when your Mac is reachable." }
            }
        }
    }

    private func attach(_ source: ChatAttachSource) {
        if source != .paste { dismissKeyboard() }
        attachOwner = chat.attachOwner()
        switch source {
        case .library: showPhotos = true
        case .camera: showCamera = true
        case .files: showFiles = true
        case .paste: chat.addImages(UIPasteboard.general.images ?? [], name: "pasted.png")
        }
    }

    /// DEBUG screenshots: `--lead-open-image` / `--lead-open-file` open the conversation's first image or file once.
    private func debugOpenAttachments() {
        #if DEBUG
        guard !chat.stale, chat.phase == .loaded else { return }
        let all = chat.timeline.flatMap { item -> [PhoneChatAttachment] in
            if case .message(let message) = item { return message.attachments }
            return []
        }
        if chat.debugOpenImage, let first = all.first(where: \.isImage) { chat.debugOpenImage = false; open(first) }
        if chat.debugOpenFile, let first = all.first(where: { !$0.isImage }) { chat.debugOpenFile = false; open(first) }
        #endif
    }

    private func scroll(_ proxy: ScrollViewProxy, animated: Bool = true) {
        scrollFollow.state.jumpToBottom()
        scrollThrottler.reset()
        if animated && !reduceMotion && !userScrolling {
            withAnimation(ToolrollMotion.page(reduceMotion: reduceMotion)) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
        } else {
            proxy.scrollTo(Self.bottomID, anchor: .bottom)
        }
    }

    private var startHint: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(chat.thread == .lead ? "Ask the lead anything about your work." : "Ask the lead about this task.")
                .font(.body.weight(.medium))
                .foregroundStyle(ToolrollTheme.ink)
            Text("Anything it would change comes back to you as a proposal first.")
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.top, 24)
    }

    // MARK: Composer

    private var modelProject: String {
        if case .project(let id) = chat.thread { return id }
        return "all"
    }

    @State private var configureLead = false

    @ViewBuilder private var recoveryButton: some View {
        Group {
            if !appState.canRunActions {
                Button("Reconnect") {
                    Task {
                        _ = await appState.reconnect(quiet: false)
                        await chat.refresh()
                    }
                }
            } else if chat.chat?.recovery == "lead", appState.supportsModels {
                Button("Choose model") { dismissKeyboard(); configureLead = true }
            } else if chat.chat?.recovery == "demo" {
                if appState.isDemoMode { Button("Exit demo") { appState.exitDemoMode() } }
                else { Button("Try demo chat") { appState.enterDemoMode() } }
            } else if chat.chat?.recovery == "projects" {
                Button("Open projects") { openSettings(.projects) }
            } else if chat.chat?.recovery == "lead" {
                Button("Open settings") { openSettings() }
            } else if chat.chat?.problem == nil {
                Button("Refresh") { Task { await chat.refresh() } }
            }
        }
        .font(.callout.weight(.medium))
        .fixedSize(horizontal: false, vertical: true)
        .buttonStyle(PillButtonStyle(filled: true))
    }

    @State private var stoppingReply = false

    private func stopReply() {
        guard chat.canStopTurn else { return }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard !scenes.contains(where: { $0.keyWindow?.composingText == true }) else { return }
        stoppingReply = true
        Task {
            await chat.stopTurn()
            stoppingReply = false
        }
    }

    @ViewBuilder
    private var composerArea: some View {
        LeadComposerDock(
            appState: appState,
            chat: chat,
            crew: crew,
            keyboardUp: composerKeyboard,
            focusChanged: { composerFocused = $0 },
            stoppingReply: stoppingReply,
            onAttach: { attach($0) },
            onStop: { stopReply() },
            recoveryButton: { AnyView(recoveryButton) }
        )
    }
}

/// Isolated composer subview so typing in `$chat.draft` doesn't invalidate the virtualized conversation list.
private struct LeadComposerDock: View {
    @State private var focusRequest = 0
    @State private var questionExpanded = true
    @State private var selectedAskOption: String?
    let appState: CompanionAppState
    @Bindable var chat: LeadChatModel
    let crew: CrewChatModel
    let keyboardUp: Bool
    let focusChanged: (Bool) -> Void
    let stoppingReply: Bool
    let onAttach: (ChatAttachSource) -> Void
    let onStop: () -> Void
    let recoveryButton: () -> AnyView

    private var leadProject: String {
        if case .project(let id) = chat.thread { return id }
        return "all"
    }

    private func send(_ box: CrewBox) {
        guard box.sends else { return }
        if let agent = box.agent {
            let words = chat.draft
            guard !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            Task { await crew.tell(agent, words) }
        } else if chat.send(setup: nil, crew: box.crew) { crew.sentToCrew() }
    }

    private static func defaultOptionID(for ask: ChatAsk) -> String? {
        guard !ask.options.isEmpty else { return nil }
        if let recIndex = ask.options.firstIndex(where: { InlineOptionText.parse($0).recommended }) {
            return String(recIndex)
        }
        return "0"
    }

    private func leadQuestionTray(_ ask: ChatAsk) -> some View {
        let name = chat.chat?.leadName ?? "Lead"
        let options = ask.options.enumerated().map { index, raw in
            let parsed = InlineOptionText.parse(raw)
            return QuestionDockTray.Option(String(index), label: parsed.label, recommended: parsed.recommended)
        }
        return QuestionDockTray(
            id: "\(chat.thread.key)#\(ask.turn)",
            header: "\(name) asks",
            prompt: ask.question,
            options: options,
            dockedToComposer: true,
            selectedID: $selectedAskOption,
            expanded: $questionExpanded,
            enabled: chat.canSendNow
        )
    }

    var body: some View {
        if chat.phase != .notApprover && chat.phase != .unsupported {
            let box = crew.box(chat.draft, files: !chat.attachments.isEmpty)
            VStack(alignment: .leading, spacing: 6) {
                if let notice = chat.notice {
                    Text(notice)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if chat.appliedPageThread == chat.thread {
                    Text("Applied. Send the message when you’re ready.").font(.footnote)
                }
                let activeAsk = box.agent == nil ? chat.activeAsk : nil
                let hasDraftContent = !chat.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !chat.attachments.isEmpty
                let canSubmitDockSelection = activeAsk != nil && selectedAskOption != nil && !hasDraftContent
                let foldShelfForQuestion = activeAsk != nil && questionExpanded
                if chat.thread.taskId == nil && (appState.supportsModels || appState.isDemoMode) {
                    PhoneShelfRow(app: appState, project: leadProject, pairing: appState.chatScope,
                                  working: chat.isWorking, lead: box.agent == nil, keyboardUp: keyboardUp,
                                  folded: foldShelfForQuestion)
                        .equatable().id([appState.chatScope, leadProject])
                } else {
                    PhoneLiveShelf(app: appState, folded: foldShelfForQuestion, keyboardUp: keyboardUp).equatable()
                }
                CrewTo(crew).modifier(CrewMarks())
                if let note = box.note {
                    Text(note).font(.footnote).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("crew.to.note")
                }
                VStack(alignment: .leading, spacing: activeAsk != nil ? -12 : 0) {
                    if let ask = activeAsk {
                        leadQuestionTray(ask)
                            .zIndex(0)
                    }
                    ChatComposer(
                        text: $chat.draft,
                        canSend: chat.canSendNow && (canSubmitDockSelection || box.sends),
                        placeholder: activeAsk != nil ? "Or type your own answer…" : (box.placeholder ?? (chat.thread == .lead ? "Message Lead" : "Ask about this task")),
                        attachments: chat.attachments,
                        canAttach: chat.canAttach,
                        photosLeft: chat.photosLeft,
                        filesLeft: chat.filesLeft,
                        onAttach: onAttach,
                        onRemoveAttachment: { chat.removeAttachment($0) },
                        onRetryAttachment: { chat.retryAttachment($0) },
                        onStop: chat.isWorking ? onStop : nil,
                        stopBesideSend: true,
                        stopping: stoppingReply,
                        canStop: chat.canStopTurn,
                        focusRequest: focusRequest,
                        focusChanged: focusChanged,
                        setupThread: chat.thread.key,
                        everyone: box.crew != nil && crew.choice == nil && crew.reach.count == 1 ? { crew.choose(.lead) } : nil,
                        onSetup: box.agent == nil && box.crew == nil && box.sends ? { if chat.send(setup: $0) { crew.sentToCrew() } } : nil,
                        canSubmitSelection: canSubmitDockSelection,
                        selectionSendLabel: activeAsk != nil ? "Confirm" : nil,
                        onSend: {
                            let typed = chat.draft.trimmingCharacters(in: .whitespacesAndNewlines)
                            if let ask = activeAsk, typed.isEmpty, chat.attachments.isEmpty,
                               let sel = selectedAskOption, let index = Int(sel), ask.options.indices.contains(index) {
                                chat.answer(ask, with: ask.options[index])
                                selectedAskOption = nil
                            } else {
                                send(box)
                            }
                        }
                    )
                    .zIndex(1)
                }
                .onChange(of: crew.chosen) { _, _ in focusRequest += 1 }
                .onChange(of: crew.told) { _, told in
                    if let told, told.text == chat.draft.trimmingCharacters(in: .whitespacesAndNewlines) { chat.draft = "" }
                }
                .onChange(of: chat.draft, initial: true) { _, words in crew.typed(words) }
                .onChange(of: activeAsk?.turn, initial: true) { _, turn in
                    if let ask = activeAsk, turn != nil {
                        questionExpanded = true
                        selectedAskOption = Self.defaultOptionID(for: ask)
                        if appState.shelfSelection.expanded { appState.shelfSelection.expanded = false }
                    } else {
                        selectedAskOption = nil
                    }
                }
                .onChange(of: appState.shelfSelection.expanded) { _, shelfOpen in
                    if shelfOpen && questionExpanded { questionExpanded = false }
                }
                .onChange(of: questionExpanded) { _, trayOpen in
                    if trayOpen && appState.shelfSelection.expanded { appState.shelfSelection.expanded = false }
                }
                .onChange(of: chat.canvasFocusTarget, initial: true) { _, target in
                    guard target == chat.thread else { return }
                    chat.canvasFocusTarget = nil
                    focusRequest += 1
                }
                if let caption = chat.composerCaption {
                    ViewThatFits(in: .horizontal) {
                        HStack {
                            Text(caption).foregroundStyle(ToolrollTheme.muted).fixedSize()
                            Spacer(minLength: 8)
                            recoveryButton()
                        }
                        VStack(alignment: .leading, spacing: 0) {
                            Text(caption).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
                            recoveryButton()
                        }
                    }
                    .font(.footnote)
                }
            }
            .composerDock(compact: keyboardUp)
        }
    }
}

/// Its own view, so opening the shelf doesn't redraw the composer.
private struct PhoneShelfRow: View, Equatable {
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.app === rhs.app && lhs.project == rhs.project && lhs.pairing == rhs.pairing && lhs.working == rhs.working
            && lhs.lead == rhs.lead && lhs.keyboardUp == rhs.keyboardUp && lhs.folded == rhs.folded
    }

    let app: CompanionAppState
    let project: String
    let pairing: String?
    let working: Bool
    /// The Lead gets the message, so its model matters.
    let lead: Bool
    let keyboardUp: Bool
    var folded = false
    @State private var notice: String?

    var body: some View {
        let shelf = PhoneLiveShelf(app: app, folded: folded, keyboardUp: keyboardUp)
        ShelfRow(expanded: !folded && app.shelfSelection.expanded && !keyboardUp && !shelf.feed.projects.isEmpty, shown: lead) {
            shelf.equatable()
        } pill: {
            PhoneLeadModel(app: app, project: project, pairing: pairing, working: working, told: { notice = $0 }, short: true)
                .equatable().id([pairing, project])
        }
        if lead, let notice {
            Text(verbatim: notice).font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondaryOpaque)
        }
    }
}

private extension ChatTimelineItem {
    /// The key this phone sent it with: the same for the waiting send and for the Mac's copy.
    var sendKey: String? {
        switch self {
        case .message(let message): return message.key
        case .pending(let entry): return entry.key
        }
    }

    var isQuestion: Bool {
        if case .message(let message) = self { return message.role == .operatorRole }
        return true
    }
}

private enum LeadSpacing {
    static let rows: CGFloat = 18
    /// The end marker: scrolled to, it leaves nothing below.
    static let end: CGFloat = 13
}

/// The follow state for a conversation (Lead and Direct Chat). It changes with every point scrolled, but only what the
/// screen shows of it redraws the conversation: kept in `@State` itself, each scroll redrew the whole chat, which moved it again.
@MainActor @Observable
final class ChatScrollFollowModel {
    @ObservationIgnored var state = ChatScrollFollowState() {
        didSet {
            if followingBottom != state.followingBottom { followingBottom = state.followingBottom }
            if newReply != state.newReply { newReply = state.newReply }
            if showsJumpButton != state.showsJumpButton { showsJumpButton = state.showsJumpButton }
        }
    }
    private(set) var followingBottom = true
    private(set) var newReply = false
    private(set) var showsJumpButton = false
}

/// The newest question and everything after it. Asked from this phone (`room`), it is at least as tall as the screen:
/// scrolled to the end, the question is at the top, and the answer fills the space below it without moving what is being read.
private struct LeadTurn<Content: View>: View {
    let room: Bool
    /// The running answer is on screen.
    let answering: Bool
    @ViewBuilder let content: () -> Content
    /// The height while the answer runs, kept for the moment its saved copy takes its place: for one layout there is
    /// neither, and the scroll view would fall back to the end under someone reading further up.
    @State private var held: CGFloat = 0

    var body: some View {
        ZStack(alignment: .top) {
            if room {
                Color.clear.containerRelativeFrame(.vertical) { height, _ in
                    // Below it, the end marker; above it, enough room so the question sits cleanly below the top fade.
                    max(0, height - LeadSpacing.rows - LeadSpacing.end - 20)
                }
            }
            VStack(alignment: .leading, spacing: LeadSpacing.rows, content: content)
                // `held` must not squeeze a row that has just grown past it.
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { if answering { held = $0 } }
        }
        .frame(minHeight: held, alignment: .top)
        .onChange(of: answering) { _, answering in
            if !answering { DispatchQueue.main.async { held = 0 } }
        }
    }
}

/// Let the native anchor move with the keyboard transaction. A separate scroll animation trails the composer.
/// Opens at the newest message and stays there as the conversation grows. Reading further up, or with a row opening under
/// the finger, what is above stays still instead.
struct EndAnchor: ViewModifier {
    let following: Bool
    let activity: ScrollActivityFlag

    func body(content: Content) -> some View {
        let pinned = following && !activity.isScrolling
        if #available(iOS 18.0, *) {
            content.defaultScrollAnchor(.bottom).defaultScrollAnchor(pinned ? .bottom : .top, for: .sizeChanges)
        } else {
            content.defaultScrollAnchor(pinned ? .bottom : nil)
        }
    }
}

/// Isolated streaming footer so per-token `chat.live` updates only re-evaluate the streaming tail, never prior rows.
private struct LeadStreamingFooter: View {
    let chat: LeadChatModel

    var body: some View {
        let name = chat.chat?.leadName ?? "Lead"
        if let live = chat.live, live.work == nil {
            if !chat.stale && !live.done { StreamingReply(snapshot: live, leadName: name).id("live") }
        } else if !chat.stale && (chat.live.map { !$0.done || $0.ok || !$0.workParts.isEmpty } ?? chat.isWorking) {
            LeadLiveReply(snapshot: chat.live, since: chat.askedSince, leadName: name).id("live")
        }
    }
}

/// Leading + trailing throttle for streaming and content-growth auto-scrolls so high-frequency updates never stack
/// overlapping animations and no trailing update is dropped.
@MainActor
final class ChatScrollThrottler {
    private let interval: Duration
    private var lastScrollAt: ContinuousClock.Instant?
    private var trailingTask: Task<Void, Never>?

    init(interval: Duration = .milliseconds(80)) {
        self.interval = interval
    }

    func cancel() {
        trailingTask?.cancel()
        trailingTask = nil
    }

    func reset() {
        cancel()
        lastScrollAt = nil
    }

    func request(throttled: Bool, perform: @escaping @MainActor () -> Void) {
        if !throttled {
            reset()
            perform()
            return
        }
        let now = ContinuousClock.now
        if let last = lastScrollAt {
            let elapsed = now - last
            if elapsed < interval {
                guard trailingTask == nil else { return }
                let remaining = interval - elapsed
                trailingTask = Task { @MainActor [weak self] in
                    do { try await Task.sleep(for: remaining) } catch { return }
                    guard let self, !Task.isCancelled else { return }
                    self.trailingTask = nil
                    self.lastScrollAt = ContinuousClock.now
                    perform()
                }
                return
            }
        }
        cancel()
        lastScrollAt = now
        perform()
    }
}

/// Isolated task-steps live observer so `LeadChatView.body` does not subscribe to `appState.liveWorkTick`.
private struct CrewBar: View {
    let crew: CrewChatModel
    let status: String?
    @Environment(\.toolrollThemeColors) private var colors
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let status {
                Text(verbatim: status).font(DesignTokens.typeFootnote)
                    .foregroundStyle(DesignTokens.textSecondaryOpaque)
                    .fixedSize(horizontal: false, vertical: true)
            }
            CrewHeader(crew)
        }
        .pageGutter().background(colors.surfaceWindow)
    }
}

/// The app's own provider logos, for the crew's shared views.
struct CrewMarks: ViewModifier {
    func body(content: Content) -> some View {
        content.environment(\.providerMark) { id, size in
            id == "lead" ? nil : AnyView(AgentMark(id: id, size: size))
        }
    }
}

// The toolbar sizes a SwiftUI Menu to 36 points even when its label is taller.
private struct LeadMoreMenu: UIViewRepresentable {
    let workflows: Binding<Bool>?
    let pages: Binding<Bool>?

    @MainActor final class Coordinator {
        var workflows: Binding<Bool>?
        var pages: Binding<Bool>?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .system)
        button.setImage(UIImage(systemName: "ellipsis", withConfiguration: UIImage.SymbolConfiguration(textStyle: .body)), for: .normal)
        button.imageView?.adjustsImageSizeForAccessibilityContentSizeCategory = true
        button.imageView?.contentMode = .scaleAspectFit
        button.accessibilityLabel = "More"
        button.accessibilityIdentifier = "crew.moreMenu"
        button.showsMenuAsPrimaryAction = true
        return button
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIButton, context: Context) -> CGSize? {
        CGSize(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
    }

    func updateUIView(_ button: UIButton, context: Context) {
        let target = context.coordinator
        let changed = (workflows != nil) != (target.workflows != nil) || (pages != nil) != (target.pages != nil)
        target.workflows = workflows
        target.pages = pages
        guard changed || button.menu == nil else { return }
        var items: [UIMenuElement] = []
        if workflows != nil {
            let action = UIAction(title: "Workflows", image: UIImage(systemName: "arrow.triangle.branch")) { _ in
                dismissKeyboard()
                target.workflows?.wrappedValue = true
            }
            action.accessibilityIdentifier = "workflow.open"
            items.append(action)
        }
        if pages != nil {
            items.append(UIAction(title: "Pages", image: UIImage(systemName: "doc.on.doc")) { _ in
                dismissKeyboard()
                target.pages?.wrappedValue = true
            })
        }
        button.menu = UIMenu(children: items)
    }
}

private struct LeadTaskStepsObserver: View {
    let appState: CompanionAppState
    let chat: LeadChatModel

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .task(id: "\(chat.thread.key)-\(chat.tab.rawValue)-\(appState.liveWorkTick)-\(appState.refreshTick)") {
                guard chat.tab == .lead else { return }
                if let task = chat.thread.taskId { await appState.loadSteps(task, quiet: true) }
            }
    }
}

/// A named Lead has a Crew feed on the phone. Its full conversations belong to the workspace chat.
private struct LeadActivityView: View {
    let app: CompanionAppState
    let pin: LeadPin
    let projects: [String]
    let openWorkspace: OpenURLAction
    @State private var crew = CrewChatModel()

    var body: some View {
        let link = CompanionHandoff.leadURL(consoleUrl: app.consoleUrl, leadId: pin.id)
        ScrollView {
            VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                HStack {
                    AgentFace(identity: .init(pin: pin), status: pin.status == "paused" ? .waiting : .unknown, badge: false)
                    VStack(alignment: .leading) {
                        Text(verbatim: pin.name).font(.title2.weight(.semibold))
                        if pin.status == "paused" { Text("Paused") }
                    }
                }
                if let domain = pin.domain, !domain.isEmpty { Text(verbatim: domain) }
                if !projects.isEmpty {
                    Label(projects.joined(separator: ", "), systemImage: "folder").foregroundStyle(DesignTokens.textSecondaryOpaque)
                }
                if app.usesDemoData {
                    Text("Activity is unavailable in the demo.").foregroundStyle(DesignTokens.textSecondaryOpaque)
                } else if let chats = app.phoneURL("/chat") {
                    Button {
                        guard chats == app.phoneURL("/chat"),
                              link == CompanionHandoff.leadURL(consoleUrl: app.consoleUrl, leadId: pin.id) else { return }
                        openWorkspace(link ?? chats)
                    } label: {
                        Label(link == nil ? "Open chat list" : "Open chat in browser", systemImage: "arrow.up.right")
                    }
                    .buttonStyle(ThemeButtonStyle(.primary, floating: true))
                } else {
                    Text("Browser chat needs an HTTPS connection to Toolroll.")
                        .foregroundStyle(DesignTokens.textSecondaryOpaque)
                }
                if !app.usesDemoData {
                    if crew.offline {
                        Button("Retry loading activity") { Task { await crew.reload() } }
                            .buttonStyle(ThemeButtonStyle(.secondary, floating: true))
                    } else if crew.active {
                        CrewHeader(crew)
                        CrewPageStart(crew)
                        CrewRows(crew)
                        CrewPageEnd(crew)
                    } else if crew.loading {
                        ProgressView("Loading activity")
                    } else {
                        Text("No Crew activity yet.").foregroundStyle(DesignTokens.textSecondaryOpaque)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
        }
        .navigationTitle("Lead activity")
        .navigationBarTitleDisplayMode(.inline)
        .userActivity(LeadChatView.handoffActivity, isActive: link != nil) { activity in
            activity.title = pin.name
            activity.webpageURL = link
        }
        .task(id: app.chatScope) {
            guard !app.usesDemoData, let scope = app.chatScope else { return }
            await crew.open(leadId: pin.id, seed: nil, allowed: false, stale: app.isOffline,
                            feedOnly: true, messages: [], scope: scope) { [weak app] request in
                guard let app, app.chatScope == scope else { throw CompanionMacRoutingError.notActive }
                return try await app.chatFetch(scope: scope) { try await $0.crewChat(request) }
            }
        }
    }
}

/// Isolated Jump-to-latest overlay so toggling the button does not redraw the conversation stack.
struct LeadJumpButtonOverlay: View {
    let scrollFollow: ChatScrollFollowModel
    let hasItems: Bool
    let scrolling: () -> Bool
    var crew = false
    let action: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let visible = scrollFollow.showsJumpButton && hasItems
        Group {
            if visible {
                JumpToLatestButton(newReply: scrollFollow.newReply, crew: crew, action: action)
                    .padding(.bottom, 8)
                    .transition(.opacity)
            }
        }
        .animation(ToolrollMotion.fast(reduceMotion: reduceMotion || scrolling()), value: visible)
    }
}

// Observe phase changes in the anchor, keeping the conversation rows independent.
@MainActor
@Observable
final class ScrollActivityFlag {
    var isScrolling = false
}

/// Isolated scroll observer so `chat.replyTick` token updates keep the viewport anchored smoothly without invalidating rows
/// or dropping throttled updates.
private struct LeadScrollObserver: View {
    let chat: LeadChatModel
    let lastItemID: String?
    @Binding var follow: ChatScrollFollowState
    let throttler: ChatScrollThrottler
    let dragging: Bool
    let userScrolling: () -> Bool
    let reduceMotion: Bool
    let proxy: ScrollViewProxy

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .onChange(of: dragging) { _, scrolling in
                if scrolling { throttler.cancel() }
            }
            .onChange(of: chat.replyTick) { _, _ in
                guard follow.noteReplyUpdate(userScrolling: userScrolling()) else {
                    throttler.cancel()
                    return
                }
                throttler.request(throttled: chat.isStreaming) {
                    guard follow.followingBottom, !userScrolling() else { return }
                    proxy.scrollTo(LeadChatView.bottomID, anchor: .bottom)
                }
            }
            .onChange(of: lastItemID) { _, newID in
                guard newID != nil, follow.followingBottom, !userScrolling() else { return }
                throttler.request(throttled: chat.isStreaming) {
                    guard follow.followingBottom, !userScrolling() else { return }
                    proxy.scrollTo(LeadChatView.bottomID, anchor: .bottom)
                }
            }
            // Only scroll on send when the person was already at the end; never pull them away from earlier messages.
            .onChange(of: chat.messageTick) { _, _ in
                guard !userScrolling(), follow.noteUserSend() else { return }
                throttler.reset()
                if !reduceMotion && !chat.isStreaming {
                    withAnimation(ToolrollMotion.page(reduceMotion: reduceMotion)) { proxy.scrollTo(LeadChatView.bottomID, anchor: .bottom) }
                } else {
                    proxy.scrollTo(LeadChatView.bottomID, anchor: .bottom)
                }
            }
            .onChange(of: chat.thread) { _, _ in
                follow.reset()
                throttler.reset()
                proxy.scrollTo(LeadChatView.bottomID, anchor: .bottom)
            }
    }
}

struct UserScrollTracker: ViewModifier {
    let scrollActivity: ScrollActivityFlag
    let dragging: GestureState<Bool>
    var onStartScrolling: (() -> Void)? = nil

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
                .onScrollPhaseChange { _, phase in
                    let active = phase == .tracking || phase == .interacting || phase == .decelerating
                    let wasActive = scrollActivity.isScrolling
                    scrollActivity.isScrolling = active
                    if active && !wasActive { onStartScrolling?() }
                }
                .onDisappear {
                    scrollActivity.isScrolling = false
                }
        } else {
            // The system can cancel an interactive drag without delivering onEnded.
            content.simultaneousGesture(DragGesture(minimumDistance: 2)
                .updating(dragging) { _, active, _ in active = true })
        }
    }
}

/// An empty or blocked conversation: one symbol, a short title, one sentence, and at most one action.
private struct EmptyChatState<Action: View>: View {
    let symbol: String
    let title: String
    let message: String
    let action: Action

    init(symbol: String, title: String, message: String, @ViewBuilder action: () -> Action = { EmptyView() }) {
        self.symbol = symbol
        self.title = title
        self.message = message
        self.action = action()
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.system(size: 34, weight: .regular))
                    .foregroundStyle(ToolrollTheme.muted)
                    .accessibilityHidden(true)
                Text(title)
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)
                    .multilineTextAlignment(.center)
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                action
            }
            .padding(.horizontal, 32)
            .padding(.top, 80)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
    }
}

/// A task's toolbar button: opens that task's own conversation in the Lead tab.
struct AskLeadButton: View {
    let appState: CompanionAppState
    let taskId: String
    let title: String

    var body: some View {
        Button {
            appState.leadChat.open(.task(taskId), title: title)
        } label: {
            Image(systemName: "bubble.left")
        }
        .accessibilityLabel("Ask Lead")
        .accessibilityHint("Opens this task's conversation with the lead")
    }
}

/// The round arrow that brings a scrolled-up conversation back to the newest message. It says "New reply" when one
/// arrived while you were reading back.
struct JumpToLatestButton: View {
    let newReply: Bool
    var crew = false
    let action: () -> Void
    @State private var taps = 0

    var body: some View {
        Button {
            taps += 1
            action()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "arrow.down")
                    .font(.system(size: 15, weight: .semibold))
                if newReply {
                    Text(crew ? "New messages" : "New reply").font(.subheadline.weight(.semibold))
                }
            }
            .foregroundStyle(ToolrollTheme.ink)
            .padding(.horizontal, newReply ? 16 : 0)
            .frame(minWidth: 44, minHeight: 44)
            .modifier(FloatingGlass())
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.impact(weight: .light), trigger: taps)
        .accessibilityLabel(newReply ? (crew ? "New messages" : "New reply") : "Jump to latest")
        .accessibilityHint("Scrolls to the newest message")
        .accessibilityIdentifier("chat.jumpToLatest")
        #if DEBUG
        .onAppear { ChatKeyboardProbe.arrowAppeared() }
        #endif
    }
}

private struct FloatingGlass: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
        } else {
            content
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
                .shadow(color: DesignTokens.separator.opacity(0.25), radius: 8, y: 2)
        }
    }
}

private struct ChatScrollContentFrameKey: PreferenceKey {
    static let defaultValue: CGRect = .zero
    static func reduce(value: inout CGRect, nextValue: () -> CGRect) {
        let next = nextValue()
        if next != .zero { value = next }
    }
}

/// Reports the scrollable stack's frame in the scroll view's coordinate space on iOS 17 so `BottomTracker` preserves
/// bottom-following intent across content growth and upward scrolling. No-op on iOS 18+.
struct ChatScrollContentProbe: ViewModifier {
    let coordinateSpaceName: String

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
        } else {
            content.background(
                GeometryReader { proxy in
                    Color.clear.preference(
                        key: ChatScrollContentFrameKey.self,
                        value: proxy.frame(in: .named(coordinateSpaceName))
                    )
                }
            )
        }
    }
}

/// Tracks bottom-following intent on both iOS 18+ (via `onScrollGeometryChange`) and iOS 17 (via coordinate-space
/// geometry fallback), preserving intent across large streaming updates and asynchronous Markdown layout expansions.
struct BottomTracker: ViewModifier {
    @Binding var follow: ChatScrollFollowState
    let userScrolling: () -> Bool
    /// Asked when the size changes: that comes before this view is updated for the row that caused it.
    var rowOpened: () -> Bool = { false }
    let shelfResizing: () -> Bool
    let coordinateSpaceName: String
    let onResize: () -> Void
    let onCatchUp: () -> Void
    @State private var viewport17 = Viewport17()

    private struct Viewport17: Equatable {
        var height: CGFloat = 0
        var topInset: CGFloat = 0
        var bottomInset: CGFloat = 0
        var visibleHeight: CGFloat { max(0, height - topInset - bottomInset) }
    }

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: ChatScrollMetrics.self) { geometry in
                // The container excludes the insets (title bar above, composer and tab bar below), so the top inset
                // is added back to produce a 0-based scroll offset matching the iOS 17 coordinate-space fallback.
                ChatScrollMetrics(
                    contentOffsetY: Double(geometry.contentOffset.y + geometry.contentInsets.top),
                    contentHeight: Double(geometry.contentSize.height),
                    viewportHeight: Double(geometry.containerSize.height)
                ).quantized
            } action: { _, metrics in
                apply(metrics, anchoringShelf: shelfResizing())
            }
        } else {
            content
                .coordinateSpace(name: coordinateSpaceName)
                .background(
                    GeometryReader { proxy in
                        let next = Viewport17(
                            height: proxy.size.height,
                            topInset: proxy.safeAreaInsets.top,
                            bottomInset: proxy.safeAreaInsets.bottom
                        )
                        Color.clear
                            .onAppear { viewport17 = next }
                            .onChange(of: next) { old, updated in
                                viewport17 = updated
                                // Use the keyboard's layout transaction, with no spring or did-show scroll.
                                if !userScrolling(), !rowOpened(), follow.needsEndAnchor(from: old.visibleHeight, to: updated.visibleHeight) {
                                    onResize()
                                }
                            }
                    }
                )
                .onPreferenceChange(ChatScrollContentFrameKey.self) { frame in
                    guard frame != .zero, viewport17.height > 0 else { return }
                    let metrics = ChatScrollMetrics(
                        contentOffsetY: Double(viewport17.topInset - frame.minY),
                        contentHeight: Double(frame.height),
                        viewportHeight: Double(viewport17.visibleHeight)
                    ).quantized
                    apply(metrics)
                }
        }
    }

    private func apply(_ metrics: ChatScrollMetrics, anchoringShelf: Bool = false) {
        let opened = rowOpened()
        switch follow.observe(metrics, userScrolling: userScrolling(), rowOpened: opened, anchoringShelf: anchoringShelf && !opened) {
        case .none: break
        case .catchUp: onCatchUp()
        case .resize: withTransaction(Transaction(animation: nil)) { onResize() }
        }
    }
}

/// The native iOS 26 navigation subtitle, left out when there is nothing to add.
private struct LeadNavigationSubtitle: ViewModifier {
    let text: String?

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.navigationSubtitle(Text(verbatim: text ?? ""))
        } else {
            content
        }
    }
}

/// When the conversation gets shorter under a scroll view at its end (a row collapses, the keyboard resizes it), the scroll
/// view can be left past the end of its content, showing nothing but background. Once it is at rest past its end, this
/// brings it back to the newest message.
struct EndOvershootFix: ViewModifier {
    let fix: () -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.modifier(EndOvershootFix18(fix: fix))
        } else {
            content
        }
    }
}

@available(iOS 18.0, *)
private struct EndOvershootFix18: ViewModifier {
    @MainActor
    private final class StateBox {
        var idle = true
        var past = false
    }

    let fix: () -> Void
    @State private var box = StateBox()

    func body(content: Content) -> some View {
        content
            .onScrollPhaseChange { _, phase in
                box.idle = phase == .idle
                if box.idle && box.past { fix() }
            }
            .onScrollGeometryChange(for: Bool.self) { geometry in
                // The furthest the content can rest (the container excludes the insets).
                let end = max(-geometry.contentInsets.top,
                              geometry.contentSize.height - geometry.containerSize.height - geometry.contentInsets.top)
                return geometry.contentOffset.y > end + 8
            } action: { _, now in
                box.past = now
                if now && box.idle { fix() }
            }
    }
}

/// New Lead…: a lead on this server with a name and its projects (the browser's Add a lead). A lead answers with each
/// project's own lead model, so there is no model to pick here.
struct NewLeadSheet: View {
    let projects: [TeamLeadsRead.Project]
    let starters: [TeamLeadsRead.Starter]
    let create: (NewDomainLead) async throws -> Void
    @State private var starter: TeamLeadsRead.Starter?
    @State private var focus = ""
    @State private var instructions = ""
    @State private var request = UUID()
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var chosen: Set<String> = []
    @State private var working = false
    @State private var problem: String?
    @FocusState private var nameFocused: Bool

    private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if !starters.isEmpty {
                        Picker("Starter", selection: Binding(get: { starter?.name ?? "" }, set: { value in
                            starter = starters.first { $0.name == value }
                            name = starter?.name ?? ""
                            focus = starter?.domainSummary ?? ""
                            instructions = starter?.instructions ?? ""
                        })) {
                            Text("Custom").tag("")
                            ForEach(starters) { Text($0.name).tag($0.name) }
                        }
                    }
                    TextField("Name", text: $name)
                        .focused($nameFocused)
                        .textInputAutocapitalization(.words)
                        .submitLabel(.done)
                        .accessibilityIdentifier("newLead.name")
                    if !starters.isEmpty {
                        TextField("Focus", text: $focus)
                        TextField("Instructions", text: $instructions, axis: .vertical).lineLimit(2...6)
                    }
                }
                .themedRowSurface()
                Section {
                    ForEach(projects) { project in
                        Toggle(project.name, isOn: Binding(get: { chosen.contains(project.id) },
                                                           set: { if $0 { chosen.insert(project.id) } else { chosen.remove(project.id) } }))
                    }
                } header: {
                    Text("Project access")
                }
                .themedRowSurface()
                if let problem {
                    Section { Text(problem).foregroundStyle(DesignTokens.textFailed) }
                        .themedRowSurface()
                }
            }
            .themedGroupedSurface()
            .disabled(working)
            .interactiveDismissDisabled(working)
            .phoneTitle("New Lead")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if working {
                        ProgressView()
                    } else {
                        Button("Create") { submit() }
                            .disabled(trimmed.isEmpty || trimmed.count > 100 || chosen.isEmpty)
                    }
                }
            }
            .onAppear { nameFocused = true }
        }
        .themedSheetBackground()
        .presentationDetents([.large])
    }

    private func submit() {
        working = true
        problem = nil
        let picked = projects.map(\.id).filter { chosen.contains($0) }
        Task {
            do {
                try await create(NewDomainLead(name: trimmed, projects: picked, idempotencyKey: request.uuidString.lowercased(),
                    preset: starter?.name, focus: starters.isEmpty ? nil : focus, instructions: starters.isEmpty ? nil : instructions))
                dismiss()
            } catch {
                problem = (error as? CompanionRPCError)?.message ?? "Couldn’t create the Lead. Check your connection and try again."
            }
            working = false
        }
    }
}

private struct EarlierLeadMessages: View {
    let app: CompanionAppState
    let thread: ChatThread
    let scope: String?
    let before: Int
    @State private var page: PhoneChat?
    @State private var busy = false
    @State private var failed = false

    var body: some View {
        if let page {
            if page.earlier, let cursor = page.messages.first?.id {
                AnyView(EarlierLeadMessages(app: app, thread: thread, scope: scope, before: cursor))
            }
            ForEach(page.messages) { message in
                VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                    Text(message.role == .assistant ? page.leadName : "You").font(DesignTokens.typeFootnote.weight(.medium))
                    Text(verbatim: message.text).textSelection(.enabled)
                    if message.truncated { Text("Message shortened").font(DesignTokens.typeCaption) }
                }
            }
        } else {
            Button(failed ? "Couldn’t load messages. Try again" : "Earlier messages") {
                busy = true
                Task {
                    defer { busy = false }
                    do {
                        let value = try await app.chatFetch(scope: scope) { [thread, before] in try await $0.earlierChat(thread: thread, before: before) }
                        if scope == app.chatScope { page = value }
                    } catch { failed = true }
                }
            }
            .disabled(busy).frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch)
        }
    }
}

struct PhoneWorkflowProposal: View {
    let app: CompanionAppState
    let card: PhoneChatCard
    let openWorkflowSteps: (String) -> Void
    let refresh: () -> Void

    var body: some View {
        if let draft = card.workflowDraft, card.workflow {
            let scope = app.chatScope
            WorkflowProposalCard(proposal: card.id, title: card.label, draft: draft, offline: app.isOffline,
                preview: { input in
                    guard app.chatScope == scope else { throw CancellationError() }
                    do { return try await app.workflowPreview(input) }
                    catch let error as CompanionRPCError { throw WorkflowEditError(said: error.message) }
                },
                confirm: { input, review in
                    guard app.chatScope == scope else { throw CancellationError() }
                    do { return try await app.workflowConfirm(input, review) }
                    catch let error as CompanionRPCError { throw WorkflowEditError(said: error.message) }
                },
                openWorkflowSteps: openWorkflowSteps, refresh: refresh)
                .id(card.id).id(app.chatScope)
        }
    }
}

struct MacContinuationMenu: View {
    let app: CompanionAppState
    let choose: (PairedMac) -> Void

    var body: some View {
        Menu("Continue on another Mac", systemImage: "arrow.right.square") {
            ForEach(app.macs.filter { $0.scope != app.chatScope }) { mac in
                let summary = app.macSummaries.first { $0.id == mac.id }
                Button { choose(mac) } label: {
                    Text(verbatim: mac.displayLabel)
                    if let summary { Text(MacWords.line(summary)) }
                }
                .disabled(summary?.reach == .refused)
            }
        }
    }
}

struct MacContinuation: Identifiable {
    let id = UUID()
    let mac: PairedMac
    let scope: String
    let messages: [PhoneChatMessage]
    let source: String
    let current: @MainActor () -> Bool
}

struct MacContinuationSheet: View {
    let review: MacContinuation
    let app: CompanionAppState
    let chat: LeadChatModel
    @Environment(\.dismiss) private var dismiss
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            Form {
                let excerpt = ChatContinuation.excerpt(review.messages, source: review.source)
                Section("Destination") {
                    Label(review.mac.displayLabel, systemImage: "desktopcomputer")
                    if excerpt != nil {
                        Text("Only this text opens in a Lead draft. Files, approvals and work stay on the original Mac.")
                            .font(.subheadline)
                    }
                }
                if let excerpt {
                    Section("Recent messages") {
                        Text(verbatim: excerpt).textSelection(.enabled)
                    }
                    if let problem { Text(problem).foregroundStyle(.primary) }
                    Button("Open draft") {
                        guard app.chatScope == review.scope, review.current() else {
                            problem = "The conversation changed or is still running. Reopen it when the Lead is done."
                            return
                        }
                        problem = chat.openContinuation(excerpt, on: review.mac, from: review.scope)
                        if problem == nil { dismiss() }
                    }
                } else {
                    Text("No recent messages to share. Messages that may contain keys are excluded.")
                }
            }
            .navigationTitle("Continue elsewhere")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .onChange(of: app.chatScope) { _, current in if current != review.scope { dismiss() } }
        }
    }
}
