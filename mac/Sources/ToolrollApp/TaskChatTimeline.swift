import Foundation
import Observation
import ToolrollShared

@MainActor @Observable
final class TaskChatLine: Identifiable {
    nonisolated let id: String
    var row: TaskChatRow

    init(_ row: TaskChatRow) {
        id = row.id
        self.row = row
    }
}

@MainActor @Observable
final class TaskChatTimeline {
    let elsewhere: TaskChat.Elsewhere
    let history: [TaskChatLine]
    private(set) var live: [TaskChatRow] = []
    @ObservationIgnored private(set) var built = 0
    @ObservationIgnored private var pending: [String: TaskChatLine] = [:]
    @ObservationIgnored private var groups: [String: TaskChat] = [:]
    @ObservationIgnored private var tail: TaskChat

    var all: [TaskChatRow] { history.map(\.row) + live }
    var first: String? { history.first?.id ?? live.first?.id }

    init(_ chat: TaskChat, elsewhere: TaskChat.Elsewhere) {
        self.elsewhere = elsewhere
        func portion(_ items: [ConversationItem]) -> TaskChat {
            TaskChat(.init(task: "", root: "", items: items, live: chat.live))
        }
        var steps: [String: ConversationItem] = [:]
        for item in chat.items {
            if case .step(let key, _, _, _, _, _, _, _, _, _) = item { steps[key] = item }
        }
        var rows: [TaskChatRow] = []
        for row in portion(chat.items).rows(elsewhere: elsewhere) {
            guard case .steps(let group) = row, group.steps.count > TaskChat.tailLimit else {
                rows.append(row)
                continue
            }
            for start in stride(from: 0, to: group.steps.count, by: TaskChat.tailLimit) {
                let part = group.steps[start...].prefix(TaskChat.tailLimit)
                rows += portion(part.compactMap { steps[$0.id] }).rows()
            }
        }
        if case .steps(let last) = rows.last, last.run == chat.live?.run {
            rows.removeLast()
            tail = portion(last.steps.compactMap { steps[$0.id] })
        } else {
            tail = portion([])
        }
        history = rows.map { TaskChatLine($0) }
        built = history.count
        for line in history {
            guard case .steps(let group) = line.row, group.working else { continue }
            let items = group.steps.compactMap { steps[$0.id] }
            groups[line.id] = portion(items)
            for case .step(_, _, _, _, _, _, _, _, _, let id?) in items { pending[id] = line }
        }
        append(chat.tail)
    }

    func append(_ records: [LiveRecord]) {
        var changed: [String: TaskChatLine] = [:]
        for record in records {
            tail.append(record)
            if record.kind == .done, let id = record.stepId, let line = pending.removeValue(forKey: id) {
                groups[line.id]?.append(record)
                changed[line.id] = line
            }
        }
        for (id, line) in changed {
            if let updated = groups[id]?.rows().first {
                line.row = updated
                built += 1
            }
        }
        live = tail.rows()
        built += live.count
    }
}

final class ChatPositions {
    var rows: [String: TaskChatPlace.Row] = [:]
    var height: Double = 0
    var anchor: TaskChatPlace.Row?

    func record(_ id: String, top: Double, height: Double) {
        rows[id] = (self.height == 0 || top < self.height) && top + height > 0 ? .init(id: id, top: top, height: height) : nil
    }

    func capture() {
        anchor = TaskChatPlace.row(of: Array(rows.values), viewport: height)
    }

    func finish(prepended: Bool) {
        if !prepended { anchor = nil }
    }
}

struct ChatAttribution {
    let line: String?
    let spoken: String
    let delivery: String?

    init(from: String, by: String?, mine: Bool, request: Bool, receipt: String? = nil) {
        line = TaskChatWords.sender(from: from, by: by, mine: mine, request: request)
        spoken = TaskChatWords.spoken(from: from, by: by, mine: mine, request: request)
        delivery = ["sent": "Sent", "received": "Received", "used": "Used", "stopped": "Stopped",
                    "failed": "Failed", "ended": "Ended before delivery"][receipt ?? ""]
    }

    func label(_ text: String, cut: Bool) -> String {
        spoken + ", " + text + (cut ? ", Shortened" : "")
    }

    static func expansion(_ open: Bool) -> String { open ? "Expanded" : "Collapsed" }
}
