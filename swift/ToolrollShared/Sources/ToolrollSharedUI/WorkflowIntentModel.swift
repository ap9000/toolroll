import Observation
import ToolrollShared

/// An iPhone's quick changes to a saved workflow: each shows at once, is saved one after another, and goes back to what is
/// saved when it is refused. What needs a passkey goes through the same review and confirmation as any other save.
@MainActor @Observable final class WorkflowIntentModel {
    typealias Tap = @MainActor (WorkflowTap, WorkflowEdit) async throws -> WorkflowTapped
    enum Control: Hashable { case when, approval, option }

    private(set) var source: WorkflowEdit
    /// Shown in place of what is saved while it saves.
    private var flips: [String: String] = [:]
    private(set) var choosing: (control: Control, label: String)?
    private(set) var saved: Control?
    private(set) var problem: (control: Control, said: String)?
    /// What the last change to when it runs, or who merges, came to: it can end an approval given before.
    private(set) var note = ""
    /// Said once, for VoiceOver.
    private(set) var spoken = ""

    @ObservationIgnored private let tap: Tap
    @ObservationIgnored private let preview: WorkflowSheet.Preview
    @ObservationIgnored private let confirm: WorkflowSheet.Confirm
    @ObservationIgnored private let reload: WorkflowSheet.Open?
    @ObservationIgnored private(set) var last: Task<Void, Never>?

    init(source: WorkflowEdit, tap: @escaping Tap, preview: @escaping WorkflowSheet.Preview, confirm: @escaping WorkflowSheet.Confirm, reload: WorkflowSheet.Open?) {
        (self.source, self.tap, self.preview, self.confirm, self.reload) = (source, tap, preview, confirm, reload)
    }

    var intent: WorkflowIntent? {
        guard var intent = source.intent else { return nil }
        for index in intent.options.indices { if let to = flips[intent.options[index].id] { intent.options[index].value = to } }
        return intent
    }
    var busy: Bool { choosing != nil }

    func flip(_ id: String, to value: String) {
        flips[id] = value
        after(.option) { [self] in
            guard let from = source.intent?.options.first(where: { $0.id == id })?.value else { return }
            defer { if flips[id] == value { flips[id] = nil } }
            guard from != value else { return }
            keep(try await tap(.flip(id, from: from, to: value, in: source), source))
        }
    }

    func pause() { choose(.when, "When you start it") { [self] in try await take(.pause(source)) } }
    func waitToMerge() { choose(.approval, "Open PR & wait") { [self] in try await take(.waitToMerge(source)) } }
    func schedule(_ clock: WorkflowClock) { schedule(clock.text, clock.words) }
    func schedule(_ text: String, _ words: String) { sign(.schedule(text), .when, words) }
    func merge() { sign(.merge, .approval, "Auto-merge when green") }

    /// After the steps were edited, or someone else changed them.
    func refreshed() { after(nil) { [self] in try await refresh() } }

    private func take(_ change: WorkflowTap) async throws {
        keep(try await tap(change, source))
        note = spoken
        try await refresh()
    }

    private func sign(_ power: WorkflowPower, _ control: Control, _ label: String) {
        choose(control, label) { [self] in
            let input = WorkflowInput(source, change: power), review = try await preview(input)
            spoken = try await confirm(input, review).said
            try await refresh()
        }
    }

    private func choose(_ control: Control, _ label: String, _ work: @escaping @MainActor () async throws -> Void) {
        guard choosing == nil else { return }
        choosing = (control, label)
        after(control) { [self] in
            defer { choosing = nil }
            try await work()
        }
    }

    /// One at a time, in the order they were made: each starts from what the one before it saved.
    private func after(_ control: Control?, _ work: @escaping @MainActor () async throws -> Void) {
        let before = last
        last = Task {
            await before?.value
            if problem != nil, problem?.control == control || control == nil { problem = nil }
            saved = nil
            if control != .option { note = "" }
            do {
                try await work()
                saved = control
            } catch is CancellationError {
                // Face ID was closed. What is saved is on screen again, which says it.
            } catch {
                let issue = error as? WorkflowEditError
                problem = (control ?? .when, issue?.said ?? "Couldn’t save. Check your connection and try again.")
                spoken = problem?.said ?? ""
                // Someone else's change, or an answer that never came: show what is really saved.
                try? await refresh()
            }
        }
    }

    private func keep(_ answer: WorkflowTapped) {
        spoken = answer.said
        if let intent = answer.intent { source = source.with(intent, revision: answer.revision) }
    }

    private func refresh() async throws {
        guard let reload else { return }
        let latest = try await reload(source.project, source.id)
        guard latest.project == source.project, latest.id == source.id else { throw WorkflowProblem.unavailable }
        source = latest
    }
}
