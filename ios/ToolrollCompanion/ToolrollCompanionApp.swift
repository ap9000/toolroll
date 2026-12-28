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
                .environment(\.toolrollAppearance, appearance)
                .environment(\.toolrollInterface, appearance.model.value.style(reduced: reduced))
                .environment(\.toolrollButtonAccent, appearance.tint)
                .environment(\.toolrollThemeColors, appearance.model.value.palette.colors)
                .preferredColorScheme(appearance.model.value.colorScheme)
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
                // DEBUG only: `--siri-draft <words>` routes an "Ask the lead" draft; `--roadmap-draft <title>` routes
                // an AddToRoadmapIntent / Share extension draft (opens pre-filled sheet; never silent-submits).
                .task {
                    let args = ProcessInfo.processInfo.arguments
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
                .onChange(of: scenePhase) { _, phase in
                    appState.sceneChanged(inactive: phase == .inactive)
                    switch phase {
                    case .active:
                        Task { await appState.handleForeground() }
                    case .background:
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
    @Bindable var appState: CompanionAppState
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        Group {
            if appState.pairing != .idle {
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
                #if DEBUG && targetEnvironment(simulator)
                if let benchTarget = DebugTerminalBench.targetID {
                    DebugTerminalBenchView(appState: appState, terminalID: benchTarget)
                } else if let debugScreen = appState.debugScreen, debugScreen.hasPrefix("workflows:") || debugScreen.hasPrefix("skill:") {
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
                    .sheet(item: $appState.activeSkillRun) { run in
                        SkillThreadWorkspaceView(
                            threadTitle: run.title,
                            workflowSubtitle: run.workflowName,
                            upstreamSummary: nil,
                            session: run.session,
                            onPerformAction: { action in
                                try await appState.workflowSkillAct(flow: run.flowId, card: run.cardId, action: action)
                            },
                            onClose: { appState.activeSkillRun = nil }
                        )
                    }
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
                .sheet(item: $appState.activeSkillRun) { run in
                    SkillThreadWorkspaceView(
                        threadTitle: run.title,
                        workflowSubtitle: run.workflowName,
                        upstreamSummary: nil,
                        session: run.session,
                        onPerformAction: { action in
                            try await appState.workflowSkillAct(flow: run.flowId, card: run.cardId, action: action)
                        },
                        onClose: { appState.activeSkillRun = nil }
                    )
                }
                .task(id: "\(appState.canvasSession)-\(appState.supportsLists)-\(appState.canRunActions)-\(appState.refreshTick)") {
                    await appState.loadLists()
                }
                .modifier(PhoneAppearance(app: appState))
                .systemRoutes(app: appState)
                #endif
            }
        }
        // Widgets, the Live Activity and the control open `toolroll://` links; they only navigate (SystemRoutes.swift).
        .onOpenURL { SystemRouter.shared.open($0) }
        .animation(interactionSpring, value: appState.pairing)
        .animation(interactionSpring, value: appState.approvalsSetup == nil)
        .sensoryFeedback(.success, trigger: appState.pairedCount)
        .sensoryFeedback(.success, trigger: appState.approvalsReadyCount)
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
    @State private var presetId: String? = "new-feature"
    @State private var demoSay: WorkflowSay = {
        let say = WorkflowSay(
            ask: { _ in .demoUnavailable },
            read: { _ in .demoUnavailable }
        )
        say.available = true
        return say
    }()

    var body: some View {
        switch screen {
        case "workflows:list":
            WorkflowSheet(
                load: { _, _ in .skillWorkflowsExample },
                preview: { .example($0) },
                confirm: { input, _ in .example(input) },
                openEdit: { _, id in WorkflowEdit.presetExample(for: id) },
                say: demoSay,
                onOpenRun: { href in Task { _ = await appState.openFlowDecision(href: href) } }
            )
        case "workflows:choice":
            WorkflowSheet(
                load: { _, _ in .skillWorkflowsExample },
                preview: { .example($0) },
                confirm: { input, _ in .example(input) },
                openEdit: { _, id in WorkflowEdit.presetExample(for: id) },
                say: demoSay,
                onOpenRun: { href in Task { _ = await appState.openFlowDecision(href: href) } },
                initialChoiceRow: WorkflowList.skillWorkflowsExample.rows[0]
            )
        case "workflows:editor":
            WorkflowSheet(
                load: { _, _ in .skillWorkflowsExample },
                preview: { .example($0) },
                confirm: { input, _ in .example(input) },
                openEdit: { _, _ in WorkflowEdit.savedNewFeatureExample() },
                save: { .example($0) },
                say: demoSay,
                workflowID: "12",
                onOpenRun: { href in Task { _ = await appState.openFlowDecision(href: href) } }
            )
        case "workflows:started":
            WorkflowSheet(
                load: { _, _ in .skillWorkflowsExample },
                preview: { .example($0) },
                confirm: { input, _ in .example(input) },
                openEdit: { _, id in WorkflowEdit.presetExample(for: id) },
                onOpenRun: { href in Task { _ = await appState.openFlowDecision(href: href) } },
                initialResult: WorkflowResult(said: "Started “New Feature” for Offline Thread Sync.", href: "/flows/12?card=48")
            )
        case "skill:grill-me":
            SkillThreadWorkspaceView(
                threadTitle: "Offline Thread Sync",
                workflowSubtitle: "New Feature · Live skill step",
                session: .grillMeExample(),
                onClose: {}
            )
        case "skill:new-task":
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        WorkflowPresetPicker(selectedPresetId: $presetId, onCustomize: { _ in })
                    }
                    .padding(20)
                }
                .background(ToolrollTheme.paper.ignoresSafeArea())
                .navigationTitle("New task")
                .navigationBarTitleDisplayMode(.inline)
            }
        default:
            SkillThreadWorkspaceView(session: .grillMeExample(), onClose: {})
        }
    }
}
#endif
