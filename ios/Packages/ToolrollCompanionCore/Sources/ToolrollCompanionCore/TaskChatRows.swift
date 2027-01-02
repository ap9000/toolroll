import Foundation
import ToolrollShared

public struct TaskChatRows: RandomAccessCollection, Sendable {
    public typealias Index = Int
    private let history: [TaskChatRow]
    private let tail: [TaskChatRow]
    public var startIndex: Int { 0 }
    public var endIndex: Int { history.count + tail.count }
    public subscript(index: Int) -> TaskChatRow {
        index < history.count ? history[index] : tail[index - history.count]
    }

    public struct Layout: Sendable {
        public let id = UUID()
        private let history: [TaskChatRow]
        private let boundary: TaskChat
        public let showsHeader: Bool
        public let elsewhere: TaskChat.Elsewhere

        public init(_ chat: TaskChat, elsewhere: TaskChat.Elsewhere) {
            self.elsewhere = elsewhere
            let page = TaskConversation(task: "", root: "", items: chat.items, live: chat.live)
            let rows = TaskChat(page).rows(elsewhere: elsewhere)
            showsHeader = !chat.items.contains { item in
                guard let agent = chat.agent, case .started(_, _, _, _, let provider, _, let model) = item else { return false }
                return provider == agent.provider && model == agent.model
            }
            let split = rows.indices.first { index in
                guard case .steps(let group) = rows[index] else { return false }
                return group.working || index == rows.count - 1
            }
            if let split, case .steps(let group) = rows[split],
               let start = chat.items.firstIndex(where: { $0.key == group.id }) {
                history = Array(rows[..<split])
                boundary = TaskChat(TaskConversation(task: "", root: "", items: Array(chat.items[start...]), live: chat.live))
            } else {
                history = rows
                boundary = TaskChat(TaskConversation(task: "", root: "", live: chat.live))
            }
        }

        public func rows(tail: [LiveRecord]) -> TaskChatRows {
            var newest = boundary
            for record in tail { newest.append(record) }
            return TaskChatRows(history: history, tail: newest.rows(elsewhere: elsewhere))
        }
    }
}
