import Foundation
import ToolrollShared

public enum ChatContinuation {
    public static func excerpt(_ messages: [PhoneChatMessage], source: String) -> String? {
        ContinuationText.excerpt(messages.suffix(24).compactMap {
            $0.automatic == true ? nil : .init(user: $0.role == .operatorRole, text: $0.text, truncated: $0.truncated)
        }, source: source, limit: ChatLimits.maxCharacters)
    }
}

extension CompanionChatBook {
    public mutating func prepareContinuation(_ text: String, destination: String) -> Bool {
        let key = ChatThread.lead.key
        guard destination == "\(machineId)\u{0}\(deviceId)", drafts[key] == nil,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              text.utf16.count <= ChatLimits.maxCharacters, !SecretText.mayHoldKey(text) else { return false }
        setDraft(text, for: key)
        return true
    }
}
