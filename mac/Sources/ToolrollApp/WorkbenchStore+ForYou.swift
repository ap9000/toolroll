import Foundation
import ToolrollCore
import struct ToolrollShared.ForYou
import struct ToolrollShared.ForYouGroup
import enum ToolrollShared.EngineLink

extension WorkbenchStore {
    var forYou: ForYou? {
        sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? workRowsResponse.forYou : nil
    }

    var otherWaitingRows: [WorkRow] { ungrouped(waitingRows, forYou) }

    private func ungrouped(_ rows: [WorkRow], _ forYou: ForYou?) -> [WorkRow] {
        let grouped = Set(forYou?.grouped ?? [])
        return needsOrder.sorted(rows.filter { !grouped.contains($0.id) }) { $0.need?.at }
    }

    var otherAsks: [NeedRow] { workRowsResponse.needs.flatMap(\.rows).filter { $0.turboThreadId == nil } }

    var waitingEverywhere: [WorkRow] {
        let waiting = workRowsResponse.rows.filter(\.isWaiting)
        guard let forYou = workRowsResponse.forYou else { return ungrouped(waiting, nil) }
        return forYou.groups.map(headRow) + ungrouped(waiting, forYou)
    }

    func group(for id: String) -> ForYouGroup? { forYou?.groups.first { $0.id == id } }

    func headRow(_ group: ForYouGroup) -> WorkRow {
        workRowsResponse.rows.first { $0.id == group.id }
            ?? WorkRow(id: group.id, title: group.title, href: group.href, project: group.project,
                       status: group.before != nil ? .queued : group.kind == .failed ? .failed : .needs, word: group.action.label, seen: group.seen)
    }

    func heldUpRow(_ id: String) -> WorkRow? {
        if let steps = stepCards, steps.task.id == id || steps.task.root == id {
            let needs = steps.cards.contains { $0.needsYou } || steps.question != nil
            return WorkRow(id: id, title: steps.task.title, project: steps.task.project,
                           status: needs ? .needs : TaskStatusTone(fromWire: steps.task.state ?? "queued"), word: steps.headline ?? "", waitsFor: steps.waitsFor)
        }
        if let group = workRowsResponse.forYou?.groups.first(where: { $0.id == id }) { return headRow(group) }
        return workRowsResponse.forYou?.groups.lazy.compactMap(\.waiting).flatMap(\.rows).first { $0.id == id }
            .map { WorkRow(id: id, title: $0.title, href: $0.href, status: .queued, word: $0.line) }
    }

    var isOpeningTask: Bool { openingTaskId != nil && openingTaskId == selectedTaskId && stepCards == nil }

    func open(_ link: EngineLink) {
        switch link {
        case .task(let id): Task { await selectTask(id) }
        case .queued: isQueueOpen = true
        }
    }
}

extension WorkRow {
    var isWaiting: Bool {
        archived == nil && movedToRoadmap == nil && status != .finished
            && (need != nil || (rank == 0 && (status == .needs || status == .failed)))
    }

    var isUnread: Bool {
        seen == false && (isWaiting || (status == .finished && rank == 3 && archived == nil && movedToRoadmap == nil))
    }
}
