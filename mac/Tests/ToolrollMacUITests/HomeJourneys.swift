import AppKit
import SwiftUI
import Testing
import enum ToolrollShared.HomeSample
import enum ToolrollShared.SharedDemoFixtures
@testable import ToolrollApp
@testable import ToolrollCore

@MainActor
extension AccountSwitchTests {
    private func confirmMerge(_ screen: Screen) async throws {
        func password(_ node: NSView?) -> NSSecureTextField? {
            (node as? NSSecureTextField) ?? node?.subviews.lazy.compactMap(password).first
        }
        try await until("merge terms") { screen.exposes("PR #42") && password(screen.window.contentView)?.currentEditor() != nil }
        let editor = try #require(password(screen.window.contentView)?.currentEditor() as? NSTextView)
        editor.insertText(typed, replacementRange: editor.selectedRange())
        try await until("Merge") { screen.press("Merge") }
    }

    @Test("For you changes the effort for the selected Lead model")
    func homeJourneyModel() async throws {
        let store = WorkbenchStore(demoMode: true)
        store.preferredOrchestrationMode = "lead"
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        let clicks = CountedClicks()
        try await until("Lead model") { screen.containsIdentifier("lead.model") }
        try clicks.press(screen, "Lead model")
        try await until("Effort") { clicks.pressPopover(screen, "lead.effort") }
        try await until("High") { clicks.pressPopover(screen, "lead.effort.high") }
        try await until("Saved effort") { screen.exposes("GPT-6.3 Astra, High") && store.sampleLeadEffort == "high" }
        #expect(store.sampleLeadEffort == "high")
        #expect(clicks.count == 3)
    }

    @Test("For you acts on the displayed item and stays on the front screen", arguments: ["answer", "approve", "terms", "edit", "merge", "stop", "steer", "task"])
    func homeJourney(action: String) async throws {
        let sample: HomeSample = switch action {
        case "answer": .decision
        case "approve", "terms", "edit": .plan
        case "merge": .merge
        case "task": .quiet
        default: .running
        }
        let task = sample == .plan ? SharedDemoFixtures.decideTask : action == "merge" ? SharedDemoFixtures.reviewTask : SharedDemoFixtures.runningTask
        let path = action == "task" ? "/tasks/add" : action == "answer" ? "/d/77/answer" : "/t/\(task)/\(action == "edit" ? "plan" : action)"
        let result = try sample.data("steps-t-frame-limits", from: SharedDemoFixtures.loadData(named: "steps-t-frame-limits"))
        let store = opened([
            "/t/t-auth-refresh/approval": ["data": try JSONEncoder().encode(SharedDemoFixtures.approvalCard(task: SharedDemoFixtures.decideTask))],
            "/t/t-refund-rounding/steps": ["data": try JSONEncoder().encode(DemoFixtures.steps(for: SharedDemoFixtures.questionTask))],
            "/t/t-frame-limits/steps": ["data": result],
            path: ["ok": true, "outcome": "done", "words": "Saved."]
        ])
        store.approvalSecuritySettings = .default
        store.workRowsResponse = try JSONDecoder().decode(WorkRowsResponse.self, from: sample.data("work-rows", from: SharedDemoFixtures.loadData(named: "work-rows")))
        _ = store.shelfFeed.model { sample.shelf }
        if action == "task" {
            store.preferredOrchestrationMode = "lead"
            store.workDraftText = "Check the reconnect case"
        }
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        var taps = 0
        func press(_ id: String) async throws {
            try await until(id) { screen.containsIdentifier(id) && screen.control(id)?.accessibilityPerformPress?() == true }
            taps += 1
        }
        if sample == .plan {
            try await until("Plan terms") { screen.containsIdentifier("home.edit") && screen.exposes("Approve and build") }
            #expect(screen.exposes("Claude Opus 5.5 builds · Up to $2.00"))
            #expect(screen.exposes("People who return after a day may need to sign in again."))
            #expect(screen.containsIdentifier("plan.Full plan"))
        }
        switch action {
        case "terms":
            try await press("plan.Full plan")
            try await until("Signed terms") {
                screen.exposes("Claude Sonnet 5.5 plans; Claude Opus 5.5 builds") &&
                    screen.exposes("stops after 20 min without progress") &&
                    screen.exposes("Limit cookie renewal to this site.") && screen.exposes("sha256:9f82a10c4e2b")
            }
            #expect(taps == 1)
            #expect(sentBy("/t/\(task)/approve").isEmpty)
            return
        case "edit":
            try await press("home.edit")
            try await until("Change request") {
                screen.containsIdentifier("home.plan.note") && (screen.window.firstResponder as? NSTextView)?.isFieldEditor == true
            }
            let editor = try #require(screen.window.firstResponder as? NSTextView)
            editor.insertText("Allow two days", replacementRange: editor.selectedRange())
            try await press("home.plan.request")
        case "approve":
            try await until("approval") { screen.press("Approve and build") }
            taps += 1
        case "answer":
            try await press("question.submit")
        case "task":
            try await press("home.task")
            try await press("home.send")
        case "merge":
            try await press("home.merge")
            try await confirmMerge(screen)
            taps += 1
        default:
            if action == "steer" {
                try await press("home.agents.toggle")
                try await until("Open the task controls") { screen.press("Steer or stop Show live output") }
                taps += 1
                try await until("steering field") {
                    screen.containsIdentifier("agent.note") && (screen.window.firstResponder as? NSTextView)?.isFieldEditor == true
                }
                let editor = try #require(screen.window.firstResponder as? NSTextView)
                editor.insertText("Check reconnects", replacementRange: editor.selectedRange())
            }
            try await press(action == "stop" ? "agent.stop" : "agent.send")
        }
        try await until(path) { !sentBy(path).isEmpty }
        #expect(sentBy(path) == ["alice"])
        if action == "edit" {
            let post = try #require(AccountEngine.with { $0.posts.first { $0.path == path } })
            let fields = URLComponents(string: "?" + post.raw)?.queryItems ?? []
            #expect(fields.contains { $0.name == "digest" && $0.value == "sha256:9f82a10c4e2b" })
            #expect(fields.contains { $0.name == "note" && $0.value?.replacingOccurrences(of: "+", with: " ") == "Allow two days" })
        }
        let expectedTaps = switch action {
        case "approve", "answer", "stop": 1
        case "steer": 3
        default: 2
        }
        #expect(taps == expectedTaps)
        #expect(store.selectedTaskId == nil)
    }

    @Test("Work that goes to the Lead is sent once, clears its draft and opens its own project's Lead chat", arguments: ["home", "sheet", "stranger"])
    func sentToTheLead(from place: String) async throws {
        let landed = place == "stranger" ? "/chat?project=%2Felsewhere" : "/chat?project=%2Fshop"
        let store = opened(["/tasks/add": ["html": "<html></html>", "landed": landed]])
        store.projectsRead = .init(canAdd: false, projects: [.init(name: "Api", path: "/api"), .init(name: "Shop", path: "/shop")])
        let screen = Screen(WorkHomeView(store: store))
        defer { screen.close() }
        store.preferredOrchestrationMode = "task"
        store.workDraftText = "Split the export"
        if place == "home" {
            try await until("Send") { screen.containsIdentifier("home.send") && screen.control("home.send")?.accessibilityPerformPress?() == true }
            try await until("Receipt") { screen.exposes("Sent · Open Lead") }
            #expect(!store.showLeadConversation && store.selectedProject == nil)
            try await until("Open Lead") { screen.control("home.receipt")?.accessibilityPerformPress?() == true }
            try await until("Lead chat") { store.showLeadConversation }
        } else {
            let sent = store.submitTaskDraft(store.homeDraft, project: "/shop", planFirst: false,
                                             setup: .both)
            await sent?.value
            #expect(store.showLeadConversation)
        }
        #expect(store.selectedProject == (place == "stranger" ? nil : "Shop"))
        if place != "stranger" { try await until("The project's Lead chat") { AccountEngine.with { $0.reads.contains("/engine/chat?project=/shop") } } }
        #expect(store.workDraftText.isEmpty && store.homeDraft.wrappedValue.problem == nil)
        #expect(sentBy("/tasks/add") == ["alice"])
        #expect(store.submitTaskDraft(store.homeDraft, project: "/shop", planFirst: false) == nil, "The sent words can be sent again")
    }

    @Test("For you has one background, behind the message box too", arguments: [NSAppearance.Name.aqua, .darkAqua])
    func oneBackground(look: NSAppearance.Name) async throws {
        let screen = Screen(WorkHomeView(store: opened()).frame(width: 900, height: 900))
        defer { screen.close() }
        screen.window.appearance = NSAppearance(named: look)
        try await until("Message box") { screen.containsIdentifier("work.prompt") }
        let view = try #require(screen.window.contentView)
        view.layoutSubtreeIfNeeded()
        let picture = try windowBitmap(view, sessions: []), side = picture.pixelsWide / 90
        let page = try #require(picture.colorAt(x: side, y: picture.pixelsHigh / 2)), box = try #require(picture.colorAt(x: side, y: picture.pixelsHigh - side))
        #expect(page == box)
    }

    @Test("Merging one of a workflow's results reads its step again, so its Merge goes")
    func mergeOneOfTwo() async throws {
        let first = "t-frame-limits", second = "t-restore-wipe", step = "steps-" + first
        let ready = try HomeSample.workflow.data(step, from: SharedDemoFixtures.loadData(named: step))
        var other = try #require(JSONSerialization.jsonObject(with: ready) as? [String: Any])
        var task = try #require(other["task"] as? [String: Any])
        task["id"] = second
        task["title"] = "Restore the backup"
        other["task"] = task
        var done = try #require(JSONSerialization.jsonObject(with: ready) as? [String: Any])
        done["finish"] = nil
        let store = opened(["/t/\(first)/steps": ["data": ready], "/t/\(second)/steps": other, "/t/\(first)/merge": ["ok": true, "outcome": "done", "words": "Merged."]])
        let view = try JSONDecoder().decode(FlowDecisionView.self, from: Data("""
        {"flow":{"id":3,"name":"Build","project":"Shop","href":"/flows/3"},"cards":[{"id":6,"entry":1,"title":"Checkout",
        "stage":"build","state":"open","canDecide":false,"progress":{"steps":[{"id":1,"title":"Build","stage":"build","tasks":["\(first)","\(second)"]}],
        "spent":150000,"cap":500000,"paused":false,"partial":false,"branches":[]}}]}
        """.utf8))
        let session = FlowDecisionSession(flow: view.flow, card: try #require(view.cards.first))
        store.flowDecision = session
        let screen = Screen(FlowDecisionSheet(store: store, session: session))
        defer { screen.close() }
        AccountEngine.with { $0.afterPost["/t/\(first)/merge"] = ["/t/\(first)/steps": done] }
        try await until("First merge") { screen.exposes("Restore the backup") && screen.control("home.merge")?.accessibilityPerformPress?() == true }
        try await confirmMerge(screen)
        try await until("The merge") { sentBy("/t/\(first)/merge") == ["alice"] }
        try await until("Only the second result left") { !screen.containsIdentifier("home.merge") && screen.exposes("Restore the backup") }
        #expect(store.flowDecision == session)
    }

    @Test("The inspector exposes output, stop, retry, approval and merge", arguments: ["output", "stop", "requeue", "approve", "merge"])
    func workflowJourney(action: String) async throws {
        let merge = action == "merge"
        let task = merge ? "t-frame-limits" : action == "requeue" ? "t-restore-wipe" : "t-live-watch"
        let path = action == "approve" ? "/flows/3/cards/6/decide" : "/t/\(task)/\(action)"
        let step = "steps-" + task
        let store = opened(["/t/\(task)/steps": ["data": try HomeSample.workflow.data(step, from: SharedDemoFixtures.loadData(named: step))],
                            path: ["ok": true, "outcome": "done", "words": "Saved."]])
        let view = try JSONDecoder().decode(FlowDecisionView.self, from: Data("""
        {"flow":{"id":3,"name":"Build","project":"Shop","href":"/flows/3"},"cards":[{"id":6,"entry":1,"title":"Checkout",
        "stage":"build","state":"open","canDecide":\(!merge),"progress":{"steps":[{"id":1,"title":"Build","stage":"build","tasks":["\(task)"]}],
        "spent":150000,"cap":500000,"paused":false,"partial":false,"branches":[]}}]}
        """.utf8))
        let session = FlowDecisionSession(flow: view.flow, card: try #require(view.cards.first))
        store.flowDecision = session
        let screen = Screen(FlowDecisionSheet(store: store, session: session))
        defer { screen.close() }
        var taps = 0
        func press(_ id: String) async throws {
            try await until(id) { screen.containsIdentifier(id) && screen.control(id)?.accessibilityPerformPress?() == true }
            taps += 1
        }
        switch action {
        case "approve": try await press("flow.approve")
        case "requeue": try await press("step.retry." + task)
        case "merge":
            try await confirmMerge(screen)
            taps += 1
        default:
            try await press("step.output." + task)
            try await until("output") { screen.exposes("Plan written") }
            if action == "stop" { try await press("step.stop." + task) }
        }
        if action != "output" { try await until(path) { sentBy(path) == ["alice"] } }
        #expect(taps == (action == "stop" ? 2 : 1))
    }
}
