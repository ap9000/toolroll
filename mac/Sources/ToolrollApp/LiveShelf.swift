import SwiftUI
import ToolrollCore
import struct ToolrollShared.LiveShelfModel
import ToolrollSharedUI

struct MacLiveShelf: View {
    @Bindable var store: WorkbenchStore
    var decision = false
    @Environment(\.liveShelfHeight) private var height

    private var model: LiveShelfModel {
        if store.activeProfile.isDemo { return .sample }
        guard store.client != nil else { return LiveShelfModel([]) }
        let tiles = (store.liveFleetUnavailable ? [] : store.liveFleetTiles).compactMap { tile in
            let paused = tile.runId.map { store.pausedRunIds.contains($0) } == true
            return LiveShelfModel.Lane(thread: .task(tile.taskId), run: tile.runId,
                                       title: tile.title, project: tile.project, state: paused && tile.isWorking ? "paused" : tile.state,
                                       seen: tile.seen, quiet: tile.why == "quiet", now: tile.current?.text ?? tile.now,
                                       steps: tile.plan?.items.map { .init($0.text, $0.status) } ?? [],
                                       startedAt: tile.startedAt, signalAt: tile.current?.lastSignalAt, endedAt: tile.endedAt)
        }
        let tasks = store.waitingEverywhere.compactMap { row in
            LiveShelfModel.Lane(thread: .task(row.id), title: row.title, project: row.project,
                                now: row.need?.line, signalAt: row.need?.at)
        }
        let asks = Set(store.turboNeeds.compactMap(\.turboThreadId))
        let direct = store.chatThreads.compactMap { thread -> LiveShelfModel.Lane? in
            guard asks.contains(thread.id) || thread.pendingStep != nil || store.sessionView(for: thread.id)?.needsAnswer == true
            else { return nil }
            return .init(thread: .direct(thread.id), title: thread.title,
                         project: thread.projectName, now: thread.pendingStep?.title, signalAt: thread.updatedAt.ISO8601Format())
        }
        return LiveShelfModel(tiles, waiting: tasks + direct)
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
