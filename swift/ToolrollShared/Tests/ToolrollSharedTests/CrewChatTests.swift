import Foundation
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

#if DEBUG
@MainActor struct CrewChatTests {
    @Test func pagingAndThreadBoundaries() async throws {
        let model = CrewChatModel()
        let transport = CrewDemo("crew-long")
        await model.open(leadId: "lead:4", seed: nil, allowed: true, stale: false, messages: [], transport: transport.call)
        #expect(model.line == "1 problem")
        #expect(model.latest == 506)
        #expect(!model.more && !model.earlier)
        #expect(model.rows(after: 0).map(\.id) == [1, 2, 3, 4, 6])
        #expect(model.rows(after: 0)[3].replies == "50+ replies")
        await model.openThread(4)
        #expect(model.replies.count == 20)
        #expect(model.moreReplies)
        let cursor = try #require(model.replies.last?.post.seq)
        await model.nextReplies()
        #expect(transport.calls.last?.params.cursor == cursor)
        #expect(Set(model.replies.map(\.id)).count == 40)
        model.closeThread()
        await model.openThread(6)
        #expect(model.root?.direct == "1 direct message · Gemini → Codex")
        #expect(model.replies.isEmpty)
        await model.select(.failures)
        #expect(model.rows(after: 0).map(\.id) == [4])
        await model.select(.intents)
        #expect(model.rows(after: 0).map(\.id) == [2,3])
        await model.select(.decisions)
        #expect(model.rows(after: 0).map(\.id) == [1])
    }

    @Test func thePilePutsWhoNeedsALookInFrontAndSaysItInWords() async {
        let chat = CrewChatModel(), demo = CrewDemo("crew")
        await chat.open(leadId: "lead:4", seed: demo.seed, allowed: true, stale: false, messages: []) { [weak chat] request in
            if request.method == "crew.board.list", chat?.notice == "Stop requested" {
                #expect(chat?.stopping.isEmpty == false)
            }
            return try await demo.call(request)
        }
        #expect(chat.line == "1 problem")
        #expect(chat.pile.map(\.provider) == ["gemini", "claude", "codex"])
        #expect(chat.pile.map { chat.state($0) } == [.working, .working, .problem])
        #expect(CrewPile.spoken(chat) == "Crew, 3 agents working, Codex has a problem")
        var answer = CrewCall("reply", board: 7, write: true)
        answer.params.kind = "question"
        answer.params.replyTo = 4
        answer.params.body = "Keep the row heights."
        await chat.send(answer)
        chat.noticeRead()
        #expect(chat.line == "3 working")
        let reopened = CrewChatModel()
        await reopened.open(leadId: "lead:4", seed: demo.seed, allowed: true, stale: false, messages: [], transport: demo.call)
        #expect(reopened.line == "3 working")
        await reopened.openThread(4)
        #expect(reopened.line == "3 working")
        reopened.closeThread()
        await reopened.reload()
        #expect(reopened.line == "3 working")
        for (author, expected) in [(LeadCrewAuthor.lead, "1 working"), (.lane(lane: "review"), "1 question")] {
            let question = LeadCrewPost(replies: 1, id: 1, board: 7, seq: 1, kind: "question", body: "Keep the row heights?",
                                        at: "2026-12-29T17:01:00.000Z", author: .lane(lane: "ios"))
            let reply = LeadCrewPost(replies: 0, id: 2, board: 7, seq: 2, kind: "decision", body: "Yes.", threadRoot: 1,
                                     at: "2026-12-29T17:02:00.000Z", author: author)
            let page = LeadCrew(leadId: "lead:4", next: 2, more: false,
                                groups: [.init(board: 7, job: "List redraw", posts: [question])],
                                running: [.init(board: 7, task: "ios", run: 1, provider: "codex", title: "List redraw")])
            let fresh = CrewChatModel()
            await fresh.open(leadId: page.leadId, seed: page, allowed: true, stale: false, messages: []) { request in
                if request.method == "crew.board.list" { return try await demo.call(request) }
                var result = CrewResult()
                if request.method == "crew.board.thread" { result.posts = [reply] }
                else { result.crew = page }
                return result
            }
            #expect(fresh.line == expected)
        }
        var stop = CrewCall("stop", board: 7, write: true)
        stop.params.task = "ios"
        stop.params.run = 1
        await chat.send(stop)
        #expect(chat.line == "Stop requested")
        #expect(chat.stopping.isEmpty)
        #expect(CrewPile.spoken(chat) == "Crew, 2 agents working")
        chat.noticeRead()
        #expect(chat.line == "2 working")
        chat.openFan(voiceOver: true)
        #expect(chat.takeAgentFocus(2))
        #expect(!chat.takeAgentFocus(2))
        #expect(!chat.restorePileFocus)
        for (run, task) in [(2, "review"), (3, "safety")] {
            var finish = CrewCall("stop", board: 7, write: true)
            finish.params.task = task
            finish.params.run = run
            await chat.send(finish)
            #expect(chat.fanned == (run == 2))
            #expect(!chat.takeAgentFocus(3))
        }
        #expect(chat.agents.isEmpty)
        #expect(chat.stopping.isEmpty && chat.knowsSpend)
        for (state, line) in [("crew-finished", "Finished"), ("crew-offline", "Offline"), ("crew-off", nil)] {
            let other = CrewChatModel(), sample = CrewDemo(state)
            await other.open(leadId: "lead:4", seed: sample.seed, allowed: true, stale: state == "crew-offline", messages: [], transport: sample.call)
            #expect(other.line == line, "\(state)")
        }
    }

    private func opened(_ state: String) async -> (CrewChatModel, CrewDemo) {
        let model = CrewChatModel(), demo = CrewDemo(state)
        await model.open(leadId: "lead:4", seed: demo.seed, allowed: true, stale: false, messages: [], transport: demo.call)
        return (model, demo)
    }

    @Test func anAnswerOrTheAgentsOwnUpdateSettlesARequest() async {
        for count in [2, 21, 51] {
            for remote in [false, true] {
                let chat = CrewChatModel(), demo = CrewDemo("crew")
                let root = LeadCrewPost(replies: count, settled: false, id: 1, board: 7, seq: 1, kind: "question",
                                        body: "Keep the row heights?", at: "now", author: .lane(lane: "ios"))
                let reply = LeadCrewPost(replies: 0, settled: false, id: 2, board: 7, seq: 2, kind: "failure", body: "Layout failed.",
                                         threadRoot: 1, at: "now", author: .lane(lane: "review"))
                let page = LeadCrew(leadId: "lead:4", next: 2, more: false,
                                    groups: [.init(board: 7, job: "List", posts: [root, reply])],
                                    running: [.init(board: 7, task: "ios", run: 1, provider: "codex", title: "List"),
                                              .init(board: 7, task: "review", run: 2, provider: "claude", title: "Review")])
                await chat.open(leadId: page.leadId, seed: count == 21 ? nil : page, allowed: !remote,
                                stale: false, feedOnly: remote, messages: []) { request in
                    if request.method == "crew.board.list" { return try await demo.call(request) }
                    if request.method == "crew.board.thread" || request.method == "crew.board.read" {
                        throw URLError(.timedOut)
                    }
                    var result = CrewResult()
                    result.crew = page
                    return result
                }
                #expect(chat.line == "1 problem")
                #expect(chat.agents.map { chat.state($0) } == [.question, .problem])
                #expect(chat.rows(after: 0).map(\.id) == [1, 2])
                for (index, kind) in ["status", "control", "finding"].enumerated() {
                    let next = 3 + 2 * index
                    let updates = ["ios", "review"].enumerated().map { offset, task in
                        LeadCrewPost(replies: 0, id: next + offset, board: 7, seq: next + offset, kind: kind,
                                     body: "Checked the layout.", threadRoot: offset == 0 ? nil : 1,
                                     at: "now", author: .lane(lane: task))
                    }
                    let refreshed = LeadCrew(leadId: page.leadId, next: next + 1, more: false,
                                             groups: [.init(board: 7, job: "List", posts: updates)], running: page.running)
                    await chat.open(leadId: page.leadId, seed: refreshed, allowed: false, stale: true, feedOnly: remote,
                                    messages: [], transport: demo.call)
                    let open = kind != "finding"
                    #expect(chat.agents.map { chat.state($0) } == (open ? [.question, .problem] : [.working, .working]))
                    #expect(chat.rows(after: 0).contains { $0.id == 2 } == open)
                }
            }
        }
    }

    @Test func requestStateSurvivesSavingAndMissingReplies() async throws {
        for (settled, count, open) in [(true, 0, false), (true, 30, false), (false, 30, true),
                                      (nil, 1, false), (nil, 30, false), (nil, 0, true)] as [(Bool?, Int, Bool)] {
            let field = settled.map { #","settled":\#($0)"# } ?? ""
            let data = Data(#"""
            {"replies":\#(count),"activeFiles":[],"id":1,"board":7,"seq":1,"kind":"failure",
             "body":"Layout failed.","files":[],"at":"now","overlaps":[],
             "author":{"kind":"lane","lane":"ios"}\#(field)}
            """#.utf8)
            let post = try JSONDecoder().decode(LeadCrewPost.self, from: data)
            let feed = LeadCrew(leadId: "lead:4", next: 31, more: false,
                                groups: [.init(board: 7, job: "List", posts: [post])],
                                running: [.init(board: 7, task: "ios", run: 1, provider: "codex", title: "List")])
            let saved = try JSONDecoder().decode(LeadCrew.self, from: JSONEncoder().encode(feed))
            for offline in [false, true] {
                let chat = CrewChatModel()
                await chat.open(leadId: feed.leadId, seed: offline ? saved : nil, allowed: false,
                                stale: offline, feedOnly: true, messages: []) { request in
                    #expect(!offline && request.method == "lead.crew.read")
                    var result = CrewResult()
                    result.crew = feed
                    return result
                }
                let agent = try #require(chat.agents.first)
                #expect(chat.state(agent) == (open ? .problem : .working))
                #expect(chat.rows(after: 0).map(\.id) == [1])
                if !offline {
                    #expect(chat.line == (open ? "1 problem" : "1 working"))
                }
                for (id, author) in [(32, LeadCrewAuthor.lane(lane: "review")), (33, .lead)] {
                    let reply = LeadCrewPost(replies: 0, id: id, board: 7, seq: id, kind: "finding", body: "Checked.",
                                             threadRoot: 1, at: "now", author: author)
                    let update = LeadCrew(leadId: feed.leadId, next: id, more: false,
                                          groups: [.init(board: 7, job: "List", posts: [reply])], running: feed.running)
                    await chat.open(leadId: feed.leadId, seed: nil, allowed: false, stale: false,
                                    feedOnly: true, messages: []) { _ in
                        var result = CrewResult()
                        result.crew = update
                        return result
                    }
                    #expect(chat.state(agent) == (id == 32 && open ? .problem : .working))
                }
            }
        }
    }

    @Test func anOlderServiceNeedsTheLastReplyBeforeShowingAProblem() async throws {
        let chat = CrewChatModel(), demo = CrewDemo("crew")
        let root = LeadCrewPost(replies: 51, id: 1, board: 7, seq: 1, kind: "failure", body: "Rows jump.",
                                at: "now", author: .lane(lane: "ios"))
        let replies = (2...61).map { id in
            LeadCrewPost(replies: 0, id: id, board: 7, seq: id, kind: "finding", body: "Checked another row.",
                         threadRoot: 1, at: "now", author: .lane(lane: "review"))
        }
        let page = LeadCrew(leadId: "lead:4", next: 61, more: false, groups: [.init(board: 7, job: "List", posts: [root])],
                            running: [.init(board: 7, task: "ios", run: 1, provider: "codex", title: "List")])
        await chat.open(leadId: page.leadId, seed: page, allowed: true, stale: false, messages: []) { request in
            if request.method == "crew.board.list" { return try await demo.call(request) }
            var result = CrewResult()
            if request.method == "crew.board.thread" {
                let cursor = request.params.cursor ?? 0
                result.posts = Array(replies.filter { $0.seq > cursor }.prefix(20))
                result.next = result.posts?.last?.seq ?? cursor
            } else { result.crew = page }
            return result
        }
        await chat.openThread(1)
        for _ in 0..<3 {
            #expect(chat.line == "1 working" && chat.moreReplies)
            await chat.nextReplies()
        }
        #expect(!chat.moreReplies && chat.line == "1 problem")
        chat.closeThread()
        await chat.reload()
        #expect(chat.line == "1 problem")
    }

    @Test func aMessageGoesToEveryoneUnlessThePersonChooses() async throws {
        let (chat, demo) = await opened("crew")
        #expect(chat.box("Hi").placeholder == "Message everyone")
        #expect(chat.box("Hi").crew == LeadMessageCrew(board: 7, job: "List redraw"))
        // What only the Lead can take goes to the Lead, and the box says so.
        #expect(chat.box("Hi", files: true) == CrewBox(placeholder: "Message Lead", note: "Files go to the Lead only."))
        #expect(chat.box(String(repeating: "a", count: 2_000)).crew != nil)
        #expect(chat.box(String(repeating: "a", count: 2_001)) == CrewBox(placeholder: "Message Lead", note: "Over 2,000 characters, this goes to the Lead only."))
        chat.choose(.lead)
        #expect(chat.box("Hi") == CrewBox(placeholder: "Message Lead"))
        let codex = try #require(chat.agents.first { $0.provider == "codex" })
        chat.choose(.agent(codex))
        #expect(chat.box("Hi").placeholder == "Message Codex" && chat.box("Hi").agent == codex && chat.box("Hi").crew == nil)
        #expect(!chat.box("Hi", files: true).sends)
        #expect(!chat.box(String(repeating: "a", count: 4_001)).sends)
        // Sent as a redirect. The box empties and goes back to everyone.
        await chat.tell(codex, " Test the narrowest phone. ")
        #expect(demo.calls.last { $0.method == "crew.board.redirect" }?.params.run == codex.run)
        #expect(chat.told?.text == "Test the narrowest phone.")
        #expect(chat.choice == nil && chat.box("").placeholder == "Message everyone")
        for state in ["crew-off", "crew-finished"] {
            #expect(await opened(state).0.box("Hi").crew == nil, "\(state)")
        }
    }

    @Test func twoCrewsAreNamedAndTheBoxNeverChangesJobByItself() async {
        let (chat, _) = await opened("crew-two")
        #expect(chat.reach.map(\.job) == ["Empty states", "List redraw"])
        #expect(chat.box("Hi").placeholder == "Message everyone on Empty states")
        chat.choose(.job(chat.reach[1]))
        #expect(chat.box("Hi").crew?.board == 7)
        #expect(chat.box("Hi").placeholder == "Message everyone on List redraw")
        #expect(chat.reach[1].receipt == "To everyone on List redraw")
        chat.sentToCrew()
        #expect(chat.box("Hi").crew?.board == 8)
        if let agent = chat.agents.first(where: { $0.board == 7 && $0.provider == "codex" }) {
            chat.choose(.agent(agent))
            #expect(chat.box("").placeholder == "Message Codex on List redraw")
        } else { Issue.record("Missing agent on List redraw") }
        if let agent = chat.agents.first(where: { $0.board == 8 }) {
            chat.choose(.agent(agent))
            #expect(chat.box("").placeholder == "Message Claude on Empty states")
            var stop = CrewCall("stop", board: agent.board, write: true)
            stop.params.task = agent.task
            stop.params.run = agent.run
            await chat.send(stop)
            #expect(chat.reach.map(\.job) == ["List redraw"])
            #expect(!chat.box("Hi").sends)
            #expect(chat.agents.count == 3 && chat.stopping.isEmpty)
        } else { Issue.record("Missing agent on Empty states") }
    }

    @Test func aDraftWaitsForANewRecipientWhenItsJobEnds() async throws {
        let (chat, _) = await opened("crew-two")
        let first = try #require(chat.reach.first)
        let agent = try #require(chat.agents.first { $0.board == first.board })
        chat.typed("Keep the rows aligned.")
        var stop = CrewCall("stop", board: first.board, write: true)
        stop.params.task = agent.task
        stop.params.run = agent.run
        await chat.send(stop)
        let held = chat.box("Keep the rows aligned.")
        #expect(!held.sends && held.crew == nil && held.note != nil)
        #expect(chat.choice == .job(first))
        chat.typed("Keep the last row aligned.")
        #expect(!chat.box("Keep the last row aligned.").sends)
        chat.choose(.lead)
        #expect(chat.box("Keep the last row aligned.").sends && chat.box("Keep the last row aligned.").crew == nil)
        chat.choose(nil)
        #expect(chat.box("Keep the last row aligned.").crew?.board == 7)
        chat.typed("")
        #expect(chat.choice == nil)

        for seeded in [false, true] {
            let restored = CrewChatModel(), jobs = CrewDemo("crew-two")
            let words = "Check the empty list."
            restored.typed(words)
            await restored.open(leadId: nil, seed: nil, allowed: false, stale: true, messages: [], scope: "one", transport: jobs.call)
            #expect(restored.choice == nil && restored.box(words).sends)
            await restored.open(leadId: "lead:4", seed: seeded ? jobs.seed : nil, allowed: true,
                                stale: false, messages: [], scope: "one", transport: jobs.call)
            #expect(!restored.box(words).sends && restored.box(words).crew == nil)
            restored.choose(.job(first))
            #expect(restored.box(words).crew == first)
            await restored.send(stop)
            #expect(!restored.box(words).sends && restored.choice == .job(first))
            await restored.open(leadId: "lead:4", seed: jobs.seed, allowed: true,
                                stale: false, messages: [], scope: "two", transport: jobs.call)
            #expect(!restored.box(words).sends && restored.box(words).crew == nil)
            restored.typed("")
            #expect(restored.box("New words").crew?.board == 7)
        }

        // Alone with the Lead there is nothing to choose, once the Mac has said so. A crew that starts later asks again.
        let alone = CrewChatModel(), quiet = CrewDemo("crew-off")
        let words = "Check the empty list."
        alone.typed(words)
        await alone.open(leadId: "lead:4", seed: nil, allowed: true, stale: true, messages: [], transport: quiet.call)
        #expect(!alone.box(words).sends)
        await alone.open(leadId: "lead:4", seed: nil, allowed: true, stale: false, messages: [], transport: quiet.call)
        #expect(alone.box(words).sends && alone.box(words).crew == nil && !alone.mustChoose)
        quiet.turnOn()
        await alone.reload()
        #expect(!alone.reach.isEmpty && !alone.box(words).sends)

        let (lead, demo) = await opened("crew-off")
        lead.typed("Only for the Lead.")
        demo.turnOn()
        await lead.reload()
        #expect(!lead.reach.isEmpty && lead.choice == .lead)
        #expect(lead.box("Only for the Lead.").crew == nil)
    }

    @Test func aMessageToAStoppedAgentIsHeldAndALostOneIsNotSentTwice() async throws {
        let (chat, transport) = await opened("crew")
        let codex = try #require(chat.agents.first { $0.provider == "codex" })
        chat.choose(.agent(codex))
        var stop = CrewCall("stop", board: 7, write: true)
        stop.params.task = codex.task
        stop.params.run = codex.run
        await chat.send(stop)
        #expect(chat.box("Hi").note == "Codex isn’t working any more. Choose who gets this." && !chat.box("Hi").sends)

        chat.choose(nil)
        chat.choose(.agent(codex))
        #expect(chat.choice == nil)
        await chat.tell(codex, "Check the last row.")
        #expect(!transport.calls.contains { $0.method == "crew.board.redirect" })

        let (lost, demo) = await opened("crew-failed")
        let agent = try #require(lost.agents.first)
        lost.choose(.agent(agent))
        await lost.tell(agent, "Keep the names short.")
        #expect(lost.failure != nil && lost.told == nil && lost.choice == .agent(agent))
        await lost.tell(agent, "Keep the names short.")
        let sent = demo.calls.filter { $0.method == "crew.board.redirect" }
        #expect(sent.count == 2 && Set(sent.map(\.params.idempotencyKey)).count == 1)
        #expect(lost.failure == nil && lost.told != nil)
    }

    @Test func retryBelongsToTheSelectedRecipient() async throws {
        for clear in [true, false] {
            let (chat, demo) = await opened("crew-failed")
            let agent = try #require(chat.agents.first)
            chat.choose(.agent(agent))
            await chat.tell(agent, "Keep the names short.")
            #expect(chat.failure != nil)
            if clear { chat.sentToCrew() } else { chat.choose(.lead) }
            await chat.retry()
            #expect(chat.failure == nil && chat.told == nil)
            #expect(demo.calls.filter { $0.method == "crew.board.redirect" }.count == 1)
        }
        for change in ["agent", "board", "task", "run", "post", "reply"] {
            let (chat, demo) = await opened("crew-failed")
            let agent = try #require(chat.agents.first)
            let other = try #require(chat.agents.last)
            let words = "Keep the names short."
            chat.choose(.agent(agent))
            await chat.tell(agent, words)
            let original = try #require(demo.calls.last)
            chat.typed(words)
            #expect(chat.canRetry)
            var redirect = CrewCall("redirect", board: agent.board, write: true)
            redirect.params.task = agent.task
            redirect.params.run = agent.run
            var next = redirect
            switch change {
            case "agent": next.params.task = other.task; next.params.run = other.run
            case "board": next.params.board = agent.board + 1
            case "task": next.params.task = other.task
            case "run": next.params.run = other.run
            case "post": next = CrewCall("post", board: agent.board, write: true)
            default: next = CrewCall("reply", board: agent.board, write: true); next.params.replyTo = 4
            }
            chat.compose(CrewDraft(title: change, request: next))
            #expect(chat.failure == nil && !chat.canRetry)
            await chat.retry()
            #expect(demo.calls.filter { $0.params.note != nil } == [original])
            #expect(chat.composer?.text == "")
            if change == "agent" {
                next.params.note = words
                await chat.send(next)
                #expect(chat.told == nil && chat.choice == .agent(agent))
            }
            chat.compose(nil)
            chat.compose(CrewDraft(title: "Redirect", request: redirect))
            #expect(chat.composer?.text == words && chat.canRetry)
            await chat.retry()
            #expect(demo.calls.last { $0.params.note != nil } == original)
            #expect(chat.told?.text == words)
        }
        let chat = CrewChatModel(), demo = CrewDemo("crew")
        var writes = 0
        await chat.open(leadId: "lead:4", seed: demo.seed, allowed: true, stale: false, messages: []) { request in
            guard request.params.idempotencyKey != nil else { return try await demo.call(request) }
            writes += 1
            var result = CrewResult()
            result.said = "This job has finished."
            return result
        }
        var post = CrewCall("post", board: 7, write: true)
        post.params.body = "Check the total."
        await chat.send(post)
        await chat.retry()
        #expect(chat.failure != nil && writes == 1)
        #expect(!chat.canRetry)
        let agent = try #require(chat.agents.first)
        chat.choose(.agent(agent))
        await chat.tell(agent, "Keep the names short.")
        #expect(chat.failure != nil && !chat.canRetry)
        chat.choose(.lead)
        #expect(chat.failure == nil)
    }

    @Test func openingShowsTheLatestAndWalksBack() async {
        let model = CrewChatModel()
        let demo = CrewDemo("crew-earlier")
        await model.open(leadId: "lead:4", seed: demo.seed, allowed: true, stale: false, messages: [], transport: demo.call)
        #expect(model.rows(after: 0).map(\.id) == Array(487...506))
        #expect(model.earlier)
        await model.showEarlier()
        #expect(model.rows(after: 0).map(\.id) == Array(467...506))
        var note = CrewCall("post", board: 7, write: true)
        note.params.kind = "question"
        note.params.body = "Is this still going?"
        await model.send(note)
        #expect(model.latest == 507)
        #expect(model.rows(after: 0).map(\.id) == Array(467...507))
        await model.open(leadId: "lead:4", seed: demo.seed, allowed: true, stale: false, messages: [], transport: demo.call)
        #expect(model.rows(after: 0).map(\.id) == Array(467...507))
        await model.showEarlier()
        #expect(model.rows(after: 0).first?.id == 447)
        await model.select(.failures)
        #expect(!model.offline)
    }

    @Test func lostReceiptReplaysOnlyTheOriginalMessage() async {
        let demo = CrewDemo("crew-failed")
        let chat = CrewChatModel()
        await chat.open(leadId: "lead:4", seed: nil, allowed: true, stale: false, messages: [], transport: demo.call)
        var message = CrewCall("reply", board: 7, write: true)
        message.params.kind = "question"
        message.params.replyTo = 4
        message.params.body = "Is the selection still visible?"
        await chat.send(message)
        #expect(chat.failure != nil)
        await chat.retry()
        await chat.retry()
        #expect(chat.failure == nil)
        #expect(demo.calls.filter { $0.params.idempotencyKey != nil } == [message,message])
        await chat.openThread(4)
        #expect(chat.replies.filter { $0.post.body == message.params.body }.count == 1)
    }

    @Test func readOnlyAndSessionChanges() async {
        for state in ["crew-viewer", "crew-finished", "crew-offline"] {
            let chat = CrewChatModel()
            let demo = CrewDemo(state)
            await chat.open(leadId: "lead:4", seed: demo.seed, allowed: state != "crew-viewer", stale: state == "crew-offline",
                            messages: [], scope: "one", transport: demo.call)
            #expect(!chat.empty)
            #expect(!chat.writable(7))
            for act in ["post","reply","resolve","redirect","stop","configure"] {
                var request = CrewCall(act, board: 7, write: true)
                if act == "configure" { request.params.enabled = false }
                await chat.send(request)
            }
            #expect(!demo.calls.contains { $0.params.idempotencyKey != nil })
            await chat.open(leadId: "lead:4", seed: nil, allowed: false, stale: true, messages: [], scope: "two", transport: demo.call)
            #expect(chat.empty)
            #expect(chat.jobs.isEmpty)
        }
    }

    @Test func resolutionAndChatSettingsFollowTheReceipt() async throws {
        let chat = CrewChatModel()
        await chat.demo("crew")
        let conflict = try #require(chat.rows(after: 0).first { $0.id == 3 }?.overlaps.first)
        #expect(conflict.first == "Codex")
        var resolve = CrewCall("resolve", board: 7, write: true)
        resolve.params.post = conflict.post
        resolve.params.path = conflict.path
        resolve.params.body = "Let Codex go first."
        await chat.send(resolve)
        #expect(chat.rows(after: 0).allSatisfy { $0.overlaps.isEmpty })
        await chat.openThread(3)
        #expect(chat.replies.first?.post.body == resolve.params.body)
        for enabled in [false, true] {
            var change = CrewCall("configure", board: 7, write: true)
            change.params.enabled = enabled
            await chat.send(change)
            #expect(chat.active == enabled)
            #expect(chat.writable(7) == enabled)
            #expect(chat.thread == nil)
        }
    }

    @Test func theTurnOnCardShowsThreeLinesAndFoldsTheRest() {
        let card = LeadSetup.terms(CrewSample.lines, title: CrewSample.title, setup: CrewSample.setup)
        #expect(card.shown == [CrewSample.reason, "They share one chat, and you can read all of it.", "Estimated cost $2.40"])
        #expect(card.shown + card.more == CrewSample.lines)
        for other in [LeadSetup.terms(CrewSample.lines, title: "File 3 tasks", setup: CrewSample.setup),
                      LeadSetup.terms(CrewSample.lines, title: CrewSample.title, setup: nil)] {
            #expect(other.shown == CrewSample.lines && other.more.isEmpty)
        }
    }

    @Test func runningAgentsAndSpendUseEveryJobPage() async {
        let chat = CrewChatModel()
        let failure = LeadCrewPost(replies: 0, id: 1, board: 1, seq: 1, kind: "failure", body: "Rows jump.",
                                   at: "2026-12-29T17:04:00.000Z", author: .lane(lane: "Task 1"))
        await chat.open(leadId: "lead:4", seed: nil, allowed: true, stale: false, messages: []) { [weak chat] request in
            var result = CrewResult()
            if request.method == "crew.board.list" {
                result.jobs = (1...3).map { CrewJob(board: $0, title: "Job", enabled: true, finished: false, members: []) }
            } else {
                if request.params.jobCursor == 2 {
                    #expect(chat?.agents.isEmpty == true)
                    #expect(chat?.line == nil)
                    #expect(chat?.pile.isEmpty == true)
                    #expect(chat?.box("").placeholder == nil)
                }
                let ids = request.params.jobCursor == 2 ? [3] : [1, 2]
                result.crew = LeadCrew(leadId: "lead:4", next: 1, more: false, nextJob: ids.last == 3 ? nil : 2,
                    groups: ids.first == 1 ? [.init(board: 1, job: "Job", posts: [failure])] : [],
                    running: ids.map { .init(board: $0, task: "Task \($0)", run: $0, provider: "codex", title: "Check") },
                    meters: ids.map { .init(board: $0, job: "Job", totalMicrousd: 1_000_000, everyone: $0 == 3) })
            }
            return result
        }
        #expect(chat.agents.map(\.run) == [1,2,3])
        #expect(chat.line == "1 problem")
        #expect(chat.box("").crew?.board == 3)
        #expect(chat.spend == 3.0.formatted(.currency(code: "USD")))
        chat.fanned = true
        let empty = LeadCrew(leadId: "lead:4", next: 1, more: false, nextJob: 2, groups: [])
        await chat.open(leadId: "lead:4", seed: empty, allowed: true, stale: true, messages: []) { _ in CrewResult() }
        #expect(!chat.fanned && chat.hasMoreJobs)
    }

    /// The conversation can redraw between reads: a message that moved into an answer no longer has a place of its own.
    @Test func aPostFallsToTheNearestMessageStillShown() async {
        let chat = CrewChatModel()
        let posts = [1, 3].map { LeadCrewPost(replies: 0, id: $0, board: 7, seq: $0, kind: "decision", body: "Post \($0)",
                                              at: "2026-12-29T17:0\($0):00.000Z", author: .lead) }
        let seed = LeadCrew(leadId: "lead:4", next: 3, more: false, groups: [.init(board: 7, job: "Fix totals", posts: posts)])
        let messages = [(55, "2026-12-29T17:00:00.000Z"), (56, "2026-12-29T17:02:00.000Z")]
        await chat.open(leadId: seed.leadId, seed: seed, allowed: false, stale: true, messages: messages) { _ in .init() }
        #expect(chat.rows(after: 55).map(\.id) == [1] && chat.rows(after: 56).map(\.id) == [3])
        await chat.follow([messages[0]])
        #expect(chat.rows(after: 55).map(\.id) == [1, 3])
        await chat.follow([])
        #expect(chat.rows(after: 0).map(\.id) == [1, 3])
    }

    @Test func aReadOnlySessionReadsOnlyTheFeed() async {
        let chat = CrewChatModel(), demo = CrewDemo("crew-earlier"), seed = demo.seed
        await chat.open(leadId: seed.leadId, seed: seed, allowed: false, stale: false, feedOnly: true, messages: []) { request in
            guard request.method == "lead.crew.read" else { throw URLError(.userAuthenticationRequired) }
            return try await demo.call(request)
        }
        #expect(!chat.offline && !chat.empty)
        for id in chat.rows(after: 0).map(\.id) {
            await chat.openThread(id)
            #expect(!chat.offline && !chat.moreReplies)
        }
        #expect(demo.calls.allSatisfy { $0.method == "lead.crew.read" })
    }

    @Test func interleavedJobsHaveStableIdentityAndUnknownSpend() async {
        let chat = CrewChatModel()
        let demo = CrewDemo("crew-unknown")
        let seed = demo.seed
        let posts = seed.groups[0].posts
        let mixed = LeadCrew(leadId: seed.leadId, next: seed.next, more: false, groups: [
            .init(board: 7, job: "List", posts: [posts[0]]),
            .init(board: 8, job: "Search", posts: [.init(replies: 0, id: 2, board: 8, seq: 1, kind: "finding",
                body: "Checked search", at: posts[1].at, author: .lead)]),
            .init(board: 7, job: "List", posts: [posts[2]])
        ], meters: seed.meters)
        await chat.open(leadId: seed.leadId, seed: mixed, allowed: false, stale: true, messages: [(55,posts[1].at)], transport: demo.call)
        #expect(chat.rows(after: 0).map(\.id) == [1])
        #expect(chat.rows(after: 55).map(\.job) == ["Search","List"])
        #expect(chat.spend == "Cost unknown")
        await chat.demo("crew-scroll")
        let ids = chat.rows(after: 0).map(\.id)
        #expect(ids.count == 505)
        await chat.reload()
        #expect(chat.rows(after: 0).map(\.id) == ids)
    }
}
#endif
