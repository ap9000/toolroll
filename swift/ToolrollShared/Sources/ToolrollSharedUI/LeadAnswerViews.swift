import SwiftUI
import ToolrollShared

private typealias D = DesignTokens

/// The person's answer in place of one the Lead gave. One change at a time, in the chat and on the task.
@MainActor @Observable
final class LeadAnswers {
    struct Draft: Identifiable {
        let id: Int
        let sent: LeadSent
        var call: CrewCall
        var text = ""
    }

    var draft: Draft?
    private(set) var sending = false
    private(set) var failure: String?
    /// The agent had finished, so the new answer can only go back with the result: what to put in that note.
    private(set) var finished: String?
    private(set) var allowed = false
    @ObservationIgnored private var acts: LeadAnswerActs?

    func open(_ acts: LeadAnswerActs, allowed: Bool) {
        self.acts = acts
        self.allowed = allowed
    }

    func change(_ card: LeadSentCard) {
        var call = CrewCall("answer", write: true)
        call.params.card = card.id
        failure = nil
        finished = nil
        draft = Draft(id: card.id, sent: card.sent, call: call)
    }

    /// Words changed after a failed send are a new answer.
    func edited() {
        guard failure != nil else { return }
        failure = nil
        draft?.call.params.idempotencyKey = UUID().uuidString.lowercased()
    }

    var tooLong: Bool { (draft?.text.utf16.count ?? 0) > 1_500 }

    var canSend: Bool {
        guard allowed, !sending, finished == nil, !tooLong, let draft else { return false }
        return !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func send() async {
        guard canSend, let acts, let current = draft, let key = current.call.params.idempotencyKey else { return }
        var call = current.call
        call.params.answer = current.text
        sending = true
        failure = nil
        defer { sending = false }
        do {
            let receipt = try await acts.send(call)
            guard draft?.call.params.idempotencyKey == key else { return }
            if let said = receipt.said { failure = said; return }
            if receipt.finished == true, let note = receipt.sendBack { finished = note } else { draft = nil }
            await acts.changed()
        } catch {
            guard draft?.call.params.idempotencyKey == key else { return }
            failure = (error as? LocalizedError)?.errorDescription ?? "Couldn’t confirm it was sent."
        }
    }

    func back(_ task: String, _ note: String) {
        guard allowed, !sending else { return }
        draft = nil
        acts?.back(task, note)
    }
}

/// What the page that shows the answers can do for them.
public struct LeadAnswerActs {
    let send: @MainActor (CrewCall) async throws -> CrewResult
    let back: @MainActor (String, String) -> Void
    let changed: @MainActor () async -> Void

    /// `back` opens the task's own Send back with this note in it.
    public init(send: @escaping @MainActor (CrewCall) async throws -> CrewResult, back: @escaping @MainActor (String, String) -> Void,
                changed: @escaping @MainActor () async -> Void) {
        self.send = send
        self.back = back
        self.changed = changed
    }
}

public extension View {
    /// Lets the Lead's answers on this page be changed. `key` names the page and account the acts belong to.
    func leadAnswers(key: String, allowed: Bool, _ acts: LeadAnswerActs) -> some View {
        modifier(LeadAnswerHost(key: key, allowed: allowed, acts: acts))
    }
}

private struct LeadAnswerHost: ViewModifier {
    let key: String
    let allowed: Bool
    let acts: LeadAnswerActs
    @State private var answers = LeadAnswers()

    func body(content: Content) -> some View {
        content
            .environment(answers)
            .onChange(of: "\(key)-\(allowed)", initial: true) { answers.open(acts, allowed: allowed) }
            .onChange(of: key) { answers.draft = nil }
            .sheet(item: $answers.draft) { LeadAnswerSheet(answers: answers, sent: $0.sent) }
    }
}

/// A question the Lead answered from what the person had settled: the question, the answer, and where it comes from. It asks
/// for nothing, so nothing on it is marked as waiting.
struct LeadAnswerRow: View {
    let card: LeadSentCard
    let answer: LeadSentAnswer
    let open: ((String) -> Void)?
    @State private var shown = false
    @Environment(LeadAnswers.self) private var answers: LeadAnswers?
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.toolrollThemeColors) private var colors

    private var sent: LeadSent { card.sent }
    private var title: String { answer.was == nil ? "Answered by the Lead" : "Answer changed" }
    private var allowed: Bool { answers?.allowed == true }

    var body: some View {
        VStack(alignment: .leading, spacing: D.spaceSm) {
            Button {
                withAnimation(reduced ? nil : .easeOut(duration: D.motionFast)) { shown.toggle() }
            } label: { summary }
                .buttonStyle(.plain)
                .accessibilityLabel([title, sent.status, "\(sent.name) asked: \(answer.asked)", "Answer: \(sent.text)"].joined(separator: ", "))
                .accessibilityValue(shown ? "Expanded" : "Collapsed")
                .accessibilityIdentifier("lead.answer.\(card.id)")
            source
            if answer.sendBack != nil {
                Text("\(sent.name) finished before your change.")
                    .font(D.typeFootnote).foregroundStyle(D.textPrimary).fixedSize(horizontal: false, vertical: true)
            }
            actions
        }
        .padding(.horizontal, D.spaceLg)
        .padding(.vertical, D.spaceMd)
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(iOS)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: D.radiusCard, style: .continuous))
        #else
        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: D.radiusCard, style: .continuous))
        #endif
        .overlay(
            RoundedRectangle(cornerRadius: D.radiusCard, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: D.spaceXs) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: D.spaceSm) {
                    name.fixedSize()
                    Spacer(minLength: D.spaceSm)
                    state.fixedSize()
                }
                VStack(alignment: .leading, spacing: D.spaceXs) { name; state }
            }
            words("\(sent.name) asked: \(answer.asked)", lines: 2).foregroundStyle(D.textSecondaryOpaque)
            words(sent.text, lines: 3).foregroundStyle(D.textPrimary)
        }
        .frame(maxWidth: .infinity, minHeight: D.targetTouch, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func words(_ text: String, lines: Int) -> some View {
        Text(verbatim: text).font(D.typeCallout).lineLimit(shown ? nil : lines).multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var name: some View {
        HStack(spacing: D.spaceSm) {
            CrewFace(id: sent.provider.isEmpty ? "agent" : sent.provider, size: D.spaceXl)
            Text(verbatim: title).font(D.typeCallout.weight(.semibold)).foregroundStyle(D.textPrimary)
        }
    }

    private var state: some View {
        Text(verbatim: sent.status).font(D.typeFootnote).foregroundStyle(D.textSecondaryOpaque).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var source: some View {
        Group {
            if let was = answer.was {
                Text("Replaced the Lead’s answer: \(Text(verbatim: was).strikethrough())")
                    .accessibilityLabel("Replaced the Lead’s answer: \(was)")
            } else {
                Text(verbatim: "From: \(answer.from)")
            }
        }
        .font(D.typeFootnote).foregroundStyle(D.textSecondaryOpaque)
        .lineLimit(shown ? nil : 2).fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("lead.answer.from.\(card.id)")
    }

    private var changes: Bool { allowed && answer.change == true }
    private var returns: Bool { allowed && answer.sendBack != nil }

    @ViewBuilder private var actions: some View {
        if changes || returns || open != nil {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: D.spaceSm) { buttons }.fixedSize()
                VStack(alignment: .leading, spacing: D.spaceSm) { buttons }
            }
            #if os(iOS)
            .buttonStyle(.plain)
            #endif
        }
    }

    private func action(_ title: String, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Text(verbatim: title)
                #if os(iOS)
                .font(D.typeCallout.weight(.semibold))
                .foregroundStyle(D.tintAction)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minWidth: D.targetTouch, minHeight: D.targetTouch, alignment: .leading)
                .contentShape(Rectangle())
                #endif
        }
    }

    @ViewBuilder private var buttons: some View {
        if changes {
            action("Change") { answers?.change(card) }.accessibilityIdentifier("lead.answer.change.\(card.id)")
        }
        if returns, let note = answer.sendBack {
            action("Send back") { answers?.back(sent.task, note) }.accessibilityIdentifier("lead.answer.back.\(card.id)")
        }
        if let open {
            action("Open \(sent.name)") { open(sent.task) }.accessibilityIdentifier("lead.sent.open.\(card.id)")
        }
    }
}

private struct LeadAnswerSheet: View {
    @Bindable var answers: LeadAnswers
    let sent: LeadSent
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool

    private var text: Binding<String> {
        Binding(get: { answers.draft?.text ?? "" }, set: { answers.draft?.text = $0; answers.edited() })
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: D.spaceMd) {
                    if answers.finished == nil { editor } else { finished }
                    if !answers.allowed {
                        Text("You can’t send from this page right now.").font(D.typeFootnote)
                    }
                }
                .padding(D.spaceLg)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .navigationTitle(answers.finished == nil ? "Your answer" : "\(sent.name) had finished")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(answers.finished == nil ? "Cancel" : "Not now") { dismiss() }.disabled(answers.sending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if let note = answers.finished {
                        Button("Send back") { answers.back(sent.task, note) }.disabled(!answers.allowed || answers.sending).accessibilityIdentifier("lead.answer.back")
                    } else {
                        Button("Send") { Task { await answers.send() } }
                            .disabled(!answers.canSend)
                            .accessibilityIdentifier("lead.answer.send")
                    }
                }
            }
        }
        .task { focused = true }
        .interactiveDismissDisabled(answers.sending)
        #if os(macOS)
        .frame(width: 420, height: 260)
        #else
        .presentationDetents([.medium, .large])
        #endif
    }

    @ViewBuilder private var editor: some View {
        Text(verbatim: "\(sent.name) asked: \(sent.answer?.asked ?? "")").font(D.typeCallout).foregroundStyle(D.textSecondaryOpaque)
            .fixedSize(horizontal: false, vertical: true)
        Text(verbatim: "The Lead answered: \(sent.text)").font(D.typeCallout).foregroundStyle(D.textSecondaryOpaque)
            .fixedSize(horizontal: false, vertical: true)
        TextField("Your answer", text: text, axis: .vertical)
            .textFieldStyle(.plain)
            .font(D.typeBody)
            .lineLimit(3...8)
            .focused($focused)
            .disabled(answers.sending)
            .accessibilityIdentifier("lead.answer.input")
            .padding(D.spaceMd)
            .background(D.surfaceField, in: RoundedRectangle(cornerRadius: D.radiusCard))
        if answers.tooLong { Text("Shorten your answer to 1,500 characters.").font(D.typeFootnote) }
        if let failure = answers.failure {
            Text(verbatim: failure).font(D.typeFootnote).foregroundStyle(D.textPrimary).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("lead.answer.failure")
        }
    }

    private var finished: some View {
        Text("Your answer is saved. Send the result back for \(sent.name) to use it.")
            .font(D.typeBody).foregroundStyle(D.textPrimary).fixedSize(horizontal: false, vertical: true)
    }
}
