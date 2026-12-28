import SwiftUI
import ToolrollCore
import struct ToolrollShared.LiveShelfModel
import ToolrollSharedUI

struct MacLiveShelf: View {
    @Bindable var store: WorkbenchStore
    var decision = false
    @Environment(\.liveShelfHeight) private var height

    var model: LiveShelfModel { store.shelfFeed.model { snapshot } }

    private var snapshot: LiveShelfModel {
        if store.activeProfile.isDemo { return .sample }
        guard store.client != nil else { return LiveShelfModel([]) }
        let tiles = (store.liveFleetUnavailable ? [] : store.liveFleetTiles).compactMap { tile in
            let paused = tile.runId.map { store.pausedRunIds.contains($0) } == true
            return LiveShelfModel.Lane(thread: .task(tile.taskId), run: tile.runId,
                                       title: tile.title, project: tile.project, state: paused && tile.isWorking ? "paused" : tile.state,
                                       seen: tile.seen, quiet: tile.why == "quiet", now: tile.current?.text ?? tile.now,
                                       steps: tile.plan?.items.map { .init($0.text, $0.status) } ?? [],
                                       startedAt: tile.startedAt, planAt: tile.planAt, signalAt: tile.current?.lastSignalAt, endedAt: tile.endedAt)
        }
        let tasks = store.waitingEverywhere.compactMap { row in
            LiveShelfModel.Lane(thread: .task(row.id), title: row.title, project: row.project,
                                now: row.need?.line, signalAt: row.need?.at)
        }
        let asks = Set(store.turboNeeds.compactMap(\.turboThreadId))
        let direct = store.chatThreads.compactMap { thread -> LiveShelfModel.Lane? in
            let session = store.directChatSessionViews[thread.id] ?? thread.sessionView
            let asking = asks.contains(thread.id) || thread.pendingStep != nil || session?.needsAnswer == true
            guard asking || thread.running || store.runningChatThreadIds.contains(thread.id) else { return nil }
            let message = thread.messages.last
            let tools = message?.isStreaming == true ? message?.tools ?? [] : []
            let current = tools.last { $0.status == "running" }
            let writing = message?.isStreaming == true && message?.text.isEmpty == false && current == nil
            let activity = writing ? "Writing reply…" : AgentChatToolEvent.liveStepHeadline(tool: current ?? tools.last)
            return .init(thread: .direct(thread.id), title: thread.title, project: thread.projectName,
                         state: asking ? "needs-you" : "working", now: asking ? thread.pendingStep?.title : activity,
                         steps: asking ? [] : tools.map {
                             .init(AgentChatToolEvent.liveStepHeadline(tool: $0), $0.status == "running" ? "active" : $0.status)
                         }, signalAt: tools.last?.updatedAt ?? thread.updatedAt.ISO8601Format())
        }
        return LiveShelfModel(tiles, fallback: tasks + direct)
    }

    var body: some View {
        LiveShelfView(model, selection: $store.shelfSelection) { thread in
            switch thread {
            case .task(let id): Task { await store.selectTask(id) }
            case .direct(let id): store.selectChatThread(id)
            }
        }
        .environment(\.liveShelfHeight, decision ? height / 2 : height)
    }
}
