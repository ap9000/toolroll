import AppKit
import SwiftUI
import Testing
@testable import ToolrollApp
@testable import ToolrollCore

private struct TaskWindowContent: View {
    let store: WorkbenchStore
    let drawn: (String?) -> Void
    @State private var active = NSApplication.shared.isActive

    var body: some View {
        TaskCockpitView(store: store)
            .environment(\.scenePhase, active ? .active : .inactive)
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in active = true }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in active = false }
            .onChange(of: store.taskOpening, initial: true) { _, opening in drawn(opening) }
    }
}

@MainActor
private final class JourneyDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply { .terminateCancel }
}

@MainActor
extension AccountSwitchTests {
    @Test("A read that started before an alert never clears it, and the next one does")
    func readsClearOnlyOlderAlerts() async throws {
        try await openings(inWindow: false)
    }

    @Test("Opening the visible task clears only what was there when the read started",
          .enabled(if: ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_OUT"] != nil))
    func openingAcrossWindows() async throws {
        try await openings(inWindow: true)
    }

    private func openings(inWindow: Bool) async throws {
        let app = NSApplication.shared
        let policy = app.activationPolicy()
        let previous = app.delegate
        let delegate = JourneyDelegate()
        app.delegate = delegate
        defer {
            if app.activationPolicy() != policy { app.setActivationPolicy(policy) }
            app.delegate = previous
            withExtendedLifetime(delegate) {}
        }
        if inWindow, policy == .prohibited { app.setActivationPolicy(.accessory) }
        let task = "tax", path = "/engine/chat/thread/task:tax/read", steps = "/t/tax/steps"
        let chats = "/engine/direct-chats"
        let summary: [String: Any] = [
            "id": chat, "title": "Check tax", "project": "Shop", "branch": "tax", "provider": "claude",
            "modelId": "sonnet", "posture": ["summary": "Local", "detail": "Shop", "sandboxed": true],
            "seen": true, "running": false, "changedFilesCount": 0, "mainDirtyFiles": [],
            "createdAt": "2026-12-01T10:00:00Z", "updatedAt": "2026-12-01T10:00:01Z"
        ]
        let suite = UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: suite))
        let dock = app.dockTile.badgeLabel
        defer {
            preferences.removePersistentDomain(forName: suite)
            app.dockTile.badgeLabel = dock
        }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(suite)
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: file), demoMode: false, preferences: preferences)
        AccountEngine.with { $0 = .init(replies: [path: ["ok": true], chats: ["threads": [summary]]]) }
        store.isLocalSession = true
        connect(store, as: "alice")
        store.isSetupOpen = false
        store.workRowsResponse = WorkRowsResponse(rows: [WorkRow(id: task, title: "Check tax", status: .needs, word: "Question")])
        store.selectedTaskId = task
        var rendered: String?
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 900), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: TaskWindowContent(store: store) { rendered = $0 })
        defer {
            AccountEngine.letGo()
            window.orderOut(nil)
            window.contentView = nil
        }

        func waitFor(_ state: String, _ ready: () -> Bool) async throws {
            let end = ContinuousClock.now + .seconds(10)
            while !ready() {
                try #require(ContinuousClock.now < end, "Waiting for \(state), active \(app.isActive), key \(window.isKeyWindow), visible \(window.occlusionState.contains(.visible))")
                app.updateWindows()
                try await Task.sleep(for: .milliseconds(20))
            }
        }
        func stage(_ opening: String, question: Int = 7) {
            AccountEngine.with { $0.replies[steps] = [
                "version": 1, "opening": opening, "task": ["id": task, "title": "Check tax", "state": "running"],
                "cards": [], "question": ["id": question, "text": question == 7 ? "Round the total?" : "Show tax separately?", "recap": "", "options": []]
            ] }
        }
        func openings() throws -> [String] {
            let posts = AccountEngine.with { $0.posts.filter { $0.path == path } }
            return try posts.map {
                #expect($0.account == "alice")
                let body = try JSONDecoder().decode([String: String].self, from: Data($0.raw.utf8))
                return try #require(body["opening"])
            }
        }

        stage("task:tax|hidden|background")
        await store.loadSelectedTaskDetails(taskId: task)
        #expect(store.taskOpening == "task:tax|hidden|background")
        let bell = store.notificationBellBadgeCount, badge = store.dockBadgeCount(for: store.workRowsResponse.rows)
        AccountEngine.with { $0.holds = chats }
        let read = Task { await store.refreshDirectChats() }
        try await waitFor("the list read") { AccountEngine.with { !$0.waiting.isEmpty } }
        let thread = AgentChatThread(id: chat, title: "Check tax", projectName: "Shop", provider: .claude)
        store.recordDirectChatCompletion(thread: thread, visible: false)
        let alert = try #require(store.chats.directChatAlerts.first)
        #expect(alert.threadId == thread.id && !alert.isRead)
        AccountEngine.letGo()
        await read.value
        #expect(store.chatThreads.first?.seen == true)
        #expect(store.chats.directChatAlerts.first?.id == alert.id)
        #expect(store.chats.directChatAlerts.first?.isRead == false)
        #expect(store.notificationBellBadgeCount == bell + 1)
        #expect(app.dockTile.badgeLabel == String(badge + 1))
        await store.refreshDirectChats()
        #expect(store.chats.directChatAlerts.first?.isRead == true)
        #expect(store.notificationBellBadgeCount == bell)
        #expect(app.dockTile.badgeLabel == (badge == 0 ? nil : String(badge)))
        #expect(sentBy(path).isEmpty)
        guard inWindow else { return }
        let first = "task:tax|one|first", second = "task:tax|two|second"
        stage(first)
        await store.loadSelectedTaskDetails(taskId: task)
        window.center()
        window.orderFrontRegardless()
        app.activate()
        NSRunningApplication.current.activate(options: [.activateAllWindows])
        window.makeKeyAndOrderFront(nil)
        try #require(window.windowNumber > 0, "No WindowServer window was allocated.")
        try await waitFor("the key task window") { app.isActive && window.isKeyWindow && window.occlusionState.contains(.visible) }
        try await waitFor("the first opening") { !sentBy(path).isEmpty }
        #expect(try openings() == [first])

        stage("task:tax|one|reload")
        AccountEngine.with { $0.holds = steps }
        let reload = Task { await store.loadSelectedTaskDetails(taskId: task) }
        try await waitFor("the quiet reload") { AccountEngine.with { !$0.waiting.isEmpty } }
        #expect(store.taskOpening == first)
        AccountEngine.letGo()
        await reload.value
        #expect(store.taskOpening == "task:tax|one|reload")
        try await waitFor("the reloaded question to draw") { rendered == "task:tax|one|reload" }
        await store.refreshDirectChats()
        #expect(try openings() == [first])

        let sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 240), styleMask: [.titled], backing: .buffered, defer: false)
        sheet.isReleasedWhenClosed = false
        defer {
            if window.attachedSheet === sheet { window.endSheet(sheet) }
            sheet.orderOut(nil)
        }
        window.beginSheet(sheet, completionHandler: nil)
        try await waitFor("the sheet covering the task") { window.attachedSheet === sheet && sheet.isKeyWindow }
        stage(second, question: 8)
        await store.loadSelectedTaskDetails(taskId: task)
        #expect(store.taskOpening == second)
        try await waitFor("the new question behind the sheet") { rendered == second }
        await store.refreshDirectChats()
        #expect(try openings() == [first])

        window.endSheet(sheet)
        try await waitFor("the new question to come into view") { sentBy(path).count >= 2 }
        await store.refreshDirectChats()
        #expect(try openings() == [first, second])
    }
}
