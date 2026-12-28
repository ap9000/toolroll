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
        #expect(open.brief == "Every Monday at 9:00, this looks into it, builds the change, asks a person to decide and opens a pull request. Waits for you to merge, with Depth set to Quick.")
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
    var taps: [WorkflowTap] = [], reviews: [WorkflowInput] = []
    let edit: WorkflowEdit
    init() throws {
        edit = try WorkflowEdit.example("returns")
        intent = try #require(edit.intent)
    }
    lazy var model = WorkflowIntentModel(source: edit, tap: { [unowned self] tap, _ in
        taps.append(tap)
        if let refuses { throw refuses }
        if let index = intent.options.firstIndex(where: { $0.id == tap.option }) { intent.options[index].value = tap.to ?? "" }
        return WorkflowTapped(said: "Saved.", revision: 1, intent: intent)
    }, preview: { [unowned self] input in
        reviews.append(input)
        return .example(input)
    }, confirm: { [unowned self] input, _ in
        if let refuses { throw refuses }
        return .example(input)
    }, reload: { [unowned self] _, _ in edit.with(intent, revision: 1) })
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
        #expect(mac.model.problem?.said == "Someone else changed this option." && mac.model.problem?.control == .option)
        mac.refuses = nil
        mac.model.flip("photos", to: "off")
        await mac.model.last?.value
        #expect(mac.model.problem == nil && mac.shown == ["off", "brief"])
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

    @Test func aScheduleIsReviewedAndConfirmedAndClosingFaceIDChangesNothing() async throws {
        let mac = try Saving()
        mac.refuses = CancellationError()
        mac.model.schedule(WorkflowClock(days: .weekly, hour: 9, minute: 0, zone: "Europe/London"))
        #expect(mac.model.choosing?.label == "Every Monday at 9:00" && mac.model.busy)
        mac.model.merge()
        await mac.model.last?.value
        #expect(mac.reviews.map(\.change) == [.schedule("weekly:1:09:00@Europe/London")], "one at a time")
        #expect(mac.taps.isEmpty, "a schedule is never sent as a tap")
        #expect(!mac.model.busy && mac.model.problem == nil && mac.model.saved == nil)
    }
}
