import Foundation
import Observation
import ToolrollCore
import class ToolrollShared.LiveRead
import struct ToolrollShared.LiveRecord
import struct ToolrollShared.StepFinish
import struct ToolrollShared.TaskChat
import struct ToolrollShared.TaskConversation
import enum ToolrollShared.ConversationItem

@MainActor @Observable
final class TaskChatSession {
    struct Arrival {
        let id = UUID()
        let card: String
        let settled: String?
        var focus: String { settled == nil ? card : "task-receipt" }
    }

    var arrival: Arrival?
    var receipt: String?

    func consume(_ id: UUID) {
        if arrival?.id == id { arrival = nil }
    }

    func settlement(_ target: String) -> String? {
        for item in chat.items {
            switch item {
            case .answer(_, _, let id, _, _, _, let by, _, let from) where target == "question:\(id)":
                return from == "person" ? "Already answered by \(by)." : "Already answered using \(by)’s sign-in."
            case .question(_, _, _, "decision", let id, _, _, "closed") where target == "question:\(id)":
                return "Closed without an answer."
            default: break
            }
        }
        return nil
    }

    var chat = TaskChat()
    @ObservationIgnored private var cached: TaskChatTimeline?
    private var revision = 0

    func timeline(_ elsewhere: TaskChat.Elsewhere) -> TaskChatTimeline {
        _ = revision
        if let cached, cached.elsewhere == elsewhere { return cached }
        let next = TaskChatTimeline(chat, elsewhere: elsewhere)
        cached = next
        return next
    }

    func changedPage() {
        cached = nil
        revision &+= 1
    }

    func append(_ records: [LiveRecord]) {
        guard !records.isEmpty else { return }
        var next = chat
        let batch = Array(records.prefix(max(0, TaskChat.tailLimit - next.tail.count)))
        for record in batch { next.append(record) }
        cached?.append(batch)
        chat = next
    }

    var loaded = false
    var unsupported = false
    @ObservationIgnored var wantsRefresh = false
    @ObservationIgnored var wantsEarlier = false
    @ObservationIgnored var resumeTail = false
    @ObservationIgnored var resetNeeded = false
    @ObservationIgnored var pageTask: Task<Void, Never>?
    @ObservationIgnored var tailTask: Task<Void, Never>?
    var readingOlder = false
    var problem: String?
    var olderFailed = false
    var newest: TaskChat?
    @ObservationIgnored var following = true
    @ObservationIgnored var generation = 0
    @ObservationIgnored var retry: Task<Void, Never>?
    @ObservationIgnored var waits = 0
    @ObservationIgnored var cursor: String?
    @ObservationIgnored let pages = LiveRead()
    @ObservationIgnored let lines = LiveRead()

    func take(_ next: TaskChat, reset: Bool = false) {
        generation &+= 1
        retry?.cancel()
        retry = nil
        if !reset && !following && !chat.joins(next) {
            newest = next
            return
        }
        if reset { chat = next } else { chat.take(next) }
        resetNeeded = false
        changedPage()
        olderFailed = false
        loaded = true
        newest = nil
        cursor = chat.live?.cursor
        problem = nil
    }
}

extension WorkbenchStore {
    func askTaskLead(_ row: WorkRow, quote: String? = nil) {
        guard selectedTaskId == row.id else { return }
        guard !chats.leadTab.isSending, !chats.leadTab.isQueued else {
            notice = WorkbenchNotice(kind: .refusal, message: "Wait until your message to the Lead is sent.")
            return
        }
        let link = "(/t/\(row.id))"
        let subject = "About \(row.title) \(link)"
        if chats.leadTab.isEmpty {
            chats.leadTab.text = subject + " — " + (quote ?? "")
        } else if let quote {
            let prefix = chats.leadTab.text == subject + " — " ? "" : subject + "\n"
            chats.leadTab.text += "\n\n" + prefix + quote
        }
        inspectorTab = .lead
        isInspectorVisible = true
    }

    func restoreSteerDraft(_ id: String) {
        guard savesDrafts else { return }
        var draft = chats.taskSteerDrafts[id] ?? ComposerDraft()
        draft.restoreHistory(key: draftHistoryKey("task:" + id))
        chats.taskSteerDrafts[id] = draft
        if !draft.isEmpty && chats.taskSteerRuns[id] == nil { chats.restoredSteer.insert(id) }
    }

    var hasTaskComposer: Bool {
        let row = selectedRow
        guard let id = selectedTaskId, row?.movedToRoadmap == nil,
              stepCards?.movedToRoadmap == nil else { return false }
        if let task = stepCards?.task, task.id != id && task.root != id { return false }
        let overview = taskOverview.flatMap { $0.taskId == id || $0.taskId == stepCards?.task.id ? $0.state : nil }
        let state = stepCards?.task.state ?? overview
        guard state != "done", state != "cancelled", row?.status != .finished else { return false }
        if taskChat.loaded { return chatMessageRun != nil }
        if isLocalSession && loadingResult { return false }
        if let run = stepCards?.liveRun {
            return !endedLiveRuns.contains(run) && stepCards?.liveControls?.canSteer == true
        }
        return stepCards?.review == nil && row?.group != "review" && row?.need?.ask != "review"
    }

    var steerAttempt: Int? {
        taskChat.loaded ? chatMessageRun : stepCards?.liveRun
    }

    func quoteForSteering(_ quote: String, taskId: String) {
        guard selectedTaskId == taskId else { return }
        let draft = chats.taskSteerDrafts[taskId] ?? ComposerDraft()
        chats.taskSteerDrafts[taskId, default: ComposerDraft()].text = draft.text.isEmpty ? quote : draft.text + "\n\n" + quote
        if draft.isEmpty { bindSteerDraft(taskId, to: steerAttempt) }
        composerFocusTick &+= 1
    }

    func useSteerDraft(_ id: String, for run: Int) {
        guard selectedTaskId == id, steerAttempt == run, var draft = chats.taskSteerDrafts[id],
              !draft.isEmpty, !draft.isSending else { return }
        draft.useForAttempt(run)
        chats.taskSteerDrafts[id] = draft
        chats.restoredSteer.remove(id)
        chats.taskSteerRuns[id] = run
    }

    func bindSteerDraft(_ id: String, to run: Int?) {
        if chats.taskSteerDrafts[id]?.isEmpty != false {
            chats.taskSteerRuns[id] = nil
            chats.restoredSteer.remove(id)
        } else if chats.taskSteerRuns[id] == nil && !chats.restoredSteer.contains(id) {
            chats.taskSteerRuns[id] = run
        }
    }

    var chatMessageRun: Int? {
        guard let steps = stepCards, let run = steps.liveRun, steps.liveControls?.canSteer == true,
              !endedLiveRuns.contains(run), taskChat.newest == nil, taskChat.chat.shows(attempt: run) else { return nil }
        return run
    }

    private struct ChatRead {
        let session: TaskChatSession
        let task: String
        let owner: Sender
        let client: ToolrollClient
    }

    private var chatRead: ChatRead? {
        guard let task = selectedTaskId, let client, isLocalSession else { return nil }
        return ChatRead(session: taskChat, task: task, owner: sender, client: client)
    }

    private func current(_ read: ChatRead) -> Bool {
        !Task.isCancelled && taskChat === read.session && selectedTaskId == read.task && still(read.owner)?.client === read.client
    }

    private func page(_ read: ChatRead, before: String? = nil) async throws -> TaskConversation {
        guard current(read) else { throw CancellationError() }
        let page = try await read.client.fetchTaskConversation(taskId: read.task, before: before)
        guard current(read) else { throw CancellationError() }
        return page
    }

    @discardableResult
    func refreshTaskChat(resume: Bool = false) -> Task<Void, Never>? {
        guard let read = chatRead, !taskChat.unsupported else { return nil }
        taskChat.wantsRefresh = true
        if resume { taskChat.resumeTail = true }
        return scheduleChat(read)
    }

    private func scheduleChat(_ read: ChatRead) -> Task<Void, Never> {
        let session = read.session
        let task = session.pages.request { [weak self] in
            guard let self, current(read), !session.unsupported else { return }
            if session.wantsEarlier {
                session.wantsEarlier = false
                await loadEarlier(read)
            }
            guard current(read), session.wantsRefresh, !session.unsupported else { return }
            session.wantsRefresh = false
            await readChat(read, reset: session.resetNeeded)
        }
        session.pageTask = task
        return task
    }

    func setChatFollowing(_ following: Bool) {
        taskChat.following = following
        guard following, let next = taskChat.newest else { return }
        taskChat.take(next)
        refreshTaskChat(resume: true)
    }

    private func readChat(_ read: ChatRead, reset: Bool = false) async {
        let session = read.session
        var paging = false
        do {
            var next = TaskChat(try await page(read))
            let waiting = next.live.map { $0.cursor == nil && !next.hasNoLog($0.run) } ?? false
            if next.older != nil && (waiting || next.items.isEmpty) {
                paging = true
                try await fill(&next, read: read)
                paging = false
                next.showAgain(try await page(read))
            }
            paging = true
            for _ in 0..<4 {
                guard !reset, !session.chat.joins(next), let cursor = next.older else { break }
                guard next.addOlder(try await page(read, before: cursor), before: cursor) else { break }
            }
            guard current(read) else { return }
            let start = reset || session.resumeTail || session.retry != nil || session.chat.live?.run != next.live?.run || session.cursor == nil
            session.take(next, reset: reset)
            guard session.newest == nil else { return }
            session.resumeTail = false
            if let live = session.chat.live, live.cursor == nil, !session.chat.hasNoLog(live.run) {
                later(read)
            } else {
                session.waits = 0
                if start, let live = session.chat.live, live.cursor != nil { followTaskChat(run: live.run) }
            }
        } catch {
            await chatFailure(error, read: read, paging: paging && !reset)
        }
    }

    private func later(_ read: ChatRead) {
        let session = read.session
        guard session.retry == nil else { return }
        let seconds = min(30, 2 << min(session.waits, 4))
        session.waits += 1
        session.retry = Task { [weak self, weak session] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            guard let self, let session, taskChat === session else { return }
            session.retry = nil
            refreshTaskChat(resume: true)
        }
    }

    private func fill(_ chat: inout TaskChat, read: ChatRead) async throws {
        let count = chat.items.count
        for _ in 0..<4 {
            guard chat.items.count == count, let cursor = chat.older else { break }
            guard chat.addOlder(try await page(read, before: cursor), before: cursor) else { break }
        }
    }

    func readOlderChat() async {
        guard let read = chatRead, !taskChat.readingOlder, taskChat.chat.older != nil else { return }
        let session = read.session
        session.readingOlder = true
        session.wantsEarlier = true
        defer { session.readingOlder = false }
        await scheduleChat(read).value
    }

    private func loadEarlier(_ read: ChatRead) async {
        let session = read.session
        if session.resetNeeded {
            await readChat(read, reset: true)
            return
        }
        guard let cursor = session.chat.older else { return }
        let count = session.chat.items.count
        var before = cursor
        do {
            for _ in 0..<4 {
                let older = try await page(read, before: before)
                guard current(read), session.chat.addOlder(older, before: before) else { return }
                session.changedPage()
                session.problem = nil
                session.olderFailed = false
                guard session.chat.items.count == count, let next = session.chat.older else { return }
                before = next
            }
        } catch {
            guard current(read), before == session.chat.older else { return }
            await chatFailure(error, read: read, paging: true)
        }
    }

    @discardableResult
    func followTaskChat(run: Int) -> Task<Void, Never>? {
        guard let read = chatRead, !taskChat.unsupported, taskChat.retry == nil, taskChat.newest == nil,
              taskChat.chat.live?.run == run || stepCards?.liveRun == run else { return nil }
        let task = taskChat.lines.request { [weak self] in
            guard let self, current(read), !taskChat.unsupported, taskChat.retry == nil else { return }
            let session = read.session
            guard session.chat.live?.run == run, session.newest == nil, session.cursor != nil else {
                if session.newest == nil && stepCards?.liveRun == run && !session.chat.hasNoLog(run) { refreshTaskChat(resume: true) }
                return
            }
            let generation = session.generation
            do {
                while let cursor = session.cursor {
                    let tail = try await read.client.fetchTaskTail(run: run, cursor: cursor)
                    guard current(read), session.generation == generation, session.cursor == cursor, session.chat.live?.run == run, session.newest == nil else { return }
                    let window = tail.window
                    if window.ok { acceptMainWindow(tail.runWindow, for: run, cursor: cursor) }
                    guard tail.live, window.ok, window.restarted != true, let next = window.cursor else {
                        refreshTaskChat(resume: window.restarted == true)
                        return
                    }
                    session.append(window.records ?? [])
                    if session.chat.tailIsFull { refreshTaskChat(resume: true); return }
                    session.cursor = next
                    if window.more != true || next == cursor { return }
                }
            } catch {
                guard current(read), session.generation == generation, session.chat.live?.run == run else { return }
                await chatFailure(error, read: read, paging: false)
            }
        }
        read.session.tailTask = task
        return task
    }

    private func chatFailure(_ error: Error, read: ChatRead, paging: Bool) async {
        guard current(read), !(error is CancellationError) else { return }
        switch error {
        case ToolrollClientError.httpStatus(400, _) where paging:
            read.session.resetNeeded = true
            await readChat(read, reset: true)
        case ToolrollClientError.unauthenticated, ToolrollClientError.httpStatus(403, _):
            removeTaskChat(signedOut: true)
        case ToolrollClientError.httpStatus(404, let reason):
            if taskChat.loaded || reason == "task" {
                removeTaskChat(signedOut: false)
            } else {
                taskChat.unsupported = true
                taskChat.retry?.cancel()
                taskChat.retry = nil
            }
        default:
            if !paging, taskChat.chat.live != nil || !taskChat.loaded { later(read) }
            taskChat.olderFailed = paging && taskChat.readingOlder
            taskChat.problem = paging ? "Couldn’t load earlier messages." : "Couldn’t update messages."
        }
    }
}

extension StepCardsResponse {
    var notificationDecision: String? {
        if let question { return "question:\(question.id)" }
        if let recovery {
            let parts = [recovery.kind, recovery.task, String(recovery.run ?? 0), recovery.target ?? "",
                         String(recovery.finding ?? 0), String(recovery.round ?? 0), recovery.digest ?? "", recovery.stamp ?? ""]
            return "recovery:" + parts.joined(separator: ":")
        }
        if let retry { return "retry:\(retry.run):\(retry.digest)" }
        if let review { return "result:\(review.run):\(review.receipt)" }
        if let terms = cards.first(where: { $0.needsYou && $0.terms != nil })?.terms {
            return "plan:\(task.id):\(terms.key.isEmpty ? scopeDigest ?? terms.revision ?? "" : terms.key)"
        }
        return latestRun.map { "run:\($0)" }
    }
}

struct TaskAttention {
    let card: String?
    var review: TaskReview?
    var merge: StepFinish?

    static func resolve(_ steps: StepCardsResponse?, row: WorkRow? = nil, approval: Bool = false) -> Self {
        if steps?.question != nil || (steps == nil && row?.need?.question != nil) { return Self(card: "question-card") }
        if steps?.recovery != nil || (steps?.retry != nil && steps?.failure == nil) { return Self(card: "task-recovery") }
        if steps?.failure != nil || steps?.planStopped != nil { return Self(card: "recovery-card") }
        if steps?.held != nil { return Self(card: "held-card") }
        if approval || steps?.cards.contains(where: { $0.needsYou && $0.terms != nil }) == true {
            return Self(card: "approval-card")
        }
        guard steps?.liveRun == nil else { return Self(card: nil) }
        let pull = steps?.finish.flatMap { $0.step == "merge" ? $0 : nil }
        if let review = steps?.review {
            return Self(card: "review-card", review: review, merge: pull?.run == review.run ? pull : nil)
        }
        if let row, row.status == .needs, row.group != "review", row.need?.ask != "review" {
            return Self(card: "approval-card")
        }
        if let state = steps?.task.state, state != "done" { return Self(card: nil) }
        if let pull, pull.state != "closed", pull.state != "merged" {
            return Self(card: "review-card", merge: pull)
        }
        return Self(card: nil)
    }
}

extension WorkbenchStore {
    func taskAttention(_ row: WorkRow?) -> TaskAttention {
        TaskAttention.resolve(stepCards, row: row, approval: approvalCard != nil)
    }

    func taskDecision(_ row: WorkRow) -> String? {
        taskAttention(row).card
    }

    func arriveAtTask(_ target: String?) {
        guard let row = selectedRow, let steps = stepCards else { return }
        var settled: String?
        if let target, target != steps.notificationDecision {
            settled = taskChat.settlement(target) ?? "This decision is no longer pending."
        }
        taskChat.receipt = settled
        taskChat.arrival = .init(card: taskDecision(row) ?? "chat-bottom", settled: settled)
    }
}

extension WorkbenchStore {
    func showDemoChat(_ steps: StepCardsResponse, now: Date = .now) {
        let id = steps.task.id
        let done = demoWatch == .done
        let ready = demoReview && done
        let run = steps.liveRun ?? steps.latestRun ?? 14
        let status: TaskStatusTone = ready || steps.question != nil ? .needs : done ? .finished : .running
        let title = "Update the handoff branch"
        let word = ready ? "Ready to review" : done ? "Accepted" : steps.question != nil ? "Needs an answer" : "Working"
        let row = WorkRow(id: id, title: title, project: "toolroll", age: "now", status: status, word: word,
                          group: ready ? "review" : "", rank: status == .needs ? 0 : done ? 3 : 1, provider: "claude")
        workRowsResponse = workRowsResponse.withRows([row] + workRowsResponse.rows.filter { $0.id != id })
        if ready {
            stepCards = StepCardsResponse(task: steps.task, latestRun: run, cards: steps.cards,
                                          review: TaskReview(run: run, receipt: "demo", source: "none"))
        }
        func ago(_ seconds: TimeInterval) -> String {
            now.addingTimeInterval(-seconds).ISO8601Format()
        }
        var items: [ConversationItem] = [
            .request(key: "q", at: ago(100), text: "Update the branch and keep the settings consistent.", by: "alex", mine: true, from: "sent"),
            .step(key: "read", at: ago(90), run: run, tool: "read", target: "src/handoff-cli.ts", endedAt: ago(78), ok: true),
            .agent(key: "a", at: ago(70), run: run, text: "I found one setting that changed on both branches.")
        ]
        if let question = steps.question {
            items.append(.question(key: "d", at: ago(65), run: run, ask: "decision", id: question.id, text: question.text, state: "open"))
        } else {
            items.append(.message(key: "m", at: ago(60), text: "Use Session length, like the help pages.", by: "alex", mine: true,
                                  from: "person", receipt: done ? "used" : "received"))
            items.append(.agent(key: "reply", at: ago(50), run: run, text: "I updated both files. I’ll check the branch now."))
            items.append(.step(key: "test", at: ago(done ? 44 : 18), run: run, tool: "command", target: "npm test",
                               endedAt: done ? ago(2) : nil, ok: done ? true : nil, live: done ? nil : "test"))
        }
        if done {
            let files = DemoFixtures.diff(for: id).files
            items.append(.files(key: "files", at: ago(1), run: run, count: files.count, additions: 38, deletions: 6,
                                files: files.map { .init(path: $0.path, additions: $0.added, deletions: $0.removed) }))
            if !ready { items.append(.ended(key: "end", at: ago(0), run: run, role: "builder", outcome: "built", text: "Result accepted")) }
        }
        taskChat.take(TaskChat(.init(task: id, root: id, items: items, agent: .init(provider: "claude", name: "Claude", model: "Opus"),
                                     live: done ? nil : .init(run: run))))
    }
}
