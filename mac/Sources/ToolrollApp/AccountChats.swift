import Foundation
import Observation
import ToolrollCore
import class ToolrollShared.ChatSecrets

struct WorkspaceIdentity: Equatable {
    let account: String, install: String, origin: String
    var local = false

    static func local(_ account: String, database: String, origin: String) -> Self {
        Self(account: account, install: database.isEmpty ? "" : ToolrollClient.installPath(database), origin: origin, local: true)
    }

    static func == (a: Self, b: Self) -> Bool {
        a.account == b.account && a.install == b.install && a.local == b.local && (a.origin == b.origin || (a.local && !a.install.isEmpty))
    }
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
    var newWork = ComposerDraft()
    var leadTab = ComposerDraft()
    var drafts: [String: ComposerDraft] = [:]
    var taskSteerDrafts: [String: ComposerDraft] = [:]
    var fleetNotes: [String: String] = [:]
    var pendingChatReviewComments: [String: [InlineDiffComment]] = [:]
    var pendingTaskReviewComments: [InlineDiffComment] = []
    var inlineDiffComments: [InlineDiffComment] = []
    var queuedTerminalMessagesByThread: [String: String] = [:]
    var leadChat = LeadChatResponse()
    var pastLeadChat: LeadChatResponse?
    var sendingLeadMessage: LeadMessage?
    var pendingWaitingLeadMessages: [LeadPendingMessage] = []
    var pendingLeadResumePrompt: String?
    var directChatAlerts: [DirectChatAlert] = []
    @ObservationIgnored var unsent: [String: UnsentChat] = [:]
    @ObservationIgnored private var secrets: [String: ChatSecrets] = [:]

    init(owner: WorkspaceIdentity? = nil) { self.owner = owner }

    func takeTyped(from earlier: AccountChats) {
        for box in [\AccountChats.home, \.newWork, \.leadTab] {
            let typed = earlier[keyPath: box]
            if self[keyPath: box].isEmpty {
                self[keyPath: box] = typed.moved()
            } else if !typed.isEmpty {
                self[keyPath: box].add(typed)
            }
        }
    }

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

extension ApprovalCard {
    var needsPasswordSet: Bool { problem == "Set a password to approve this." }
}

struct Sender {
    let client: ToolrollClient?
    let chats: AccountChats

    static let accountChanged = "Another account signed in. Nothing was sent."
}

extension WorkbenchStore {
    var sender: Sender { Sender(client: client, chats: chats) }

    func still(_ sender: Sender) -> Sender? { chats === sender.chats ? self.sender : nil }
}
