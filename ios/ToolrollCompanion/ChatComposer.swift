import SwiftUI
import ToolrollCompanionCore

/// A filled, rounded composer: grows to six lines, shows a counter near the limit, and sends with the arrow inside it.
/// Dictation is the keyboard's own microphone; the app asks for no microphone access.
struct ChatComposer: View {
    @Binding var text: String
    let canSend: Bool
    /// Shown under the field when Send is off (offline drafts, chat off on the Mac).
    let caption: String?
    let placeholder: String
    let onSend: () -> Void
    @FocusState private var focused: Bool
    @ScaledMetric(relativeTo: .body) private var arrowSize: CGFloat = 32

    private var count: Int { text.trimmingCharacters(in: .whitespacesAndNewlines).count }
    private var over: Bool { count > ChatLimits.maxCharacters }
    private var sendable: Bool { canSend && count > 0 && !over }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 8) {
                TextField(placeholder, text: $text, axis: .vertical)
                    .lineLimit(1...6)
                    .font(.body)
                    .foregroundStyle(ToolrollTheme.ink)
                    .focused($focused)
                    .padding(.leading, 16)
                    .padding(.vertical, 11)
                    .accessibilityLabel("Message")
                    .accessibilityHint(caption ?? "")
                Button(action: send) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: min(arrowSize, 56) * 0.47, weight: .bold))
                        .foregroundStyle(sendable ? ToolrollTheme.onInk : ToolrollTheme.muted)
                        .frame(width: min(arrowSize, 56), height: min(arrowSize, 56))
                        .background(Circle().fill(sendable ? ToolrollTheme.ink : ToolrollTheme.disabledFill))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!sendable)
                .padding(.trailing, 2)
                .padding(.bottom, 0)
                .accessibilityLabel("Send")
            }
            .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 22, style: .continuous))

            if count > ChatLimits.counterFrom || caption != nil {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if let caption {
                        Text(caption)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                    if count > ChatLimits.counterFrom {
                        Text("\(count.formatted()) / \(ChatLimits.maxCharacters.formatted())")
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(over ? ToolrollTheme.danger : ToolrollTheme.muted)
                            .accessibilityLabel(over
                                ? "\(count - ChatLimits.maxCharacters) characters over the limit"
                                : "\(ChatLimits.maxCharacters - count) characters left")
                    }
                }
                .padding(.horizontal, 6)
            }
        }
    }

    private func send() {
        guard sendable else { return }
        onSend()
    }
}
