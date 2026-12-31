import SwiftUI
import ToolrollShared

/// Only the focused list receives unmodified keys. Editing a note or opening a sheet
/// moves focus away. A new question starts without a selection, even after Undo.
public struct QuestionAnswers: View {
    public struct Option: Identifiable, Sendable {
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
    let direct: Bool
    let compact: Bool
    @State private var addingNote = false
    @FocusState private var noteFocused: Bool
    let save: (String) -> Void
    @State private var selected: String?
    @State private var closed = false
    @FocusState private var focused: Bool

    public init(_ options: [Option], note: Binding<String>? = nil, busy: Bool = false, direct: Bool = false, compact: Bool = false, save: @escaping (String) -> Void) {
        self.options = options
        self.note = note
        self.busy = busy
        self.direct = direct
        self.compact = compact
        self.save = save
    }

    public var body: some View {
        if closed {
            Button("Show choices") { closed = false }
        } else {
            let choice = options.first { $0.id == selected }
            Group {
                if compact {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: DesignTokens.spaceSm) { compactChoices }.fixedSize()
                        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) { compactChoices }
                    }
                } else {
                    choices
                }
            }
            .focusable()
            .focused($focused)
            .onAppear { if !compact { focused = true } }
            .onKeyPress(phases: .down) { key in
                guard key.modifiers.intersection([.command, .control, .option, .shift]).isEmpty else { return .ignored }
                if key.key == .escape { selected = nil; closed = !direct; return .handled }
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
            if direct {
                if let note, !compact || addingNote {
                    TextField("Add a note…", text: note,
                              prompt: Text("Add a note…").foregroundColor(.primary.opacity(0.74)), axis: .vertical)
                        .textFieldStyle(.plain)
                        .focused($noteFocused)
                        .onAppear { if compact { noteFocused = true } }
                        .accessibilityIdentifier("question.note")
                        .padding(.horizontal, DesignTokens.spaceLg)
                        .frame(minHeight: compact ? homeTarget : DesignTokens.targetTouch)
                        .background(compact ? DesignTokens.surfaceField : .clear, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field))
                }
            } else {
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

    @ViewBuilder private var compactChoices: some View {
        let onSave = QuestionSaveBox(save)
        Self.compactButtons(options: options, selected: selected, save: onSave)
        if note != nil && !addingNote {
            Button("Add a note") { addingNote = true }
                .buttonStyle(ThemeButtonStyle(.secondary, expand: false))
        }
    }

    nonisolated private static func compactButtons(options: [Option], selected: String?, save: QuestionSaveBox) -> some View {
        let primary = options.first(where: \.recommended)?.id ?? options.first?.id
        return ForEach(options) { option in
            QuestionAnswerButton(option: option, primary: primary, selected: selected, compact: true, save: save)
        }
    }

    private var choices: some View {
        let colors = env.toolrollThemeColors
        let accent = env.colorScheme == .dark && env.toolrollButtonAccent == DesignTokens.tintAction
            ? ToolrollColor.mix(DesignTokens.tintAction, .white, 0.5, in: env) : env.toolrollButtonAccent
        return VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(options.enumerated()), id: \.element.id) { index, option in
                if direct {
                    answerButton(option)
                } else {
                    let isSelected = option.id == selected
                    Button {
                        selected = option.id
                        focused = true
                    } label: {
                        HStack(alignment: .center, spacing: 10) {
                            Text("\(index + 1)")
                                .font(.caption.weight(.bold))
                                .monospacedDigit()
                                .foregroundStyle(isSelected ? DesignTokens.statusOnFill : (option.recommended ? DesignTokens.textDone : .primary))
                                .frame(width: 24, height: 24)
                                .background(
                                    isSelected ? DesignTokens.tintAction : (option.recommended ? DesignTokens.statusDone.opacity(0.16) : Color.primary.opacity(0.08)),
                                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                                )
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(alignment: .firstTextBaseline, spacing: 6) {
                                    Text(verbatim: option.label).font(.subheadline.weight(.semibold))
                                    if option.recommended {
                                        Text("Recommended")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(DesignTokens.textDone)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(DesignTokens.statusDone.opacity(0.14), in: Capsule())
                                            .fixedSize()
                                    }
                                }
                                if !option.detail.isEmpty { Text(verbatim: option.detail).font(.caption).foregroundStyle(.secondary) }
                                if option.irreversible { Text("Can’t be undone").font(.caption.bold()).foregroundStyle(DesignTokens.textNeeds) }
                            }
                            .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 6)
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .font(.system(size: 16, weight: isSelected ? .semibold : .regular))
                                .foregroundStyle(isSelected ? accent : Color.primary.opacity(0.24))
                                .accessibilityHidden(true)
                        }
                        .multilineTextAlignment(.leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .background(
                            isSelected ? accent.opacity(0.11) : colors.surfaceCell,
                            in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 11, style: .continuous)
                                .strokeBorder(
                                    isSelected ? accent.opacity(0.55) : (option.recommended ? DesignTokens.statusDone.opacity(0.35) : Color.primary.opacity(0.09)),
                                    lineWidth: isSelected ? 1.25 : 1
                                )
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
        }
    }

    /// On the task page each choice submits through the same confirmation and passkey flow.
    private func answerButton(_ option: Option) -> some View {
        let primary = options.first(where: \.recommended)?.id ?? options.first?.id
        return QuestionAnswerButton(option: option, primary: primary, selected: selected, compact: compact, save: QuestionSaveBox(save))
    }
}

/// Carries a MainActor-created submit callback across a nonisolated ForEach builder; only invoked on MainActor.
private struct QuestionSaveBox: @unchecked Sendable {
    let run: (String) -> Void
    nonisolated init(_ run: @escaping (String) -> Void) { self.run = run }
}

private struct QuestionAnswerButton: View {
    let option: QuestionAnswers.Option
    let primary: String?
    let selected: String?
    let compact: Bool
    let save: QuestionSaveBox
    @Environment(\.self) private var env

    nonisolated init(option: QuestionAnswers.Option, primary: String?, selected: String?, compact: Bool, save: QuestionSaveBox) {
        self.option = option
        self.primary = primary
        self.selected = selected
        self.compact = compact
        self.save = save
    }

    var body: some View {
        let colors = env.toolrollThemeColors
        let accent = env.colorScheme == .dark && env.toolrollButtonAccent == DesignTokens.tintAction
            ? ToolrollColor.mix(DesignTokens.tintAction, .white, 0.5, in: env) : env.toolrollButtonAccent
        let filled = compact ? option.id == primary : option.recommended
        let pair = colors.buttons.pair(filled ? .primary : .secondary, accent: accent, cell: colors.surfaceCell, in: env)
        Button {
            save.run(option.id)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(verbatim: option.label).font(.headline)
                    if option.recommended {
                        Text("Recommended")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(filled ? pair.text : DesignTokens.textDone)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                (filled ? pair.text.opacity(0.18) : DesignTokens.statusDone.opacity(0.14)),
                                in: Capsule()
                            )
                    }
                    if option.id == selected { Image(systemName: "checkmark") }
                }
                if !option.detail.isEmpty {
                    Text(verbatim: option.detail).font(.subheadline)
                        .foregroundStyle(filled ? pair.text.opacity(0.9) : Color.primary.opacity(0.74))
                }
                if option.irreversible { Text("Can’t be undone").font(.callout.bold()) }
            }
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, compact ? DesignTokens.spaceMd : DesignTokens.spaceLg)
            .padding(.vertical, compact ? DesignTokens.spaceSm : 14)
            .frame(maxWidth: compact ? nil : .infinity, minHeight: compact ? homeTarget : DesignTokens.targetTouch, alignment: .leading)
            .foregroundStyle(filled || compact ? pair.text : Color.primary)
            .background(filled || compact ? pair.fill : env.colorScheme == .dark ? Color.white.opacity(0.1) : colors.surfaceCell,
                        in: RoundedRectangle(cornerRadius: compact ? DesignTokens.Radius.field : DesignTokens.radiusXl, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: compact ? DesignTokens.Radius.field : DesignTokens.radiusXl, style: .continuous)
                    .strokeBorder(
                        filled ? Color.clear : (option.recommended ? DesignTokens.statusDone.opacity(0.35) : Color.primary.opacity(0.10)),
                        lineWidth: 1
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(option.id == selected ? .isSelected : [])
        .accessibilityIdentifier(option.id == primary ? "question.submit" : "question.option.\(option.id)")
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
