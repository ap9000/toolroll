import Foundation
import ToolrollShared

/// The built-in demo's lead: a sample conversation, and a scripted reply that streams in word by word after a send.
/// Zero network; one book per process.
actor DemoChatBook {
    static let shared = DemoChatBook()

    private var threads: [String: [PhoneChatMessage]] = [:]
    /// The answers still to write, oldest first: the first one runs, the others wait for it.
    private var replies: [String: [(turn: Int, text: String, asked: Int, startedAt: Double)]] = [:]
    private var keys: [String: Int] = [:]
    private var nextId = 100
    private var nextTurn = 1
    /// Demo uploads: what each promised, the bytes so far, and finished attachments' bytes.
    private var uploads: [String: (promise: ChatUploadPromise, data: Data, attachment: PhoneChatAttachment?)] = [:]
    private var uploadKeys: [String: String] = [:]
    private var files: [String: (attachment: PhoneChatAttachment, data: Data)] = [:]
    /// Earlier conversations (New Conversation), newest first: one seeded so the demo's title menu shows Earlier.
    private var pasts: [(conversation: ChatEarlierConversation, endedAt: String, messages: [PhoneChatMessage])] = [DemoChatBook.pastSeed()]
    private var nextPast = 501

    private static func now() -> String { ISO8601DateFormatter().string(from: Date()) }

    private func messages(for key: String) -> [PhoneChatMessage] {
        if let existing = threads[key] { return existing }
        let seeded = key == "lead" ? Self.leadSeed() : []
        threads[key] = seeded
        return seeded
    }

    func read(_ thread: ChatThread) throws -> PhoneChat {
        let key = thread.key
        let conversations = pasts.map(\.conversation)
        let info: PhoneChatThreadInfo
        switch thread {
        case .project(let id): info = PhoneChatThreadInfo(kind: "project", project: id)
        case .lead: info = PhoneChatThreadInfo(kind: "lead")
        case .task(let id): info = PhoneChatThreadInfo(kind: "task", task: id, title: Self.title(of: id))
        case .past(let id):
            guard let past = pasts.first(where: { $0.conversation.id == id }) else {
                throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That conversation isn't available.")
            }
            return PhoneChat(key: key, thread: PhoneChatThreadInfo(kind: "past", title: past.conversation.place ?? "Earlier conversation", id: id, endedAt: past.endedAt),
                             leadName: "Lead", canSend: false, messages: past.messages, conversations: conversations)
        }
        return PhoneChat(key: key, thread: info, leadName: "Lead", canSend: true, busy: replies[key] != nil,
                         messages: messages(for: key), conversations: conversations)
    }

    /// New Conversation: this thread's words move to Earlier (when it has any) and it starts empty.
    func newConversation(_ thread: ChatThread) throws -> ChatNewResult {
        guard !thread.isPast else { throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That conversation has already ended.") }
        let key = thread.key
        guard replies[key] == nil else { throw CompanionRPCError(code: "busy", message: "Wait for the reply to finish, or stop it, then start a new conversation.") }
        let list = messages(for: key)
        threads[key] = []
        guard !list.isEmpty else { return ChatNewResult(past: nil) }
        let id = nextPast
        nextPast += 1
        let first = list.first { $0.role == .operatorRole }?.text ?? "Conversation"
        let place: String? = switch thread {
        case .task(let task): Self.title(of: task)
        case .project(let project): project
        default: nil
        }
        let now = Self.now()
        pasts.insert((ChatEarlierConversation(id: id, title: String(first.prefix(60)), place: place, at: list.last?.createdAt ?? now), now, list), at: 0)
        return ChatNewResult(past: id)
    }

    func send(_ thread: ChatThread, text: String, key idempotencyKey: String, attachments ids: [String] = []) throws -> ChatSendResult {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let id = keys[idempotencyKey] {
            return ChatSendResult(message: id, key: idempotencyKey, replayed: true, delivery: ChatDelivery(state: .saved))
        }
        guard !trimmed.isEmpty || !ids.isEmpty else { throw CompanionRPCError(code: ChatErrorCode.emptyMessage, message: "Write a message first.") }
        let attached = try ids.map { id in
            guard let file = files[id] else { throw CompanionRPCError(code: ChatErrorCode.attachmentNotFound, message: "An attachment isn't here any more. Attach it again.") }
            return file.attachment
        }
        guard trimmed.count <= ChatLimits.maxCharacters else {
            throw CompanionRPCError(code: ChatErrorCode.tooLong, message: "A message is up to 2,000 characters. Nothing was sent.")
        }
        let key = thread.key
        var list = messages(for: key)
        let id = nextId
        nextId += 1
        keys[idempotencyKey] = id
        let delivery = replies[key] == nil ? ChatDelivery(state: .saved)
            : ChatDelivery(state: .waiting, detail: "Waiting for this answer to finish")
        list.append(PhoneChatMessage(id: id, role: .operatorRole, text: trimmed, createdAt: Self.now(), key: idempotencyKey,
                                     delivery: delivery, attachments: attached.filter { $0.kind != "page" }))
        threads[key] = list
        replies[key, default: []].append((nextTurn, Self.reply(to: trimmed, thread: thread, attachments: attached.filter { $0.kind != "page" }),
                                          id, Date().timeIntervalSince1970 * 1000))
        nextTurn += 1
        return ChatSendResult(message: id, key: idempotencyKey, delivery: delivery)
    }

    /// The reply waiting to stream on this thread, if any.
    func pendingReply(_ key: String) -> (turn: Int, text: String, startedAt: Double)? {
        replies[key]?.first.map { ($0.turn, $0.text, $0.startedAt) }
    }

    /// The scripted reply finished: it joins the conversation, the asking message reads as answered, and the next one
    /// waiting starts.
    func finishReply(_ key: String) {
        guard var queue = replies[key], let reply = queue.first else { return }
        let now = Date().timeIntervalSince1970 * 1000
        queue.removeFirst()
        if !queue.isEmpty { queue[0].startedAt = now }
        replies[key] = queue.isEmpty ? nil : queue
        var list = messages(for: key)
        list = list.map { message in
            guard message.id == reply.asked || message.id == queue.first?.asked else { return message }
            return PhoneChatMessage(id: message.id, role: message.role, text: message.text, createdAt: message.createdAt, key: message.key,
                                    delivery: ChatDelivery(state: message.id == reply.asked ? .answered : .saved), attachments: message.attachments)
        }
        list.append(PhoneChatMessage(id: nextId, role: .assistant, text: reply.text, createdAt: Self.now(),
                                     work: ChatWork(ms: now - reply.startedAt, parts: Self.workScript(reply.turn).last ?? [])))
        nextId += 1
        threads[key] = list
    }

    #if DEBUG
    /// `--lead-long-answer`, for screenshots and journeys: slower steps, and one that doesn't work.
    static let longAnswer = ProcessInfo.processInfo.arguments.contains("--lead-long-answer")
    #else
    static let longAnswer = false
    #endif

    /// The rows of a scripted answer after each of its steps, as the Mac would word them.
    static func workScript(_ turn: Int) -> [[LeadWorkPart]] {
        let said = LeadWorkPart.say(id: "s1", text: "I'll check what's open against what has shipped since.")
        let read = LeadWorkPart.work(id: "w1", summary: "Read 2 tasks", calls: [
            LeadWorkCall(id: "\(turn):1:0", label: "Read “Make the refresh cookie strict”", found: "plan waiting", state: "succeeded"),
            LeadWorkCall(id: "\(turn):1:1", label: "Read “Fix flaky checkout test”", found: "ready to check", state: "succeeded"),
        ])
        let next = LeadWorkPart.say(id: "s2", text: "Both are current. Next I'm catching up on what changed since.")
        var checks = [LeadWorkCall(id: "\(turn):2:0", label: "Caught up on what changed", state: "succeeded")]
        if longAnswer {
            checks.append(LeadWorkCall(id: "\(turn):2:1", label: "Had trouble reading a task", state: "failed",
                                       reason: "That task isn't available in your projects."))
        }
        return [[], [said], [said, read, next], [said, read, next, .work(id: "w2", summary: "Caught up on what changed", calls: checks)]]
    }

    private static func title(of task: String) -> String {
        (try? CompanionDemoFixtures.workRows())?.rows.first { $0.id == task }?.title ?? task
    }

    // MARK: Demo uploads

    func uploadBegin(_ promise: ChatUploadPromise) throws -> ChatUploadState {
        if let existing = uploadKeys[promise.idempotencyKey], let upload = uploads[existing] {
            guard upload.promise == promise else { throw CompanionRPCError(code: ChatErrorCode.keyConflict, message: "This upload was started with a different file.") }
            return ChatUploadState(uploadId: existing, partBytes: ChatAttachmentLimits.partBytes, received: upload.data.count, attachment: upload.attachment)
        }
        let id = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
        uploadKeys[promise.idempotencyKey] = id
        uploads[id] = (promise, Data(), nil)
        return ChatUploadState(uploadId: id, partBytes: ChatAttachmentLimits.partBytes, received: 0)
    }

    func uploadPart(_ uploadId: String, offset: Int, data: Data) throws -> ChatUploadPartResult {
        guard var upload = uploads[uploadId] else { throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That upload isn't here any more.") }
        guard offset == upload.data.count else { throw CompanionRPCError(code: ChatErrorCode.wrongOffset, message: "Continue from \(upload.data.count).") }
        upload.data.append(data)
        uploads[uploadId] = upload
        return ChatUploadPartResult(received: upload.data.count)
    }

    func uploadFinish(_ uploadId: String) throws -> ChatUploadFinishResult {
        guard var upload = uploads[uploadId] else { throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That upload isn't here any more.") }
        if let done = upload.attachment { return ChatUploadFinishResult(attachment: done) }
        guard ChatAttachmentHash.sha256(upload.data) == upload.promise.sha256 else {
            uploads[uploadId] = nil
            throw CompanionRPCError(code: ChatErrorCode.hashMismatch, message: "The file didn't arrive intact. Attach it again.")
        }
        let attachment = PhoneChatAttachment(id: uploadId, kind: upload.promise.kind, mime: upload.promise.mime, bytes: upload.data.count,
                                             sha256: upload.promise.sha256, filename: upload.promise.filename)
        upload.attachment = attachment
        uploads[uploadId] = upload
        files[uploadId] = (attachment, upload.data)
        return ChatUploadFinishResult(attachment: attachment)
    }

    func uploadCancel(_ uploadId: String) {
        uploads[uploadId] = nil
        files[uploadId] = nil
    }

    func attachmentPiece(_ id: String, offset: Int) throws -> ChatAttachmentPiece {
        guard let file = files[id] else { throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That attachment isn't available.") }
        let end = min(file.data.count, offset + ChatAttachmentLimits.pieceBytes)
        let piece = offset < end ? file.data.subdata(in: offset..<end) : Data()
        return ChatAttachmentPiece(sha256: file.attachment.sha256, bytes: file.data.count, mime: file.attachment.mime, offset: offset,
                                   length: piece.count, data: piece.base64EncodedString())
    }

    private static func reply(to text: String, thread: ChatThread, attachments: [PhoneChatAttachment] = []) -> String {
        if !attachments.isEmpty {
            let photos = attachments.filter(\.isImage).count, others = attachments.count - photos
            let what = [photos == 0 ? nil : "\(photos) photo\(photos == 1 ? "" : "s")", others == 0 ? nil : "\(others) file\(others == 1 ? "" : "s")"].compactMap { $0 }.joined(separator: " and ")
            return "Got your \(what). This is the demo, so I can't really look at them. On your Mac I'd read them with your message and answer here, proposing any change as a card for you to confirm."
        }
        switch thread {
        case .task(let id):
            return "This is the demo, so my answer is scripted. On your Mac I'd read **\(title(of: id))** first, then answer here and propose any change as a card for you to confirm."
        case .lead, .project, .past:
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

    private static func pastSeed() -> (conversation: ChatEarlierConversation, endedAt: String, messages: [PhoneChatMessage]) {
        let asked = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-90_000))
        let ended = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-86_400))
        let messages = [
            PhoneChatMessage(id: 401, role: .operatorRole, text: "Plan the release notes for 0.9.177", createdAt: asked, delivery: ChatDelivery(state: .answered)),
            PhoneChatMessage(id: 402, role: .assistant, text: "Here's the outline:\n\n1. Commands in Search.\n2. A Settings window on the Mac.\n3. A plainer Mac palette.\n\nI kept fixes to one line each.",
                             createdAt: asked, activity: "Read 3 tasks"),
        ]
        return (ChatEarlierConversation(id: 401, title: "Plan the release notes for 0.9.177", at: asked), ended, messages)
    }

    private static func leadSeed() -> [PhoneChatMessage] {
        let earlier = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3_600))
        let later = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3_540))
        return [
            PhoneChatMessage(id: 1, role: .operatorRole, text: "What needs me this morning?", createdAt: earlier,
                             delivery: ChatDelivery(state: .answered)),
            PhoneChatMessage(
                id: 2, role: .assistant,
                text: "Two things need you:\n\n- **Make the refresh cookie strict** has a plan waiting for your approval.\n- **Fix flaky checkout test** is ready for review.\n\nI drafted a follow-up task for the retry budget:",
                createdAt: later, activity: "Read 4 tasks",
                work: ChatWork(ms: 14_200, parts: [
                    .say(id: "s1", text: "I'll look at what finished overnight and what's waiting."),
                    .work(id: "w1", summary: "Read 2 tasks, checked the queue", calls: [
                        LeadWorkCall(id: "seed-1:0", label: "Read “Make the refresh cookie strict”", found: "plan waiting", state: "succeeded"),
                        LeadWorkCall(id: "seed-1:1", label: "Read “Fix flaky checkout test”", found: "ready to check", state: "succeeded"),
                        LeadWorkCall(id: "seed-1:2", label: "Checked the queue", found: "1 running", state: "succeeded"),
                    ]),
                ]),
                cards: [
                    PhoneChatCard(id: 10, kind: "action", label: "Approve work: Make the refresh cookie strict", state: "pending",
                                  lines: ["Set SameSite=Strict and Secure on the refresh cookie, and rotate it on every refresh.",
                                          "Not in scope: the access token's lifetime.", "Agent: Claude Opus 5.5 · standard permissions · up to $4.00"],
                                  task: "t-auth-refresh", approval: .approve(task: "t-auth-refresh", digest: "7a4e91c0b2f3d5e6a7b8c9d0e1f2a3b4")),
                    PhoneChatCard(id: 9, kind: "task", label: "New task", state: "pending",
                                  lines: ["Add a retry budget to the payments client", "project: payments-api", "deliverable: branch"],
                                  canConfirm: true, actionLabel: "Create task"),
                ]
            ),
            PhoneChatMessage(id: 3, role: .operatorRole, text: "Stop the live-output build for now, I want to look at it first.", createdAt: later,
                             delivery: ChatDelivery(state: .answered)),
            PhoneChatMessage(
                id: 4, role: .assistant,
                text: "**Show live output for a running build** is still running attempt #812. I can stop it, and resume it later from its saved work:",
                createdAt: later, activity: "Read 1 task",
                work: ChatWork(ms: 4_100, parts: [
                    .work(id: "w1", summary: "Read “Show live output for a running build”", calls: [
                        LeadWorkCall(id: "seed-2:0", label: "Read “Show live output for a running build”", state: "succeeded"),
                    ]),
                ]),
                cards: [
                    PhoneChatCard(id: 11, kind: "task_action", label: "Stop task", state: "pending",
                                  lines: ["Show live output for a running build", "Stops when the agent confirms. Its work is kept, and other tasks keep running."],
                                  task: "t-live-watch", canConfirm: true, actionLabel: "Stop task"),
                ]
            ),
            PhoneChatMessage(id: 5, role: .assistant, text: "**Tidy the footer links** finished. Its checks passed, and nothing else was waiting on it.",
                             createdAt: later, work: ChatWork(ms: 0, fold: "“Tidy the footer links” finished"), automatic: true),
        ]
    }
}

extension DemoCompanionSource {
    public func chatRead(thread: ChatThread) async throws -> PhoneChat {
        try await Task.sleep(for: .milliseconds(150))
        return try await DemoChatBook.shared.read(thread)
    }

    public func chatNew(thread: ChatThread) async throws -> ChatNewResult {
        try await Task.sleep(for: .milliseconds(120))
        return try await DemoChatBook.shared.newConversation(thread)
    }

    /// The demo has one shared lead and offers to add another over its two sample projects.
    public func teamLeads() async throws -> TeamLeadsRead {
        TeamLeadsRead(leads: [.init(id: "demo-lead", name: "Release lead", projects: ["payments-api"])], canCreate: true,
                      projects: [.init(id: "p0000000000000001", name: "payments-api"), .init(id: "p0000000000000002", name: "web-console")])
    }

    public func createTeamLead(name: String, projects: [String], idempotencyKey: String) async throws -> TeamLeadCreated {
        try await Task.sleep(for: .milliseconds(200))
        return TeamLeadCreated(leadId: "demo-\(idempotencyKey.prefix(8))", said: "Lead created.")
    }

    public func chatSend(thread: ChatThread, text: String, idempotencyKey: String) async throws -> ChatSendResult {
        try await Task.sleep(for: .milliseconds(250))
        return try await DemoChatBook.shared.send(thread, text: text, key: idempotencyKey)
    }

    public func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String) async throws -> ChatSendResult {
        try await Task.sleep(for: .milliseconds(250))
        return try await DemoChatBook.shared.send(thread, text: text, key: idempotencyKey, attachments: attachments)
    }

    public func chatUploadBegin(_ promise: ChatUploadPromise) async throws -> ChatUploadState {
        try await Task.sleep(for: .milliseconds(80))
        return try await DemoChatBook.shared.uploadBegin(promise)
    }

    public func chatUploadPart(uploadId: String, offset: Int, data: Data) async throws -> ChatUploadPartResult {
        // Paced like a slow link, so the demo shows upload progress.
        try await Task.sleep(for: .milliseconds(120))
        return try await DemoChatBook.shared.uploadPart(uploadId, offset: offset, data: data)
    }

    public func chatUploadFinish(uploadId: String) async throws -> ChatUploadFinishResult {
        try await Task.sleep(for: .milliseconds(80))
        return try await DemoChatBook.shared.uploadFinish(uploadId)
    }

    public func chatUploadCancel(uploadId: String) async throws {
        await DemoChatBook.shared.uploadCancel(uploadId)
    }

    public func chatAttachmentRead(id: String, offset: Int, variant: ChatAttachmentVariant) async throws -> ChatAttachmentPiece {
        try await DemoChatBook.shared.attachmentPiece(id, offset: offset)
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
                let script = DemoChatBook.workScript(reply.turn)
                func turn(_ phase: String, text: String = "", parts: [LeadWorkPart], now: String?, done: Bool = false) -> ChatWatchRecord {
                    seq += 1
                    return .turn(ChatTurnSnapshot(thread: key, turn: reply.turn, seq: seq, phase: phase, text: text,
                                                  work: ChatWork(parts: parts, now: now), startedAt: reply.startedAt, done: done, ok: done))
                }
                for (parts, now) in zip(script, ["Thinking", "Reading 2 tasks", "Catching up on what changed"]) {
                    continuation.yield(turn("working", parts: parts, now: now))
                    // Under the five seconds without news after which the conversation opens a new watch.
                    try? await Task.sleep(for: .milliseconds(DemoChatBook.longAnswer ? 4_500 : 1_400))
                }
                let work = script.last ?? []
                let words = reply.text.split(separator: " ", omittingEmptySubsequences: false)
                var shown = 0
                while shown < words.count, !Task.isCancelled {
                    shown = min(words.count, shown + 3)
                    // The words travel once, as the record's own text.
                    continuation.yield(turn("writing", text: words.prefix(shown).joined(separator: " "), parts: work + [.say(id: "s3", text: "")], now: nil))
                    try? await Task.sleep(for: .milliseconds(90))
                }
                guard !Task.isCancelled else { break }
                await DemoChatBook.shared.finishReply(key)
                continuation.yield(turn("closed", parts: work + [.say(id: "s3", text: reply.text)], now: nil, done: true))
                seq += 1
                continuation.yield(.changed(thread: key, seq: seq))
            }
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }
}
