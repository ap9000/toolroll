import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

@Suite("Direct Chat iOS session view core")
struct DirectChatSessionViewTests {
    private let threadId = String(repeating: "a", count: 32)
    private let terminalId = String(repeating: "b", count: 32)

    @Test("DirectSnapshot and DirectChatSummary decode sessionView, pendingPrompt, and waiting messages")
    func decodeSessionViewSnapshot() throws {
        let json = """
        {
          "chat": {
            "id": "\(threadId)",
            "agent": "Claude",
            "title": "Check the discount helper",
            "project": "Shop",
            "changed": 1,
            "readOnly": false,
            "live": { "state": "asking", "activity": "Claude is asking for permission" },
            "sessionView": {
              "views": ["chat", "terminal"],
              "driver": "terminal",
              "open": true,
              "terminalId": "\(terminalId)",
              "terminalUnavailableReason": null,
              "pendingPrompt": {
                "kind": "permission",
                "answerIn": "terminal",
                "message": "Answer this in the terminal"
              }
            }
          },
          "version": "v2",
          "running": true,
          "stopping": false,
          "waiting": "Also check rounding",
          "held": false,
          "earlier": false,
          "turns": [
            { "id": 1, "prompt": "Check the discount helper", "reply": "Done.", "status": "completed", "truncated": false }
          ],
          "sessionView": {
            "views": ["chat", "terminal"],
            "driver": "terminal",
            "open": true,
            "terminalId": "\(terminalId)",
            "terminalUnavailableReason": null,
            "pendingPrompt": {
              "kind": "permission",
              "answerIn": "terminal",
              "message": "Answer this in the terminal"
            }
          }
        }
        """
        let snap = try JSONDecoder().decode(DirectSnapshot.self, from: Data(json.utf8))
        #expect(snap.sessionView?.offersTerminal == true)
        #expect(snap.sessionView?.activeTerminalId == terminalId)
        #expect(snap.sessionView?.needsAnswer == true)
        #expect(snap.sessionView?.pendingPrompt?.chatHeadline(agentName: "Claude") == "Claude is asking for permission")
        #expect(snap.waiting == "Also check rounding")

        // ThreadCard groups a Direct Chat with pendingPrompt under "Waiting for you" with .asking status.
        let card = ThreadCard(snap.chat)
        #expect(card.status == .asking)
        #expect(card.status.group == .waiting)
        #expect(card.summary == "Claude · Needs you" && card.state == "Needs you")
        #expect(card.activity == "Claude is asking for permission")
    }

    @Test("DirectChatSummary with views=['chat'] offers no terminal and stays in Finished when completed")
    func chatOnlyOffersNoTerminal() {
        let summary = DirectChatSummary(
            id: threadId,
            agent: "Codex",
            title: "Summarize README",
            project: "Shop",
            live: ThreadLive(state: "completed"),
            sessionView: SessionView(
                views: ["chat"],
                driver: "chat",
                open: false,
                terminalId: nil,
                terminalUnavailableReason: "Live terminal view isn't available for Codex chats yet."
            )
        )
        #expect(summary.sessionView?.offersTerminal == false)
        let card = ThreadCard(summary)
        #expect(card.status == .fine)
        #expect(card.status.group == .finished)
    }

    @Test("DirectChat.follow continues polling while terminal is open even when running is false")
    func followPollsWhileTerminalOpen() async throws {
        var reads = 0
        let openSnap = DirectSnapshot(
            chat: DirectChatSummary(id: threadId, agent: "Claude", title: "Discount", project: "Shop"),
            version: "v1",
            running: false,
            turns: [],
            sessionView: SessionView(views: ["chat", "terminal"], driver: "terminal", open: true, terminalId: terminalId)
        )
        let closedSnap = DirectSnapshot(
            chat: DirectChatSummary(id: threadId, agent: "Claude", title: "Discount", project: "Shop"),
            version: "v2",
            running: false,
            turns: [],
            sessionView: SessionView(views: ["chat", "terminal"], driver: "chat", open: false, terminalId: nil)
        )
        var updates = 0
        try await DirectChat.follow(
            pushed: false,
            visible: { reads < 3 },
            read: { _ in
                reads += 1
                return .changed(reads == 1 ? openSnap : closedSnap)
            },
            update: { _ in updates += 1 },
            wait: {}
        )
        #expect(reads == 2)
        #expect(updates == 2)
    }

    @Test("DirectTerminalStartResult decodes waiting and started payloads and PhoneTerminalReview uses plain wording")
    func startResultAndReviewWording() throws {
        let waitingJson = #"{"ok":false,"waiting":true,"error":"Waiting for the current reply to finish"}"#
        let waiting = try JSONDecoder().decode(DirectTerminalStartResult.self, from: Data(waitingJson.utf8))
        #expect(waiting.ok == false && waiting.waiting == true)

        let startedJson = #"{"ok":true,"terminalId":"\#(terminalId)","threadId":"\#(threadId)","alreadyOpen":false}"#
        let started = try JSONDecoder().decode(DirectTerminalStartResult.self, from: Data(startedJson.utf8))
        #expect(started.ok == true && started.terminalId == terminalId)

        let reviewJson = """
        {
          "scope": {
            "action": "start-direct-chat",
            "terminal": "\(threadId)",
            "machine": "Alex's Mac",
            "project": "p1",
            "name": "Shop",
            "program": "claude",
            "hardSeconds": 300,
            "idleSeconds": 60
          },
          "binding": {
            "action": "start-and-control",
            "verb": "terminal",
            "terminal": "direct:\(threadId)",
            "operation": "\(terminalId)",
            "scopeDigest": "\(String(repeating: "f", count: 64))"
          },
          "challenge": "abc",
          "rpId": "toolroll.dev",
          "expiresAt": "2026-12-20T12:01:00Z",
          "userVerification": "required",
          "allowCredentials": []
        }
        """
        let review = try JSONDecoder().decode(PhoneTerminalReview.self, from: Data(reviewJson.utf8))
        #expect(review.approval.wording == "Open Claude terminal · Shop on Alex's Mac")
    }
}

extension DirectChatSessionViewTests {
    @Test func directSecretRequiresNegotiatedConnection() async throws {
        let json = """
        {"id":1,"turnId":"\(terminalId)","prompt":"Check payments","reply":"","status":"completed","truncated":false,
         "secretCard":{"id":"\(threadId)","name":"PAYMENTS_KEY","label":"Payments key","chat":"Shop","href":""}}
        """
        let turn = try JSONDecoder().decode(DirectTurn.self, from: Data(json.utf8))
        let card = try #require(turn.secretCard)
        let stable = try #require(turn.turnId)
        #expect(stable == terminalId && turn.reply.isEmpty)
        let params = ["turn": stable, "secretCard": card.id, "destination": "decline"]
        let h = try Harness()
        let source = LiveCompanionSource(client: h.client)
        _ = try await h.connect()
        await #expect(throws: DirectSecretFailure.self) { try await source.directSecret(threadId, fields: params) }
        await h.client.disconnect()
        await #expect(throws: DirectSecretFailure.self) { try await source.directSecret(threadId, fields: params) }
        let methods = await h.mac.methods
        #expect(!methods.contains("chat.direct.secret"))
        await h.mac.set("chat.direct.secret", .result(#"{"ok":true,"turnId":"\#(threadId)"}"#))
        _ = try await h.connect()
        try await source.directSecret(threadId, fields: params)
        let sent = await h.mac.params.last
        #expect(sent?["turn"] == stable && sent?["secretCard"] == card.id && sent?["idempotencyKey"] == nil)
        await h.client.disconnect()
    }
}

extension DirectChatSessionViewTests {
    @Test("A 1Password list and an answer that waits for it outlast every other call")
    func onePasswordWaits() async throws {
        let h = try Harness(timing: .init(connect: .seconds(2), call: .milliseconds(100), ping: .seconds(60))), source = LiveCompanionSource(client: h.client)
        let listed = Signal(), saved = Signal()
        await h.mac.set("chat.direct.secret", .gated(#"{"ok":true,"turnId":"\#(threadId)"}"#, saved))
        await h.mac.set("chat.direct.secret.choices", .gated(#"{"ok":true,"choices":[{"id":"v/one","name":"Payments","vault":"Shop"}]}"#, listed))
        await h.mac.set("never", .silent)
        _ = try await h.connect()
        let list = Task { try await source.directSecretChoices(threadId, turn: terminalId, secretCard: "card", item: nil) }
        let answer = Task { try await source.directSecret(threadId, fields: ["turn": terminalId, "secretCard": "card", "destination": "1password", "secretRef": "v/one/key"]) }
        try await waitUntil("both reached the Mac") { await h.mac.methods.count(where: { $0.hasPrefix("chat.direct.secret") }) == 2 }
        await #expect(throws: CompanionRPCError.self) { _ = try await h.client.callRaw("never", params: ["a": "b"]) }
        await listed.fire()
        await saved.fire()
        #expect(try await list.value == [DirectChatSecretChoice(id: "v/one", name: "Payments", vault: "Shop")])
        try await answer.value

        let sent = try #require(await h.mac.params.first { $0["secretCard"] != nil && $0["destination"] == nil })
        #expect(sent == ["threadId": threadId, "turn": terminalId, "secretCard": "card"])
        let refusals: [(Behavior, DirectSecretFailure)] = [
            (.result(#"{"ok":false,"error":"That item is no longer in 1Password. Choose another."}"#), .gone),
            (.error(code: "passkey_step_up_required", message: "Unlock"), .unlock), (.error(code: "rate_limited", message: "Wait"), .tooFast), (.error(code: "route_not_allowed", message: "No"), .noAnswer),
        ]
        for (reply, failure) in refusals {
            await h.mac.set("chat.direct.secret.choices", reply)
            await #expect(throws: failure) { try await source.directSecretChoices(threadId, turn: terminalId, secretCard: "card", item: "v/one") }
        }
        await h.mac.set("chat.direct.secret", .error(code: "rate_limited", message: "Wait"))
        await #expect(throws: DirectSecretFailure.tooFast) { try await source.directSecret(threadId, fields: ["turn": terminalId, "secretCard": "card", "destination": "decline"]) }
        // Cancel reaches the Mac, which then closes 1Password's question.
        await h.mac.set("chat.direct.secret.choices", .silent)
        let before = await h.mac.methods.count, left = Task { try await source.directSecretChoices(threadId, turn: terminalId, secretCard: "card", item: nil) }
        try await waitUntil("the Mac is asked") { await h.mac.methods.count > before }
        let cancels = await h.mac.cancels.count
        left.cancel()
        try await waitUntil("the Mac is told") { await h.mac.cancels.count > cancels }
        await h.client.disconnect()
    }
}

@Test("A passkey sheet counts as up until the app is in front again, and leaving the app ends it")
func systemSheetSettlesWithTheScene() {
    var sheet = SystemSheet()
    sheet.present()
    sheet.sceneChanged(inactive: true)
    sheet.answer()
    #expect(sheet.isUp, "It answered, but it's still leaving the screen")
    sheet.sceneChanged(inactive: false)
    #expect(!sheet.isUp)
    // One that never covered the app ends when it answers.
    sheet.present()
    sheet.answer()
    #expect(!sheet.isUp)
    // A second sheet over the first one's exit isn't ended by it.
    sheet.present()
    sheet.sceneChanged(inactive: true)
    sheet.answer()
    sheet.present()
    sheet.sceneChanged(inactive: false)
    #expect(sheet.isUp)
}

@Test("A secret answer asks for the passkey as this iPhone is set, leaves no window behind and is never sent twice")
@MainActor
func directSecretApprovalRules() async {
    struct Case { var always = false, open = true, unlocks = true, refusal: DirectSecretFailure? = nil, steps: [String] }
    let cases: [Case] = [
        .init(steps: ["check", "send"]),
        .init(open: false, steps: ["check", "passkey", "send"]),
        .init(open: false, unlocks: false, refusal: .unlock, steps: ["check", "passkey"]),
        .init(always: true, steps: ["check", "passkey", "send", "relock"]),
        .init(always: true, unlocks: false, refusal: .unlock, steps: ["check", "passkey", "relock"]),
        .init(always: true, refusal: .unavailable, steps: ["check", "passkey", "send", "relock"]),
        .init(refusal: .unlock, steps: ["check", "send", "forget"]),
        .init(refusal: .unavailable, steps: ["check", "send"]),
    ]
    for one in cases {
        var steps: [String] = [], thrown: DirectSecretFailure?
        do {
            try await DirectChat.answerSecret(
                alwaysAsk: one.always,
                windowOpen: { steps.append("check"); return one.open },
                unlock: { steps.append("passkey"); if !one.unlocks { throw CancellationError() } },
                validate: {},
                send: { steps.append("send"); if let refusal = one.refusal { throw refusal } },
                forgetWindow: { steps.append("forget") },
                relock: { steps.append("relock") }
            )
        } catch { thrown = error as? DirectSecretFailure }
        #expect(steps == one.steps && thrown == one.refusal)
    }
    // The chat changed while the passkey was up: nothing is sent, and "Always ask" still closes what it opened.
    var checks = 0, relocked = false
    await #expect(throws: DirectSecretFailure.changed) {
        try await DirectChat.answerSecret(
            alwaysAsk: true, windowOpen: { false }, unlock: {},
            validate: { checks += 1; if checks == 3 { throw DirectSecretFailure.changed } },
            send: { Issue.record("Sent for a chat that changed") }, forgetWindow: {}, relock: { relocked = true }
        )
    }
    #expect(relocked)
}

/// Made while the test runs, so no key shape is ever committed.
private func madeUpKey() -> String { ["sk_", "live_", "a1B2" + UUID().uuidString.replacingOccurrences(of: "-", with: "")].joined() }

extension DirectChatSessionViewTests {
    @Test func aKeyIsAskedAboutAndTheYesGoesWithTheSameRequest() async throws {
        let h = try Harness(), source = LiveCompanionSource(client: h.client), key = madeUpKey(), yes = String(repeating: "a", count: 64)
        await h.mac.set("chat.direct.send", .result(#"{"ok":false,"error":"This looks like a key.","pastedSecret":{"start":4,"length":\#(key.utf16.count),"name":"STRIPE_KEY","sendAnyway":"\#(yes)"}}"#))
        _ = try await h.connect()
        let asked = try await source.directSend(threadId, message: "Use " + key, key: "one", asking: .init())
        let pasted = try #require(PastedSecret(asked))
        #expect(pasted.words == "This looks like a key." && pasted.place.name == "STRIPE_KEY")
        var shown = ""
        dump(pasted, to: &shown)
        dump(asked, to: &shown)
        dump(WorkAction.directSend(thread: threadId, stamp: DirectChat.messageStamp("Use " + key)), to: &shown)
        #expect(!shown.contains(key) && !pasted.localizedDescription.contains(key))

        await h.mac.set("chat.direct.send", .result(#"{"ok":true,"threadId":"\#(threadId)"}"#))
        let sent = try await source.directSend(threadId, message: "Use " + key, key: "one", asking: .init(sendAnyway: pasted.place.sendAnyway))
        #expect(PastedSecret(sent) == nil && sent.threadId == threadId)
        await h.mac.set("chat.direct.send", .result(#"{"ok":true,"threadId":"\#(threadId)","turnId":"\#(terminalId)"}"#))
        #expect(try await source.directSend(threadId, message: "/secret STRIPE_KEY", key: "two", asking: .init()).turnId == terminalId)
        // A Mac from before this gets the message as it always did, with nothing it doesn't know.
        await h.mac.set("chat.direct.send", .error(code: "secret_in_message", message: "That looks like it contains a password or key, so it wasn't sent or saved. Remove it and send again."))
        await #expect(throws: CompanionRPCError.self) { try await source.directSend(threadId, message: "Use " + key, key: "three", asking: nil) }
        let calls = await h.mac.params.suffix(4).map { $0.mapValues { "\($0)" } }
        #expect(calls.map { $0["idempotencyKey"] } == ["one", "one", "two", "three"])
        #expect(calls.map { $0["sendAnyway"] } == [nil, yes, nil, nil] && calls.map { $0["askSecrets"] != nil } == [true, true, true, false])
        await h.client.disconnect()
    }
}

@Test("A draft that may hold a key is never written to disk, and other drafts are")
func aKeyIsNeverInASavedDraft() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("chat-keys-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = CompanionChatBookStore(directory: folder, tombstones: CompanionPairingTombstones()), key = madeUpKey(), plain = UUID().uuidString
    let diff = try JSONDecoder().decode(DirectDiff.self, from: Data(#"{"files":[{"file":0,"path":"a","meta":[],"hunks":[]}],"truncated":false}"#.utf8))
    var book = CompanionChatBook(machineId: "mac", deviceId: "phone")
    book.setDraft("Check the totals", for: "direct:other")
    book.setDraft("Use STRIPE_KEY to list customers", for: "direct:chat")
    try store.save(book)
    for draft in ["Use " + key, "First\n" + key + "\nThen stop.", "/secret STRIPE_KEY " + plain, "/secret " + plain, "https://shop:" + plain + "@db.internal/x"] {
        book.setDraft(draft, for: "direct:chat")
        book.homeDraft = draft
        book.rememberQuote(draft, diff: diff, thread: "chat")
        try store.save(book)
        #expect(book.drafts["direct:chat"] == draft, "It stays on screen")
        for file in try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
            let saved = String(decoding: try Data(contentsOf: file), as: UTF8.self)
            #expect(!saved.contains(key) && !saved.contains(plain))
        }
        let kept = store.load(machineId: "mac", deviceId: "phone")
        #expect(kept.drafts == ["direct:other": "Check the totals"] && kept.homeDraft == nil)
    }
    // What is left in the box after an edit isn't saved either, until it is empty.
    let id = ["AK", "IA", "Q3EGRZ7TWYDL2MNB"].joined(), loose = plain + plain, half = String(key.prefix(30))
    for (first, left) in [
        ("Use " + key, "Use " + half), ("Use " + key, String(key.suffix(20))), ("Use " + key, "Use STRIPE_KEY"),
        ("Use " + half + " and " + madeUpKey(), "Use " + half + " and STRIPE_KEY"), (id + " " + loose, loose),
        (#"{"key":"\#(key)","url":"https://toolroll.dev"}"#, #"{"key":"\#(key.dropFirst(12))","url":"https://toolroll.dev"}"#),
        ("https://shop:pa)" + plain + "@db.internal/x", ")" + plain + "@db.internal/x"),
    ] {
        for text in [first, left] {
            book.setDraft(text, for: "direct:chat")
            book.homeDraft = text
        }
        book.rememberQuote(left, diff: diff, thread: "chat")
        try store.save(book)
        var kept = store.load(machineId: "mac", deviceId: "phone")
        #expect(kept.drafts == ["direct:other": "Check the totals"] && kept.homeDraft == nil && kept.directQuotes?["chat"] == nil)
        book.moveHomeDraftToLead()
        try store.save(book)
        kept = store.load(machineId: "mac", deviceId: "phone")
        #expect(kept.drafts == ["direct:other": "Check the totals"])
        for box in ["direct:chat", "lead"] { book.setDraft("", for: box) }
        book.setDraft("Check the footer", for: "direct:chat")
        try store.save(book)
        #expect(store.load(machineId: "mac", deviceId: "phone").drafts["direct:chat"] == "Check the footer")
    }
}

@Test("No eight characters of a key are saved, however its draft is edited and sent")
func noPartOfAKeyIsSaved() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("chat-keys-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = CompanionChatBookStore(directory: folder, tombstones: CompanionPairingTombstones()), key = madeUpKey(), all = Array(key)
    let parts = (0...(all.count - 8)).map { String(all[$0..<($0 + 8)]) }
    var book = CompanionChatBook(machineId: "mac", deviceId: "phone")
    for step in 0..<400 {
        var text = Array(book.drafts["lead"] ?? "")
        let from = Int.random(in: 0...text.count), to = Int.random(in: from...text.count)
        switch Int.random(in: 0..<8) {
        case 0: book.setDraft(String(text) + "Use " + key, for: "lead")
        case 1: book.setDraft("", for: "lead")
        case 2:
            book.send(ChatOutboxEntry(key: "\(step)", threadKey: "lead", text: String(text), createdAt: Date()), from: "lead")
            book.setDraft("", for: "lead")
        case 3: if let entry = book.outbox.randomElement() { book.takeBack(entry, to: "lead") }
        case 4:
            if let entry = book.outbox.popLast() { book.send(entry.again(key: "again-\(step)", at: Date())) }
        case 5:
            text.insert(contentsOf: " STRIPE_KEY ", at: from)
            book.setDraft(String(text), for: "lead")
        default:
            text.removeSubrange(from..<to)
            book.setDraft(String(text), for: "lead")
        }
        try store.save(book)
        for file in try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
            let saved = String(decoding: try Data(contentsOf: file), as: UTF8.self)
            guard parts.contains(where: saved.contains) else { continue }
            Issue.record("After edit \(step) the saved book has a part of the key")
            return
        }
    }
}

@Test("A message with a key that waits to go out is not written down, and says so after a restart")
func aKeyIsNeverInTheSavedOutbox() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("chat-keys-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = CompanionChatBookStore(directory: folder, tombstones: CompanionPairingTombstones()), key = madeUpKey()
    func saved() throws -> String {
        try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
            .map { String(decoding: try Data(contentsOf: $0), as: UTF8.self) }.joined()
    }
    var book = CompanionChatBook(machineId: "mac", deviceId: "phone")
    func entry(_ name: String, _ text: String, _ state: ChatOutboxEntry.State, attempts: Int) -> ChatOutboxEntry {
        ChatOutboxEntry(key: name, threadKey: "lead", text: text, createdAt: Date(), state: state, attempts: attempts)
    }
    book.setDraft("Use " + key, for: "lead")
    book.send(entry("waiting", "Use " + key, .sending, attempts: 0), from: "lead")
    book.send(entry("tried", "Use " + key, .sending, attempts: 1), from: "lead")
    book.send(entry("refused", "Use " + key, .notSent(reason: "Busy"), attempts: 1), from: "lead")
    book.setDraft("Use " + key.prefix(30), for: "lead")
    book.send(entry("half", "Use " + key.prefix(30), .sending, attempts: 0), from: "lead")
    book.setDraft("", for: "lead")
    book.send(entry("plain", "Check the totals", .sending, attempts: 0), from: "lead")
    try store.save(book)
    #expect(try !saved().contains(key.prefix(12)))
    #expect(book.outbox.first?.text == "Use " + key, "It can still go out while the app runs")
    let kept = store.load(machineId: "mac", deviceId: "phone").outbox
    #expect(kept.map(\.key) == ["waiting", "tried", "refused", "half", "plain"])
    #expect(kept.map(\.isDropped) == [true, true, true, true, false])
    // One that was on its way may have arrived, so it isn't called unsent.
    #expect(kept.map(\.state) == [.notSent(reason: ""), .unconfirmed, .notSent(reason: "Busy"), .notSent(reason: ""), .sending])
    #expect(kept.first?.text == "This message may hold a key, so this iPhone didn’t keep it." && kept.last?.text == "Check the totals")

    // A book an older version wrote is cleaned as it is read. The message can still go out.
    let file = try #require(try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).first)
    let older = try saved().replacingOccurrences(of: "Check the totals", with: "Use " + key)
    try Data(older.utf8).write(to: file)
    #expect(store.load(machineId: "mac", deviceId: "phone").outbox.last?.text == "Use " + key)
    #expect(try !saved().contains(key))
}
