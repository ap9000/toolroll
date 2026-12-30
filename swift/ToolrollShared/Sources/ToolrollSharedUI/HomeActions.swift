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
            }, note: $note, direct: true, compact: true) { id in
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
