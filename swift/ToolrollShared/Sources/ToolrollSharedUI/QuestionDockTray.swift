import SwiftUI
import ToolrollShared

/// Collapsible question selection tray designed to dock directly above a chat composer
/// (or stand alone in a task dock). Selecting a radio option highlights it; the caller's
/// primary Confirm / Send / Next button commits the chosen option (or typed custom reply).
public struct QuestionDockTray: View {
    public struct Option: Identifiable, Equatable, Sendable {
        public let id: String
        public let label: String
        public let detail: String
        public let recommended: Bool
        public let irreversible: Bool

        public init(
            _ id: String,
            label: String,
            detail: String = "",
            recommended: Bool = false,
            irreversible: Bool = false
        ) {
            self.id = id
            self.label = label
            self.detail = detail
            self.recommended = recommended
            self.irreversible = irreversible
        }
    }

    let questionID: String
    let header: String
    let stepLabel: String?
    let prompt: String
    let context: String?
    let options: [Option]
    let dockedToComposer: Bool
    @Binding var selectedID: String?
    @Binding var expanded: Bool
    let busy: Bool
    let enabled: Bool
    let onDecideForMe: (() -> Void)?

    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    public init(
        id: String,
        header: String = "Question",
        stepLabel: String? = nil,
        prompt: String,
        context: String? = nil,
        options: [Option],
        dockedToComposer: Bool = true,
        selectedID: Binding<String?>,
        expanded: Binding<Bool>,
        busy: Bool = false,
        enabled: Bool = true,
        onDecideForMe: (() -> Void)? = nil
    ) {
        self.questionID = id
        self.header = header
        self.stepLabel = stepLabel
        self.prompt = prompt
        self.context = context
        self.options = options
        self.dockedToComposer = dockedToComposer
        self._selectedID = selectedID
        self._expanded = expanded
        self.busy = busy
        self.enabled = enabled
        self.onDecideForMe = onDecideForMe
    }

    private var trayShape: UnevenRoundedRectangle {
        let top = DesignTokens.Radius.field
        let bottom: CGFloat = dockedToComposer ? 0 : top
        return UnevenRoundedRectangle(
            topLeadingRadius: top,
            bottomLeadingRadius: bottom,
            bottomTrailingRadius: bottom,
            topTrailingRadius: top,
            style: .continuous
        )
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if expanded {
                expandedHeader
                Rectangle()
                    .fill(DesignTokens.separator)
                    .frame(height: 0.5)
                expandedBody
            } else {
                collapsedBar
            }
        }
        .padding(.bottom, dockedToComposer ? 12 : 0)
        .background(colors.surfaceCell, in: trayShape)
        .overlay(trayShape.strokeBorder(DesignTokens.separator, lineWidth: 0.5))
        .clipShape(trayShape)
        .padding(.horizontal, dockedToComposer ? 8 : 0)
        .animation(reduceMotion ? nil : .spring(duration: 0.24, bounce: 0.08), value: expanded)
        .animation(reduceMotion ? nil : .easeOut(duration: DesignTokens.motionFast), value: selectedID)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.question")
    }

    // MARK: - Collapsed peek bar

    private var collapsedBar: some View {
        Button {
            expanded = true
        } label: {
            HStack(spacing: 8) {
                Circle()
                    .fill(DesignTokens.statusNeeds)
                    .frame(width: 6, height: 6)
                    .accessibilityHidden(true)
                HStack(spacing: 5) {
                    Text(verbatim: header)
                        .font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .fixedSize()
                    Text("·")
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(DesignTokens.textTertiary)
                        .accessibilityHidden(true)
                    Text(verbatim: prompt)
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(DesignTokens.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Spacer(minLength: 8)
                if let stepLabel {
                    Text(verbatim: stepLabel)
                        .font(DesignTokens.typeCaption.monospacedDigit().weight(.medium))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .fixedSize()
                }
                Image(systemName: "chevron.up")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(DesignTokens.textTertiary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 42)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(header): \(prompt)")
        .accessibilityHint("Expands answer choices")
        .accessibilityIdentifier("question.tray.toggle")
    }

    // MARK: - Expanded header

    private var expandedHeader: some View {
        HStack(spacing: 8) {
            Button {
                expanded = false
            } label: {
                HStack(spacing: 7) {
                    Circle()
                        .fill(DesignTokens.statusNeeds)
                        .frame(width: 6, height: 6)
                        .accessibilityHidden(true)
                    Text(verbatim: header)
                        .font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.textSecondary)
                }
                .frame(minHeight: 40, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Collapse \(header)")

            Spacer(minLength: 8)

            if let onDecideForMe {
                Button("Decide for me", action: onDecideForMe)
                    .buttonStyle(.plain)
                    .font(DesignTokens.typeCaption.weight(.semibold))
                    .foregroundStyle(DesignTokens.tintAction)
                    .disabled(!enabled || busy)
                    .accessibilityIdentifier("skill.question.decideForMe")
            }

            Button {
                expanded = false
            } label: {
                HStack(spacing: 6) {
                    if let stepLabel {
                        Text(verbatim: stepLabel)
                            .font(DesignTokens.typeCaption.monospacedDigit().weight(.medium))
                            .foregroundStyle(DesignTokens.textSecondary)
                    }
                    Image(systemName: "chevron.down")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(DesignTokens.textTertiary)
                }
                .frame(minWidth: 44, minHeight: 40, alignment: .trailing)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Collapse question")
            .accessibilityIdentifier("question.tray.toggle")
        }
        .padding(.horizontal, 14)
    }

    // MARK: - Expanded body

    private var expandedBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: prompt)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(DesignTokens.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                if let context, !context.isEmpty, context != prompt {
                    Text(verbatim: context)
                        .font(DesignTokens.typeCaption)
                        .foregroundStyle(DesignTokens.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 11)
            .padding(.bottom, 10)

            if options.count > 4 {
                ScrollView {
                    optionsList
                }
                .frame(maxHeight: 230)
            } else {
                optionsList
            }
        }
    }

    private var optionsList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(options.indices), id: \.self) { index in
                optionRow(options[index], index: index)
                if index + 1 < options.count {
                    Rectangle()
                        .fill(DesignTokens.separator)
                        .frame(height: 0.5)
                        .padding(.leading, 44)
                }
            }
        }
        .padding(.bottom, 4)
    }

    private func optionRow(_ option: Option, index: Int) -> some View {
        let isSelected = selectedID == option.id
        return Button {
            guard enabled, !busy else { return }
            selectedID = option.id
        } label: {
            HStack(alignment: .top, spacing: 11) {
                ZStack {
                    if isSelected {
                        Circle()
                            .fill(DesignTokens.tintAction)
                            .frame(width: 19, height: 19)
                        Circle()
                            .fill(DesignTokens.statusOnFill)
                            .frame(width: 7, height: 7)
                    } else {
                        Circle()
                            .strokeBorder(
                                option.recommended ? DesignTokens.tintAction : DesignTokens.textTertiary,
                                lineWidth: option.recommended ? 1.5 : 1.25
                            )
                            .frame(width: 19, height: 19)
                    }
                }
                .padding(.top, 2)
                .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(verbatim: option.label)
                            .font(.subheadline.weight(isSelected || option.recommended ? .semibold : .medium))
                            .foregroundStyle(DesignTokens.textPrimary)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                        if option.recommended {
                            Text("Recommended")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(DesignTokens.tintAction)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(DesignTokens.tintAction.opacity(0.14), in: Capsule())
                        }
                    }
                    if !option.detail.isEmpty {
                        Text(verbatim: option.detail)
                            .font(DesignTokens.typeCaption)
                            .foregroundStyle(DesignTokens.textSecondary)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if option.irreversible {
                        Text("Cannot be undone")
                            .font(DesignTokens.typeCaption.weight(.medium))
                            .foregroundStyle(DesignTokens.textFailed)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if !dynamicTypeSize.isAccessibilitySize {
                    Text(verbatim: keycapText(for: index))
                        .font(.system(.caption2, design: .monospaced).weight(.semibold))
                        .foregroundStyle(isSelected ? DesignTokens.tintAction : DesignTokens.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(
                            isSelected ? DesignTokens.tintAction.opacity(0.12) : colors.surfaceField,
                            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(isSelected ? DesignTokens.tintAction.opacity(0.35) : DesignTokens.separator, lineWidth: 0.5)
                        )
                        .padding(.top, 1)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(minHeight: 44, alignment: .leading)
            .background(isSelected ? DesignTokens.tintAction.opacity(0.08) : .clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled || busy)
        #if os(iOS)
        .sensoryFeedback(.selection, trigger: isSelected)
        #endif
        .accessibilityLabel(optionAccessibilityLabel(option))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("question.option.\(option.id)")
    }

    private func keycapText(for index: Int) -> String {
        #if os(macOS)
        return "⌥\(index + 1)"
        #else
        return "\(index + 1)"
        #endif
    }

    private func optionAccessibilityLabel(_ option: Option) -> String {
        var parts = [option.label]
        if option.recommended { parts.append("Recommended") }
        if !option.detail.isEmpty { parts.append(option.detail) }
        if option.irreversible { parts.append("Cannot be undone") }
        return parts.joined(separator: ", ")
    }
}
