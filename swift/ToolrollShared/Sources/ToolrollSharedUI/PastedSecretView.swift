import SwiftUI
import ToolrollShared

/// Inside the message box, above its words: what the Mac found there and the two ways on.
public struct PastedSecretView: View {
    let question: ChatSecrets.Question
    let busy: Bool
    let save: () -> Void
    let send: () -> Void

    public init(question: ChatSecrets.Question, busy: Bool, save: @escaping () -> Void, send: @escaping () -> Void) {
        self.question = question
        self.busy = busy
        self.save = save
        self.send = send
    }

    public var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DesignTokens.spaceSm) {
                noticeText
                Spacer(minLength: DesignTokens.spaceMd)
                buttons
            }
            .lineLimit(1)
            VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                noticeText.fixedSize(horizontal: false, vertical: true)
                HStack(spacing: DesignTokens.spaceSm) { buttons }.lineLimit(1).fixedSize()
            }
            VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                noticeText.fixedSize(horizontal: false, vertical: true)
                buttons
            }
        }
        .font(.callout)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(DesignTokens.statusNeeds.opacity(0.09), in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                .strokeBorder(DesignTokens.statusNeeds.opacity(0.28), lineWidth: 1)
        )
        #if os(macOS)
        // A split view measures this at no width at all: words wrapped that narrow would push the message box out of the window.
        .frame(minWidth: 240, alignment: .leading)
        #endif
        .disabled(busy)
        .onChange(of: question.request, initial: true) { AccessibilityNotification.Announcement(question.words).post() }
    }

    private var noticeText: some View {
        HStack(spacing: 7) {
            Image(systemName: "exclamationmark.shield.fill")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(DesignTokens.textNeeds)
                .accessibilityHidden(true)
            Text(verbatim: question.words)
        }
    }

    @ViewBuilder private var buttons: some View {
        if question.mark != nil {
            Button(question.name == nil ? "Take it out" : "Save it safely", action: save)
                .buttonStyle(ThemeButtonStyle(expand: false, busy: busy))
        }
        Button("Send anyway", action: send)
            .buttonStyle(ThemeButtonStyle(.secondary, plain: true, expand: false))
    }
}

public extension View {
    /// Marks the key in the words a message box shows. Behind the box, it finds the system's own text view.
    func markingKey(_ mark: NSRange?) -> some View { background(KeyMark(mark: mark).accessibilityHidden(true)) }
}

#if os(iOS)
/// Shaded where it stands, without opening the keyboard.
private struct KeyMark: UIViewRepresentable {
    let mark: NSRange?
    // The box writes its words anew when either changes, and the shade goes with the old ones.
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var size

    func makeUIView(context: Context) -> KeyMarker { KeyMarker() }
    func updateUIView(_ view: KeyMarker, context: Context) {
        view.mark = mark
        if mark != nil { view.setNeedsLayout() }
    }
}

private final class KeyMarker: UIView {
    private var shaded = false
    var mark: NSRange? { didSet { if mark != oldValue { setNeedsLayout() } } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
    }

    required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard mark != nil || shaded, let words = nearest() else { return }
        let all = NSRange(location: 0, length: words.textStorage.length)
        words.textStorage.removeAttribute(.backgroundColor, range: all)
        words.typingAttributes[.backgroundColor] = nil
        shaded = false
        guard let mark, mark.upperBound <= all.length else { return }
        words.textStorage.addAttribute(.backgroundColor, value: UIColor.tintColor.withAlphaComponent(0.25), range: mark)
        words.scrollRangeToVisible(mark)
        shaded = true
    }

    /// The box this stands behind. Its words can scroll under a message, so the one that lines up best is taken.
    private func nearest() -> UITextView? {
        func inside(_ view: UIView) -> [UITextView] {
            (view as? UITextView).map { [$0] } ?? view.subviews.flatMap(inside)
        }
        guard let window else { return nil }
        return inside(window).min { apart($0) < apart($1) }
    }

    private func apart(_ words: UITextView) -> CGFloat {
        let there = convert(words.bounds, from: words)
        return abs(there.midX - bounds.midX) + abs(there.midY - bounds.midY)
    }
}
#else
/// Selecting the key lets typing replace it. A deferred Find animation can outlive the field editor's text.
private struct KeyMark: NSViewRepresentable {
    let mark: NSRange?

    func makeNSView(context: Context) -> KeyMarker { KeyMarker() }
    func updateNSView(_ view: KeyMarker, context: Context) { view.mark = mark }
}

private final class KeyMarker: NSView {
    var mark: NSRange? {
        didSet {
            guard mark != oldValue, mark != nil else { return }
            // The box is disabled while a message goes out, and can only be typed in again after this update.
            DispatchQueue.main.async { [weak self] in self?.show() }
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    private func show() {
        guard let mark, let words = nearest() else { return }
        if words.currentEditor() == nil { window?.makeFirstResponder(words) }
        guard let editor = words.currentEditor() as? NSTextView, mark.upperBound <= (editor.string as NSString).length else { return }
        editor.setSelectedRange(mark)
        editor.scrollRangeToVisible(mark)
    }

    private func nearest() -> NSTextField? {
        func inside(_ view: NSView) -> [NSTextField] {
            if let field = view as? NSTextField, field.isEditable { return [field] }
            return view.subviews.flatMap(inside)
        }
        return window?.contentView.map(inside)?.min { apart($0) < apart($1) }
    }

    private func apart(_ words: NSTextField) -> CGFloat {
        let there = convert(words.bounds, from: words)
        return abs(there.midX - bounds.midX) + abs(there.midY - bounds.midY)
    }
}
#endif
