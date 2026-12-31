import enum ToolrollShared.HomeSample
import SwiftUI
import ToolrollCore
import struct ToolrollShared.LiveShelfModel
import struct ToolrollShared.ShelfMemory
import ToolrollSharedUI

@MainActor @Observable
final class MacShelfPane {
    let memory: ShelfMemory
    var selection: LiveShelfModel.Selection

    init(preferences: UserDefaults = .standard, demo: Bool = false) {
        let saved = ShelfMemory(preferences)
        memory = saved
        selection = .init(expanded: !demo && saved.open)
    }

    var mounts: Set<Namespace.ID> = []
    var mounted: Bool { !mounts.isEmpty }
    var crewOpen = false
    var capturesEscape: Bool { crewOpen || (mounted && selection.expanded) }
}

struct WindowVisibility: NSViewRepresentable {
    @Binding var visible: Bool

    final class Tracker: NSView {
        var update: ((Bool) -> Void)?
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            let center = NotificationCenter.default
            center.removeObserver(self)
            if let window {
                center.addObserver(self, selector: #selector(changed(_:)), name: NSWindow.didChangeOcclusionStateNotification, object: window)
            }
            changed(nil)
        }

        @objc private func changed(_ notification: Notification?) {
            Task { @MainActor [weak self] in self?.update?(self?.window?.occlusionState.contains(.visible) == true) }
        }
    }

    func makeNSView(context: Context) -> Tracker {
        let tracker = Tracker()
        tracker.update = { visible = $0 }
        return tracker
    }
    func updateNSView(_ view: Tracker, context: Context) {}
}

extension WorkbenchStore {
    func ownsEscape(_ pane: MacShelfPane) -> Bool {
        (focusedShelf ?? primaryShelf) === pane
    }
}

extension View {
    func shelfPane(_ store: WorkbenchStore, _ pane: MacShelfPane, focused: Bool) -> some View {
        liveShelfBounds()
            .simultaneousGesture(TapGesture().onEnded { store.focusedShelf = pane })
            .onChange(of: focused, initial: true) { _, active in
                if active { store.focusedShelf = pane }
            }
            .onDisappear { if !pane.mounted && store.focusedShelf === pane { store.focusedShelf = nil } }
    }
}

struct MacShelfRow<Accessory: View>: View {
    let store: WorkbenchStore
    var pane: MacShelfPane? = nil
    var lead = true
    @ViewBuilder let accessory: () -> Accessory

    init(store: WorkbenchStore, pane: MacShelfPane? = nil, lead: Bool = true, @ViewBuilder accessory: @escaping () -> Accessory) {
        self.store = store
        self.pane = pane
        self.lead = lead
        self.accessory = accessory
    }

    var body: some View {
        let shelf = MacLiveShelf(store: store, pane: pane)
        let hasProjects = !shelf.model.projects.isEmpty
        let expanded = (pane ?? store.primaryShelf).selection.expanded && hasProjects
        let showModel = store.modelsRead.canChange && lead
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            if expanded {
                shelf.equatable()
            } else {
                HStack(alignment: .center, spacing: 6) {
                    if hasProjects {
                        shelf.equatable()
                            .environment(\.shelfCompactPill, true)
                    }
                    Spacer(minLength: 8)
                    accessory()
                    if showModel {
                        LeadComposerControls(store: store, short: true, lead: lead)
                            .environment(\.shelfCompactPill, true)
                    }
                }
            }
            if store.changingLead, store.modelPasswordPrompt != nil { ModelChangeFeedback(store: store) }
        }
    }
}

extension MacShelfRow where Accessory == EmptyView {
    init(store: WorkbenchStore, pane: MacShelfPane? = nil, lead: Bool = true) {
        self.init(store: store, pane: pane, lead: lead) { EmptyView() }
    }
}

struct MacLiveShelf: View, Equatable {
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.store === rhs.store && lhs.pane === rhs.pane && lhs.decision == rhs.decision
    }

    let store: WorkbenchStore
    var pane: MacShelfPane? = nil
    var decision = false
    @Namespace private var mountID
    @State private var visible = false
    @Environment(\.liveShelfHeight) private var height

    var model: LiveShelfModel { store.shelfFeed.model { snapshot } }

    private var snapshot: LiveShelfModel {
        if store.activeProfile.isDemo, let sample = HomeSample.current { return sample.shelf }
        if store.activeProfile.isDemo { return store.demoShelfSeen ? .sampleSeen : .sample }
        guard store.client != nil else { return LiveShelfModel([]) }
        let tiles = (store.liveFleetUnavailable ? [] : store.liveFleetTiles).compactMap { tile in
            let paused = tile.runId.map { store.pausedRunIds.contains($0) } == true
            return LiveShelfModel.Lane(thread: .task(tile.rootId ?? tile.taskId), run: tile.runId, task: tile.taskId, provider: tile.provider,
                                       title: tile.title, project: tile.project, state: paused && tile.isWorking ? "paused" : tile.state,
                                       seen: tile.seen, quiet: tile.why == "quiet", now: tile.current?.text ?? tile.now,
                                       steps: tile.plan?.items.map { .init($0.text, $0.status) } ?? [],
                                       startedAt: tile.startedAt, activeStepAt: tile.activeStepAt, signalAt: tile.current?.lastSignalAt, endedAt: tile.endedAt)
        }
        let tasks = store.waitingEverywhere.compactMap { row in
            LiveShelfModel.Lane(thread: .task(row.id), title: row.title, project: row.project ?? (store.workRowsResponse.projectName == "All projects" ? nil : store.workRowsResponse.projectName),
                                now: row.need?.line, signalAt: row.need?.at)
        }
        var byID = store.chats.shelfChats
        for need in store.workRowsResponse.needs.flatMap(\.rows) {
            guard let id = need.turboThreadId else { continue }
            let chat = byID[id]
            byID[id] = LiveShelfModel.Lane(thread: .direct(id), title: chat?.title ?? need.title ?? "Direct chat",
                                           project: chat?.project ?? need.project, now: need.line ?? need.ask, signalAt: need.at)
        }
        let direct = Array(byID.values)
        return LiveShelfModel(tiles, fallback: tasks + direct)
    }

    var body: some View {
        @Bindable var owner = pane ?? store.primaryShelf
        let shelf = model
        LiveShelfView(shelf, selection: $owner.selection, visible: visible, handlesEscape: store.ownsEscape(owner) && !owner.crewOpen,
                      chose: { if !store.activeProfile.isDemo { owner.memory.open = $0 } }) { thread in
            switch thread {
            case .task(let id): Task { await store.selectTask(id) }
            case .direct(let id): store.selectChatThread(id)
            }
        }
        .environment(\.liveShelfHeight, decision ? height / 2 : height)
        .background {
            if !shelf.projects.isEmpty {
                WindowVisibility(visible: $visible)
                    .onAppear { owner.mounts.insert(mountID) }
                    .onDisappear {
                        owner.mounts.remove(mountID)
                        if !owner.mounted && store.focusedShelf === owner { store.focusedShelf = nil }
                    }
            }
        }
        .onAppear { store.mountedShelves += 1 }
        .onChange(of: owner.selection.expanded) { _, expanded in
            if expanded { store.focusedShelf = owner }
        }
        .onChange(of: store.accountMark) { owner.selection = .init(expanded: owner.selection.expanded) }
        .onDisappear {
            store.mountedShelves = max(0, store.mountedShelves - 1)
        }
    }
}


extension AgentChatThread {
    func shelfLane(busy: Bool = false) -> LiveShelfModel.Lane? {
        let asking = pendingStep != nil || sessionView?.needsAnswer == true
        guard asking || running || busy else { return nil }
        let message = self.messages.last
        let tools = message?.isStreaming == true ? message?.tools ?? [] : []
        let current = tools.last { $0.status == "running" }
        let writing = message?.isStreaming == true && message?.text.isEmpty == false && current == nil
        let activity = writing ? "Writing reply…" : AgentChatToolEvent.liveStepHeadline(tool: current ?? tools.last)
        return .init(thread: .direct(self.id), provider: self.provider.rawValue, title: self.title, project: self.projectName,
                     state: asking ? "needs-you" : "working", now: asking ? self.pendingStep?.title : activity,
                     steps: asking ? [] : tools.map {
                         .init(AgentChatToolEvent.liveStepHeadline(tool: $0), $0.status == "running" ? "active" : $0.status)
                     }, signalAt: tools.last?.updatedAt ?? (message?.timestamp ?? updatedAt).ISO8601Format())
    }
}
