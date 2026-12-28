import Observation
import SwiftUI
import ToolrollShared

/// Asking for a change to a saved workflow: the words, and where their answer stands. Nothing here changes the workflow:
/// Apply goes through the page's own quick changes, and what needs the Mac is sent on to it.
@MainActor @Observable public final class WorkflowAdjusting {
    public typealias Ask = @MainActor (WorkflowAdjustAsk) async throws -> WorkflowAdjusted
    public typealias Read = @MainActor (WorkflowAdjustRead) async throws -> WorkflowAdjusted
    enum Phase: Equatable {
        case writing, thinking
        case asks(String, [String])
        case cant(String)
        case proposal(WorkflowAdjusted.Proposal)
        case sent(String)
    }

    public var words = "" { didSet { if words != oldValue { problem = nil } } }
    private(set) var phase = Phase.writing
    /// What was said last.
    private(set) var said = ""
    private(set) var problem: String?
    /// Being sent on to the Mac.
    private(set) var sending = false

    @ObservationIgnored private let ask: Ask
    @ObservationIgnored private let read: Read
    @ObservationIgnored private let pause: @MainActor () async -> Void
    @ObservationIgnored let microphone: @MainActor (Binding<String>) -> AnyView
    @ObservationIgnored let listening: @MainActor () -> AnyView
    @ObservationIgnored private let quiet: @MainActor () -> Void
    @ObservationIgnored private var earlier: String?
    /// What was sent came from the box, and goes back there if it comes to nothing.
    @ObservationIgnored private var typed = true
    /// Only the newest turn may answer.
    @ObservationIgnored private var turn = 0
    @ObservationIgnored private(set) var last: Task<Void, Never>?

    public init(ask: @escaping Ask, read: @escaping Read, pause: @escaping @MainActor () async -> Void = { try? await Task.sleep(for: .seconds(1)) },
                microphone: @escaping @MainActor (Binding<String>) -> AnyView = { _ in AnyView(EmptyView()) },
                listening: @escaping @MainActor () -> AnyView = { AnyView(EmptyView()) }, quiet: @escaping @MainActor () -> Void = {}) {
        (self.ask, self.read, self.pause, self.microphone, self.listening, self.quiet) = (ask, read, pause, microphone, listening, quiet)
    }

    private var trimmed: String { words.trimmingCharacters(in: .whitespacesAndNewlines) }
    var left: Int { WorkflowAsk.longest - trimmed.utf16.count }
    private var free: Bool { phase != .thinking && !sending }
    var canSend: Bool { !trimmed.isEmpty && left >= 0 && free }
    /// Whether leaving loses something: words, or an answer nobody acted on.
    var holds: Bool {
        if !trimmed.isEmpty || sending { return true }
        switch phase { case .thinking, .asks, .proposal: return true; case .writing, .cant, .sent: return false }
    }
    var placeholder: String {
        switch phase {
        case .asks: "Answer"
        case .proposal: "Adjust this change…"
        default: "Ask agent to adjust…"
        }
    }

    /// `answer`: a button in place of the box. What is being typed there stays.
    func send(_ edit: WorkflowEdit, answer: String? = nil) {
        guard answer == nil ? canSend : free else { return }
        quiet()
        turn += 1
        let mine = turn, words = answer ?? trimmed, before = (phase, said)
        // An answer that ended it isn't something to go on from.
        switch phase { case .asks, .proposal: break; default: earlier = nil }
        let question = WorkflowAdjustAsk(edit, said: words, earlier: earlier)
        typed = answer == nil
        if typed { self.words = "" }
        (said, problem, phase) = (words, nil, .thinking)
        last = Task {
            do {
                var reply = try await ask(question), missed = 0
                while mine == turn, reply.answer == .working {
                    await pause()
                    guard mine == turn else { break }
                    do { (reply, missed) = (try await read(.init(id: reply.id)), 0) }
                    catch let error as WorkflowEditError { throw error }
                    catch {
                        missed += 1
                        if missed > 20 { throw error }
                    }
                }
                guard mine == turn else {
                    _ = try? await read(.init(id: reply.id, act: .stop))
                    return
                }
                earlier = reply.id
                switch reply.answer {
                case .working: break
                case .question(let asked, let options): phase = .asks(asked, options)
                case .cant(let why):
                    phase = .cant(why)
                    putBack(words)
                case .proposal(let proposal): phase = .proposal(proposal)
                case .sent(let said): phase = .sent(said)
                }
            } catch {
                guard mine == turn else { return }
                (phase, said) = before
                putBack(words)
                let issue = error as? WorkflowEditError
                problem = issue?.said ?? "Couldn’t reach Toolroll. Your words are still here."
                if issue?.path == "earlier" { (phase, earlier) = (.writing, nil) }
            }
        }
    }

    private func putBack(_ words: String) { if typed, trimmed.isEmpty { self.words = words } }

    /// Ends the turn and puts its words back in the box.
    func stop() {
        guard phase == .thinking else { return }
        let words = said
        dismiss()
        putBack(words)
    }

    func sendToMac() {
        guard case .proposal(let proposal) = phase, proposal.needsMac, let id = earlier, !sending else { return }
        (sending, problem) = (true, nil)
        let mine = turn
        last = Task {
            defer { sending = false }
            do {
                let reply = try await read(.init(id: id, act: .send))
                guard mine == turn else { return }
                if case .sent(let said) = reply.answer { phase = .sent(said) }
            } catch {
                guard mine == turn else { return }
                problem = (error as? WorkflowEditError)?.said ?? "Couldn’t reach Toolroll. Try again."
            }
        }
    }

    /// Lets go of the answer. What is in the box stays.
    func dismiss() {
        turn += 1
        (phase, said, problem, earlier) = (.writing, "", nil, nil)
    }

    /// The microphone goes off. What it heard stays.
    func hush() { quiet() }

    /// Nobody is looking: nothing records and nothing is worked out. The words, and an answer that came, wait.
    func rest() {
        quiet()
        stop()
    }

    public func reset() {
        quiet()
        dismiss()
        words = ""
    }
}

/// Nothing asked for outlives its page, and nothing records where nobody can see it.
struct WorkflowAskEnds: ViewModifier {
    let ask: WorkflowAdjusting?
    /// Another sheet lies over the page.
    let covered: Bool
    @Environment(\.scenePhase) private var scene

    func body(content: Content) -> some View {
        content
            .onDisappear { ask?.reset() }
            .onChange(of: covered) { if covered { ask?.hush() } }
            .onChange(of: scene) { if scene == .background { ask?.rest() } }
    }
}
