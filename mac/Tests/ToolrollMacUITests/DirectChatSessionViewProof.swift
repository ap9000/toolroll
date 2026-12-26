import AppKit
import SwiftUI
import Testing
import struct ToolrollShared.DirectChatSecretCard
import class ToolrollShared.DirectSecretEntry
import enum ToolrollShared.DirectSecretFailure
@testable import ToolrollSharedUI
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

        store.chatReplyDrafts[claudeThreadId] = ComposerDraft(text: "Half-written note kept across switch")
        store.setChatThreadViewMode(.chat, for: claudeThreadId)
        #expect(store.chatMode(for: claudeThreadId) == .chat)
        #expect(store.visibleTerminalIds.contains(terminalId))
        #expect(store.chatReplyDrafts[claudeThreadId]?.text == "Half-written note kept across switch")

        store.waitingToOpenChatTerminal[claudeThreadId] = .terminal
        #expect(store.isWaitingToOpenDirectChatTerminal(claudeThreadId))
        store.cancelWaitingToOpenDirectChatTerminal(claudeThreadId)
        #expect(!store.isWaitingToOpenDirectChatTerminal(claudeThreadId))

        if let dir = ProcessInfo.processInfo.environment["TOOLROLL_DUALUI_SHOTS"], !dir.isEmpty {
            let out = URL(fileURLWithPath: dir, isDirectory: true)
            try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

            for result in [nil, "This run only"] as [String?] {
                let card = DirectChatSecretCard(id: terminalId, name: "PAYMENTS_KEY", label: "Payments key",
                    why: "Check whether the payment service includes refunded orders in the export totals.",
                    chat: "Check exports", href: "", result: result, local: "macOS Keychain", replace: false)
                var sample = AgentChatThread(id: codexThreadId, title: "Check exports", projectName: "Shop", provider: .codex)
                sample.messages = AgentChatThread.messagesFromTurns([
                    DirectChatTurnDTO(id: claudeThreadId, seq: 1, userPrompt: "Check the export totals.", secretCard: card,
                                      status: "completed", assistantText: "", createdAt: "2026-12-20T12:00:00Z")
                ])
                try renderBothAppearances(view: AgentChatView(store: store, thread: sample),
                    size: CGSize(width: 1440, height: 900), stem: result == nil ? "synthetic-secret-request" : "synthetic-secret-receipt",
                    directory: out)
            }

            // Every state of the card, with a stand-in value that is gone before anything is drawn.
            let asked = DirectChatSecretCard(id: terminalId, name: "PAYMENTS_KEY", label: "Payments key",
                why: "Check whether the payment service includes refunded orders in the export totals.",
                chat: "Check exports", href: "", localSaved: true, local: "macOS Keychain", replace: false)
            let choice = try #require(asked.choice(nil))
            func ended(_ failure: DirectSecretFailure) async -> DirectSecretEntry {
                let entry = DirectSecretEntry()
                entry.value = UUID().uuidString
                await entry.submit(choice, card: asked, turn: terminalId) { take in _ = try take(); throw failure }
                return entry
            }
            let sending = DirectSecretEntry()
            sending.value = UUID().uuidString
            let (sent, went) = AsyncStream<Void>.makeStream(), (held, letGo) = AsyncStream<Void>.makeStream()
            let task = sending.start(choice, card: asked, turn: terminalId) { take in
                _ = try take()
                went.yield()
                for await _ in held { break }
            }
            for await _ in sent { break }
            let states = [sending, await ended(.replaced), await ended(.unavailable), await ended(.recorded)]
            try renderBothAppearances(
                view: VStack(alignment: .leading, spacing: 20) {
                    ForEach(states.indices, id: \.self) { DirectSecretView(card: asked, entry: states[$0]) }
                }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).background(ToolrollPalette.codeBg),
                size: CGSize(width: 560, height: 900), stem: "synthetic-secret-states", directory: out)
            letGo.yield()
            await task?.value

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

extension DirectChatSessionViewProof {
    @Test func turboDecisionKeepsChatAndDraft() async throws {
        let store = WorkbenchStore(demoMode: true)
        let need = try #require(store.turboNeeds.first)
        let id = try #require(need.turboThreadId)
        store.openTurboChat(id)
        let chat = try #require(store.selectedChatThread)
        let step = try #require(chat.pendingStep)
        #expect(store.turboTitle(need) == chat.title)
        store.chatReplyDrafts[id] = ComposerDraft(text: "Check the refund totals too.")
        await store.changeTurbo(id, action: .pause)
        #expect(store.selectedChatThread?.guardrails?.canResume == true)
        await store.changeTurbo(id, action: .resume)
        #expect(store.selectedChatThread?.pendingStep == step)
        let result = await store.answerTurbo(id, step: step, decision: .deny)
        #expect(result == nil)
        #expect(store.turboNeeds.isEmpty && store.selectedChatThread?.pendingStep == nil)
        #expect(store.chatReplyDrafts[id]?.text == "Check the refund totals too.")
        _ = await store.answerTurbo(id, step: step, decision: .allow)
        let history = try await store.loadTurboSteps(id, before: nil)
        #expect(history.steps.filter { $0.id == step.id }.map(\.outcome) == ["denied"])
    }
}
