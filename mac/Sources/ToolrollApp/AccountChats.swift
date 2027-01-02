import Foundation
import Observation
import struct SwiftUI.Binding
import ToolrollCore
import class ToolrollShared.ChatSecrets
import struct ToolrollShared.LiveShelfModel
import struct ToolrollShared.TurboRequest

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

struct SidebarChat: Equatable, Identifiable {
    let id, title, projectName, agentName: String
    let provider: AgentChatProvider
    let seen: Bool?
    let running: Bool
    let lastStatus: String?
    let sessionView: SessionView?
    let pending: [ToolrollShared.TurboRequest]
    let updatedAt: Date

    init(_ chat: AgentChatThread) {
        id = chat.id
        title = chat.title
        projectName = chat.projectName
        agentName = chat.agentName
        provider = chat.provider
        seen = chat.seen
        running = chat.running
        lastStatus = chat.lastStatus
        sessionView = chat.sessionView
        pending = chat.pendingStep == nil ? [] : chat.guardrails?.pending ?? []
        updatedAt = chat.running ? Date(timeIntervalSince1970: floor(chat.updatedAt.timeIntervalSince1970 / 60) * 60) : chat.updatedAt
    }

    var relativeAge: String { AgentChatThread.relativeAge(since: updatedAt) }
}

@MainActor @Observable
final class ChatDetail {
    var thread: AgentChatThread
    var header: AgentChatThread
    var pending: AgentChatMessage? {
        didSet { if pending != nil { previousUserID = thread.messages.last(where: { $0.role == .user })?.id } }
    }
    private var previousUserID: String?

    init(_ thread: AgentChatThread) {
        self.thread = thread
        header = thread.header
    }

    func apply(_ next: AgentChatThread) {
        var metadata = next.header
        metadata.updatedAt = header.updatedAt
        if header != metadata { header = next.header }
        if let pending, let sent = next.messages.last(where: { $0.role == .user }),
           sent.id != previousUserID, sent.text == pending.text { self.pending = nil }
        if thread != next { thread = next }
    }
}

struct ByteBudget<Key: Hashable> {
    let limit: Int
    private var clock = 0
    private var entries: [Key: (bytes: Int, access: Int)] = [:]
    private(set) var total = 0

    init(_ limit: Int) { self.limit = limit }

    mutating func record(_ key: Key, bytes: Int) {
        total += bytes - (entries[key]?.bytes ?? 0)
        entries[key] = (bytes, clock)
        clock &+= 1
    }

    mutating func touch(_ key: Key) {
        guard let entry = entries[key] else { return }
        record(key, bytes: entry.bytes)
    }

    mutating func remove(_ key: Key) {
        total -= entries.removeValue(forKey: key)?.bytes ?? 0
    }

    mutating func trim(keeping pinned: (Key) -> Bool) -> [Key] {
        guard total > limit else { return [] }
        var evicted = [Key]()
        for (key, _) in entries.sorted(by: { $0.value.access < $1.value.access }) {
            if pinned(key) { continue }
            remove(key)
            evicted.append(key)
            if total <= limit { break }
        }
        return evicted
    }
}

@MainActor @Observable
final class LeadStream {
    private(set) var turn: LiveLeadTurn?
    @ObservationIgnored private(set) var structuralTurn: LiveLeadTurn?
    private(set) var active = false
    @ObservationIgnored private var joined: [LeadWorkPart] = []

    func update(_ next: LiveLeadTurn?) -> Bool {
        let messages = next?.work?.parts.filter { if case .message = $0 { true } else { false } } ?? []
        let changed = active != (next != nil)
        if changed { active.toggle() }
        turn = next
        guard changed || messages != joined else { return false }
        joined = messages
        structuralTurn = next
        return true
    }
}

@MainActor @Observable
final class AccountChats {
    let owner: WorkspaceIdentity?
    let newTask = NewTaskDraft()
    @ObservationIgnored private var positions: [String: Int] = [:]
    @ObservationIgnored private var details: [String: ChatDetail] = [:]
    @ObservationIgnored var costs = ByteBudget<String>(32 * 1024 * 1024)
    private(set) var shelfChats: [String: LiveShelfModel.Lane] = [:]
    private(set) var summaries: [SidebarChat] = []
    var threads: [AgentChatThread] {
        get { summaries.compactMap { details[$0.id]?.thread } }
        set {
            positions = Dictionary(newValue.indices.map { (newValue[$0].id, $0) }, uniquingKeysWith: { first, _ in first })
            for id in details.keys where positions[id] == nil {
                details[id] = nil
                costs.remove(id)
            }
            for thread in newValue {
                if let detail = details[thread.id] { detail.apply(thread) }
                else { details[thread.id] = ChatDetail(thread) }
            }
            let rows = newValue.map(SidebarChat.init)
            if summaries != rows { summaries = rows }
            let lanes = positions.compactMapValues { newValue[$0].shelfLane(busy: running.contains(newValue[$0].id)) }
            if shelfChats != lanes { shelfChats = lanes }
        }
    }
    var selected: String? {
        didSet { if let selected { costs.touch(selected) } }
    }
    var running: Set<String> = [] {
        didSet {
            for id in running.symmetricDifference(oldValue) { updateLane(id) }
        }
    }

    func indexedThread(_ id: String) -> AgentChatThread? {
        detail(id)?.thread
    }

    func detail(_ id: String) -> ChatDetail? {
        _ = summaries
        return details[id]
    }

    func summary(_ id: String) -> SidebarChat? {
        let rows = summaries
        return positions[id].map { rows[$0] }
    }

    @concurrent
    static func render(_ detail: DirectChatDetailResponse, preserving thread: AgentChatThread?) async -> (AgentChatThread, Int) {
        let updated = AgentChatThread(detail: detail, preserving: thread)
        return (updated, updated.detailBytes)
    }

    func replaceDetail(_ thread: AgentChatThread) {
        guard let index = positions[thread.id] else { threads.insert(thread, at: 0); return }
        details[thread.id]?.apply(thread)
        let row = SidebarChat(thread)
        if summaries[index] != row { summaries[index] = row }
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
    let live = LeadStream()
    private(set) var historyRevision = 0
    @ObservationIgnored private var transcript: (revision: Int, layout: LeadTranscriptLayout)?

    func layout() -> LeadTranscriptLayout {
        if let transcript, transcript.revision == historyRevision { return transcript.layout }
        let sending = sendingLeadMessage.flatMap { $0.id > leadChat.messages.last(where: \.isOperator)?.id ?? 0 ? $0 : nil }
        let layout = LeadTranscriptLayout.build(
            messages: leadChat.messages, queued: leadChat.queued, live: live.structuralTurn,
            isWorking: leadChat.busy || live.active || sendingLeadMessage != nil,
            sending: sending, pendingWaiting: pendingWaitingLeadMessages
        )
        transcript = (historyRevision, layout)
        return layout
    }

    func setLive(_ next: LiveLeadTurn?) {
        if live.update(next) {
            historyRevision &+= 1
            menuBarTranscript.updateLive(next, messages: leadChat.messages)
        }
    }
    var leadChat = LeadChatResponse() {
        didSet {
            let changed = oldValue.messages != leadChat.messages
            if changed { menuBarTranscript.update(leadChat.messages) }
            if changed || oldValue.queued != leadChat.queued || oldValue.busy != leadChat.busy { historyRevision &+= 1 }
        }
    }
    var pastLeadChat: LeadChatResponse?
    var sendingLeadMessage: LeadMessage? { didSet { historyRevision &+= 1 } }
    var pendingWaitingLeadMessages: [LeadPendingMessage] = [] { didSet { historyRevision &+= 1 } }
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
