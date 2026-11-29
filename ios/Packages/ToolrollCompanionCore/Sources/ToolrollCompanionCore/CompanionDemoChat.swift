import Foundation

/// The built-in demo's lead: a sample conversation, and a scripted reply that streams in word by word after a send.
/// Zero network; one book per process.
actor DemoChatBook {
    static let shared = DemoChatBook()

    private var threads: [String: [PhoneChatMessage]] = [:]
    private var replies: [String: (turn: Int, text: String, asked: Int)] = [:]
    private var keys: [String: Int] = [:]
    private var nextId = 100
    private var nextTurn = 1

    private static func now() -> String { ISO8601DateFormatter().string(from: Date()) }

    private func messages(for key: String) -> [PhoneChatMessage] {
        if let existing = threads[key] { return existing }
        let seeded = key == "lead" ? Self.leadSeed() : []
        threads[key] = seeded
        return seeded
    }

    func read(_ thread: ChatThread) -> PhoneChat {
        let key = thread.key
        let info: PhoneChatThreadInfo = switch thread {
        case .lead: PhoneChatThreadInfo(kind: "lead")
        case .task(let id): PhoneChatThreadInfo(kind: "task", task: id, title: Self.title(of: id))
        }
        return PhoneChat(key: key, thread: info, leadName: "Lead", canSend: true, busy: replies[key] != nil,
                         messages: messages(for: key))
    }

    func send(_ thread: ChatThread, text: String, key idempotencyKey: String) throws -> ChatSendResult {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let id = keys[idempotencyKey] {
            return ChatSendResult(message: id, key: idempotencyKey, replayed: true, delivery: ChatDelivery(state: .saved))
        }
        guard !trimmed.isEmpty else { throw CompanionRPCError(code: ChatErrorCode.emptyMessage, message: "Write a message first.") }
        guard trimmed.count <= ChatLimits.maxCharacters else {
            throw CompanionRPCError(code: ChatErrorCode.tooLong, message: "A message is up to 2,000 characters. Nothing was sent.")
        }
        let key = thread.key
        var list = messages(for: key)
        let id = nextId
        nextId += 1
        keys[idempotencyKey] = id
        list.append(PhoneChatMessage(id: id, role: .operatorRole, text: trimmed, createdAt: Self.now(), key: idempotencyKey,
                                     delivery: ChatDelivery(state: .saved)))
        threads[key] = list
        replies[key] = (nextTurn, Self.reply(to: trimmed, thread: thread), id)
        nextTurn += 1
        return ChatSendResult(message: id, key: idempotencyKey, delivery: ChatDelivery(state: .saved))
    }

    /// The reply waiting to stream on this thread, if any.
    func pendingReply(_ key: String) -> (turn: Int, text: String)? {
        replies[key].map { ($0.turn, $0.text) }
    }

    /// The scripted reply finished: it joins the conversation and the asking message reads as answered.
    func finishReply(_ key: String) {
        guard let reply = replies.removeValue(forKey: key) else { return }
        var list = messages(for: key)
        list = list.map { message in
            guard message.id == reply.asked else { return message }
            return PhoneChatMessage(id: message.id, role: message.role, text: message.text, createdAt: message.createdAt,
                                    key: message.key, delivery: ChatDelivery(state: .answered))
        }
        list.append(PhoneChatMessage(id: nextId, role: .assistant, text: reply.text, createdAt: Self.now(), activity: "Read 2 tasks"))
        nextId += 1
        threads[key] = list
    }

    private static func title(of task: String) -> String {
        (try? CompanionDemoFixtures.workRows())?.rows.first { $0.id == task }?.title ?? task
    }

    private static func reply(to text: String, thread: ChatThread) -> String {
        switch thread {
        case .task(let id):
            return "This is the demo, so my answer is scripted. On your Mac I'd read **\(title(of: id))** first, then answer here and propose any change as a card for you to confirm."
        case .lead:
            return """
            This is the demo, so my answer is scripted. Here's what I'd check first:

            1. The plan waiting for your approval.
            2. The result ready for review.

            ```
            toolroll status --json
            ```

            Anything I change comes to you as a card first.
            """
        }
    }

    private static func leadSeed() -> [PhoneChatMessage] {
        let earlier = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3_600))
        let later = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3_540))
        return [
            PhoneChatMessage(id: 1, role: .operatorRole, text: "What needs me this morning?", createdAt: earlier,
                             delivery: ChatDelivery(state: .answered)),
            PhoneChatMessage(
                id: 2, role: .assistant,
                text: "Two things need you:\n\n- **Rate-limit the login endpoint** has a plan waiting for your approval.\n- **Fix flaky checkout test** is ready for review.\n\nI drafted a follow-up task for the retry budget:",
                createdAt: later, activity: "Read 4 tasks",
                cards: [PhoneChatCard(id: 9, kind: "task", label: "New task", state: "pending",
                                      lines: ["Add a retry budget to the payments client", "project: payments-api", "deliverable: branch"])]
            ),
        ]
    }
}

extension DemoCompanionSource {
    public func chatRead(thread: ChatThread) async throws -> PhoneChat {
        try await Task.sleep(for: .milliseconds(150))
        return await DemoChatBook.shared.read(thread)
    }

    public func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult {
        try await Task.sleep(for: .milliseconds(250))
        return try await DemoChatBook.shared.send(thread, text: text, key: idempotencyKey)
    }

    /// Streams a waiting scripted reply word by word (`turn` records), then `changed` once it is in the conversation.
    public func watchChat(thread: ChatThread) async throws -> AsyncThrowingStream<ChatWatchRecord, Error> {
        let key = thread.key
        let (stream, continuation) = AsyncThrowingStream<ChatWatchRecord, Error>.makeStream()
        let task = Task {
            var seq = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
                guard let reply = await DemoChatBook.shared.pendingReply(key) else { continue }
                let tools = [ChatTool(label: "Reading your tasks", state: "succeeded")]
                seq += 1
                continuation.yield(.turn(ChatTurnSnapshot(thread: key, turn: reply.turn, seq: seq, phase: "working",
                                                          status: "Thinking…", steps: [ChatStep(tools: tools)])))
                try? await Task.sleep(for: .milliseconds(700))
                let words = reply.text.split(separator: " ", omittingEmptySubsequences: false)
                var shown = 0
                while shown < words.count, !Task.isCancelled {
                    shown = min(words.count, shown + 3)
                    seq += 1
                    continuation.yield(.turn(ChatTurnSnapshot(thread: key, turn: reply.turn, seq: seq, phase: "writing",
                                                              status: "Writing…", text: words.prefix(shown).joined(separator: " "),
                                                              steps: [ChatStep(tools: tools)])))
                    try? await Task.sleep(for: .milliseconds(90))
                }
                await DemoChatBook.shared.finishReply(key)
                seq += 1
                continuation.yield(.turn(ChatTurnSnapshot(thread: key, turn: reply.turn, seq: seq, phase: "closed",
                                                          text: reply.text, steps: [ChatStep(tools: tools)], done: true, ok: true)))
                seq += 1
                continuation.yield(.changed(thread: key, seq: seq))
            }
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }
}
