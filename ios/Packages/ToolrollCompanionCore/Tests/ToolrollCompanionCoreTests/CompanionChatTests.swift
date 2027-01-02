import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

// MARK: - device.hello features

@Test("DeviceHello decodes features, and its explicit CodingKeys carry them through a round trip")
func helloFeaturesRoundTrip() throws {
    let json = #"{"version":1,"workspaceId":"w","deviceId":"d","features":["chat.v1","later.v9"]}"#
    let hello = try JSONDecoder().decode(DeviceHello.self, from: Data(json.utf8))
    #expect(hello.features == ["chat.v1", "later.v9"])
    #expect(hello.servesChat)
    let again = try JSONDecoder().decode(DeviceHello.self, from: try JSONEncoder().encode(hello))
    #expect(again == hello)
    #expect(again.features == ["chat.v1", "later.v9"])
}

@Test("An older Mac's hello (no features) and a malformed list both mean no lead chat, never a failed hello")
func helloWithoutFeatures() throws {
    let old = try JSONDecoder().decode(DeviceHello.self, from: Data(#"{"workspaceId":"w","deviceId":"d"}"#.utf8))
    #expect(old.features == nil)
    #expect(!old.servesChat)
    let bad = try JSONDecoder().decode(DeviceHello.self, from: Data(#"{"workspaceId":"w","deviceId":"d","features":"chat.v1"}"#.utf8))
    #expect(bad.features == nil)
    #expect(!bad.servesChat)
}

// MARK: - Models

@Test func informationCardRoundTrip() throws {
    let view = try SharedDemoFixtures.decode("lead-builders", as: PhoneChatCard.self)
    let saved = try JSONDecoder().decode(PhoneChatCard.self, from: JSONEncoder().encode(view))
    let card = try #require(saved.card)
    #expect(card.blocks.count == 3)
    let counts = card.blocks.compactMap { block -> Int? in
        if case let .table(_, _, _, rows, _) = block { return rows.count }
        return nil
    }
    #expect(counts == [2, 10])
    let activity = try #require(card.activity)
    #expect(activity.running == 3 && activity.failed == 1 && activity.queued == 4)
    #expect(activity.computers.first?.capacity == 8)
    #expect(activity.projects.first?.failed == 1)
    #expect(activity.idle.count == 5)
    let quiet = try SharedDemoFixtures.decode("lead-quiet", as: PhoneChatCard.self)
    #expect(quiet.card?.activity?.running == 0)
    #expect(quiet.card?.activity?.idle.count == 8)
    let legacy = try JSONDecoder().decode(PhoneChatCard.self, from: Data(#"{"id":1,"kind":"control","label":"Builders"}"#.utf8))
    #expect(legacy.label == "Builders")
    #expect(legacy.card == nil)
    #expect(legacy.destination == nil)
    let info = #"{"id":4,"kind":"control","card":{"version":1,"title":"Review","asOf":"2026-01-01T00:00:00Z","repos":[],"blocks":[],"buttons":[{"label":"Open","path":"/t/a"}],"actions":[]}}"#
    let old = try JSONDecoder().decode(PhoneChatCard.self, from: Data(info.utf8))
    let button = try #require(old.card?.buttons.first)
    #expect(old.target(for: button) == .task(id: "a"))
    let updated = info.dropLast() + #","targets":[{"result":{"task":"a","run":31}}]}"#
    let fresh = try JSONDecoder().decode(PhoneChatCard.self, from: Data(updated.utf8))
    #expect(fresh.target(for: button) == .result(task: "a", run: 31))

    let mixed = #"{"id":5,"kind":"control","card":{"version":1,"title":"Workflows","asOf":"2026-01-01T00:00:00Z","repos":[],"blocks":[],"buttons":[{"label":"Other","path":"/projects"},{"label":"Review","path":"/flows/7"}],"actions":[]},"targets":[{"future":{}},{"workflow":{"project":"shop","id":7}}]}"#
    let decoded = try JSONDecoder().decode(PhoneChatCard.self, from: Data(mixed.utf8))
    for value in [decoded, try JSONDecoder().decode(PhoneChatCard.self, from: JSONEncoder().encode(decoded))] {
        let buttons = try #require(value.card?.buttons)
        #expect(value.target(for: buttons[0]) == nil)
        #expect(value.target(for: buttons[1]) == .workflow(project: "shop", id: 7))
    }

    let data = Data(#"{"id":2,"kind":"control","destination":{"screen":{"name":"projects"}}}"#.utf8)
    let link = try JSONDecoder().decode(PhoneChatCard.self, from: data)
    #expect(link.destination == .screen(name: .projects))
    #expect(try JSONDecoder().decode(PhoneChatCard.self, from: JSONEncoder().encode(link)) == link)
    let future = Data(#"{"id":3,"kind":"control","destination":{"screen":{"name":"other"}}}"#.utf8)
    #expect(try JSONDecoder().decode(PhoneChatCard.self, from: future).destination == nil)
    #expect(PhoneChatDestination.legacy("https://example.org/chat?task=a") == nil)
    #expect(PhoneChatDestination.legacy("/t/a/../b") == nil)
    for path in ["/t/a", "/t/root?version=a", "/t/root?version=a#approve",
                 "/chat?task=a#task-chat-action", "/t/a?tab=result&section=checks#result-decision"] {
        #expect(PhoneChatDestination.legacy(path) == .task(id: "a"))
    }
    for path in ["/t/root?version=../a", "/t/root?version=a&version=b", "/t/root?version=%61",
                 "/t/root?version=a#other", "/chat?task=a#task-chat-action#more", "/t/a?tab=result&section=checks#other"] {
        #expect(PhoneChatDestination.legacy(path) == nil)
    }
    #expect(PhoneChatDestination.legacy("/t/a?tab=result&run=2&section=checks") == .result(task: "a", run: 2))
    #expect(PhoneChatDestination.legacy("/t/a?tab=result&run=2&run=1") == nil)
    #expect(PhoneChatDestination.legacy("/flows/3?card=4") == .flowCard(flow: 3, card: 4))
    #expect(PhoneChatDestination.legacy("//example.org/flows/3?card=4") == nil)
}

@Test func receiptTaskStatusRequiresConfirmationAndAHeadline() throws {
    let legacy = #"{"id":1,"kind":"task","label":"Refunds","state":"confirmed","lines":[],"task":"t-1"}"#
    let card = try JSONDecoder().decode(PhoneChatCard.self, from: Data(legacy.utf8))
    #expect(card.receiptTaskHeadline == nil)
    let json = #"{"id":1,"kind":"task","label":"Refunds","state":"confirmed","lines":[],"task":"t-1","taskHeadline":"Needs you","taskCurrent":"t-3","taskNeed":{"sentence":"Round each item?","action":"Answer the question","destination":"answer-decision","decision":77}}"#
    let current = try JSONDecoder().decode(PhoneChatCard.self, from: Data(json.utf8))
    let saved = try JSONDecoder().decode(PhoneChatCard.self, from: JSONEncoder().encode(current))
    #expect(saved.taskMention?.spokenLabel == "Needs you, Refunds, Round each item?")
    #expect(saved.taskMention?.action == "Answer the question")
    let pending = #"{"id":3,"kind":"control","label":"Refunds","state":"pending","task":"t-1","taskPath":"/t/t-1?run=5","taskHeadline":"Needs you","taskNeed":{"sentence":"Waiting for a builder.","action":"","destination":"waiting"}}"#
    let waiting = try JSONDecoder().decode(PhoneChatCard.self, from: Data(pending.utf8))
    #expect(waiting.taskMention?.showsAction == false)
    #expect(waiting.taskMention?.destination == .waiting)
    #expect(waiting.taskMention?.spokenLabel == "Needs you, Refunds, Waiting for a builder.")
    let newer = PhoneChatCard(id: 2, kind: "control", label: "Refunds", state: "pending", task: "t-3", taskHeadline: "Needs you")
    let mentions = [saved, newer].compactMap(\.taskMention)
    #expect(mentions.first?.destination == .question(77))
    #expect(LeadTaskMention.newest(mentions) == [2])
    #expect(mentions.last?.action == "Review")
    #expect(try CompanionDemoFixtures.steps(task: SharedDemoFixtures.questionTask).question?.text == SharedDemoFixtures.question.sentence)
    #expect(ChatReplyWords.cardState(card.state) == "Confirmed")
    for state in ["confirmed", "dismissed", "expired"] {
        for headline in ["Ready", "Needs you", "Done"] {
            let receipt = PhoneChatCard(id: 1, kind: "task", label: "Refunds", state: state, task: "t-1", taskHeadline: headline)
            #expect(receipt.receiptTaskHeadline == (state == "confirmed" ? headline : nil))
            #expect((receipt.taskMention?.needsAttention(in: nil) == true) == (state == "confirmed" && headline == "Needs you"))
        }
    }
}

// chat.read after moving Second before First in src/companion/chat.test.ts.
@Test("Edit queue gets both waiting IDs in execution order, including after a round trip")
func waitingMessagesRoundTrip() throws {
    let json = #"""
{
  "v": 1,
  "key": "lead",
  "thread": {
    "kind": "lead"
  },
  "leadName": "Lead",
  "canSend": true,
  "problem": null,
  "busy": false,
  "waiting": [
    2,
    1
  ],
  "earlier": false,
  "messages": [
    {
      "id": 1,
      "role": "operator",
      "text": "First",
      "createdAt": "2026-11-28T12:00:00.000Z",
      "activity": null,
      "key": "00000000-0000-4000-8000-000000000001",
      "delivery": {
        "state": "waiting",
        "detail": "Waiting for your earlier messages…"
      },
      "cards": []
    },
    {
      "id": 2,
      "role": "operator",
      "text": "Second",
      "createdAt": "2026-11-28T12:00:00.000Z",
      "activity": null,
      "key": "00000000-0000-4000-8000-000000000002",
      "delivery": {
        "state": "saved",
        "detail": null
      },
      "cards": []
    }
  ]
}
"""#
    let chat = try JSONDecoder().decode(PhoneChat.self, from: Data(json.utf8))
    #expect(chat.messages.map(\.id) == [1, 2])
    #expect(chat.waiting == [2, 1])
    let restored = try JSONDecoder().decode(PhoneChat.self, from: JSONEncoder().encode(chat))
    #expect(restored.waiting == chat.waiting)
}

private let samplePhoneChat = #"""
{
  "v": 1, "key": "task:fix-login", "leadName": "Lead", "canSend": true, "problem": null, "busy": true, "earlier": true,
  "thread": { "kind": "task", "task": "fix-login", "title": "Fix login" },
  "messages": [
    { "id": 3, "role": "operator", "text": "Is it done?", "createdAt": "2026-11-28T10:00:00.000Z", "activity": null,
      "key": "K-1", "delivery": { "state": "waiting", "detail": "Waiting for your earlier messages…" }, "cards": [] },
    { "id": 4, "role": "assistant", "text": "Almost.", "createdAt": "2026-11-28T10:00:05.000Z", "activity": "Read 1 task",
      "truncated": true,
      "cards": [
        { "id": 7, "kind": "task", "label": "New task", "state": "pending", "lines": ["Add tests"], "said": null,
          "note": null, "task": null, "truncated": true },
        { "broken": true }
      ] },
    { "id": 5, "role": "system", "text": "unknown role is dropped", "createdAt": "x", "cards": [] },
    { "id": 6, "role": "operator", "text": "?", "createdAt": "x", "delivery": { "state": "teleported" }, "cards": [] }
  ]
}
"""#

@Test("A sample PhoneChat decodes; an unreadable message or card is dropped, an unknown delivery state reads as other")
func decodesPhoneChat() throws {
    let chat = try JSONDecoder().decode(PhoneChat.self, from: Data(samplePhoneChat.utf8))
    #expect(chat.key == "task:fix-login")
    #expect(chat.thread.thread == .task("fix-login"))
    #expect(chat.thread.title == "Fix login")
    #expect(chat.busy && chat.earlier && chat.canSend)
    #expect(chat.messages.map(\.id) == [3, 4, 6])
    #expect(chat.messages[0].delivery == ChatDelivery(state: .waiting, detail: "Waiting for your earlier messages…"))
    #expect(chat.messages[0].key == "K-1")
    #expect(chat.messages[1].truncated)
    #expect(chat.messages[1].cards.count == 1)
    #expect(chat.messages[1].cards[0].truncated)
    #expect(chat.messages[2].delivery?.state == .other)
}

@Test("Threads encode as the wire's {kind, task} and keys round-trip")
func threadEncoding() throws {
    let lead = String(decoding: try JSONEncoder().encode(ChatThread.lead), as: UTF8.self)
    #expect(lead == #"{"kind":"lead"}"#)
    let task = try JSONSerialization.jsonObject(with: try JSONEncoder().encode(ChatThread.task("t-1"))) as? [String: String]
    #expect(task == ["kind": "task", "task": "t-1"])
    #expect(ChatThread(key: "lead") == .lead)
    #expect(ChatThread(key: "task:t-1") == .task("t-1"))
    #expect(ChatThread(key: "task:") == nil)
    #expect(ChatThread(key: "other") == nil)
}

@Test("chat.send params carry the thread, the text and the tap's key")
func sendParams() throws {
    let data = try JSONEncoder().encode(LiveCompanionSource.chatSendParams(thread: .task("a"), text: "hi", idempotencyKey: "K"))
    let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(object["text"] as? String == "hi")
    #expect(object["idempotencyKey"] as? String == "K")
    #expect((object["thread"] as? [String: String]) == ["kind": "task", "task": "a"])
}

@Test("Watch records decode leniently: unknown kinds and broken turns are other")
func decodesWatchRecords() {
    let turn = ChatWatchRecord.decode(Data(#"{"k":"turn","thread":"lead","turn":4,"seq":2,"phase":"writing","status":"Writing…","text":"Hel","steps":[{"tools":[{"label":"Reading tasks","state":"running"}]}],"done":false,"ok":false}"#.utf8))
    guard case .turn(let snapshot) = turn else { Issue.record("not a turn"); return }
    #expect(snapshot.text == "Hel")
    #expect(snapshot.tools == [ChatTool(label: "Reading tasks", state: "running")])
    #expect(ChatWatchRecord.decode(Data(#"{"k":"changed","thread":"lead","seq":3}"#.utf8)) == .changed(thread: "lead", seq: 3))
    #expect(ChatWatchRecord.decode(Data(#"{"k":"cut","dropped":5}"#.utf8)) == .cut(dropped: 5))
    #expect(ChatWatchRecord.decode(Data(#"{"k":"future"}"#.utf8)) == .other)
    #expect(ChatWatchRecord.decode(Data(#"{"k":"turn","thread":"lead"}"#.utf8)) == .other)
    #expect(ChatWatchRecord.decode(Data("not json".utf8)) == .other)
}

// MARK: - The work behind an answer

private let savedWork = #"""
{ "id": 4, "role": "assistant", "text": "Ready.", "createdAt": "x", "cards": [], "work": { "v": 1, "ms": 14200, "parts": [
  { "kind": "say", "id": "s1", "text": "I'll check." },
  { "kind": "chart", "id": "x9", "rows": [1, 2] },
  { "kind": "work", "id": "w2", "summary": "Read 2 tasks", "calls": [
    { "id": "7:2:0", "label": "Read “Fix login”", "found": "finished", "state": "succeeded" },
    { "id": "7:2:1", "label": "Had trouble reading a task", "state": "failed", "reason": "It isn't in your projects." } ] }
] } }
"""#

@Test("Saved work decodes in order with the Mac's ids and survives the saved copy; a kind this build doesn't know is skipped")
func decodesSavedWork() throws {
    let message = try JSONDecoder().decode(PhoneChatMessage.self, from: Data(savedWork.utf8))
    let work = try #require(message.work)
    #expect(work.ms == 14_200)
    #expect(work.fold == nil)
    #expect(work.parts.map(\.rowID) == ["s1", "w2"])
    guard case .work(_, let summary, let calls) = work.parts[1] else { Issue.record("not a group"); return }
    #expect(summary == "Read 2 tasks")
    #expect(calls.map(\.found) == ["finished", nil])
    #expect(calls[1].state == "failed" && calls[1].reason == "It isn't in your projects.")
    #expect(try JSONDecoder().decode(PhoneChatMessage.self, from: JSONEncoder().encode(message)) == message)
}

@Test("Malformed, newer or missing work is no work, and the message still decodes", arguments: [
    #""work": "busy""#, #""work": { "v": 2, "ms": 1, "parts": [] }"#, #""work": { "v": 1, "parts": [] }"#,
    #""work": { "v": 1, "ms": 1, "parts": "none" }"#, #""work": null"#, #""activity": null"#,
])
func unreadableWorkIsAbsent(_ field: String) throws {
    let message = try JSONDecoder().decode(PhoneChatMessage.self, from: Data(#"{"id":1,"role":"assistant","text":"Hi","createdAt":"x",\#(field)}"#.utf8))
    #expect(message.text == "Hi")
    #expect(message.work == nil)
}

@Test("A routine update carries the one line that stands for it")
func routineUpdateFolds() throws {
    let message = try JSONDecoder().decode(PhoneChatMessage.self, from: Data(#"{"id":1,"role":"assistant","text":"Hi","createdAt":"x","automatic":true,"work":{"v":1,"ms":0,"parts":[],"fold":"“Fix login” finished"}}"#.utf8))
    #expect(message.work?.fold == "“Fix login” finished")
}

private func liveTurn(_ text: String, _ work: String) -> ChatTurnSnapshot? {
    let json = #"{"k":"turn","thread":"lead","turn":4,"seq":2,"text":"\#(text)","startedAt":1000,"done":false,"ok":false\#(work)}"#
    guard case .turn(let snapshot) = ChatWatchRecord.decode(Data(json.utf8)) else { return nil }
    return snapshot
}

@Test("A running turn's empty last sentence is the record's own text; any other part is drawn as sent")
func liveWorkWords() throws {
    let asked = #"{"kind":"say","id":"s1","text":"I'll check."}"#
    let writing = try #require(liveTurn("It is ready", #","work":{"v":1,"now":null,"parts":[\#(asked),{"kind":"say","id":"s2","text":""}]}"#))
    #expect(writing.startedAt == 1_000)
    #expect(writing.work?.now == nil)
    #expect(writing.workParts == [.say(id: "s1", text: "I'll check."), .say(id: "s2", text: "It is ready")])
    let reading = try #require(liveTurn("", #","work":{"v":1,"now":"Reading “Fix login”","parts":[\#(asked)]}"#))
    #expect(reading.work?.now == "Reading “Fix login”")
    #expect(reading.workParts.map(\.rowID) == ["s1"])
    // Finished: the last sentence arrives whole.
    let whole = try #require(liveTurn("", #","work":{"v":1,"now":null,"parts":[{"kind":"say","id":"s2","text":"It is ready."}]}"#))
    #expect(whole.workParts == [.say(id: "s2", text: "It is ready.")])
    let older = try #require(liveTurn("Hel", ""))
    #expect(older.work == nil && older.workParts.isEmpty && older.text == "Hel")
    #expect(try #require(liveTurn("Hel", #","work":[]"#)).work == nil)
}

@Test("Work times read as seconds, then minutes and seconds", arguments: [(0.4, "0s"), (14.2, "14s"), (59.9, "59s"), (125, "2m 5s"), (-3, "0s")])
func workTimes(_ seconds: Double, _ words: String) {
    #expect(ChatWork.time(seconds: seconds) == words)
}

// MARK: - Watch ordering

private func turn(_ thread: String, _ turn: Int, _ seq: Int, text: String = "", done: Bool = false) -> ChatWatchRecord {
    .turn(ChatTurnSnapshot(thread: thread, turn: turn, seq: seq, phase: "writing", text: text, done: done, ok: done))
}

@Test("A record for another thread never lands on the one shown")
func dropsWrongThread() {
    var state = ChatStreamState(threadKey: "lead")
    #expect(state.apply(turn("task:a", 1, 1, text: "x")) == .ignored)
    #expect(state.apply(.changed(thread: "task:a", seq: 2)) == .ignored)
    #expect(state.live == nil)
}

@Test("Records apply only when their seq is newer; an older turn never overwrites a newer one")
func orderingRules() {
    var state = ChatStreamState(threadKey: "lead")
    #expect(state.apply(turn("lead", 5, 1, text: "a")) == .updated)
    #expect(state.apply(turn("lead", 5, 3, text: "abc")) == .updated)
    #expect(state.apply(turn("lead", 5, 2, text: "ab")) == .ignored)
    #expect(state.live?.text == "abc")
    #expect(state.apply(turn("lead", 4, 9, text: "old turn")) == .ignored)
    #expect(state.live?.text == "abc")
    #expect(state.apply(.changed(thread: "lead", seq: 3)) == .ignored)
    #expect(state.apply(.changed(thread: "lead", seq: 4)) == .reread)
    #expect(state.apply(turn("lead", 6, 5, text: "next")) == .updated)
    #expect(state.newestTurn == 6)
}

@Test("A finished turn, a cut and a changed record each ask for a fresh read")
func rereadEffects() {
    var state = ChatStreamState(threadKey: "lead")
    #expect(state.apply(turn("lead", 1, 1, text: "done", done: true)) == .reread)
    #expect(state.apply(.cut(dropped: 3)) == .reread)
    #expect(state.apply(.changed(thread: nil, seq: nil)) == .reread)
}

@Test("A new stream counts seq from scratch but still refuses older turns; switching threads forgets everything")
func newStreamAndSwitch() {
    var state = ChatStreamState(threadKey: "lead")
    _ = state.apply(turn("lead", 7, 40))
    state.newStream()
    #expect(state.apply(turn("lead", 7, 1, text: "again")) == .updated)
    #expect(state.apply(turn("lead", 6, 2)) == .ignored)
    state.switchThread(to: "task:a")
    #expect(state.newestTurn == nil && state.live == nil)
    #expect(state.apply(turn("lead", 8, 3)) == .ignored)
    #expect(state.apply(turn("task:a", 1, 1)) == .updated)
}

// MARK: - Optimistic sends

private func message(_ id: Int, key: String? = nil) -> PhoneChatMessage {
    PhoneChatMessage(id: id, role: .operatorRole, text: "m\(id)", createdAt: "", key: key)
}

@Test("A send the Mac shows (by key, or by the message id it returned) replaces its bubble; others stay, oldest first")
func reconcilesOptimisticBubbles() {
    let t0 = Date(timeIntervalSince1970: 1_000)
    let outbox = [
        ChatOutboxEntry(key: "B", threadKey: "lead", text: "b", createdAt: t0.addingTimeInterval(2)),
        ChatOutboxEntry(key: "A", threadKey: "lead", text: "a", createdAt: t0),
        ChatOutboxEntry(key: "C", threadKey: "lead", text: "c", createdAt: t0.addingTimeInterval(3), state: .saved(message: 12, delivery: nil)),
        ChatOutboxEntry(key: "D", threadKey: "task:x", text: "other thread", createdAt: t0),
    ]
    let chat = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead"), messages: [message(10, key: "A"), message(12)])
    let items = ChatTimeline.merge(chat: chat, outbox: outbox, threadKeys: ["lead"])
    #expect(items.map(\.id) == ["m10", "m12", "pB"])
    #expect(ChatTimeline.settled(chat: chat, outbox: outbox) == ["A", "C"])
    #expect(ChatTimeline.merge(chat: nil, outbox: outbox, threadKeys: ["lead"]).map(\.id) == ["pA", "pB", "pC"])
}

@Test("Joined .message parts decode in order, keep rowID, and omit duplicate saved and local outbox rows without flicker")
func joinedMessagePartsOmitDuplicateRows() throws {
    let raw = #"""
    { "id": 10, "role": "assistant", "text": "Done.", "createdAt": "x", "cards": [], "work": { "v": 1, "ms": 9500, "parts": [
      { "kind": "say", "id": "s1", "text": "Checking notes." },
      { "kind": "message", "id": "m9", "message": 9, "text": "Also check GitHub commits" },
      { "kind": "say", "id": "s2", "text": "Checking commits too." }
    ] } }
    """#
    let savedAnswer = try JSONDecoder().decode(PhoneChatMessage.self, from: Data(raw.utf8))
    let work = try #require(savedAnswer.work)
    #expect(work.parts.map(\.rowID) == ["s1", "m9", "s2"])
    guard case .message(let partId, let messageNum, let text) = work.parts[1] else {
        Issue.record("expected .message work part")
        return
    }
    #expect(partId == "m9" && messageNum == 9 && text == "Also check GitHub commits")

    let t0 = Date(timeIntervalSince1970: 2_000)
    let firstPrompt = PhoneChatMessage(id: 8, role: .operatorRole, text: "Next improvements?", createdAt: "x", delivery: ChatDelivery(state: .answered))
    let joinedPrompt = PhoneChatMessage(id: 9, role: .operatorRole, text: "Also check GitHub commits", createdAt: "x", key: "k9", delivery: ChatDelivery(state: .answered))
    let savedOutbox = ChatOutboxEntry(key: "k9", threadKey: "lead", text: "Also check GitHub commits", createdAt: t0, state: .saved(message: 9, delivery: ChatDelivery(state: .waiting, detail: "Will be read next")))
    let sendingRaceOutbox = ChatOutboxEntry(key: "k11", threadKey: "lead", text: "Include releases", createdAt: t0.addingTimeInterval(1), state: .sending)
    let duplicateTextSecondSend = ChatOutboxEntry(key: "k12", threadKey: "lead", text: "Include releases", createdAt: t0.addingTimeInterval(2), state: .sending)

    // While running: live turn already joined message 9 and message 11 (before chat.read or chat.send caught up).
    let live = ChatTurnSnapshot(
        thread: "lead", turn: 4, seq: 3, phase: "working",
        work: ChatWork(parts: [
            .say(id: "s1", text: "Checking notes."),
            .message(id: "m9", message: 9, text: "Also check GitHub commits"),
            .message(id: "m11", message: 11, text: "Include releases"),
        ], now: "Searching GitHub")
    )
    let runningChat = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead"), busy: true, messages: [firstPrompt, joinedPrompt])
    let liveMerged = ChatTimeline.merge(chat: runningChat, outbox: [savedOutbox, sendingRaceOutbox, duplicateTextSecondSend], threadKeys: ["lead"], live: live)
    // Message 9 omitted from saved list and outbox; sendingRaceOutbox matched 1-to-1 by live join; second same-text send stays visible!
    #expect(liveMerged.map(\.id) == ["m8", "pk12"])

    // Once saved: message 9 stays omitted with live cleared (no flicker across live -> saved transition).
    let finishedChat = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead"), busy: false, messages: [firstPrompt, joinedPrompt, savedAnswer])
    let savedMerged = ChatTimeline.merge(chat: finishedChat, outbox: [savedOutbox], threadKeys: ["lead"], live: nil)
    #expect(savedMerged.map(\.id) == ["m8", "m10"])
    // What agents post is placed only under a row that is really there, never under the joined message or a local copy.
    #expect(ChatTimeline.anchors(savedMerged).map(\.0) == [8, 10])
    #expect(ChatTimeline.anchors(liveMerged).map(\.0) == [8])
    #expect(ChatTimeline.settled(chat: finishedChat, outbox: [savedOutbox]) == ["k9"])

    // Guard: an assistant message is never omitted even if a malformed work part references its id.
    let malformed = PhoneChatMessage(id: 20, role: .assistant, text: "Kept", createdAt: "x",
                                     work: ChatWork(ms: 1000, parts: [.message(id: "bad", message: 10, text: "bad")]))
    let guardedChat = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead"), messages: [firstPrompt, savedAnswer, malformed])
    #expect(ChatTimeline.merge(chat: guardedChat, outbox: [], threadKeys: ["lead"]).map(\.id) == ["m8", "m10", "m20"])
}

@Test("Waiting messages sent while Lead works partition after the live row, keeping the asked prompt before it")
func waitingMessagesPartitionAfterLiveRow() {
    let t0 = Date(timeIntervalSince1970: 3_000)
    let asked = ChatTimelineItem.message(PhoneChatMessage(id: 20, role: .operatorRole, text: "What needs me?", createdAt: "x", key: "k20", delivery: ChatDelivery(state: .replying)))
    let waitingSaved = ChatTimelineItem.message(PhoneChatMessage(id: 21, role: .operatorRole, text: "Check GitHub too", createdAt: "x", key: "k21", delivery: ChatDelivery(state: .waiting, detail: "Will be read next")))
    let sendingNow = ChatTimelineItem.pending(ChatOutboxEntry(key: "k22", threadKey: "lead", text: "One more thing", createdAt: t0, state: .sending))

    let liveLayout = ChatTimeline.partition(items: [asked, waitingSaved, sendingNow], hasLive: true, askedKey: "k20", waitingIDs: [21])
    #expect(liveLayout.beforeLive.map(\.id) == ["m20"])
    #expect(liveLayout.afterLive.map(\.id) == ["m21", "pk22"])

    let idleLayout = ChatTimeline.partition(items: [asked, waitingSaved, sendingNow], hasLive: false, askedKey: nil, waitingIDs: [21])
    #expect(idleLayout.beforeLive.map(\.id) == ["m20", "m21", "pk22"])
    #expect(idleLayout.afterLive.isEmpty)

    // When the initiating send is still in the outbox (askedKey matches), it stays above the live row.
    let initialPending = ChatTimelineItem.pending(ChatOutboxEntry(key: "k30", threadKey: "lead", text: "Start turn", createdAt: t0, state: .sending))
    let followUpPending = ChatTimelineItem.pending(ChatOutboxEntry(key: "k31", threadKey: "lead", text: "Follow up", createdAt: t0.addingTimeInterval(1), state: .sending))
    let startLayout = ChatTimeline.partition(items: [initialPending, followUpPending], hasLive: true, askedKey: "k30", waitingIDs: [])
    #expect(startLayout.beforeLive.map(\.id) == ["pk30"])
    #expect(startLayout.afterLive.map(\.id) == ["pk31"])

    let queued = ChatTimelineItem.pending(ChatOutboxEntry(key: "k30", threadKey: "lead", text: "Start turn",
        createdAt: t0, state: .saved(message: 30, delivery: ChatDelivery(state: .waiting))))
    let confirmed = ChatTimeline.partition(items: [queued], hasLive: true, askedKey: "k30", waitingIDs: [])
    #expect(confirmed.afterLive.map(\.id) == ["pk30"])
}

@Test("Stopped delivery state decodes cleanly and is never treated as not_sent")
func stoppedDeliveryStateDecodesCleanly() throws {
    let delivery = try JSONDecoder().decode(ChatDelivery.self, from: Data(#"{"state":"stopped","detail":null}"#.utf8))
    #expect(delivery.state == .stopped)
    #expect(delivery.state != .notSent)
}

@Test("Demo chat includes joined mid-answer, stopped answer with work, waiting delivery words, and interactive stop")
func demoChatCoversJoinedWaitingAndStopped() async throws {
    let source = DemoCompanionSource()
    let initial = try await source.chatRead(thread: .lead)
    let joinedAnswers = initial.messages.filter { msg in
        msg.work?.parts.contains(where: { if case .message = $0 { return true }; return false }) == true
    }
    #expect(!joinedAnswers.isEmpty)
    let joinedIDs = ChatTimeline.joinedMessageIDs(chat: initial)
    #expect(!joinedIDs.isEmpty)
    // Demo seed includes the operator row in messages, and ChatTimeline.merge omits its separate row.
    #expect(initial.messages.contains { $0.role == .operatorRole && joinedIDs.contains($0.id) })
    let merged = ChatTimeline.merge(chat: initial, outbox: [], threadKeys: ["lead"])
    #expect(!merged.contains { item in
        if case .message(let m) = item { return m.role == .operatorRole && joinedIDs.contains(m.id) }
        return false
    })
    let stopped = initial.messages.first { $0.role == .assistant && ChatReplyWords.splitStoppedNotice($0.text).stoppedNotice != nil }
    #expect(stopped?.work?.parts.isEmpty == false)

    // Interactive send while busy -> "Will be read next"; stop -> keeps work and never marks operator not_sent.
    let first = try await source.chatSend(thread: .task("t-demo-join-test"), text: "First question", idempotencyKey: UUID().uuidString.lowercased())
    #expect(first.delivery?.state == .saved)
    let second = try await source.chatSend(thread: .task("t-demo-join-test"), text: "Follow-up question", idempotencyKey: UUID().uuidString.lowercased())
    #expect(second.delivery == ChatDelivery(state: .waiting, detail: "Will be read next"))
    let afterWaiting = try await source.chatRead(thread: .task("t-demo-join-test"))
    #expect(afterWaiting.waiting?.contains(second.message) == true)
}

// MARK: - Drafts and the outbox on disk

private func temporaryStore() -> CompanionChatBookStore {
    CompanionChatBookStore(directory: FileManager.default.temporaryDirectory.appendingPathComponent("chat-tests-\(UUID().uuidString)"))
}

@Test("Drafts, the outbox and recents persist per pairing; another pairing reads an empty book; deleteAll forgets them")
func bookPersistence() throws {
    let store = temporaryStore()
    var book = CompanionChatBook(machineId: "m", deviceId: "d")
    book.setDraft("half a thought", for: "lead")
    book.outbox.append(ChatOutboxEntry(key: "K", threadKey: "lead", text: "hi", createdAt: Date(timeIntervalSince1970: 5)))
    book.noteOpened(.task("a"), title: "Task A", at: Date(timeIntervalSince1970: 6))
    book.cache(PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead")), for: "lead", at: Date(timeIntervalSince1970: 7))
    try store.save(book)
    let loaded = store.load(machineId: "m", deviceId: "d")
    #expect(loaded == book)
    #expect(store.load(machineId: "m", deviceId: "other").drafts.isEmpty)
    #expect(store.readableBook(machineId: "m", deviceId: "other")?.drafts.isEmpty == true)
    let file = store.directory.appendingPathComponent(CompanionChatBookStore.fileName(machineId: "m", deviceId: "d"))
    try Data("damaged".utf8).write(to: file)
    #expect(store.readableBook(machineId: "m", deviceId: "d") == nil)
    book.setDraft("", for: "lead")
    #expect(book.drafts["lead"] == nil)
    store.deleteAll()
    #expect(store.load(machineId: "m", deviceId: "d") == CompanionChatBook(machineId: "m", deviceId: "d"))
}

@Test("An ambiguous send retries only within 24 hours; past that it asks the person to check the conversation")
func retryHorizon() {
    let start = Date(timeIntervalSince1970: 0)
    let entry = ChatOutboxEntry(key: "K", threadKey: "lead", text: "hi", createdAt: start)
    #expect(entry.withinRetryHorizon(now: start.addingTimeInterval(23 * 3_600)))
    #expect(!entry.withinRetryHorizon(now: start.addingTimeInterval(24 * 3_600)))
    var book = CompanionChatBook(machineId: "m", deviceId: "d")
    #expect(book.nextRetry(excluding: []) == nil)
    let emptyChanged = book.expireRetries(now: start)
    #expect(!emptyChanged)
    book.outbox = [entry, ChatOutboxEntry(key: "S", threadKey: "lead", text: "x", createdAt: start, state: .notSent(reason: "no"))]
    #expect(book.nextRetry(excluding: ["K"]) == nil)
    #expect(book.nextRetry(excluding: [])?.key == "K")
    let beforeDeadline = book.expireRetries(now: start.addingTimeInterval(23 * 3_600))
    #expect(!beforeDeadline)
    #expect(book.outbox[0].state == .sending)
    let atDeadline = book.expireRetries(now: start.addingTimeInterval(24 * 3_600))
    #expect(atDeadline)
    let afterDeadline = book.expireRetries(now: start.addingTimeInterval(25 * 3_600))
    #expect(!afterDeadline)
    #expect(book.nextRetry(excluding: []) == nil)
    #expect(book.outbox[0].state == .unconfirmed)
    #expect(book.outbox[1].state == .notSent(reason: "no"))
    #expect(ChatOutboxEntry.retryDelay(attempt: 1) == 2)
    #expect(ChatOutboxEntry.retryDelay(attempt: 99) == 60)
}

@Test("Recents keep the newest first without duplicates; the cache keeps the newest threads")
func recentsAndCacheBounds() {
    var book = CompanionChatBook(machineId: "m", deviceId: "d")
    book.noteOpened(.task("a"), title: "A", at: Date(timeIntervalSince1970: 1))
    book.noteOpened(.task("b"), title: "B", at: Date(timeIntervalSince1970: 2))
    book.noteOpened(.task("a"), title: "A2", at: Date(timeIntervalSince1970: 3))
    #expect(book.recents.map(\.id) == ["task:a", "task:b"])
    #expect(book.recents[0].title == "A2")
    for index in 0..<10 {
        book.cache(PhoneChat(key: "task:\(index)", thread: PhoneChatThreadInfo(kind: "task", task: "\(index)")),
                   for: "task:\(index)", at: Date(timeIntervalSince1970: Double(index)))
    }
    #expect(book.chats.count == CompanionChatBook.maxCachedThreads)
    #expect(book.chats["task:9"] != nil && book.chats["task:0"] == nil)
}

@Test("Handoff to the Mac's chat names the thread and refuses unsafe ids")
func chatHandoff() throws {
    let response = """
    {"pins":[{"leadId":"26612680-3df1-4345-b5e2-49bb9bc2b199","name":"Design","status":"paused",
              "avatar_shape":"clover","avatar_color":"berry","avatar_accessory":"sprout","domain_summary":"User experience"},
             {"leadId":"lead:42","name":"Lead","thread":42}]}
    """
    let pins = try JSONDecoder().decode(LeadPins.self, from: Data(response.utf8)).pins
    try #require(pins.count == 2)
    #expect(pins.map(\.personal) == [false, true])
    #expect([pins[0].shape, pins[0].color, pins[0].accessory, pins[0].domain] == ["clover", "berry", "sprout", "User experience"])
    let lead = pins[0].id
    #expect(CompanionHandoff.leadURL(consoleUrl: "https://example.org", leadId: lead)?.absoluteString == "https://example.org/chat?lead=" + lead)
    #expect(CompanionHandoff.leadURL(consoleUrl: "https://example.org", leadId: pins[1].id) == nil)
    #expect(CompanionHandoff.leadURL(consoleUrl: "https://example.org/path", leadId: lead) == nil)
    #expect(CompanionHandoff.chatURL(consoleUrl: "http://127.0.0.1:4180", thread: .lead)?.absoluteString == "http://127.0.0.1:4180/chat")
    #expect(CompanionHandoff.chatURL(consoleUrl: "http://127.0.0.1:4180", thread: .task("fix-1"))?.absoluteString == "http://127.0.0.1:4180/chat?task=fix-1")
    #expect(CompanionHandoff.chatURL(consoleUrl: "http://127.0.0.1:4180", thread: .task("../x")) == nil)
    #expect(CompanionHandoff.chatURL(consoleUrl: "javascript:alert(1)", thread: .lead) == nil)
}

@Test("An earlier conversation: its thread key round-trips, chat.read lists earlier ones, and a past read decodes read only")
func earlierConversations() throws {
    #expect(ChatThread(key: "past:42") == .past(42))
    #expect(ChatThread(key: "past:x") == nil)
    let encoded = try JSONEncoder().encode(ChatThread.past(42))
    #expect(try JSONDecoder().decode(ChatThread.self, from: encoded) == .past(42))
    #expect(String(data: encoded, encoding: .utf8)?.contains("\"kind\":\"past\"") == true)
    let json = """
    {"v":1,"key":"past:42","thread":{"kind":"past","id":42,"title":"Earlier conversation","endedAt":"2026-12-13T10:00:00.000Z"},
     "leadName":"Lead","canSend":false,"problem":null,"busy":false,"earlier":false,"messages":[],
     "conversations":[{"id":42,"title":"Plan the release","place":null,"at":"2026-12-13T09:00:00.000Z"},{"id":7,"bad":true}]}
    """
    let chat = try JSONDecoder().decode(PhoneChat.self, from: Data(json.utf8))
    #expect(chat.thread.thread == .past(42))
    #expect(chat.thread.endedAt == "2026-12-13T10:00:00.000Z")
    #expect(chat.canSend == false)
    #expect(chat.conversations.map(\.id) == [42])
    #expect(CompanionHandoff.chatURL(consoleUrl: "http://127.0.0.1:4180", thread: .past(42))?.absoluteString == "http://127.0.0.1:4180/chat?past=42")
}

@Test("The demo lead saves a send once per key and streams its reply before it joins the conversation")
func demoChatStreams() async throws {
    let source = DemoCompanionSource()
    let thread = ChatThread.task("demo-\(UUID().uuidString.prefix(8))")
    let first = try await source.chatSend(thread: thread, text: "  How is it going?  ", idempotencyKey: "K1")
    let again = try await source.chatSend(thread: thread, text: "How is it going?", idempotencyKey: "K1")
    #expect(!first.replayed && again.replayed && again.message == first.message)
    var state = ChatStreamState(threadKey: thread.key)
    var sawText = false
    for try await record in try await source.watchChat(thread: thread) {
        let effect = state.apply(record)
        if effect == .updated, state.live?.text.isEmpty == false { sawText = true }
        if case .changed = record { break }
    }
    #expect(sawText)
    let chat = try await source.chatRead(thread: thread)
    #expect(chat.messages.map(\.role) == [.operatorRole, .assistant])
    #expect(chat.messages[0].delivery?.state == .answered)
    #expect(chat.messages[0].key == "K1")

    let crewThread = ChatThread.project(UUID().uuidString)
    let sent = try await source.chatSend(thread: crewThread, text: "Check the empty list.", idempotencyKey: UUID().uuidString, crew: 8)
    let saved = try await source.chatRead(thread: crewThread)
    #expect(saved.messages.first { $0.id == sent.message }?.crew == LeadMessageCrew(board: 8, job: "Empty states"))
}

@Test("Replies split into prose and fenced code; bullets and headings become plain forms; an open fence is code so far")
func splitsReplyMarkdown() {
    let citations = PageCitations("```example```\n```\n[[run:1|Code]]\n```\n[[run:2|Build]]")
    let page = ChatMarkdown.blocks(citations.markdown, page: true)
    #expect(page.contains(.code(language: nil, text: "[[run:1|Code]]")))
    #expect(citations.labels == ["Build"])
    let blocks = ChatMarkdown.blocks("# Plan\n- one\n  * two\n\n```swift\nlet x = 1\n```\nDone.\n```\nhalf")
    #expect(blocks == [
        .prose("**Plan**\n• one\n  • two"),
        .code(language: "swift", text: "let x = 1"),
        .prose("Done."),
        .code(language: nil, text: "half"),
    ])
}

// MARK: Access refusals (review round 2)

@Test("Refusal codes: a viewer is every conversation, a read's not_found and a watch's not_found or denied are the thread")
func refusalCodes() {
    #expect(ChatAccessRefusal.of(code: "not_approver") == .notApprover)
    #expect(ChatAccessRefusal.of(code: "not_found") == .thread)
    #expect(ChatAccessRefusal.of(code: "denied") == .thread)
    for code in ["deadline_exceeded", "standing_revoked", "rate_limited", "handler_error"] { #expect(ChatAccessRefusal.of(code: code) == nil) }
}

@Test("A read already in flight when the Mac refuses can't land: its ticket is void after the refusal")
func refusalVoidsReadsInFlight() {
    var gate = ChatReadGate()
    let inFlight = gate.ticket()
    #expect(gate.admits(inFlight))
    gate.invalidate() // the refusal
    #expect(!gate.admits(inFlight)) // the delayed successful read is dropped, never applied
    #expect(gate.admits(gate.ticket()))
}

@Test("A refused thread leaves memory and disk: an offline reopen shows nothing of it; drafts stay, retries stop")
func refusalForgetsThread() throws {
    let store = temporaryStore()
    defer { try? FileManager.default.removeItem(at: store.directory) }
    var book = CompanionChatBook(machineId: "m", deviceId: "d")
    let at = Date(timeIntervalSince1970: 7)
    book.cache(PhoneChat(key: "task:root", thread: PhoneChatThreadInfo(kind: "task", task: "root")), for: "task:child", at: at)
    book.cache(PhoneChat(key: "task:root", thread: PhoneChatThreadInfo(kind: "task", task: "root")), for: "task:root", at: at)
    book.cache(PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead")), for: "lead", at: at)
    book.noteOpened(.task("child"), title: "A task", at: at)
    book.setDraft("my own words", for: "task:child")
    book.outbox.append(ChatOutboxEntry(key: "K", threadKey: "task:root", text: "hi", createdAt: at))
    try store.save(book)

    book.forget(.thread, threadKeys: ["task:child", "task:root"])
    try store.save(book)
    let reopened = store.load(machineId: "m", deviceId: "d")
    #expect(reopened.chats["task:child"] == nil)
    #expect(reopened.chats["task:root"] == nil)
    #expect(reopened.chats["lead"] != nil)
    #expect(reopened.recents.isEmpty)
    #expect(reopened.drafts["task:child"] == "my own words")
    guard case .notSent = reopened.outbox.first?.state else { Issue.record("a send to a refused thread must stop retrying"); return }

    var viewer = reopened
    viewer.forget(.notApprover, threadKeys: [])
    #expect(viewer.chats.isEmpty)
}

@Test("Two tasks of one family cache the root's conversation under both keys: refusing one removes both, after save and reload")
func refusalRemovesAliases() throws {
    let store = temporaryStore()
    defer { try? FileManager.default.removeItem(at: store.directory) }
    var book = CompanionChatBook(machineId: "m", deviceId: "d")
    let at = Date(timeIntervalSince1970: 7)
    let root = PhoneChat(key: "task:root", thread: PhoneChatThreadInfo(kind: "task", task: "root"))
    book.cache(root, for: "task:a", at: at)
    book.cache(root, for: "task:b", at: at)
    book.cache(PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead")), for: "lead", at: at)
    book.noteOpened(.task("a"), title: "A", at: at)
    book.noteOpened(.task("b"), title: "B", at: at)
    book.outbox.append(ChatOutboxEntry(key: "K", threadKey: "task:b", text: "hi", createdAt: at))
    let refused = book.forget(.thread, threadKeys: ["task:a"])
    #expect(refused.isSuperset(of: ["task:a", "task:b", "task:root"]))
    try store.save(book)
    let reopened = store.load(machineId: "m", deviceId: "d")
    #expect(reopened.chats["task:a"] == nil)
    #expect(reopened.chats["task:b"] == nil)
    #expect(reopened.chats["lead"] != nil)
    #expect(reopened.recents.isEmpty)
    guard case .notSent = reopened.outbox.first?.state else { Issue.record("a send to an alias of a refused thread must stop retrying"); return }
}

@Test("A send refused late for thread X, while Y is on screen, clears X only; a viewer refusal reaches the screen")
func lateSendRefusalClearsOnlyItsThread() {
    var book = CompanionChatBook(machineId: "m", deviceId: "d")
    let at = Date(timeIntervalSince1970: 7)
    book.cache(PhoneChat(key: "task:x", thread: PhoneChatThreadInfo(kind: "task", task: "x")), for: "task:x", at: at)
    book.cache(PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead")), for: "lead", at: at)
    // The send's own thread, captured when it was sent; the screen shows the lead conversation.
    let refused = book.forget(.thread, threadKeys: ["task:x"])
    #expect(!ChatAccessRefusal.thread.affects(screenKeys: ["lead"], refused: refused))
    #expect(ChatAccessRefusal.thread.affects(screenKeys: ["task:x"], refused: refused))
    #expect(book.chats["task:x"] == nil)
    #expect(book.chats["lead"] != nil)
    #expect(ChatAccessRefusal.notApprover.affects(screenKeys: ["lead"], refused: []))
}

@Test("Project chat and a pending send keep their project key through storage and Noise")
func projectThreadWire() throws {
    let id = "p0123456789abcdef"
    let data = Data(#"{"kind":"project","project":"p0123456789abcdef"}"#.utf8)
    let thread = try JSONDecoder().decode(ChatThread.self, from: data)
    #expect(thread.key == "project:" + id)
    #expect(ChatThread(key: thread.key) == thread)
    #expect(try JSONDecoder().decode(PhoneChatThreadInfo.self, from: JSONEncoder().encode(thread)).thread == thread)
    #expect(thread != .task(id))
    #expect(CompanionHandoff.chatURL(consoleUrl: "https://example.org", thread: thread) == nil)
}

@Test("Home opens a draft for the lead without replacing earlier work or touching a task conversation")
func homeDraftTransfer() throws {
    var book = CompanionChatBook(machineId: "one", deviceId: "phone")
    book.setDraft("For the builder", for: ChatThread.task("t1").key)
    book.setDraft("Earlier question", for: ChatThread.lead.key)
    book.homeDraft = "Can we ship?"
    book = try JSONDecoder().decode(CompanionChatBook.self, from: JSONEncoder().encode(book))
    book.moveHomeDraftToLead()
    #expect(book.drafts[ChatThread.lead.key] == "Earlier question\nCan we ship?")
    #expect(book.drafts[ChatThread.task("t1").key] == "For the builder")
    #expect(book.homeDraft == nil && book.outbox.isEmpty)

    let messages = [
        PhoneChatMessage(id: 1, role: .operatorRole, text: "Review the changes", createdAt: ""),
        PhoneChatMessage(id: 2, role: .assistant, text: "Ready for review", createdAt: ""),
    ]
    let excerpt = try #require(ChatContinuation.excerpt(messages, source: "Studio"))
    #expect(excerpt.contains("Review the changes") && excerpt.contains("Ready for review"))
    let occupied = book.prepareContinuation(excerpt, destination: "one\u{0}phone")
    #expect(!occupied)
    #expect(book.drafts["lead"] == "Earlier question\nCan we ship?")
    var other = CompanionChatBook(machineId: "two", deviceId: "phone")
    let wrongMac = other.prepareContinuation(excerpt, destination: "one\u{0}phone")
    #expect(!wrongMac)
    let secret = other.prepareContinuation("/secret NAME private", destination: "two\u{0}phone")
    #expect(!secret)
    let prepared = other.prepareContinuation(excerpt, destination: "two\u{0}phone")
    #expect(prepared)
    #expect(other.drafts["lead"] == excerpt && other.outbox.isEmpty)
    let long = PhoneChatMessage(id: 3, role: .assistant, text: String(repeating: "📱", count: 3000), createdAt: "")
    let clipped = try #require(ChatContinuation.excerpt([long], source: "Studio"))
    #expect(clipped.utf16.count <= ChatLimits.maxCharacters && clipped.hasSuffix("…"))
}

@Test("Reattaching after completion cannot revive a finished reply and the next turn starts immediately")
func finishedChatWatch() {
    var state = ChatStreamState(threadKey: "lead")
    #expect(state.apply(turn("lead", 7, 8, done: true)) == .reread)
    state.clearLive()
    state.newStream()
    #expect(state.apply(turn("lead", 7, 1, text: "late")) == .ignored)
    #expect(state.apply(turn("lead", 8, 2, text: "next")) == .updated)
    #expect(state.live?.text == "next")
}

@Test("A replacement Lead screen, sheet dismissal and background return keep the right watch")
func chatWatchLifetime() {
    let first = UUID(), second = UUID()
    var life = ChatWatchLifetime()
    life.appeared(first)
    life.appeared(second)
    life.disappeared(first)
    #expect(life.active)
    life.disappeared(second)
    #expect(!life.active)
    life.appeared(second)
    life.setForeground(false)
    #expect(!life.active)
    life.setForeground(true)
    #expect(life.active)
}

@Test func aRefusedChatWatchIsRetriedLessAndLessOften() {
    var retry = ChatWatchRetry()
    #expect((0..<6).map { _ in retry.next() } == [1, 2, 4, 8, 15, 15])
    retry.reset()
    #expect(retry.next() == 1)
}

@Test("Quiet replies recover once, even if reattachment replays the same snapshot")
func quietChatWatch() {
    var check = ChatWatchFreshness()
    let start = ContinuousClock.now
    func sample(_ second: Int, text: String) -> Bool {
        check.needsRecovery(busy: true, live: ChatTurnSnapshot(thread: "lead", turn: 2, seq: second,
            phase: "writing", text: text), now: start + .seconds(second))
    }
    #expect(!sample(0, text: "First"))
    #expect(sample(5, text: "First"))
    #expect(!sample(12, text: "First"))
    #expect(!sample(13, text: "Next"))
    #expect(sample(18, text: "Next"))
    let idle = check.needsRecovery(busy: false, live: nil, now: start + .seconds(30))
    #expect(!idle)
}

@Test("A navigation card shares its task action, while distinct actions and other tasks keep their identities")
func taskNavigationCard() throws {
    let data = Data(#"{"id":12,"role":"assistant","text":"Saved","automatic":true,"details":["Read"],"cards":[{"id":1,"kind":"control","task":"a","state":"pending","label":"Task A","lines":["Task A"]},{"id":2,"kind":"task_action","task":"a","state":"pending","label":"Retry","canConfirm":true},{"id":3,"kind":"control","task":"b","state":"pending","label":"Task B"},{"id":4,"kind":"task_action","task":"a","state":"pending","label":"Stop","canConfirm":true},{"id":5,"kind":"control","task":"b","state":"pending","label":"Task B"}]}"#.utf8)
    let message = try JSONDecoder().decode(PhoneChatMessage.self, from: data)
    #expect(message.automatic == true && message.details == ["Read"])
    #expect(message.visibleCards.map(\.id) == [2, 3, 4, 5])
    #expect(message.cards.count == 5)
    // Its findings and its result open the same page, so the task is one row.
    #expect(message.taskShortcuts.map(\.id) == [3])

    let result = Data(#"{"id":5,"kind":"control","task":"a","destination":{"result":{"task":"a","run":31}}}"#.utf8)
    let card = try JSONDecoder().decode(PhoneChatCard.self, from: result)
    #expect(!card.opensTask)
    #expect(card.destination == .result(task: "a", run: 31))
    let cut = Data(#"{"id":6,"kind":"action","truncated":true,"canConfirm":true,"destination":{"flowCard":{"flow":3,"card":9}}}"#.utf8)
    let receipt = try JSONDecoder().decode(PhoneChatCard.self, from: cut)
    #expect(!receipt.canConfirm && receipt.approval == nil)
    #expect(receipt.destination == .flowCard(flow: 3, card: 9))
}

@Test("Older chat data decodes without offering a cost review")
func ignoresLegacyCostTurn() throws {
    let data = Data(#"{"key":"lead","thread":{"kind":"lead"},"canSend":false,"costTurn":37,"messages":[{"id":4,"role":"assistant","text":"Ready for review.","automatic":true,"updateTitle":"Automatic update · 2 tasks","earlierUpdate":true}]}"#.utf8)
    let chat = try JSONDecoder().decode(PhoneChat.self, from: data)
    #expect(!chat.canSend)
    #expect(chat.messages.first?.earlierUpdate == true)
    #expect(chat.costTurn == nil)
    #expect(chat.recovery == nil)
    let setup = Data(#"{"key":"lead","thread":{"kind":"lead"},"canSend":false,"recovery":"lead"}"#.utf8)
    #expect(try JSONDecoder().decode(PhoneChat.self, from: setup).recovery == "lead")
}

@Test("A delayed start cannot replace a later chat or reopen over Lead")
func directChatSelection() {
    var selection = DirectChat.Selection()
    let first = selection.generation
    selection.id = "exports"
    selection.started("totals", at: first)
    #expect(selection.id == "exports")
    selection.openLead()
    #expect(selection.id == nil)
    selection.started("totals", at: first)
    #expect(selection.id == nil)
    let second = selection.generation
    selection.openLead()
    selection.started("totals", at: second)
    #expect(selection.id == nil)
    selection.started("totals", at: selection.generation)
    #expect(selection.id == "totals")
}

@Test("Direct Chat preserves passkey and access refusals")
func directRefusals() {
    let refusal = ApprovalLocalRefusal("Unlock approvals first.")
    #expect(CompanionCopy.loadFailure(refusal) == refusal.message)
    for code in ["not_allowed", "not_approver", "passkey_step_up_required"] {
        let error = CompanionRPCError(code: code, message: "Only the owner can do this.")
        #expect(CompanionCopy.loadFailure(error) == error.message)
        #expect(!CompanionCopy.loadFailure(CompanionRPCError(code: code, message: "")).isEmpty)
    }
}

@Test("Direct cards keep the complete prompt and never expose an action on a clipped card")
func directCardDecoding() throws {
    let card = #"{"id":7,"state":"pending","lines":["Full prompt"],"direct":{"reply":false,"stamp":"saved"},"truncated":false}"#
    let decode = { (json: String) in try JSONDecoder().decode(PhoneChatCard.self, from: Data(json.utf8)) }
    #expect(try decode(card).direct?.stamp == "saved")
    #expect(try decode(card.replacingOccurrences(of: "pending", with: "confirming")).showsTapRefusal)
    let held = try decode(#"{"id":7,"state":"confirmed","direct":{"reply":true,"held":true,"threadId":"chat"}}"#)
    #expect(held.direct?.held == true && held.direct?.queued != true)
    #expect(!held.showsTapRefusal)
    #expect(held.direct?.queueState == "Held")
    let queued = try decode(#"{"id":7,"state":"confirmed","note":"Queued on Mac","direct":{"reply":true,"queued":true,"threadId":"chat"}}"#)
    #expect(queued.direct?.message == nil && queued.direct?.queueState == "Waiting" && queued.note == "Queued on Mac")
    #expect(queued.direct?.awaitingReceipt == true)
    for state in ["sent", "received", "held", "used", "failed", "stopped"] {
        let card = try decode(#"{"id":7,"state":"confirmed","direct":{"reply":true,"receipt":"\#(state)","threadId":"chat"}}"#)
        #expect(card.direct?.awaitingReceipt == ["sent", "received", "held"].contains(state))
        #expect(ThreadReceipt.words(state, agent: "Codex") != nil)
    }
    let key = DirectChat.cardKey(7, stamp: "saved")
    #expect(UUID(uuidString: key) != nil)
    #expect(DirectChat.cardKey(7, stamp: "saved") == key)
    #expect(DirectChat.cardKey(8, stamp: "saved") != key)
    #expect(DirectChat.cardKey(7, stamp: "changed") != key)
    #expect(try decode(card.replacingOccurrences(of: "false", with: "true")).direct == nil)
    #expect(try decode(#"{"id":7,"state":"confirmed","direct":{"reply":true,"threadId":"chat"}}"#).direct?.threadId == "chat")
    let diff = try JSONDecoder().decode(DirectDiff.self, from: Data(#"{"files":[{"file":0,"path":"a","meta":[],"hunks":[]}],"truncated":false}"#.utf8))
    #expect(diff.files.first?.path == "a")
    let later = try JSONDecoder().decode(DirectDiff.self, from: Data(#"{"files":[],"truncated":false}"#.utf8))
    var book = CompanionChatBook(machineId: "test", deviceId: "phone")
    let quote = "a:4\n```\nold\n```\n"
    let message = quote + "Keep this."
    book.setDraft(message, for: "direct:chat")
    book.rememberQuote(quote, diff: diff, thread: "chat")
    let restored = try JSONDecoder().decode(CompanionChatBook.self, from: JSONEncoder().encode(book))
    #expect(restored.checkingQuotes(in: message, thread: "chat", latest: diff) == message)
    #expect(restored.checkingQuotes(in: message, thread: "another", latest: later) == message)
    let marked = restored.checkingQuotes(in: message, thread: "chat", latest: later)
    #expect(marked != message && marked.hasSuffix(message))
    #expect(restored.checkingQuotes(in: marked, thread: "chat", latest: later) == marked)
    book.setDraft("", for: "direct:chat")
    #expect(book.directQuotes?["chat"] == nil)
}

@Test("Only visible running chats poll, using the latest version through unchanged replies")
@MainActor func directFollow() async throws {
    let read = { (running: Bool) in
        try JSONDecoder().decode(DirectRead.self, from: Data(#"{"chat":{"id":"chat","title":"Totals","agent":"Codex","project":"Shop","changed":0,"readOnly":false},"version":"v1","running":\#(running),"stopping":false,"held":false,"earlier":false,"turns":[{"id":1,"prompt":"Check totals","reply":"Working","status":"running","truncated":false}]}"#.utf8))
    }
    let unchanged = try JSONDecoder().decode(DirectRead.self, from: Data(#"{"unchanged":true}"#.utf8))
    var requests: [String?] = []
    var updates: [Bool] = []
    try await DirectChat.follow(visible: { true }, read: { version in
        requests.append(version)
        return requests.count == 2 ? unchanged : try read(requests.count == 1)
    }, update: { updates.append($0.running) }, wait: {})
    #expect(requests == [nil, "v1", "v1"])
    #expect(updates == [true, false])
    var visible = true
    var reads = 0
    try await DirectChat.follow(visible: { visible }, read: { _ in reads += 1; return try read(true) },
                                update: { _ in }, wait: { visible = false })
    #expect(reads == 1)

    try await DirectChat.follow(pushed: true, visible: { true }, read: { _ in reads += 1; return try read(true) },
                                update: { _ in }, wait: { Issue.record("A live stream must replace polling") })
    #expect(reads == 2)

    var attempts = 0
    updates = []
    try await DirectChat.follow(visible: { true }, read: { _ in
        attempts += 1
        if attempts == 2 || attempts == 3 { throw URLError(.networkConnectionLost) }
        return try read(attempts == 1)
    }, update: { updates.append($0.running) }, wait: {})
    #expect(attempts == 4)
    #expect(updates == [true, false])
    await #expect(throws: CompanionRPCError.self) {
        var first = true
        try await DirectChat.follow(visible: { true }, read: { _ in
            defer { first = false }
            if first { return try read(true) }
            throw CompanionRPCError(code: "not_allowed", message: "No")
        }, update: { _ in }, wait: {})
    }
}

@Test("Thread progress keeps reported positions, drops stale plans and ages locally")
func threadFacts() throws {
    func card(_ live: String) throws -> ThreadCard {
        let json = #"{"id":"test","agent":"Codex","title":"Check totals","project":"Shop","changed":0,"readOnly":false,"live":\#(live)}"#
        return try ThreadCard(JSONDecoder().decode(DirectChatSummary.self, from: Data(json.utf8)))
    }
    let working = try card(#"{"state":"running","signalAt":"2026-03-14T01:02:03.000Z","steps":[{"state":"completed"},{"state":"in_progress"}]}"#)
    let start = try #require(working.signal)
    #expect(working.steps.allSatisfy { $0.title == nil })
    #expect(working.summary == "Codex, step 2 of 2")
    #expect(working.state == "Step 2 of 2" && working.mark == "codex")
    let waiting = try card(#"{"state":"running","startedAt":"2026-03-14T00:02:03Z","signalAt":null}"#)
    #expect(waiting.summary == "Waiting for Codex" && waiting.state == "Waiting for Codex")
    #expect(waiting.age(at: start) == nil && !waiting.quiet(at: start))
    let stopped = try card(#"{"state":"stopped","problem":null,"steps":[{"state":"in_progress"}]}"#)
    #expect(stopped.steps.isEmpty && stopped.activity == nil && stopped.age(at: start) == nil)
    #expect(working.status.group == .busy)
    #expect(working.steps.map(\.state) == ["completed", "in_progress"])
    #expect(working.age(at: start.addingTimeInterval(-1)) == nil)
    #expect(!working.quiet(at: start.addingTimeInterval(299)))
    #expect(working.quiet(at: start.addingTimeInterval(300)))
    let active = try card(#"{"state":"running","activity":"Reading a file"}"#)
    #expect(active.steps.isEmpty && active.signal == nil)
    let held = try card(#"{"state":"held","steps":[{"state":"in_progress"}]}"#)
    #expect(held.status.group == .waiting && held.steps.isEmpty)
    let asking = try card(#"{"state":"asking","activity":"Choose a branch"}"#)
    for thread in [active, working, held, asking, stopped, try card(#"{"state":"completed"}"#)] {
        for offline in [false, true] {
            let cached = thread.rowState(offline: offline, stale: true)
            #expect(cached.tone == .neutral)
            #expect(cached.state == (offline ? "Mac unreachable" : "Cached"))
            #expect(cached.spoken == cached.state)
        }
    }
    #expect(active.rowState(offline: false, stale: false).state == "Reading a file")
    #expect(asking.rowState(offline: false, stale: false).tone == .needs)
    #expect(try card(#"{"state":"completed"}"#).status.group == .finished)
    #expect(ThreadReceipt.words("unknown", agent: "Codex") == nil)
}

@Test("A stopped receipt is neutral unless the Mac reported a real problem")
func directStoppedTurn() throws {
    func turn(_ extra: String) throws -> DirectTurn {
        let json = #"{"id":1,"prompt":"Check totals","reply":"","status":"stopped","truncated":false,\#(extra)}"#
        return try JSONDecoder().decode(DirectTurn.self, from: Data(json.utf8))
    }
    #expect(try turn(#""receipt":"stopped","problem":null"#).stoppedByUser)
    #expect(try turn(#""problem":"Stopped""#).stoppedByUser)
    #expect(try !turn(#""receipt":"stopped","problem":"The agent reached its spending limit.""#).stoppedByUser)
}

@Test("Threads keeps unassigned work, puts queued tasks after live work and searches across sections")
func threadSections() {
    let question = WorkRow(provider: "claude", id: "ask", title: "Shop layout", href: "/t/ask", project: "Store",
                           age: "", status: .init(label: "Question", tone: .attention, token: "question"),
                           word: .init(word: "Answer", tone: .needs), group: .decide, rank: 0)
    let queued = WorkRow(id: "next", title: "Shop prices", href: "/t/next", age: "",
                         status: .init(label: "Queued", tone: .neutral, token: "queued"),
                         word: .init(word: "Queued", tone: .none), group: .rest, rank: 2)
    let direct = DirectChatSummary(id: "chat", agent: "Codex", title: "Shop hours", project: "Site",
                                   live: ThreadLive(state: "completed"))
    let live = DirectChatSummary(id: "live", agent: "Claude", title: "Payment", project: "Store",
                                 live: ThreadLive(state: "running"))
    func results(_ query: String, project: String? = nil) -> [ThreadCard] {
        var sections = ThreadSections(query: query, project: project)
        sections.add(ThreadCard(queued, tile: nil, fallbackProject: project))
        sections.add(ThreadCard(direct))
        sections.add(ThreadCard(live))
        sections.add(ThreadCard(question, tile: nil))
        return ThreadSections.order.flatMap { sections.rows($0) }
    }
    #expect(results("").map(\.id) == [.task("ask"), .direct("live"), .task("next"), .direct("chat")])
    let matches = results(" SHOP ")
    #expect(matches.map(\.id) == [.task("ask"), .task("next"), .direct("chat")])
    #expect(matches.map(\.provider) == ["claude", nil, "codex"])
    #expect(matches.first?.stateWords == "Needs answer")
    let cached = matches.first?.rowState(offline: true, stale: false)
    #expect(cached?.state == "Mac unreachable")
    #expect(cached?.tone == .neutral)
    #expect(results("hasn’t started").map(\.id) == [.task("next")])
    #expect(results("shop", project: "Store").map(\.id) == [.task("ask"), .task("next")])
    #expect(results("prices").map(\.id) == [.task("next")])
    #expect(results("Store", project: "Store").last?.id == .task("next"))
    #expect(results("missing").isEmpty)
    let copilot = DirectChatSummary(id: "copilot", agent: "GitHub Copilot", title: "Payment", project: "Store")
    #expect(ThreadCard(copilot).provider == "copilot")
}

@Test("A task's start is not a signal, and the fleet can already have a question or outcome")
func taskThreadFacts() throws {
    let row = WorkRow(id: "t", title: "Export", href: "/t/t", age: "", status: .init(label: "Running", tone: .live, token: "running"),
                      word: .init(word: "Running", tone: .live), group: .building, rank: 1)
    let start = "2026-03-14T01:02:03Z"
    let now = try #require(RelativeTime.date(start)).addingTimeInterval(600)
    func card(_ state: String, why: String? = nil, signal: String? = nil, steps: [String]? = nil) -> ThreadCard {
        ThreadCard(row, tile: LiveFleetTile(runId: 1, taskId: "t", provider: "codex", state: state,
                                           startedAt: start, why: why, stepStates: steps, signalAt: signal))
    }
    for phase in ["Checking", "Reviewing"] {
        let current = WorkRow(id: "t", title: "Export", href: "/t/t", age: "", status: .init(label: phase, tone: .live, token: "assignment-checking"),
                              word: .init(word: phase, tone: .live), group: .rest, rank: 2)
        let thread = ThreadCard(current, tile: LiveFleetTile(runId: 1, taskId: "t", provider: "codex", state: "done", startedAt: start))
        #expect(current.kind.word(for: current) == phase)
        #expect(thread.status == .working && thread.summary.contains(phase))
    }
    let old = card("working")
    #expect(old.status == .working && old.signal == nil && old.age(at: now) == nil && !old.quiet(at: now))
    #expect(card("working", signal: start).quiet(at: now))
    let question = card("needs-you", why: "question", signal: start, steps: ["in_progress"])
    #expect(question.status == .asking && question.steps.isEmpty && question.age(at: now) == nil)
    #expect(!card("done").summary.contains("Done"))
    let ready = WorkRow(id: "t", title: "Export", href: "/t/t", age: "", status: .init(label: "Ready", tone: .ready, token: "ready"),
                        word: .init(word: "Ready", tone: .none), group: .rest, rank: 3)
    #expect(ready.kind == .ready)
    #expect(ThreadCard(ready, tile: nil).summary.contains("Ready"))
    for (state, expected) in [("failed", ThreadStatus.stuck), ("stopped", .stuck), ("done", .fine), ("parked", .waiting)] {
        let ended = card(state, signal: start, steps: ["in_progress"])
        #expect(ended.status == expected && ended.steps.isEmpty && ended.age(at: now) == nil)
    }
}

@Test("A thread push has the same strict route and room budget as a link")
func threadLinks() {
    let id = String(repeating: "b", count: 32)
    let route = CompanionSystemRoute.direct(id)
    #expect(CompanionSystemRoute(url: route.url) == route)
    #expect(CompanionPushWithdrawal.route(from: ["url": route.url.absoluteString]) == route)
    #expect(CompanionPushWithdrawal.route(from: ["url": "/direct-chats/" + id]) == route)
    for invalid in [id + "/extra", id + "?draft=go", "../" + id, id.uppercased(), ""] {
        #expect(CompanionPushWithdrawal.route(from: ["url": "/direct-chats/" + invalid]) == .needsYou)
    }
    let rooms = LiveEventsPolicy.rooms(task: "one", runs: [1, 2, 3, 4], chat: true, threads: true, roadmap: true, updates: true)
    #expect(rooms.count == LiveEventsPolicy.maxRooms && rooms.contains("threads"))
    #expect(!LiveEventsPolicy.rooms(task: nil, chat: false).contains("threads"))
    #expect(LiveEventsPolicy.refresh(for: .gone(room: "threads")) == .threads(pushed: false))
}

@Test("Optional phone card facts survive a cache round trip without changing the action or rescuing a cut card")
func phoneCardDisplay() throws {
    func decode(_ extra: String) throws -> PhoneChatCard {
        let json = #"{"id":2,"lines":["Original terms"],"canConfirm":true,"actionLabel":"Stop task"\#(extra)}"#
        return try JSONDecoder().decode(PhoneChatCard.self, from: Data(json.utf8))
    }
    let legacy = try decode("")
    #expect(legacy.display == nil && legacy.canConfirm)
    let terms = "Full terms and confirmation are shown on the review screen."
    for (note, expected) in [("null", [terms]), (#""""#, [terms]), (#""Review required.""#, [])] {
        let json = #"{"id":3,"kind":"action","state":"pending","lines":["\#(terms)"],"note":\#(note)}"#
        let review = try JSONDecoder().decode(PhoneChatCard.self, from: Data(json.utf8))
        #expect(review.proposalDetails == expected)
    }
    let display = #","display":{"title":"Export totals","lines":["Checks off","May touch footer.ts"],"stop":true}"#
    let card = try decode(display)
    let saved = try JSONDecoder().decode(PhoneChatCard.self, from: JSONEncoder().encode(card))
    #expect(saved.display?.lines == ["Checks off", "May touch footer.ts"])
    #expect(saved.proposalDetails == saved.display?.lines)
    #expect(saved.lines == legacy.lines && saved.actionLabel == legacy.actionLabel && saved.canConfirm)
    let cut = try decode(display + #","truncated":true"#)
    #expect(cut.display == nil && !cut.canConfirm && cut.actionLabel == nil)
}

@Test("DirectChat.Authority binds actions to (pairing, connectionGeneration, readRevision), drops on quiet reconnect or leaving, and revalidates before dispatch (H4)")
func directChatAuthorityGatesActionsUntilAuthoritativeRead() {
    var authority = DirectChat.Authority()
    let summary = DirectChatSummary(id: "d-1", agent: "Claude", title: "Fix auth", project: "toolroll")
    let pairingA = "mac-a\u{0}dev-1"
    let pairingB = "mac-b\u{0}dev-2"

    // 1. Cached cold-open snapshot: even once connected, actions stay disabled and readVersion forces a full read.
    authority.showCached()
    let ctx1 = authority.currentContext(pairing: pairingA, connectionGeneration: 1)!
    #expect(!authority.isAuthoritative(for: ctx1))
    #expect(authority.readVersion(pushed: true, for: ctx1) == nil)
    #expect(!authority.canAct(context: ctx1, connected: true, active: true, busy: false, readError: nil, readOnly: false))

    // 2. Empty-version hydrated snapshots cannot grant authority.
    let cachedSnap = DirectSnapshot(chat: summary, version: "", running: false, stopping: false, earlier: false, turns: [])
    let confirmedCached = authority.confirm(cachedSnap, captured: ctx1, current: ctx1)
    #expect(!confirmedCached)
    #expect(!authority.isAuthoritative(for: ctx1))
    #expect(!authority.canAct(context: ctx1, connected: true, active: true, busy: false, readError: nil, readOnly: false))

    // 3. Authoritative live read grants authority bound to (pairingA, gen=1, readRevision).
    let liveSnap = DirectSnapshot(
        chat: summary,
        version: "v-live-42",
        running: false,
        stopping: false,
        waiting: nil,
        held: false,
        earlier: false,
        turns: []
    )
    let confirmedLive = authority.confirm(liveSnap, captured: ctx1, current: ctx1)
    #expect(confirmedLive)
    #expect(authority.isAuthoritative(for: ctx1))
    #expect(authority.readVersion(pushed: true, for: ctx1) == "v-live-42")
    #expect(authority.readVersion(pushed: false, for: ctx1) == nil)
    #expect(authority.canAct(context: ctx1, connected: true, active: true, busy: false, readError: nil, readOnly: false))
    #expect(!authority.canAct(context: ctx1, connected: true, active: false, busy: false, readError: nil, readOnly: false))
    #expect(!authority.canAct(context: ctx1, connected: true, active: true, busy: true, readError: nil, readOnly: false))
    #expect(!authority.canAct(context: ctx1, connected: true, active: true, busy: false, readError: "Timed out", readOnly: false))
    #expect(!authority.canAct(context: ctx1, connected: true, active: true, busy: false, readError: nil, readOnly: true))
    #expect(!authority.canAct(context: ctx1, connected: false, active: true, busy: false, readError: nil, readOnly: false))

    // 4. QUIET RECONNECT: socket drops and reconnects quietly while `connected` stays `true` throughout!
    // Connection generation bumps 1 -> 2 (drop) -> 3 (adopt). Even before invalidate() runs, authority drops immediately!
    let preDropGrant = authority.dispatchGrant(context: ctx1, connected: true, active: true, busy: false, readError: nil, readOnly: false)!
    let quietDropCtx = authority.currentContext(pairing: pairingA, connectionGeneration: 2)!
    #expect(!authority.isAuthoritative(for: quietDropCtx))
    #expect(!authority.canAct(context: quietDropCtx, connected: true, active: true, busy: false, readError: nil, readOnly: false))
    #expect(authority.readVersion(pushed: true, for: quietDropCtx) == nil)
    // Pre-drop dispatch grant fails revalidation after async unlock / quiet reconnect.
    #expect(!authority.admitsDispatch(preDropGrant, current: quietDropCtx, connected: true, active: true, readError: nil, readOnly: false))

    // Invalidation advances readRevision; a stale read started under gen=1 cannot confirm under gen=3!
    authority.invalidate()
    let reconnectedCtx = authority.currentContext(pairing: pairingA, connectionGeneration: 3)!
    let confirmedStale = authority.confirm(liveSnap, captured: ctx1, current: reconnectedCtx)
    #expect(!confirmedStale)
    #expect(!authority.canAct(context: reconnectedCtx, connected: true, active: true, busy: false, readError: nil, readOnly: false))

    // Fresh authoritative read on gen=3 (revealing a held instruction queued during the drop) re-establishes authority.
    let heldAfterDrop = DirectSnapshot(
        chat: summary,
        version: "v-live-43",
        running: false,
        stopping: false,
        waiting: "Earlier held instruction",
        held: true,
        holdReason: "The agent stopped with an error.",
        earlier: false,
        turns: []
    )
    let confirmedAfterDrop = authority.confirm(heldAfterDrop, captured: reconnectedCtx, current: reconnectedCtx)
    #expect(confirmedAfterDrop)
    #expect(authority.canAct(context: reconnectedCtx, connected: true, active: true, busy: false, readError: nil, readOnly: false))

    // 5. Post-unlock dispatch revalidation catches snapshot version drift, leaving conversation, and pairing switch.
    let grant43 = authority.dispatchGrant(context: reconnectedCtx, connected: true, active: true, busy: false, readError: nil, readOnly: false)!
    #expect(authority.admitsDispatch(grant43, current: reconnectedCtx, connected: true, active: true, readError: nil, readOnly: false))

    // 5a. A pushed update changes snapshot version mid-unlock -> old grant rejected so user sees new state first.
    let newerSnap = DirectSnapshot(chat: summary, version: "v-live-44", running: false, stopping: false, earlier: false, turns: [])
    let confirmedNewer = authority.confirm(newerSnap, captured: reconnectedCtx, current: reconnectedCtx)
    #expect(confirmedNewer)
    #expect(!authority.admitsDispatch(grant43, current: reconnectedCtx, connected: true, active: true, readError: nil, readOnly: false))

    // 5b. Leaving the conversation (tab switch, Changes push, background, disappear) invalidates authority.
    let grant44 = authority.dispatchGrant(context: reconnectedCtx, connected: true, active: true, busy: false, readError: nil, readOnly: false)!
    authority.invalidate()
    let returnedCtx = authority.currentContext(pairing: pairingA, connectionGeneration: 3)!
    #expect(returnedCtx.readRevision > reconnectedCtx.readRevision)
    #expect(!authority.canAct(context: returnedCtx, connected: true, active: true, busy: false, readError: nil, readOnly: false))
    #expect(!authority.admitsDispatch(grant44, current: returnedCtx, connected: true, active: true, readError: nil, readOnly: false))
    #expect(authority.readVersion(pushed: true, for: returnedCtx) == nil)

    // 5c. Pairing mismatch fails closed even at the same connectionGeneration and readRevision.
    let confirmedReturned = authority.confirm(newerSnap, captured: returnedCtx, current: returnedCtx)
    #expect(confirmedReturned)
    let otherPairingCtx = authority.currentContext(pairing: pairingB, connectionGeneration: 3)!
    #expect(!authority.isAuthoritative(for: otherPairingCtx))
    #expect(!authority.canAct(context: otherPairingCtx, connected: true, active: true, busy: false, readError: nil, readOnly: false))
}

@Test("LeadChatAvailability keeps Send, Retry, Stop, and Card controls aligned with model guards (LOW)")
func leadChatAvailabilityMatchesModelGuards() {
    // Connected, live, streaming, sendable: everything enabled.
    let live = LeadChatAvailability(
        canRunActions: true,
        stale: false,
        blocked: false,
        chatCanSend: true,
        isStreaming: true,
        supportsChatCards: true
    )
    #expect(live.canSend)
    #expect(live.canRetry)
    #expect(live.canStop)
    #expect(live.canActOnCards)

    // Connection failure marks the active conversation stale -> Stop, Retry, Send, and Cards ALL disable together.
    let staleStreaming = LeadChatAvailability(
        canRunActions: true,
        stale: true,
        blocked: false,
        chatCanSend: true,
        isStreaming: true,
        supportsChatCards: true
    )
    #expect(!staleStreaming.canSend)
    #expect(!staleStreaming.canRetry)
    #expect(!staleStreaming.canStop)
    #expect(!staleStreaming.canActOnCards)

    // Offline -> everything disabled.
    let offline = LeadChatAvailability(
        canRunActions: false,
        stale: false,
        blocked: false,
        chatCanSend: true,
        isStreaming: true,
        supportsChatCards: true
    )
    #expect(!offline.canSend)
    #expect(!offline.canRetry)
    #expect(!offline.canStop)
    #expect(!offline.canActOnCards)

    // Connected, live, not streaming, chat read-only -> Send/Retry/Stop disabled, Cards still depend on supportsChatCards.
    let readOnly = LeadChatAvailability(
        canRunActions: true,
        stale: false,
        blocked: false,
        chatCanSend: false,
        isStreaming: false,
        supportsChatCards: true
    )
    #expect(!readOnly.canSend)
    #expect(!readOnly.canRetry)
    #expect(!readOnly.canStop)
    #expect(readOnly.canActOnCards)
}

@Test("DirectChat.ReadLifecycle makes refusals terminal so no automatic re-request loops without user retry or genuine access change")
func directChatRefusalIsTerminalUntilRetryOrGenuineAccessChange() {
    var lifecycle = DirectChat.ReadLifecycle()
    let scopeA = "mac-a\u{0}dev-1"

    // 1. Initial open schedules exactly one read task.
    let initialTask = lifecycle.taskID(
        active: true,
        connected: true,
        scope: scopeA,
        connectionGeneration: 1,
        liveThreadsTick: 0,
        refreshTick: 0,
        pushesThreads: true
    )
    #expect(initialTask != nil)
    #expect(!lifecycle.isRefused)

    // 2. Archived/revoked chat returns `not_found` -> refusal is terminal!
    lifecycle.noteRefusal(scope: scopeA)
    #expect(lifecycle.isRefused)

    // No automatic re-request may happen across ticks, reconnects, push changes, requestRefresh, or unrelated list reads.
    for tick in 1...5 {
        let nextTask = lifecycle.taskID(
            active: true,
            connected: true,
            scope: scopeA,
            connectionGeneration: UInt64(tick + 1),
            liveThreadsTick: tick,
            refreshTick: tick,
            pushesThreads: tick % 2 == 0
        )
        #expect(nextTask == nil)
    }
    lifecycle.requestRefresh()
    #expect(lifecycle.taskID(active: true, connected: true, scope: scopeA, connectionGeneration: 7, liveThreadsTick: 6, refreshTick: 6, pushesThreads: true) == nil)

    // A fresh Mac list that still omits this thread is NOT a genuine access restoration.
    lifecycle.noteAccessChanged(currentScope: scopeA, threadListedByMac: false)
    #expect(lifecycle.isRefused)
    #expect(lifecycle.taskID(active: true, connected: true, scope: scopeA, connectionGeneration: 7, liveThreadsTick: 6, refreshTick: 6, pushesThreads: true) == nil)

    // 3. Explicit tap on "Try again" clears refusal and triggers one fresh attempt.
    lifecycle.requestManualRetry()
    #expect(!lifecycle.isRefused)
    let retryTask = lifecycle.taskID(
        active: true,
        connected: true,
        scope: scopeA,
        connectionGeneration: 7,
        liveThreadsTick: 6,
        refreshTick: 6,
        pushesThreads: true
    )
    #expect(retryTask != nil)
    #expect(retryTask != initialTask)

    // If that manual retry is refused again, it returns to terminal with zero automatic retries.
    lifecycle.noteRefusal(scope: scopeA)
    #expect(lifecycle.taskID(active: true, connected: true, scope: scopeA, connectionGeneration: 8, liveThreadsTick: 7, refreshTick: 7, pushesThreads: true) == nil)

    // 4. Genuine access restoration (authoritative list from Mac now includes this thread) clears refusal.
    lifecycle.noteAccessChanged(currentScope: scopeA, threadListedByMac: true)
    #expect(!lifecycle.isRefused)
    let restoredTask = lifecycle.taskID(
        active: true,
        connected: true,
        scope: scopeA,
        connectionGeneration: 8,
        liveThreadsTick: 7,
        refreshTick: 7,
        pushesThreads: true
    )
    #expect(restoredTask != nil)
    #expect(restoredTask != retryTask)

    // 5. Switching to another pairing also clears refusal for the new pairing.
    lifecycle.noteRefusal(scope: scopeA)
    #expect(lifecycle.isRefused)
    lifecycle.noteAccessChanged(currentScope: "mac-b\u{0}dev-2", threadListedByMac: false)
    #expect(!lifecycle.isRefused)
    #expect(lifecycle.taskID(active: true, connected: true, scope: "mac-b\u{0}dev-2", connectionGeneration: 9, liveThreadsTick: 0, refreshTick: 0, pushesThreads: true) != nil)
}

@Test("A named Lead reply stays in its own conversation and a draft keeps its retry key")
func domainConversationIdentity() throws {
    let room = #"{"id":"private","leadId":"design","title":"Mobile","visibility":"private","projects":["Shop"]}"#
    let json = #"{"selected":\#(room),"conversations":[\#(room)],"canSend":true,"chatAuthorization":{"enabled":false},"truncated":false,"messages":[]}"#
    let chat = try JSONDecoder().decode(DomainChat.self, from: Data(json.utf8))
    #expect(try chat.checked(leadId: "design", conversationId: nil).chatAuthorization?.enabled == false)
    #expect(throws: URLError.self) { try chat.checked(leadId: "release", conversationId: nil) }
    #expect(throws: URLError.self) { try chat.checked(leadId: "design", conversationId: "shared") }
    let message = DomainMessage(leadId: "design", conversationId: "private", text: "Check layout", idempotencyKey: "same")
    let encoded = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(message))
    #expect(encoded == ["leadId": "design", "conversationId": "private", "text": "Check layout", "idempotencyKey": "same"])
    let create = NewDomainLead(name: "Mobile", projects: ["p1"], idempotencyKey: "once", preset: "Design", focus: "Small screens")
    let body = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(create)) as? [String: Any])
    #expect(body["projects"] as? [String] == ["p1"])
    #expect(body["preset"] as? String == "Design")
    #expect(body["firstRunPrompt"] == nil)
}

@Test("pendingRequests fetches past the first six consultations and rejects repeated cursors")
func pendingRequestsPaginationAndCursorGuard() async throws {
    func rowJSON(_ index: Int) -> String {
        #"{"id":"adv-\#(index)","source":{"name":"Lead"},"destination":{"name":"Design"},"requestedBy":"Alex","purpose":"review","audienceNote":"Shared.","projectIds":["Shop"],"brief":{"objective":"Check \#(index)","currentState":"Ready","acceptance":[],"constraints":[],"refs":[]}}"#
    }
    let firstSix = (1...6).map(rowJSON).joined(separator: ",")
    let seventh = rowJSON(7)
    let h = try Harness()
    _ = try await h.connect()
    let source = LiveCompanionSource(client: h.client)
    await h.mac.set("chat.read", .reply { params in
        params["after"] == "adv-6"
            ? #"{"result":[\#(seventh)]}"#
            : #"{"result":[\#(firstSix)],"after":"adv-6"}"#
    })
    let all = try await source.pendingRequests()
    #expect(all.map(\.id) == (1...7).map { "adv-\($0)" })

    await h.mac.set("chat.read", .reply { params in
        params["after"] == "adv-6"
            ? #"{"result":[\#(seventh)],"after":"adv-6"}"#
            : #"{"result":[\#(firstSix)],"after":"adv-6"}"#
    })
    await #expect(throws: URLError.self) { _ = try await source.pendingRequests() }
}
