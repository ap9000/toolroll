import Foundation
import Observation
import struct SwiftUI.Binding
import ToolrollCore
import struct ToolrollShared.FeedbackNote

@MainActor
@Observable
final class MacReviewStore {
    var pendingSendBackPrefill: String?
    var chatThreadDiffs: [String: AgentChatGitDiff] = [:]
    var chatTurnDiffs: [String: AgentChatGitDiff] = [:]
    var chatDiffScope: DiffScopeMode = .branch
    var diffResponse: ResultDiffResponse?
    var liveRunDiff: ResultDiffResponse?
    private(set) var selectedDiffPath: String?
    private(set) var selectedDiffFile: ResultDiffFileResponse?
    private(set) var selectedDiffRunId: Int?
    private(set) var diffFileFailed = false
    @ObservationIgnored private var fileRead: UUID?
    @ObservationIgnored private var runRead: UUID?

    func reset(in chats: AccountChats) {
        chatTurnDiffs.removeAll()
        chatThreadDiffs.removeAll()
        resetTask(in: chats)
    }

    func resetTask(in chats: AccountChats) {
        pendingSendBackPrefill = nil
        chats.pendingTaskReviewComments.removeAll()
        chats.diffNote = DiffNoteDraft()
        clearResultDiff(in: chats)
    }

    func revisionDraft(for root: String, in chats: AccountChats) -> Binding<String> {
        Binding(get: { chats.taskSendBackNotes[root] ?? "" },
                set: { chats.taskSendBackNotes[root] = $0.isEmpty ? nil : $0 })
    }

    func savedComments(in store: WorkbenchStore, task: String, review: TaskReview) async throws -> [ToolrollClient.RevisionComment] {
        guard let client = store.client else {
            throw ToolrollClientError.refused("Connect to Toolroll to review saved comments.")
        }
        let shown = try await client.revisionComments(taskId: task, review: review)
        guard store.client === client, store.stepCards?.task.id == task, store.stepCards?.review == review else {
            throw ToolrollClientError.refused("This result changed. Reopen it to review your feedback.")
        }
        return shown
    }

    func isShowingLiveRunDiff(in store: WorkbenchStore) -> Bool {
        guard selectedDiffRunId == nil else { return false }
        guard let live = liveRunDiff, !live.files.isEmpty else { return false }
        if store.stepCards?.liveRun != nil || store.selectedRow?.status == .running {
            return true
        }
        return diffResponse?.files.isEmpty ?? true
    }

    func effectiveDiffResponse(in store: WorkbenchStore) -> ResultDiffResponse? {
        if isShowingLiveRunDiff(in: store) {
            return liveRunDiff
        }
        return diffResponse
    }

    func activeChatDiff(for threadId: String) -> AgentChatGitDiff {
        if chatDiffScope == .turn {
            return chatTurnDiffs[threadId] ?? AgentChatGitDiff()
        }
        return chatThreadDiffs[threadId] ?? AgentChatGitDiff()
    }

    func setChatDiffScope(_ store: WorkbenchStore, _ scope: DiffScopeMode, threadId: String) async {
        chatDiffScope = scope
        if scope == .branch {
            await store.refreshDirectChatDetail(threadId: threadId)
            return
        }
        if store.activeProfile.isDemo {
            if chatTurnDiffs[threadId] == nil, let branchDiff = chatThreadDiffs[threadId] ?? DemoFixtures.directChatDiffs[threadId] {
                chatTurnDiffs[threadId] = branchDiff
            }
            return
        }
        guard let client = store.client, store.isLocalSession else { return }
        if let turnDetail = try? await client.fetchDirectChatDetail(threadId: threadId, diffScope: .turn),
           store.client === client, turnDetail.thread.id == threadId, store.chats.summary(threadId) != nil {
            chatTurnDiffs[threadId] = AgentChatGitDiff(dto: turnDetail.diff)
            store.budgetChatDetail(threadId)
        }
    }

    func queueChatReviewComment(_ chats: AccountChats, threadId: String, comment: InlineDiffComment) {
        chats.pendingChatReviewComments[threadId, default: []].append(comment)
    }

    func chatCommentChanged(_ comment: InlineDiffComment, threadId: String) -> Bool {
        let diff = comment.scope == .turn ? chatTurnDiffs[threadId] : chatThreadDiffs[threadId]
        return comment.patch != diff?.diffText
    }

    func removeChatReviewComment(_ chats: AccountChats, threadId: String, id: UUID) {
        var list = chats.pendingChatReviewComments[threadId] ?? []
        list.removeAll { $0.id == id }
        if list.isEmpty {
            chats.pendingChatReviewComments.removeValue(forKey: threadId)
        } else {
            chats.pendingChatReviewComments[threadId] = list
        }
    }

    func clearChatReviewComments(_ chats: AccountChats, threadId: String) {
        chats.pendingChatReviewComments.removeValue(forKey: threadId)
    }

    func sendQueuedChatReviewBatch(_ store: WorkbenchStore, threadId: String) async {
        let queued = store.chats.pendingChatReviewComments[threadId] ?? []
        guard !queued.isEmpty else { return }
        let preview = DiffReviewEngine.formatBatchPrompt(comments: queued) { chatCommentChanged($0, threadId: threadId) }
        if !store.activeProfile.isDemo {
            guard let client = store.client, store.isLocalSession else {
                store.notice = WorkbenchNotice(kind: .info, message: "Reconnect to send your comments.")
                return
            }
            for scope in DiffScopeMode.allCases where queued.contains(where: { $0.scope == scope }) {
                let latest = try? await client.fetchDirectChatDetail(threadId: threadId, diffScope: scope)
                guard store.client === client, store.chats.summary(threadId) != nil, store.chats.pendingChatReviewComments[threadId] == queued else { return }
                guard let latest, latest.thread.id == threadId, latest.diff.unread != true else {
                    store.notice = WorkbenchNotice(kind: .info, message: "Couldn’t check the latest changes. Try again.")
                    return
                }
                if scope == .turn { chatTurnDiffs[threadId] = AgentChatGitDiff(dto: latest.diff) }
                else { chatThreadDiffs[threadId] = AgentChatGitDiff(dto: latest.diff) }
            }
        }
        let prompt = DiffReviewEngine.formatBatchPrompt(comments: queued) { chatCommentChanged($0, threadId: threadId) }
        guard preview == prompt else {
            store.notice = WorkbenchNotice(kind: .info, message: "The diff changed. Review your comments before sending.")
            return
        }
        guard let thread = store.chatThreads.first(where: { $0.id == threadId }), !thread.running,
              !store.runningChatThreadIds.contains(threadId) else { return }
        if let draft = store.chatReplyDrafts[threadId], !draft.isEmpty || draft.isSending || draft.isQueued {
            store.notice = WorkbenchNotice(kind: .info, message: "Send or clear your draft before sending comments.")
            return
        }
        store.chatReplyDrafts[threadId, default: ComposerDraft()].text = prompt
        store.chats.pendingChatReviewComments.removeValue(forKey: threadId)
        store.sendChatMessage(threadId: threadId)
    }

    func availableDiffRuns(in store: WorkbenchStore) -> [Int] {
        guard let steps = store.stepCards else { return [] }
        let all = steps.cards.flatMap(\.runs) + [steps.liveRun, steps.review?.run].compactMap { $0 }
        return Array(Set(all)).sorted()
    }

    func setFile(_ file: ResultDiffFileResponse?, in chats: AccountChats) {
        if selectedDiffFile != file { chats.diffNote = DiffNoteDraft() }
        selectedDiffFile = file
    }

    func clearResultDiff(in chats: AccountChats) {
        if selectedDiffRunId != nil || selectedDiffFile != nil { chats.diffNote = DiffNoteDraft() }
        fileRead = nil
        runRead = nil
        diffFileFailed = false
        diffResponse = nil
        selectedDiffRunId = nil
        selectedDiffPath = nil
        selectedDiffFile = nil
        liveRunDiff = nil
    }

    func selectDiffRun(_ store: WorkbenchStore, _ runId: Int?) async {
        guard !store.activeProfile.isDemo, let client = store.client, let taskId = store.selectedTaskId else { return }
        let read = UUID()
        runRead = read
        do {
            let diff = try await client.fetchDiff(taskId: taskId, runId: runId)
            guard runRead == read, store.selectedTaskId == taskId, store.client === client else { return }
            if selectedDiffRunId != runId { store.chats.diffNote = DiffNoteDraft() }
            selectedDiffRunId = runId
            diffResponse = diff
            setFile(nil, in: store.chats)
            if runId == nil, let live = store.stepCards?.liveRun, store.liveDiffVisible {
                await store.refreshLiveRunDiff(runId: live, force: true)
                guard runRead == read, store.selectedTaskId == taskId, store.client === client, !isShowingLiveRunDiff(in: store) else { return }
            }
            let files = effectiveDiffResponse(in: store)?.files ?? []
            if let path = (files.first { $0.path == selectedDiffPath } ?? files.first)?.path {
                await selectDiffFile(store, path: path)
            } else {
                selectedDiffPath = nil
            }
        } catch {
            guard runRead == read, store.selectedTaskId == taskId, store.client === client else { return }
            store.notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func queueTaskReviewComment(
        _ chats: AccountChats,
        path: String,
        startLine: Int,
        endLine: Int? = nil,
        snippet: String? = nil,
        text: String
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        chats.pendingTaskReviewComments.append(
            InlineDiffComment(path: path, line: startLine, endLine: endLine, snippet: snippet, text: trimmed)
        )
    }

    func removeTaskReviewComment(_ chats: AccountChats, id: UUID) {
        chats.pendingTaskReviewComments.removeAll { $0.id == id }
    }

    func clearTaskReviewComments(_ chats: AccountChats) {
        chats.pendingTaskReviewComments.removeAll()
    }

    func diffReviewKey(in store: WorkbenchStore) -> String? {
        guard let diff = effectiveDiffResponse(in: store) else { return nil }
        return "task:\(diff.task):\(diff.run ?? -1)"
    }

    func sendQueuedTaskReviewBatch(_ store: WorkbenchStore, from sender: Sender, scope: String? = nil, openReview: Bool = true) async {
        guard store.still(sender) != nil, store.busyLabel == nil, let root = store.selectedTaskId,
              scope == nil || scope == diffReviewKey(in: store) else { return }
        let task = scope == nil ? root : effectiveDiffResponse(in: store)?.task ?? root
        let queued = scope.map { store.chats.pendingTaskComments(for: $0) } ?? store.chats.pendingTaskReviewComments
        guard !queued.isEmpty else { return }
        if let review = store.stepCards?.review {
            guard let scope, effectiveDiffResponse(in: store)?.run == review.run, task == store.stepCards?.task.id else {
                store.notice = WorkbenchNotice(kind: .refusal, message: "Open the current result to review these comments.")
                return
            }
            for comment in queued {
                guard store.stepCards?.review == review, store.still(sender) != nil, scope == diffReviewKey(in: store),
                      store.chats.pendingTaskComments(for: scope).contains(comment),
                      await saveReviewComment(store, comment, from: sender, scope: scope) else { return }
                sender.chats.removeTaskComment(id: comment.id, for: scope)
            }
            if openReview, store.still(sender) != nil, store.selectedTaskId == root,
               scope == diffReviewKey(in: store), store.stepCards?.review == review {
                pendingSendBackPrefill = ""
            }
            return
        }
        let prompt = DiffReviewEngine.formatBatchPrompt(comments: queued)
        guard await store.steerTask(taskId: task, note: prompt, from: sender) else { return }
        if let scope {
            for item in queued { sender.chats.removeTaskComment(id: item.id, for: scope) }
            sender.chats.addSavedTaskComments(queued, for: scope)
        } else {
            let ids = Set(queued.map(\.id))
            sender.chats.pendingTaskReviewComments.removeAll { ids.contains($0.id) }
            sender.chats.inlineDiffComments.append(contentsOf: queued)
        }
    }

    func addInlineDiffComment(_ store: WorkbenchStore, path: String, line: Int, text: String, from sender: Sender) async {
        let note = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let comment = InlineDiffComment(path: path, line: line, text: note)
        _ = await saveReviewComment(store, comment, from: sender, scope: nil)
    }

    func saveReviewComment(_ store: WorkbenchStore, _ comment: InlineDiffComment, from sender: Sender, scope: String?) async -> Bool {
        guard let current = store.still(sender), !comment.text.isEmpty, scope == nil || scope == diffReviewKey(in: store) else { return false }
        do {
            if !store.activeProfile.isDemo {
                guard let client = current.client, let run = effectiveDiffResponse(in: store)?.run ?? store.stepCards?.review?.run else {
                    throw ToolrollClientError.refused("This run is unavailable. Try again.")
                }
                let note = comment.old || comment.endLine != nil ? (comment.snippet ?? "") + comment.text : comment.text
                _ = try await client.saveRunComment(runId: run, note: note, path: comment.path, line: comment.line, request: comment.id)
            }
            if let scope {
                sender.chats.addSavedTaskComments([comment], for: scope)
            } else {
                sender.chats.inlineDiffComments.append(comment)
            }
            return true
        } catch {
            if store.still(sender) != nil { store.notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription) }
            return false
        }
    }

    func selectDiffFile(_ store: WorkbenchStore, path: String) async {
        guard let diff = effectiveDiffResponse(in: store), let entry = diff.files.first(where: { $0.path == path }) else { return }
        let read = UUID()
        fileRead = read
        if selectedDiffPath != path { setFile(nil, in: store.chats) }
        selectedDiffPath = path
        diffFileFailed = false
        if store.activeProfile.isDemo {
            setFile(DemoFixtures.diffFile(path: path), in: store.chats)
            return
        }
        let live = isShowingLiveRunDiff(in: store)
        guard let client = store.client, let taskId = store.selectedTaskId else {
            setFile(nil, in: store.chats)
            diffFileFailed = true
            return
        }
        let file: ResultDiffFileResponse?
        if live {
            if let run = diff.run ?? store.stepCards?.liveRun {
                file = try? await client.fetchLiveRunDiffFile(runId: run, fileIndex: entry.fileIndex)
            } else {
                file = nil
            }
        } else {
            file = try? await client.fetchDiffFile(taskId: diff.task, fileIndex: entry.fileIndex, runId: diff.run)
        }
        guard store.client === client, fileRead == read, store.selectedTaskId == taskId, selectedDiffPath == path,
              isShowingLiveRunDiff(in: store) == live, effectiveDiffResponse(in: store)?.run == diff.run, effectiveDiffResponse(in: store)?.task == diff.task else { return }
        setFile(file?.path == path ? file : nil, in: store.chats)
        diffFileFailed = selectedDiffFile == nil
    }

    @discardableResult
    func sendBackSelectedResult(_ store: WorkbenchStore, note: String, from sender: Sender, expected: TaskReview? = nil,
                                comments: [ToolrollClient.RevisionComment] = [], request: UUID = UUID()) async -> Bool {
        let feedback = FeedbackNote(note)
        guard !feedback.tooLong, feedback.canSend || !comments.isEmpty,
              comments.isEmpty || expected != nil, store.busyLabel == nil, let client = store.still(sender)?.client else { return false }
        guard let root = store.selectedTaskId, let steps = store.stepCards,
              steps.task.id == root || steps.task.root == root,
              let review = steps.review, expected == nil || review == expected else {
            store.notice = WorkbenchNotice(kind: .refusal, message: "The result changed. Review it before sending feedback.")
            return false
        }
        store.busyLabel = "Sending back…"
        defer { store.busyLabel = nil }
        do {
            let reply = try await client.sendBackResult(taskId: steps.task.id, runId: review.run, source: review.source,
                                                        note: feedback.text, batch: comments.map(\.id), request: request)
            guard store.still(sender) != nil else { return false }
            if expected != nil, sender.chats.taskSendBackNotes[root]?.utf8.elementsEqual(note.utf8) == true {
                sender.chats.taskSendBackNotes[root] = nil
            }
            store.notice = WorkbenchNotice(kind: .info, message: reply)
            await store.refreshAll()
            return store.still(sender) != nil
        } catch {
            guard store.still(sender) != nil else { return false }
            store.notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            return false
        }
    }
}

extension WorkbenchStore {
    public var pendingSendBackPrefill: String? {
        get { review.pendingSendBackPrefill }
        set { review.pendingSendBackPrefill = newValue }
    }

    public var diffResponse: ResultDiffResponse? { review.diffResponse }
    public var liveRunDiff: ResultDiffResponse? { review.liveRunDiff }
    public var selectedDiffPath: String? { review.selectedDiffPath }
    public var selectedDiffFile: ResultDiffFileResponse? { review.selectedDiffFile }
    public var selectedDiffRunId: Int? { review.selectedDiffRunId }
    var diffFileFailed: Bool { review.diffFileFailed }
    public var isShowingLiveRunDiff: Bool { review.isShowingLiveRunDiff(in: self) }
    public var effectiveDiffResponse: ResultDiffResponse? { review.effectiveDiffResponse(in: self) }
    public var availableDiffRuns: [Int] { review.availableDiffRuns(in: self) }
    var diffReviewKey: String? { review.diffReviewKey(in: self) }
    public var chatThreadDiffs: [String: AgentChatGitDiff] { review.chatThreadDiffs }
    public var chatTurnDiffs: [String: AgentChatGitDiff] { review.chatTurnDiffs }
    public var chatDiffScope: DiffScopeMode {
        get { review.chatDiffScope }
        set { review.chatDiffScope = newValue }
    }

    public func activeChatDiff(for threadId: String) -> AgentChatGitDiff { review.activeChatDiff(for: threadId) }
    public func setChatDiffScope(_ scope: DiffScopeMode, threadId: String) async {
        await review.setChatDiffScope(self, scope, threadId: threadId)
    }

    func queueChatReviewComment(threadId: String, comment: InlineDiffComment) {
        review.queueChatReviewComment(chats, threadId: threadId, comment: comment)
    }

    func chatCommentChanged(_ comment: InlineDiffComment, threadId: String) -> Bool {
        review.chatCommentChanged(comment, threadId: threadId)
    }

    public func removeChatReviewComment(threadId: String, id: UUID) {
        review.removeChatReviewComment(chats, threadId: threadId, id: id)
    }

    public func clearChatReviewComments(threadId: String) {
        review.clearChatReviewComments(chats, threadId: threadId)
    }

    public func sendQueuedChatReviewBatch(threadId: String) async {
        await review.sendQueuedChatReviewBatch(self, threadId: threadId)
    }

    public func selectDiffRun(_ runId: Int?) async { await review.selectDiffRun(self, runId) }
    public func queueTaskReviewComment(
        path: String,
        startLine: Int,
        endLine: Int? = nil,
        snippet: String? = nil,
        text: String
    ) {
        review.queueTaskReviewComment(chats, path: path, startLine: startLine, endLine: endLine, snippet: snippet, text: text)
    }

    public func removeTaskReviewComment(id: UUID) { review.removeTaskReviewComment(chats, id: id) }
    public func clearTaskReviewComments() { review.clearTaskReviewComments(chats) }
    func sendQueuedTaskReviewBatch(from sender: Sender, scope: String? = nil, openReview: Bool = true) async {
        await review.sendQueuedTaskReviewBatch(self, from: sender, scope: scope, openReview: openReview)
    }

    func addInlineDiffComment(path: String, line: Int, text: String, from sender: Sender) async {
        await review.addInlineDiffComment(self, path: path, line: line, text: text, from: sender)
    }

    func saveReviewComment(_ comment: InlineDiffComment, from sender: Sender, scope: String?) async -> Bool {
        await review.saveReviewComment(self, comment, from: sender, scope: scope)
    }

    public func selectDiffFile(path: String) async { await review.selectDiffFile(self, path: path) }
    @discardableResult
    func sendBackSelectedResult(note: String, from sender: Sender, expected: TaskReview? = nil,
                                comments: [ToolrollClient.RevisionComment] = [], request: UUID = UUID()) async -> Bool {
        await review.sendBackSelectedResult(self, note: note, from: sender, expected: expected, comments: comments, request: request)
    }
}
