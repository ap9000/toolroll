import AppKit
import SwiftUI
import Testing
import ToolrollShared
@testable import ToolrollApp
@testable import ToolrollCore

@MainActor
enum HomeWindowFocus {
    private static var inUse = false
    private static var waiting: [CheckedContinuation<Void, Never>] = []

    static func acquire() async {
        if inUse {
            await withCheckedContinuation { waiting.append($0) }
        } else {
            inUse = true
        }
    }

    static func release() {
        if waiting.isEmpty { inUse = false }
        else { waiting.removeFirst().resume() }
    }
}

@MainActor
@Suite("What was typed stays with its account", .serialized)
struct AccountChatsTests {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("tr-" + UUID().uuidString)
    private let key = ["sk_", "live_", "a1B2" + UUID().uuidString.replacingOccurrences(of: "-", with: "")].joined()

    private func launched() -> WorkbenchStore {
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles")), demoMode: false,
                                   pageDraftDirectory: root.appendingPathComponent("drafts"))
        store.activeProfile = ConnectionProfile(name: "local", origin: "http://launch." + UUID().uuidString, account: "local", token: "", label: "", isDemo: false)
        return store
    }

    private func join(_ store: WorkbenchStore, _ account: String, install: String = "orders.db", port: Int = 9) async {
        await store.adoptConnectedLocalSession(.init(origin: "http://127.0.0.1:\(port)", account: account, cookieHeader: "tr_s=a", csrf: "c", key: "k", epoch: "e",
                                                     databasePath: root.appendingPathComponent(install).path), silent: true)
    }

    private func pair(_ store: WorkbenchStore, _ account: String, workspace: String? = nil) async {
        await store.savePairedProfile(ConnectionProfile(name: account, origin: "http://127.0.0.1:9", account: account, token: "t", workspaceId: workspace, label: "", isDemo: false))
    }

    private func homeKey(_ account: String, install: String = "orders.db") -> String {
        "toolroll.draft." + [root.appendingPathComponent(install).path, account, "home"].map { "\($0.utf8.count):\($0)" }.joined()
    }

    private func saved(_ key: String) -> String { UserDefaults.standard.data(forKey: key).map { String(decoding: $0, as: UTF8.self) } ?? "" }

    private func save(_ text: String, for key: String) {
        var draft = ComposerDraft()
        draft.restoreHistory(key: key)
        draft.text = text
    }

    private func forget() {
        for name in UserDefaults.standard.dictionaryRepresentation().keys where name.contains(root.path) || name.contains("http://launch.") {
            UserDefaults.standard.removeObject(forKey: name)
        }
    }

    private func until(_ what: String, _ ready: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(10)
        while !ready() {
            try #require(ContinuousClock.now < end, "Never: \(what)")
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    private func settle(_ host: NSView? = nil) async throws {
        for _ in 0..<20 { host?.layoutSubtreeIfNeeded(); try await Task.sleep(for: .milliseconds(5)) }
    }

    private func onHome(_ store: WorkbenchStore) async throws -> (NSWindow, NSView) {
        await AccountKeyboard.take()
        defer { AccountKeyboard.release() }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 820), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: WorkHomeView(store: store))
        host.sizingOptions = []
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        try await settle(host)
        return (window, host)
    }

    @Test("What was typed on Home before Toolroll ran is there once it does, and the saved draft returns after it", arguments: ["typed", "chat", "task"])
    func launchText(sent: String) async throws {
        defer { forget() }
        for (text, earlier) in [("Round the invoice", ""), ("Round the invoice", "Check the totals"), ("Use " + key, "Check the totals")] {
            let store = launched(), install = UUID().uuidString, home = homeKey("alice", install: install)
            if !earlier.isEmpty { save(earlier, for: home) }
            await HomeWindowFocus.acquire()
            defer { HomeWindowFocus.release() }
            let (window, host) = try await onHome(store)
            defer { window.close() }
            let offline = store.draftHistoryKey("home")
            store.workDraftText = text
            switch sent {
            case "chat":
                let begun = store.workDraft.begin(), attempt = try #require(begun)
                let outcome = await store.startChatThread(prompt: text, project: nil, requestID: attempt.key, fromHome: true, from: store.sender)
                store.workDraft.finish(attempt, outcome)
                #expect(store.workDraft.problem != nil)
            case "task":
                await store.submitTaskDraft(store.homeDraft, project: nil, planFirst: true)?.value
                #expect(store.workDraft.problem != nil)
            default: break
            }
            await join(store, "alice", install: install)
            try await settle(host)
            #expect(store.workDraftText == text && saved(offline).isEmpty)
            #expect(saved(home).contains(text) == !text.contains(key) && (earlier.isEmpty || saved(home).contains(earlier)))
            var next = ComposerDraft()
            next.restoreHistory(key: home)
            #expect(next.text == (text.contains(key) ? earlier : text))

            let begun = store.workDraft.begin(), attempt = try #require(begun)
            store.workDraft.finish(attempt, .sent)
            #expect(store.workDraftText == earlier && (earlier.isEmpty || saved(home).contains(earlier)))
            #expect(!saved(home).contains(text) && !saved(home).contains(key))
        }
    }

    @Test("Only the first account after launch gets it, whatever comes in between")
    func launchTextOnce() async throws {
        defer { forget() }
        let text = "Use " + key
        let paired = launched()
        paired.workDraftText = text
        await pair(paired, "alice")
        #expect(paired.workDraftText == text)
        await pair(paired, "sam")
        #expect(paired.workDraftText.isEmpty, "Neither has a workspace id")

        let store = launched()
        await join(store, "alice")
        store.workDraftText = text
        store.client = nil
        await join(store, "sam")
        #expect(store.workDraftText.isEmpty)
        store.workDraftText = text
        await store.switchProfile(name: "demo")
        #expect(store.workDraftText.isEmpty)
        store.workDraftText = text
        await join(store, "alice")
        #expect(store.workDraftText.isEmpty)

        let demo = launched()
        await demo.switchProfile(name: "demo")
        demo.workDraftText = text
        await join(demo, "alice")
        #expect(demo.workDraftText.isEmpty)
    }

    @Test("The same install at another address keeps everything, and another account there gets nothing")
    func anotherPort() async throws {
        defer { forget() }
        let store = launched(), text = "Use " + key, rows = #"{"rows":[{"id":"tax","title":"Tax","status":"needs"}]}"#
        func fill() throws {
            store.workDraftText = text
            store.chatReplyDrafts["c"] = ComposerDraft(text: text)
            store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(rows.utf8))
        }
        func kept() -> [Bool] { [store.workDraftText == text, store.chatReplyDrafts["c"]?.text == text, !store.workRowsResponse.rows.isEmpty] }
        await join(store, "alice")
        try fill()
        await join(store, "alice", port: 10)
        #expect(kept() == [true, true, true])
        await join(store, "sam", port: 9)
        #expect(kept() == [false, false, false])
        try fill()
        await join(store, "sam", install: "other.db", port: 9)
        #expect(kept() == [false, false, false])
        await pair(store, "sam", workspace: "w1")
        try fill()
        await store.savePairedProfile(ConnectionProfile(name: "sam", origin: "http://127.0.0.1:10", account: "sam", token: "t", workspaceId: "w1", label: "", isDemo: false))
        #expect(kept() == [false, false, false])
    }

    @Test("What was typed for a task or a review stays behind too")
    func typedElsewhere() async throws {
        defer { forget() }
        let store = launched()
        await join(store, "alice")
        store.chats.taskSteerDrafts["tax"] = ComposerDraft(text: "Use " + key)
        store.queueChatReviewComment(threadId: "c", comment: InlineDiffComment(path: "a.swift", line: 1, text: "Use " + key))
        await join(store, "sam")
        #expect(store.chats.taskSteerDrafts.isEmpty && store.chats.pendingChatReviewComments.isEmpty)
    }

    @Test("The Home box on screen changes with the account, and Undo doesn't bring back the other one's words", arguments: [false, true])
    func homeBox(anotherWindowComesForward: Bool) async throws {
        defer { forget() }
        let store = launched()
        await join(store, "alice")
        await HomeWindowFocus.acquire()
        defer { HomeWindowFocus.release() }
        let (window, host) = try await onHome(store)
        defer { window.close() }
        await AccountKeyboard.take()
        defer { AccountKeyboard.release() }
        func box(_ view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable { return field }
            return view.subviews.lazy.compactMap(box).first
        }
        let field = try #require(box(host))
        func takeFocus() {
            guard field.currentEditor() == nil else { return }
            window.makeKeyAndOrderFront(nil)
            window.makeFirstResponder(field)
        }
        func type(_ text: String) async throws {
            window.makeFirstResponder(field)
            let editor = try #require(field.currentEditor() as? NSTextView)
            editor.insertText(text, replacementRange: editor.selectedRange())
            try await settle(host)
        }
        func undo(menu: Bool = false, redo: Bool = false, printed: String = "z") async throws {
            let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: redo ? [.command, .shift] : .command, timestamp: 0, windowNumber: window.windowNumber,
                                                      context: nil, characters: "z", charactersIgnoringModifiers: redo ? printed.uppercased() : printed, isARepeat: false, keyCode: 6))
            try await until("Undo to reach the box") {
                takeFocus()
                return window.performKeyEquivalent(with: event)
            }
            if menu, let own = field.currentEditor()?.undoManager, own.canUndo { own.undo() }
            try await settle(host)
        }
        try await type("Alice's words")
        try await until("the words") { store.workDraftText == "Alice's words" }
        let other = anotherWindowComesForward ? Screen(TextField("Another", text: .constant("")).textFieldStyle(.roundedBorder)) : nil
        defer { other?.close() }
        if let other {
            try await settle(other.window.contentView)
            other.window.makeFirstResponder(try #require(other.window.contentView.flatMap(box)))
            try await settle(host)
        }
        try await undo(printed: "\u{44F}")
        try await until("the box to empty") { store.workDraftText.isEmpty && field.stringValue.isEmpty }
        try await undo(redo: true)
        try await until("the words again") { store.workDraftText == "Alice's words" }

        let end = ContinuousClock.now + .seconds(10)
        while true {
            takeFocus()
            try await settle(host)
            await join(store, "sam")
            try await settle(host)
            #expect(store.workDraftText.isEmpty && field.stringValue.isEmpty)
            if field.currentEditor() != nil { break }
            try #require(ContinuousClock.now < end, "The box keeps the cursor")
            await join(store, "alice")
        }
        for menu in [false, true, true] {
            try await undo(menu: menu)
            #expect(store.workDraftText.isEmpty && field.stringValue.isEmpty)
        }
        try await type("Sam's words")
        #expect(store.workDraftText == "Sam's words" && saved(homeKey("sam")).contains("Sam's words"))
        #expect(saved(homeKey("alice")).contains("Alice's words") && !saved(homeKey("alice")).contains("Sam"))

        await join(store, "alice")
        try await settle(host)
        #expect(field.stringValue == "Alice's words" && store.workDraftText == "Alice's words")
    }

    private func signedOut(_ store: WorkbenchStore, _ account: String) {
        store.resetWorkspaceForPendingLocalSignIn(.init(origin: "http://127.0.0.1:9", databasePath: root.appendingPathComponent("orders.db").path, account: account))
    }

    private func dates(_ key: String) -> Date? {
        guard let data = UserDefaults.standard.data(forKey: key), let all = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let saved = all["saved"] as? Double else { return nil }
        return Date(timeIntervalSinceReferenceDate: saved)
    }

    private func age(_ key: String, days: Double) throws {
        let data = try #require(UserDefaults.standard.data(forKey: key))
        var all = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        all["saved"] = Date().timeIntervalSinceReferenceDate - days * 86400
        UserDefaults.standard.set(try JSONSerialization.data(withJSONObject: all), forKey: key)
    }

    @Test("Unsent text is there after quitting, only for its account, until it's sent, and never with a key", arguments: ["New work", "Lead tab"])
    func quit(place: String) async throws {
        defer { forget() }
        func open(_ account: String) async throws -> (WorkbenchStore, Screen, ReferenceWritableKeyPath<AccountChats, ComposerDraft>) {
            let store = launched()
            await join(store, account)
            store.inspectorTab = .lead
            await AccountKeyboard.take()
            defer { AccountKeyboard.release() }
            let screen = place == "New work" ? Screen(NewWorkCanvasView(store: store)) : Screen(InspectorView(store: store))
            try await settle(screen.window.contentView)
            return (store, screen, place == "New work" ? \.newWork : \.leadTab)
        }
        for (text, back) in [("Round the invoice", "Round the invoice"), ("Use " + key, "")] {
            let (first, one, box) = try await open("alice")
            first.chats[keyPath: box].text = text
            one.close()
            let (other, two, _) = try await open("sam")
            #expect(other.chats[keyPath: box].text.isEmpty)
            two.close()
            let (next, three, _) = try await open("alice")
            #expect(next.chats[keyPath: box].text == back)
            next.chats[keyPath: box].text = "Check the totals"
            let begun = next.chats[keyPath: box].begin(), attempt = try #require(begun)
            next.chats[keyPath: box].finish(attempt, .sent)
            three.close()
            let (last, four, _) = try await open("alice")
            #expect(last.chats[keyPath: box].text.isEmpty)
            four.close()
        }
    }

    @Test("Having to sign in again hides unsent text and loses none of it", arguments: ["Round the invoice", "a key"], ["alice", "sam"])
    func signInAgain(words: String, account: String) async throws {
        defer { forget() }
        let store = launched(), text = words == "a key" ? "Use " + key : words
        await join(store, "alice")
        let (window, host) = try await onHome(store)
        defer { window.close() }
        store.workDraftText = text
        store.chatReplyDrafts["c"] = ComposerDraft(text: text)
        try await settle(host)
        signedOut(store, "alice")
        try await settle(host)
        #expect(store.workDraftText.isEmpty && store.chatReplyDrafts.isEmpty)
        signedOut(store, "alice")
        store.workDraftText = "And the footer"
        try await settle(host)
        await join(store, account)
        try await settle(host)
        #expect(store.workDraftText == (account == "alice" ? text + "\n\nAnd the footer" : ""))
        #expect(store.chatReplyDrafts["c"]?.text == (account == "alice" ? text : nil))
        #expect(!saved(homeKey("alice")).contains(key))
        await join(store, "alice")
        try await settle(host)
        #expect(account == "alice" || (store.workDraftText == "And the footer" && saved(homeKey("alice")).contains(text) == (words != "a key")))
    }

    @Test("After a restart that asks for the password, saved text waits for the sign-in")
    func signInAfterQuitting() async throws {
        defer { forget() }
        save("Round the invoice", for: homeKey("alice"))
        let store = launched()
        let (window, host) = try await onHome(store)
        defer { window.close() }
        signedOut(store, "alice")
        try await settle(host)
        #expect(store.workDraftText.isEmpty)
        store.workDraftText = "And the footer"
        await join(store, "alice")
        try await settle(host)
        #expect(store.workDraftText == "And the footer" && saved(homeKey("alice")).contains("Round the invoice"))
    }

    @Test("Saved text is deleted a week after it was typed, for every account, and opening it doesn't start the week again")
    func aWeek() throws {
        defer { forget() }
        let (old, recent) = (homeKey("gone"), homeKey("alice"))
        for (key, days) in [(old, 7.1), (recent, 6.0)] {
            save("Round the invoice", for: key)
            try age(key, days: days)
        }
        _ = launched()
        #expect(UserDefaults.standard.object(forKey: old) == nil && saved(recent).contains("Round the invoice"))
        var draft = ComposerDraft()
        draft.restoreHistory(key: recent)
        let typed = try #require(dates(recent))
        #expect(draft.text == "Round the invoice" && Date().timeIntervalSince(typed) > 5 * 86400)
        draft.text = "Round the totals"
        #expect(try Date().timeIntervalSince(#require(dates(recent))) < 60)
    }

    @Test("Words put in a box before its saved ones were read don't replace them: Undo has them")
    func putFirst() {
        defer { forget() }
        save("Round the invoice", for: homeKey("alice"))
        var draft = ComposerDraft(text: "Check the totals")
        draft.restoreHistory(key: homeKey("alice"))
        #expect(draft.text == "Check the totals")
        draft.stepHistory(redo: false)
        #expect(draft.text == "Round the invoice")
    }

    @Test("No write to disk ever holds a value, not even for a moment, however two drafts come together",
          arguments: ["signed in again", "added", "added to", "dictated", "saved by an older version", "undone", "put in both"])
    func everyWrite(way: String) async throws {
        defer { forget() }
        let value = "hunter2" + UUID().uuidString.prefix(8), command = "/secret STRIPE_KEY " + value, home = homeKey("alice")
        nonisolated(unsafe) var writes: [String] = []
        save("Check the totals", for: home)
        let watch = NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: nil) { _ in
            writes.append(UserDefaults.standard.data(forKey: home).map { String(decoding: $0, as: UTF8.self) } ?? "")
        }
        defer { NotificationCenter.default.removeObserver(watch) }
        var draft = ComposerDraft()
        draft.restoreHistory(key: home)
        switch way {
        case "signed in again", "dictated":
            let store = launched()
            await join(store, "alice")
            let (window, host) = try await onHome(store)
            defer { window.close() }
            #expect(store.workDraftText == "Check the totals")
            if way == "dictated" {
                let voice = VoiceDictationController.shared
                voice.bind(store: store)
                defer { voice.teardown() }
                store.workDraftText = command
                store.workDraftText = value
                voice.beginDraft()
                store.workDraftText = ""
                voice.applyTranscriptToDraft("round it")
                #expect(store.workDraftText == value + " round it")
            } else {
                signedOut(store, "alice")
                try await settle(host)
                store.workDraftText = command
                await join(store, "alice")
                try await settle(host)
                #expect(store.workDraftText == "Check the totals\n\n" + command)
            }
        case "added":
            draft.setAside()
            draft.rejoin(ComposerDraft(text: command))
            #expect(draft.text == "Check the totals\n\n" + command && draft.heldKey)
        case "added to":
            draft.text = command
            draft.text = value
            draft.setAside()
            draft.rejoin(ComposerDraft(text: "Round it"))
            #expect(draft.text == value + "\n\nRound it" && draft.heldKey)
        case "put in both":
            draft = ComposerDraft()
            draft.wait(for: home)
            draft.share(command)
            draft.text = ""
            #expect(draft.shared == command)
        case "undone":
            draft.setAside()
            draft.rejoin(ComposerDraft(text: command))
            draft.text = ""
            draft.stepHistory(redo: false)
            draft.stepHistory(redo: true)
            draft.stepHistory(redo: false)
            #expect(draft.text.contains(value) && draft.heldKey)
        default:
            let older = #"{"text":"\#(value)","undo":["\#(command)"],"redo":[],"saved":\#(Date().timeIntervalSinceReferenceDate)}"#
            UserDefaults.standard.set(Data(older.utf8), forKey: home)
            writes = []
            var moved = ComposerDraft(text: "Round it").moved()
            moved.restoreHistory(key: home)
            moved.text = "Round it up"
            #expect(moved.text == "Round it up")
        }
        #expect(!writes.isEmpty)
        #expect(!writes.contains { $0.contains(value) })
    }

    private static let boxes: [(name: String, thread: String, path: ReferenceWritableKeyPath<AccountChats, ComposerDraft>)] =
        [("Home", "home", \.home), ("New work", "new-work", \.newWork), ("Lead tab", "lead-tab", \.leadTab)]

    private func shown(_ store: WorkbenchStore, _ name: String) async throws -> Screen {
        store.inspectorTab = .lead
        await AccountKeyboard.take()
        defer { AccountKeyboard.release() }
        let screen = name == "Home" ? Screen(WorkHomeView(store: store)) : name == "New work" ? Screen(NewWorkCanvasView(store: store)) : Screen(InspectorView(store: store))
        try await settle(screen.window.contentView)
        return screen
    }

    private func started() -> WorkbenchStore {
        WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles")), demoMode: false, pageDraftDirectory: root.appendingPathComponent("drafts"))
    }

    private func key(_ account: String, _ thread: String) -> String {
        "toolroll.draft." + [root.appendingPathComponent("orders.db").path, account, thread].map { "\($0.utf8.count):\($0)" }.joined()
    }

    private var launchKeys: [String] {
        UserDefaults.standard.dictionaryRepresentation().keys.filter { $0.hasPrefix("toolroll.draft.21:http://127.0.0.1:41805:local") }
    }

    @Test("What's typed while Toolroll waits for an account's sign-in is that account's, also after quitting", arguments: ["Home", "New work", "Lead tab"], [true, false])
    func typedWhileWaiting(name: String, atLaunch: Bool) async throws {
        defer { forget(); launchKeys.forEach(UserDefaults.standard.removeObject) }
        let box = try #require(Self.boxes.first { $0.name == name }), earlier = "Check the totals", text = "Round the invoice"
        save(earlier, for: key("alice", box.thread))
        let first = started()
        if !atLaunch { await join(first, "alice") }
        let one = try await shown(first, name)
        signedOut(first, "alice")
        try await settle(one.window.contentView)
        #expect(first.chats[keyPath: box.path].text.isEmpty)
        first.chats[keyPath: box.path].text = text
        try await settle(one.window.contentView)
        #expect(saved(key("alice", box.thread)).contains(text) && saved(key("alice", box.thread)).contains(earlier) && launchKeys.isEmpty)
        one.close()

        let second = started(), two = try await shown(second, name)
        #expect(second.chats[keyPath: box.path].text.isEmpty)
        signedOut(second, "alice")
        try await settle(two.window.contentView)
        #expect(second.chats[keyPath: box.path].text.isEmpty)
        await join(second, "sam")
        try await settle(two.window.contentView)
        #expect(second.chats[keyPath: box.path].text.isEmpty && !saved(key("sam", box.thread)).contains(text))
        two.close()

        let third = started(), three = try await shown(third, name)
        signedOut(third, "alice")
        await join(third, "alice")
        try await settle(three.window.contentView)
        #expect(third.chats[keyPath: box.path].text == text)
        let begun = third.chats[keyPath: box.path].begin(), attempt = try #require(begun)
        third.chats[keyPath: box.path].finish(attempt, .sent)
        #expect(third.chats[keyPath: box.path].text == earlier && !saved(key("alice", box.thread)).contains(text) && launchKeys.isEmpty)
        three.close()
    }

    @Test("Before the first sign-in nothing typed is saved, and what an earlier version left is deleted")
    func launchKey() async throws {
        defer { launchKeys.forEach(UserDefaults.standard.removeObject); forget() }
        let before = started()
        for box in Self.boxes { save("Someone's words", for: before.draftHistoryKey(box.thread)) }
        #expect(launchKeys.count == Self.boxes.count)
        let store = started()
        #expect(launchKeys.isEmpty)
        for box in Self.boxes {
            let screen = try await shown(store, box.name)
            #expect(store.chats[keyPath: box.path].text.isEmpty)
            store.chats[keyPath: box.path].text = "Round the invoice"
            try await settle(screen.window.contentView)
            screen.close()
        }
        #expect(launchKeys.isEmpty)
        await join(store, "alice")
        #expect(Self.boxes.allSatisfy { store.chats[keyPath: $0.path].text == "Round the invoice" && saved(key("alice", $0.thread)).contains("Round the invoice") })
    }

    @Test("A message on its way when the sign-in ended isn't joined to what's typed after it", arguments: ["sent", "failed", "sent while waiting"])
    func onItsWay(outcome: String) async throws {
        defer { forget() }
        let store = started()
        await join(store, "alice")
        let mine = store.homeDraft
        mine.wrappedValue.text = "Round the invoice"
        let begun = mine.wrappedValue.begin(), attempt = try #require(begun)
        signedOut(store, "alice")
        store.workDraftText = "And the footer"
        if outcome == "sent while waiting" { mine.wrappedValue.finish(attempt, .sent) }
        #expect(saved(key("alice", "home")).contains("And the footer"))
        await join(store, "alice")
        if outcome != "sent while waiting" {
            #expect(store.workDraftText == "Round the invoice")
            mine.wrappedValue.finish(attempt, outcome == "sent" ? .sent : .failed("No connection."))
        }
        if outcome == "failed" {
            #expect(store.workDraftText == "Round the invoice" && store.workDraft.problem == "No connection.")
            let again = mine.wrappedValue.begin(), retry = try #require(again)
            #expect(retry.key == attempt.key)
            mine.wrappedValue.finish(retry, .sent)
        }
        #expect(store.workDraftText == "And the footer" && !saved(key("alice", "home")).contains("Round the invoice"))
    }

    @Test("Text put in both Home and the Lead tab goes from the other one when one is sent or emptied", arguments: ["sent", "emptied", "changed there"], [true, false])
    func inBoth(way: String, quit: Bool) async throws {
        defer { forget() }
        var store = started()
        await join(store, "alice")
        store.chats.leadTab.text = "Ask Kim"
        store.startAutomationWithLead()
        let words = store.workDraftText
        #expect(!words.isEmpty && store.chats.leadTab.text == words)
        if way == "changed there" { store.chats.leadTab.text = "Ask about refunds" }
        if quit {
            store = started()
            await join(store, "alice")
            #expect(store.workDraftText == words)
        }
        store.workDraftText += "Monday"
        #expect(store.chats.leadTab.text == (way == "changed there" ? "Ask about refunds" : words))
        if way == "emptied" {
            store.workDraftText = ""
        } else {
            let begun = store.workDraft.begin(), attempt = try #require(begun)
            store.workDraft.finish(attempt, .sent)
        }
        #expect(store.chats.leadTab.text == (way == "changed there" ? "Ask about refunds" : ""))
        guard way != "changed there" else { return }
        #expect(!saved(key("alice", "lead-tab")).contains(words))
        store.chats.leadTab.stepHistory(redo: false)
        #expect(store.chats.leadTab.text == "Ask Kim")
        if way == "sent" { #expect(UserDefaults.standard.object(forKey: key("alice", "home")) == nil) }
    }

    @Test("Text from several starts that never got past the sign-in all comes back, newest first, and none of it shows before", arguments: ["typed", "emptied", "sent"])
    func severalStarts(last: String) async throws {
        defer { forget() }
        save("Check the totals", for: key("alice", "home"))
        for text in ["Round the invoice", "And the footer"] {
            let store = started()
            signedOut(store, "alice")
            store.workDraftText = text
            store.workDraft.stepHistory(redo: false)
            #expect(store.workDraftText.isEmpty)
            store.workDraft.stepHistory(redo: false)
            #expect(store.workDraftText.isEmpty)
            store.workDraft.stepHistory(redo: true)
            #expect(store.workDraftText == text)
        }
        let store = started()
        signedOut(store, "alice")
        if last != "typed" { store.workDraftText = "Never mind" }
        if last == "emptied" { store.workDraftText = "" }
        if last == "sent" {
            let begun = store.workDraft.begin(), attempt = try #require(begun)
            store.workDraft.finish(attempt, .sent)
        }
        #expect(store.workDraftText.isEmpty)
        await join(store, "alice")
        for text in ["And the footer", "Round the invoice", "Check the totals"] {
            #expect(store.workDraftText == text)
            let begun = store.workDraft.begin(), attempt = try #require(begun)
            store.workDraft.finish(attempt, .sent)
        }
        #expect(store.workDraftText.isEmpty && UserDefaults.standard.object(forKey: key("alice", "home")) == nil)
    }

    @Test("Per-task review comments stay scoped by task and account, and diff path resolution fails closed")
    func taskCommentsAndSafeDiffPaths() async throws {
        defer { forget() }
        let store = launched()
        await join(store, "alice")
        let draft = store.chats.reviewDraft(scope: "task-a:7", path: "a.swift", old: true, anchor: 10)
        draft.wrappedValue = "Keep this guard."
        #expect(store.chats.reviewDraft(scope: "task-a:7", path: "a.swift", old: false, anchor: 10).wrappedValue.isEmpty)
        #expect(store.chats.reviewDraft(scope: "task-a:8", path: "a.swift", old: true, anchor: 10).wrappedValue.isEmpty)
        let noteA = InlineDiffComment(path: "Sources/A.swift", line: 10, text: "Check tax", old: true)
        let noteB = InlineDiffComment(path: "Sources/B.swift", line: 4, text: "Check shipping")
        store.chats.queueTaskComment(noteA, for: "task-a")
        store.chats.queueTaskComment(noteB, for: "task-b")
        #expect(store.chats.pendingTaskComments(for: "task-a") == [noteA])
        #expect(store.chats.pendingTaskComments(for: "task-b") == [noteB])
        store.chats.removeTaskComment(id: noteA.id, for: "task-a")
        #expect(store.chats.pendingTaskComments(for: "task-a").isEmpty)
        #expect(store.chats.pendingTaskComments(for: "task-b") == [noteB])
        await join(store, "sam")
        #expect(store.chats.pendingTaskComments(for: "task-b").isEmpty)
        #expect(store.chats.reviewDraft(scope: "task-a:7", path: "a.swift", old: true, anchor: 10).wrappedValue.isEmpty)
        #expect(draft.wrappedValue == "Keep this guard.")

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("tr-diff-" + UUID().uuidString)
        let outside = FileManager.default.temporaryDirectory.appendingPathComponent("tr-out-" + UUID().uuidString)
        defer {
            try? FileManager.default.removeItem(at: dir)
            try? FileManager.default.removeItem(at: outside)
        }
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("src"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        let insideFile = dir.appendingPathComponent("src/a.swift")
        let outsideFile = outside.appendingPathComponent("secret.txt")
        try Data("let ok = true\n".utf8).write(to: insideFile)
        try Data("secret\n".utf8).write(to: outsideFile)
        let escapeLink = dir.appendingPathComponent("src/escape.txt")
        try FileManager.default.createSymbolicLink(at: escapeLink, withDestinationURL: outsideFile)

        let projects = [ProjectRef(name: "Shop", path: dir.path)]
        try FileManager.default.createSymbolicLink(at: dir.appendingPathComponent("src/alias"), withDestinationURL: insideFile)
        #expect(MacDiffPathResolver.resolveFileURL(relativePath: "src/alias", withinRoot: dir.path) == nil)
        #expect(MacDiffPathResolver.trustedProjectRoot(projectName: "Shop", recordedProjects: projects + projects) == nil)
        let resolved = MacDiffPathResolver.resolveFileURL(relativePath: "src/a.swift", projectName: "Shop", recordedProjects: projects, isLocalSession: true, isDemo: false)
        #expect(resolved?.lastPathComponent == "a.swift")
        #expect(MacDiffPathResolver.resolveFileURL(relativePath: "../secret.txt", projectName: "Shop", recordedProjects: projects, isLocalSession: true, isDemo: false) == nil)
        #expect(MacDiffPathResolver.resolveFileURL(relativePath: "/etc/hosts", projectName: "Shop", recordedProjects: projects, isLocalSession: true, isDemo: false) == nil)
        #expect(MacDiffPathResolver.resolveFileURL(relativePath: "src/escape.txt", projectName: "Shop", recordedProjects: projects, isLocalSession: true, isDemo: false) == nil)
        #expect(MacDiffPathResolver.resolveFileURL(relativePath: "src/a.swift", projectName: "Shop", recordedProjects: projects, isLocalSession: false, isDemo: false) == nil)
        #expect(MacDiffPathResolver.resolveFileURL(relativePath: "src/a.swift", projectName: "Shop", recordedProjects: projects, isLocalSession: true, isDemo: true) == nil)
        #expect(MacDiffPathResolver.resolveFileURL(relativePath: "src/a.swift", projectName: "Unknown", recordedProjects: projects, isLocalSession: true, isDemo: false) == nil)

        let deleted = DiffRowLine(id: "d", kind: .deletion, text: "old()", oldLine: 10, newLine: nil, words: [], tokens: [], key: DiffLineKey(path: "src/a.swift", side: "old", line: 10))
        let shiftedContext = DiffRowLine(id: "c", kind: .context, text: "keep()", oldLine: 11, newLine: 10, words: [], tokens: [], key: DiffLineKey(path: "src/a.swift", side: "new", line: 10))
        #expect(MacDiffCodeView.isComposerAnchor(for: deleted, selectedRange: 10...10, quoteOld: true))
        #expect(!MacDiffCodeView.isComposerAnchor(for: shiftedContext, selectedRange: 10...10, quoteOld: true))
        #expect(MacDiffCodeView.accessibilitySummary(for: deleted) == "Removed line 10: old()")
        #expect(MacDiffCodeView.accessibilitySummary(for: shiftedContext) == "Line 10: keep()")

        let range = InlineDiffComment(path: "src/a.swift", line: 10, endLine: 11, text: "Keep both.", old: true)
        let ranged = MacDiffCommentIndex(saved: [], queued: [range])
        #expect(ranged.queued(for: shiftedContext) == [range])
        #expect(ranged.queued(for: deleted).isEmpty)
        let index = MacDiffCommentIndex(saved: [], queued: [noteA], scope: nil, patch: nil)
        #expect(index.queued(for: deleted).isEmpty)
        let matchingDeleted = DiffRowLine(id: "d2", kind: .deletion, text: "old()", oldLine: 10, newLine: nil, words: [], tokens: [], key: DiffLineKey(path: "Sources/A.swift", side: "old", line: 10))
        #expect(index.queued(for: matchingDeleted) == [noteA])
        #expect(index.queuedCount(for: "Sources/A.swift") == 1)

        await join(store, "alice")
        store.chats.taskSendBackNotes["task-a"] = "Keep the existing header"
        store.chats.taskApprovalNotes["task-a"] = "Run tests too"
        store.chats.taskQuestionNotes["task-a"] = "Prefer option B"
        store.chats.taskSendBackNotes["task-b"] = "Other task note"
        #expect(store.chats.taskSendBackNotes["task-a"] == "Keep the existing header")
        #expect(store.chats.taskApprovalNotes["task-a"] == "Run tests too")
        #expect(store.chats.taskQuestionNotes["task-a"] == "Prefer option B")
        #expect(store.chats.taskSendBackNotes["task-b"] == "Other task note")
        await join(store, "sam")
        #expect(store.chats.taskSendBackNotes.isEmpty)
        #expect(store.chats.taskApprovalNotes.isEmpty)
        #expect(store.chats.taskQuestionNotes.isEmpty)
    }
}
