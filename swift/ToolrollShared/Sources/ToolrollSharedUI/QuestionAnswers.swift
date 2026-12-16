import SwiftUI
import ToolrollShared

/// Only the focused list receives unmodified keys. Editing a note or opening a sheet
/// moves focus away. A new question starts without a selection, even after Undo.
public struct QuestionAnswers: View {
    public struct Option: Identifiable {
        public let id: String
        let label: String
        let detail: String
        let recommended: Bool
        let irreversible: Bool
        let open: Bool

        public init(_ id: String, _ label: String, _ detail: String, recommended: Bool, irreversible: Bool, open: Bool = false) {
            self.id = id
            self.label = label
            self.detail = detail
            self.recommended = recommended
            self.irreversible = irreversible
            self.open = open
        }
    }

    let options: [Option]
    let note: Binding<String>?
    let busy: Bool
    let save: (String) -> Void
    @State private var selected: String?
    @State private var closed = false
    @FocusState private var focused: Bool

    public init(_ options: [Option], note: Binding<String>? = nil, busy: Bool = false, save: @escaping (String) -> Void) {
        self.options = options
        self.note = note
        self.busy = busy
        self.save = save
    }

    public var body: some View {
        if closed {
            Button("Show choices") { closed = false }
        } else {
            let choice = options.first { $0.id == selected }
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(options.enumerated()), id: \.element.id) { index, option in
                    Button {
                        selected = option.id
                        focused = true
                    } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("\(index + 1).").monospacedDigit().foregroundStyle(.secondary)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: option.label).font(.headline)
                                if option.recommended { Text("Recommended").font(.caption) }
                                if !option.detail.isEmpty { Text(verbatim: option.detail).font(.callout).foregroundStyle(.secondary) }
                                if option.irreversible { Text("Can’t be undone").font(.callout.bold()) }
                            }
                            .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                            if option.id == selected { Image(systemName: "checkmark").foregroundStyle(.tint) }
                        }
                        .multilineTextAlignment(.leading)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(option.id == selected ? .isSelected : [])
                }
            }
            .focusable()
            .focused($focused)
            .onAppear { focused = true }
            .onKeyPress(phases: .down) { key in
                guard key.modifiers.intersection([.command, .control, .option, .shift]).isEmpty else { return .ignored }
                if key.key == .escape { closed = true; return .handled }
                if let digit = Int(key.characters), (1...9).contains(digit), digit <= options.count {
                    selected = options[digit - 1].id
                    return .handled
                }
                if key.key == .space || key.key == .return {
                    if let choice { save(choice.id) }
                    return .handled
                }
                return .ignored
            }
            if let note {
                TextField("Add context for the agent…", text: note, axis: .vertical)
                    .lineLimit(2...5)
                    .textFieldStyle(.roundedBorder)
            }
            Button(choice?.open == true ? "Open question" : choice?.irreversible == true ? "Review answer" : "Save & next") {
                if let choice { save(choice.id) }
            }
            .buttonStyle(ThemeButtonStyle(busy: busy))
            .disabled(choice == nil)
            .accessibilityIdentifier("question.submit")
        }
    }
}

public struct DeckAnswers: View {
    let card: DecideCard
    let open: () -> Void
    let choose: (DecideChoice) -> Void

    public init(card: DecideCard, open: @escaping () -> Void, choose: @escaping (DecideChoice) -> Void) {
        self.card = card
        self.open = open
        self.choose = choose
    }

    private func allowed(_ choice: DecideChoice) -> Bool {
        choice.swipeAllowed && !choice.destructive && choice.requiresAuth == "none" && choice.opensPrompt == "none"
    }

    public var body: some View {
        let choices = ([card.mainChoice].compactMap { $0 } + card.otherChoices).filter { $0.actKind == "answer-decision" }
        QuestionAnswers(choices.map {
            .init($0.id, $0.label, $0.consequence ?? "", recommended: $0 == card.mainChoice,
                  irreversible: $0.destructive, open: !allowed($0))
        }) { id in
            guard let choice = choices.first(where: { $0.id == id }), allowed(choice) else { open(); return }
            choose(choice)
        }
        .id(card.id)
    }
}
