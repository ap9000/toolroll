import Foundation
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

/// Toolroll's side, played by the test. A turn waits until the test lets it go on.
@MainActor private final class Said {
    let edit: WorkflowEdit
    var draft: WorkflowEdit.Draft
    var asked: [WorkflowAsk] = []
    var reads: [WorkflowAskRead] = []
    var answers: [Result<WorkflowSaid, any Error>] = []
    var refusal: (any Error)?
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private(set) var quieted = 0
    lazy var say = WorkflowSay(ask: { [self] in
        asked.append($0)
        if let refusal { throw refusal }
        return .init(id: "turn-\(asked.count)", answer: .working)
    }, read: { [self] in
        reads.append($0)
        if $0.stop == true { return .init(id: $0.id, answer: .cant("Stopped.", offers: [])) }
        return try answers.removeFirst().get()
    }, pause: { [self] in await withCheckedContinuation { waiting.append($0) } }, quiet: { [self] in quieted += 1 })

    init(_ steps: String? = nil) throws {
        edit = try JSONDecoder().decode(WorkflowEdit.self, from: engineFixture("../workflow-edit"))
        draft = try JSONDecoder().decode(WorkflowEdit.Draft.self, from: Data((steps ?? #"""
        {"name":"Late orders","owner":"sam","start":"get","stages":[{"id":"get","kind":"report","title":"Look something up","instructions":"Find the order","next":"tell"},
        {"id":"tell","kind":"notify","title":"Send a message","message":"{{stage.get}}","next":null}]}
        """#).utf8))
    }

    static func reply(_ name: String) throws -> WorkflowSaid {
        try #require(JSONDecoder().decode([String: WorkflowSaid].self, from: engineFixture("../workflow-say"))[name])
    }
    func spot(_ after: String?, _ link: String = "next") -> WorkflowEdit.Spot { .init(after: after, link: link, label: "") }
    func send(_ words: String, after: String? = "get") {
        say.words = words
        say.send(at: spot(after)) { [self] in (edit, draft) }
    }
    /// Until the turn waits for the next read, then lets it go.
    func go() async {
        while waiting.isEmpty { await Task.yield() }
        waiting.removeFirst().resume()
    }
    func until(_ holds: () -> Bool) async { for _ in 0..<10_000 where !holds() { await Task.yield() } }
    func answer(_ name: String) async throws {
        answers.append(.success(try Self.reply(name)))
        await go()
        await until { say.phase != .thinking }
    }
    var made: WorkflowSay.Made? { if case .made(let made) = say.phase { made } else { nil } }
}

/// SwiftUI builds its elements while something like VoiceOver reads the app. That is one switch for every test at once, so
/// the last reader to finish turns it off.
@MainActor enum AccessibilityReaders {
    private static var count = 0
    static func start() { count += 1; set() }
    static func stop() { count -= 1; set() }
    private static func set() {
        NSApplication.shared.accessibilitySetValue(count > 0, forAttribute: .init(rawValue: "AXEnhancedUserInterface"))
    }
}

@MainActor struct WorkflowSayTests {
    @Test func everyReplyIsRead() throws {
        for name in ["message", "address", "approval", "choice", "question", "cant"] {
            let reply = try Said.reply(name)
            #expect(reply.id == name)
        }
        guard case .blocks(let blocks, let example) = try Said.reply("address").answer else { Issue.record("no block"); return }
        let address = try #require(blocks[0].shown.first { $0.label == "Address" })
        #expect(address.parts?.map(\.text).joined() == address.text && address.note?.contains("orders") == true)
        let marked = WorkflowSayCard.marked(address)
        #expect(String(marked.characters) == address.text, "the address is whole")
        #expect(marked.runs.filter { $0.underlineStyle != nil }.map { String(marked[$0.range].characters) } == ["/orders"])
        #expect(example.hasPrefix("Using Priya’s request"))
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(WorkflowSaid.self, from: Data(#"{"id":"1","state":"later"}"#.utf8)) }
    }

    @Test func theWordsGoWithTheWorkflowAndThePlace() throws {
        let edit = try JSONDecoder().decode(WorkflowEdit.self, from: engineFixture("../workflow-edit"))
        let ask = WorkflowAsk(workflow: .init(edit, draft: edit.draft), said: "Tell them", spot: .init(after: nil, link: "next", label: "First"))
        let sent = try JSONDecoder().decode(WorkflowValue.self, from: JSONEncoder().encode(ask))
        #expect(sent["after"] == .null && sent["link"] == .string("next") && sent["earlier"] == nil && sent["said"] == .string("Tell them"))
        #expect(sent["workflow.edit.stages"]?.list.count == edit.stages.count)
    }

    @Test func aStepIsShownThenKept() async throws {
        let said = try Said()
        #expect(!said.say.shows && !said.say.canSend)
        said.send("  Tell the team what came in ")
        #expect(said.say.phase == .thinking && said.say.words.isEmpty && said.say.said == "Tell the team what came in" && said.quieted == 1)
        try await said.answer("message")
        let made = try #require(said.made)
        #expect(made.blocks.map(\.sentence.text).count == 2 && made.example.hasPrefix("Using "))
        #expect(made.draft.ordered.map(\.id) == ["get", "step-1", "step-2", "tell"], "both go where the place was")
        #expect(made.blocks[0].shown.map(\.label) == ["Written for this example"], "what the sentence says isn't said again")
        #expect(made.blocks.map { $0.saved.map { $0.pieces.map { if case .fillIn(let fillIn) = $0 { "‹\(fillIn.words)›" } else { $0.raw } }.joined() } }
                == [["Say in one line that ‹the request› came in."], ["‹the draft›"]], "a fill-in is shown as one")
        #expect(made.draft.step("step-2")?["message"] == .string("{{stage.step-1}}"))
        #expect(said.draft.stages.count == 2, "nothing is in the workflow until it is kept")
        #expect(said.say.placeholder == "Change something")
    }

    @Test func aChangeGoesOnFromTheLastAnswerAndAQuestionIsAnswered() async throws {
        let said = try Said()
        said.send("Tell the team in Slack")
        try await said.answer("question")
        #expect(said.say.phase == .asks("Which channel should it go to?", ["#support", "#orders"]) && said.say.placeholder == "Answer")
        said.send("#support", after: "tell")
        await said.until { said.asked.count == 2 }
        #expect(said.asked[1].earlier == "question" && said.asked[1].after == "get", "the place stays where it was asked for")
        try await said.answer("address")
        #expect(said.made != nil)
        said.say.stop()
        #expect(said.made != nil, "there is nothing to stop")
        said.send("Shorter")
        said.say.stop()
        #expect(said.made != nil && said.say.words == "Shorter", "stopping a change keeps the block and the words")
    }

    @Test func theWordsStayWhenItCantBeDone() async throws {
        let said = try Said()
        said.send("Email each customer")
        try await said.answer("cant")
        #expect(said.say.phase == .cant("One block can’t send each person their own email.", ["report", "task"]) && said.say.words == "Email each customer")
        said.say.dismiss()
        #expect(said.say.phase == .writing && said.say.words == "Email each customer")

        said.refusal = WorkflowEditError(path: "said", said: "This looks like a key. Take it out first.")
        said.send("Use it")
        await said.until { said.say.problem != nil }
        #expect(said.say.problem == "This looks like a key. Take it out first." && said.say.words == "Use it" && said.say.phase == .writing)
        said.say.words = "Use"
        #expect(said.say.problem == nil)
        said.refusal = WorkflowEditError(path: "revision", said: "Someone else saved this workflow.")
        said.send("Use it")
        await said.until { said.say.stale != nil }
        #expect(said.say.stale?.said == "Someone else saved this workflow.")
        said.refusal = URLError(.timedOut)
        said.send("Use it")
        await said.until { said.say.problem?.hasPrefix("Couldn’t reach") == true }
        #expect(said.say.words == "Use it")
    }

    @Test func aLateAnswerNeverLands() async throws {
        let said = try Said()
        said.send("Tell the team")
        await said.until { said.asked.count == 1 }
        said.say.reset()
        said.answers.append(.success(try Said.reply("message")))
        await said.go()
        await said.until { !said.reads.isEmpty }
        #expect(said.reads.map(\.stop) == [true] && said.reads[0].id == "turn-1", "the turn is ended, not read")
        #expect(said.say.phase == .writing && !said.say.holds)

        let other = try JSONDecoder().decode(WorkflowEdit.self, from: JSONEncoder().encode({
            var value = try JSONDecoder().decode(WorkflowValue.self, from: engineFixture("../workflow-edit"))
            value["id"] = .string("another")
            return value
        }()))
        var now = said.edit
        let draft = said.draft
        said.say.words = "Tell the team"
        said.say.send(at: said.spot("get")) { (now, draft) }
        now = other
        await said.go()
        await said.until { said.say.phase != .thinking }
        #expect(said.say.phase == .writing && !said.say.holds, "an answer for one workflow is nothing to another")
    }

    @Test func aFewLostReadsAreTriedAgain() async throws {
        let said = try Said()
        said.send("Tell the team")
        for _ in 0..<20 { said.answers.append(.failure(URLError(.timedOut))) }
        for _ in 0..<20 { await said.go() }
        try await said.answer("message")
        #expect(said.made != nil)
    }

    @Test func whatWouldBreakTheWorkflowIsNeverShownToKeep() async throws {
        let said = try Said()
        said.send("Send it to them")
        await said.until { said.asked.count == 1 }
        said.draft.delete("get")
        try await said.answer("message")
        #expect(said.say.phase == .cant("Its place in the workflow is gone. Say it again.", []) && said.say.words == "Send it to them")

        let kept = try Said()
        kept.send("Tell the team")
        try await kept.answer("message")
        kept.draft.name = "Later orders"
        kept.say.follow(kept.edit, kept.draft)
        #expect(kept.made?.draft.name == "Later orders", "an edit meanwhile isn't undone by keeping")
        kept.draft.delete("get")
        kept.say.follow(kept.edit, kept.draft)
        #expect(kept.made == nil)

        let outline = WorkflowOutline(kept.edit, kept.draft)
        var stage = try #require({ if case .blocks(let blocks, _) = try Said.reply("message").answer { blocks[1].stage } else { nil } }())
        stage["message"] = .string("{{stage.later}}")
        guard case .refused(let why) = outline.placing([stage], at: outline.spots[0]) else { Issue.record("a blank was let in"); return }
        #expect(why.contains("missing"))
    }

    @Test func aSaidChoiceLeadsOnLikeAnAddedOne() throws {
        let said = try Said()
        guard case .blocks(let blocks, _) = try Said.reply("choice").answer else { Issue.record("no choice"); return }
        let outline = WorkflowOutline(said.edit, said.draft)
        for (after, leads) in [("get", ["tell", "tell"]), ("tell", ["end", "end"])] {
            guard case .fits(let new) = outline.placing(blocks.map(\.stage), at: said.spot(after)) else { Issue.record("it doesn't fit"); return }
            #expect(new.step("step-1")?.branches.map(\.target) == leads)
        }
    }

    @Test func theBoxCountsItsLetters() throws {
        let say = try Said().say
        say.words = String(repeating: "a", count: 1_000)
        #expect(say.left == 0 && say.canSend)
        say.words += "b"
        #expect(say.left == -1 && !say.canSend)
        say.words = " \n "
        #expect(!say.canSend && !say.holds)
    }
}

#if os(macOS)
import AppKit
import SwiftUI

/// The Mac's editor in a window, worked by its accessibility names as VoiceOver does.
@MainActor private final class Editor {
    let said: Said
    var saved: WorkflowInput?
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1140, height: 760), styleMask: [.titled], backing: .buffered, defer: false)

    init() throws {
        said = try Said()
        var reply = try JSONDecoder().decode(WorkflowValue.self, from: engineFixture("../workflow-edit"))
        for (key, value) in ["id": "returns", "project": "shop", "start": "get", "button": "Save"] { reply[key] = .string(value) }
        reply["template"] = .bool(false)
        reply["stages"] = .array(said.draft.stages)
        let edit = try JSONDecoder().decode(WorkflowEdit.self, from: JSONEncoder().encode(reply))
        let sheet = WorkflowSheet(load: { _, _ in .example }, preview: { .example($0) }, confirm: { input, _ in .example(input) }, openEdit: { _, _ in edit },
                                  save: { [self] in saved = $0; return .example($0) }, say: said.say, workflowID: "returns")
        AccessibilityReaders.start()
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: sheet)
        window.orderBack(nil)
    }

    func close() {
        AccessibilityReaders.stop()
        window.close()
    }

    /// SwiftUI's elements answer the accessibility calls without saying they conform to its protocol.
    private func all(_ element: AnyObject) -> [AnyObject] {
        [element] + ((element.accessibilityChildren?() ?? nil) ?? []).flatMap { all($0 as AnyObject) }
    }
    func find(_ id: String) -> AnyObject? { all(window.contentView!).first { $0.accessibilityIdentifier?() == id } }
    @discardableResult func wait(_ id: String, gone: Bool = false) async throws -> AnyObject? {
        for _ in 0..<400 {
            window.contentView!.layoutSubtreeIfNeeded()
            let found = find(id)
            if gone ? found == nil : found != nil { return found }
            try await Task.sleep(for: .milliseconds(5))
        }
        Issue.record("\(id) \(gone ? "stayed" : "isn’t there")")
        return nil
    }
    func label(_ id: String) async throws -> String { (try await wait(id)?.accessibilityLabel?() ?? nil) ?? "" }
    func press(_ id: String) async throws {
        let element = try #require(await wait(id))
        #expect(element.isAccessibilityEnabled?() == true, "\(id) can be pressed")
        #expect(element.accessibilityPerformPress?() == true)
    }
}

@MainActor @Test func onTheMacAStepIsSaidShownKeptAndSaved() async throws {
    let editor = try Editor()
    defer { editor.close() }
    let said = editor.said
    try await editor.wait("workflow.step.get")
    #expect(editor.find("workflow.say.place") == nil)
    said.say.words = "Tell the team what came in"
    try await editor.wait("workflow.say.place")
    try await editor.press("workflow.say.send")
    try await editor.wait("workflow.say.thinking")
    try await said.answer("message")
    try await editor.wait("workflow.say.example")
    #expect(editor.find("workflow.step.step-1") == nil && editor.saved == nil)
    try await editor.press("workflow.say.keep")
    #expect(try await editor.label("workflow.step.step-1").contains("Uses AI · Not tried yet"))
    #expect(try await editor.label("workflow.step.step-2").contains("Fixed · Not tried yet"))
    #expect(try await editor.label("workflow.step.tell").contains("Not tried yet") == false)
    #expect(!said.say.holds)
    try await editor.press("workflow.save")
    for _ in 0..<400 where editor.saved == nil { try await Task.sleep(for: .milliseconds(5)) }
    #expect(editor.saved?.edit?.ordered.map(\.id) == ["get", "step-1", "step-2", "tell"])
    #expect(editor.saved?.edit?.step("step-2")?["instructions"] == .string("Tell the team what came in"))
}

@MainActor @Test func onTheMacAnAnswerWhosePlaceIsGoneCanBeSaidAgain() async throws {
    let editor = try Editor()
    defer { editor.close() }
    let said = editor.said
    try await editor.press("workflow.step.tell")
    said.say.words = "Tell the team"
    try await editor.press("workflow.say.send")
    try await editor.wait("workflow.say.thinking")
    try await said.answer("message")
    try await editor.wait("workflow.say.example")
    try await editor.press("workflow.delete")
    try await editor.wait("workflow.step.tell", gone: true)
    try await editor.wait("workflow.say.heading")
    #expect(said.say.phase == .cant("Its place in the workflow is gone. Say it again.", []))
    try await editor.wait("workflow.say.dismiss")
    #expect(said.say.words == "Tell the team")
    try await editor.press("workflow.say.send")
    try await editor.wait("workflow.say.thinking")
    await said.until { said.asked.count == 2 }
    #expect(said.asked.count == 2 && said.asked.last?.after == "get")
}

@MainActor @Test func onTheMacWhatCantBeDoneOffersABlockWithTheSameWords() async throws {
    let editor = try Editor()
    defer { editor.close() }
    try await editor.wait("workflow.step.get")
    editor.said.say.words = "Email each customer"
    try await editor.press("workflow.say.send")
    try await editor.said.answer("cant")
    try await editor.press("workflow.say.offer.report")
    try await editor.wait("workflow.say.offer.report", gone: true)
    try await editor.press("workflow.save")
    for _ in 0..<400 where editor.saved == nil { try await Task.sleep(for: .milliseconds(5)) }
    let added = try #require(editor.saved?.edit?.ordered[1])
    #expect(added["kind"] == .string("report") && added["instructions"] == .string("Email each customer"))
}
#endif
