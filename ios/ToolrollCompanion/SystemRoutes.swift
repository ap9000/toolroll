import SwiftUI
import UIKit
import struct ToolrollShared.AlertTarget
import ToolrollCompanionCore

// Where a widget, the Live Activity, a control, Siri or a deep link lands. The tabs only exist once the unlock cover is
// gone, so a route waits behind it. Routes navigate; the one that carries words ("Ask the lead") fills the composer,
// and sending still takes a tap.

extension View {
    /// On the root tabs (or the iPad's split view): switches to the Mac a route names, picks the tab and fills the
    /// Lead composer.
    func systemRoutes(app: CompanionAppState) -> some View {
        modifier(RootSystemRoutes(app: app, chat: app.leadChat))
    }

    func cancelAlertOnPresentation(_ showing: Bool) -> some View {
        onChange(of: showing) { _, opened in
            if opened { SystemRouter.shared.cancelAlert() }
        }
    }

    /// Selects the requested filter in For you.
    func systemInboxRoutes(filter: Binding<WorkFilter>, path: Binding<[Route]>) -> some View {
        modifier(InboxSystemRoutes(filter: filter, path: path))
    }
}

private struct RootSystemRoutes: ViewModifier {
    let app: CompanionAppState
    let chat: LeadChatModel
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Bindable private var router = SystemRouter.shared
    @Environment(\.scenePhase) private var scenePhase
    @State private var settings: SettingsLink?
    @State private var workflows = false

    func body(content: Content) -> some View {
        content
            .onAppear(perform: handle)
            .task(id: alertAttempt) { [alertAttempt] in
                if let alertAttempt { await openAlert(alertAttempt) }
            }
            .onChange(of: router.generation) { _, _ in handle() }
            .sheet(item: $settings) { link in
                SettingsView(appState: app, initialLink: link)
            }
            .sheet(isPresented: $workflows) {
                PhoneWorkflowSheet(app: app, onOpenRun: { href in
                    Task { if let error = await app.openFlowDecision(href: href) { app.notice = error } }
                })
            }
            .confirmationDialog("Which Mac is this message for?", isPresented: Binding(
                get: { !router.choosingMac.isEmpty },
                set: { if !$0 { router.choosingMac = [] } }
            ), titleVisibility: .visible) {
                // The Mac on screen first: the usual answer, but never assumed.
                ForEach(macsOnScreenFirst, id: \.id) { mac in
                    Button(mac.id == app.activeMacID ? "\(mac.displayLabel) (on screen)" : mac.displayLabel) { choose(mac.id) }
                }
                Button("Cancel", role: .cancel) { chat.notice = "Your message from Siri or Shortcuts wasn't added." }
            } message: {
                Text("Siri or Shortcuts asked to add “\(router.choosingMac.first ?? "")” to the Lead tab as a draft. Nothing is sent until you tap Send.")
            }
            .confirmationDialog("Which Mac is this roadmap item for?", isPresented: Binding(
                get: { !router.choosingRoadmapMac.isEmpty },
                set: { if !$0 { router.choosingRoadmapMac = [] } }
            ), titleVisibility: .visible) {
                ForEach(macsOnScreenFirst, id: \.id) { mac in
                    Button(mac.id == app.activeMacID ? "\(mac.displayLabel) (on screen)" : mac.displayLabel) { chooseRoadmapMac(mac.id) }
                }
                Button("Cancel", role: .cancel) {
                    app.roadmapNotice = "Your roadmap draft wasn't added."
                }
            } message: {
                Text("Open “\(router.choosingRoadmapMac.first?.title ?? "")” as a pre-filled draft on which Mac? Nothing is saved until you tap Add.")
            }
            .alert("Your draft is too long to add this", isPresented: Binding(
                get: { !router.held.isEmpty },
                set: { if !$0, !router.held.isEmpty { router.held.removeFirst() } }
            ), presenting: router.held.firstEntry) { entry in
                Button("Replace draft") { replace(entry) }
                Button("Copy") { UIPasteboard.general.string = entry.text }
                Button("Discard", role: .destructive) {}
            } message: { entry in
                Text("Siri or Shortcuts asked to add this to the Lead tab\(heldFor(entry)), but with your unsent draft it's over \(CompanionLeadDraft.maxCharacters) characters. Nothing was sent.\n\n\(entry.text)")
            }
            .sheet(isPresented: Binding(
                get: { app.updateSheetMac != nil },
                set: { if !$0 { app.updateSheetMac = nil } }
            )) {
                if let mac = app.updateSheetMac {
                    UpdateSheet(appState: app, targetMacID: mac)
                }
            }
    }

    private struct AlertAttempt: Equatable {
        let action: CompanionRouteQueue.AlertAction
        let generation: Int
        let connection: UInt64
        let refresh: Int
    }

    private var alertAttempt: AlertAttempt? {
        guard let action = router.pending.alertAction(
            active: scenePhase == .active && app.isActive, unlocked: app.lockState == .open,
            protectedData: app.protectedData.available, connected: app.canRunActions || app.isTerminal,
            demo: app.isDemoMode, macs: app.macs, activeMac: app.activeMacID
        ) else { return nil }
        return AlertAttempt(action: action, generation: router.generation, connection: app.connectionGeneration, refresh: app.refreshTick)
    }

    private func openAlert(_ attempt: AlertAttempt) async {
        func current() -> Bool {
            !Task.isCancelled && UIApplication.shared.isProtectedDataAvailable && alertAttempt == attempt
        }
        guard current() else { return }
        let id: Int
        let legacy: String?
        switch attempt.action {
        case .discard: router.cancelAlert(); return
        case .unavailable: router.route(.needsYou); return
        case .switchMac(let mac):
            router.markAlertSwitched()
            app.switchMac(to: mac, forAlert: true)
            return
        case .ambiguous(let task, let number):
            router.route(.needsYou)
            let label = number > 0 ? "Alert #\(number)" : "The alert"
            app.notice = "\(label) for \(task) didn’t name a Mac. Choose the Mac in For you."
            return
        case .task(let task, let notification): (id, legacy) = (notification, task)
        case .open(let alert): (id, legacy) = (alert, nil)
        }
        let scope = app.chatScope
        do {
            let reply = id == 0 ? nil : try await lookUp(id, scope: scope)
            guard current(), app.chatScope == scope else { return }
            if let task = legacy ?? reply?.task {
                let destination = reply?.task == task ? reply?.destination : nil
                if destination != nil, app.steps(task).value != nil {
                    await app.loadSteps(task, quiet: true)
                    guard current(), app.chatScope == scope else { return }
                }
                dismissKeyboard()
                app.taskArrival = destination.map { target in
                    let about: TaskArrival.About = switch target.about {
                    case .question: .question(String(target.target))
                    case .note: .note(String(target.target))
                    case .plan: .plan
                    }
                    return TaskArrival(task: task, about: about, settled: target.settled)
                }
                router.route(.task(task))
                return
            }
            guard let target = reply?.place else {
                router.route(.needsYou)
                return
            }
            dismissKeyboard()
            switch target.place {
            case .workflow:
                if let path = target.cardPath {
                    try await app.presentFlowDecision(href: path, current: current)
                    guard current() else { return }
                } else if app.editsWorkflows || app.macFeatures?.contains("workflows.v1") == true {
                    workflows = true
                } else { router.route(.needsYou) }
            case .lead: router.route(.lead(draft: nil)); return
            case .projects, .project, .sync, .integrations: settings = SettingsLink(.projects)
            case .models:
                settings = target.project.map { SettingsLink(.projects, project: $0) } ?? SettingsLink(.agents)
            case .providers, .checkAgent: settings = SettingsLink(.agents, nil, "check")
            case .spend: settings = SettingsLink(.agents)
            case .sessions, .backups, .storage: settings = SettingsLink(.security)
            case .updates:
                if app.supportsUpdates { app.openUpdateRoute(.updates) }
                else { settings = SettingsLink(.general) }
            case .system, .board: router.route(.needsYou)
            }
            chat.tab = .work
        } catch {
            guard current() else { return }
            switch error {
            case is OfflineError, CompanionConnectionError.closed, CompanionConnectionError.unreachable, is CancellationError:
                if !app.isTerminal { return }
            default: break
            }
            if let legacy, scope == app.chatScope {
                app.taskArrival = nil
                router.route(.task(legacy))
                return
            }
            router.route(.needsYou)
            if let rpc = error as? CompanionRPCError { app.notice = rpc.message }
        }
        router.cancelAlert()
    }

    /// A Mac that is busy as the app wakes can refuse the first question. Without its answer the task opens at no
    /// particular place, and nothing says that it was already settled.
    private func lookUp(_ id: Int, scope: String?) async throws -> CompanionAlert? {
        do {
            return try await app.chatFetch(scope: scope) { try await $0.lookupAlert(id) }
        } catch is CompanionRPCError {
            try await Task.sleep(for: .milliseconds(400))
            return try await app.chatFetch(scope: scope) { try await $0.lookupAlert(id) }
        }
    }

    private func handle() {
        guard !router.pending.isEmpty, let latest = router.latest else { return }
        // A task or roadmap item on a named Mac: switch to that Mac first (unknown Mac ignored).
        let onMac = router.take {
            switch $0 {
            case .macTask, .macRoadmapItem, .macUpdates, .updates: return true
            default: return false
            }
        }
        if let last = onMac.last {
            dismissKeyboard()
            app.open(last)
        }

        // Roadmap routes (including Share Extension handoff & AddToRoadmapIntent pre-filled drafts).
        let roadmapRoutes = router.take {
            switch $0 {
            case .roadmap, .roadmapPendingDraft, .roadmapItem: return true
            default: return false
            }
        }
        if !roadmapRoutes.isEmpty {
            chat.tab = .roadmap
            var incomingDrafts: [CompanionRoadmapDraft] = []
            for route in roadmapRoutes {
                switch route {
                case .roadmap(let draft?):
                    incomingDrafts.append(draft)
                case .roadmapPendingDraft:
                    if let shared = ToolrollAppGroup.shareDraftStore?.consume() {
                        incomingDrafts.append(shared)
                    }
                case .roadmapItem(let id):
                    app.pendingRoadmapItemId = id
                default:
                    break
                }
            }
            if !incomingDrafts.isEmpty {
                if app.macs.count > 1, router.roadmapDraftMac == nil || router.roadmapDraftMac != app.activeMacID {
                    router.roadmapDraftMac = nil
                    router.choosingRoadmapMac += incomingDrafts
                } else {
                    router.roadmapDraftMac = nil
                    app.pendingRoadmapDraft = incomingDrafts.last
                }
            }
        }

        let drafts = router.take { if case .lead = $0 { return true } else { return false } }
        if !drafts.isEmpty {
            chat.open(.lead)
            chat.tab = .lead
            let texts = drafts.compactMap { route -> String? in if case .lead(let draft?) = route { return draft } else { return nil } }
            // With several Macs paired, a draft goes only where the person says: it never lands silently in whichever
            // Mac happens to be on screen. A Mac already picked for these drafts (and now on screen) takes them.
            if app.macs.count > 1, !texts.isEmpty, router.draftMac == nil || router.draftMac != app.activeMacID {
                router.draftMac = nil
                router.choosingMac += texts
            } else {
                router.draftMac = nil
                fill(texts)
            }
        }
        let opened = router.take {
            switch $0 {
            case .direct, .threads: return true
            case .task: return sizeClass != .regular
            default: return false
            }
        }
        switch latest {
        case .alert, .taskAlert: break
        case .lead: chat.tab = .lead
        case .roadmap, .roadmapPendingDraft, .roadmapItem, .macRoadmapItem: chat.tab = .roadmap
        case .updates, .macUpdates: break
        case .needsYou, .running: chat.tab = .work
        case .macTask(_, let id):
            if opened.last == .task(id) { chat.openThread(.route(.task(id)), from: .threads) }
        case .task(let id):
            if sizeClass != .regular { chat.openThread(.route(.task(id)), from: .threads) }
        case .direct(let id):
            if sizeClass == .regular { chat.open(.lead); chat.direct.id = id }
            else { chat.openThread(.direct(id), from: .threads) }
        case .threads: chat.showThreadList()
        }
    }
}

extension RootSystemRoutes {
    private var macsOnScreenFirst: [PairedMac] {
        app.macs.filter { $0.id == app.activeMacID } + app.macs.filter { $0.id != app.activeMacID }
    }

    /// " for Studio B" when several Macs are paired: the held draft keeps the Mac it was chosen for.
    private func heldFor(_ entry: CompanionHeldDrafts.Entry) -> String {
        guard app.macs.count > 1, let paired = app.macs.first(where: { $0.id == entry.mac }) else { return "" }
        return " for \(paired.displayLabel)"
    }

    /// The pairing a draft lands in now: the Mac on screen (the demo's own in the demo).
    private var draftPairing: String? { app.isDemoMode ? "demo" : app.activeMacID }

    /// Replace only ever writes into the composer of the Mac the draft was chosen for: switching to it first, or saying
    /// it couldn't.
    private func replace(_ entry: CompanionHeldDrafts.Entry) {
        let paired = Set(app.macs.map(\.id) + (app.isDemoMode ? ["demo"] : []))
        switch CompanionHeldDrafts.replaceTarget(entry, onScreen: draftPairing, paired: paired) {
        case .gone:
            UIPasteboard.general.string = entry.text
            chat.notice = "The Mac this message from Siri or Shortcuts was for isn't paired any more, so it wasn't added. It's on the clipboard."
        case .here:
            chat.draft = entry.text
        case .switchTo(let mac):
            app.switchMac(to: mac)
            if app.activeMacID == mac {
                chat.draft = entry.text
            } else {
                chat.notice = "Couldn't switch to the Mac this message from Siri or Shortcuts was for, so it wasn't added."
            }
        }
    }

    /// Fills the composer of the Mac on screen (the one these drafts are for).
    private func fill(_ texts: [String]) {
        // What doesn't fit is held for this pairing (the one chosen, or the only one), never for whichever is on screen
        // later; with no pairing on screen there is nothing to hold it for.
        let mac = draftPairing
        for draft in texts {
            switch CompanionLeadDraft.apply(existing: chat.draft, incoming: draft) {
            case .filled(let text): chat.draft = text
            case .held(let text):
                guard let mac else { chat.notice = "A message from Siri or Shortcuts couldn't be kept: no Mac is on screen."; continue }
                if !router.held.add(text, mac: mac) {
                    chat.notice = "A message from Siri or Shortcuts didn't fit with your draft and couldn't be kept: too many are waiting."
                }
            }
        }
    }

    /// The person picked `id`: its own composer takes the drafts, switching to it first when it isn't on screen.
    private func choose(_ id: String) {
        let texts = router.choosingMac
        router.choosingMac = []
        if id == app.activeMacID { fill(texts); return }
        router.draftMac = id
        for text in texts { app.switchMac(to: id, then: .lead(draft: text)) }
        if app.activeMacID != id {
            router.draftMac = nil
            chat.notice = "Couldn't switch to that Mac, so your message from Siri or Shortcuts wasn't added."
        }
    }

    private func chooseRoadmapMac(_ id: String) {
        let drafts = router.choosingRoadmapMac
        router.choosingRoadmapMac = []
        guard let draft = drafts.last else { return }
        if id == app.activeMacID {
            chat.tab = .roadmap
            app.pendingRoadmapDraft = draft
            return
        }
        router.roadmapDraftMac = id
        app.switchMac(to: id, then: .roadmap(draft: draft))
        if app.activeMacID != id {
            router.roadmapDraftMac = nil
            app.roadmapNotice = "Couldn't switch to that Mac, so your roadmap draft wasn't added."
        }
    }
}

private struct InboxSystemRoutes: ViewModifier {
    @Binding var filter: WorkFilter
    @Binding var path: [Route]
    private let router = SystemRouter.shared

    func body(content: Content) -> some View {
        content
            .onAppear(perform: handle)
            .onChange(of: router.generation) { _, _ in handle() }
    }

    private func handle() {
        // Several may have queued behind the cover: the last one decides which filter For you shows.
        let route = router.take {
            switch $0 {
            case .needsYou, .running: return true
            case .alert, .taskAlert, .direct, .threads, .task: return false
            case .lead, .macTask, .roadmap, .roadmapPendingDraft, .roadmapItem, .macRoadmapItem, .updates, .macUpdates: return false
            }
        }.last
        switch route {
        case .needsYou:
            filter = .needsYou
            path = []
        case .running:
            filter = .running
            path = []
        case .alert, .taskAlert, .direct, .threads, .task: break
        case .lead, .macTask, .roadmap, .roadmapPendingDraft, .roadmapItem, .macRoadmapItem, .updates, .macUpdates, .none:
            break
        }
    }
}
