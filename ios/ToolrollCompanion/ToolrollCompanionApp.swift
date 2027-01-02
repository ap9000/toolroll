import SwiftUI
import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI

@main
struct ToolrollCompanionApp: App {
    @UIApplicationDelegateAdaptor(ToolrollAppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var appState = CompanionAppState()
    @Environment(\.accessibilityReduceTransparency) private var reduced
    @State private var appearance = ToolrollAppearance.shared

    var body: some Scene {
        WindowGroup {
            RootView(appState: appState)
                .background(appearance.model.value.palette.colors.surfaceWindow.ignoresSafeArea())
                .liveShelfBounds()
                .environment(appState)
                .sheet(item: $appState.directMove) { move in
                    DirectMoveSheet(app: appState, move: move)
                }
                .background { TouchWatcher(ended: { appState.touched() }).accessibilityHidden(true) }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
                    appState.phoneLocked()
                }
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
                    guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
                          let screen = (note.object as? UIScreen) ?? UIApplication.shared.connectedScenes
                            .compactMap({ ($0 as? UIWindowScene)?.keyWindow?.screen }).first else { return }
                    // The hardware shortcut strip leaves room for the drawer.
                    appState.shelfKeyboardUp = frame.intersection(screen.bounds).height > DesignTokens.targetTouch * 2
                }
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { _ in
                    appState.shelfKeyboardUp = false
                }
                .onChange(of: appState.chatScope) { appState.shelfSelection = .init(expanded: appState.shelfSelection.expanded) }
                .environment(\.toolrollAppearance, appearance)
                .environment(\.toolrollInterface, appearance.model.value.style(reduced: reduced))
                .environment(\.toolrollButtonAccent, appearance.tint)
                .environment(\.toolrollThemeColors, appearance.model.value.palette.colors)
                .preferredColorScheme(appearance.preferredScheme)
                .tint(appearance.tintText)
                .background {
                    // Cover the app as soon as it stops being active (C7), so the app switcher never keeps a snapshot
                    // of a diff, a pairing code or a pasted payload: SwiftUI may not draw the cover in time if it waits
                    // for .background. Not while a pairing, the scanner or a system prompt (camera, Local Network) is
                    // up: those make the app inactive too, and the cover would hide what they're about.
                    PrivacyCurtain(drawn: scenePhase == .background || (scenePhase == .inactive && !appState.suppressesPrivacyCover))
                        .accessibilityHidden(true)
                }
                #if DEBUG
                .task { SystemSurfaces.shared.publishDemoIfAsked() }
                .task { await SystemSurfaces.shared.endActivitiesIfAsked() }
                // DEBUG only: `--siri-draft <words>` routes an "Ask the lead" draft; `--roadmap-draft <title>` routes
                // an AddToRoadmapIntent / Share extension draft (opens pre-filled sheet; never silent-submits).
                .task {
                    let args = ProcessInfo.processInfo.arguments
                    #if DEBUG && targetEnvironment(simulator)
                    if args.contains("--soft-passkey"), let i = args.firstIndex(of: "--task-alert"), i + 1 < args.count {
                        SystemRouter.shared.route(CompanionPushWithdrawal.route(from: [
                            "notificationId": args[i + 1], "taskId": "chat-question"
                        ]))
                    }
                    #endif
                    if appState.isDemoMode && args.contains("--demo-alert") {
                        SystemRouter.shared.route(CompanionPushWithdrawal.route(from: [
                            "notificationId": "7", "url": "/?alert=7", "alertScope": CompanionPushWithdrawal.scope(device: "demo", id: 7)
                        ]))
                    }
                    if let i = args.firstIndex(of: "--siri-draft"), i + 1 < args.count,
                       case .success(let text) = CompanionLeadDraft.validate(args[i + 1]) {
                        SystemRouter.shared.route(.lead(draft: text))
                    }
                    if let i = args.firstIndex(of: "--roadmap-draft"), i + 1 < args.count,
                       case .success(let draft) = CompanionRoadmapDraft.validate(title: args[i + 1]) {
                        SystemRouter.shared.route(.roadmap(draft: draft))
                    }
                }
                #endif
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                    appState.protectedDataChanged(true)
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
                    appState.protectedDataChanged(false)
                }
                // The app can initialize before protected data is available and first appear
                // in an already active scene. The state transition is idempotent.
                .onAppear { appState.protectedDataChanged(UIApplication.shared.isProtectedDataAvailable) }
                .onChange(of: scenePhase) { _, phase in
                    appState.sceneChanged(inactive: phase == .inactive)
                    switch phase {
                    case .active:
                        appState.protectedDataChanged(UIApplication.shared.isProtectedDataAvailable)
                        Task { await appState.handleForeground() }
                    case .background:
                        SystemRouter.shared.cancelAlert()
                        Task { await appState.handleBackground() }
                    default:
                        break
                    }
                }
        }
        .commands { ToolrollCommands() }
    }
}

private struct RootView: View {
    #if DEBUG
    /// `--page-width 320` draws the whole demo app that wide, for screens narrower than the Simulator's own.
    private static let pageWidth: CGFloat? = {
        let args = ProcessInfo.processInfo.arguments
        guard args.contains("--demo"), let i = args.firstIndex(of: "--page-width"), i + 1 < args.count else { return nil }
        return Double(args[i + 1]).map { CGFloat($0) }
    }()
    #endif
    @State private var pairingLink: String?
    @State private var linkError: String?
    @Bindable var appState: CompanionAppState
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        Group {
            if appState.launchRestore == .unreadable {
                ContentUnavailableView {
                    Label("Can’t open saved drafts", systemImage: "doc")
                } actions: {
                    Button("Try again") { appState.restoreLaunchData() }
                }
            } else if appState.launchRestore == .loading {
                PrivacyCover()
            } else if appState.pairing != .idle {
                PairingProgressView(appState: appState).readableColumn()
            } else if appState.connection == .unpaired {
                WelcomePairingView(appState: appState).readableColumn()
            } else if appState.lockState != .open {
                // Nothing of the work is drawn until the unlock finishes.
                UnlockCover(appState: appState).readableColumn()
            } else if appState.approvalsSetup != nil {
                // The pairing flow's last step: turn on approvals with a passkey.
                TurnOnApprovalsView(appState: appState).readableColumn()
            } else {
                #if DEBUG
                if DebugScrollBench.isEnabled {
                    DebugScrollBenchHost(appState: appState)
                        .modifier(PhoneAppearance(app: appState))
                } else {
                    normalRootContent
                }
                #else
                normalRootContent
                #endif
            }
        }
        #if DEBUG
        .frame(width: Self.pageWidth)
        #endif
        // Widgets, the Live Activity and the control open `toolroll://` links; they only navigate (SystemRoutes.swift).
        .onOpenURL { url in
            guard url.scheme == "https" else { SystemRouter.shared.open(url); return }
            guard pairingLink == nil, appState.pairing == .idle, appState.approvalsSetup == nil,
                  appState.connection == .unpaired || appState.lockState == .open else { return }
            do {
                _ = try PairingQRPayload.parseLink(url.absoluteString)
                pairingLink = url.absoluteString
            } catch {
                linkError = (error as? PairingPayloadError ?? .invalid("")).userMessage
            }
        }
        .alert("Pair with this Mac?", isPresented: Binding(get: { pairingLink != nil }, set: { if !$0 { pairingLink = nil } }),
               presenting: pairingLink) { link in
            Button("Continue") {
                guard appState.pairing == .idle, appState.approvalsSetup == nil,
                      appState.connection == .unpaired || appState.lockState == .open else { return }
                appState.startPairing(payload: link)
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Continue only if you opened this code on your Mac. Compare the codes before allowing access.")
        }
        .alert("Can’t pair", isPresented: Binding(get: { linkError != nil }, set: { if !$0 { linkError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(linkError ?? "") }
        .animation(interactionSpring, value: appState.pairing)
        .animation(interactionSpring, value: appState.approvalsSetup == nil)
        .sensoryFeedback(.success, trigger: appState.pairedCount)
        .sensoryFeedback(.success, trigger: appState.approvalsReadyCount)
    }

    @ViewBuilder
    private var normalRootContent: some View {
                #if DEBUG && targetEnvironment(simulator)
                if let benchTarget = DebugTerminalBench.targetID {
                    DebugTerminalBenchView(appState: appState, terminalID: benchTarget)
                } else if let debugScreen = appState.debugScreen, debugScreen.hasPrefix("workflows:") || debugScreen.hasPrefix("skill:") || debugScreen.hasPrefix("agent-signin") {
                    DebugWorkflowPreviewHost(screen: debugScreen, appState: appState)
                } else {
                    Group {
                        if sizeClass == .regular {
                            IPadRootView(appState: appState)
                        } else {
                            RootTabs(appState: appState)
                        }
                    }
                    .id(appState.chatScope)
                    // A workflow decision opened from Needs you or the deck, on iPhone and iPad alike.
                    .sheet(item: $appState.flowDecision) { read in
                        FlowDecisionView(appState: appState, read: read)
                    }
                    .sheet(item: $appState.activeSkillRun) { SkillRunSheet(appState: appState, run: $0) }
                    .task(id: "\(appState.canvasSession)-\(appState.supportsLists)-\(appState.canRunActions)-\(appState.refreshTick)") {
                        await appState.loadLists()
                    }
                    .modifier(PhoneAppearance(app: appState))
                    .systemRoutes(app: appState)
                }
                #else
                // Keyed by the Mac on screen: switching Macs rebuilds the screens, so nothing of the previous Mac (an
                // open task, a sheet, a diff, a half-typed comment) stays up to act on the new one.
                Group {
                    if sizeClass == .regular {
                        IPadRootView(appState: appState)
                    } else {
                        RootTabs(appState: appState)
                    }
                }
                .id(appState.chatScope)
                // A workflow decision opened from Needs you or the deck, on iPhone and iPad alike.
                .sheet(item: $appState.flowDecision) { read in
                    FlowDecisionView(appState: appState, read: read)
                }
                .sheet(item: $appState.activeSkillRun) { SkillRunSheet(appState: appState, run: $0) }
                .task(id: "\(appState.canvasSession)-\(appState.supportsLists)-\(appState.canRunActions)-\(appState.refreshTick)") {
                    await appState.loadLists()
                }
                .modifier(PhoneAppearance(app: appState))
                .systemRoutes(app: appState)
                #endif
    }
}

/// A workflow step's questions or options, on the card they belong to.
private struct SkillRunSheet: View {
    let appState: CompanionAppState
    let run: CompanionAppState.LiveSkillRun

    var body: some View {
        SkillThreadWorkspaceView(
            threadTitle: run.read.card.title,
            workflowSubtitle: run.read.flow.name,
            upstreamLabel: run.read.card.outputs.last?.title,
            upstreamSummary: run.read.card.outputs.last?.text,
            session: run.session,
            onPerformAction: { try await appState.workflowSkillAct(run, action: $0) },
            onRead: { try await appState.workflowSkillRead(run) },
            onClose: { appState.activeSkillRun = nil }
        )
    }
}

/// "Unlock approvals when I open Toolroll": the app stays covered until one passkey (or, for viewing only, Face ID).
private struct UnlockCover: View {
    let appState: CompanionAppState

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            VStack(spacing: 14) {
                BrandMark(size: 56)
                Text("Toolroll")
                    .font(.system(size: 26, weight: .semibold))
                    .tracking(-0.5)
                    .foregroundStyle(ToolrollTheme.ink)
                // Viewing only is a possible outcome (offline, Always ask, the Mac asks every time): promise nothing about
                // approvals here. What approvals do shows after the unlock, where they are.
                Text("Unlock to see your work.")
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                if let problem = appState.unlockProblem {
                    Text(problem)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 32)
            Spacer()
            VStack(spacing: 8) {
                Button {
                    Task { await appState.unlock() }
                } label: {
                    Label("Unlock", systemImage: "faceid")
                }
                .buttonStyle(SignalButtonStyle(busy: appState.lockState == .unlocking))
                .disabled(appState.lockState == .unlocking)
                Text(appState.workspaceLabel)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 12)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .overlay(alignment: .top) { SigningBanner(wording: appState.signingWording) }
        .task(id: appState.lockGeneration) {
            if appState.unlocksAutomatically { await appState.unlock() }
        }
    }
}

private extension View {
    /// The one-column screens (pairing, unlock, turning on approvals) keep a readable width on a wide iPad window
    /// instead of stretching their text and buttons edge to edge; the paper still fills the window.
    func readableColumn() -> some View {
        frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
            .background(ToolrollTheme.paper.ignoresSafeArea())
    }
}

/// Holds the cover in a window of its own, above every sheet, its title and its search field. Drawn over the app's root
/// view, it lies under whatever is presented.
private struct PrivacyCurtain: UIViewRepresentable {
    let drawn: Bool

    final class Anchor: UIView {
        private var curtain: UIWindow?
        var drawn = false { didSet { if drawn != oldValue { draw() } } }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            draw()
        }

        private func draw() {
            guard drawn, let window, let scene = window.windowScene else {
                curtain?.isHidden = true
                curtain = nil
                return
            }
            guard curtain == nil else { return }
            let cover = UIWindow(windowScene: scene)
            cover.windowLevel = .alert + 1
            cover.overrideUserInterfaceStyle = window.traitCollection.userInterfaceStyle
            cover.rootViewController = UIHostingController(rootView: PrivacyCover())
            cover.isHidden = false
            cover.layoutIfNeeded()
            curtain = cover
        }
    }

    func makeUIView(context: Context) -> Anchor {
        let anchor = Anchor()
        anchor.isUserInteractionEnabled = false
        return anchor
    }

    func updateUIView(_ anchor: Anchor, context: Context) { anchor.drawn = drawn }
}

private struct PrivacyCover: View {
    var body: some View {
        ZStack {
            ToolrollTheme.paper.ignoresSafeArea()
            BrandMark(size: 56)
        }
        .accessibilityHidden(true)
    }
}

private struct PhoneAppearance: ViewModifier {
    let app: CompanionAppState
    @Environment(\.scenePhase) private var phase
    @Environment(\.toolrollAppearance) private var appearance

    func body(content: Content) -> some View {
        content
            .task(id: app.canvasSession) { await appearance.synchronize(app) }
            .onChange(of: phase) { _, next in
                if next == .active { Task { await appearance.synchronize(app) } }
            }
            .sheet(isPresented: Binding(get: { appearance.model.customizing }, set: { _ in })) {
                NavigationStack { CustomizeLook(appearance.model) }
                    .themedSheetBackground()
                    .presentationDetents([.large])
            }
    }
}

#if DEBUG && targetEnvironment(simulator)
private struct DebugWorkflowPreviewHost: View {
    let screen: String
    let appState: CompanionAppState
    @State private var legacy = TaskWorkflowSelection("new-feature")
    @State private var openedProjects = false

    private func presets(_ scope: String?) -> TaskWorkflowSource {
        TaskWorkflowSource(projects: [], read: { project, _ in
            try await appState.workflowPresets(project: project, scope: scope)
        }, save: { _, _ in throw CancellationError() })
    }

    var body: some View {
        switch screen {
        case "skill:reload":
            VStack {
                TaskWorkflowField(legacy, project: "shop", source: presets(appState.chatScope), customize: nil)
                    .task { await legacy.load(presets("previous-pairing"), project: "shop") }
                PhoneTaskSettings(app: appState) {
                    if openedProjects { return [] }
                    openedProjects = true
                    return [WorkProject(id: "shop", name: "Shop")]
                }
            }
        case let name where name.hasPrefix("workflows:proposal-"):
            let parts = name.dropFirst("workflows:proposal-".count).split(separator: "@").map(String.init)
            WorkflowProposalSample(state: parts[0])
                .frame(maxWidth: parts.count > 1 ? CGFloat(Int(parts[1]) ?? 390) : .infinity)
        case "workflows:list": workflows()
        case "workflows:choice": workflows(choice: WorkflowList.example.rows[0])
        case "workflows:editor": workflows(id: "returns")
        case "workflows:started": workflows(result: WorkflowResult(said: "Workflow started (demo).", href: "/flows/12?card=48"))
        case "agent-signin": AgentSignInView(appState: appState, provider: "codex", name: "Codex") {}
        case "agent-signin-claude": AgentSignInView(appState: appState, provider: "claude", name: "Claude") {}
        case "skill:new-task", "skill:several", "skill:missing": NewTaskView(appState: appState) { _ in }
        default:
            SkillRunSheet(appState: appState, run: .init(read: CompanionDemoFlow.skill,
                                                         session: screen == "skill:mock-abc" ? .mockABCExample() : .grillMeExample(),
                                                         scope: appState.chatScope))
        }
    }

    private func workflows(id: String? = nil, choice: WorkflowList.Row? = nil, result: WorkflowResult? = nil) -> some View {
        WorkflowSheet(load: { _, _ in .example }, preview: { .example($0) }, confirm: { input, _ in .example(input) },
                      openEdit: { _, id in try WorkflowEdit.example(id) }, workflowID: id,
                      onOpenRun: { href in Task { _ = await appState.openFlowDecision(href: href) } },
                      initialResult: result, initialChoiceRow: choice)
    }
}
#endif

extension View {
    /// `opensMenu`: the screen has a `toolbarTitleMenu`. A title of our own is only text to VoiceOver, so it says it can be pressed.
    /// Not `shown`: the bar draws no title, and VoiceOver still says it.
    func phoneTitle(_ title: String, opensMenu: Bool = false, shown: Bool = true) -> some View {
        phoneTitle(title, opensMenu: opensMenu, shown: shown) { if false { EmptyView() } }
    }

    /// `instead`: what takes the whole title line while it is there.
    func phoneTitle<Instead: View>(_ title: String, opensMenu: Bool = false, shown: Bool = true, @ViewBuilder instead: () -> Instead?) -> some View {
        let instead = instead()
        return navigationTitle(title).toolbar {
            ToolbarItem(placement: .principal) {
                if let instead {
                    instead.frame(maxWidth: .infinity)
                } else if shown {
                    SessionTitle { _ in
                        Text(title).font(.headline).lineLimit(1).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                            .accessibilityAddTraits(opensMenu ? .isButton : [])
                            .accessibilityShowsLargeContentViewer { Text(title) }
                    }
                } else {
                    Color.clear.frame(width: 1, height: 1)
                        .accessibilityElement().accessibilityLabel(title).accessibilityAddTraits(.isHeader)
                }
            }
        }
    }
}

private struct SessionTicks: TimelineSchedule {
    let until: Date

    func entries(from startDate: Date, mode: TimelineScheduleMode) -> some Sequence<Date> {
        sequence(first: startDate) { date in
            guard date < until else { return nil }
            return min(until, date.addingTimeInterval(60))
        }
    }
}

struct SessionTitle<Title: View>: View {
    @Environment(CompanionAppState.self) private var app
    @ViewBuilder let title: (Bool) -> Title
    var body: some View {
        if !app.isLoginOnlyPasskeys, let until = app.approvalsUnlockedUntil(now: .now) {
            TimelineView(SessionTicks(until: until)) { tick in
                if tick.date < until {
                    VStack(spacing: 0) {
                        title(true)
                        SessionMenu(until: until, now: tick.date)
                    }
                    .dynamicTypeSize(...DynamicTypeSize.xLarge)
                } else { title(false) }
            }
        } else { title(false) }
    }
}

struct SessionIndicator: View {
    @Environment(CompanionAppState.self) private var app

    var body: some View {
        if !app.isLoginOnlyPasskeys, let until = app.approvalsUnlockedUntil(now: .now) {
            TimelineView(SessionTicks(until: until)) { tick in
                SessionMenu(until: until, now: tick.date)
            }
        }
    }
}

/// Pinned slim strip for screens using native iOS 26 navigationTitle/navigationSubtitle where the bar
/// has no custom `.principal` slot, disappearing automatically the moment the session locks or expires.
struct SessionIndicatorBar: View {
    @Environment(CompanionAppState.self) private var app

    var body: some View {
        if !app.isLoginOnlyPasskeys, let until = app.approvalsUnlockedUntil(now: .now) {
            TimelineView(SessionTicks(until: until)) { tick in
                if tick.date < until {
                    HStack(spacing: DesignTokens.spaceSm) {
                        SessionMenu(until: until, now: tick.date)
                            .dynamicTypeSize(...DynamicTypeSize.xLarge)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, DesignTokens.phoneGutter)
                    .padding(.vertical, DesignTokens.spaceXs)
                    .background(ToolrollTheme.paper)
                    .overlay(alignment: .bottom) {
                        Rectangle()
                            .fill(ToolrollTheme.border)
                            .frame(height: 0.5)
                    }
                }
            }
        }
    }
}

private struct SessionMenu: View {
    @Environment(CompanionAppState.self) private var app
    let until: Date
    let now: Date

    var body: some View {
        let minutes = Int(ceil(until.timeIntervalSince(now) / 60))
        if minutes > 0 {
            Menu {
                Button("Lock now", systemImage: "lock") {
                    if app.isDemoMode || !app.actionInFlight { Task { await app.lockPasskeyApprovals() } }
                    else { app.phoneLocked() }
                }
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: "lock.open").imageScale(.small)
                    Text("Unlocked · \(minutes) min")
                }
                    .font(.caption)
                    .accessibilityElement(children: .combine)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
            .buttonStyle(.plain)
            .tint(.secondary)
            .accessibilityIdentifier("session.indicator")
        }
    }
}
