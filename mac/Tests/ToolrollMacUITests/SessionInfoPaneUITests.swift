import Foundation
import Testing
import ToolrollCore
import struct ToolrollShared.SessionInfo
@testable import ToolrollApp

@MainActor
struct SessionInfoPaneUITests {
    @Test func visibleReadsCoalesceAndCloseCancelsLateResults() async throws {
        let reader = SessionInfoController()
        let change = LiveSignal.change(room: "agent:15")
        var count = 0
        let first = reader.open(.run(15)) {
            count += 1
            if count == 1 {
                for _ in 0..<3 { reader.receive(change, task: nil) }
            }
            if count == 3 { reader.close() }
            return SessionInfo(run: 15, live: true, tokensIn: count)
        }
        await first?.value
        #expect(count == 2)
        #expect(reader.reading?.info.tokensIn == 2)
        #expect(reader.receive(.change(room: "agent:14"), task: nil) == nil)
        reader.setScrolling(true)
        #expect(reader.receive(change, task: nil) == nil)
        await reader.setScrolling(false)?.value
        #expect(count == 3)
        #expect(reader.reading == nil)
        #expect(reader.receive(change, task: nil) == nil)
        #expect(reader.refresh() == nil)
    }

    @Test func onlyOfflineKeepsTheLastReading() async throws {
        let date = Date(timeIntervalSince1970: 123)
        for refusal in [ToolrollClientError.unauthenticated, .httpStatus(403, ""), .httpStatus(404, ""), .decoding("private")] {
            let reader = SessionInfoController(now: { date })
            var count = 0
            await reader.open(.run(15)) {
                count += 1
                if count == 2 { throw ToolrollClientError.unreachable("") }
                if count == 3 { throw refusal }
                return SessionInfo(run: 15, live: true, folder: "/private/work")
            }?.value
            await reader.refresh()?.value
            #expect(reader.problem == .offline)
            #expect(reader.reading?.received == date)
            await reader.refresh()?.value
            #expect(reader.problem != nil && reader.reading == nil)
            await reader.refresh()?.value
            #expect(reader.problem == nil && reader.reading != nil)
            reader.close()
        }
    }

    @Test func followsFocusWithoutChangingTheDraftOrPermissions() async throws {
        let suite = UUID().uuidString, prefs = try #require(UserDefaults(suiteName: suite))
        defer { prefs.removePersistentDomain(forName: suite) }
        let store = WorkbenchStore(demoMode: true, preferences: prefs)
        store.isSetupOpen = false
        await store.selectTask("t-handoff-rebase")
        #expect(store.activeSessionInfoTarget == .run(15))
        store.toggleInspector(tab: .diff)
        let file = try #require(store.selectedDiffFile)
        let scope = try #require(store.diffReviewKey)
        let line = try #require(file.hunks.first?.lines.first?.newLine)
        store.chats.diffNote.selectionFilePath = file.path
        store.chats.diffNote.selectionStartLine = line
        store.chats.reviewDraft(scope: scope, path: file.path, old: false, anchor: line).wrappedValue = "Keep the file name visible."
        let action = try #require(store.paletteItems().first { $0.action == .switchInspectorTab("session") })
        await store.executePaletteAction(action.action, from: store.sender)
        #expect(store.isInspectorVisible && store.inspectorTab == .session)
        store.toggleInspector(tab: .diff)
        #expect(store.chats.diffNote.normalizedRange(for: file.path) == line...line)
        #expect(store.chats.reviewDraft(scope: scope, path: file.path, old: false, anchor: line).wrappedValue == "Keep the file name visible.")

        let chat = try #require(DemoFixtures.turboChats.first)
        store.paneWorkspace.split(axis: .horizontal, newContent: .agentChat(threadId: chat.id))
        #expect(store.activeSessionInfoTarget == .directChat(chat.id))
        let info = SessionInfo(threadId: chat.id, live: true, access: "macOS sandbox")
        let details = store.sessionDetails(info)
        #expect(details.status.tone == .needs)
        #expect(details.facts.contains { $0.value == "macOS sandbox" })
        #expect(details.facts.contains { $0.value.contains("Read files") })
        let other = DemoFixtures.turboChats[1]
        let paused = store.sessionDetails(SessionInfo(threadId: other.id, live: false))
        #expect(paused.facts.contains { $0.value == other.guardrails?.line })
        #expect(!paused.facts.contains { $0.value.contains("Read files") })
        #expect(paused.facts.filter { $0.group == .usage && $0.kind == .missing }.count == 2)
        let unsafe = SessionDetails(SessionInfo(run: 15, live: true, branch: "main\u{1B}]52;c;secret\u{07}"))
        let branch = try #require(unsafe.facts.first { $0.group == .place })
        #expect(branch.copyValue == nil && !branch.value.contains("secret"))
        store.paneWorkspace.split(axis: .vertical, newContent: .terminal(program: "shell", project: nil))
        #expect(store.activeSessionInfoTarget == nil)

        store.paneWorkspace.focusPrimaryWork()
        store.selectedTerminalId = "shell"
        store.terminalStore.syncSummaries([TerminalSummary(id: "shell", repo: "/work", project: "Shop", program: "shell",
                                                          branch: "main", startedAt: "2026-12-20T14:00:00Z", run: 42)])
        #expect(store.activeSessionInfoTarget == .run(42))
        await store.sessionInfo.open(.run(42)) { SessionInfo(run: 42, live: true) }?.value
        #expect(store.sessionInfo.reading != nil)
        store.activeProfile.account = "maya"
        #expect(store.sessionInfo.reading == nil && store.sessionInfo.target == nil)
    }
}
