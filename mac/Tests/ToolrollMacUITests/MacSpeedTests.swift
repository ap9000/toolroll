import Foundation
import Observation
import Testing
import ToolrollShared
@testable import ToolrollApp
@testable import ToolrollCore

@MainActor @Suite(.serialized)
struct MacSpeedTests {
    private func milliseconds(_ start: ContinuousClock.Instant) -> Double {
        let duration = start.duration(to: .now).components
        return Double(duration.seconds) * 1_000 + Double(duration.attoseconds) / 1e15
    }

    @Test func sidebar() throws {
        let store = WorkbenchStore(demoMode: true)
        let tasks = (0..<500).map { WorkRow(id: "t\($0)", title: "Refund \($0)", project: "Shop", status: .running, word: "Building") }
        let chats = (0..<500).map { AgentChatThread(id: "c\($0)", title: "Refund \($0)", projectName: "Shop", provider: .claude) }
        let terminals = (0..<200).map { TerminalSummary(id: "s\($0)", repo: "/shop", project: "Shop", program: "shell", branch: "main",
                                                       startedAt: "2026-12-01T10:00:00Z", task: "t\($0)") }
        store.workRowsResponse = WorkRowsResponse(rows: tasks)
        store.chatThreads = chats
        store.terminalStore.syncSummaries(terminals)
        let search = "  REFUND   "
        let old = ContinuousClock.now
        let assigned = tasks.compactMap { task in terminals.filter { $0.task == task.id }.first?.id }
        let bound = chats.compactMap { chat in terminals.first { $0.threadId == chat.id && $0.endedAt == nil }?.id }
        let titles = tasks.map(\.title) + chats.map(\.title)
        let count = titles.filter { $0.lowercased().contains(search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) }.count
        let baseline = milliseconds(old)
        let start = ContinuousClock.now
        store.sidebarSearch = search
        let result = store.sidebarCache.snapshot(store)
        let optimized = milliseconds(start)
        let hit = ContinuousClock.now
        let cached = store.sidebarCache.snapshot(store)
        let reuse = milliseconds(hit)
        print("MAC_SPEED sidebar rows=1000 terminals=200 baseline=\(baseline) ms snapshot=\(optimized) ms hit=\(reuse) ms")
        #expect(count == 1000 && assigned.count == 200 && bound.isEmpty)
        #expect(result.running.count + result.remaining.count == count && result.terminals.isEmpty)
        #expect(cached.running.count == 500)
        var first = try #require(chats.first)
        withObservationTracking {
            _ = store.sidebarCache.snapshot(store)
            _ = store.chats.detail(first.id)?.header
            _ = store.chats.indexedThread("c1")
        } onChange: {
            Issue.record("Text invalidated another region")
        }
        first.messages.append(.init(role: .assistant, text: "Checking refunds", isStreaming: true))
        store.chats.replaceDetail(first)
        #expect(store.chats.indexedThread(first.id)?.messages.count == 1)
    }

    @Test func markdown() {
        let chunks = (0..<60).map { i in
            "## Report \(i)\n\nThe **refund total** for order \(i) includes the shipping cost. Check the amount in `Receipt.swift` and confirm the credit before retrying.\n\n- Compare the subtotal with the invoice.\n- Check the transaction date.\n\n```swift\nlet amount = \(i)\n\nprint(amount)\n```\n\n"
        }
        let text = chunks.joined()
        let answers = (1...60).map { String(text.prefix(text.count * $0 / 60)) }
        #expect((15_000...20_480).contains(text.utf8.count))
        let old = ContinuousClock.now
        let expected = answers.map { answer in
            let full = ParsedMarkdown()
            let blocks = full.blocks(for: answer)
            for block in blocks { for raw in block.inlineSources { _ = full.inline(raw) } }
            return blocks
        }
        let baseline = milliseconds(old)
        let parser = ParsedMarkdown()
        let start = ContinuousClock.now
        let frames = answers.map { parser.blocks(for: $0, streaming: true) }
        let final = parser.blocks(for: text)
        for block in final { for raw in block.inlineSources { _ = parser.inline(raw) } }
        let optimized = milliseconds(start)
        print("MAC_SPEED markdown appends=60 bytes=\(text.utf8.count) full=\(baseline) ms incrementalWithFinal=\(optimized) ms")
        #expect(frames == expected && final == expected.last)
        #expect(parser.parsedBytes <= 3 * text.utf8.count)
        for value in ["First\r\n\r\n```\na\n\n", "First\r\n\r\n```\na\n\nb\n```\n\n**next", "Rewritten\n\n• 🎉"] {
            #expect(parser.blocks(for: value, streaming: true) == ParsedMarkdown().blocks(for: value))
        }
    }

    @Test func history() {
        let chats = AccountChats()
        let messages = (1...200).map { LeadMessage(id: $0, role: $0.isMultiple(of: 2) ? "assistant" : "operator", text: "Review \($0)") }
        chats.leadChat = LeadChatResponse(busy: true, messages: messages)
        let turns = (1...60).map { LiveLeadTurn(room: "chat", turnId: 1, text: String(repeating: "a", count: $0)) }
        let old = ContinuousClock.now
        let counts = turns.map { LeadTranscriptLayout.build(messages: messages, queued: [], live: $0, isWorking: true, sending: nil).savedKeys.count }
        let baseline = milliseconds(old)
        chats.setLive(turns.first)
        let original = chats.layout()
        let revision = chats.historyRevision
        let start = ContinuousClock.now
        let next = turns.map { turn in chats.setLive(turn); return chats.layout().savedKeys.count }
        let optimized = milliseconds(start)
        print("MAC_SPEED lead history=200 deltas=60 rebuild=\(baseline) ms cached=\(optimized) ms")
        #expect(counts == next && original == chats.layout() && chats.historyRevision == revision)
        chats.setLive(LeadWorkFixtures.turn(now: nil, parts: [.message(id: "merged", message: 199, text: "Review 199")]))
        #expect(chats.layout().joinedIDs.contains(199) && chats.historyRevision != revision)
    }

    @Test func patch() async throws {
        let lines = (0..<40).map { "-let old\($0) = false\n+let new\($0) = true\n" }.joined()
        let raw = (0..<20).map { "diff --git a/f\($0).swift b/f\($0).swift\n--- a/f\($0).swift\n+++ b/f\($0).swift\n@@ -1,40 +1,40 @@\n" + lines }.joined()
        let old = ContinuousClock.now
        let eager = DiffReviewEngine.parseUnifiedDiff(raw).map { file in
            let body = ResultDiffFileBody(file: 0, path: file.path, meta: ["+++ /dev/null"], hunks: file.hunks)
            let rows = DiffReviewLayout.rows(body: body, complete: false)
            return (rows, DiffReviewLayout.sideBySideRows(from: rows))
        }
        let baseline = milliseconds(old)
        let start = ContinuousClock.now
        let index = await MacPatchIndex.read(raw)
        let file = try #require(index.files.first)
        let single = await MacDiffRows.chat(file, mode: .unified)
        let optimized = milliseconds(start)
        let other = ContinuousClock.now
        let double = await MacDiffRows.chat(file, mode: .sideBySide)
        let switched = milliseconds(other)
        print("MAC_SPEED diff files=20 eagerBoth=\(baseline) ms indexAndFirst=\(optimized) ms switch=\(switched) ms")
        #expect(index.files.count == 20 && eager.count == 20)
        #expect(single.unified == eager[0].0 && single.paired.isEmpty)
        #expect(double.paired == eager[0].1 && double.unified.isEmpty)
        let matches = await MacPatchIndex.targets(index.files, mode: .sideBySide, query: "new22")
        #expect(matches.count == 20 && matches.last?.hasPrefix("f19.swift|") == true)
    }

    @Test func retention() {
        var budget = ByteBudget<String>(10)
        budget.record("first", bytes: 5)
        budget.record("second", bytes: 4)
        budget.touch("first")
        budget.record("third", bytes: 5)
        #expect(budget.trim { _ in false } == ["second"] && budget.total == 10)
        let store = WorkbenchStore(demoMode: true)
        let ids = ["active", "draft", "old", "recent"]
        let threads = ids.map { AgentChatThread(id: $0, title: $0, projectName: "Shop", provider: .claude,
                                                 messages: [.init(role: .assistant, text: String(repeating: "a", count: 16_384))]) }
        store.chatThreads = threads
        store.selectedChatThreadId = ids[0]
        store.chatReplyDrafts["draft"] = ComposerDraft(text: "Check this invoice")
        store.chats.costs = ByteBudget(threads[0].detailBytes * 3)
        let start = ContinuousClock.now
        for id in ids { store.budgetChatDetail(id) }
        let trim = milliseconds(start)
        #expect(store.chats.indexedThread("old")?.messages.isEmpty == true)
        #expect(store.chats.costs.total <= store.chats.costs.limit)
        #expect(store.chatThreads.filter { !$0.messages.isEmpty }.map(\.id) == ["active", "draft", "recent"])
        store.directChatSessionViews["active"] = SessionView(driver: "terminal", open: true)
        store.review.chatTurnDiffs["active"] = AgentChatGitDiff(diffText: "old patch")
        store.waitingToOpenChatTerminal["active"] = .terminal
        let delete = ContinuousClock.now
        store.deleteChatThread(id: "active")
        let elapsed = milliseconds(delete)
        print("MAC_SPEED eviction=\(trim) ms cleanup=\(elapsed) ms retained=\(store.chats.costs.total) bytes")
        #expect(store.directChatSessionViews["active"] == nil && store.chatTurnDiffs["active"] == nil)
        #expect(store.polling == nil && store.waitingToOpenChatTerminal["active"] == nil && store.selectedChatThreadId == nil)
    }
}

extension AccountSwitchTests {
    @Test func optimisticDeliveryAndPinRollback() async throws {
        let store = opened(["/api/team": ["ok": true, "result": ["pins": [["leadId": "design", "name": "Design"]]]]])
        await store.refreshLeadPins()
        try #require(store.pinnedLeads.map(\.id) == ["design"])
        AccountEngine.with { $0.holds = "/api/team"; $0.replies["/api/team"] = ["ok": false] }
        defer { AccountEngine.letGo() }
        let saving = Task { try await store.pinLead("design", pinned: false) }
        try await until("pin request") { AccountEngine.with { !$0.waiting.isEmpty } }
        #expect(store.pinnedLeads.isEmpty)
        AccountEngine.letGo()
        do {
            try await saving.value
            Issue.record("An unsuccessful pin was accepted")
        } catch {
            #expect(store.pinnedLeads.map(\.id) == ["design"])
        }
        store.chatThreads = [AgentChatThread(id: chat, title: "Receipt", projectName: "Shop", provider: .claude)]
        let prompt = "Check the refund total."
        store.chatReplyDrafts[chat] = ComposerDraft(text: prompt)
        let sending = try #require(store.sendChatMessage(threadId: chat))
        #expect(store.chats.detail(chat)?.pending?.text == prompt)
        await sending.value
        #expect(store.chats.detail(chat)?.pending == nil && store.chatReplyDrafts[chat]?.text == prompt)
    }

    @Test func activeTaskReads() async throws {
        let store = opened(["/t/refund/steps": ["version": 1, "task": ["id": "refund", "title": "Refund"], "cards": []],
                            "/t/refund/conversation": ["version": 1, "task": "refund", "root": "refund", "items": []]])
        store.workRowsResponse = WorkRowsResponse(rows: [WorkRow(id: "refund", title: "Refund", project: "Shop",
                                                                  status: .running, word: "Building")])
        store.isInspectorVisible = false
        await store.selectTask("refund")
        try #require(store.taskChat.loaded && store.stepCards?.task.id == "refund")
        await store.loadSelectedTaskDetails(taskId: "refund")
        let reads = AccountEngine.with { $0.reads.filter { $0.contains("/refund/") } }
        #expect(reads.sorted() == ["/t/refund/conversation", "/t/refund/conversation", "/t/refund/steps", "/t/refund/steps"])
    }

    @Test func pickerReadsAndConfirmedDeletion() async throws {
        let path = "/engine/direct-chats"
        let store = opened([path: ["data": try JSONEncoder().encode(ToolrollCore.DirectChatsListResponse(threads: []))],
                            "/engine/agents": ["data": try JSONEncoder().encode(ToolrollCore.AgentsReadResponse(checkedAt: "now"))]])
        store.activeProject = "Shop"
        try await until("project inventory") { store.agentsRead.checkedAt == "now" }
        store.chatThreads = [AgentChatThread(id: chat, title: "Receipt", projectName: "Shop", provider: .claude)]
        store.directChatSessionViews[chat] = SessionView(driver: "terminal", open: true)
        store.review.chatTurnDiffs[chat] = AgentChatGitDiff(diffText: "receipt")
        await store.refreshDirectChats()
        await store.refreshDirectChats()
        #expect(store.chats.detail(chat) == nil && store.directChatSessionViews[chat] == nil)
        #expect(store.chatTurnDiffs[chat] == nil && store.polling == nil)
        let reads = AccountEngine.with { $0.reads }
        #expect(reads.filter { $0 == path }.count == 2)
        #expect(reads.filter { $0 == path + "?project=Shop" }.count == 1)
        #expect(reads.filter { $0 == "/engine/agents?project=Shop" }.count == 1)
    }
}
