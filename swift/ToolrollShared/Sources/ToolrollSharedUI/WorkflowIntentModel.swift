import Foundation
import Observation
import ToolrollShared

/// An iPhone's quick changes to a saved workflow: each shows at once, is saved one after another, and goes back to what is
/// saved when it is refused. What needs a passkey shows the server's review first, and only the review on screen is signed.
@MainActor @Observable final class WorkflowIntentModel {
    typealias Tap = @MainActor (WorkflowTap, WorkflowEdit) async throws -> WorkflowTapped
    enum Control: Hashable { case when, approval, option, ask }

    /// A change that waits for a passkey, from the tap that asked for it. It is for the workflow as it was at that tap, on
    /// the account and Mac of that tap: whatever moves on since, the person looks again.
    struct Signing: Identifiable {
        enum Stage {
            case loading, review(WorkflowReview), saving(WorkflowReview)
            /// Nothing was signed, or nobody can say. `again`: looking again can help.
            case stopped(String, again: Bool)
        }
        let id = UUID()
        let control: Control
        let label: String
        let input: WorkflowInput
        /// The workflow's own stamp at that tap: the steps of an edit don't carry one.
        fileprivate let stamp: String?
        fileprivate let session: String
        fileprivate(set) var stage = Stage.loading
        /// The review that has been on screen, by its one-time number.
        fileprivate var shown: String?

        var review: WorkflowReview? {
            switch stage { case .review(let review), .saving(let review): review; default: nil }
        }
        var saving: Bool { if case .saving = stage { true } else { false } }
    }

    private(set) var source: WorkflowEdit
    private(set) var signing: Signing?
    /// Shown in place of what is saved while it saves.
    private var flips: [String: String] = [:]
    private(set) var choosing: (control: Control, label: String)?
    private(set) var saved: Control?
    private(set) var problem: (control: Control, said: String)?
    /// What the last change to when it runs, or who merges, came to: it can end an approval given before.
    private(set) var note = ""
    /// What was asked for and saved, how often, and the options that came with the last one.
    private(set) var applied = 0
    private(set) var arrived: Set<String> = []
    /// The options whose last flip wasn't saved, and why: another one's success says nothing about them.
    private(set) var unsaved: [String: String] = [:]
    /// For VoiceOver, and how often something was said: the same words twice are two things that happened.
    private(set) var spoken = "" { didSet { times += 1 } }
    private(set) var times = 0

    @ObservationIgnored private let tap: Tap
    @ObservationIgnored private let preview: WorkflowSheet.Preview
    @ObservationIgnored private let confirm: WorkflowSheet.Confirm
    @ObservationIgnored private let reload: WorkflowSheet.Open?
    /// The account and Mac this phone acts as right now.
    @ObservationIgnored private let session: @MainActor () -> String
    @ObservationIgnored private(set) var last: Task<Void, Never>?

    init(source: WorkflowEdit, tap: @escaping Tap, preview: @escaping WorkflowSheet.Preview, confirm: @escaping WorkflowSheet.Confirm,
         reload: WorkflowSheet.Open?, session: @escaping @MainActor () -> String) {
        (self.source, self.tap, self.preview, self.confirm, self.reload, self.session) = (source, tap, preview, confirm, reload, session)
    }

    var intent: WorkflowIntent? {
        guard var intent = source.intent else { return nil }
        for index in intent.options.indices { if let to = flips[intent.options[index].id] { intent.options[index].value = to } }
        return intent
    }
    var busy: Bool { choosing != nil }

    func flip(_ id: String, to value: String) {
        flips[id] = value
        after(.option, option: id) { [self] in
            guard let from = source.intent?.options.first(where: { $0.id == id })?.value else { return }
            defer { if flips[id] == value { flips[id] = nil } }
            guard from != value else { return }
            keep(try await tap(.flip(id, from: from, to: value, in: source), source))
        }
    }

    static let manual = "When you start it"
    func pause() { choose(.when, Self.manual) { [self] in try await take(.pause(source)) } }
    func waitToMerge() { choose(.approval, "Open PR & wait") { [self] in try await take(.waitToMerge(source)) } }
    func schedule(_ clock: WorkflowClock) { schedule(clock.text, clock.words) }
    func schedule(_ text: String, _ words: String) { ask(.schedule(text), .when, words) }
    func merge() { ask(.merge, .approval, "Auto-merge when green") }
    /// Merging off when something runs after the pull request: that adds as much as it takes away.
    func stopMerging() { ask(.waitToMerge, .approval, source.intent?.approval?.off ?? "") }

    /// After the steps were edited, or someone else changed them.
    func refreshed() { after(nil) { [self] in try await refresh() } }

    private func take(_ change: WorkflowTap) async throws {
        keep(try await tap(change, source))
        note = spoken
        // Saved, whether or not this read answers.
        try? await refresh()
    }

    // MARK: What was asked for

    /// Saves what a proposal says: what only takes away, or moves between reviewed values, at once. Anything else opens its
    /// review first, and is signed there like every other change.
    func apply(_ proposal: WorkflowAdjusted.Proposal) {
        guard signing == nil, choosing == nil else { return }
        if let input = proposal.signed { return sign(input, .ask, "") }
        guard let taps = proposal.taps, !taps.isEmpty else { return }
        choose(.ask, "") { [self] in
            let had = options
            for change in taps { keep(try await tap(change, source)) }
            try? await refresh()
            settled(had)
        }
    }

    private var options: Set<String> { Set(source.intent?.options.map(\.id) ?? []) }

    private func settled(_ had: Set<String>) {
        arrived = options.subtracting(had)
        let names = source.intent?.options.filter { arrived.contains($0.id) }.map(\.label) ?? []
        if !names.isEmpty { spoken = names.joined(separator: ", ") + " added to Options." }
        applied += 1
    }

    /// Its new options have been pointed out.
    func seen() { arrived = [] }

    // MARK: What takes a passkey

    private func ask(_ power: WorkflowPower, _ control: Control, _ label: String) {
        guard signing == nil, choosing == nil else { return }
        sign(WorkflowInput(source, change: power), control, label)
    }

    private func sign(_ input: WorkflowInput, _ control: Control, _ label: String) {
        let asked = Signing(control: control, label: label, input: input, stamp: source.intent?.stamp, session: session())
        signing = asked
        (saved, problem, note) = (nil, nil, "")
        load(asked)
    }

    private func load(_ asked: Signing) {
        last = Task { [last] in
            await last?.value
            guard signing?.id == asked.id else { return }
            do {
                let review = try await preview(asked.input)
                guard signing?.id == asked.id else { return }
                guard stands(asked) else { return movedOn() }
                // Only a review that is all here can be agreed to.
                guard !review.nonce.isEmpty, !review.digest.isEmpty, !review.button.isEmpty, !review.lines.isEmpty else { return stop(Self.partial, again: false) }
                signing?.stage = .review(review)
            } catch {
                guard signing?.id == asked.id else { return }
                refused(error, or: Self.unread)
            }
        }
    }

    /// The review is on screen, whole. Until then there is nothing to confirm.
    func shown(_ review: WorkflowReview) {
        guard signing?.review?.nonce == review.nonce else { return }
        signing?.shown = review.nonce
    }

    /// Signs the change and the review on screen, and no other.
    func confirmShown() {
        guard let asked = signing, case .review(let review) = asked.stage, asked.shown == review.nonce else { return }
        guard stands(asked) else { return movedOn() }
        signing?.stage = .saving(review)
        choosing = (asked.control, asked.label)
        last = Task {
            defer { choosing = nil }
            do {
                let had = options
                let result = try await confirm(asked.input, review)
                signing = nil
                saved = asked.control
                spoken = result.said
                // What changing the steps came to is on the page itself.
                note = asked.input.change == nil ? "" : result.said
                // Saved whether or not this read answers.
                try? await refresh()
                if asked.control == .ask { settled(had) }
            } catch is CancellationError {
                // Face ID was closed: the review is still there.
                if signing?.id == asked.id { signing?.stage = .review(review) }
            } catch { refused(error, or: Self.unconfirmed, again: false) }
        }
    }

    /// A new look, asked for by the person: the workflow as it is now, and a review of its own.
    func lookAgain() {
        guard let old = signing, case .stopped = old.stage else { return }
        signing?.stage = .loading
        last = Task {
            do { try await refresh() } catch {
                if signing?.id == old.id { stop("Couldn’t load the workflow. Check your connection, then look again.") }
                return
            }
            guard signing?.id == old.id else { return }
            if old.input.change == nil, !stands(old) { return movedOn() }
            signing = nil
            if let power = old.input.change { ask(power, old.control, old.label) } else { sign(old.input, old.control, old.label) }
        }
    }

    func cancelSigning() {
        guard let old = signing, !old.saving else { return }
        signing = nil
        // Something moved on, or an answer never came: show what is really saved.
        if case .stopped = old.stage { refreshed() }
    }

    /// The workflow, account and Mac are those of the tap.
    private func stands(_ asked: Signing) -> Bool {
        session() == asked.session && source.project == asked.input.project && source.id == asked.input.id
            && source.revision == asked.input.revision && source.intent?.stamp == asked.stamp && (asked.input.stamp ?? asked.stamp) == asked.stamp
    }

    private static let moved = "Something changed since you tapped. Nothing was saved. Look at it again first."
    private static let askAgain = "This workflow changed since you asked. Check it, then ask again if you still want this."
    private static let partial = "This review can’t be shown in full here. Make this change on your Mac."

    /// Steps drawn for the workflow as it was can't be looked at again: they are asked for again.
    private func movedOn() {
        if signing?.input.change != nil { stop(Self.moved) } else { stop(Self.askAgain, again: false) }
    }

    private func stop(_ said: String, again: Bool = true) {
        signing?.stage = .stopped(said, again: again)
        spoken = said
    }

    /// Sent, and no answer came back. Nothing here may call it unsaved, or offer to send it twice.
    private static let unconfirmed = "Couldn’t confirm it saved. Check the workflow before trying again."
    private static let unread = "Couldn’t load the review. Check your connection, then look again."

    /// `words`: for an error the server didn't give.
    private func refused(_ error: any Error, or words: String, again: Bool = true) {
        if case WorkflowProblem.mac = error { return stop("This change needs a full review on your Mac.", again: false) }
        guard let issue = error as? WorkflowEditError else { return stop(words, again: again) }
        stop(issue.said, again: !issue.onMac)
    }

    private func choose(_ control: Control, _ label: String, _ work: @escaping @MainActor () async throws -> Void) {
        guard choosing == nil, signing == nil else { return }
        choosing = (control, label)
        after(control) { [self] in
            defer { choosing = nil }
            try await work()
        }
    }

    /// One at a time, in the order they were made: each starts from what the one before it saved.
    private func after(_ control: Control?, option: String? = nil, _ work: @escaping @MainActor () async throws -> Void) {
        let before = last
        last = Task {
            await before?.value
            if let option { unsaved[option] = nil } else if control == nil || problem?.control == control { problem = nil }
            saved = nil
            if control != .option { note = "" }
            do {
                try await work()
                saved = control
            } catch is CancellationError {
                // Face ID was closed. What is saved is on screen again, which says it.
            } catch {
                let said = (error as? WorkflowEditError)?.said ?? (control == nil ? "Couldn’t refresh. Check your connection." : Self.unconfirmed)
                if let option {
                    unsaved[option] = said
                    spoken = [source.intent?.options.first { $0.id == option }?.label, said].compactMap { $0 }.joined(separator: ": ")
                } else {
                    problem = (control ?? .when, said)
                    spoken = said
                }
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
