import Foundation
import Testing
import enum ToolrollShared.ChatReplyWords
import enum ToolrollShared.SharedDemoFixtures
@testable import ToolrollCore

@Suite("The work behind a Lead answer")
struct LeadWorkTests {
    @Test func informationCardRoundTrip() throws {
        let view = try SharedDemoFixtures.decode("lead-builders", as: LeadChatCard.self)
        let saved = try JSONDecoder().decode(LeadChatCard.self, from: JSONEncoder().encode(view))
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
        let quiet = try SharedDemoFixtures.decode("lead-quiet", as: LeadChatCard.self)
        #expect(quiet.card?.activity?.running == 0)
        #expect(quiet.card?.activity?.idle.count == 8)
        let legacy = try JSONDecoder().decode(LeadChatCard.self, from: Data(#"{"id":1,"kind":"control","label":"Builders"}"#.utf8))
        #expect(legacy.label == "Builders")
        #expect(legacy.card == nil)
    }

    @Test("Page references and task headlines survive unreadable work and a cached reply")
    func replyCards() throws {
        let body = #"{"id":22,"role":"assistant","text":"Updated","work":{"v":2},"pageRefs":[{"id":9,"latest":false,"options":true,"revision":2}],"cards":[{"id":4,"kind":"control","taskHeadline":"Ready"},{"id":6,"kind":"task","state":"confirmed","taskHeadline":"Needs you","taskNeed":{"sentence":"Round each item?","action":"Answer the question"}}]}"#
        let message = try JSONDecoder().decode(LeadMessage.self, from: Data(body.utf8))
        let saved = try JSONDecoder().decode(LeadMessage.self, from: JSONEncoder().encode(message))
        #expect(saved.work == nil)
        #expect(saved.pageRefs?.first?.latest == false)
        #expect(saved.cards.first?.taskHeadline == "Ready")
        #expect(saved.cards.first?.taskNeed == nil)
        #expect(saved.cards.last?.taskNeed?.sentence == "Round each item?")
        #expect(saved.cards.last?.taskNeed?.action == "Answer the question")
        let legacy = #"{"id":5,"kind":"task","state":"confirmed","links":[{"label":"Open task","href":"/t/returns","task":"returns"}]}"#
        let card = try JSONDecoder().decode(LeadChatCard.self, from: Data(legacy.utf8))
        #expect(card.taskHeadline == nil)
        #expect(ChatReplyWords.cardState(card.state) == "Confirmed")
    }

    private func message(work: String?) throws -> LeadMessage {
        let body = #"{"id":21,"role":"assistant","text":"Two things need you."\#(work.map { #","work":\#($0)"# } ?? "")}"#
        return try JSONDecoder().decode(LeadMessage.self, from: Data(body.utf8))
    }

    private func turn(_ fields: String) throws -> LiveLeadTurn {
        let signal = SSEParser.parseFrame(event: "turn", data: #"{"room":"chat","turn":9,"steps":[],"status":"Thinking…",\#(fields)}"#)
        guard case .leadTurn(_, let turn) = try #require(signal) else { throw CocoaError(.coderInvalidValue) }
        return turn
    }

    @Test("The server's sample chat keeps its work, words and cards")
    func savedFixture() throws {
        let fixture = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("test/fixtures/engine-api/lead-chat.json")
        let chat = try JSONDecoder().decode(LeadChatResponse.self, from: Data(contentsOf: fixture))
        let answer = try #require(chat.messages.last)
        #expect(answer.work == LeadWork(v: 1, ms: 14_200, parts: [
            .say(id: "s1", text: "I'll check what needs you across projects."),
            .work(id: "w1", summary: "Read 2 tasks", calls: [
                LeadWorkCall(id: "c1", label: "Read “Fix login”", found: "finished", state: "succeeded"),
                LeadWorkCall(id: "c2", label: "Had trouble reading a task", state: "failed", reason: "That task isn't available in your projects."),
            ]),
        ]))
        #expect(answer.text.hasPrefix("One task is ready") && answer.cards.count == 3 && answer.ask != nil)
        #expect(chat.messages.first?.work == nil)
        #expect(chat.queued.first?.detail == "Waiting for this answer to finish")
        #expect(try JSONDecoder().decode(LeadMessage.self, from: JSONEncoder().encode(answer)) == answer)
    }

    @Test("Work this app can't read never loses the message", arguments: [
        (nil, nil),
        ("null", nil),
        (#""later""#, nil),
        (#"{"v":2,"ms":1,"parts":[]}"#, nil),
        (#"{"v":1,"parts":[]}"#, nil),
        (#"{"v":1,"ms":1,"parts":[{"kind":"work","id":"w1"}]}"#, nil),
        (#"{"v":1,"ms":1,"fold":"","parts":[{"kind":"chart","id":"x"},{"kind":"say","id":"s1","text":"Hi"}]}"#,
         LeadWork(v: 1, ms: 1, parts: [.say(id: "s1", text: "Hi")])),
        (#"{"v":1,"ms":0,"fold":"“Fix login” finished","parts":[]}"#, LeadWork(v: 1, ms: 0, fold: "“Fix login” finished")),
    ] as [(String?, LeadWork?)])
    func savedLeniently(raw: String?, expected: LeadWork?) throws {
        let read = try message(work: raw)
        #expect(read.work == expected)
        #expect(read.text == "Two things need you.")
    }

    @Test("A running turn names what it is doing and when it began")
    func liveWorking() throws {
        let live = try turn(#""text":"","startedAt":1700000000000,"done":false,"work":{"v":1,"now":"Reading “Fix login”","parts":[{"kind":"say","id":"s1","text":"Checking."},{"kind":"chart","id":"x"}]}"#)
        #expect(live.startedAt == 1_700_000_000_000)
        #expect(live.work == LeadWorkNow(parts: [.say(id: "s1", text: "Checking.")], now: "Reading “Fix login”"))
        #expect(live.settledParts.count == 1 && live.answerWords.isEmpty)
        #expect(live.liveLabel == "Reading “Fix login”")
    }

    @Test("The words being written travel once, as the turn's own text")
    func liveWriting() throws {
        let work = #""work":{"v":1,"now":null,"parts":[{"kind":"say","id":"s1","text":"Checking."},{"kind":"say","id":"s2","text":""}]}"#
        let live = try turn(#""text":"One task needs","done":false,\#(work)"#)
        #expect(live.settledParts == [.say(id: "s1", text: "Checking.")])
        #expect(live.answerWords == "One task needs" && live.liveLabel == "Writing")

        let done = try turn(#""text":"","done":true,"ok":true,"work":{"v":1,"now":null,"parts":[]}"#).keepingWords(of: live)
        #expect(done.answerWords == "One task needs" && done.liveLabel == nil)

        let whole = try turn(#""text":"","done":true,"ok":true,"work":{"v":1,"now":null,"parts":[{"kind":"say","id":"s2","text":"One task needs you."}]}"#)
        #expect(whole.keepingWords(of: live).answerWords == "One task needs you.")

        let failed = try turn(#""text":"One task needs","done":true,"ok":false,\#(work)"#)
        #expect(failed.answerWords.isEmpty && failed.liveLabel == nil)
    }

    @Test("A turn without readable work keeps its steps and status", arguments: ["", #","work":7"#, #","work":{"v":1,"parts":"none"}"#])
    func liveWithoutWork(extra: String) throws {
        let live = try turn(#""text":"Looking","done":false\#(extra)"#)
        #expect(live.work == nil && live.startedAt == nil)
        #expect(live.status == "Thinking…" && live.text == "Looking")
    }

    @Test("An answer keeps its name from running to saved")
    func answerKeys() {
        let asked = LeadMessage(id: 5, role: "operator", text: "Status?")
        let update = LeadMessage(id: 6, role: "assistant", text: "Finished", automatic: true)
        let answer = LeadMessage(id: 7, role: "assistant", text: "All good")
        let running = LeadAnswerKey.live(after: [asked, update])
        #expect(LeadAnswerKey.saved([asked, update, answer]) == [6: "message:6", 7: running])
        #expect(LeadAnswerKey.live(after: [asked, answer]) == "live")
    }

    @Test("Times read as seconds, then minutes", arguments: [(-5.0, "0s"), (14_200, "14s"), (59_999, "59s"), (125_000, "2m 5s"), (.nan, "0s")])
    func times(milliseconds: Double, words: String) {
        #expect(LeadWorkTime.words(milliseconds: milliseconds) == words)
    }

    @Test("Direct chat follows growth only from the end of an idle thread")
    func directFollow() {
        let end = DirectChatViewport(top: 600, height: 1000, viewport: 400)
        let above = DirectChatViewport(top: 560, height: 1000, viewport: 400)
        let longer = DirectChatViewport(top: 600, height: 1100, viewport: 400)
        #expect(!above.followsGrowth(from: nil, scrolling: false))
        #expect(!above.followsGrowth(from: end, scrolling: false))
        #expect(!longer.followsGrowth(from: end, scrolling: true))
        #expect(!longer.followsGrowth(from: above, scrolling: false))
        #expect(longer.followsGrowth(from: end, scrolling: false))
        #expect(!longer.followsGrowth(from: longer, scrolling: false))
    }

    @Test("The thread follows its end until the reader scrolls up, and layout never changes that")
    func follow() {
        var follow = LeadScrollFollow()
        func step(_ top: Double, _ height: Double, _ viewport: Double = 400) -> Bool { follow.observe(top: top, height: height, viewport: viewport) }
        #expect(step(0, 1000))
        #expect(step(500, 1000))
        #expect(!step(500, 1000))
        #expect(!step(600, 1000))
        #expect(step(600, 1050))
        #expect(!step(650, 1050))
        #expect(!step(580, 1000, 420))
        #expect(follow.following)
        #expect(!step(500, 1000, 420))
        #expect(!follow.following)
        #expect(!step(500, 1200, 420))
        #expect(!step(700, 1200, 420))
        #expect(!follow.following)
        #expect(!step(780, 1200, 420))
        #expect(follow.following)
        #expect(step(780, 1300, 420))

        #expect(!step(3168, 3677, 509))
        #expect(!step(3168, 3677, 552))
        #expect(step(3125, 3720, 552))
        #expect(follow.following)
        #expect(!step(3168, 3720, 552))
        #expect(!step(3168, 3720, 595))
        #expect(!step(3113, 3763, 595))
        #expect(!follow.following)
    }

    @Test("Sending never scrolls away when reading earlier messages, and the jump button only appears when the end is off screen")
    func followSendAndJumpButton() {
        var follow = LeadScrollFollow()
        func step(_ top: Double, _ height: Double, _ viewport: Double = 400) -> Bool {
            follow.observe(top: top, height: height, viewport: viewport)
        }
        func send() -> Bool { follow.noteUserSend() }

        #expect(!step(0, 300, 400))
        #expect(!follow.showsJumpButton)

        #expect(!step(600, 1000, 400))
        #expect(follow.following && !follow.showsJumpButton)
        #expect(send())

        #expect(!step(588, 1000, 400))
        #expect(!follow.following && !follow.showsJumpButton)

        #expect(!step(520, 1000, 400))
        #expect(follow.showsJumpButton && !follow.newReply)
        #expect(!send())
        #expect(!follow.following && follow.showsJumpButton)

        follow.noteReplyUpdate()
        #expect(follow.newReply && follow.showsJumpButton)

        follow.resume()
        #expect(follow.following && !follow.newReply && !follow.showsJumpButton)
    }

    @Test("A message sent a nudge above the end comes into view: there is no arrow to tap there")
    func sendingFromJustAboveTheEnd() {
        var follow = LeadScrollFollow()
        _ = follow.observe(top: 600, height: 1000, viewport: 400)
        _ = follow.observe(top: 588, height: 1000, viewport: 400)
        #expect(!follow.following && !follow.showsJumpButton)
        let sent = follow.noteUserSend()
        #expect(sent && follow.following)
    }

    @Test("Joined .message parts decode in saved and live work and omit duplicate operator and pending rows")
    func joinedPartsAndWaitingLayout() throws {
        let live = try turn(#""text":"","startedAt":1700000000000,"done":false,"work":{"v":1,"now":"Searching GitHub","parts":[{"kind":"say","id":"s1","text":"Checking notes."},{"kind":"message","id":"m11","message":11,"text":"Check GitHub commits too"},{"kind":"work","id":"w1","summary":"Read 1 task","calls":[{"id":"c1","label":"Read task","state":"succeeded"}]}]}"#)
        #expect(live.settledParts == [
            .say(id: "s1", text: "Checking notes."),
            .message(id: "m11", message: 11, text: "Check GitHub commits too"),
            .work(id: "w1", summary: "Read 1 task", calls: [LeadWorkCall(id: "c1", label: "Read task", state: "succeeded")]),
        ])

        let messages = [
            LeadMessage(id: 10, role: "operator", text: "What needs me?"),
            LeadMessage(id: 11, role: "operator", text: "Check GitHub commits too"),
            LeadMessage(id: 12, role: "operator", text: "Include releases as well"),
        ]
        let queued = [
            LeadQueuedMessage(id: 11, text: "Check GitHub commits too", status: "queued", detail: "Will be read next"),
            LeadQueuedMessage(id: 12, text: "Include releases as well", status: "queued", detail: "Will be read next"),
        ]
        let pending = [
            LeadPendingMessage(id: "p1", text: "Include releases as well"),
            LeadPendingMessage(id: "p2", text: "One more follow-up"),
        ]

        let liveLayout = LeadTranscriptLayout.build(
            messages: messages,
            queued: queued,
            live: live,
            isWorking: true,
            sending: nil,
            pendingWaiting: pending
        )
        #expect(liveLayout.beforeLive.map(\.id) == [10])
        #expect(liveLayout.afterLive.map(\.message.text) == ["Include releases as well", "One more follow-up"])
        #expect(liveLayout.afterLive.map(\.delivery.shown) == ["Will be read next", "Sending…"])
        #expect(liveLayout.afterLive.allSatisfy { !$0.delivery.isProblem })

        let savedAnswer = LeadMessage(
            id: 13, role: "assistant", text: "Done.",
            work: LeadWork(v: 1, ms: 9_000, parts: [
                .say(id: "s1", text: "Checking notes."),
                .message(id: "m11", message: 11, text: "Check GitHub commits too"),
            ])
        )
        let savedLayout = LeadTranscriptLayout.build(
            messages: [messages[0], messages[1], savedAnswer],
            queued: [],
            live: nil,
            isWorking: false,
            sending: nil
        )
        #expect(savedLayout.beforeLive.map(\.id) == [10, 13])
        #expect(savedLayout.afterLive.isEmpty)

        let bad = LeadMessage(id: 14, role: "assistant", text: "Guard", work: LeadWork(v: 1, ms: 100, parts: [.message(id: "bad", message: 13, text: "bad")]))
        let guarded = LeadTranscriptLayout.build(messages: [messages[0], savedAnswer, bad], queued: [], live: nil, isWorking: false, sending: nil)
        #expect(guarded.beforeLive.map(\.id) == [10, 13, 14])
    }

    @Test("Delivery status marks only server failed or uncertain rows as red problems")
    func deliveryStatusSemantics() {
        let waiting = LeadDeliveryStatus.of(LeadQueuedMessage(id: 1, text: "a", status: "queued", detail: "Will be read next"))
        #expect(waiting == LeadDeliveryStatus(shown: "Will be read next", spoken: "Will be read next", isProblem: false))

        let failed = LeadDeliveryStatus.of(LeadQueuedMessage(id: 2, text: "b", status: "failed", detail: "Session ended."))
        #expect(failed == LeadDeliveryStatus(shown: "Not sent · Session ended.", spoken: "Not sent: Session ended.", isProblem: true))

        let cancelled = LeadDeliveryStatus.of(LeadQueuedMessage(id: 3, text: "c", status: "cancelled", detail: "Removed."))
        #expect(cancelled == LeadDeliveryStatus(shown: "Removed.", spoken: "Removed.", isProblem: false))

        let starting = LeadDeliveryStatus.of(LeadQueuedMessage(id: 4, text: "d", status: "starting", detail: nil))
        #expect(starting == nil)
    }

    @Test("Demo fixtures include joined mid-answer, stopped answer with work, and live waiting message")
    func demoFixturesCoverRequiredStates() {
        let layout = LeadTranscriptLayout.build(
            messages: DemoFixtures.leadChat.messages,
            queued: DemoFixtures.leadChat.queued,
            live: nil,
            isWorking: false,
            sending: nil
        )
        #expect(layout.joinedIDs.contains(6))
        #expect(!layout.beforeLive.contains { $0.id == 6 })
        #expect(layout.beforeLive.contains { $0.role == "assistant" && $0.text == "You stopped this answer." && !($0.work?.parts.isEmpty ?? true) })

        let liveWaiting = DemoFixtures.leadChatLiveWaiting
        let waitingLayout = LeadTranscriptLayout.build(
            messages: liveWaiting.chat.messages,
            queued: liveWaiting.chat.queued,
            live: liveWaiting.live,
            isWorking: true,
            sending: nil
        )
        #expect(waitingLayout.beforeLive.map(\.id) == [20])
        #expect(waitingLayout.afterLive.map(\.message.id) == [21])
        #expect(waitingLayout.afterLive.first?.delivery.shown == "Will be read next")
    }
}
