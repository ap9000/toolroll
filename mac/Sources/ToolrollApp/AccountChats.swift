import Foundation
import Observation
import ToolrollCore
import class ToolrollShared.ChatSecrets

struct WorkspaceIdentity: Equatable {
    let account: String, install: String, origin: String
}

struct UnsentChat {
    let project: String
    let provider: AgentChatProvider
    let modelId: String
    let effort: String
}

@MainActor @Observable
final class AccountChats {
    let owner: WorkspaceIdentity?
    var threads: [AgentChatThread] = []
    var selected: String?
    var running: Set<String> = []
    var home = ComposerDraft()
    var drafts: [String: ComposerDraft] = [:]
    @ObservationIgnored var unsent: [String: UnsentChat] = [:]
    @ObservationIgnored private var secrets: [String: ChatSecrets] = [:]

    init(owner: WorkspaceIdentity? = nil) { self.owner = owner }

    func secrets(in id: String) -> ChatSecrets {
        if let known = secrets[id] { return known }
        let new = ChatSecrets()
        secrets[id] = new
        return new
    }

    func forgetUnsent(_ id: String) {
        unsent[id] = nil
        drafts[id] = nil
        secrets[id] = nil
        threads.removeAll { $0.id == id }
        if selected == id { selected = nil }
    }

    func started(_ id: String, from tempId: String, draft: ComposerDraft) {
        secrets[id] = secrets.removeValue(forKey: tempId)
        drafts[tempId] = nil
        drafts[id] = draft
        unsent[tempId] = nil
    }
}
