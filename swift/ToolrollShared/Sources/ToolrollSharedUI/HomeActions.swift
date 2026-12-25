import SwiftUI
import ToolrollShared

/// Use the question from task steps. The shorter inbox preview can omit irreversible choices.
public struct HomeReply: View {
    private let question: StepQuestion
    private let send: (StepQuestion.Option, String) -> Void
    @State private var note = ""
    @State private var pending: StepQuestion.Option?

    public init(_ question: StepQuestion, send: @escaping (StepQuestion.Option, String) -> Void) {
        self.question = question
        self.send = send
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !question.recap.isEmpty && question.recap != question.text {
                Text(verbatim: question.recap).font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            QuestionAnswers(question.options.map {
                .init($0.id, $0.label, $0.consequence, recommended: $0.recommended, irreversible: !$0.reversible)
            }, note: $note) { id in
                guard let option = question.options.first(where: { $0.id == id }) else { return }
                if option.reversible { send(option, note) } else { pending = option }
            }
        }
        .alert("This can’t be undone", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }), presenting: pending) { option in
            Button("Send answer", role: .destructive) { send(option, note) }
            Button("Cancel", role: .cancel) {}
        } message: { option in
            Text(verbatim: [option.label, option.consequence, note].filter { !$0.isEmpty }.joined(separator: "\n"))
        }
    }
}

/// These are the rows bound to the version the approval action will submit.
public struct HomePlanTerms: View {
    private let version: String
    private let rows: [ApprovalTerm]
    private let usual: [ApprovalTerm]

    public init(version: String, rows: [ApprovalTerm], usual: [ApprovalTerm] = []) {
        self.version = version
        self.rows = rows
        self.usual = usual
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            lines(rows)
            DisclosureGroup("Version \(version.prefix(12))\(usual.isEmpty ? "" : " and settings")") {
                VStack(alignment: .leading, spacing: 8) {
                    lines(usual)
                    Text(verbatim: version).font(.footnote.monospaced()).textSelection(.enabled)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func lines(_ terms: [ApprovalTerm]) -> some View {
        ForEach(Array(terms.enumerated()), id: \.offset) { _, term in
            VStack(alignment: .leading, spacing: 4) {
                if !term.label.isEmpty { Text(verbatim: term.label).font(.subheadline.bold()) }
                Text(verbatim: term.words).font(.callout).textSelection(.enabled)
            }
            .accessibilityElement(children: .combine)
        }
    }
}
