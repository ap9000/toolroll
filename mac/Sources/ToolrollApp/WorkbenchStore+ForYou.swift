import Foundation
import ToolrollCore
import struct ToolrollShared.ForYou
import struct ToolrollShared.ForYouGroup
import enum ToolrollShared.EngineLink

/// "Up first": linked tasks as one item. The engine decides the groups, their order, words and count.
extension WorkbenchStore {
    /// Nil from an older engine, when nothing is linked, and during a search, which shows plain rows.
    var forYou: ForYou? {
        sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? workRowsResponse.forYou : nil
    }

    /// Tasks waiting on you that no group shows.
    var otherWaitingRows: [WorkRow] {
        let grouped = Set(forYou?.grouped ?? [])
        return needsOrder.sorted(waitingRows.filter { !grouped.contains($0.id) }) { $0.need?.at }
    }

    /// What waits on you and is no task, except the steps of a Direct Chat (turboNeeds).
    var otherAsks: [NeedRow] { workRowsResponse.needs.flatMap(\.rows).filter { $0.turboThreadId == nil } }

    func group(for id: String) -> ForYouGroup? { forYou?.groups.first { $0.id == id } }

    func headRow(_ group: ForYouGroup) -> WorkRow {
        workRowsResponse.rows.first { $0.id == group.id }
            ?? WorkRow(id: group.id, title: group.title, href: group.href, project: group.project,
                       status: group.before != nil ? .queued : group.kind == .failed ? .failed : .needs, word: group.action.label)
    }

    func failedNeeds(_ forYou: ForYou, in rows: [WorkRow]) -> Int {
        let grouped = Set(forYou.grouped)
        return forYou.groups.filter { $0.kind == .failed }.count
            + rows.filter { $0.rank == 0 && $0.displayTone == .failed && !grouped.contains($0.id) }.count
    }

    /// A task opened from a group or a link can be past the rows this window holds: its own steps say what it is.
    func heldUpRow(_ id: String) -> WorkRow? {
        if id == linkedTaskId, let steps = stepCards, steps.task.id == id || steps.task.root == id {
            let needs = steps.cards.contains { $0.needsYou } || steps.question != nil
            return WorkRow(id: id, title: steps.task.title, project: steps.task.project,
                           status: needs ? .needs : TaskStatusTone(fromWire: steps.task.state ?? "queued"), word: steps.headline ?? "", waitsFor: steps.waitsFor)
        }
        if let group = workRowsResponse.forYou?.groups.first(where: { $0.id == id }) { return headRow(group) }
        return workRowsResponse.forYou?.groups.lazy.compactMap(\.waiting).flatMap(\.rows).first { $0.id == id }
            .map { WorkRow(id: id, title: $0.title, href: $0.href, status: .queued, word: $0.line) }
    }

    func open(_ link: EngineLink) {
        switch link {
        case .task(let id):
            linkedTaskId = id
            Task { await selectTask(id) }
        case .queued: isQueueOpen = true
        }
    }
}
