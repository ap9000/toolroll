import AppKit
import SwiftUI
import Testing
@testable import ToolrollCore
@testable import ToolrollApp

@MainActor
@Suite("Direct Chat Chat-Terminal Mac UI proof")
struct DirectChatSessionViewProof {
    private let claudeThreadId = String(repeating: "a", count: 32)
    private let codexThreadId = String(repeating: "c", count: 32)
    private let terminalId = String(repeating: "b", count: 32)

    @Test("Direct Chat session view gates disabled chats, keeps open terminals attached, hides them from standalone list, and cancels waiting")
    func storeBehaviors() async throws {
        let store = WorkbenchStore(demoMode: true)
        store.isSetupOpen = false

        let claude = AgentChatThread(
            id: claudeThreadId,
            title: "Check the discount helper",
            projectName: "Shop",
            branch: "toolroll/chat-discount",
            provider: .claude,
            modelId: "opus",
            running: false,
            changedFilesCount: 1,
            messages: [
                AgentChatMessage(id: "t1-u", role: .user, text: "Check the discount helper"),
                AgentChatMessage(id: "t1-a", role: .assistant, text: "Chat answer: priceWithDiscount lives in src/price.js."),
                AgentChatMessage(id: "t2-u", role: .user, text: "Add a note from terminal"),
                AgentChatMessage(id: "t2-a", role: .assistant, text: "Added a note in src/price.js and updated tests."),
            ]
        )
        let codex = AgentChatThread(
            id: codexThreadId,
            title: "Summarize the readme",
            projectName: "Shop",
            branch: "toolroll/chat-readme",
            provider: .codex,
            modelId: "gpt-6-astra",
            running: false,
            messages: [
                AgentChatMessage(id: "c1-u", role: .user, text: "Summarize the readme"),
                AgentChatMessage(id: "c1-a", role: .assistant, text: "README describes the Shop pricing helpers."),
            ]
        )
        store.chatThreads = [claude, codex]

        // 1. Disabled Terminal (views == ["chat"]): switching to .terminal or .split is refused.
        store.directChatSessionViews[codexThreadId] = SessionView(
            views: ["chat"],
            driver: "chat",
            open: false,
            terminalId: nil,
            terminalUnavailableReason: "Live terminal view isn't available for Codex chats yet."
        )
        store.selectChatThread(codexThreadId)
        store.setChatThreadViewMode(.terminal, for: codexThreadId)
        #expect(store.chatMode(for: codexThreadId) == .chat)
        store.setChatThreadViewMode(.split, for: codexThreadId)
        #expect(store.chatMode(for: codexThreadId) == .chat)

        // 2. Open Direct Chat terminal stays excluded from standaloneTerminalRows and stays in visibleTerminalIds when switching back to Chat.
        let openSv = SessionView(
            views: ["chat", "terminal"],
            driver: "terminal",
            open: true,
            terminalId: terminalId,
            terminalUnavailableReason: nil,
            pendingPrompt: SessionViewPendingPrompt(
                kind: "permission",
                answerIn: "terminal",
                message: "Answer this in the terminal"
            )
        )
        store.directChatSessionViews[claudeThreadId] = openSv
        let summary = TerminalSummary(
            id: terminalId, repo: "/work/shop", project: "Shop", program: "claude",
            branch: "toolroll/chat-discount", startedAt: "2026-12-20T12:00:00Z",
            endedAt: nil, threadId: claudeThreadId
        )
        store.terminalStore.syncSummaries([summary])
        #expect(!store.standaloneTerminalRows.contains { $0.id == terminalId })

        store.selectChatThread(claudeThreadId)
        store.setChatThreadViewMode(.terminal, for: claudeThreadId)
        #expect(store.chatMode(for: claudeThreadId) == .terminal)
        #expect(store.visibleTerminalIds.contains(terminalId))

        // Preserves draft and keeps terminal attached when returning to Chat.
        store.chatReplyDrafts[claudeThreadId] = ComposerDraft(text: "Half-written note kept across switch")
        store.setChatThreadViewMode(.chat, for: claudeThreadId)
        #expect(store.chatMode(for: claudeThreadId) == .chat)
        #expect(store.visibleTerminalIds.contains(terminalId))
        #expect(store.chatReplyDrafts[claudeThreadId]?.text == "Half-written note kept across switch")

        // 3. Waiting for current reply to finish + Cancel.
        store.waitingToOpenChatTerminal[claudeThreadId] = .terminal
        #expect(store.isWaitingToOpenDirectChatTerminal(claudeThreadId))
        store.cancelWaitingToOpenDirectChatTerminal(claudeThreadId)
        #expect(!store.isWaitingToOpenDirectChatTerminal(claudeThreadId))

        // 4. Optional Light & Dark visual proof screenshots when TOOLROLL_DUALUI_SHOTS is set.
        if let dir = ProcessInfo.processInfo.environment["TOOLROLL_DUALUI_SHOTS"], !dir.isEmpty {
            let out = URL(fileURLWithPath: dir, isDirectory: true)
            try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

            // Shot A: Claude Chat with Sidebar ("Needs you"), pendingPrompt ("Answer in terminal"), Queued follow-up, and preserved draft.
            store.queuedTerminalMessagesByThread[claudeThreadId] = "Also double-check edge cases with 0% discount"
            store.selectChatThread(claudeThreadId)
            store.setChatThreadViewMode(.chat, for: claudeThreadId)
            try renderBothAppearances(
                view: HStack(spacing: 0) {
                    InboxSidebarView(store: store).frame(width: 260)
                    Rectangle().fill(ToolrollPalette.line).frame(width: 1)
                    AgentChatView(store: store, thread: claude).frame(maxWidth: .infinity, maxHeight: .infinity)
                },
                size: CGSize(width: 1180, height: 760),
                stem: "mac-chat",
                directory: out
            )

            // Shot B: Split view (Chat + live Terminal side by side on the same session).
            _ = try store.terminalStore.attachDemo(
                terminalId: terminalId,
                taskId: nil,
                project: "Shop",
                program: "claude",
                branch: "toolroll/chat-discount",
                controller: "alex",
                me: "alex"
            )
            store.directChatSessionViews[claudeThreadId] = SessionView(
                views: ["chat", "terminal"],
                driver: "terminal",
                open: true,
                terminalId: terminalId,
                terminalUnavailableReason: nil
            )
            store.queuedTerminalMessagesByThread.removeAll()
            store.setChatThreadViewMode(.split, for: claudeThreadId)
            try renderBothAppearances(
                view: HStack(spacing: 0) {
                    InboxSidebarView(store: store).frame(width: 260)
                    Rectangle().fill(ToolrollPalette.line).frame(width: 1)
                    AgentChatView(store: store, thread: claude).frame(maxWidth: .infinity, maxHeight: .infinity)
                },
                size: CGSize(width: 1180, height: 760),
                stem: "mac-split",
                directory: out
            )

            // Shot C: Non-Claude (Codex) chat with disabled Terminal & Split segments.
            store.selectChatThread(codexThreadId)
            store.setChatThreadViewMode(.chat, for: codexThreadId)
            try renderBothAppearances(
                view: HStack(spacing: 0) {
                    InboxSidebarView(store: store).frame(width: 260)
                    Rectangle().fill(ToolrollPalette.line).frame(width: 1)
                    AgentChatView(store: store, thread: codex).frame(maxWidth: .infinity, maxHeight: .infinity)
                },
                size: CGSize(width: 1180, height: 760),
                stem: "mac-disabled",
                directory: out
            )
        }
    }

    private func renderBothAppearances<V: View>(
        view: V,
        size: CGSize,
        stem: String,
        directory: URL
    ) throws {
        _ = NSApplication.shared
        for (suffix, appearanceName, scheme) in [
            ("light", NSAppearance.Name.aqua, ColorScheme.light),
            ("dark", NSAppearance.Name.darkAqua, ColorScheme.dark),
        ] {
            let appearance = NSAppearance(named: appearanceName)
            let root = view
                .environment(\.colorScheme, scheme)
                .frame(width: size.width, height: size.height)
            let host = NSHostingView(rootView: root)
            host.appearance = appearance
            host.frame = NSRect(origin: .zero, size: size)
            let window = NSWindow(
                contentRect: NSRect(origin: .zero, size: size),
                styleMask: [.borderless],
                backing: .buffered,
                defer: false
            )
            window.appearance = appearance
            window.contentView = host
            window.layoutIfNeeded()
            host.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.08))
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else {
                Issue.record("Failed to create bitmap rep for \(stem)-\(suffix)")
                continue
            }
            host.cacheDisplay(in: host.bounds, to: rep)
            guard let png = rep.representation(using: .png, properties: [:]) else {
                Issue.record("Failed to encode PNG for \(stem)-\(suffix)")
                continue
            }
            let url = directory.appendingPathComponent("\(stem)-\(suffix).png")
            try png.write(to: url)
            window.orderOut(nil)
        }
    }
}
