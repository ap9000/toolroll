import Foundation
import Testing
@testable import ToolrollShared

struct TaskConversationTests {
    private func step(_ key: String, _ tool: String = "read", target: String? = nil, second: Int = 0, end: Int? = 0, live: String? = nil, ok: Bool? = true) -> ConversationItem {
        .step(key: key, at: time(second), run: 4, tool: tool, target: target, endedAt: end.map(time), ok: end == nil ? nil : ok, live: live)
    }
    private func time(_ second: Int) -> String { "2026-12-20T10:00:\(second < 10 ? "0" : "")\(second).000Z" }
    private func said(_ key: String, _ text: String = "Hello") -> ConversationItem { .agent(key: key, at: time(0), run: 4, text: text) }
    private func page(_ items: [ConversationItem], older: String? = nil, live: Int? = nil, root: String = "fix") -> TaskConversation {
        TaskConversation(task: "fix", root: root, items: items, older: older, live: live.map { ConversationLive(run: $0, cursor: "c") })
    }

    @Test func aPageReadAgainKeepsTheOlderOnesItReaches() {
        var chat = TaskChat()
        chat.show(page([said("c"), said("d")], older: "2"))
        let added = chat.addOlder(page([said("a"), said("b")], older: "1"), before: "2")
        #expect(added)
        // The next newest page starts one later: nothing between is lost or shown twice.
        chat.show(page([said("d"), said("e")], older: "3"))
        #expect(chat.items.compactMap(\.key) == ["a", "b", "c", "d", "e"])
        #expect(chat.older == "1")
        // One that no longer reaches them can't prove what is missing between: it starts over.
        chat.show(page([said("y"), said("z")], older: "9"))
        #expect(chat.items.compactMap(\.key) == ["y", "z"])
        #expect(chat.older == "9")
        // Another task's page never joins.
        chat.show(page([said("z")], older: nil, root: "other"))
        #expect(chat.items.compactMap(\.key) == ["z"])
    }

    @Test func aLateOrRepeatedOlderPageChangesNothing() {
        var chat = TaskChat()
        chat.show(page([said("c")], older: "2"))
        let late = chat.addOlder(page([said("x")], older: nil), before: "old")
        let first = chat.addOlder(page([said("b"), said("c")], older: nil), before: "2")
        let again = chat.addOlder(page([said("b")], older: nil), before: "2")
        #expect(!late && first && !again)
        #expect(chat.items.compactMap(\.key) == ["b", "c"])
        // An empty page can still have more before it.
        var gap = TaskChat()
        gap.show(page([], older: "5"))
        #expect(gap.items.isEmpty && gap.older == "5")
    }

    @Test func aCopyShowsAtOnceAndTheNewestPageFollowsOnFromIt() {
        let note = ConversationItem.message(key: "n", at: time(0), text: "Hi", by: "ana", mine: true, from: "person", receipt: "sent")
        var chat = TaskChat(page([note, step("s", end: nil, live: "s1"), said("a")], older: "old", live: 4)).copy
        #expect(chat.items.compactMap(\.key) == ["n", "s", "a"])
        // Nothing in it claims to be going on, and nothing is followed from it.
        #expect(chat.isCopy && chat.live == nil)
        guard case .message(_, _, _, _, _, _, _, _, _, let receipt) = chat.items[0], case .steps(let group) = chat.rows()[1] else { Issue.record("wrong items"); return }
        #expect(receipt == "" && !group.working)
        // The newest page follows on from it, so whoever reads further up in it stays there.
        chat.show(page([said("a"), said("b")], older: "new", live: 4))
        #expect(chat.items.compactMap(\.key) == ["n", "s", "a", "b"])
        #expect(chat.older == "old" && chat.live?.run == 4 && !chat.isCopy)
    }

    @Test func aChatWhosePlacesAreGoneIsReplacedOnlyByPagesThatReachItsBeginning() {
        var chat = TaskChat(page([said("a"), said("b"), said("c")], older: "1", live: 5))
        chat.expire()
        // What is read stays, and nothing is sent or read on from it.
        #expect(chat.items.map(\.key) == ["a", "b", "c"] && chat.older == nil && chat.attempt == 5 && !chat.shows(attempt: 5))
        var next = TaskChat(page([said("b"), said("c"), said("d")], older: "2", live: 5))
        #expect(!chat.joins(next))
        next.addOlder(page([said("0"), said("a")], older: "0"), before: "2")
        #expect(chat.joins(next))
        chat.take(next)
        #expect(chat.items.map(\.key) == ["0", "a", "b", "c", "d"] && chat.older == "0" && chat.shows(attempt: 5))
    }

    @Test func aStoredPageHoldsNoneOfTheMacsPlaces() {
        let stored = page([said("a"), said("b")], older: "secret-place", live: 5).toStore
        #expect(stored.older == nil && stored.live?.cursor == nil && stored.live?.run == 5 && stored.items.count == 2)
        var chat = TaskChat(stored: stored)
        #expect(chat.isCopy && chat.older == nil && chat.attempt == 5 && !chat.shows(attempt: 5))
        // The Mac's own page brings the way back up with it.
        let next = TaskChat(page([said("a"), said("b"), said("c")], older: "1", live: 5))
        #expect(chat.joins(next))
        chat.take(next)
        #expect(chat.items.map(\.key) == ["a", "b", "c"] && chat.older == "1" && chat.shows(attempt: 5))
    }

    @Test func aRunWhoseStepsAreGoneHasNoLogToWaitFor() {
        let chat = TaskChat(page([said("a"), .gone(key: "g", at: time(1), run: 4, reason: "elsewhere")], live: 4))
        #expect(chat.hasNoLog(4) && !chat.hasNoLog(5))
    }

    @Test func aFirstPageThatStaysEmptyKeepsWhatCameBeforeIt() {
        var chat = TaskChat(page([], older: "1", live: 4))
        chat.addOlder(page([said("a"), said("b")], older: "0"), before: "1")
        chat.showAgain(page([], older: "1", live: 5))
        #expect(chat.items.map(\.key) == ["a", "b"] && chat.older == "0" && chat.live?.run == 5)
        // One that has something now is the newest page as always.
        chat.showAgain(page([said("b"), said("c")], older: "1", live: 5))
        #expect(chat.items.map(\.key) == ["a", "b", "c"] && chat.older == "0")
    }

    @Test func onlyAnAttemptTheChatShowsTakesAMessage() {
        #expect(TaskChat().attempt == nil && !TaskChat().shows(attempt: 4))
        // A copy says which attempt a message begun now is for, and nothing is sent from it.
        var chat = TaskChat(page([said("a")], live: 4)).copy
        #expect(chat.attempt == 4 && !chat.shows(attempt: 4) && !chat.shows(attempt: 5))
        chat.show(page([said("a")], live: 4))
        #expect(chat.shows(attempt: 4) && !chat.shows(attempt: 5))
        chat.show(page([said("a"), said("b")]))
        #expect(chat.attempt == nil && !chat.shows(attempt: 4))
    }

    @Test @MainActor func chatReadsWaitOnlyForTheCurrentScroll() async throws {
        let scroll = TaskChatScrollWait()
        @MainActor func waitingReader() async -> Task<Void, Error> {
            let (started, signal) = AsyncStream<Void>.makeStream()
            let reader = Task { @MainActor in
                signal.finish()
                try await scroll.rest()
            }
            for await _ in started {}
            return reader
        }

        scroll.setScrolling(true)
        let refresh = await waitingReader()
        let earlier = await waitingReader()
        refresh.cancel()
        await #expect(throws: CancellationError.self) { try await refresh.value }
        #expect(scroll.isScrolling)
        scroll.setScrolling(false)
        try await earlier.value

        scroll.setScrolling(true)
        let leaving = await waitingReader()
        scroll.leave()
        await #expect(throws: CancellationError.self) { try await leaving.value }
        #expect(!scroll.isScrolling)
        try await scroll.rest()

        let cancelled = Task { @MainActor in try await scroll.rest() }
        cancelled.cancel()
        await #expect(throws: CancellationError.self) { try await cancelled.value }
    }

    @Test func earlierRowsLeaveTheReaderWhereTheyWere() {
        var chat = TaskChat()
        chat.show(page([step("3"), step("4"), said("w"), said("x")], older: "1"))
        let end = chat.end
        let seen = [TaskChatPlace.Row(id: "steps:3", top: -20, height: 40), .init(id: "w", top: 34, height: 200), .init(id: "x", top: 248, height: 900)]
        #expect(TaskChatPlace.row(of: seen, viewport: 700)?.id == "w")
        // One long answer that fills the screen is held by itself.
        #expect(TaskChatPlace.row(of: [.init(id: "x", top: -300, height: 2_000)], viewport: 700)?.id == "x")
        #expect(TaskChatPlace.row(of: [.init(id: "x", top: 800, height: 40)], viewport: 700) == nil)
        for row in [seen[1], .init(id: "x", top: -300, height: 2_000), .init(id: "y", top: 12, height: 44)] {
            let anchor = TaskChatPlace.anchor(row, viewport: 700)
            // Scrolling to an anchor lines up the row's own point with the viewport's.
            #expect(abs(anchor * 700 - anchor * row.height - row.top) < 0.001)
        }
        chat.addOlder(page([said("v"), step("1"), step("2")], older: nil), before: "1")
        // The steps before joined the line that began with the third one.
        #expect(chat.rows().map(\.id) == ["v", "steps:1", "w", "x"])
        #expect(TaskChatPlace.id(of: "steps:3", in: chat.rows()) == "steps:1")
        #expect(TaskChatPlace.id(of: "w", in: chat.rows()) == "w")
        #expect(chat.end == end)
    }

    @Test func whatMayHaveChangedIsNotClaimedOnceItsPageIsOld() {
        var chat = TaskChat()
        let note = ConversationItem.message(key: "n", at: time(0), text: "Hi", by: "ana", mine: true, from: "person", receipt: "sent")
        let ask = ConversationItem.question(key: "q", at: time(0), run: 4, ask: "decision", id: 7, text: "Up?", state: "open")
        chat.show(page([note, ask, step("s", end: nil, live: "s1"), said("a")], live: 4))
        chat.show(page([said("a"), said("b")], live: 4))
        guard case .message(_, _, _, _, _, _, _, _, _, let receipt) = chat.items[0], case .question(_, _, _, _, _, _, _, let state) = chat.items[1],
              case .step(_, _, _, _, _, _, _, let ended, _, let live) = chat.items[2] else { Issue.record("wrong items"); return }
        #expect(receipt == "" && state == "" && ended == nil && live == nil)
        guard case .steps(let group) = chat.rows()[2] else { Issue.record("no steps"); return }
        #expect(!group.working && group.duration(now: .now) == nil)
    }

    @Test func stepsInARowShareOneLine() throws {
        var chat = TaskChat()
        chat.show(page([step("1", target: "a.ts", second: 0, end: 2), step("2", target: "a.ts", second: 3, end: 4), step("3", target: "b.ts", second: 5, end: 6),
                        step("4", "command", second: 7, end: 12, ok: false), said("w"), step("5", "edit", target: "a.ts", second: 20, end: 20)]))
        let rows = chat.rows()
        #expect(rows.map(\.id) == ["steps:1", "w", "steps:5"])
        guard case .steps(let first) = rows[0], case .steps(let last) = rows[2] else { Issue.record("no steps"); return }
        #expect(first.words == "Read 2 files, ran 1 command")
        #expect(first.symbol == "doc.text" && first.failed == 1)
        #expect(first.duration(now: .now) == "12s")
        #expect(last.words == "Edited a.ts" && last.duration(now: .now) == nil)
    }

    @Test func liveRecordsFollowThePageAndGoWhenItIsReadAgain() throws {
        var chat = TaskChat()
        chat.append(LiveRecord(kind: .say, text: ["Nobody is working"]))
        #expect(chat.tail.isEmpty)
        chat.show(page([step("1", target: "a.ts", second: 0, end: nil, live: "s1")], live: 4))
        guard case .steps(let open) = chat.rows()[0] else { Issue.record("no steps"); return }
        #expect(open.working && open.words == "Reading a.ts")
        #expect(open.duration(now: try #require(RelativeTime.date(time(9)))) == "9s")

        chat.append(LiveRecord(kind: .done, at: time(2), stepId: "s1", ok: true))
        chat.append(LiveRecord(kind: .step, at: time(3), stepId: "s2", stepKind: "command"))
        chat.append(LiveRecord(kind: .step, at: time(3), stepId: "m", stepKind: "message"))
        chat.append(LiveRecord(kind: .progress, at: time(3), text: ["noise"]))
        guard case .steps(let two) = chat.rows()[0] else { Issue.record("no steps"); return }
        #expect(two.steps.count == 2 && two.words == "Running a command" && !two.steps[0].working)
        #expect(TaskChatWords.liveNotice(two.words) == nil)
        #expect(TaskChatWords.liveNotice("Building") == nil)
        for reason in ["Waiting", "Waiting on a tool", "Worker offline", "Review worker offline.", "Blocked: needs a file", "Paused by request"] {
            #expect(TaskChatWords.liveNotice(reason) == reason)
        }

        // The same words on the page and in the tail are two rows until the page is read again; then there is one.
        chat.append(LiveRecord(kind: .say, at: time(4), text: ["Done.", "Really."]))
        #expect(chat.rows().last == .said(id: "live:4:4", text: "Done.\nReally."))
        chat.show(page([said("w", "Done.\nReally.")], live: 4))
        #expect(chat.tail.isEmpty)
        #expect(chat.rows().map(\.id) == ["w"])
        for _ in 0..<TaskChat.tailLimit { chat.append(LiveRecord(kind: .progress)) }
        #expect(chat.tailIsFull)
    }

    @Test func theDecisionBelowIsNotSaidTwice() {
        var chat = TaskChat()
        chat.show(page([.question(key: "d", at: time(0), run: 4, ask: "decision", id: 7, text: "Up?", state: "open"),
                        .question(key: "a", at: time(0), run: 4, ask: "reply", id: 7, text: "60?", state: "open"),
                        .agent(key: "h", at: time(0), run: 4, text: "Done", handedIn: true), said("w"),
                        .files(key: "f", at: time(0), run: 4, count: 1, additions: 1, deletions: 0, files: [])]))
        let rows = chat.rows(elsewhere: .init(ask: "decision", question: 7))
        #expect(TaskChatPlace.question(7, ask: "reply", in: rows)?.id == "a")
        #expect(TaskChatPlace.question(7, ask: "decision", in: rows) == nil)
        #expect(TaskChatPlace.question(8, ask: "reply", in: rows) == nil)
        #expect(rows.map(\.id) == ["a", "h", "w", "f"])
        #expect(chat.rows(elsewhere: .init(result: 4, files: 4)).map(\.id) == ["d", "a", "w"])
        #expect(chat.rows(elsewhere: .init(result: 3, files: 3)).count == 5)
    }

    @Test func theChatKeepsWhatThePageBelowDoesNotShow() {
        func left(_ page: TaskChat.Elsewhere.Page, waiting: Bool = false) -> TaskChat.Elsewhere {
            var below = TaskChat.Elsewhere()
            below.leave(result: 4, files: 4, to: page, waiting: waiting)
            return below
        }
        #expect(left(.review) == .init(result: 4, files: 4) && left(.other) == .init(result: 4, files: 4))
        // A decision, or a task that moved away, takes the page's place: its result is only in the chat then.
        #expect(left(.decision) == .init() && left(.moved) == .init())
        // A task that waits for someone shows its files, not its result.
        #expect(left(.other, waiting: true) == .init(files: 4))
    }

    @Test func aGapBetweenTheNewestPageAndWhatIsHereIsNoticed() {
        var chat = TaskChat()
        #expect(chat.joins(TaskChat(page([said("a")]))))
        chat.show(page([said("c"), said("d")], older: "p2"))
        chat.addOlder(page([said("a"), said("b")], older: "p1"), before: "p2")
        var next = TaskChat(page([said("g"), said("h")], older: "n1"))
        #expect(!chat.joins(next))
        // Read back until it joins: nothing is lost, and the oldest page's cursor stays.
        next.addOlder(page([said("e"), said("f")], older: "n2"), before: "n1")
        #expect(!chat.joins(next))
        next.addOlder(page([said("d")], older: "n3"), before: "n2")
        #expect(chat.joins(next))
        chat.take(next)
        #expect(chat.items.map(\.key) == ["a", "b", "c", "d", "e", "f", "g", "h"] && chat.older == "p1")
        let overlap = TaskChat(page([said("0"), said("a"), said("b"), said("c")], older: "prior"))
        #expect(chat.joins(overlap))
        #expect(chat.joins(TaskChat(page([said("replacement")]))))
        var reordered = TaskChat(page([said("old"), said("live"), said("note")], older: "prior"))
        reordered.take(TaskChat(page([said("note"), said("live")], older: "new")))
        #expect(reordered.rows().map(\.id) == ["old", "note", "live"])
        // One that never joins takes its place whole, with its own cursor.
        chat.take(TaskChat(page([said("y"), said("z")], older: "far")))
        #expect(chat.items.map(\.key) == ["y", "z"] && chat.older == "far")
    }

    @Test func aMessageIsForTheAttemptItsWriterSaw() {
        var draft = TaskChatDraft()
        #expect(draft.standing(live: nil, shown: false) == .ready)
        draft.write("Ma", seen: 4)
        // The run changes while they write: the words stay theirs, for the attempt they saw.
        draft.write("Make it 60", seen: 5)
        #expect(draft.text == "Make it 60" && draft.run == 4)
        #expect(draft.standing(live: 4, shown: true) == .ready && draft.standing(live: 5, shown: true) == .moved)
        #expect(draft.standing(live: nil, shown: false) == .ended)
        // Until the chat shows the attempt that works now, nothing goes to it, and there is nothing to choose.
        #expect(draft.standing(live: 4, shown: false) == .waiting && draft.standing(live: 5, shown: false) == .waiting)
        #expect(TaskChatDraft(text: draft.text, run: 4) == draft)
        draft.move(to: 5)
        #expect(draft.standing(live: 5, shown: true) == .ready)
        draft.write("", seen: 5)
        #expect(draft.run == nil && draft == TaskChatDraft() && TaskChatDraft(text: "", run: 4) == TaskChatDraft())
        draft.move(to: 6)
        #expect(draft.run == nil)
    }

    @Test func aRunsWordsAreNamedForItsOwnAgent() {
        var chat = TaskChat()
        chat.show(page([.started(key: "s", at: time(0), run: 3, role: "builder", provider: "claude", agent: "Claude", model: nil), said("a")], live: 4))
        #expect(chat.agentName(run: 3) == "Claude")
        // Its beginning is on a page not read yet: no name is better than another agent's.
        #expect(chat.agentName(run: 2) == nil)
        #expect(chat.agentName(run: 4) == chat.agent?.name)
    }

    @Test func losingATaskOrTheAccessClearsTheChat() {
        #expect(TaskChatAccess.isGone("not_found") && TaskChatAccess.isGone("standing_revoked"))
        #expect(!TaskChatAccess.isGone("invalid_cursor") && !TaskChatAccess.isGone(nil))
    }

    @Test func aRequestNeedsNoNameUnlessSomeoneElseWroteIt() {
        func request(_ from: String, by: String? = "ana", mine: Bool = true) -> [String?] {
            [TaskChatWords.sender(from: from, by: by, mine: mine, request: true), TaskChatWords.spoken(from: from, by: by, mine: mine, request: true)]
        }
        // Nothing shows above it, and it is never called the reader's own words.
        #expect(request("sent") == [nil, "Request, sent with your sign-in"])
        for (words, shown) in [("lead", "Lead"), ("agent", "Agent"), ("outside", "octo, from outside Toolroll")] {
            #expect(request(words, by: "octo", mine: words != "outside") == [shown, shown])
        }
        #expect(request("sent", by: nil, mine: false) == ["Sender not recorded", "Sender not recorded"])
        #expect(request("sent", by: "ben", mine: false) == ["Sent with ben's sign-in", "Sent with ben's sign-in"])
        #expect(request("later") == ["Sent with your sign-in", "Sent with your sign-in"])
        // Any other words sent that way still say so.
        #expect(TaskChatWords.sender(from: "sent", by: "ana", mine: true) == "Sent with your sign-in")
        #expect(TaskChatWords.spoken(from: "person", by: "ana", mine: true) == "You")
    }

    @Test func onlyProvenWordsAreYours() {
        #expect(TaskChatWords.chose("60 points", from: "person", by: "ana", mine: true) == "You chose: 60 points")
        #expect(TaskChatWords.chose("60 points", from: "person", by: "ben", mine: false) == "ben chose: 60 points")
        #expect(TaskChatWords.chose("60 points", from: "sent", by: "ana", mine: true) == "Chosen with your sign-in: 60 points")
        #expect(TaskChatWords.chose("60 points", from: "later", by: "ben", mine: false) == "Chosen with ben's sign-in: 60 points")
        #expect(TaskChatWords.sender(from: "person", by: "ana", mine: true) == nil)
        #expect(TaskChatWords.sender(from: "person", by: "ben", mine: false) == "ben")
        #expect(TaskChatWords.sender(from: "sent", by: "ana", mine: true) == "Sent with your sign-in")
        #expect(TaskChatWords.spoken(from: "sent", by: "ana", mine: true) == "Sent with your sign-in")
        #expect(TaskChatWords.sender(from: "sent", by: "ben", mine: false) == "Sent with ben's sign-in")
        #expect(TaskChatWords.sender(from: "agent", by: "ana", mine: true) == "Agent")
        #expect(TaskChatWords.sender(from: "lead", by: "ana", mine: true) == "Lead")
        #expect(TaskChatWords.sender(from: "outside", by: "octo", mine: false) == "octo, from outside Toolroll")
        #expect(TaskChatWords.sender(from: "later", by: "ana", mine: true) == "Sent with your sign-in")
    }

    @Test func theSavedConversationReadsAsAChat() throws {
        var chat = TaskChat()
        chat.show(try JSONDecoder().decode(TaskConversation.self, from: engineFixture("task-conversation")))
        #expect(chat.items.allSatisfy { $0.key != nil })
        #expect(!chat.rows().isEmpty)
        // A kind from a later server is left out, never shown as something else.
        let later = Data(#"{"version":1,"task":"t","root":"t","items":[{"kind":"poll","key":"x"}],"older":null,"agent":null,"live":null}"#.utf8)
        chat.show(try JSONDecoder().decode(TaskConversation.self, from: later))
        #expect(chat.items.isEmpty && chat.rows().isEmpty)
    }
}
