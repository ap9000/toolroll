import AppKit
import Foundation
import SwiftUI
import Testing
import ToolrollShared
import ToolrollSharedUI
@testable import ToolrollApp
@testable import ToolrollCore

@MainActor
enum AccountKeyboard {
    private static var busy = false
    private static var waiting: [CheckedContinuation<Void, Never>] = []

    static func take() async {
        if busy {
            await withCheckedContinuation { waiting.append($0) }
        } else {
            busy = true
        }
    }

    static func release() {
        if waiting.isEmpty { busy = false }
        else { waiting.removeFirst().resume() }
    }
}

@MainActor
private final class Cursor {
    private let window: NSWindow
    private var watch: NSKeyValueObservation?
    private var places: [String] = []
    private var wasInField = false

    init(_ window: NSWindow) {
        self.window = window
        watch = window.observe(\.firstResponder) { [weak self] _, _ in MainActor.assumeIsolated { self?.moved() } }
    }

    var isInField: Bool { (window.firstResponder as? NSTextView)?.isFieldEditor == true }

    private func moved() {
        places.append(place(window.firstResponder))
        if isInField { wasInField = true }
    }

    private func place(_ responder: NSResponder?) -> String {
        guard let responder else { return "nothing" }
        let field = (responder as? NSTextView)?.delegate as? NSTextField
        return String(describing: type(of: responder)) + (field.map { " in \($0.placeholderAttributedString?.string ?? $0.placeholderString ?? "a field")" } ?? "")
    }

    func story(fieldShown: Bool) -> String {
        let what = !fieldShown ? "The note field is missing" : wasInField ? "The note field had the cursor and lost it" : "The note field opened without the cursor"
        let key = NSApp.keyWindow.map { $0 === window ? "this one" : "\(type(of: $0)) “\($0.title)”" } ?? "none"
        return "\(what). Cursor now: \(place(window.firstResponder)); since the press: \(places.isEmpty ? "never moved" : places.joined(separator: ", ")). Key window: \(key)."
    }
}

@MainActor
extension AccountSwitchTests {
    private func crewChat(_ posts: [(id: Int, at: String, body: String, root: Int?)], busy: Bool = false) throws -> Data {
        let waiting = LeadMessage(id: 17, role: "operator", text: "Then check the receipts.", at: "2026-12-19T11:50:00.000Z")
        let page = LeadChatResponse(busy: busy, queued: busy ? [LeadQueuedMessage(id: 17, text: waiting.text, status: "queued")] : [],
                                    messages: [LeadWorkFixtures.question, LeadWorkFixtures.answer, LeadWorkFixtures.joinedFollowUp, LeadWorkFixtures.joinedAnswer]
                                        + (busy ? [waiting] : []))
        var fields = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(page)) as? [String: Any])
        let roots = posts.compactMap(\.root)
        let crew = LeadCrew(leadId: "lead:4", next: posts.last?.id ?? 0, more: false, groups: [.init(board: 7, job: "Fix totals", posts: posts.map { one in
            .init(replies: roots.count { $0 == one.id }, id: one.id, board: 7, seq: one.id, kind: "decision", body: one.body, threadRoot: one.root,
                  at: one.at, author: .lane(lane: "totals"))
        })], running: [.init(board: 7, task: "totals", run: 41, provider: "codex", title: "Fix totals")],
        meters: [.init(board: 7, job: "Fix totals", totalMicrousd: 1_000_000)])
        fields["leadId"] = "lead:4"
        fields["crew"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(crew))
        return try JSONSerialization.data(withJSONObject: fields)
    }

    private var crewJobs: [String: Any] {
        ["jobs": [["board": 7, "title": "Fix totals", "enabled": true, "finished": false, "members": []]], "available": []]
    }

    @Test("A crew post stays on screen when the message before it moved into an answer or still waits", arguments: ["joined", "waiting"])
    func crewPostsKeepTheirPlace(before: String) async throws {
        let at = before == "joined" ? "2026-12-19T11:42:05.000Z" : "2026-12-19T11:51:00.000Z"
        let chat = try crewChat([(1, at, "Round each line once.", nil)], busy: before == "waiting")
        let store = opened(["/engine/chat": ["data": chat], "/engine/chat/crew": crewJobs])
        store.leadChat = try JSONDecoder().decode(LeadChatResponse.self, from: chat)
        let screen = Screen(LeadTranscript(store: store, crew: CrewChatModel(), wide: true))
        defer { screen.close() }
        try await until("the conversation") { screen.exposes("Fix checkout totals") }
        try await until("the crew post") { screen.exposes("Round each line once.") }
    }

    @Test("A read-only remote Mac follows the crew without asking for what it can't have")
    func remoteCrew() async throws {
        let first = (1, "2026-12-19T11:41:00.000Z", "Round each line once.", Int?.none)
        let store = opened(["/engine/chat": ["data": try crewChat([(2, "2026-12-19T11:41:30.000Z", "Receipts match now.", nil),
                                                                  (3, "2026-12-19T11:41:40.000Z", "Checked with the old totals.", 1)])]])
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [AccountEngine.self]
        store.isLocalSession = false
        store.client = ToolrollClient(profile: store.activeProfile, session: URLSession(configuration: config))
        store.leadChat = try JSONDecoder().decode(LeadChatResponse.self, from: crewChat([first]))
        let screen = Screen(LeadTranscript(store: store, crew: CrewChatModel(), wide: true))
        defer { screen.close() }
        try await until("the newer post") { screen.exposes("Receipts match now.") }
        #expect(!screen.exposes("Offline") && !screen.exposes("Try again"))
        try await until("the thread") { screen.press("1 reply") }
        try await until("its reply") { screen.exposes("Checked with the old totals.") }
        #expect(!screen.exposes("Offline"))
    }

    private func home(needs: [ToolrollShared.NeedRow]) throws -> WorkbenchStore {
        let store = opened([:])
        store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data("""
        {"version":1,"projectName":"All projects","needsCount":\(needs.count),"room":"workspace","rows":[],
         "needs":[{"key":"asks","label":"Needs you","count":1,"rows":\(String(decoding: JSONEncoder().encode(needs), as: UTF8.self))}]}
        """.utf8))
        return store
    }

    @Test("The top card opens what it asks for", arguments: ["release", "setup:project", "setup:agent", "setup:task", "project-access:/work/shop"])
    func askOpens(id: String) async throws {
        let release = id == "release", href = release ? "/t/ship-it/release" : id == "setup:task" ? "/tasks/new" : "/projects"
        let store = try home(needs: [ToolrollShared.NeedRow(id: release ? "release:ship-it" : id, title: "Waits for you", href: href, project: release ? nil : "shop", age: "2m",
                                             state: .needs, ask: release ? .release : .setup, line: "Checks passed.", action: .init(label: "Review it", href: href))])
        let coordinator = ToolrollWindowCoordinator.shared, settings = coordinator.openSettingsWindow
        defer { coordinator.openSettingsWindow = settings }
        var shown = false
        coordinator.openSettingsWindow = { shown = true }
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        try await until("the button") { screen.containsIdentifier("home.ask.open") && screen.exposes("Review it") }
        guard id != "setup:task", !id.hasPrefix("project-access:") else { return }
        #expect(screen.control("home.ask.open")?.accessibilityPerformPress?() == true)
        try await until("what it asks for") {
            release ? store.selectedTaskId == "ship-it" : id == "setup:project" ? store.isAddProjectSheetOpen : shown
        }
        #expect(AccountEngine.with { $0.posts.isEmpty })
    }

    @Test("Stop and a note to a direct chat report only what happened", arguments: ["remote", "refused", "accepted"], [false, true])
    func directChatActions(engine: String, steer: Bool) async throws {
        let path = chatPath + (steer ? "/messages" : "/stop")
        let store = opened(engine == "remote" ? [:] : [path: engine == "accepted"
            ? ["ok": true, "said": "The reply stopped.", "threadId": chat, "turnId": "t2"]
            : ["ok": false, "error": "The chat already ended.", "threadId": chat]])
        store.chatThreads = [AgentChatThread(id: chat, title: "Check totals", projectName: "Shop", provider: .claude, modelId: "opus", running: !steer)]
        let lane = try #require(LiveShelfModel.Lane(thread: .direct(chat), provider: "Claude", title: "Check totals", project: "Shop", state: "working", now: "Checking"))
        _ = store.shelfFeed.model { LiveShelfModel([lane]) }
        if engine == "remote" { store.isLocalSession = false }
        await HomeWindowFocus.acquire()
        defer { HomeWindowFocus.release() }
        await AccountKeyboard.take()
        defer { AccountKeyboard.release() }
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        func press(_ id: String) async throws {
            try await until(id) { screen.containsIdentifier(id) && screen.control(id)?.accessibilityPerformPress?() == true }
        }
        let cursor = Cursor(screen.window)
        try await until("Open the chat controls") { screen.press("Steer or stop " + lane.title) }
        if steer {
            do {
                try await until("the note") {
                    screen.containsIdentifier("agent.note") && cursor.isInField
                }
            } catch {
                Issue.record("\(cursor.story(fieldShown: screen.containsIdentifier("agent.note")))")
                throw error
            }
            let editor = try #require(screen.window.firstResponder as? NSTextView)
            editor.insertText("Check reconnects", replacementRange: editor.selectedRange())
        }
        try await press(steer ? "agent.send" : "agent.stop")
        let words = engine == "remote" ? "Nothing was sent." : engine == "refused" ? "The chat already ended." : steer ? "Sent" : "The reply stopped."
        try await until(words) { screen.exposes(words) }
        #expect(!screen.exposes("Stop requested") && !screen.exposes("Check delivery"))
        #expect(sentBy(path) == (engine == "remote" ? [] : ["alice"]))
        #expect(screen.containsIdentifier("agent.note") == (engine != "accepted"))
        if steer { #expect(screen.exposes("Check reconnects") == (engine != "accepted")) }
        if engine == "remote" { #expect(store.chatReplyDrafts[chat]?.isEmpty != false) }
    }
}
