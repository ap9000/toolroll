import Foundation
import Observation
import struct SwiftUI.Binding
import ToolrollCore
import class ToolrollShared.ChatSecrets
import struct ToolrollShared.LiveShelfModel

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
    let newTask = NewTaskDraft()
    @ObservationIgnored private var positions: [String: Int] = [:]
    @ObservationIgnored private var updatingDetail = false
    private(set) var shelfChats: [String: LiveShelfModel.Lane] = [:]
    var threads: [AgentChatThread] = [] {
        didSet {
            guard !updatingDetail else { return }
            positions = Dictionary(threads.indices.map { (threads[$0].id, $0) }, uniquingKeysWith: { first, _ in first })
            let lanes = positions.compactMapValues { threads[$0].shelfLane(busy: running.contains(threads[$0].id)) }
            if shelfChats != lanes { shelfChats = lanes }
        }
    }
    var selected: String?
    var running: Set<String> = [] {
        didSet {
            for id in running.symmetricDifference(oldValue) { updateLane(id) }
        }
    }

    func indexedThread(_ id: String) -> AgentChatThread? {
        let current = threads
        return positions[id].map { current[$0] }
    }

    @concurrent
    static func render(_ detail: DirectChatDetailResponse, preserving thread: AgentChatThread?) async -> AgentChatThread {
        AgentChatThread(detail: detail, preserving: thread)
    }

    func replaceDetail(_ thread: AgentChatThread) {
        guard let index = positions[thread.id] else { threads.insert(thread, at: 0); return }
        updatingDetail = true
        threads[index] = thread
        updatingDetail = false
        updateLane(thread.id)
    }

    private func updateLane(_ id: String) {
        let lane = indexedThread(id)?.shelfLane(busy: running.contains(id))
        if shelfChats[id] != lane { shelfChats[id] = lane }
    }
    var diffNote = DiffNoteDraft()
    var home = ComposerDraft() { didSet { unshare(home, with: \.leadTab, was: \.home) } }
    var newWork = ComposerDraft()
    var leadTab = ComposerDraft() { didSet { unshare(leadTab, with: \.home, was: \.leadTab) } }
    var drafts: [String: ComposerDraft] = [:]
    var restoredSteer = Set<String>()
    var taskSteerRuns: [String: Int] = [:]
    var taskSteerDrafts: [String: ComposerDraft] = [:]
    var fleetNotes: [String: String] = [:]
    var pendingChatReviewComments: [String: [InlineDiffComment]] = [:]
    var pendingTaskReviewComments: [InlineDiffComment] = []
    var inlineDiffComments: [InlineDiffComment] = []
    var pendingTaskReviewCommentsByTask: [String: [InlineDiffComment]] = [:]
    var inlineDiffCommentsByTask: [String: [InlineDiffComment]] = [:]
    private var reviewDrafts: [String: String] = [:]

    func reviewDraft(scope: String, path: String, old: Bool, anchor: Int?) -> Binding<String> {
        let key = "\(scope.utf8.count):\(scope):\(old):\(anchor ?? 0):\(path)"
        return Binding(get: { self.reviewDrafts[key] ?? "" }, set: { self.reviewDrafts[key] = $0.isEmpty ? nil : $0 })
    }

    var taskSendBackNotes: [String: String] = [:]
    var taskApprovalNotes: [String: String] = [:]
    var taskQuestionNotes: [String: String] = [:]
    var queuedTerminalMessagesByThread: [String: String] = [:]
    let menuBarTranscript = LeadMenuBarTranscript()
    var leadChat = LeadChatResponse() {
        didSet {
            if oldValue.messages != leadChat.messages { menuBarTranscript.update(leadChat.messages) }
        }
    }
    var pastLeadChat: LeadChatResponse?
    var sendingLeadMessage: LeadMessage?
    var pendingWaitingLeadMessages: [LeadPendingMessage] = []
    var pendingLeadResumePrompt: String?
    var directChatAlerts: [DirectChatAlert] = []
    @ObservationIgnored var unsent: [String: UnsentChat] = [:]
    @ObservationIgnored private var secrets: [String: ChatSecrets] = [:]

    init(owner: WorkspaceIdentity? = nil) { self.owner = owner }

    func putInBoth(_ words: String) {
        home.share(words)
        leadTab.share(words)
    }

    private func unshare(_ box: ComposerDraft, with other: ReferenceWritableKeyPath<AccountChats, ComposerDraft>,
                         was this: ReferenceWritableKeyPath<AccountChats, ComposerDraft>) {
        guard let words = box.shared, box.isEmpty || box.delivered else { return }
        self[keyPath: this].unshare()
        if self[keyPath: other].shared == words { self[keyPath: other].unshare(clearing: true) }
    }

    func takeTyped(from earlier: AccountChats) {
        for box in [\AccountChats.home, \.newWork, \.leadTab] {
            let typed = earlier[keyPath: box]
            if self[keyPath: box].isAside { self[keyPath: box].rejoin(typed) } else { self[keyPath: box] = typed.moved() }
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

    func pendingTaskComments(for taskId: String) -> [InlineDiffComment] {
        pendingTaskReviewCommentsByTask[taskId] ?? []
    }

    func savedTaskComments(for taskId: String) -> [InlineDiffComment] {
        inlineDiffCommentsByTask[taskId] ?? []
    }

    func queueTaskComment(_ comment: InlineDiffComment, for taskId: String) {
        pendingTaskReviewCommentsByTask[taskId, default: []].append(comment)
    }

    func removeTaskComment(id: UUID, for taskId: String) {
        guard var list = pendingTaskReviewCommentsByTask[taskId] else { return }
        list.removeAll { $0.id == id }
        if list.isEmpty {
            pendingTaskReviewCommentsByTask.removeValue(forKey: taskId)
        } else {
            pendingTaskReviewCommentsByTask[taskId] = list
        }
    }

    func clearTaskComments(for taskId: String) {
        pendingTaskReviewCommentsByTask.removeValue(forKey: taskId)
    }

    func addSavedTaskComments(_ comments: [InlineDiffComment], for taskId: String) {
        guard !comments.isEmpty else { return }
        inlineDiffCommentsByTask[taskId, default: []].append(contentsOf: comments)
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
