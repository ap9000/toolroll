import AppKit
import SwiftUI
import ToolrollSharedUI
import Testing
@testable import ToolrollCore
@testable import ToolrollApp

@MainActor
enum AccessibilityReaders {
    private static var count = 0

    static func start() { count += 1; set() }
    static func stop() { count -= 1; set() }
    private static func set() {
        NSApplication.shared.accessibilitySetValue(count > 0, forAttribute: .init(rawValue: "AXEnhancedUserInterface"))
    }
}

@MainActor
final class Screen {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 900), styleMask: [.titled], backing: .buffered, defer: false)
    private var reading = true

    init(_ view: some View) {
        AccessibilityReaders.start()
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view)
        window.makeKeyAndOrderFront(nil)
    }

    func close() {
        window.close()
        if reading { AccessibilityReaders.stop() }
        reading = false
    }

    private func read(_ node: NSObject, _ name: String) -> Any? {
        node.responds(to: Selector((name))) ? node.perform(Selector((name)))?.takeUnretainedValue() : nil
    }

    private func buttons(in node: Any?) -> [(name: String, node: NSObject)] {
        guard let node = node as? NSObject else { return [] }
        let name = [read(node, "accessibilityLabel"), read(node, "accessibilityTitle")].lazy.compactMap { $0 as? String }.first { !$0.isEmpty }
        let own = read(node, "accessibilityRole") as? String == NSAccessibility.Role.button.rawValue ? [(name ?? "", node)] : []
        return own + (read(node, "accessibilityChildren") as? [Any] ?? []).flatMap { buttons(in: $0) }
    }

    func exposes(_ words: String) -> Bool {
        func contains(_ node: Any?) -> Bool {
            guard let node = node as? NSObject else { return false }
            for key in ["accessibilityLabel", "accessibilityValue", "accessibilityTitle"] {
                if (read(node, key) as? String)?.contains(words) == true { return true }
            }
            return (read(node, "accessibilityChildren") as? [Any] ?? []).contains(where: contains)
        }
        window.contentView?.layoutSubtreeIfNeeded()
        return contains(window.contentView)
    }

    func control(_ identifier: String, in root: NSView? = nil) -> AnyObject? {
        func find(_ value: Any?) -> NSObject? {
            guard let node = value as? NSObject else { return nil }
            if read(node, "accessibilityIdentifier") as? String == identifier { return node }
            for child in read(node, "accessibilityChildren") as? [Any] ?? [] {
                if let match = find(child) { return match }
            }
            return nil
        }
        return find(root ?? window.contentView)
    }

    func frame(of words: String) -> CGRect? {
        func find(_ node: Any?) -> CGRect? {
            guard let node = node as? NSObject else { return nil }
            if ["accessibilityLabel", "accessibilityValue", "accessibilityTitle"].contains(where: { read(node, $0) as? String == words }) {
                return (node as AnyObject).accessibilityFrame?()
            }
            return (read(node, "accessibilityChildren") as? [Any] ?? []).lazy.compactMap(find).first
        }
        window.contentView?.layoutSubtreeIfNeeded()
        return find(window.contentView)
    }

    func containsIdentifier(_ id: String) -> Bool {
        func contains(_ node: Any?) -> Bool {
            guard let node = node as? NSObject else { return false }
            if read(node, "accessibilityIdentifier") as? String == id { return true }
            return (read(node, "accessibilityChildren") as? [Any] ?? []).contains(where: contains)
        }
        window.contentView?.layoutSubtreeIfNeeded()
        return contains(window.contentView)
    }

    func press(_ title: String) -> Bool {
        window.contentView?.layoutSubtreeIfNeeded()
        window.attachedSheet?.contentView?.layoutSubtreeIfNeeded()
        guard let found = [window.attachedSheet?.contentView, window.contentView].lazy.flatMap(buttons).first(where: { $0.name.hasPrefix(title) })?.node as AnyObject? else { return false }
        return found.accessibilityPerformPress?() == true
    }

    var password: NSSecureTextField? {
        func box(_ view: NSView?) -> NSSecureTextField? { (view as? NSSecureTextField) ?? view?.subviews.lazy.compactMap(box).first }
        return box(window.attachedSheet?.contentView)
    }

    func type(_ text: String) -> Bool {
        guard let field = password, field.isEnabled, let sheet = window.attachedSheet, sheet.makeFirstResponder(field), let editor = field.currentEditor() as? NSTextView else { return false }
        editor.insertText(text, replacementRange: editor.selectedRange())
        editor.insertNewline(nil)
        return true
    }
}

@MainActor
final class CountedClicks {
    private(set) var count = 0

    func press(_ screen: Screen, _ name: String) throws {
        count += 1
        try #require(screen.press(name))
    }

    func pressPopover(_ screen: Screen, _ id: String) -> Bool {
        for window in NSApp.windows where window.isVisible && window !== screen.window {
            if screen.control(id, in: window.contentView)?.accessibilityPerformPress?() == true {
                count += 1
                return true
            }
        }
        return false
    }
}

@MainActor
extension AccountSwitchTests {
    @Test("The Lead composer uses the saved effort and starts the selected workflow")
    func composerChoices() async throws {
        let store = WorkbenchStore(demoMode: true)
        let saved = LeadSettings.sample("persistent")
        func menuHeight(loaded: Bool, unavailable: Bool = false) -> CGFloat {
            let menu = LeadModelMenu(loaded ? saved.catalog.map { .init($0.provider, $0.label, $0.options) } : [],
                                     digest: saved.digest, current: loaded ? LeadSettings.sample(unavailable ? nil : "persistent").selection : nil,
                                     unavailable: unavailable, working: false) { _ in }
            return NSHostingView(rootView: menu.frame(width: 260)).fittingSize.height
        }
        #expect(menuHeight(loaded: false) == menuHeight(loaded: true))
        #expect(menuHeight(loaded: false) == menuHeight(loaded: true, unavailable: true))
        let unchosen = LeadModelMenu([], digest: "read", current: .init(provider: nil, model: nil, effort: nil),
                                    unavailable: false, working: false, short: true) { _ in }
        let empty = Screen(unchosen.frame(width: 260))
        defer { empty.close() }
        try await until("a model has not been selected") { empty.exposes("No model selected") }
        let composer = Screen(LeadComposerControls(store: store))
        defer { composer.close() }
        try await until("Lead model") { composer.exposes("GPT-6.3 Astra") }
        try expectOneLine(["New task", "lead.model"], in: composer)
        let firstHeight = composer.window.contentView?.fittingSize.height
        let clicks = CountedClicks()
        try clicks.press(composer, "Lead model")
        try await until("Effort") { clicks.pressPopover(composer, "lead.effort") }
        try await until("High") { clicks.pressPopover(composer, "lead.effort.high") }
        #expect(clicks.count == 3)
        try await until("Saved effort") { composer.exposes("GPT-6.3 Astra, High") && store.sampleLeadEffort == "high" }
        #expect(store.sampleLeadEffort == "high")
        #expect(!composer.exposes("Open on your Mac"))
        store.homeDraft.wrappedValue.text = "Keep the filter when switching tabs"
        #expect(composer.window.contentView?.fittingSize.height == firstHeight)
        store.leadSettings.remember(.sample("medium"), scope: "another project")
        let cached = try await store.leadSettings.read(store.accountMark.uuidString + "installation") {
            Issue.record("Typing must keep the saved settings")
            return LeadSettings.sample(nil)
        }
        #expect(cached.effort == "high")
        let start = clicks.count
        try clicks.press(composer, "New task")
        try #require(store.isNewTaskSheetOpen)
        let sheet = Screen(NewTaskSheet(store: store))
        defer { sheet.close() }
        try await until("Project workflows") { sheet.containsIdentifier("workflow.pick.bug-fix") }
        #expect(store.chats.newTask.title.text == "Keep the filter when switching tabs")
        try clicks.press(sheet, "Bug Fix")
        try await until("Start") { sheet.exposes("Start") }
        try clicks.press(sheet, "Start")
        #expect(clicks.count - start <= 3)
        try await until("Started workflow") { store.notice?.message == "Started Bug Fix (demo)." }
        #expect(!sheet.exposes("Open on your Mac"))
    }

    @Test("A password window opens only on the connection where its button was pressed",
          arguments: ["card", "card waiting", "banner", "merge", "merge waiting", "task"], ["same", "alice", "sam"])
    func passwordWindowOpens(place: String, account: String) async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString), database = folder.appendingPathComponent("orders.db").path
        defer { try? FileManager.default.removeItem(at: folder) }
        let digest = String(repeating: "a", count: 32), setting = #"{"mode":"open","hosts":[],"loopback":"on"}"#
        let terms = #"{"id":"r1","repo":"/shop","digest":"\#(digest)","words":["Allow"],"change":{"add":[],"remove":[]},"before":\#(setting),"after":\#(setting)}"#
        let page = "<div data-agent-request=\"r1\" data-agent-request-digest=\"\(digest)\" data-agent-request-terms=\"\(terms.replacingOccurrences(of: "\"", with: "&quot;"))\"></div>"
        let refused: [String: Any] = ["status": 400, "outcome": "refused", "ok": false, "words": "Enter your password again.", "error": "Enter your password again."]
        let settings = "/settings/project", allow = settings + "/network", merge = chatPath + "/ship", setup = "/control/setup-approve"
        AgentRequestStore.appendForTesting(databasePath: database, request: AgentRequest(
            id: "r1", kind: .network, repo: "/shop", projectName: "Shop", requester: "Claude", summary: "s", why: "w", params: .init()))
        let store = opened([settings: ["html": page], allow: refused, merge + "-preview": preview, merge: refused, setup: refused,
                            "/control/setup-preview": ["html": #"<input name="nonce" value="n"><input name="fingerprint" value="f">"#]], database: database)
        store.approvalSecuritySettings = .default
        let screen: Screen, path: String, button: String
        switch place {
        case "card", "card waiting":
            store.refreshAgentRequests(notifyNew: false)
            (screen, path, button) = (Screen(CardOverlayView(store: store, controller: .shared)), allow, "Allow")
        case "banner":
            store.refreshAgentRequests(notifyNew: false)
            (screen, path, button) = (Screen(AgentRequestsBannerView(store: store)), allow, "Allow")
        case "task":
            try FileManager.default.createDirectory(at: folder.appendingPathComponent("Shop"), withIntermediateDirectories: true)
            store.projectsRead = ProjectsResponse(canAdd: true, projects: [.init(name: "Shop", path: folder.appendingPathComponent("Shop").path)])
            store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(#"{"rows":[{"id":"tax","title":"Tax","status":"running","project":"Shop"}]}"#.utf8))
            store.selectedTaskId = "tax"
            store.stepCards = try JSONDecoder().decode(StepCardsResponse.self, from: Data(#"{"version":1,"task":{"id":"tax","title":"Tax","state":"running"},"cards":[{"key":"build","label":"Build","state":"now","mark":"dot","sentence":"Building","needsYou":false,"inChain":true,"runs":[7]}]}"#.utf8))
            store.selectedLiveRunId = 7
            store.liveRunRecords = [LiveAgentRecord(k: "text", at: "2026-12-01T10:00:00Z", textLines: ["getaddrinfo ENOTFOUND registry.npmjs.org"])]
            (screen, path, button) = (Screen(TaskCockpitView(store: store)), setup, "Approve setup")
        default:
            if place == "merge waiting" { AccountEngine.with { $0.replies[merge + "-preview"]?["title"] = "Totals " } }
            await store.openChatShipSheet(threadId: chat)
            (screen, path, button) = (Screen(DirectChatShipSheet(store: store)), merge, "Merge changes")
        }
        defer { screen.close() }
        var first = path
        if place == "card waiting" { first = settings }
        if place == "merge waiting" { first = merge + "-preview" }
        AccountEngine.with { $0.holds = first }
        if place == "card waiting" {
            try await until("pending network terms") { AccountEngine.with { !$0.waiting.isEmpty } }
            #expect(!screen.press(button) && sentBy(path).isEmpty)
        } else {
            try await until(button) { screen.press(button) }
            try await until("the request") { AccountEngine.with { !$0.waiting.isEmpty } }
        }
        if account != "same" { connect(store, as: account, database: database) }
        AccountEngine.letGo()
        if account == "same" {
            if place == "card waiting" {
                try await until("unrestricted network warning") { screen.exposes("reach any host") }
                try await until(button) { screen.press(button) }
            }
            try await until("the password window") { screen.password != nil }
            AccountEngine.with { $0.replies[path] = ["ok": true, "outcome": "done", "words": "Saved.", "said": "Saved."] }
            try await until("the password") { screen.type(typed) }
            try await until("the window to close") { screen.window.attachedSheet == nil }
            #expect(passwordSent && sentBy(path) == ["alice", "alice"])
        } else {
            for _ in 0..<60 { try await Task.sleep(for: .milliseconds(5)) }
            #expect(screen.window.attachedSheet == nil && !passwordSent)
            #expect(sentBy(path) == (place.hasSuffix("waiting") ? [] : ["alice"]))
        }
    }

    @Test("A second Lead pick waits for the new digest, even after the role catalog arrives")
    func leadDigestOrder() async throws {
        let path = "/settings/models/agent", scope = "installation"
        func reply(_ digest: String) -> [String: Any] {
            ["canChange": true, "roles": [], "lead": ["scope": scope, "digest": digest, "overridden": false,
                "provider": "codex-subscription", "model": "astra", "projects": [], "catalog": []] as [String: Any]]
        }
        let store = opened(["/engine/models": reply("first"), path: ["ok": true, "outcome": "done", "words": "Saved."]])
        let picker = MacLeadPicker()
        await picker.load(store, scope: scope)
        var choice = try #require(picker.state.read?.selection)
        choice.effort = "high"
        AccountEngine.with {
            $0.afterPost[path] = ["/engine/models": reply("second")]
            $0.holds = "/engine/models"
        }
        defer { AccountEngine.letGo() }
        let save = try #require(picker.pick(choice, store: store, scope: scope))
        #expect(picker.state.pending == choice)
        #expect(picker.pick(choice, store: store, scope: scope) == nil)
        try await until("role refresh") { AccountEngine.with { !$0.waiting.isEmpty } }
        let releaseRole = AccountEngine.with { $0.waiting.removeFirst() }
        releaseRole()
        try await until("new Lead digest") { AccountEngine.with { !$0.waiting.isEmpty && $0.reads.last?.contains("lead=1") == true } }
        #expect(picker.state.pending == choice)
        #expect(picker.pick(choice, store: store, scope: scope) == nil)
        AccountEngine.letGo()
        await save.value
        #expect(picker.state.pending == nil && picker.state.read?.digest == "second")
        choice.effort = "low"
        let second = try #require(picker.pick(choice, store: store, scope: scope))
        await second.value
        let posts = AccountEngine.with { $0.posts.filter { $0.path == path }.map(\.raw) }
        try #require(posts.count == 2)
        #expect(posts[0].contains("digest=first") && posts[1].contains("digest=second"))
    }

    @Test("Pinning inherited Lead effort signs the project on the original Mac", arguments: ["same", "sam"])
    func projectLead(account: String) async throws {
        let path = "/settings/models/agent"
        let agent = "codex-subscription", model = "gpt-6.3-astra"
        let option: [String: Any] = ["label": "Astra", "value": model, "efforts": ["high", "persistent"]]
        let lead: [String: Any] = [
            "scope": "shop", "digest": "shop-read", "overridden": false,
            "provider": agent, "model": model, "effort": "persistent",
            "projects": [["id": "shop", "name": "Shop"]],
            "catalog": [["provider": agent, "label": "Codex", "options": [option]] as [String: Any]]
        ]
        let store = opened(["/engine/models": ["lead": lead], path: ["status": 400, "outcome": "refused", "words": "Enter your password again."]])
        let screen = Screen(Form { LeadSettingsSection(store: store, scope: "shop") })
        defer { screen.close() }
        try await until("the effort picker") { screen.containsIdentifier("lead.effort") }
        try await until("saving the project") { screen.press("Save Lead") }
        try await until("the password prompt") { store.modelPasswordPrompt != nil }
        if account == "same" {
            AccountEngine.with { $0.replies[path] = ["ok": true, "outcome": "done", "words": "Saved."] }
        } else {
            connect(store, as: account)
            #expect(store.modelPasswordPrompt == nil && !store.changingLead)
        }
        await store.retryPendingModelChange(password: typed)
        let posts = AccountEngine.with { $0.posts.filter { $0.path == path } }
        #expect(posts.count == (account == "same" ? 2 : 1))
        for post in posts {
            let body = post.raw.removingPercentEncoding ?? post.raw
            #expect(post.account == "alice" && body.contains("digest=shop-read") && body.contains("scope=shop"))
            #expect(body.contains("lead=codex-subscription|gpt-6.3-astra") && body.contains("lead-effort=persistent"))
        }
        #expect(!store.changingLead && (account == "same") == passwordSent)
    }

    @Test("Changing a model asks for the password only on the connection where it was chosen", arguments: ["same", "alice", "sam"], ["choosing", "typing"])
    func modelPassword(account: String, moment: String) async throws {
        let store = opened(["/settings/models/agent": ["status": 400, "outcome": "refused", "words": "Enter your password again."]])
        let choose = { Task { [sender = store.sender] in await store.selectModel(value: "claude|opus", label: "Opus", forRoleKey: "build", from: sender) } }
        if moment == "choosing" { AccountEngine.with { $0.holds = "/settings/models/agent" } }
        let choosing = choose()
        if moment == "choosing" { try await until("the request") { AccountEngine.with { !$0.waiting.isEmpty } } } else { await choosing.value }
        if account != "same" { connect(store, as: account) }
        AccountEngine.letGo()
        await choosing.value
        #expect((store.modelPasswordPrompt != nil) == (account == "same" || (account == "alice" && moment == "typing")))
        await store.retryPendingModelChange(password: typed)
        #expect(passwordSent == (account == "same") && (account == "same" || store.modelPasswordPrompt == nil))
    }

    @Test("The password window for a terminal closes with its connection", arguments: ["alice", "sam"])
    func terminalPassword(account: String) {
        let store = opened()
        store.pendingTerminalStart = PendingTerminalStart(
            pressed: store.pressed, taskId: nil, project: nil, runId: nil, program: "shell", openDrawer: false, reuseExisting: false, threadKey: nil,
            inSplitPane: false, selectAsStandalone: false, message: "Enter your password.", connectionGeneration: 0, origin: "", account: "alice")
        connect(store, as: account)
        #expect(store.pendingTerminalStart == nil)
    }

    @Test("Once a password is set somewhere else, no button still asks to set one", arguments: ["Home", "task", "banner"])
    func passwordSetElsewhere(place: String) async throws {
        func card(_ problem: String) -> [String: Any] {
            ["version": 1, "task": "tax", "key": "k", "digest": "d", "nonce": "n", "terms": [["label": "Goal", "words": "Round"]], "problem": problem]
        }
        func session(passwordSet: Bool) -> LocalSessionCredentials {
            LocalSessionCredentials(origin: "http://127.0.0.1:9", account: "alice", cookieHeader: "tr_s=alice", csrf: "c", key: "k", epoch: "e",
                                    databasePath: install, passwordSet: passwordSet, authMethod: .passwordSignIn)
        }
        let path = "/t/tax/approval", store = opened([path: card("Set a password to approve this.")])
        store.adoptRenewedSession(session(passwordSet: false))
        store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(#"{"rows":[{"id":"tax","title":"Tax","status":"needs","need":{"ask":"approve"}}]}"#.utf8))
        let row = try #require(store.workRowsResponse.rows.first), client = try #require(store.client)
        let screen = place == "Home" ? Screen(HomeTaskActions(store: store, client: client, row: row, visible: true)) : nil
        defer { screen?.close() }
        switch place {
        case "Home":
            #expect(screen?.press("Review plan") == true)
            try await until("the plan") { screen?.press("Set password") == true }
            store.isSetPasswordOpen = false
        case "task":
            store.selectedTaskId = "tax"
            await store.reviewSelectedPlan(task: "tax")
            #expect(store.approvalCard?.problem == "Set a password to approve this.")
        default:
            #expect(store.showPasswordNudge)
        }
        AccountEngine.with { $0.replies[path] = card("Enter your password to approve.") }
        store.adoptRenewedSession(session(passwordSet: true))
        switch place {
        case "Home": try await until("Approve") { screen?.press("Approve and build") == true }
        case "task": try await until("the plan again") { store.approvalCard?.problem == "Enter your password to approve." }
        default: #expect(!store.showPasswordNudge)
        }
    }

    @Test("A new ship preview requires review before authentication, even with the same filenames", arguments: [true, false])
    func directChatShipSubstantiveChangeBlocksAuth(filesChanged: Bool) async throws {
        var initial = preview
        initial["title"] = "Totals "
        var updated = initial
        updated["termsDigest"] = "d2"
        if filesChanged { updated["changedFiles"] = ["a.swift", "b.swift"] }
        let merge = chatPath + "/ship"
        let store = opened([merge + "-preview": initial, merge: ["ok": true, "said": "Shipped."]])
        store.approvalSecuritySettings = .init(requireConfirmation: true)
        await store.openChatShipSheet(threadId: chat)
        AccountEngine.with { $0.replies[merge + "-preview"] = updated }
        let screen = Screen(DirectChatShipSheet(store: store))
        defer { screen.close() }
        try await until("Merge changes") { screen.press("Merge changes") }
        try await until("updated preview") { store.chatShipPreview?.termsDigest == "d2" }
        try await until("review notice") { store.chatShipError != nil }
        #expect(screen.password == nil)
        #expect(sentBy(merge).isEmpty)
        try await until("reviewed changes") { screen.press("Merge changes") }
        try await until("password prompt") { screen.password != nil }
        try await until("password") { screen.type(typed) }
        try await until("shipped") { !store.isChatShipSheetOpen }
        let posts = AccountEngine.with { $0.posts.filter { $0.path == merge } }
        #expect(posts.count == 1 && posts.first?.raw.contains("termsDigest=d2") == true)
    }

    @Test("An unavailable Touch ID prompt falls back to the password confirmation sheet", arguments: ["merge", "banner", "card", "task"])
    func touchIDCancelFallsBackToPassword(place: String) async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let database = folder.appendingPathComponent("orders.db").path
        defer { try? FileManager.default.removeItem(at: folder) }
        let digest = String(repeating: "a", count: 32)
        let setting = #"{"mode":"allowlist","hosts":["api.example.com","cdn.example.com"],"loopback":"any"}"#
        let terms = #"{"id":"r1","repo":"/shop","digest":"\#(digest)","words":["Allow"],"change":{"add":["api.example.com","cdn.example.com"],"remove":["old.example.com"]},"before":\#(setting),"after":\#(setting)}"#
        let page = "<div data-agent-request=\"r1\" data-agent-request-digest=\"\(digest)\" data-agent-request-terms=\"\(terms.replacingOccurrences(of: "\"", with: "&quot;"))\"></div>"
        let settings = "/settings/project", allow = settings + "/network", merge = chatPath + "/ship", setup = "/control/setup-approve"
        AgentRequestStore.appendForTesting(databasePath: database, request: AgentRequest(
            id: "r1", kind: .network, repo: "/shop", projectName: "Shop", requester: "Claude", summary: "s", why: "w",
            params: .init(hosts: ["api.example.com", "cdn.example.com"])))
        let store = opened([settings: ["html": page], allow: ["ok": true, "words": "Saved."], merge + "-preview": preview,
                            merge: ["ok": true, "said": "Shipped."], setup: ["ok": true, "words": "Saved."],
                            "/control/setup-preview": ["html": #"<input name="nonce" value="n"><input name="fingerprint" value="f">"#]], database: database)
        store.approvalSecuritySettings = .init(requireConfirmation: true)
        store.approvalKeychain = .init(available: { true }, contains: { _, _ in true }, save: { _, _, _ in }, remove: { _, _ in })
        store.refreshTouchIDState()
        try #require(store.isTouchIDEnabled)
        let screen: Screen, button: String
        switch place {
        case "card":
            store.refreshAgentRequests(notifyNew: false)
            (screen, button) = (Screen(CardOverlayView(store: store, controller: .shared)), "Allow")
        case "banner":
            store.refreshAgentRequests(notifyNew: false)
            (screen, button) = (Screen(AgentRequestsBannerView(store: store)), "Allow")
        case "task":
            try FileManager.default.createDirectory(at: folder.appendingPathComponent("Shop"), withIntermediateDirectories: true)
            store.projectsRead = ProjectsResponse(canAdd: true, projects: [.init(name: "Shop", path: folder.appendingPathComponent("Shop").path)])
            store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(#"{"rows":[{"id":"tax","title":"Tax","status":"running","project":"Shop"}]}"#.utf8))
            store.selectedTaskId = "tax"
            store.stepCards = try JSONDecoder().decode(StepCardsResponse.self, from: Data(#"{"version":1,"task":{"id":"tax","title":"Tax","state":"running"},"cards":[{"key":"build","label":"Build","state":"now","mark":"dot","sentence":"Building","needsYou":false,"inChain":true,"runs":[7]}]}"#.utf8))
            store.selectedLiveRunId = 7
            store.liveRunRecords = [LiveAgentRecord(k: "text", at: "2026-12-01T10:00:00Z", textLines: ["getaddrinfo ENOTFOUND registry.npmjs.org"])]
            (screen, button) = (Screen(TaskCockpitView(store: store)), "Approve setup")
        default:
            await store.openChatShipSheet(threadId: chat)
            (screen, button) = (Screen(DirectChatShipSheet(store: store)), "Merge changes")
        }
        defer { screen.close() }
        if place == "banner" || place == "card" {
            try await until("hosts and local access before Allow") {
                screen.exposes("api.example.com") && screen.exposes("cdn.example.com") && screen.exposes("old.example.com") && screen.exposes("Local services on this Mac")
            }
        }
        try await until(button) { screen.press(button) }
        try await until("password fallback sheet") { screen.password != nil }
        #expect(screen.password != nil)
    }
}
