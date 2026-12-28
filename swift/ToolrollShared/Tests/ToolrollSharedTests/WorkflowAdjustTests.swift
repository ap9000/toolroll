#if os(macOS)
import AppKit
#endif
import Foundation
import Observation
import SwiftUI
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

private func reply(_ name: String) throws -> WorkflowAdjusted {
    try #require(JSONDecoder().decode([String: WorkflowAdjusted].self, from: engineFixture("../workflow-adjust"))[name])
}
private func proposed(_ name: String) throws -> WorkflowAdjusted.Proposal {
    guard case .proposal(let proposal) = try reply(name).answer else { throw WorkflowProblem.unavailable }
    return proposal
}

/// Toolroll's side, played by the test.
@MainActor private final class Asked {
    let edit: WorkflowEdit
    var asks: [WorkflowAdjustAsk] = [], reads: [WorkflowAdjustRead] = []
    var answers: [Result<WorkflowAdjusted, any Error>] = []
    var refusal: (any Error)?
    /// Runs while the answer is worked out.
    var meanwhile: () -> Void = {}
    private(set) var adjust: WorkflowAdjusting!
    init() throws {
        edit = try WorkflowEdit.example("returns")
        adjust = WorkflowAdjusting(ask: { [unowned self] in
            asks.append($0)
            if let refusal { throw refusal }
            return .init(id: "ask-\(asks.count)", answer: .working)
        }, read: { [unowned self] in
            reads.append($0)
            if $0.act == .stop { return .init(id: $0.id, answer: .cant("Stopped.")) }
            return try answers.removeFirst().get()
        }, pause: { [unowned self] in
            meanwhile()
            await Task.yield()
        }, quiet: { [unowned self] in recording = false })
    }
    var recording = false
    func send(_ words: String, _ answer: String? = nil) async throws {
        if let answer { answers.append(.success(try reply(answer))) }
        adjust.words = words
        adjust.send(edit)
        await adjust.last?.value
    }
}

@MainActor struct WorkflowAdjustTests {
    @Test func everyAnswerIsRead() throws {
        #expect(try proposed("option").rows.map(\.label) == ["New option", "What it tells the agent", "Used in step"])
        let signed = try #require(try proposed("option").signed)
        #expect(signed.edit?.options?.count == 2 && signed.edit?.stages.count == 5 && signed.change == nil)
        // It goes back for its review word for word.
        let sent = try JSONDecoder().decode([String: WorkflowValue].self, from: engineFixture("../workflow-adjust"))
        #expect(try JSONDecoder().decode(WorkflowValue.self, from: JSONEncoder().encode(signed)) == sent["option"]?["signed"])
        #expect(try proposed("schedule").signed?.change == .schedule("weekly:1:09:00@Europe/London"))
        #expect(try proposed("flip").taps?.map { [$0.act, $0.option, $0.from, $0.to] } == [["option", "audit", "off", "on"]])
        #expect(try [proposed("option"), proposed("flip"), proposed("mac")].map(\.needsMac) == [false, false, true])
        #expect(try reply("question").answer == .question("How often should it run?", options: ["Every day", "Every weekday"]))
        #expect(try reply("sent").answer == .sent("Waiting for your review. Open the Lead chat on your Mac to see it."))
    }

    @Test func theEditorStillLeavesOptionsOut() throws {
        let edit = try WorkflowEdit.example("returns")
        let sent = try JSONDecoder().decode(WorkflowValue.self, from: JSONEncoder().encode(WorkflowInput(edit, draft: edit.draft)))
        #expect(sent["edit.stages"] != nil && sent["edit.options"] == nil)
    }

    @Test func anAnswerIsShownAndAWordMoreGoesOnFromIt() async throws {
        let mac = try Asked()
        mac.adjust.words = "  "
        #expect(!mac.adjust.canSend)
        try await mac.send("Let me skip major versions", "option")
        #expect(mac.adjust.phase == .proposal(try proposed("option")) && mac.adjust.words.isEmpty && mac.adjust.said == "Let me skip major versions")
        try await mac.send("Call it Hold big upgrades", "question")
        #expect(mac.asks.map(\.earlier) == [nil, "option"])
        try await mac.send("Every day", "cant")
        #expect(mac.adjust.phase == .cant("A workflow can’t do that.") && mac.adjust.words == "Every day", "the words are there to say another way")
        try await mac.send("Something else", "flip")
        #expect(mac.asks.last?.earlier == nil, "an answer that ended it isn't gone on from")
    }

    @Test func stoppingEndsTheTurnAndKeepsTheWords() async throws {
        let mac = try Asked()
        mac.meanwhile = { [unowned mac] in mac.adjust.stop() }
        try await mac.send("Let me skip major versions")
        #expect(mac.adjust.phase == .writing && mac.adjust.words == "Let me skip major versions")
        #expect(mac.reads == [.init(id: "ask-1", act: .stop)])
    }

    @Test func aButtonLeavesAHalfTypedReplyAlone() async throws {
        let mac = try Asked()
        try await mac.send("Change the schedule", "question")
        mac.adjust.words = "Actually, on Frid"
        mac.answers.append(.success(try reply("cant")))
        mac.adjust.send(mac.edit, answer: "Every day")
        await mac.adjust.last?.value
        #expect(mac.asks.last?.said == "Every day" && mac.adjust.words == "Actually, on Frid")
        mac.adjust.words = ""
        mac.answers.append(.success(try reply("cant")))
        mac.adjust.send(mac.edit, answer: "Every day")
        await mac.adjust.last?.value
        #expect(mac.adjust.words.isEmpty, "a button's words never land in the box")
    }

    @Test func leavingAsksOnlyWhenSomethingWouldBeLost() async throws {
        let mac = try Asked()
        #expect(!mac.adjust.holds)
        mac.adjust.words = "Let me"
        #expect(mac.adjust.holds)
        try await mac.send("Let me skip major versions", "option")
        #expect(mac.adjust.holds, "a proposal nobody applied")
        try await mac.send("Give it the desk token", "mac")
        mac.answers = [.success(try reply("sent"))]
        mac.adjust.sendToMac()
        await mac.adjust.last?.value
        #expect(!mac.adjust.holds)
    }

    #if os(macOS)
    /// The page's own ending, on a real view: nothing goes on recording or asking once nobody can see it.
    enum Ends: CaseIterable { case closed, covered, background }
    @Test(arguments: Ends.allCases) func nothingRecordsOutOfSight(_ end: Ends) async throws {
        let mac = try Asked(), page = Page()
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 200, height: 200), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: Host(page: page, ask: mac.adjust))
        window.layoutIfNeeded()
        // It is still being worked out, and the person is dictating the next words.
        var left = false
        mac.meanwhile = {
            guard !left else { return }
            left = true
            mac.adjust.words = "and tell"
            mac.recording = true
            switch end { case .closed: page.open = false; case .covered: page.covered = true; case .background: page.scene = .background }
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
        }
        try await mac.send("Let me skip major versions", "option")
        #expect(left && !mac.recording)
        switch end {
        case .closed: #expect(mac.adjust.phase == .writing && mac.adjust.words.isEmpty && mac.reads == [.init(id: "ask-1", act: .stop)])
        case .covered: #expect(mac.adjust.words == "and tell" && mac.adjust.phase != .writing, "only the microphone goes off")
        case .background: #expect(mac.adjust.phase == .writing && mac.adjust.words == "and tell" && mac.reads == [.init(id: "ask-1", act: .stop)])
        }
        window.close()
    }

    @MainActor @Observable final class Page {
        var open = true
        var covered = false
        var scene = ScenePhase.active
    }
    struct Host: View {
        let page: Page, ask: WorkflowAdjusting
        var body: some View {
            if page.open { Color.clear.modifier(WorkflowAskEnds(ask: ask, covered: page.covered)).environment(\.scenePhase, page.scene) }
        }
    }
    #endif

    @Test func aRefusalGoesBackToWhatWasThere() async throws {
        let mac = try Asked()
        try await mac.send("Let me skip major versions", "option")
        mac.refusal = WorkflowEditError(said: "This looks like a key. Take it out first.")
        try await mac.send("sk-1")
        #expect(mac.adjust.phase == .proposal(try proposed("option")) && mac.adjust.words == "sk-1" && mac.adjust.problem == "This looks like a key. Take it out first.")
    }

    @Test func onlyAPersonSendsItToTheMacAndOnlyWhatNeedsIt() async throws {
        let mac = try Asked()
        try await mac.send("Turn on the audit", "flip")
        mac.adjust.sendToMac()
        #expect(mac.reads.allSatisfy { $0.act == nil })
        try await mac.send("Give it the desk token", "mac")
        #expect(mac.reads.allSatisfy { $0.act == nil }, "an answer alone sends nothing")
        mac.answers = [.failure(WorkflowEditError(said: "Send a message to Lead to open your conversation, then try again.")), .success(try reply("sent"))]
        mac.adjust.sendToMac()
        await mac.adjust.last?.value
        #expect(mac.adjust.phase == .proposal(try proposed("mac")) && mac.adjust.problem?.hasPrefix("Send a message to Lead") == true)
        mac.adjust.sendToMac()
        mac.adjust.sendToMac()
        await mac.adjust.last?.value
        #expect(mac.adjust.phase == .sent("Waiting for your review. Open the Lead chat on your Mac to see it.") && mac.reads.filter { $0.act == .send }.map(\.id) == ["mac", "mac"])
    }
}

/// Applying what was asked for, on the page's own model.
@MainActor private final class Applying {
    var edit: WorkflowEdit
    var taps: [WorkflowTap] = [], reviews: [WorkflowInput] = [], signed: [WorkflowInput] = []
    var refuses: (any Error)?
    /// What is saved once a change is.
    var after: WorkflowIntent
    init() throws { edit = try WorkflowEdit.example("returns"); after = try #require(edit.intent) }
    lazy var model = WorkflowIntentModel(source: edit, tap: { [unowned self] tap, _ in
        taps.append(tap)
        if let refuses { throw refuses }
        return WorkflowTapped(said: "Saved.", revision: 1, intent: after)
    }, preview: { [unowned self] input in
        reviews.append(input)
        return try JSONDecoder().decode(WorkflowReview.self, from: Data(#"{"title":"Returns","project":"Shop","button":"Save","digest":"d","nonce":"n","lines":["Option added · Skip photos"]}"#.utf8))
    }, confirm: { [unowned self] input, _ in signed.append(input); return .example(input) },
       reload: { [unowned self] _, _ in edit.with(after, revision: signed.isEmpty ? edit.revision : edit.revision + 1) }, session: { "Mac A" })

    /// As the server would write it for this workflow.
    func proposal(revision: Int? = nil, taps: Bool = false) throws -> WorkflowAdjusted.Proposal {
        let at: [String: Any] = ["project": edit.project, "id": edit.id, "revision": revision ?? edit.revision]
        var body: [String: Any] = ["id": "ask-1", "state": "proposal", "rows": [["label": "New option", "text": "Skip photos"]]]
        if taps { body["taps"] = [at.merging(["act": "option", "option": "photos", "from": "on", "to": "off"]) { $1 }] }
        else { body["signed"] = at.merging(["edit": ["name": edit.name, "owner": edit.owner, "start": edit.start, "stages": [], "options": []]]) { $1 } }
        guard case .proposal(let proposal) = try JSONDecoder().decode(WorkflowAdjusted.self, from: JSONSerialization.data(withJSONObject: body)).answer else { throw WorkflowProblem.unavailable }
        return proposal
    }
    func addOption() {
        var extra = after.options[0]
        extra = try! JSONDecoder().decode(WorkflowIntent.Option.self, from: Data(#"{"id":"skip-photos","label":"Skip photos","kind":"toggle","value":"off","says":"","values":[{"id":"on","label":"On","says":""},{"id":"off","label":"Off","says":""}]}"#.utf8))
        after.options.append(extra)
    }
}

@MainActor struct WorkflowApplyTests {
    @Test func applyShowsTheServersReviewAndSignsOnlyThat() async throws {
        let mac = try Applying(), model = mac.model, proposal = try mac.proposal()
        model.apply(proposal)
        await model.last?.value
        #expect(mac.reviews == [try #require(proposal.signed)] && mac.signed.isEmpty && mac.taps.isEmpty && model.applied == 0)
        model.confirmShown()
        #expect(model.signing?.saving == false, "a review nobody has seen is never signed")
        model.shown(try #require(model.signing?.review))
        mac.addOption()
        model.confirmShown()
        await model.last?.value
        #expect(mac.signed == mac.reviews && model.signing == nil && model.saved == .ask)
        #expect(model.applied == 1 && model.arrived == ["skip-photos"], "the page can point at what is new")
        #expect(model.spoken == "Skip photos added to Options." && model.note.isEmpty)
        model.seen()
        #expect(model.arrived.isEmpty)
    }

    @Test func cancellingTheReviewKeepsTheProposal() async throws {
        let mac = try Applying(), model = mac.model
        model.apply(try mac.proposal())
        await model.last?.value
        model.cancelSigning()
        #expect(model.signing == nil && model.applied == 0 && mac.signed.isEmpty)
    }

    /// Steps drawn for the workflow as it was can't be looked at again: they are asked for again.
    @Test func aProposalForAnOlderWorkflowIsNotSigned() async throws {
        let mac = try Applying(), model = mac.model
        model.apply(try mac.proposal(revision: mac.edit.revision - 1))
        await model.last?.value
        guard case .stopped(_, again: false) = model.signing?.stage else { Issue.record("offers \(String(describing: model.signing))"); return }
        #expect(mac.signed.isEmpty)
    }

    @Test func whatATapMayDoIsSavedAtOnce() async throws {
        let mac = try Applying(), model = mac.model
        model.apply(try mac.proposal(taps: true))
        #expect(model.choosing?.control == .ask)
        await model.last?.value
        #expect(mac.taps.map(\.to) == ["off"] && mac.reviews.isEmpty && model.applied == 1 && model.arrived.isEmpty)
        mac.refuses = WorkflowEditError(said: "Someone else changed this option.")
        model.apply(try mac.proposal(taps: true))
        await model.last?.value
        #expect(model.applied == 1 && model.problem?.control == .ask)
    }
}
