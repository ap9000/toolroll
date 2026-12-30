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
        await chat.open(leadId: "lead:4", seed: nil, allowed: true, stale: false, messages: []) { request in
            var result = CrewResult()
            if request.method == "crew.board.list" {
                result.jobs = (1...3).map { CrewJob(board: $0, title: "Job", enabled: true, finished: false, members: []) }
            } else {
                let ids = request.params.jobCursor == 2 ? [3] : [1, 2]
                result.crew = LeadCrew(leadId: "lead:4", next: 0, more: false, nextJob: ids.last == 3 ? nil : 2,
                    running: ids.map { .init(board: $0, task: "Task \($0)", run: $0, provider: "codex", title: "Check") },
                    meters: ids.map { .init(board: $0, job: "Job", totalMicrousd: 1_000_000) })
            }
            return result
        }
        #expect(chat.agents.map(\.run) == [1,2,3])
        #expect(chat.spend == 3.0.formatted(.currency(code: "USD")))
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
