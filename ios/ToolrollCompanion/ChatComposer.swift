import SwiftUI
import UIKit
import ToolrollCompanionCore

/// Where an attachment comes from (the composer's + menu).
enum ChatAttachSource {
    case library
    case camera
    case files
    case paste
}

/// A filled, rounded composer: an attach + on the left, files waiting above the text with their upload progress, grows to
/// six lines, shows a counter near the limit, and sends with the arrow inside it. Dictation is the keyboard's own
/// microphone; the app asks for no microphone access.
struct ChatComposer: View {
    @Binding var text: String
    let canSend: Bool
    /// Shown under the field when Send is off (offline drafts, chat off on the Mac).
    let caption: String?
    let placeholder: String
    var attachments: [ComposerAttachment] = []
    /// The Mac takes attachments (chat.attach.v1).
    var canAttach = false
    var photosLeft = ChatLimits.maxImages
    var filesLeft = ChatLimits.maxFiles
    var onAttach: (ChatAttachSource) -> Void = { _ in }
    var onRemoveAttachment: (UUID) -> Void = { _ in }
    var onRetryAttachment: (UUID) -> Void = { _ in }
    let onSend: () -> Void
    @State private var voice = VoiceInputController()
    @FocusState private var focused: Bool
    @ScaledMetric(relativeTo: .body) private var arrowSize: CGFloat = 32

    private var count: Int { text.trimmingCharacters(in: .whitespacesAndNewlines).count }
    private var over: Bool { count > ChatLimits.maxCharacters }
    private var uploading: Bool { attachments.contains { $0.uploaded == nil } }
    private var sendable: Bool { canSend && (count > 0 || !attachments.isEmpty) && !over && !uploading }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            VoiceListeningBanner(controller: voice)
            VStack(alignment: .leading, spacing: 0) {
                if !attachments.isEmpty {
                    ComposerAttachmentTray(attachments: attachments, onRemove: onRemoveAttachment, onRetry: onRetryAttachment)
                }
                HStack(alignment: .bottom, spacing: 4) {
                    if canAttach { attachMenu }
                    TextField(placeholder, text: $text, axis: .vertical)
                        .lineLimit(1...6)
                        .font(.body)
                        .foregroundStyle(ToolrollTheme.ink)
                        .focused($focused)
                        .padding(.leading, canAttach ? 0 : 16)
                        .padding(.vertical, 11)
                        .accessibilityLabel("Message")
                        .accessibilityHint(caption ?? "")
                    VoiceInputButton(controller: voice, text: $text)
                    Button(action: send) {
                        Group {
                            if uploading && canSend {
                                ProgressView().controlSize(.small).tint(ToolrollTheme.muted)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: min(arrowSize, 56) * 0.47, weight: .bold))
                                    .foregroundStyle(sendable ? ToolrollTheme.onInk : ToolrollTheme.muted)
                            }
                        }
                        .frame(width: min(arrowSize, 56), height: min(arrowSize, 56))
                        .background(Circle().fill(sendable ? ToolrollTheme.ink : ToolrollTheme.disabledFill))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!sendable)
                    // ⌘↵ sends from a hardware keyboard (iPad, or an iPhone with one): a deliberate keypress, like a tap,
                    // and only while typing in this composer (never from another screen, never on an approval).
                    .keyboardShortcut(focused ? KeyboardShortcut(.return, modifiers: .command) : nil)
                    .hoverEffect(.highlight)
                    .padding(.trailing, 2)
                    .accessibilityLabel(uploading ? "Send, waiting for attachments to upload" : "Send")
                }
            }
            .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .animation(.snappy(duration: 0.22), value: attachments.isEmpty)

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
        .onDisappear {
            if voice.isListening { voice.stop() }
        }
    }

    private var attachMenu: some View {
        Menu {
            Button { onAttach(.library) } label: { Label("Photo Library", systemImage: "photo.on.rectangle") }
                .disabled(photosLeft == 0)
            if CameraPicker.available {
                Button { onAttach(.camera) } label: { Label("Take Photo", systemImage: "camera") }
                    .disabled(photosLeft == 0)
            }
            Button { onAttach(.files) } label: { Label("Files", systemImage: "folder") }
                .disabled(filesLeft == 0)
            if UIPasteboard.general.hasImages {
                Button { onAttach(.paste) } label: { Label("Paste Image", systemImage: "doc.on.clipboard") }
                    .disabled(photosLeft == 0)
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .frame(width: 32, height: 32)
                .background(Circle().fill(ToolrollTheme.surface))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .padding(.leading, 4)
        .accessibilityLabel("Attach")
        .accessibilityHint("Photos, a photo from the camera, or a file")
    }

    private func send() {
        guard sendable else { return }
        if voice.isListening { voice.stop() }
        onSend()
    }
}
