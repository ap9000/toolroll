import SwiftUI
import ToolrollShared

extension ThemeColors {
    /// A block standing on the window itself. On Mac a cell is the window's own white, so it takes the field's fill.
    var stepBlock: Color {
        #if os(macOS)
        surfaceField
        #else
        surfaceCell
        #endif
    }
}

/// The options Claude wrote for this card, each readable without picking one. Nothing is picked for the person.
public struct ABVisualPickerCard: View {
    public let payload: SkillABPickerPayload
    public let sessionRevision: Int
    public let onAction: (SkillStepAction) -> Void

    @Environment(\.toolrollThemeColors) private var colors

    public init(payload: SkillABPickerPayload, sessionRevision: Int, onAction: @escaping (SkillStepAction) -> Void) {
        self.payload = payload
        self.sessionRevision = sessionRevision
        self.onAction = onAction
    }

    private var chosen: SkillABOption? {
        payload.options.first { $0.id == payload.selectedOptionId }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: payload.title)
                    .font(DesignTokens.typeTitle2)
                    .foregroundStyle(DesignTokens.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                Text(verbatim: payload.prompt)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(DesignTokens.textSecondary)
            }
            .fixedSize(horizontal: false, vertical: true)

            ForEach(payload.options) { row($0) }

            if payload.locked {
                if let chosen {
                    Label("You chose \(chosen.badge)", systemImage: "checkmark.circle.fill")
                        .font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.statusDone)
                }
            } else {
                Button(chosen.map { "Continue with \($0.badge)" } ?? "Choose an option") {
                    guard let chosen else { return }
                    onAction(.selectOption(expectedRevision: sessionRevision, optionId: chosen.id, lockAndContinue: true))
                }
                .buttonStyle(ThemeButtonStyle(compact: false, expand: false))
                .disabled(chosen == nil)
                .accessibilityIdentifier("skill.abPicker.confirm")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("skill.primitive.abPicker")
    }

    private func row(_ option: SkillABOption) -> some View {
        let picked = option.id == payload.selectedOptionId
        return Button {
            guard !picked else { return }
            onAction(.selectOption(expectedRevision: sessionRevision, optionId: option.id, lockAndContinue: false))
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                Image(systemName: picked ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(picked ? DesignTokens.tintAction : DesignTokens.textSecondary)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                    Text(verbatim: option.recommended == true ? "\(option.badge) · Recommended" : option.badge)
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(DesignTokens.textSecondary)
                    Text(verbatim: option.title)
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(DesignTokens.textPrimary)
                    Text(verbatim: option.summary)
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(DesignTokens.textSecondary)
                    ForEach(option.pros, id: \.self) { reason($0, symbol: "plus", said: "For") }
                    ForEach(option.cons, id: \.self) { reason($0, symbol: "minus", said: "Against") }
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(DesignTokens.spaceMd)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(colors.stepBlock, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(payload.locked)
        .accessibilityAddTraits(picked ? .isSelected : [])
        .accessibilityIdentifier("skill.option.\(option.id)")
    }

    private func reason(_ text: String, symbol: String, said: String) -> some View {
        Label { Text(verbatim: text) } icon: { Image(systemName: symbol).accessibilityLabel(said) }
            .font(DesignTokens.typeFootnote)
            .foregroundStyle(DesignTokens.textPrimary)
    }
}
