import Foundation
import ToolrollShared

/// The built-in demo's lead: a sample conversation, and a scripted reply that streams in word by word after a send.
/// Zero network; one book per process.
actor DemoChatBook {
    static let shared = DemoChatBook()
    private var advicePending = true

    func inbox() throws -> AdviceInbox {
        let sample = #"{"result":[{"id":"62a27bdb-d32f-4bbf-9e16-a94ea65ab470","source":{"name":"Lead"},"destination":{"name":"Design","roomTitle":"Booking experience"},"requestedBy":"Alex","purpose":"review","audienceNote":"Shared with thread members.","projectIds":["Bookings"],"brief":{"objective":"Can an agent compare offers and see the payout before accepting a booking?","currentState":"Shortlist ready for review.","acceptance":["Show the net payout before confirmation."],"constraints":["Keep the talent roster private."],"refs":["booking/checkout"]}}]}"#
        return try JSONDecoder().decode(AdviceInbox.self, from: Data((advicePending ? sample : #"{"result":[]}"#).utf8))
    }

    func decide(_ id: String) throws {
        guard try inbox().result.first?.id == id else { throw URLError(.badServerResponse) }
        advicePending = false
    }

    private var threads: [String: [PhoneChatMessage]] = [:]
    /// The answers still to write, oldest first: the first one runs, the others wait for it.
    private var replies: [String: [(turn: Int, text: String, asked: Int, startedAt: Double)]] = [:]
    /// Messages sent while a reply is running that will join at the next step boundary.
    private var pendingJoins: [String: [(id: Int, text: String)]] = [:]
    /// Parts already shown for the running reply on each thread, so Stop keeps what was shown.
    private var activeParts: [String: [LeadWorkPart]] = [:]
    private var stoppedTurns: Set<Int> = []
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
        let waiting = (pendingJoins[key] ?? []).map(\.id) + (replies[key]?.dropFirst().map(\.asked) ?? [])
        return PhoneChat(key: key, thread: info, leadName: "Lead", canSend: true, busy: replies[key] != nil,
                         messages: messages(for: key), waiting: waiting.isEmpty ? nil : waiting, conversations: conversations)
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

    func send(_ thread: ChatThread, text: String, key idempotencyKey: String, attachments ids: [String] = [], setup: JobSetup? = nil, crew: LeadMessageCrew? = nil) throws -> ChatSendResult {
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
        let shownAttachments = attached.filter { $0.kind != "page" }
        let busy = replies[key] != nil
        let joinsCurrent = busy && shownAttachments.isEmpty
        let delivery: ChatDelivery
        if !busy {
            delivery = ChatDelivery(state: .saved)
        } else if joinsCurrent {
            delivery = ChatDelivery(state: .waiting, detail: "Will be read next")
        } else {
            delivery = ChatDelivery(state: .waiting, detail: "Waiting for this answer (has files)")
        }
        list.append(PhoneChatMessage(id: id, role: .operatorRole, text: trimmed, createdAt: Self.now(), key: idempotencyKey,
                                     delivery: delivery, attachments: shownAttachments, setup: setup?.chosen == nil ? nil : setup, crew: crew))
        threads[key] = list
        if joinsCurrent {
            pendingJoins[key, default: []].append((id: id, text: trimmed))
        } else {
            replies[key, default: []].append((nextTurn, Self.reply(to: trimmed, thread: thread, attachments: shownAttachments),
                                              id, Date().timeIntervalSince1970 * 1000))
            nextTurn += 1
        }
        return ChatSendResult(message: id, key: idempotencyKey, delivery: delivery)
    }

    /// The reply waiting to stream on this thread, if any.
    func pendingReply(_ key: String) -> (turn: Int, text: String, startedAt: Double)? {
        replies[key]?.first.map { ($0.turn, $0.text, $0.startedAt) }
    }

    func recordActiveParts(_ key: String, turn: Int, parts: [LeadWorkPart]) {
        guard replies[key]?.first?.turn == turn else { return }
        activeParts[key] = parts
    }

    func isStopped(_ turn: Int) -> Bool {
        stoppedTurns.contains(turn)
    }

    #if DEBUG
    func holds(step: Int, _ key: String) -> Bool {
        let cues = DemoCue.count
        // A waiting message joins when its step ends, so after the cue it can't hold that step any longer.
        return cues < Self.heldSteps && (step == cues + 1 || cues == 0 && pendingJoins[key]?.isEmpty == false)
    }
    #else
    func holds(step: Int, _ key: String) -> Bool { false }
    #endif

    /// Takes any waiting joinable messages at a step boundary and marks them answered by the running turn.
    func takeJoins(_ key: String, turn: Int) -> [(id: Int, text: String)] {
        guard replies[key]?.first?.turn == turn, !stoppedTurns.contains(turn) else { return [] }
        let taken = pendingJoins.removeValue(forKey: key) ?? []
        guard !taken.isEmpty else { return [] }
        let takenIDs = Set(taken.map(\.id))
        var list = messages(for: key)
        list = list.map { message in
            guard takenIDs.contains(message.id) else { return message }
            return PhoneChatMessage(id: message.id, role: message.role, text: message.text, createdAt: message.createdAt, key: message.key,
                                    delivery: ChatDelivery(state: .answered), attachments: message.attachments, setup: message.setup, crew: message.crew)
        }
        threads[key] = list
        return taken
    }

    /// Removes a message still waiting to join the running scripted reply.
    func removeWaiting(_ thread: ChatThread, message: Int) -> Bool {
        let key = thread.key
        guard pendingJoins[key]?.contains(where: { $0.id == message }) == true else { return false }
        pendingJoins[key]?.removeAll { $0.id == message }
        threads[key]?.removeAll { $0.id == message }
        return true
    }

    /// Stops the running scripted reply, keeping every work row and sentence already shown followed by the stopped notice.
    func stop(_ thread: ChatThread, turn: Int) -> Bool {
        let key = thread.key
        guard var queue = replies[key], let reply = queue.first, reply.turn == turn else { return false }
        stoppedTurns.insert(turn)
        let now = Date().timeIntervalSince1970 * 1000
        let keptParts = activeParts.removeValue(forKey: key) ?? []
        queue.removeFirst()
        let remainingJoins = pendingJoins.removeValue(forKey: key) ?? []
        for waiting in remainingJoins {
            queue.append((nextTurn, Self.reply(to: waiting.text, thread: thread), waiting.id, now))
            nextTurn += 1
        }
        if !queue.isEmpty { queue[0].startedAt = now }
        replies[key] = queue.isEmpty ? nil : queue
        var list = messages(for: key)
        list = list.map { message in
            guard message.id == reply.asked || message.id == queue.first?.asked else { return message }
            return PhoneChatMessage(id: message.id, role: message.role, text: message.text, createdAt: message.createdAt, key: message.key,
                                    delivery: ChatDelivery(state: message.id == reply.asked ? .answered : .saved), attachments: message.attachments, setup: message.setup, crew: message.crew)
        }
        list.append(PhoneChatMessage(id: nextId, role: .assistant, text: ChatReplyWords.stoppedNotice, createdAt: Self.now(),
                                     work: ChatWork(ms: max(1_000, now - reply.startedAt), parts: keptParts)))
        nextId += 1
        threads[key] = list
        return true
    }

    /// The scripted reply finished: it joins the conversation, the asking message reads as answered, and the next one
    /// waiting starts.
    func finishReply(_ key: String, turn: Int, parts: [LeadWorkPart]) {
        guard !stoppedTurns.contains(turn), var queue = replies[key], let reply = queue.first, reply.turn == turn else { return }
        let now = Date().timeIntervalSince1970 * 1000
        activeParts.removeValue(forKey: key)
        queue.removeFirst()
        if !queue.isEmpty { queue[0].startedAt = now }
        replies[key] = queue.isEmpty ? nil : queue
        var list = messages(for: key)
        list = list.map { message in
            guard message.id == reply.asked || message.id == queue.first?.asked else { return message }
            return PhoneChatMessage(id: message.id, role: message.role, text: message.text, createdAt: message.createdAt, key: message.key,
                                    delivery: ChatDelivery(state: message.id == reply.asked ? .answered : .saved), attachments: message.attachments, setup: message.setup, crew: message.crew)
        }
        let drafted = list.first { $0.id == reply.asked }?.setup?.planning == "dynamic"
        list.append(PhoneChatMessage(id: nextId, role: .assistant, text: reply.text, createdAt: Self.now(),
                                     work: ChatWork(ms: now - reply.startedAt, parts: parts),
                                     cards: drafted ? [PhoneChatCard(id: DemoProposal.id, kind: "action", label: DemoProposal.title, state: "pending",
                                                                     workflow: true, workflowDraft: DemoProposal().summary)] : []))
        nextId += 1
        threads[key] = list
    }

    #if DEBUG
    /// `--lead-long-answer`, for screenshots and journeys: slower steps, and one that doesn't work.
    static let longAnswer = ProcessInfo.processInfo.arguments.contains("--lead-long-answer")
    /// `--lead-hold-answer`, for journeys: the answer stays on its first step until it is stopped.
    static let holdAnswer = ProcessInfo.processInfo.arguments.contains("--lead-hold-answer")
    /// `--lead-hold-steps`, for journeys: "Reading 2 tasks", and a step a message waits in, last until the test's cue.
    /// `--lead-hold-steps-after` holds the step after the cue too.
    static let heldSteps = ProcessInfo.processInfo.arguments.contains("--lead-hold-steps-after") ? 2
        : ProcessInfo.processInfo.arguments.contains("--lead-hold-steps") ? 1 : 0
    #else
    static let longAnswer = false
    static let holdAnswer = false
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

    func settleQuestion(_ decision: Int) {
        guard decision == SharedDemoFixtures.question.decision, let messages = threads["lead"] else { return }
        threads["lead"] = messages.map { message in
            guard let card = message.cards.first, card.taskNeed?.decision == decision, message.cards.count == 1 else { return message }
            let settled = PhoneChatCard(id: card.id, kind: card.kind, label: card.label, state: card.state,
                                        task: card.task, taskHeadline: "Building")
            return PhoneChatMessage(id: message.id, role: message.role, text: message.text, createdAt: message.createdAt, cards: [settled])
        }
    }

    #if DEBUG
    func confirm(_ card: Int) {
        if card == CrewSample.card { threads["lead"] = Self.crewSeed(on: true) }
    }

    func answers(for task: String) -> [LeadAnswered] {
        messages(for: "lead").flatMap(\.cards).compactMap { card in
            guard let sent = card.sent, sent.task == task, sent.answer != nil else { return nil }
            return LeadAnswered(card: card.id, sent: sent)
        }
    }

    func change(_ card: Int, to words: String) throws {
        let saved = messages(for: "lead")
        guard saved.flatMap(\.cards).contains(where: { $0.id == card && $0.sent?.answer?.change == true })
        else { throw URLError(.badServerResponse) }
        threads["lead"] = saved.map { message in
            PhoneChatMessage(id: message.id, role: message.role, text: message.text, createdAt: message.createdAt, delivery: message.delivery, cards: message.cards.map { one in
                guard one.id == card, let sent = one.sent else { return one }
                return PhoneChatCard(id: one.id, kind: one.kind, label: one.label, state: one.state, task: one.task, sent: CrewSample.changed(sent, to: words))
            })
        }
    }

    private static func crewSeed(on: Bool) -> [PhoneChatMessage] {
        if ProcessInfo.processInfo.arguments.contains("crew-line") {
            let lines = CrewSample.changes.map { PhoneChatCard(id: $0.id, kind: "action", label: "Crew chat", state: "confirmed", said: $0.said, task: $0.crew.task, crew: $0.crew, sent: $0.sent) }
            return [PhoneChatMessage(id: 55, role: .operatorRole, text: CrewSample.question, createdAt: CrewSample.asked, delivery: ChatDelivery(state: .answered)),
                    PhoneChatMessage(id: 56, role: .assistant, text: CrewSample.answer, createdAt: CrewSample.answered, cards: lines)]
        }
        if ProcessInfo.processInfo.arguments.contains("crew-answers") {
            let answers = CrewSample.answers(running: CompanionDemoFixtures.runningTask, review: CompanionDemoFixtures.reviewTask).map { PhoneChatCard(id: $0.card, kind: "steer", label: "Message the build", state: "confirmed", task: $0.sent.task, sent: $0.sent) }
            return [PhoneChatMessage(id: 55, role: .operatorRole, text: CrewSample.question, createdAt: CrewSample.asked, delivery: ChatDelivery(state: .answered)),
                    PhoneChatMessage(id: 56, role: .assistant, text: CrewSample.answer, createdAt: CrewSample.answered, cards: answers)]
        }
        let card = PhoneChatCard(id: CrewSample.card, kind: "action", label: CrewSample.title, state: on ? "confirmed" : "pending",
                                 lines: CrewSample.lines, said: on ? "Crew chat is on." : nil, canConfirm: !on, actionLabel: on ? nil : "Turn on",
                                 setup: CrewSample.setup)
        return [PhoneChatMessage(id: 55, role: .operatorRole, text: CrewSample.question, createdAt: CrewSample.asked,
                                 delivery: ChatDelivery(state: .answered)),
                PhoneChatMessage(id: 56, role: .assistant, text: CrewSample.answer, createdAt: CrewSample.answered, cards: [card])]
    }
    #endif

    private static func leadSeed() -> [PhoneChatMessage] {
        #if DEBUG
        if let state = CrewSample.selected {
            return CrewSample.inChat(state) ? crewSeed(on: false) : []
        }
        if ProcessInfo.processInfo.arguments.contains("--sample-project-card") {
            let projects = PhoneChatCard(id: 155, kind: "control", label: "Manage projects", state: "pending",
                                         destination: .screen(name: .projects))
            let slack = PhoneChatCard(id: 156, kind: "control", label: "Manage Slack", state: "pending",
                                      note: "Slack isn’t available in the demo.")
            let name = PhoneChatCard(id: 158, kind: "control", label: "Name your lead", state: "pending",
                                     destination: .screen(name: .lead))
            let task = CompanionDemoFixtures.reviewTask
            let result = PhoneChatCard(id: 157, kind: "control", label: title(of: task), state: "pending", task: task,
                                       destination: .result(task: task, run: 1))
            return [PhoneChatMessage(id: 55, role: .operatorRole, text: "Show me project settings, Slack, how to name my lead and the message size result.",
                                     createdAt: now(), delivery: ChatDelivery(state: .answered)),
                    PhoneChatMessage(id: 56, role: .assistant, text: "", createdAt: now(), cards: [projects, slack, name, result])]
        }
        if ProcessInfo.processInfo.arguments.contains("--sample-needs") {
            let examples = [
                PhoneChatCard(id: 61, kind: "task", label: SharedDemoFixtures.questionTitle, state: "confirmed",
                              task: SharedDemoFixtures.questionTask, taskHeadline: "Needs you", taskNeed: SharedDemoFixtures.question),
                PhoneChatCard(id: 62, kind: "control", label: "Make the refresh cookie strict", state: "pending",
                              task: SharedDemoFixtures.decideTask, taskHeadline: "Needs you", taskNeed: SharedDemoFixtures.approval),
                PhoneChatCard(id: 63, kind: "task", label: "Cap message size and pace large replies", state: "confirmed",
                              task: SharedDemoFixtures.reviewTask, taskHeadline: "Needs you", taskNeed: SharedDemoFixtures.result),
            ]
            if ProcessInfo.processInfo.arguments.contains("--sample-repeat") {
                let old = PhoneChatCard(id: 60, kind: "task", label: "Earlier refund request", state: "confirmed",
                                        task: "refund-v2", taskHeadline: "Needs you", taskCurrent: SharedDemoFixtures.questionTask,
                                        taskNeed: SharedDemoFixtures.question)
                return [PhoneChatMessage(id: 59, role: .assistant, text: "I filed the request.", createdAt: now(), cards: [old]),
                        PhoneChatMessage(id: 60, role: .assistant, text: "There’s a rounding question.", createdAt: now(), cards: [examples[0]])]
            }
            if ProcessInfo.processInfo.arguments.contains("--sample-list") {
                let running = PhoneChatCard(id: 64, kind: "control", label: "Show live output", state: "pending",
                                            task: SharedDemoFixtures.runningTask, taskHeadline: "Building")
                return [PhoneChatMessage(id: 60, role: .assistant, text: "Here’s where the tasks stand.", createdAt: now(),
                                         cards: [running] + examples)]
            }
            return examples.filter { ProcessInfo.processInfo.arguments.contains("--sample-\($0.id)") }
                .map { PhoneChatMessage(id: $0.id, role: .assistant, text: "Here’s the latest on your task.", createdAt: now(), cards: [$0]) }
        }
        let quiet = ProcessInfo.processInfo.arguments.contains("--sample-quiet")
        if quiet || ProcessInfo.processInfo.arguments.contains("--sample-builders"),
           let card = try? SharedDemoFixtures.decode(quiet ? "lead-quiet" : "lead-builders", as: PhoneChatCard.self) {
            return [PhoneChatMessage(id: 55, role: .operatorRole, text: "What are you working on?", createdAt: now(),
                                     delivery: ChatDelivery(state: .answered)),
                    PhoneChatMessage(id: 56, role: .assistant, text: "", createdAt: now(), cards: [card])]
        }
        #endif
        let earlier = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3_600))
        let mid = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3_570))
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
            PhoneChatMessage(id: 6, role: .operatorRole, text: "Compare how T3 Code and Orca handle follow-up messages while a reply runs.", createdAt: mid,
                             delivery: ChatDelivery(state: .answered)),
            PhoneChatMessage(
                id: 7, role: .assistant,
                text: ChatReplyWords.stoppedNotice,
                createdAt: mid,
                work: ChatWork(ms: 18_400, parts: [
                    .say(id: "stop-s1", text: "Checking Toolroll's notes and recent work on follow-up messages."),
                    .work(id: "stop-w1", summary: "Searched past decisions, read “standing-orders”, checked recent tasks", calls: [
                        LeadWorkCall(id: "stop-c1", label: "Searched past decisions for follow-up steering and queue ordering", found: "2 notes", state: "succeeded"),
                        LeadWorkCall(id: "stop-c2", label: "Read “standing-orders” project notes and chat design docs", found: "checked", state: "succeeded"),
                        LeadWorkCall(id: "stop-c3", label: "Checked recent tasks for lead queue handling and stop behavior", found: "3 tasks", state: "succeeded"),
                    ]),
                ])
            ),
            PhoneChatMessage(id: 8, role: .operatorRole, text: "What are the next key improvements for Toolroll?", createdAt: mid,
                             delivery: ChatDelivery(state: .answered)),
            PhoneChatMessage(id: 9, role: .operatorRole, text: "Also check the recent GitHub commits for those projects.", createdAt: mid,
                             delivery: ChatDelivery(state: .answered)),
            PhoneChatMessage(
                id: 10, role: .assistant,
                text: "Three improvements stand out:\n\n1. Let follow-up messages join a running answer at the next step.\n2. Keep work done before Stop.\n3. Add web and GitHub search for the Lead.",
                createdAt: later,
                work: ChatWork(ms: 26_300, parts: [
                    .say(id: "join-s1", text: "Checking Toolroll's notes and open work first."),
                    .work(id: "join-w1", summary: "Read project notes, checked 2 tasks", calls: [
                        LeadWorkCall(id: "join-c1", label: "Read “standing-orders” notes", found: "found Orca note", state: "succeeded"),
                        LeadWorkCall(id: "join-c2", label: "Checked open tasks for chat improvements", found: "2 tasks", state: "succeeded"),
                    ]),
                    .message(id: "m9", message: 9, text: "Also check the recent GitHub commits for those projects."),
                    .say(id: "join-s2", text: "Got it — checking recent GitHub commits now too."),
                    .work(id: "join-w2", summary: "Searched GitHub commits for T3 Code and Orca, read latest releases and steering notes", calls: [
                        LeadWorkCall(id: "join-c3", label: "Searched GitHub commits for T3 Code steering and mid-turn input", found: "14 recent commits", state: "succeeded"),
                        LeadWorkCall(id: "join-c4", label: "Searched GitHub releases for Orca follow-up routing and batching", found: "latest release notes", state: "succeeded"),
                    ]),
                ])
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
            PhoneChatMessage(id: 51, role: .assistant, text: "I drafted the policy and added a discount example.", createdAt: later,
                pageRefs: [.init(id: 1, latest: true, options: false), .init(id: 2, latest: false, options: true)]),
            PhoneChatMessage(id: 52, role: .assistant, text: "Here’s where the checkout tasks stand.", createdAt: later,
                cards: LeadPage.taskExamples.enumerated().map { index, example in
                    PhoneChatCard(id: 100 + index, kind: "control", label: example.0, state: "pending",
                                  task: "checkout-\(index)", taskHeadline: example.1)
                }),
            PhoneChatMessage(id: 54, role: .assistant, text: "Here’s how I’d review returns.", createdAt: later,
                cards: [PhoneChatCard(id: 154, kind: "action", label: "Create workflow", state: "pending", workflow: true)]),
            PhoneChatMessage(id: 53, role: .assistant, text: "I added the refund calculation to both options.", createdAt: later,
                pageRefs: [.init(id: 3, latest: true, options: true)]),
        ]
    }
}

extension DemoCompanionSource {
    public func adviceInbox() async throws -> AdviceInbox { try await DemoChatBook.shared.inbox() }
    public func decideAdvice(id: String, send: Bool) async throws { try await DemoChatBook.shared.decide(id) }

    public func chatQueuedRemove(thread: ChatThread, message: Int) async throws -> Bool {
        try await Task.sleep(for: .milliseconds(80))
        return await DemoChatBook.shared.removeWaiting(thread, message: message)
    }

    public func chatStop(thread: ChatThread, turn: Int) async throws -> Bool {
        try await Task.sleep(for: .milliseconds(80))
        return await DemoChatBook.shared.stop(thread, turn: turn)
    }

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

    public func chatSend(thread: ChatThread, text: String, idempotencyKey: String, crew: Int) async throws -> ChatSendResult {
        try await Task.sleep(for: .milliseconds(250))
        guard let job = [CrewSample.redraw, CrewSample.emptyStates].first(where: { $0.board == crew }) else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "This job isn’t available.")
        }
        return try await DemoChatBook.shared.send(thread, text: text, key: idempotencyKey, crew: job)
    }

    public func chatSend(thread: ChatThread, text: String, attachments: [String], idempotencyKey: String, setup: SendSetup?) async throws -> ChatSendResult {
        try await Task.sleep(for: .milliseconds(250))
        return try await DemoChatBook.shared.send(thread, text: text, key: idempotencyKey, attachments: attachments, setup: setup?.setup)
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
                func turn(_ phase: String, text: String = "", parts: [LeadWorkPart], now: String?, done: Bool = false, ok: Bool = false) -> ChatWatchRecord {
                    seq += 1
                    return .turn(ChatTurnSnapshot(thread: key, turn: reply.turn, seq: seq, phase: phase, text: text,
                                                  work: ChatWork(parts: parts, now: now), startedAt: reply.startedAt, done: done, ok: ok))
                }
                var joinedParts: [LeadWorkPart] = []
                var currentParts: [LeadWorkPart] = []
                var stopped = false
                let stepNows = ["Thinking", "Reading 2 tasks", "Catching up on what changed"]
                for (index, nowLabel) in stepNows.enumerated() {
                    if await DemoChatBook.shared.isStopped(reply.turn) { stopped = true; break }
                    let stepBase = index < script.count ? script[index] : (script.last ?? [])
                    let newJoins = index > 0 ? await DemoChatBook.shared.takeJoins(key, turn: reply.turn) : []
                    for join in newJoins {
                        joinedParts.append(.message(id: "m\(join.id)", message: join.id, text: join.text))
                        joinedParts.append(.say(id: "j\(join.id)", text: "Got it — including that in this check too."))
                    }
                    // Keep the first step's parts before any joined message, and later work after it.
                    if joinedParts.isEmpty {
                        currentParts = stepBase
                    } else {
                        let beforeCount = min(2, stepBase.count)
                        currentParts = Array(stepBase.prefix(beforeCount)) + joinedParts + Array(stepBase.dropFirst(beforeCount))
                    }
                    await DemoChatBook.shared.recordActiveParts(key, turn: reply.turn, parts: currentParts)
                    continuation.yield(turn("working", parts: currentParts, now: nowLabel))
                    // Sleep in short slices so Stop responds promptly without waiting a whole step.
                    let stepMs = DemoChatBook.longAnswer ? 4_500 : 1_400
                    var slices = 0, held = false
                    while slices < stepMs / 100 || held || DemoChatBook.holdAnswer {
                        slices += 1
                        try? await Task.sleep(for: .milliseconds(100))
                        if Task.isCancelled { break }
                        if await DemoChatBook.shared.isStopped(reply.turn) { stopped = true; break }
                        held = await DemoChatBook.shared.holds(step: index, key)
                    }
                    if Task.isCancelled || stopped { break }
                }
                if stopped {
                    continuation.yield(turn("closed", parts: currentParts, now: nil, done: true, ok: false))
                    seq += 1
                    continuation.yield(.changed(thread: key, seq: seq))
                    continue
                }
                guard !Task.isCancelled else { break }
                let finalBase = script.last ?? []
                let lateJoins = await DemoChatBook.shared.takeJoins(key, turn: reply.turn)
                for join in lateJoins {
                    joinedParts.append(.message(id: "m\(join.id)", message: join.id, text: join.text))
                    joinedParts.append(.say(id: "j\(join.id)", text: "Got it — including that in this answer too."))
                }
                let work: [LeadWorkPart]
                if joinedParts.isEmpty {
                    work = finalBase
                } else {
                    let beforeCount = min(2, finalBase.count)
                    work = Array(finalBase.prefix(beforeCount)) + joinedParts + Array(finalBase.dropFirst(beforeCount))
                }
                await DemoChatBook.shared.recordActiveParts(key, turn: reply.turn, parts: work)
                let words = reply.text.split(separator: " ", omittingEmptySubsequences: false)
                var shown = 0
                while shown < words.count, !Task.isCancelled {
                    if await DemoChatBook.shared.isStopped(reply.turn) { stopped = true; break }
                    shown = min(words.count, shown + 3)
                    let partial = words.prefix(shown).joined(separator: " ")
                    await DemoChatBook.shared.recordActiveParts(key, turn: reply.turn, parts: work + [.say(id: "s3", text: partial)])
                    // The words travel once, as the record's own text.
                    continuation.yield(turn("writing", text: partial, parts: work + [.say(id: "s3", text: "")], now: nil))
                    try? await Task.sleep(for: .milliseconds(90))
                }
                if stopped {
                    continuation.yield(turn("closed", parts: work, now: nil, done: true, ok: false))
                    seq += 1
                    continuation.yield(.changed(thread: key, seq: seq))
                    continue
                }
                guard !Task.isCancelled else { break }
                await DemoChatBook.shared.finishReply(key, turn: reply.turn, parts: work)
                continuation.yield(turn("closed", parts: work + [.say(id: "s3", text: reply.text)], now: nil, done: true, ok: true))
                seq += 1
                continuation.yield(.changed(thread: key, seq: seq))
            }
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }
}

/// Built-in demo Direct Chats supporting Chat ⇄ Terminal switching on the same session (zero network).
public actor DemoDirectChatBook {
    public static let shared = DemoDirectChatBook()

    public static let claudeThreadID = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4"
    public static let codexThreadID = "c1d2e3f4a5b6c1d2e3f4a5b6c1d2e3f4"
    public static let claudeTerminalID = "b1b2c3d4e5f6b1b2c3d4e5f6b1b2c3d4"

    private struct ThreadState {
        var id: String
        var agent: String
        var title: String
        var project: String
        var changed: Int
        var turns: [DirectTurn]
        var running: Bool = false
        var waiting: String? = nil
        var sessionView: SessionView
        var revision: Int = 1
        var terminalTurnSeq: Int = 0
    }

    private(set) var turbo = DemoTurbo()
    private var threads: [String: ThreadState]
    private var order: [String]

    public init() {
        let claude = ThreadState(
            id: Self.claudeThreadID,
            agent: "Claude",
            title: "Check the discount helper",
            project: "Shop",
            changed: 1,
            turns: [
                DirectTurn(
                    id: 1,
                    agent: "Claude",
                    prompt: "Check the discount helper",
                    reply: "Chat answer: priceWithDiscount lives in src/price.js.",
                    status: "completed"
                )
            ],
            sessionView: SessionView(
                views: ["chat", "terminal"],
                driver: "chat",
                open: false,
                terminalId: nil,
                terminalUnavailableReason: nil
            )
        )
        let codex = ThreadState(
            id: Self.codexThreadID,
            agent: "Codex",
            title: "Summarize the readme",
            project: "Shop",
            changed: 0,
            turns: [
                DirectTurn(
                    id: 1,
                    agent: "Codex",
                    prompt: "Summarize the readme",
                    reply: "README describes the Shop pricing helpers.",
                    status: "completed"
                )
            ],
            sessionView: SessionView(
                views: ["chat"],
                driver: "chat",
                open: false,
                terminalId: nil,
                terminalUnavailableReason: "Live terminal view isn't available for Codex chats yet."
            )
        )
        let checkout = ThreadState(
            id: DemoTurbo.thread, agent: "Claude", title: "Check checkout totals", project: DemoTurbo.project, changed: 1,
            turns: [DirectTurn(id: 1, agent: "Claude", receipt: "received", prompt: "Fix the checkout totals and run the tests.",
                               reply: "The totals now include tax after discounts. All checkout tests passed.", status: "running")],
            running: true, sessionView: SessionView(views: ["chat"], driver: "chat", open: false,
                                                    terminalId: nil, terminalUnavailableReason: nil)
        )
        self.threads = [claude.id: claude, codex.id: codex, checkout.id: checkout]
        self.order = [claude.id, codex.id, checkout.id]
        for lane in LiveShelfModel.sample.projects.flatMap(\.lanes) {
            guard case .direct(let id) = lane.thread else { continue }
            threads[id] = ThreadState(id: id, agent: "Codex", title: lane.title, project: lane.project, changed: 0,
                turns: [DirectTurn(id: 1, agent: "Codex", prompt: lane.title, reply: lane.activity, status: "running")],
                running: true, sessionView: codex.sessionView)
            order.append(id)
        }
    }

    func applyTurbo(_ id: String, action: TurboAction) throws {
        guard id == DemoTurbo.thread, var state = threads[id] else { throw DemoCompanionSource.workUnsupported }
        try turbo.apply(action)
        state.running = !turbo.pending.isEmpty
        state.revision += 1
        let queued = state.waiting
        if !state.running { state.waiting = nil }
        threads[id] = state
        if !state.running, let queued { _ = try send(id, message: queued) }
    }

    func stopTurbo(_ id: String) {
        guard id == DemoTurbo.thread else { return }
        for request in turbo.pending {
            turbo.history.insert(TurboStep(id: request.id, summary: request.title, outcome: "withdrawn", at: Date().ISO8601Format()), at: 0)
        }
        turbo.pending = []
        threads[id]?.running = false
        threads[id]?.revision += 1
    }

    public func list() -> [DirectChatSummary] {
        order.compactMap { id in threads[id].map(summary(for:)) }
    }

    public func read(_ id: String, version: String?) throws -> DirectRead {
        guard let st = threads[id] else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That chat isn't available.")
        }
        let tag = "demo-v\(st.revision)"
        if let version, version == tag { return .unchanged }
        let snap = DirectSnapshot(
            chat: summary(for: st),
            version: tag,
            running: st.running,
            stopping: false,
            activity: st.sessionView.pendingPrompt?.chatHeadline(agentName: st.agent),
            waitingOrigin: st.waiting == nil ? nil : "This iPhone",
            waiting: st.waiting,
            held: false,
            holdReason: nil,
            earlier: false,
            turns: st.turns,
            sessionView: st.sessionView,
            guardrails: id == DemoTurbo.thread ? turbo.rails : nil
        )
        return .changed(snap)
    }

    public func send(_ id: String, message: String) throws -> String {
        guard var st = threads[id] else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That chat isn't available.")
        }
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw CompanionRPCError(code: ChatErrorCode.emptyMessage, message: "Write a message first.")
        }
        if st.running || st.sessionView.pendingPrompt != nil {
            st.waiting = trimmed
            st.revision += 1
            threads[id] = st
            return id
        }
        let nextId = (st.turns.last?.id ?? 0) + 1
        st.turns.append(DirectTurn(
            id: nextId,
            agent: st.agent,
            prompt: trimmed,
            reply: "Chat reply: \(trimmed)",
            status: "completed"
        ))
        st.revision += 1
        threads[id] = st
        return id
    }

    public func openTerminal(_ id: String) throws -> DirectTerminalStartResult {
        guard var st = threads[id] else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That chat isn't available.")
        }
        guard st.sessionView.offersTerminal else {
            throw CompanionRPCError(code: "not_found", message: st.sessionView.unavailableHelpText ?? SessionViewWords.defaultUnavailableReason)
        }
        if st.running {
            return DirectTerminalStartResult(
                ok: false,
                waiting: true,
                error: SessionViewWords.waitingToSwitchLabel,
                sessionView: st.sessionView
            )
        }
        let alreadyOpen = st.sessionView.open
        st.sessionView = SessionView(
            views: ["chat", "terminal"],
            driver: "terminal",
            open: true,
            terminalId: Self.claudeTerminalID,
            terminalUnavailableReason: nil,
            pendingPrompt: st.sessionView.pendingPrompt
        )
        st.revision += 1
        threads[id] = st
        return DirectTerminalStartResult(
            ok: true,
            terminalId: Self.claudeTerminalID,
            threadId: id,
            alreadyOpen: alreadyOpen,
            sessionView: st.sessionView
        )
    }

    public func closeTerminal(_ id: String) throws -> DirectTerminalCloseResult {
        guard var st = threads[id] else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That chat isn't available.")
        }
        let wasOpen = st.sessionView.open
        st.waiting = nil
        st.sessionView = SessionView(
            views: ["chat", "terminal"],
            driver: "chat",
            open: false,
            terminalId: nil,
            terminalUnavailableReason: nil,
            pendingPrompt: nil
        )
        st.revision += 1
        threads[id] = st
        return DirectTerminalCloseResult(ok: true, closed: wasOpen, sessionView: st.sessionView)
    }

    public func recordTerminalLine(threadId: String, line: String) -> String {
        guard var st = threads[threadId] else { return "" }
        let clean = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if st.sessionView.pendingPrompt != nil {
            if clean == "1" || clean.lowercased() == "y" {
                st.sessionView = SessionView(
                    views: ["chat", "terminal"],
                    driver: "terminal",
                    open: true,
                    terminalId: Self.claudeTerminalID,
                    terminalUnavailableReason: nil,
                    pendingPrompt: nil
                )
                if let waitingPrompt = st.waiting {
                    st.waiting = nil
                    let nextId = (st.turns.last?.id ?? 0) + 1
                    st.terminalTurnSeq += 1
                    st.turns.append(DirectTurn(
                        id: nextId,
                        agent: st.agent,
                        prompt: waitingPrompt,
                        reply: "Echo(\(st.terminalTurnSeq)): \(waitingPrompt)",
                        status: "completed"
                    ))
                }
                st.revision += 1
                threads[threadId] = st
                return "\r\nAllowed once.\r\n❯ "
            }
            return ""
        }
        guard !clean.isEmpty else { return "\r\n❯ " }
        if clean.lowercased() == "ask permission" {
            st.sessionView = SessionView(
                views: ["chat", "terminal"],
                driver: "terminal",
                open: true,
                terminalId: Self.claudeTerminalID,
                terminalUnavailableReason: nil,
                pendingPrompt: SessionViewPendingPrompt(
                    kind: "permission",
                    answerIn: "terminal",
                    message: "Answer this in the terminal"
                )
            )
            st.revision += 1
            threads[threadId] = st
            return "\r\nPermission required\r\nDo you want to proceed?\r\n❯ 1. Yes, allow once\r\n  2. No, deny\r\n"
        }
        st.terminalTurnSeq += 1
        let reply = "Echo(\(st.terminalTurnSeq)): \(clean)"
        let nextId = (st.turns.last?.id ?? 0) + 1
        st.turns.append(DirectTurn(
            id: nextId,
            agent: st.agent,
            prompt: clean,
            reply: reply,
            status: "completed"
        ))
        st.revision += 1
        threads[threadId] = st
        return "\r\n\(reply)\r\n❯ "
    }

    public func setDemoPendingPrompt(threadId: String, active: Bool) {
        guard var st = threads[threadId] else { return }
        st.sessionView = SessionView(
            views: ["chat", "terminal"],
            driver: active ? "terminal" : (st.sessionView.open ? "terminal" : "chat"),
            open: active ? true : st.sessionView.open,
            terminalId: (active || st.sessionView.open) ? Self.claudeTerminalID : nil,
            terminalUnavailableReason: nil,
            pendingPrompt: active
                ? SessionViewPendingPrompt(kind: "permission", answerIn: "terminal", message: "Answer this in the terminal")
                : nil
        )
        st.revision += 1
        threads[threadId] = st
    }

    private func summary(for st: ThreadState) -> DirectChatSummary {
        let live: ThreadLive
        if let prompt = st.sessionView.pendingPrompt {
            live = ThreadLive(state: "asking", activity: prompt.chatHeadline(agentName: st.agent))
        } else if st.running {
            live = ThreadLive(state: "running", activity: "Working")
        } else {
            live = ThreadLive(state: "completed")
        }
        return DirectChatSummary(
            id: st.id,
            agent: st.agent,
            title: st.title,
            project: st.project,
            changed: st.changed,
            readOnly: false,
            live: live,
            sessionView: st.sessionView
        )
    }
}
