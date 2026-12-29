import Foundation
import ToolrollShared

public enum SessionInfoTarget: Hashable, Sendable {
    case run(Int)
    case directChat(String)

    public var path: String? {
        switch self {
        case .run(let id):
            guard id > 0 else { return nil }
            return "/agents/live/run/\(id)?session=1"
        case .directChat(let id):
            guard ToolrollClient.isHex32ThreadId(id) else { return nil }
            return "/engine/direct-chats/\(id)?session=1"
        }
    }

    public var title: String {
        switch self {
        case .run(let id): "Run #\(id)"
        case .directChat: "Direct chat"
        }
    }

    func matches(_ info: SessionInfo) -> Bool {
        guard info.version == 1 else { return false }
        switch self {
        case .run(let id): return info.run == id && info.threadId == nil
        case .directChat(let id): return info.threadId == id && info.run == nil
        }
    }
}
