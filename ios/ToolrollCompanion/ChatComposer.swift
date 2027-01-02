import enum ToolrollShared.MarkdownComposerPlanner
import enum ToolrollShared.SecretText
import enum ToolrollShared.SendSetup
import SwiftUI
import UIKit
import ToolrollCompanionCore
import ToolrollSharedUI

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
    let placeholder: String
    var attachments: [ComposerAttachment] = []
    /// The Mac takes attachments (chat.attach.v1).
    var canAttach = false
    var photosLeft = ChatLimits.maxImages
    var filesLeft = ChatLimits.maxFiles
    var onAttach: (ChatAttachSource) -> Void = { _ in }
    var onRemoveAttachment: (UUID) -> Void = { _ in }
    var onRetryAttachment: (UUID) -> Void = { _ in }
    var onStop: (() -> Void)?
    /// Stop stands beside Send (the Lead chat) instead of taking its place while nothing is written.
    var stopBesideSend = false
    var stopping = false
    var canStop = true
    /// The Mac kept the message back because it holds a key: said in the box, with the key marked.
    var question: ChatSecrets.Question?
    var questionBusy = false
    var onSaveKey: () -> Void = {}
    var onSendAnyway: () -> Void = {}
    var focusRequest = 0
    var focusChanged: (Bool) -> Void = { _ in }
    var setupThread: String?
    var everyone: (() -> Void)?
    var onSetup: ((SendSetup) -> Void)?
    /// Allows tapping Send (or showing a labeled Confirm/Next pill) to commit a selected option in a docked tray.
    var canSubmitSelection = false
    var selectionSendLabel: String? = nil
    let onSend: () -> Void
    @State private var plan: SendSetup?
    @State private var voice = VoiceInputController()
    @State private var focused = false
    @State private var composing = false
    @Environment(\.toolrollThemeColors) private var colors
    @ScaledMetric(relativeTo: .body) private var arrowSize: CGFloat = 32

    private var count: Int { text.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count }
    private var over: Bool { count > ChatLimits.maxCharacters }
    private var uploading: Bool { attachments.contains { $0.uploaded == nil } }
    private var sendable: Bool { !composing && canSend && question == nil && (count > 0 || !attachments.isEmpty || canSubmitSelection) && !over && !uploading }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            VoiceListeningBanner(controller: voice)
            VStack(alignment: .leading, spacing: 0) {
                if !attachments.isEmpty {
                    ComposerAttachmentTray(attachments: attachments, onRemove: onRemoveAttachment, onRetry: onRetryAttachment)
                }
                if let question {
                    PastedSecretView(question: question, busy: questionBusy, save: onSaveKey, send: onSendAnyway)
                        .disabled(!canSend)
                        .foregroundStyle(ToolrollTheme.ink)
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                }
                // Keep the same field mounted while the recipient changes so the keyboard stays up.
                if setupThread != nil { messageField.padding(.horizontal, DesignTokens.spaceMd) }
                HStack(alignment: .bottom, spacing: 4) {
                    if canAttach {
                        ComposerAttachMenu(photosLeft: photosLeft, filesLeft: filesLeft, onAttach: onAttach)
                    }
                    if let everyone {
                        Menu {
                            Button("Message only the Lead", action: everyone)
                        } label: {
                            ViewThatFits(in: .horizontal) {
                                Label("Everyone", systemImage: "person.2").font(.subheadline).fixedSize()
                                Image(systemName: "person.2")
                            }
                            .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch)
                        }
                        .accessibilityLabel("Send to everyone")
                        .accessibilityIdentifier("composer.everyone")
                        Spacer(minLength: 0)
                    } else if onSetup != nil {
                        PlanAndCrewMenu(plan: $plan)
                        Spacer(minLength: 0)
                    } else if setupThread != nil {
                        Spacer(minLength: 0)
                    } else { messageField }
                    VoiceInputButton(controller: voice, text: $text)
                    if let onStop, stopBesideSend || (count == 0 && attachments.isEmpty) { stopButton(onStop) }
                    if stopBesideSend || onStop == nil || count > 0 || !attachments.isEmpty {
                        SetupSendButton(
                            uploading ? "Send, waiting for attachments to upload" : onStop == nil ? "Send" : "Queue message",
                            // ⌘↵ sends from a hardware keyboard (iPad, or an iPhone with one): a deliberate keypress, like a tap,
                            // and only while typing in this composer (never from another screen, never on an approval).
                            shortcut: focused ? KeyboardShortcut(.return, modifiers: .command) : nil,
                            send: send,
                            choose: onSetup.map { action in { choice in
                                guard sendable else { return }
                                if voice.isListening { voice.stop() }
                                focused = false
                                action(choice)
                            } }
                        ) {
                            if let label = selectionSendLabel, count == 0 && attachments.isEmpty {
                                Text(label)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(DesignTokens.statusOnFill)
                                    .padding(.horizontal, 14)
                                    .frame(minHeight: 34)
                                    .background(DesignTokens.tintAction, in: Capsule())
                                    .frame(minHeight: DesignTokens.targetTouch)
                                    .opacity(sendable ? 1 : 0.4)
                            } else {
                                ComposerSendIcon(busy: uploading && canSend)
                            }
                        }
                        .buttonStyle(.plain)
                        .disabled(!sendable)
                        .hoverEffect(.highlight)
                        .padding(.trailing, 2)
                        .accessibilityIdentifier(selectionSendLabel != nil ? "question.submit" : "composer.send")
                    }
                }
            }
            .composerFill()
            .accessibilityElement(children: .contain).accessibilityIdentifier("composer.box")
            #if DEBUG
            .background {
                if ProcessInfo.processInfo.arguments.contains("--sample-chat-keyboard") { ChatKeyboardProbe(composer: true) }
            }
            #endif

            if count > ChatLimits.counterFrom {
                let amount = abs(count - ChatLimits.maxCharacters)
                let characters = amount == 1 ? "1 character" : "\(amount) characters"
                Text(over ? "Remove \(characters)" : "\(characters) left")
                    .accessibilityLabel(over ? "\(characters) over the limit" : "\(characters) left")
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(over ? ToolrollTheme.danger : ToolrollTheme.muted)
                    .padding(.horizontal, 6)
            }
        }
        .onChange(of: setupThread) { plan = nil }
        .onChange(of: text.isEmpty) { if text.isEmpty { plan = nil } }
        .onChange(of: onSetup == nil) { if onSetup == nil { plan = nil } }
        .onChange(of: focusRequest) { _, _ in focused = true }
        .onChange(of: focused) { _, value in focusChanged(value) }
        .onDisappear {
            if voice.isListening { voice.stop() }
        }
    }

    private var messageField: some View {
        let promptText = everyone == nil ? placeholder : "Message…"
        return MarkdownField(text: $text, focused: $focused, composing: $composing, placeholder: promptText,
                             pasteImage: canAttach ? { onAttach(.paste) } : nil, markingSecret: question != nil)
            .accessibilityLabel(placeholder.hasPrefix("Message") ? placeholder : "Message")
            .accessibilityIdentifier("Message")
            .markingKey(question?.mark)
            .padding(.leading, canAttach ? 0 : DesignTokens.spaceLg)
            .padding(.vertical, 11)
            .frame(minHeight: DesignTokens.targetTouch)
            .contentShape(Rectangle())
            .simultaneousGesture(TapGesture().onEnded { focused = true })
    }

    private func stopButton(_ onStop: @escaping () -> Void) -> some View {
        let active = canStop || stopping
        // Beside Send it is the quieter of the two, filled like Attach.
        let ink = stopBesideSend ? ToolrollTheme.ink : ToolrollTheme.onInk
        let fill = stopBesideSend ? colors.surfaceWindow : ToolrollTheme.ink
        return Button(action: onStop) {
            Image(systemName: "stop.fill")
                .font(.system(size: min(arrowSize, 56) * 0.43))
                .opacity(stopping ? 0 : 1)
                .overlay { if stopping { ProgressView().tint(ink) } }
                .foregroundStyle(active ? ink : ToolrollTheme.muted)
                .frame(width: min(arrowSize, 56), height: min(arrowSize, 56))
                .background(Circle().fill(active ? fill : colors.surfaceRaised))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.trailing, stopBesideSend ? 0 : 2)
        .accessibilityLabel(stopping ? "Stopping" : "Stop")
        .disabled(stopping || !canStop)
        .keyboardShortcut(.cancelAction)
    }

    private func send() {
        guard sendable else { return }
        if voice.isListening { voice.stop() }
        focused = false
        if let plan, let onSetup { onSetup(plan) } else { onSend() }
    }
}

/// Keep one UIKit editor through SwiftUI updates so marked text, the caret and undo stay with the draft.
private struct MarkdownField: UIViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    @Binding var composing: Bool
    let placeholder: String
    let pasteImage: (() -> Void)?
    let markingSecret: Bool
    @Environment(\.isEnabled) private var enabled

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> Editor {
        let view = Editor()
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textContainer.lineFragmentPadding = 0
        view.textContainerInset = .zero
        view.smartDashesType = .no
        view.smartQuotesType = .no
        view.delegate = context.coordinator
        let inspect = UITapGestureRecognizer(target: view, action: #selector(Editor.inspect(_:)))
        inspect.cancelsTouchesInView = false
        inspect.delegate = context.coordinator
        view.addGestureRecognizer(inspect)
        view.prompt.textColor = UIColor(DesignTokens.textSecondaryOpaque)
        view.prompt.adjustsFontForContentSizeCategory = true
        view.prompt.font = view.font
        view.prompt.isAccessibilityElement = false
        view.addSubview(view.prompt)
        return view
    }

    func updateUIView(_ view: Editor, context: Context) {
        context.coordinator.owner = self
        view.isEditable = enabled
        view.pasteImage = pasteImage
        view.prompt.text = placeholder
        view.textColor = UIColor(ToolrollTheme.ink)
        if view.markedTextRange == nil, view.message != text || (markingSecret && view.text != text) {
            view.text = text
            view.invalidateMeasurement()
            view.accessibilityCustomActions = nil
            view.undoManager?.removeAllActions(withTarget: view)
        }
        view.prompt.isHidden = !view.text.isEmpty
        if focused != view.isFirstResponder {
            Task { @MainActor [weak view, weak coordinator = context.coordinator] in
                guard let view, view.window != nil, let coordinator, view.delegate === coordinator else { return }
                if coordinator.owner.focused {
                    if view.isEditable && !view.isFirstResponder { view.becomeFirstResponder() }
                } else if view.isFirstResponder {
                    view.resignFirstResponder()
                }
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: Editor, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0 else { return nil }
        return uiView.measure(width)
    }

    final class Coordinator: NSObject, UITextViewDelegate, UIGestureRecognizerDelegate {
        var owner: MarkdownField
        init(_ owner: MarkdownField) { self.owner = owner }
        func textViewDidBeginEditing(_ view: UITextView) { owner.focused = true }
        func textViewDidEndEditing(_ view: UITextView) {
            owner.focused = false
            textViewDidChange(view)
        }
        func textViewDidChange(_ view: UITextView) {
            (view as? Editor)?.invalidateMeasurement()
            (view as? Editor)?.prompt.isHidden = !view.text.isEmpty
            owner.composing = view.markedTextRange != nil
            let message = (view as? Editor)?.message ?? view.text ?? ""
            if message == view.text { view.accessibilityCustomActions = nil }
            if !owner.composing && owner.text != message { owner.text = message }
            view.invalidateIntrinsicContentSize()
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }
    }

    final class Snippet: NSTextAttachment {
        let original: String

        init(_ text: String) {
            original = text
            super.init(data: nil, ofType: nil)
        }

        required init?(coder: NSCoder) { nil }
    }

    final class Editor: UITextView {
        let prompt = UILabel()
        var pasteImage: (() -> Void)?
        private var pasting = false
        private var revision = 0
        private var measured: (width: CGFloat, font: UIFont, revision: Int, height: CGFloat)?

        func invalidateMeasurement() { revision &+= 1 }

        func measure(_ width: CGFloat) -> CGSize? {
            guard let font else { return nil }
            if let measured, measured.width == width, measured.font == font, measured.revision == revision {
                return CGSize(width: width, height: measured.height)
            }
            let cap = ceil(font.lineHeight * 6)
            let height: CGFloat
            if let manager = textLayoutManager {
                var bottom: CGFloat = 0
                if textContainer.size.width != width { textContainer.size.width = width }
                manager.enumerateTextLayoutFragments(from: manager.documentRange.location,
                    options: [.ensuresLayout, .ensuresExtraLineFragment]) { fragment in
                    bottom = max(bottom, fragment.layoutFragmentFrame.maxY)
                    return bottom < cap
                }
                height = bottom
            } else {
                height = sizeThatFits(CGSize(width: width, height: cap)).height
            }
            let result = max(ceil(font.lineHeight), min(ceil(height), cap))
            measured = (width, font, revision, result)
            return CGSize(width: width, height: result)
        }

        var message: String {
            guard text.contains("\u{FFFC}") else { return text }
            return expanded(textStorage)
        }

        private func expanded(_ content: NSAttributedString) -> String {
            let full = NSMutableString(string: content.string)
            content.enumerateAttribute(.attachment, in: NSRange(location: 0, length: content.length), options: .reverse) { value, range, _ in
                if let snippet = value as? Snippet { full.replaceCharacters(in: range, with: snippet.original) }
            }
            return full as String
        }

        @objc func inspect(_ gesture: UITapGestureRecognizer) {
            guard text.contains("\u{FFFC}"), let range = characterRange(at: gesture.location(in: self)) else { return }
            let index = offset(from: beginningOfDocument, to: range.start)
            guard index >= 0, index < textStorage.length,
                  textStorage.attribute(.attachment, at: index, effectiveRange: nil) is Snippet else { return }
            expandSnippets()
        }

        func expandSnippets() {
            let full = message
            guard full != text else { return }
            accessibilityCustomActions = nil
            text = full
            delegate?.textViewDidChange?(self)
        }

        private func insertSnippet(_ pasted: String) -> Bool {
            let contents = NSMutableAttributedString(attributedString: attributedText)
            contents.replaceCharacters(in: selectedRange, with: NSAttributedString(string: pasted))
            let draft = expanded(contents)
            guard !SecretText.mayHoldKey(draft), let image = UIImage(systemName: "doc.text") else { return false }
            let chip = UIButton(type: .system)
            var config = UIButton.Configuration.tinted()
            config.image = image
            config.imagePadding = 6
            config.title = "Pasted text"
            config.cornerStyle = .capsule
            chip.configuration = config
            chip.sizeToFit()
            chip.frame.size.height = max(44, chip.frame.height)
            guard chip.frame.width <= bounds.width else { return false }
            chip.layoutIfNeeded()
            let snippet = Snippet(pasted)
            snippet.image = UIGraphicsImageRenderer(size: chip.bounds.size).image { chip.layer.render(in: $0.cgContext) }
            snippet.accessibilityLabel = "Show pasted text"
            let attributes = typingAttributes
            super.insertAttributedText(NSAttributedString(attachment: snippet))
            typingAttributes = attributes
            if message != draft { text = draft }
            accessibilityCustomActions = [UIAccessibilityCustomAction(name: "Show pasted text") { [weak self] _ in
                self?.expandSnippets()
                return true
            }]
            delegate?.textViewDidChange?(self)
            return true
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            prompt.frame = CGRect(x: 0, y: 0, width: bounds.width, height: ceil(font?.lineHeight ?? 0))
        }
        override func paste(_ sender: Any?) {
            if let pasteImage, UIPasteboard.general.hasImages && !UIPasteboard.general.hasStrings {
                pasteImage()
                return
            }
            if isEditable, isFirstResponder, markedTextRange == nil,
               UIPasteboard.general.numberOfItems == 1, let pasted = UIPasteboard.general.string {
                switch MarkdownComposerPlanner.planPaste(text, selectedRange, pasted) {
                case .link(let edit):
                    apply(edit)
                    return
                case .snippet:
                    if insertSnippet(pasted) { return }
                case .plain: break
                }
            }
            pasting = true
            defer { pasting = false }
            super.paste(sender)
        }
        override func unmarkText() {
            super.unmarkText()
            delegate?.textViewDidChange?(self)
        }
        override func insertText(_ string: String) {
            if string == "\n", !pasting, apply(.newline) { return }
            super.insertText(string)
        }
        private func proposed(_ key: MarkdownComposerPlanner.Key) -> MarkdownComposerPlanner.Edit? {
            guard isEditable, isFirstResponder, markedTextRange == nil else { return nil }
            return MarkdownComposerPlanner.plan(text, selectedRange, key)
        }
        @discardableResult private func apply(_ key: MarkdownComposerPlanner.Key) -> Bool {
            guard let edit = proposed(key) else { return false }
            apply(edit)
            return true
        }
        private func apply(_ edit: MarkdownComposerPlanner.Edit) {
            let expected = (text as NSString).replacingCharacters(in: edit.range, with: edit.insert)
            selectedRange = edit.range
            if edit.insert.isEmpty { super.deleteBackward() } else { super.insertText(edit.insert) }
            if text == expected { selectedRange = edit.selection }
        }
        override var keyCommands: [UIKeyCommand]? {
            var keys = super.keyCommands ?? []
            for key in [MarkdownComposerPlanner.Key.indent, .outdent] where proposed(key) != nil {
                keys.append(UIKeyCommand(input: "\t", modifierFlags: key == .indent ? [] : .shift, action: #selector(tab(_:))))
            }
            return keys
        }
        @objc private func tab(_ command: UIKeyCommand) {
            apply(command.modifierFlags.contains(.shift) ? .outdent : .indent)
        }
    }
}

struct ComposerSendIcon: View {
    let busy: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollAppearance) private var appearance
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 32

    var body: some View {
        let side = min(size, 56)
        Group {
            if busy {
                ProgressView().controlSize(.small).tint(ToolrollTheme.muted)
            } else {
                Image(systemName: "arrow.up").font(.system(size: side * 0.47, weight: .bold))
                    .foregroundStyle(enabled ? appearance.onTint : ToolrollTheme.muted)
            }
        }
        .frame(width: side, height: side)
        .background(Circle().fill(enabled && !busy ? appearance.tint : colors.surfaceRaised))
        .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch)
        .contentShape(Rectangle())
    }
}

extension View {
    func composerInput(lines: Int, focus: FocusState<Bool>.Binding) -> some View {
        textFieldStyle(.plain)
            .lineLimit(1...lines)
            .font(DesignTokens.typeBody)
            .foregroundStyle(ToolrollTheme.ink)
            .focused(focus)
    }
}

struct PlanAndCrewMenu: View {
    @Binding var plan: SendSetup?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollAppearance) private var appearance
    private var title: String {
        switch plan {
        case .both: "Workflow + crew"
        case .drafted: "Workflow"
        case .crew: "Crew"
        case .automatic: "Auto"
        case nil: "Plan & crew"
        }
    }
    var body: some View {
        Menu {
            ForEach(SendSetup.allCases) { item in
                Button {
                    plan = item
                } label: {
                    Text(item == .both ? "Workflow + crew" : item.label)
                    Text(item.detail)
                    if item == plan { Image(systemName: "checkmark") }
                }
            }
            if plan != nil { Button("Use default") { plan = nil } }
        } label: {
            Group {
                if plan == nil {
                    Image(systemName: "person.2")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(width: 34, height: 34)
                        .background(colors.surfaceRaised, in: Circle())
                } else {
                    HStack(spacing: 4) {
                        Image(systemName: "person.2.fill")
                            .font(.caption2.weight(.semibold))
                        Text(title)
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(appearance.tintText)
                    .padding(.horizontal, 10)
                    .frame(height: 34)
                    .background(appearance.tintSoft, in: Capsule())
                }
            }
            .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch)
            .contentShape(Rectangle())
            .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: plan)
        }
        .accessibilityLabel("Plan and crew")
        .accessibilityValue(plan == nil ? "Default" : title)
        .accessibilityIdentifier("composer.plan")
    }
}

private struct ComposerAttachMenu: View {
    let photosLeft: Int
    let filesLeft: Int
    let onAttach: (ChatAttachSource) -> Void
    @Environment(\.toolrollThemeColors) private var colors
    @State private var hasPasteboardImages = false
    @State private var cameraAvailable = false

    var body: some View {
        Menu {
            Button { onAttach(.library) } label: { Label("Photo Library", systemImage: "photo.on.rectangle") }
                .disabled(photosLeft == 0)
            if cameraAvailable {
                Button { onAttach(.camera) } label: { Label("Take Photo", systemImage: "camera") }
                    .disabled(photosLeft == 0)
            }
            Button { onAttach(.files) } label: { Label("Files", systemImage: "folder") }
                .disabled(filesLeft == 0)
            if hasPasteboardImages {
                Button { onAttach(.paste) } label: { Label("Paste Image", systemImage: "doc.on.clipboard") }
                    .disabled(photosLeft == 0)
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .frame(width: 32, height: 32)
                .background(Circle().fill(colors.surfaceWindow))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .padding(.leading, 4)
        .accessibilityLabel("Attach")
        .accessibilityHint("Photos, a photo from the camera, or a file")
        .onAppear { refreshSources() }
        .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
            refreshSources()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            refreshSources()
        }
    }

    private func refreshSources() {
        cameraAvailable = CameraPicker.available
        let available = UIPasteboard.general.hasImages
        if hasPasteboardImages != available { hasPasteboardImages = available }
    }
}

extension View {
    func composerFill() -> some View {
        modifier(ComposerFill())
    }

    /// `softEdge`: the content scrolls on under the bar and fades there, instead of ending at a filled strip.
    func composerBar<Bar: View>(surface: Color? = nil, softEdge: Bool = false, @ViewBuilder _ bar: @escaping () -> Bar) -> some View {
        modifier(ComposerBar(surface: surface, softEdge: softEdge, bar: bar))
    }

    func softTopScrollEdge(toolbarBackdrop: Bool = false) -> some View {
        modifier(SoftTopScrollEdge(toolbarBackdrop: toolbarBackdrop))
    }

    /// The one side margin of a page: its text, cards, live panel and dock all start and end here.
    func pageGutter() -> some View { padding(.horizontal, DesignTokens.phoneGutter) }

    /// The same margin for a list, whose own changes with the phone's width.
    func listGutter() -> some View { modifier(ListGutter()) }

    func composerDock(compact: Bool = false) -> some View {
        frame(maxWidth: 680)
            .pageGutter()
            .padding(.vertical, compact ? DesignTokens.spaceXs : DesignTokens.spaceSm)
            .frame(maxWidth: .infinity)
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
    var liveWatch = false
    var autofocus = true
    var cancel: (() -> Void)?
    let submit: () -> Void
    @FocusState private var focused: Bool
    @Environment(\.verticalSizeClass) private var size
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let stacked = typeSize.isAccessibilitySize && cancel != nil
        let watchLines = focused || typeSize.isAccessibilitySize || size == .compact ? 1 : 2
        let layout = stacked ? AnyLayout(VStackLayout(spacing: 0)) : AnyLayout(HStackLayout(alignment: .bottom, spacing: 0))
        layout {
            if !stacked, let cancel { cancelButton(cancel) }
            TextField(
                text: $text,
                prompt: Text(prompt).foregroundStyle(DesignTokens.textSecondaryOpaque),
                axis: .vertical
            ) {
                Text(prompt)
            }
                .composerInput(lines: liveWatch ? watchLines : size == .compact || stacked ? 2 : 6, focus: $focused)
                .accessibilityLabel(label ?? prompt)
                .accessibilityIdentifier(fieldIdentifier ?? identifier.map { "\($0).input" } ?? (label ?? prompt))
                .padding(.vertical, 11)
                .padding(.leading, stacked || cancel == nil ? 16 : 0)
                .frame(minHeight: DesignTokens.targetTouch)
                .contentShape(Rectangle())
                .simultaneousGesture(TapGesture().onEnded { focused = true })
            HStack(spacing: 0) {
                if stacked, let cancel {
                    cancelButton(cancel)
                    Spacer()
                }
                Group {
                    if cancel == nil {
                        Button(action: submit) {
                            ComposerSendIcon(busy: busy)
                        }
                    } else {
                        Button(action, action: submit)
                            .buttonStyle(ThemeButtonStyle(expand: false, busy: busy))
                    }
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
        .modifier(ComposerFill(liveWatch: liveWatch))
        .onAppear { if cancel != nil && autofocus { focused = true } }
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

// The window supplies one palette through the environment. A paired Mac may supply
// it after these views have appeared, including while a field has keyboard focus.
private struct ComposerFill: ViewModifier {
    var liveWatch = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.toolrollThemeColors) private var colors

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: liveWatch ? DesignTokens.Radius.composer : 24, style: .continuous)
        // The system fill is translucent. Composite it on a cell, never on scrolling text.
        content.background(liveWatch ? colors.surfaceField : colors.composerFill(scheme), in: shape)
            .background(colors.surfaceCell, in: shape)
    }
}

private struct ListGutter: ViewModifier {
    @Environment(\.horizontalSizeClass) private var sizeClass

    func body(content: Content) -> some View {
        content.contentMargins(.horizontal, sizeClass == .regular ? nil : DesignTokens.phoneGutter, for: .scrollContent)
    }
}

private struct ComposerBar<Bar: View>: ViewModifier {
    let surface: Color?
    let softEdge: Bool
    @ViewBuilder let bar: () -> Bar
    @Environment(\.toolrollThemeColors) private var colors

    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 26, *), softEdge {
            content.scrollEdgeEffectStyle(.soft, for: .bottom)
                .safeAreaBar(edge: .bottom, spacing: 0) {
                    bar().frame(maxWidth: .infinity).background(alignment: .bottom) { FocusCarrier() }
                }
        } else {
            content.safeAreaInset(edge: .bottom, spacing: 0) {
                bar()
                    .frame(maxWidth: .infinity)
                    .background {
                        GeometryReader { bounds in
                            if bounds.size.height > 1 {
                                (surface ?? colors.surfaceWindow).ignoresSafeArea(edges: .bottom)
                            }
                        }
                    }
            }
        }
    }
}

private struct SoftTopScrollEdge: ViewModifier {
    let toolbarBackdrop: Bool
    @Environment(\.toolrollThemeColors) private var colors

    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content
                .scrollEdgeEffectStyle(.soft, for: .top)
                .overlay(alignment: .top) { if toolbarBackdrop { TopToolbarBackdrop() } }
                .background(colors.surfaceWindow.ignoresSafeArea())
        } else {
            content.background(colors.surfaceWindow.ignoresSafeArea())
        }
    }
}

// Keeps scrolled bubbles from bleeding unreadably behind the toolbar title, glass buttons and clock while preserving a
// short top fade right under the navigation bar.
private struct TopToolbarBackdrop: View {
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        GeometryReader { proxy in
            let top = proxy.safeAreaInsets.top
            VStack(spacing: 0) {
                colors.surfaceWindow
                    .frame(height: max(0, top))
                LinearGradient(
                    stops: [
                        .init(color: colors.surfaceWindow, location: 0),
                        .init(color: colors.surfaceWindow.opacity(0.55), location: 0.45),
                        .init(color: colors.surfaceWindow.opacity(0), location: 1),
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 18)
            }
            .offset(y: -top)
        }
        .allowsHitTesting(false)
    }
}

#if DEBUG
/// XCTest waits for animations to finish before returning from tap(). Sample the actual
/// presentation layers inside the demo instead, from willShow through didShow.
struct ChatKeyboardProbe: UIViewRepresentable {
    var composer = false
    private static weak var field: UIView?
    private static weak var row: SampleView?

    static func arrowAppeared() { row?.recordArrow() }

    func makeUIView(context: Context) -> UIView {
        if composer {
            let view = UIView()
            Self.field = view
            return view
        }
        let view = SampleView()
        Self.row = view
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {}

    final class SampleView: UIView {
        private var link: CADisplayLink?
        private var firstGap: CGFloat?
        private var firstTop: CGFloat?
        private var moved = false
        private var frames = 0
        private var problem: String?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            NotificationCenter.default.removeObserver(self)
            link?.invalidate()
            link = nil
            guard window != nil else { return }
            isAccessibilityElement = true
            accessibilityIdentifier = "chat.keyboardSamples"
            accessibilityLabel = "Keyboard motion"
            accessibilityValue = "Ready"
            NotificationCenter.default.addObserver(self, selector: #selector(begin), name: UIResponder.keyboardWillShowNotification, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(end), name: UIResponder.keyboardDidShowNotification, object: nil)
        }

        func recordArrow() {
            if link != nil { problem = "Jump button appeared" }
        }

        @objc private func begin() {
            guard link == nil else { return }
            let display = CADisplayLink(target: self, selector: #selector(sample))
            link = display
            display.add(to: .main, forMode: .common)
            sample()
        }

        @objc private func sample() {
            guard let window, let field, field.window === window,
                  let rowLayer = layer.presentation(), let composerLayer = field.layer.presentation() else {
                problem = "Missing row or composer"
                return
            }
            let row = rowLayer.convert(rowLayer.bounds, to: nil)
            let top = composerLayer.convert(composerLayer.bounds, to: nil).minY
            let gap = top - row.maxY
            if firstGap == nil { firstGap = gap; firstTop = top }
            if top < (firstTop ?? top) - 1 { moved = true }
            if row.isEmpty || row.maxY < window.safeAreaInsets.top || gap < 0 || abs(gap - (firstGap ?? gap)) > 12 {
                problem = "Row bottom \(row.maxY), composer \(top), initial gap \(firstGap ?? 0)"
            }
            frames += 1
        }

        @objc private func end() {
            guard let link else { return }
            sample()
            link.invalidate()
            self.link = nil
            accessibilityValue = problem ?? (moved && frames > 2 ? "Passed \(frames)" : "No opening frames")
        }
    }
}
#endif

/// iOS 26's bottom bar only reports a text field's focus while the bar holds something that scrolls. Without this,
/// a page with no running agents never learned that its message box had the keyboard.
private struct FocusCarrier: View {
    var body: some View {
        ScrollView(.horizontal) { Color.clear.frame(width: 1, height: 1) }
            .frame(width: 1, height: 1).allowsHitTesting(false).accessibilityHidden(true)
    }
}
