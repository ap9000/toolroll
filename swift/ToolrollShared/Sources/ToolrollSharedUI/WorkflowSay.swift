import Observation
import SwiftUI
import ToolrollShared

/// Saying a step: the words, and where their answer stands. Each app makes one for its workflow sheet, with its own way
/// to the engine and its own microphone. Nothing here changes the workflow. Keep does, in the editor.
@MainActor @Observable public final class WorkflowSay {
    public typealias Ask = @MainActor (WorkflowAsk) async throws -> WorkflowSaid
    public typealias Read = @MainActor (WorkflowAskRead) async throws -> WorkflowSaid

    /// A block to keep, and what it says for the example.
    struct Made: Equatable {
        struct Block: Equatable {
            struct Saved: Equatable {
                let label: String
                let pieces: [WorkflowTextPiece]
            }
            let stage: WorkflowValue
            let sentence: WorkflowSentence
            /// For the example. What the sentence already says whole isn't said again.
            let shown: [WorkflowSaid.Shown]
            /// The settings the example filled in, as they are kept.
            let saved: [Saved]

            init(_ said: WorkflowSaid.Block, _ edit: WorkflowEdit, in draft: WorkflowEdit.Draft) {
                func whole(_ text: String) -> String { edit.plain(text, draft, room: .max).trimmingCharacters(in: .init(charactersIn: ".:; ")) }
                let sentence = edit.sentence(of: said.stage, in: draft)
                stage = said.stage
                self.sentence = sentence
                shown = said.shown.filter { $0.note != nil || $0.path != "instructions" || whole($0.saved ?? $0.text) != sentence.text }
                saved = said.shown.compactMap { one in one.saved.map { .init(label: one.label, pieces: edit.pieces(of: $0, in: draft)) } }
            }
        }
        let blocks: [Block]
        let example: String
        let draft: WorkflowEdit.Draft
    }
    enum Phase: Equatable {
        case writing, thinking
        case made(Made)
        case asks(String, [String])
        case cant(String, [String])
    }

    /// An older Toolroll takes no words.
    public var available = true
    public var words = "" { didSet { if words != oldValue { problem = nil } } }
    var focused = false
    /// Goes up when the box should take the keyboard.
    private(set) var wanted = 0
    private(set) var phase = Phase.writing
    /// What was said last.
    private(set) var said = ""
    private(set) var problem: String?
    /// Someone else saved the workflow meanwhile.
    private(set) var stale: WorkflowEditError?
    /// Where the block goes. Fixed once its words are sent.
    private(set) var spot: WorkflowEdit.Spot?

    @ObservationIgnored private let ask: Ask
    @ObservationIgnored private let read: Read
    @ObservationIgnored private let pause: @MainActor () async -> Void
    @ObservationIgnored let microphone: @MainActor (Binding<String>) -> AnyView
    @ObservationIgnored let listening: @MainActor () -> AnyView
    @ObservationIgnored private let quiet: @MainActor () -> Void
    @ObservationIgnored private var earlier: String?
    @ObservationIgnored private var blocks: [WorkflowSaid.Block] = []
    /// Only the newest turn may answer.
    @ObservationIgnored private var turn = 0
    @ObservationIgnored private var before: (phase: Phase, said: String) = (.writing, "")

    public init(ask: @escaping Ask, read: @escaping Read, pause: @escaping @MainActor () async -> Void = { try? await Task.sleep(for: .seconds(1)) },
                microphone: @escaping @MainActor (Binding<String>) -> AnyView = { _ in AnyView(EmptyView()) },
                listening: @escaping @MainActor () -> AnyView = { AnyView(EmptyView()) }, quiet: @escaping @MainActor () -> Void = {}) {
        self.ask = ask
        self.read = read
        self.pause = pause
        self.microphone = microphone
        self.listening = listening
        self.quiet = quiet
    }

    private var trimmed: String { words.trimmingCharacters(in: .whitespacesAndNewlines) }
    var left: Int { WorkflowAsk.longest - trimmed.utf16.count }
    var canSend: Bool { !trimmed.isEmpty && left >= 0 && phase != .thinking }
    /// Whether the place for the next step is marked in the chain.
    var shows: Bool { phase != .writing || focused || !trimmed.isEmpty }
    /// Something that would be lost on leaving.
    var holds: Bool { phase != .writing || !trimmed.isEmpty }
    var waits: Bool { if case .made = phase { true } else { false } }
    var placeholder: String {
        switch phase {
        case .writing, .cant: "Say the next step"
        case .thinking, .made: "Change something"
        case .asks: "Answer"
        }
    }

    func focus() { wanted += 1 }

    /// `now` is the workflow as it is when the answer comes, not as it was when it was asked.
    func send(at spot: WorkflowEdit.Spot, _ now: @escaping @MainActor () -> (edit: WorkflowEdit, draft: WorkflowEdit.Draft)) {
        guard canSend else { return }
        quiet()
        turn += 1
        let mine = turn, words = trimmed, asked = now()
        before = (phase, said)
        let continues = switch phase { case .made, .asks: true; default: false }
        if !continues { earlier = nil }
        let place = continues ? self.spot ?? spot : spot
        let question = WorkflowAsk(workflow: WorkflowInput(asked.edit, draft: asked.draft), said: words, spot: place, earlier: earlier)
        self.spot = place
        said = words
        self.words = ""
        problem = nil
        phase = .thinking
        Task {
            do {
                var reply = try await ask(question), missed = 0
                while mine == turn, reply.answer == .working {
                    await pause()
                    guard mine == turn else { break }
                    do {
                        reply = try await read(.init(id: reply.id))
                        missed = 0
                    } catch let error as WorkflowEditError { throw error } catch {
                        missed += 1
                        if missed > 20 { throw error }
                    }
                }
                guard mine == turn else {
                    if reply.answer == .working { _ = try? await read(.init(id: reply.id, stop: true)) }
                    return
                }
                let current = now()
                guard current.edit.id == asked.edit.id, current.edit.project == asked.edit.project, current.edit.revision == asked.edit.revision else { return reset() }
                land(reply, current.edit, current.draft)
            } catch {
                guard mine == turn else { return }
                back()
                if let issue = error as? WorkflowEditError {
                    problem = issue.said
                    if issue.path == "revision" { stale = issue }
                    if issue.path == "earlier" { (phase, earlier) = (.writing, nil) }
                } else { problem = "Couldn’t reach Toolroll. Your words are still here." }
            }
        }
    }

    private func land(_ reply: WorkflowSaid, _ edit: WorkflowEdit, _ draft: WorkflowEdit.Draft) {
        earlier = reply.id
        switch reply.answer {
        case .working: back()
        case .blocks(let blocks, let example):
            self.blocks = blocks
            place(edit, draft, example)
        case .question(let asked, let options): phase = .asks(asked, options)
        case .cant(let why, let offers): cant(why, offers)
        }
    }

    private func cant(_ why: String, _ offers: [String] = []) {
        phase = .cant(why, offers)
        if trimmed.isEmpty { words = said }
    }

    /// A block is only shown to keep where it can be kept: in this draft, by the rules of any other block.
    private func place(_ edit: WorkflowEdit, _ draft: WorkflowEdit.Draft, _ example: String) {
        guard let spot else { return reset() }
        switch WorkflowOutline(edit, draft).placing(blocks.map(\.stage), at: spot) {
        case .refused(let why): cant(why)
        case .fits(let placed):
            phase = .made(.init(blocks: blocks.map { .init($0, edit, in: placed) },
                                example: example, draft: placed))
        }
    }

    /// The workflow changed around it.
    func follow(_ edit: WorkflowEdit, _ draft: WorkflowEdit.Draft) {
        if case .made(let made) = phase { place(edit, draft, made.example) }
        else if let spot, phase != .writing, phase != .thinking, !WorkflowOutline(edit, draft).spots.contains(spot) {
            cant("Its place in the workflow is gone. Say it again.")
        }
    }

    /// Ends the turn and puts its words back in the box.
    func stop() {
        guard phase == .thinking else { return }
        turn += 1
        back()
    }

    private func back() {
        let sent = said
        (phase, said) = before
        if trimmed.isEmpty { words = sent }
    }

    /// Lets go of the answer. What is in the box stays.
    func dismiss() {
        turn += 1
        phase = .writing
        said = ""
        earlier = nil
        blocks = []
        problem = nil
        stale = nil
        spot = nil
    }

    /// For another workflow, or none.
    func reset() {
        quiet()
        dismiss()
        words = ""
        focused = false
    }
}
