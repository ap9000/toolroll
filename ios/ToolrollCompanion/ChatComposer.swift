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
    @Environment(\.colorScheme) private var colorScheme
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
            .composerFill()
            .animation(interactionSpring, value: attachments.isEmpty)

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
                .background(Circle().fill(colorScheme == .dark
                    ? (ToolrollTheme.isSystemTheme ? ToolrollTheme.surface : ToolrollTheme.paper)
                    : ToolrollTheme.raised))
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

extension View {
    func composerFill() -> some View {
        modifier(ComposerFill())
    }

    func composerBar<Bar: View>(surface: Color? = nil, @ViewBuilder _ bar: @escaping () -> Bar) -> some View {
        modifier(ComposerBar(surface: surface, bar: bar))
    }

    func softTopScrollEdge(_ surface: Color? = nil) -> some View {
        modifier(SoftTopScrollEdge(surface: surface))
    }

    func composerDock() -> some View {
        frame(maxWidth: 680)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .background(ToolrollTheme.paper)
    }
}

// The parent owns the draft and the action. Only an explicitly opened editor takes focus.
struct InlineComposer: View {
    @Binding var text: String
    let prompt: String
    let action: String
    var label: String?
    var identifier: String?
    var fieldIdentifier: String?
    var busy = false
    var enabled = true
    var cancel: (() -> Void)?
    let submit: () -> Void
    @FocusState private var focused: Bool
    @Environment(\.verticalSizeClass) private var size
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let stacked = typeSize.isAccessibilitySize && cancel != nil
        let layout = stacked ? AnyLayout(VStackLayout(spacing: 0)) : AnyLayout(HStackLayout(alignment: .bottom, spacing: 0))
        layout {
            if !stacked, let cancel { cancelButton(cancel) }
            TextField(prompt, text: $text, axis: .vertical)
                .textFieldStyle(.plain)
                .lineLimit(1...(size == .compact || stacked ? 2 : 5))
                .focused($focused)
                .padding(.vertical, 11)
                .padding(.leading, stacked || cancel == nil ? 16 : 0)
                .accessibilityLabel(label ?? prompt)
                .accessibilityIdentifier(fieldIdentifier ?? identifier.map { "\($0).input" } ?? (label ?? prompt))
            HStack(spacing: 0) {
                if stacked, let cancel {
                    cancelButton(cancel)
                    Spacer()
                }
                Button(action: submit) {
                    Group {
                        if busy {
                            ProgressView()
                        } else if cancel == nil {
                            Image(systemName: "arrow.up.circle.fill").font(.title)
                        } else {
                            Text(action).font(.callout.weight(.semibold)).lineLimit(1)
                        }
                    }
                    .padding(.horizontal, 10)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .layoutPriority(1)
                .disabled(!enabled)
                .keyboardShortcut(focused ? KeyboardShortcut(.return, modifiers: .command) : nil)
                .accessibilityLabel(action)
                .accessibilityIdentifier(identifier.map { "\($0).submit" } ?? action)
            }
            .fixedSize(horizontal: !stacked, vertical: true)
        }
        .buttonStyle(.borderless)
        .disabled(busy)
        .composerFill()
        .onAppear { if cancel != nil { focused = true } }
    }

    private func cancelButton(_ cancel: @escaping () -> Void) -> some View {
        Button(action: cancel) {
            Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .accessibilityLabel("Cancel")
        .foregroundStyle(.secondary)
        .keyboardShortcut(.cancelAction)
    }
}

private struct ComposerFill: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 22, style: .continuous)
        if colorScheme == .dark {
            if ToolrollTheme.isSystemTheme {
                // System fills are translucent. Composite on a grouped cell, never the moving rows.
                content
                    .background(ToolrollTheme.raised, in: shape)
                    .background(ToolrollTheme.surface, in: shape)
            } else {
                content
                    .background(ToolrollTheme.subtleFill, in: shape)
            }
        } else {
            // Light mode: pure grouped cell fill with a subtle floating shadow reads clearly on grouped paper.
            content
                .background(ToolrollTheme.surface, in: shape)
                .shadow(color: .black.opacity(0.08), radius: 12, y: 3)
        }
    }
}

private struct ComposerBar<Bar: View>: ViewModifier {
    let surface: Color?
    @ViewBuilder let bar: () -> Bar
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @State private var barHeight: CGFloat = 0

    func body(content: Content) -> some View {
        let surface = self.surface ?? ToolrollTheme.paper
        content.safeAreaInset(edge: .bottom, spacing: 0) {
            bar()
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { barHeight = $0 }
                .background(alignment: .bottom) {
                    if barHeight > 1 {
                        if opaque {
                            surface.ignoresSafeArea(edges: .bottom)
                        } else {
                            VStack(spacing: 0) {
                                LinearGradient(
                                    stops: [
                                        .init(color: surface.opacity(0), location: 0),
                                        .init(color: surface.opacity(0.72), location: 0.5),
                                        .init(color: surface, location: 1),
                                    ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                                .frame(height: 24)
                                surface
                            }
                            .padding(.top, -14)
                            .ignoresSafeArea(edges: .bottom)
                            .allowsHitTesting(false)
                        }
                    }
                }
        }
    }
}

private struct SoftTopScrollEdge: ViewModifier {
    let surface: Color?
    @Environment(\.accessibilityReduceTransparency) private var opaque

    func body(content: Content) -> some View {
        let surface = self.surface ?? ToolrollTheme.paper
        content.overlay(alignment: .top) {
            VStack(spacing: 0) {
                Color.clear
                    .frame(height: 1)
                    .background(surface.ignoresSafeArea(edges: .top))
                if !opaque {
                    LinearGradient(
                        stops: [
                            .init(color: surface, location: 0),
                            .init(color: surface.opacity(0.72), location: 0.45),
                            .init(color: surface.opacity(0), location: 1),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 20)
                }
            }
            .allowsHitTesting(false)
        }
    }
}
