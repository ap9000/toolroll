import AppKit
import SwiftUI
import Testing
import struct ToolrollShared.AgentPreset
import struct ToolrollShared.LeadPage
import struct ToolrollShared.ReviewSuggestion
@testable import ToolrollCore
@testable import ToolrollApp

@MainActor
extension AccountSwitchTests {
    private func box(_ view: NSView?) -> NSTextField? {
        if let field = view as? NSTextField, field.isEditable { return field }
        return view?.subviews.lazy.compactMap(box).first
    }

    private func write(_ text: String, on screen: Screen, into words: () -> String) async throws {
        try await until("the box") { box(screen.window.contentView) != nil }
        let field = try #require(box(screen.window.contentView))
        screen.window.makeFirstResponder(field)
        let editor = try #require(field.currentEditor() as? NSTextView)
        editor.insertText(text, replacementRange: editor.selectedRange())
        try await until("the words") { field.stringValue == text && (words() == text || words() == "?") }
    }

    private func enter(on screen: Screen) {
        (box(screen.window.contentView)?.currentEditor() as? NSTextView)?.insertNewline(nil)
    }

    private func pause() async throws { for _ in 0..<40 { try await Task.sleep(for: .milliseconds(5)) } }

    @Test("A standing direction's switches show only where they work, and only a server that keeps writers asks whose one is")
    func directionControls() {
        let store = opened([:])
        let kept = ToolrollClient.StandingDirectionDTO(id: "r1", scope: "global", text: "Keep cents", enabled: true, source: "user", digest: "d", createdAt: "", updatedAt: "")
        let older = ToolrollClient.StandingDirectionDTO(id: "r1", scope: "global", text: "Keep cents", enabled: true, source: "user", createdAt: "", updatedAt: "")
        store.isLocalSession = true
        #expect(store.changesDirectionsHere && store.asksWhoWrote(kept) && !store.asksWhoWrote(older))
        store.isLocalSession = false
        #expect(!store.changesDirectionsHere && !store.asksWhoWrote(kept))
    }

    @Test("A first message that couldn't be sent is there again when its account returns", arguments: ["same", "alice", "sam"], ["busy", "key"])
    func firstMessageReturns(account: String, reply: String) async throws {
        let words = "Round the invoice " + UUID().uuidString, start = "/engine/direct-chats"
        var refused: [String: Any] = ["status": 400, "ok": false, "error": "This project is busy."]
        if reply == "key" { refused["status"] = 409; refused["pastedSecret"] = ["start": 0, "length": 5, "sendAnyway": "s"] }
        let store = opened([start: refused])
        let gear = store.preferredOrchestrationMode
        store.preferredOrchestrationMode = "chat"
        let screen = Screen(WorkHomeView(store: store)), saved = store.draftHistoryKey("home")
        defer { screen.close(); store.preferredOrchestrationMode = gear; UserDefaults.standard.removeObject(forKey: saved) }
        try await write(words, on: screen) { store.workDraftText }
        AccountEngine.with { $0.holds = start }
        enter(on: screen)
        try await until("the request") { sentBy(start) == ["alice"] }
        if account != "same" { connect(store, as: account) }
        AccountEngine.letGo()
        try await pause()
        if account == "sam" {
            #expect(store.workDraftText.isEmpty && store.notice == nil && store.chatThreads.isEmpty)
            connect(store, as: "alice")
            try await pause()
        }
        if reply == "busy" {
            #expect(store.workDraftText == words && (account == "sam" || store.workDraft.problem == "This project is busy."))
        } else {
            #expect(store.workDraftText.isEmpty && UserDefaults.standard.data(forKey: saved) == nil)
            #expect(store.chatReplyDrafts.values.map(\.text) == (account == "sam" ? [] : [words]))
        }
    }

    @Test("A chat goes only to the account its key was pressed in", arguments: ["Home", "New work"], ["alice", "sam"])
    func chatStaysWithThePress(place: String, account: String) async throws {
        let words = "Round the invoice " + UUID().uuidString, start = "/engine/direct-chats"
        let store = opened([start: ["status": 400, "ok": false, "error": "This project is busy."]]), gear = store.preferredOrchestrationMode
        store.preferredOrchestrationMode = "chat"
        let screen = place == "Home" ? Screen(WorkHomeView(store: store)) : Screen(NewWorkCanvasView(store: store)), saved = store.draftHistoryKey("home")
        defer { screen.close(); store.preferredOrchestrationMode = gear; UserDefaults.standard.removeObject(forKey: saved) }
        try await write(words, on: screen) { "?" }
        enter(on: screen)
        connect(store, as: account)
        try await pause()
        #expect(sentBy(start) == (account == "alice" ? ["alice"] : []))
        #expect(account == "alice" || (box(screen.window.contentView)?.stringValue == "" && store.chatThreads.isEmpty && store.notice == nil))
        if account == "sam", place == "Home" {
            connect(store, as: "alice")
            try await pause()
            #expect(store.workDraftText == words)
        }
    }

    @Test("Typed words go only to the account they were sent from",
          arguments: ["canvas", "Lead", "note", "batch", "send back", "answer", "comment", "direction", "task", "fork", "fork with password"], ["alice", "sam"])
    func wordsStayWithThePress(kind: String, account: String) async throws {
        let done: [String: Any] = ["ok": true, "outcome": "done", "words": "Saved.", "said": "Saved."]
        var replies = Dictionary(uniqueKeysWithValues: ["/chat", "/t/tax/steer", "/r/7/comment", "/d/3/answer", "/engine/directions", "/tasks/add"].map { ($0, done) })
        replies["/t/tax/diff"] = ["version": 1, "task": "tax", "run": 7, "files": [String]()]
        let requiresPassword = kind == "fork with password"
        if requiresPassword {
            replies["/settings/models/check"] = done
            replies["/engine/models"] = ["version": 1, "canChange": true, "digest": "d", "roles": [[String: Any]](),
                                         "presets": [["agent": "claude", "name": "Claude", "words": "All", "fields": ["build": "claude|opus"]]]]
            replies["/settings/models/agent"] = ["status": 403, "error": "Enter your password."]
        }
        let store = opened(replies)
        func show() throws {
            store.leadChat = LeadChatResponse(leadName: "Lead", canSend: true)
            store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(#"{"rows":[{"id":"tax","title":"Tax","status":"needs","project":"Shop"}]}"#.utf8))
            store.selectedTaskId = "tax"
            let steps: [String: Any] = [
                "version": 1, "task": ["id": "tax", "title": "Tax", "state": "running", "root": "tax"], "cards": [],
                "question": ["id": 3, "text": "Round?", "recap": "", "options": []], "review": ["run": 7, "receipt": "r", "source": "build", "accept": ["blockers": [String]()]],
            ]
            store.stepCards = try JSONDecoder().decode(StepCardsResponse.self, from: JSONSerialization.data(withJSONObject: steps))
        }
        try show()
        let scope = "task:tax:7"
        if kind == "batch" {
            await store.selectDiffRun(7)
            #expect(store.diffReviewKey == scope)
            store.chats.queueTaskComment(InlineDiffComment(path: "a.swift", line: 1, text: typed), for: scope)
        }
        if requiresPassword {
            await store.refreshModelCatalog()
            let preset = try #require(store.modelsRead.presets.first)
            let sender = store.sender
            if account != "alice" { connect(store, as: account) }
            let problem = await store.forkSelectedTask(title: "Fork", twist: typed, planFirst: true, preset: preset, from: sender)
            #expect(problem != nil)
            #expect(sentBy("/settings/models/agent") == (account == "alice" ? ["alice"] : []))
            #expect((store.modelPasswordPrompt != nil) == (account == "alice"))
            #expect(sentBy("/tasks/add").isEmpty)
            return
        }
        let sender = store.sender
        let sending = Task {
            switch kind {
            case "canvas": _ = await store.askLeadAboutCanvas(typed, from: sender)
            case "Lead": await store.sendLeadMessage(typed, from: sender)
            case "note": await store.steerTask(taskId: "tax", note: typed, from: sender)
            case "batch": await store.sendQueuedTaskReviewBatch(from: sender, scope: scope)
            case "send back": await store.sendBackSelectedResult(note: typed, from: sender)
            case "answer": await store.answerQuestion(questionId: 3, optionId: "yes", note: typed, from: sender)
            case "comment": await store.addInlineDiffComment(path: "a.swift", line: 1, text: typed, from: sender)
            case "direction": _ = await store.addStandingDirection(scope: "global", text: typed, from: sender)
            case "task": await store.createTask(title: typed, project: nil, body: "", planFirst: true, from: sender)
            default: await store.forkSelectedTask(title: "Fork", twist: typed, planFirst: true, preset: nil, from: sender)
            }
        }
        connect(store, as: account)
        try show()
        await sending.value
        #expect(AccountEngine.with { $0.posts.filter { $0.raw.contains(typed) }.map(\.account) } == (account == "alice" ? ["alice"] : []))
        if kind == "batch", account == "alice" {
            #expect(sentBy("/r/7/comment") == ["alice"] && sentBy("/t/tax/steer").isEmpty)
            #expect(store.chats.pendingTaskComments(for: scope).isEmpty && store.pendingSendBackPrefill == "")
        }
        #expect(account == "alice" || (store.notice == nil && store.busyLabel == nil && store.chats.inlineDiffComments.isEmpty && store.standingDirections.isEmpty))
    }

    @Test("Command-V takes a picture on every keyboard layout", arguments: ["v", "\u{43C}"])
    func pictureFromClipboard(printed: String) throws {
        let board = NSPasteboard.withUniqueName(), keys = ComposerPasteMonitorBox()
        defer { board.releaseGlobally() }
        board.setData(NSImage(size: NSSize(width: 4, height: 4), flipped: false) { NSColor.red.setFill(); $0.fill(); return true }.tiffRepresentation, forType: .tiff)
        var pasted = 0
        (keys.isActive, keys.onAttachments) = (true, { pasted += $0.count })
        let press = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0, windowNumber: 0, context: nil,
                                                  characters: "v", charactersIgnoringModifiers: printed, isARepeat: false, keyCode: 9))
        #expect(keys.takes(press, from: board) && pasted == 1)
    }

    @Test("A button pressed in one account does nothing in another", arguments: ["alice", "sam"])
    func pressesStay(account: String) async throws {
        let steps: [String: Any] = [
            "version": 1, "task": ["id": "tax", "title": "Tax", "state": "queued", "root": "tax"], "cards": [], "scopeDigest": "d",
            "plan": ["source": "scope"], "retry": ["run": 7, "digest": "d"],
        ]
        let flow = #"{"flow":{"id":7,"name":"Ship","project":"Shop","href":"/flows/7"},"cards":[{"id":3,"title":"Copy","stage":"write","state":"waiting","canDecide":true}]}"#
        let view = try JSONDecoder().decode(FlowDecisionView.self, from: Data(flow.utf8)), decision = FlowDecisionSession(flow: view.flow, card: view.cards[0])
        let trigger: [String: Any] = ["id": 1, "kind": "schedule", "words": "Daily", "state": "on", "failures": 0, "canPress": false, "canCheck": true]
        let daily = try JSONDecoder().decode(Automation.self, from: JSONSerialization.data(withJSONObject: ["id": 7, "name": "Daily", "group": "on", "starts": "Daily", "waiting": 0, "inProgress": 0, "triggers": [trigger]] as [String: Any]))
        let row = WorkRow(id: "tax", title: "Tax", status: .finished, word: "Done"), card = LeadChatCard(id: 4, kind: "task", label: "Add task")
        let rule = ToolrollClient.StandingDirectionDTO(id: "r1", scope: "global", text: "Keep cents", enabled: true, source: "user", createdAt: "", updatedAt: "")
        let offer = ReviewSuggestion(provider: "claude", model: "opus", words: "Review", action: "Use"), preset = AgentPreset(agent: "claude", name: "Claude", words: "All", fields: ["build": "claude|opus"])
        let session = LocalCliThread(provider: .claude, sessionId: "s1", title: "Tax", projectPath: nil, projectName: "Shop", branch: nil, filePath: "", updatedAt: .now)
        let models: [String: Any] = ["version": 1, "canChange": true, "digest": "d", "roles": [[String: Any]](), "presets": [[String: Any]](), "reviewSuggestion": ["provider": "claude", "model": "opus", "words": "Review", "action": "Use"]]
        var page = try #require(LeadPage.examples.first)
        page.undo = UUID().uuidString
        let undoable = page
        let browsing = try JSONDecoder().decode(ToolrollClient.SharedBrowserStateDTO.self, from: Data(#"{"profiles":[],"onePasswordAvailable":false,"activeSession":{"id":"b1","profile":"default","url":"http://a","origin":"http://a","title":"A","width":1,"height":1,"takeover":true,"updatedAt":"now"}}"#.utf8))
        let presses: [(String, @MainActor (WorkbenchStore, Sender) async -> Void)] = [
            ("new lead", { _ = await $0.createTeamLead(name: "Shop", projects: ["shop"], from: $1) }),
            ("workflow decision", { _ = await $0.decideFlow(decision, decision: .approve, note: "Fine", draft: nil, from: $1) }),
            ("workflow answer", { _ = await $0.chooseFlow(decision, entry: 1, option: nil, reply: "Fine", from: $1) }),
            ("bring in edits", { await $0.applyMainEditsToChat(threadId: "c", from: $1) }),
            ("repair", { await $0.repairChatGitBinding(threadId: "c", from: $1) }),
            ("cancel merge", { await $0.cancelChatShip(threadId: "c", shipId: "s", from: $1) }),
            ("continue a session", { await $0.continueCliThreadAsTask(session, from: $1) }),
            ("use a reviewer", { await $0.respondToReviewSuggestion(offer, digest: "d", dismiss: false, from: $1) }),
            ("dismiss a reviewer", { await $0.respondToReviewSuggestion(offer, digest: "d", dismiss: true, from: $1) }),
            ("model", { await $0.selectModel(value: "claude|opus", label: "Opus", forRoleKey: "build", from: $1) }),
            ("preset", { await $0.applyModelPreset(preset, from: $1) }),
            ("task model", { await $0.setTaskModel(taskId: "tax", roleKey: "build", value: "claude|opus", label: "Opus", from: $1) }),
            ("task model later", { await $0.applyModelPick(ModelPick(taskId: "tax", phase: "build", value: "claude|opus", label: "Opus", sawDigest: "d"), when: "next-run", from: $1) }),
            ("plan again", { await $0.planAgainSelectedTask(from: $1) }),
            ("retry", { await $0.retrySelectedTask(from: $1) }),
            ("next step", { await $0.handleOverviewNextStep(OverviewNextStep(id: "r", label: "Retry", description: "", kind: "retry"), taskId: "tax", from: $1) }),
            ("hold", { await $0.holdOrResumeSelectedTask(from: $1) }),
            ("pause", { await $0.pauseRun(taskId: "tax", runId: 7, from: $1) }),
            ("resume", { await $0.resumeRun(taskId: "tax", runId: 7, from: $1) }),
            ("pause this", { await $0.pauseOrResumeSelectedRun(from: $1) }),
            ("stop", { await $0.stopSelectedTask(from: $1) }),
            ("cancel", { await $0.cancelSelectedTask(from: $1) }),
            ("cancel now", { await $0.confirmCancel(PendingCancel(taskId: "tax", title: "Tax", state: "queued", shownRun: nil, alsoArchive: false), from: $1) }),
            ("archive", { await $0.archiveTask(row, from: $1) }),
            ("archive some", { await $0.archiveTasks([row], from: $1) }),
            ("restore", { await $0.performNoticeAction(.restore(taskId: "tax"), from: $1) }),
            ("hand off", { await $0.executePaletteAction(.handOff(taskId: "tax", person: "kim"), from: $1) }),
            ("apply result", { await $0.executePaletteAction(.promoteCandidate(taskId: "tax", candidateId: "c1"), from: $1) }),
            ("pull request", { await $0.executePaletteAction(.openCandidatePr(taskId: "tax", candidateId: "c1"), from: $1) }),
            ("ping", { await $0.executePaletteAction(.pingApproval(taskId: "tax"), from: $1) }),
            ("new conversation", { await $0.newLeadConversation(from: $1) }),
            ("confirm a card", { await $0.confirmLeadProposal(card, from: $1) }),
            ("dismiss a card", { await $0.dismissLeadProposal(card, from: $1) }),
            ("dismiss a problem", { await $0.dismissHarnessProblem(needId: "harness-problem:4", from: $1) }),
            ("stop the Lead", { await $0.stopLeadTurn(from: $1) }),
            ("reorder", { await $0.moveLeadMessage(1, to: 1, expected: [1, 2], from: $1) }),
            ("remove", { await $0.removeQueuedLeadMessage(1, from: $1) }),
            ("take back", { _ = await $0.takeBackLeadMessage(messageId: 1, from: $1) }),
            ("switch a rule", { _ = await $0.toggleStandingDirection(rule, from: $1) }),
            ("remove a rule", { _ = await $0.removeStandingDirection(rule, from: $1) }),
            ("live commands", { _ = await $0.updateProjectLiveCommands(repoPath: "/tmp/shop", show: true, inherit: false, nonce: nil, password: "", from: $1) }),
            ("network", { _ = await $0.updateProjectNetwork(repoPath: "/tmp/shop", open: true, localAny: false, hosts: "", password: "", from: $1) }),
            ("at once", { _ = await $0.updateProjectConcurrency(repoPath: "/tmp/shop", concurrency: 2, from: $1) }),
            ("pause a workflow", { await $0.toggleAutomation(daily, from: $1) }),
            ("run a workflow", { await $0.runAutomationNow(daily, from: $1) }),
            ("add a project", { await $0.addLocalProject(path: "/tmp/shop", from: $1) }),
            ("drop a project", { await $0.confirmDroppedProjectFolder(URL(fileURLWithPath: "/tmp/shop"), from: $1) }),
            ("undo a page", { try? await $0.undoReplyPage(undoable, from: $1) }),
            ("open a chat's terminal", { [chat] in await $0.openDirectChatTerminal(threadId: chat, from: $1) }),
            ("browser open", { await $0.openSharedBrowser(profile: "default", url: "http://a", from: $1) }),
            ("browser take over", { await $0.toggleSharedBrowserTakeover(from: $1) }),
            ("browser click", { await $0.sendSharedBrowserInput(kind: "click", x: 0, y: 0, from: $1) }),
            ("browser fill", { await $0.fillSharedBrowserCredential(itemId: "i", itemTitle: "Shop", field: "password", from: $1) }),
            ("browser end", { await $0.closeSharedBrowserSession(from: $1) }),
        ]
        for (name, press) in presses {
            let store = opened(["/t/tax/steps": steps, "/projects/open": ["ok": true, "words": "Added."], "/engine/projects": ["projects": []], "/engine/models": models, "/settings/models/check": ["ok": true]])
            if name.hasSuffix("reviewer") { await store.refreshModelCatalog(); AccountEngine.with { $0.posts = [] } }
            func show() throws {
                store.leadChat = LeadChatResponse(leadName: "Lead", canSend: true, busy: true)
                store.selectedTaskId = "tax"
                (store.isSetupOpen, store.isSharedBrowserSheetOpen, store.sharedBrowserState) = (false, true, browsing)
                store.terminalStore.bindClient(store.client)
                let running = ["pause this", "stop"].contains(name) ? steps.merging(["live_run": 7]) { $1 } : steps
                store.stepCards = try JSONDecoder().decode(StepCardsResponse.self, from: JSONSerialization.data(withJSONObject: running))
            }
            try show()
            let sender = store.sender, pressed = Task { await press(store, sender) }
            connect(store, as: account)
            try show()
            await pressed.value
            let sent = AccountEngine.with { $0.posts.map(\.account) }, opened = store.pendingCancel != nil || store.pendingComposerDraft != nil || store.pendingTerminalStart != nil
            #expect(account == "alice" ? Set(sent) == ["alice"] || opened : sent.isEmpty && !opened, "\(name)")
            #expect(account == "alice" || (store.notice == nil && store.busyLabel == nil && store.modelChangeError == nil), "\(name)")
        }
    }

    @Test("A picture dropped on a box stays with that account", arguments: ["Home", "New work", "Lead tab"], ["alice", "sam"])
    func pictureStays(screen name: String, account: String) async throws {
        let store = opened(), chats = store.chats
        store.leadChat = LeadChatResponse(leadName: "Lead", canSend: true)
        store.inspectorTab = .lead
        let screen = name == "Home" ? Screen(WorkHomeView(store: store)) : name == "New work" ? Screen(NewWorkCanvasView(store: store)) : Screen(InspectorView(store: store))
        defer { screen.close() }
        try await until("the box") { box(screen.window.contentView) != nil }
        let target = try #require(screen.window.contentView), field = try #require(box(target))
        let drop = Dropped(at: field.convert(NSPoint(x: field.bounds.midX, y: field.bounds.midY), to: nil), on: screen.window)
        defer { drop.board.releaseGlobally() }
        func places(_ view: NSView) -> [NSView] { (view.registeredDraggedTypes.isEmpty ? [] : [view]) + view.subviews.flatMap(places) }
        let place = try #require(places(target).last { $0.draggingEntered(drop) != [] })
        #expect(place.performDragOperation(drop))
        connect(store, as: account)
        let there = { chats.home.attachments.count + chats.newWork.attachments.count + chats.leadTab.attachments.count }
        try await until("the picture") { there() == 1 }
        #expect(account == "alice" || (store.workDraft.attachments + store.chats.newWork.attachments + store.chats.leadTab.attachments).isEmpty)
    }

    @Test("A new chat that couldn't start keeps its words and says why")
    func newWorkKeepsItsWords() async throws {
        let store = opened()
        store.client = nil
        store.isLocalSession = false
        let screen = Screen(NewWorkCanvasView(store: store))
        defer { screen.close() }
        try await write("Round the invoice", on: screen) { "?" }
        enter(on: screen)
        try await pause()
        #expect(box(screen.window.contentView)?.stringValue == "Round the invoice")
    }

    @Test("Words typed in one account are never in another account's box", arguments: ["Lead tab", "New work"], ["alice", "sam"])
    func boxStays(place: String, account: String) async throws {
        let store = opened(["/chat": ["ok": true, "words": "Sent."]])
        store.leadChat = LeadChatResponse(leadName: "Lead", canSend: true)
        store.inspectorTab = .lead
        let screen = place == "Lead tab" ? Screen(InspectorView(store: store)) : Screen(NewWorkCanvasView(store: store))
        defer { screen.close() }
        try await write("Alice's words", on: screen) { "?" }
        connect(store, as: account)
        store.leadChat = LeadChatResponse(leadName: "Lead", canSend: true)
        try await pause()
        #expect(box(screen.window.contentView)?.stringValue == (account == "alice" ? "Alice's words" : ""))
        enter(on: screen)
        try await pause()
        #expect(account == "alice" || AccountEngine.with { $0.posts.isEmpty })
    }

    @Test("Windows with typed words close when their account leaves, and stay when Toolroll first connects")
    func typedWindowsClose() {
        let store = opened()
        (store.isNewTaskSheetOpen, store.isAddProjectSheetOpen) = (true, true)
        connect(store, as: "alice")
        #expect(store.isNewTaskSheetOpen && store.isAddProjectSheetOpen)
        connect(store, as: "sam")
        #expect(!store.isNewTaskSheetOpen && !store.isAddProjectSheetOpen)
        let new = WorkbenchStore(profileStore: ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)), demoMode: false)
        (new.isNewTaskSheetOpen, new.isAddProjectSheetOpen) = (true, true)
        connect(new, as: "alice")
        #expect(new.isNewTaskSheetOpen && new.isAddProjectSheetOpen)
    }

    @Test("Windows with typed words close on leaving a computer that doesn't say which install it is")
    func typedWindowsCloseWithoutAnInstall() {
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)), demoMode: false)
        store.activeProfile = ConnectionProfile(name: "far", origin: "http://127.0.0.1:9", account: "alice", token: "t", label: "", isDemo: false)
        store.client = ToolrollClient(profile: store.activeProfile)
        #expect(store.chats.owner == nil)
        (store.isNewTaskSheetOpen, store.isAddProjectSheetOpen, store.pendingComposerDraft) = (true, true, "Alice's words")
        store.isLocalSession = true
        connect(store, as: "sam")
        #expect(!store.isNewTaskSheetOpen && !store.isAddProjectSheetOpen && store.pendingComposerDraft == nil)
    }

    @Test("What was typed on Home after leaving the demo is there once Toolroll connects")
    func typedAfterDemo() {
        let store = WorkbenchStore(profileStore: ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)), demoMode: true)
        store.workDraftText = "Demo words"
        store.leavePreviewForLocalWorkspace()
        #expect(store.workDraftText.isEmpty)
        store.workDraftText = "Round the invoice"
        connect(store, as: "alice")
        #expect(store.workDraftText == "Round the invoice")
        connect(store, as: "sam")
        #expect(store.workDraftText.isEmpty)
    }

    @Test("Dictation stays with the box it began in", arguments: ["alice", "sam"])
    func dictation(account: String) {
        let store = opened(), voice = VoiceDictationController.shared
        voice.teardown()
        voice.bind(store: store)
        defer { voice.teardown() }
        store.workDraftText = "Alice's words"
        voice.beginDraft()
        voice.applyTranscriptToDraft("round")
        #expect(store.workDraftText == "Alice's words round")
        connect(store, as: account)
        voice.applyTranscriptToDraft("round the invoice")
        #expect(store.workDraftText == (account == "alice" ? "Alice's words round the invoice" : ""))
    }

    @Test("The shared browser takes an address or typed words only from the account it was opened in", arguments: ["alice", "sam"], ["press", "late page"])
    func sharedBrowser(account: String, moment: String) async throws {
        let page: [String: Any] = ["id": "b1", "profile": "default", "url": "http://a", "origin": "http://a", "title": "A", "width": 1, "height": 1, "takeover": true, "updatedAt": "now"]
        let store = opened(["/engine/browser/state": ["profiles": [], "activeSession": page, "onePasswordAvailable": false],
                            "/engine/browser/frame": ["data": Data([1, 2])],
                            "/engine/browser/credentials": ["sessionId": "b1", "origin": "http://a", "available": true, "items": []],
                            "/engine/browser/open": ["session": page], "/engine/browser/input": ["session": page]])
        store.isSharedBrowserSheetOpen = true
        if moment == "press" {
            await store.refreshSharedBrowser()
            #expect(store.sharedBrowserState?.activeSession?.id == "b1")
            await store.loadSharedBrowserCredentials()
            try #require(store.sharedBrowserFrameData == Data([1, 2]) && store.sharedBrowserCredentials?.sessionId == "b1")
            let sender = store.sender
            let open = Task { await store.openSharedBrowser(profile: "default", url: "http://a", from: sender) }
            let type = Task { await store.sendSharedBrowserInput(kind: "type", text: typed, from: sender) }
            connect(store, as: account)
            #expect(store.isSharedBrowserSheetOpen == (account == "alice"))
            #expect(store.browser.sharedBrowserFrameData == (account == "alice" ? Data([1, 2]) : nil))
            #expect(store.browser.sharedBrowserCredentials?.sessionId == (account == "alice" ? "b1" : nil))
            await open.value
            await type.value
            #expect(sentBy("/engine/browser/open") == (account == "alice" ? ["alice"] : []) && passwordSent == (account == "alice"))
        } else {
            AccountEngine.with { $0.holds = "/engine/browser/state" }
            let read = Task { await store.refreshSharedBrowser() }
            try await until("the page") { AccountEngine.with { !$0.waiting.isEmpty } }
            connect(store, as: account)
            AccountEngine.letGo()
            await read.value
            #expect((store.sharedBrowserState == nil) == (account == "sam"))
        }
        #expect(account == "alice" || (store.sharedBrowserError == nil && store.sharedBrowserStatus == nil && !store.sharedBrowserBusy))
    }
}

private final class Dropped: NSObject, NSDraggingInfo {
    let board = NSPasteboard.withUniqueName(), point: NSPoint
    weak var window: NSWindow?

    init(at point: NSPoint, on window: NSWindow) {
        (self.point, self.window) = (point, window)
        super.init()
        let picture = NSImage(size: NSSize(width: 4, height: 4), flipped: false) { NSColor.red.setFill(); $0.fill(); return true }
        board.setData(picture.tiffRepresentation, forType: .tiff)
    }

    var draggingDestinationWindow: NSWindow? { window }
    var draggingSourceOperationMask: NSDragOperation { .copy }
    var draggingLocation: NSPoint { point }
    var draggedImageLocation: NSPoint { point }
    var draggedImage: NSImage? { nil }
    var draggingPasteboard: NSPasteboard { board }
    var draggingSource: Any? { nil }
    var draggingSequenceNumber: Int { 1 }
    var draggingFormation: NSDraggingFormation = .default
    var animatesToDestination = false
    var numberOfValidItemsForDrop = 1
    var springLoadingHighlight: NSSpringLoadingHighlight { .none }
    func slideDraggedImage(to screenPoint: NSPoint) {}
    func resetSpringLoading() {}
    func enumerateDraggingItems(options: NSDraggingItemEnumerationOptions, for view: NSView?, classes: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any], using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {}
}
