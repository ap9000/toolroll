import Foundation
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

private func intents() throws -> [WorkflowIntent] {
    try JSONDecoder().decode([WorkflowIntent].self, from: engineFixture("../workflow-intent"))
}

struct WorkflowIntentTests {
    @Test func readsWhatTheMacSends() throws {
        let sent = try intents(), open = sent[0], held = sent[1]
        #expect(open.brief == "Every Monday at 9:00, this looks into it, builds the change, asks a person to decide and opens a pull request. It waits for you to merge, with Depth set to Quick.")
        #expect(open.summary == "1 active · Depth: Quick")
        #expect(open.options.map(\.isToggle) == [true, false])
        #expect(open.options[0].says == "Also check for known security problems.", "a switch says what it would add while it is off")
        #expect(open.when.schedule.flatMap(WorkflowClock.init)?.words == open.when.label)
        #expect(!held.when.editable && held.when.said == "Change this on your Mac.")
        #expect(Set(held.steps.map(\.symbol)).count == held.steps.count, "each kind of step has its own picture")
    }

    @Test(arguments: ["daily:09:00", "weekdays:23:59@America/New_York", "weekly:0:07:05@Europe/London"])
    func aClockIsSavedAsItWasRead(_ text: String) throws { #expect(try #require(WorkflowClock(text)).text == text) }

    @Test func anIntervalHasNoClock() { #expect(WorkflowClock("every:120") == nil) }

    @Test func aTapSaysOnlyItsAct() throws {
        let edit = try WorkflowEdit.example("returns")
        func keys(_ value: some Encodable) throws -> Set<String> { Set(try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any]).keys) }
        #expect(try keys(WorkflowTap.flip("photos", from: "on", to: "off", in: edit)) == ["project", "id", "revision", "act", "option", "from", "to"])
        #expect(try keys(WorkflowTap.pause(edit)) == ["project", "id", "revision", "act", "stamp"])
        #expect(try keys(WorkflowInput(edit, change: .merge)) == ["project", "id", "revision", "stamp", "change"])
        #expect(try WorkflowEdit.example("t-returns").intent == nil, "a template opens in its steps")
    }
}

/// A Mac that saves what it is told, and can be made to refuse.
@MainActor private final class Saving {
    var intent: WorkflowIntent
    var refuses: (any Error)?
    var refusesOnly: Set<String> = []
    /// Whether a read answers.
    var answers = true
    var taps: [WorkflowTap] = [], reviews: [WorkflowInput] = [], signed: [(input: WorkflowInput, nonce: String)] = []
    var session = "Mac A", revision = 1
    /// What a review says, by default something.
    var lines = ["Runs · When you start it → Every Monday at 9:00"]
    /// Runs while the Mac is writing the review, or while it is being read.
    var meanwhile: () -> Void = {}
    let edit: WorkflowEdit
    init() throws {
        edit = try WorkflowEdit.example("returns")
        intent = try #require(edit.intent)
    }
    lazy var model = WorkflowIntentModel(source: edit, tap: { [unowned self] tap, _ in
        taps.append(tap)
        if let refuses { throw refuses }
        if refusesOnly.contains(tap.option ?? "") { throw WorkflowEditError(said: "Refused.") }
        if let index = intent.options.firstIndex(where: { $0.id == tap.option }) { intent.options[index].value = tap.to ?? "" }
        return WorkflowTapped(said: "Saved.", revision: 1, intent: intent)
    }, preview: { [unowned self] input in
        reviews.append(input)
        meanwhile()
        return try JSONDecoder().decode(WorkflowReview.self, from: JSONSerialization.data(withJSONObject: ["title": "Returns", "project": "Shop", "button": "Set schedule",
            "digest": "d\(reviews.count)", "nonce": "n\(reviews.count)", "lines": lines]))
    }, confirm: { [unowned self] input, review in
        if let refuses { throw refuses }
        signed.append((input, review.nonce))
        return .example(input)
    }, reload: { [unowned self] _, _ in
        guard answers else { throw URLError(.timedOut) }
        return edit.with(intent, revision: revision)
    }, session: { [unowned self] in session })
    var shown: [String] { model.intent?.options.map(\.value) ?? [] }
}

@MainActor struct WorkflowIntentModelTests {
    @Test func flipsShowAtOnceAndAreSavedInOrder() async throws {
        let mac = try Saving()
        mac.model.flip("photos", to: "off")
        mac.model.flip("tone", to: "brief")
        mac.model.flip("photos", to: "on")
        #expect(mac.shown == ["on", "brief"], "before anything is saved")
        await mac.model.last?.value
        #expect(mac.taps.map { [$0.option, $0.from, $0.to] } == [["photos", "on", "off"], ["tone", "friendly", "brief"], ["photos", "off", "on"]])
        #expect(mac.shown == ["on", "brief"] && mac.intent.options.map(\.value) == ["on", "brief"])
        #expect(mac.model.saved == .option)
    }

    @Test func aRefusedFlipShowsWhatIsSaved() async throws {
        let mac = try Saving()
        mac.refuses = WorkflowEditError(said: "Someone else changed this option.")
        mac.intent.options[1].value = "brief"
        mac.model.flip("photos", to: "off")
        await mac.model.last?.value
        #expect(mac.shown == ["on", "brief"], "with the other phone's change")
        #expect(mac.model.unsaved == ["photos": "Someone else changed this option."] && mac.model.problem == nil)
        #expect(mac.model.spoken == "Ask for photos: Someone else changed this option.")
        mac.refuses = nil
        mac.model.flip("photos", to: "off")
        await mac.model.last?.value
        #expect(mac.model.unsaved.isEmpty && mac.shown == ["off", "brief"])
    }

    @Test func oneOptionsSuccessDoesNotHideAnothersFailure() async throws {
        let mac = try Saving()
        mac.refusesOnly = ["photos"]
        mac.model.flip("photos", to: "off")
        mac.model.flip("tone", to: "brief")
        await mac.model.last?.value
        #expect(mac.shown == ["on", "brief"] && mac.taps.count == 2)
        #expect(mac.model.unsaved == ["photos": "Refused."], "the row that failed still says so")
        mac.model.pause()
        await mac.model.last?.value
        #expect(mac.model.unsaved == ["photos": "Refused."])
    }

    static let maybe = "Couldn’t confirm it saved. Check the workflow before trying again."

    @Test func aTapWithNoAnswerIsNotCalledUnsaved() async throws {
        let mac = try Saving(), model = mac.model
        (mac.refuses, mac.answers) = (URLError(.networkConnectionLost), false)
        model.flip("photos", to: "off")
        await model.last?.value
        #expect(model.unsaved == ["photos": Self.maybe] && mac.shown == ["on", "friendly"], "what is known to be saved")
        model.pause()
        await model.last?.value
        #expect(model.problem?.control == .when && model.problem?.said == Self.maybe && model.choosing == nil && model.saved == nil)
    }

    @Test func aSavedTapIsSavedWhenTheReadAfterItFails() async throws {
        let mac = try Saving(), model = mac.model
        mac.answers = false
        model.pause()
        await model.last?.value
        #expect(model.saved == .when && model.problem == nil && model.note == "Saved.")
        let times = model.times
        model.pause()
        await model.last?.value
        #expect(model.spoken == "Saved." && model.times == times + 1, "the same words again are heard again")
    }

    @Test func aSignedChangeWithNoAnswerIsNotOfferedTwice() async throws {
        let mac = try Saving(), model = mac.model
        model.schedule(monday)
        await model.last?.value
        model.shown(try #require(model.signing?.review))
        mac.refuses = URLError(.timedOut)
        model.confirmShown()
        await model.last?.value
        guard case .stopped(Self.maybe, again: false) = model.signing?.stage else { Issue.record("says \(String(describing: model.signing?.stage))"); return }
        mac.revision = 2
        model.cancelSigning()
        await model.last?.value
        #expect(model.signing == nil && model.source.revision == 2, "closing it shows what is really saved")
    }

    @Test func aPasskeyThatFailsSaysSo() async throws {
        let mac = try Saving(), model = mac.model, said = "Your passkey couldn't be used. Try again, or add a passkey in Settings."
        model.schedule(monday)
        await model.last?.value
        model.shown(try #require(model.signing?.review))
        mac.refuses = WorkflowEditError(said: said)
        model.confirmShown()
        await model.last?.value
        guard case .stopped(said, again: true) = model.signing?.stage else { Issue.record("says \(String(describing: model.signing?.stage))"); return }
        // Looking again needs the Mac. Without it, that is said, and can be tried again.
        mac.answers = false
        let times = model.times
        model.lookAgain()
        await model.last?.value
        guard case .stopped("Couldn’t load the workflow. Check your connection, then look again.", again: true) = model.signing?.stage else { Issue.record("says \(String(describing: model.signing?.stage))"); return }
        #expect(model.times == times + 1 && mac.reviews.count == 1 && mac.signed.isEmpty)
    }

    @Test func whatAPauseEndedStaysOnScreen() async throws {
        let mac = try Saving()
        mac.model.pause()
        await mac.model.last?.value
        #expect(mac.taps.map(\.act) == ["pause"] && mac.reviews.isEmpty)
        #expect(mac.model.note == "Saved.")
        mac.model.flip("photos", to: "off")
        await mac.model.last?.value
        #expect(mac.model.note == "Saved.")
    }

    private let monday = WorkflowClock(days: .weekly, hour: 9, minute: 0, zone: "Europe/London")

    @Test func onlyTheReviewOnScreenIsSigned() async throws {
        let mac = try Saving(), model = mac.model
        model.schedule(monday)
        model.merge()
        model.confirmShown()
        await model.last?.value
        #expect(mac.reviews.map(\.change) == [.schedule("weekly:1:09:00@Europe/London")] && mac.reviews[0].stamp == mac.edit.intent?.stamp, "one at a time, for the workflow that was tapped")
        #expect(mac.taps.isEmpty && model.choosing == nil, "the control keeps its old value while the review is read")
        // It has arrived, but it isn't on screen yet.
        model.confirmShown()
        #expect(model.signing?.saving == false && mac.signed.isEmpty)
        let review = try #require(model.signing?.review)
        model.shown(try JSONDecoder().decode(WorkflowReview.self, from: Data(#"{"title":"","project":"","button":"Save","digest":"x","nonce":"other","lines":["x"]}"#.utf8)))
        model.confirmShown()
        #expect(mac.signed.isEmpty, "another review being shown isn't this one")
        model.shown(review)
        model.confirmShown()
        #expect(model.choosing?.label == "Every Monday at 9:00" && model.signing?.saving == true)
        model.cancelSigning()
        await model.last?.value
        #expect(mac.signed.map(\.nonce) == ["n1"] && mac.signed[0].input == mac.reviews[0])
        #expect(model.signing == nil && model.saved == .when && model.note == "Workflow saved (demo).")
    }

    @Test func cancellingLeavesTheOldValue() async throws {
        let mac = try Saving(), model = mac.model, before = model.intent
        model.schedule(monday)
        model.cancelSigning()
        await model.last?.value
        #expect(model.signing == nil, "a review that arrives after Cancel opens nothing")
        model.merge()
        await model.last?.value
        model.shown(try #require(model.signing?.review))
        model.cancelSigning()
        #expect(model.signing == nil && model.choosing == nil && model.saved == nil && model.intent == before && mac.signed.isEmpty)
    }

    @Test func closingFaceIDKeepsTheReview() async throws {
        let mac = try Saving(), model = mac.model
        model.schedule(monday)
        await model.last?.value
        model.shown(try #require(model.signing?.review))
        mac.refuses = CancellationError()
        model.confirmShown()
        await model.last?.value
        #expect(model.signing?.review?.nonce == "n1" && model.choosing == nil && model.saved == nil && mac.reviews.count == 1)
    }

    enum Moved: CaseIterable { case workflow, session }
    @Test(arguments: Moved.allCases, [true, false])
    func whateverMovesOnMeansLookingAgain(_ what: Moved, whileWriting: Bool) async throws {
        let mac = try Saving(), model = mac.model
        let move = { [unowned mac] in
            if what == .session { mac.session = "Mac B" } else { mac.revision = 2; mac.model.refreshed() }
        }
        if whileWriting { mac.meanwhile = { mac.meanwhile = {}; move() } }
        model.schedule(monday)
        await model.last?.value
        if !whileWriting || what == .workflow {
            if let review = model.signing?.review { model.shown(review) }
            if !whileWriting { move() }
            await model.last?.value
            model.confirmShown()
        }
        await model.last?.value
        #expect(mac.signed.isEmpty && mac.reviews.count == 1, "nothing is signed, and no new review slips in under the sheet")
        guard case .stopped(_, again: true) = model.signing?.stage else { Issue.record("still offers \(String(describing: model.signing))"); return }
        // Asked for by the person, the next review is of the workflow as it is now, and is read before it is signed.
        model.lookAgain()
        await model.last?.value
        await model.last?.value
        #expect(mac.reviews.count == 2 && mac.reviews[1].revision == mac.revision)
        model.confirmShown()
        #expect(mac.signed.isEmpty)
    }

    @Test func aReviewThatIsNotAllThereHasNoButton() async throws {
        let mac = try Saving(), model = mac.model
        mac.lines = []
        model.schedule(monday)
        await model.last?.value
        guard case .stopped(_, again: false) = model.signing?.stage else { Issue.record("offers an empty review"); return }
        #expect(model.signing?.review == nil)
    }

    @Test func mergingOffIsSignedWhenSomethingRunsAfterIt() throws {
        let read = { (json: String) in try JSONDecoder().decode(WorkflowIntent.Approval.self, from: Data(json.utf8)) }
        #expect(try read(#"{"merges":true,"editable":true}"#).off == "Open PR & wait")
        #expect(try read(#"{"merges":false,"editable":true,"after":"the workflow “Deploy”"}"#).off == "Open PR, don’t merge")
    }
}
