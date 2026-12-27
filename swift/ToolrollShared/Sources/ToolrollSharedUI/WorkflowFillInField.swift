import SwiftUI
import ToolrollShared

#if os(macOS)
import AppKit
private typealias PlatformColor = NSColor
typealias PlatformFont = NSFont
typealias PlatformTextView = NSTextView
private let textInk = NSColor.labelColor
#else
import UIKit
private typealias PlatformColor = UIColor
typealias PlatformFont = UIFont
typealias PlatformTextView = UITextView
private let textInk = UIColor.label
#endif

/// What a step's text can be filled in with, for the settings of that step.
struct WorkflowFillIns {
    let edit: WorkflowEdit
    let draft: WorkflowEdit.Draft
    let step: String

    func pieces(_ text: String) -> [WorkflowTextPiece] { edit.pieces(of: text, in: draft) }
    func offered() -> [WorkflowFillIn] { edit.fillIns(at: step, in: draft) }
}

private struct WorkflowFillInsKey: EnvironmentKey { static let defaultValue: WorkflowFillIns? = nil }
extension EnvironmentValues {
    var workflowFillIns: WorkflowFillIns? {
        get { self[WorkflowFillInsKey.self] }
        set { self[WorkflowFillInsKey.self] = newValue }
    }
}

/// How a fill-in looks, and what text round it is allowed.
struct WorkflowFillInStyle {
    var ink = Color.Resolved(red: 0, green: 0, blue: 1)
    var fill = Color.Resolved(red: 0, green: 0, blue: 1, opacity: 0.1)
    /// Details shows them as they are saved.
    var raw = false
    /// Return starts a line here. Elsewhere it ends the typing.
    var long = false
    /// A fill-in is kept apart from the words beside it. An address has no room for that.
    var spaced = true
}

/// One fill-in in the text: a single character to the text view, so it is placed, passed over and deleted whole. It
/// carries what is saved.
final class WorkflowFillInUnit: NSTextAttachment {
    let fillIn: WorkflowFillIn

    init(_ fillIn: WorkflowFillIn) {
        self.fillIn = fillIn
        super.init(data: nil, ofType: nil)
        #if os(iOS)
        accessibilityLabel = fillIn.words
        #endif
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    @MainActor func draw(_ font: PlatformFont, _ style: WorkflowFillInStyle, width: CGFloat) {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        let words = NSAttributedString(string: fillIn.words, attributes: [.font: font, .foregroundColor: PlatformColor(Color(style.ink)), .paragraphStyle: paragraph])
        let pad: CGFloat = 5, gap: CGFloat = 1
        let height = ceil(font.ascender - font.descender)
        let size = CGSize(width: min(ceil(words.size().width) + (pad + gap) * 2, max(width, 40)), height: height)
        guard image == nil || image?.size != size || drawn?.ink != style.ink || drawn?.fill != style.fill else { return }
        drawn = (style.ink, style.fill)
        let fill = PlatformColor(Color(style.fill))
        let shape = CGRect(origin: .zero, size: size).insetBy(dx: gap, dy: 0)
        #if os(macOS)
        let picture = NSImage(size: size, flipped: true) { _ in
            fill.setFill()
            NSBezierPath(roundedRect: shape, xRadius: 4, yRadius: 4).fill()
            words.draw(in: shape.insetBy(dx: pad, dy: 0))
            return true
        }
        picture.accessibilityDescription = fillIn.words
        image = picture
        #else
        image = UIGraphicsImageRenderer(size: size).image { _ in
            fill.setFill()
            UIBezierPath(roundedRect: shape, cornerRadius: 4).fill()
            words.draw(in: shape.insetBy(dx: pad, dy: 0))
        }
        #endif
        bounds = CGRect(x: 0, y: font.descender, width: size.width, height: height)
    }

    private var drawn: (ink: Color.Resolved, fill: Color.Resolved)?
}

private let unitCharacter: unichar = 0xFFFC

extension NSAttributedString {
    /// The text as it is saved, or as it reads.
    func workflowText(in range: NSRange? = nil, words: Bool = false) -> String {
        var result = ""
        enumerateAttribute(.attachment, in: range ?? NSRange(location: 0, length: length)) { value, run, _ in
            let text = (string as NSString).substring(with: run)
            guard let unit = value as? WorkflowFillInUnit else {
                // The system's own mark, where dictated words will go, is no part of the text.
                result += value == nil ? text : text.replacingOccurrences(of: "\u{FFFC}", with: "")
                return
            }
            result += text.replacingOccurrences(of: "\u{FFFC}", with: words ? unit.fillIn.words : unit.fillIn.raw)
        }
        return result
    }

    /// Marks that stand for a fill-in but have lost it.
    fileprivate var lostUnits: Int {
        var lost = 0
        enumerateAttribute(.attachment, in: NSRange(location: 0, length: length)) { value, run, _ in
            guard !(value is WorkflowFillInUnit) else { return }
            let text = string as NSString
            for at in run.location..<NSMaxRange(run) where text.character(at: at) == unitCharacter { lost += 1 }
        }
        return lost
    }
}

/// The text view both apps type a step's words in.
final class WorkflowFillInView: PlatformTextView {
    /// Both apps lay out with the same engine, which draws each unit in line with the words round it.
    static func make() -> WorkflowFillInView {
        let storage = NSTextStorage(), layout = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        return WorkflowFillInView(frame: .zero, textContainer: container)
    }

    var style = WorkflowFillInStyle()
    var pieces: (String) -> [WorkflowTextPiece] = { [.text($0)] }
    var changed: (String) -> Void = { _ in }
    /// Shown, whatever is being typed. A change that would lose a fill-in goes back to this.
    private var kept = NSAttributedString()
    private var keptSelection = NSRange()
    private var refused = false
    /// The system has put its mark where dictated words will go.
    private var listening = false
    private var shownWidth: CGFloat = 0

    #if os(macOS)
    private var store: NSTextStorage { textStorage! }
    private var selection: NSRange { get { selectedRange() } set { setSelectedRange(newValue) } }
    private var composing: Bool { hasMarkedText() }
    private static var bodyFont: NSFont { .preferredFont(forTextStyle: .body) }
    #else
    private var store: NSTextStorage { textStorage }
    private var selection: NSRange { get { selectedRange } set { selectedRange = newValue } }
    private var composing: Bool { markedTextRange != nil }
    private static var bodyFont: UIFont { .preferredFont(forTextStyle: .body) }
    #endif

    private var plain: [NSAttributedString.Key: Any] { [.font: Self.bodyFont, .foregroundColor: textInk] }
    var saved: String { store.workflowText() }

    /// Shows a text that came from somewhere else, or says its fill-ins again when a step they name was renamed.
    func show(_ text: String, style: WorkflowFillInStyle, pieces: @escaping (String) -> [WorkflowTextPiece]) {
        self.style = style
        self.pieces = pieces
        guard !composing, !listening else { return }
        let now = style.raw ? [.text(text)] : pieces(text)
        if saved != text || units.map(\.fillIn) != now.compactMap({ if case .fillIn(let one) = $0 { one } else { nil } }) {
            // The one a person just typed out stays as it is until they are done.
            guard saved != text || !isTyping else { return dress() }
            let at = saved == text ? selection.location : Int.max
            store.setAttributedString(made(now))
            kept = NSAttributedString(attributedString: store)
            selection = NSRange(location: min(at, store.length), length: 0)
            ownUndo?.removeAllActions()
        }
        dress()
    }

    private var units: [WorkflowFillInUnit] {
        var units: [WorkflowFillInUnit] = []
        store.enumerateAttribute(.attachment, in: NSRange(location: 0, length: store.length)) { value, run, _ in
            if let unit = value as? WorkflowFillInUnit { units += Array(repeating: unit, count: run.length) }
        }
        return units
    }

    private func made(_ pieces: [WorkflowTextPiece]) -> NSAttributedString {
        let result = NSMutableAttributedString()
        for piece in pieces {
            switch piece {
            case .text(let text): result.append(NSAttributedString(string: text, attributes: plain))
            case .fillIn(let fillIn):
                let unit = WorkflowFillInUnit(fillIn)
                unit.draw(Self.bodyFont, style, width: shownWidth)
                let one = NSMutableAttributedString(attachment: unit)
                one.addAttributes(plain, range: NSRange(location: 0, length: 1))
                result.append(one)
            }
        }
        return result
    }

    /// Everything reads in the body style, and each unit fits a line.
    private func dress() {
        typingAttributes = plain
        let all = NSRange(location: 0, length: store.length)
        store.beginEditing()
        store.enumerateAttribute(.font, in: all) { font, run, _ in
            if font as? PlatformFont != Self.bodyFont { store.addAttribute(.font, value: Self.bodyFont, range: run) }
        }
        store.enumerateAttribute(.attachment, in: all) { value, run, _ in
            guard let unit = value as? WorkflowFillInUnit else { return }
            let before = unit.image
            unit.draw(Self.bodyFont, style, width: shownWidth)
            if unit.image !== before { store.edited(.editedAttributes, range: run, changeInLength: 0) }
        }
        store.endEditing()
    }

    /// The height for a width, growing with the text.
    func height(for width: CGFloat) -> CGFloat {
        if shownWidth != width { shownWidth = width; dress() }
        let text = NSAttributedString(attributedString: store)
        let measured = NSMutableAttributedString(attributedString: text)
        // An empty text, and a break at the end, still have a line to type on.
        if text.string.last?.isNewline != false { measured.append(NSAttributedString(string: " ", attributes: plain)) }
        let storage = NSTextStorage(attributedString: measured), layout = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: width, height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        layout.ensureLayout(for: container)
        return ceil(layout.usedRect(for: container).height)
    }

    // Changes

    /// Puts pieces in place of a range, the way typing does, so it can be undone.
    private func put(_ new: NSAttributedString, in range: NSRange) {
        #if os(macOS)
        breakUndoCoalescing()
        guard shouldChangeText(in: range, replacementString: new.string) else { return }
        store.replaceCharacters(in: range, with: new)
        didChangeText()
        breakUndoCoalescing()
        #else
        remember("Typing")
        store.replaceCharacters(in: range, with: new)
        #endif
        selection = NSRange(location: range.location + new.length, length: 0)
        #if os(iOS)
        delegate?.textViewDidChange?(self)
        #endif
    }

    /// Text from outside, a copied one of ours too: each fill-in it knows becomes a unit.
    func insert(_ text: String) {
        let room = saved
        // A copied picture leaves a mark that would stand for a fill-in here.
        let text = text.replacing("\u{FFFC}", with: "")
        let kept = style.long || room.contains(where: \.isNewline) ? text : WorkflowTyping.kept(text, was: "", long: false)
        put(made(style.raw ? [.text(kept)] : pieces(kept)), in: selection)
    }

    /// From the Insert menu.
    func insert(_ fillIn: WorkflowFillIn) {
        let range = selection, text = store.string as NSString
        func touches(_ index: Int, _ marks: String) -> Bool {
            guard style.spaced, !style.raw, text.length > index, index >= 0 else { return false }
            let one = text.character(at: index)
            return one == unitCharacter || UnicodeScalar(one).map { CharacterSet.alphanumerics.contains($0) || marks.unicodeScalars.contains($0) } ?? true
        }
        let new = NSMutableAttributedString()
        if touches(range.location - 1, ".,:;!?)") { new.append(NSAttributedString(string: " ", attributes: plain)) }
        new.append(made(style.raw ? [.text(fillIn.raw)] : [.fillIn(fillIn)]))
        if touches(NSMaxRange(range), "(") { new.append(NSAttributedString(string: " ", attributes: plain)) }
        put(new, in: range)
    }

    /// A fill-in typed out by hand becomes a unit at its last brace.
    private func finishTyped() {
        let end = selection.location, text = store.string as NSString
        guard !style.raw, !composing, selection.length == 0, end >= 4, end <= text.length, text.character(at: end - 1) == 0x7D else { return }
        let open = text.range(of: "{{", options: .backwards, range: NSRange(location: 0, length: end))
        guard open.location != NSNotFound else { return }
        let range = NSRange(location: open.location, length: end - open.location)
        let found = pieces(store.workflowText(in: range))
        guard found.count == 1, case .fillIn = found[0] else { return }
        put(made(found), in: range)
    }

    /// After every change, whoever made it.
    func noteChange() {
        if !composing, !listening, store.lostUnits > kept.lostUnits {
            // Something the system did, such as putting back cut text, dropped what a unit stands for.
            store.setAttributedString(kept)
            selection = keptSelection
            ownUndo?.removeAllActions()
            refused = true
            return
        }
        if !composing, !listening {
            kept = NSAttributedString(attributedString: store)
            keptSelection = selection
        }
        typingAttributes = plain
        changed(saved)
    }

    /// What copying takes: the chosen text as it is saved.
    var copied: String { store.workflowText(in: selection) }

    #if os(macOS)
    private let undoing = UndoManager()
    private var ownUndo: UndoManager? { undoing }
    override var undoManager: UndoManager? { undoing }
    private var isTyping: Bool { window?.firstResponder === self }

    override func didChangeText() {
        super.didChangeText()
        noteChange()
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        super.insertText(string, replacementRange: replacementRange)
        if (string as? String ?? (string as? NSAttributedString)?.string)?.hasSuffix("}") == true { finishTyped() }
    }

    override var writablePasteboardTypes: [NSPasteboard.PasteboardType] { [.string] }
    override var readablePasteboardTypes: [NSPasteboard.PasteboardType] { [.string] }
    override var acceptableDragTypes: [NSPasteboard.PasteboardType] { [.string] }
    override func writeSelection(to pasteboard: NSPasteboard, type: NSPasteboard.PasteboardType) -> Bool {
        pasteboard.setString(copied, forType: .string)
    }
    override func readSelection(from pasteboard: NSPasteboard, type: NSPasteboard.PasteboardType) -> Bool {
        guard let text = pasteboard.string(forType: .string) else { return false }
        insert(text)
        return true
    }

    /// Control-K keeps only the letters it cuts, so Control-Y puts back what they were.
    private static var cutText = ""
    private func cutting(_ change: (Any?) -> Void) {
        let before = NSAttributedString(attributedString: store)
        change(nil)
        let cut = NSRange(location: selection.location, length: before.length - store.length)
        if cut.length > 0, NSMaxRange(cut) <= before.length { Self.cutText = before.workflowText(in: cut) }
    }
    override func deleteToEndOfLine(_ sender: Any?) { cutting(super.deleteToEndOfLine) }
    override func deleteToEndOfParagraph(_ sender: Any?) { cutting(super.deleteToEndOfParagraph) }
    override func deleteToBeginningOfLine(_ sender: Any?) { cutting(super.deleteToBeginningOfLine) }
    override func deleteToBeginningOfParagraph(_ sender: Any?) { cutting(super.deleteToBeginningOfParagraph) }
    override func yank(_ sender: Any?) {
        refused = false
        super.yank(sender)
        if refused { insert(Self.cutText) }
    }

    override func insertNewline(_ sender: Any?) {
        if style.long || store.string.contains(where: \.isNewline) { super.insertNewline(sender) } else { window?.makeFirstResponder(nil) }
    }
    override func insertTab(_ sender: Any?) { window?.selectNextKeyView(self) }
    override func insertBacktab(_ sender: Any?) { window?.selectPreviousKeyView(self) }
    override func cancelOperation(_ sender: Any?) { nextResponder?.tryToPerform(#selector(cancelOperation(_:)), with: sender) }
    override func complete(_ sender: Any?) { cancelOperation(sender) }

    override func accessibilityValue() -> String? { store.workflowText(words: true) }
    #else
    private var ownUndo: UndoManager? { undoManager }
    private var isTyping: Bool { isFirstResponder }

    /// UIKit undoes what is typed. A unit put in from code is ours to undo.
    private func remember(_ name: String) {
        let before = NSAttributedString(attributedString: store), at = selection
        undoManager?.registerUndo(withTarget: self) { view in
            MainActor.assumeIsolated {
                view.remember(name)
                view.store.setAttributedString(before)
                view.selection = at
                view.delegate?.textViewDidChange?(view)
            }
        }
        undoManager?.setActionName(name)
    }

    override func insertText(_ text: String) {
        super.insertText(text)
        if text.hasSuffix("}") { finishTyped() }
    }

    override var insertDictationResultPlaceholder: Any {
        listening = true
        return super.insertDictationResultPlaceholder
    }
    override func removeDictationResultPlaceholder(_ placeholder: Any, willInsertResult: Bool) {
        super.removeDictationResultPlaceholder(placeholder, willInsertResult: willInsertResult)
        listening = false
    }

    override func copy(_ sender: Any?) { UIPasteboard.general.string = copied }
    override func cut(_ sender: Any?) {
        copy(sender)
        deleteBackward()
    }
    override func paste(_ sender: Any?) { if let text = UIPasteboard.general.string { insert(text) } }

    override var accessibilityValue: String? {
        get { store.workflowText(words: true) }
        set {}
    }

    /// VoiceOver starts typing where it touches: at the caret, which rests at the end. Left alone it touches the field's
    /// very corner, and with no margin round the text that can miss it.
    override var accessibilityActivationPoint: CGPoint {
        get {
            let caret = caretRect(for: selectedTextRange?.end ?? endOfDocument)
            let inside = bounds.insetBy(dx: 1, dy: min(bounds.height, Self.bodyFont.lineHeight) / 2)
            let point = CGPoint(x: min(max(caret.midX, inside.minX), inside.maxX), y: min(max(caret.midY, inside.minY), inside.maxY))
            return UIAccessibility.convertToScreenCoordinates(CGRect(origin: point, size: .zero), in: self).origin
        }
        set {}
    }
    #endif
}

/// The field on the screen. The Insert menu reaches the text view through this.
@MainActor final class WorkflowFillInHandle {
    weak var view: WorkflowFillInView?
}

struct WorkflowFillInField {
    let label: String
    let identifier: String
    @Binding var text: String
    let style: WorkflowFillInStyle
    let fillIns: WorkflowFillIns
    let handle: WorkflowFillInHandle
    @Environment(\.isEnabled) private var enabled

    @MainActor private func update(_ view: WorkflowFillInView) {
        let text = $text
        view.changed = { if text.wrappedValue != $0 { text.wrappedValue = $0 } }
        if view.isEditable != enabled { view.isEditable = enabled }
        view.show(self.text, style: style, pieces: fillIns.pieces)
        handle.view = view
    }

    @MainActor private func size(_ proposal: ProposedViewSize, _ view: WorkflowFillInView) -> CGSize? {
        guard let width = proposal.width, width > 0, width.isFinite else { return nil }
        return CGSize(width: width, height: view.height(for: width))
    }
}

#if os(macOS)
extension WorkflowFillInField: NSViewRepresentable {
    func makeNSView(context: Context) -> WorkflowFillInView {
        let view = WorkflowFillInView.make()
        view.drawsBackground = false
        view.isRichText = true
        view.importsGraphics = false
        view.usesFontPanel = false
        view.allowsUndo = true
        view.textContainerInset = .zero
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticTextReplacementEnabled = false
        view.isAutomaticLinkDetectionEnabled = false
        view.isAutomaticDataDetectionEnabled = false
        if #available(macOS 15, *) { view.writingToolsBehavior = .none }
        view.setAccessibilityLabel(label)
        view.setAccessibilityIdentifier(identifier)
        return view
    }

    func updateNSView(_ view: WorkflowFillInView, context: Context) { update(view) }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: WorkflowFillInView, context: Context) -> CGSize? { size(proposal, nsView) }
}
#else
extension WorkflowFillInField: UIViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WorkflowFillInView {
        let view = WorkflowFillInView.make()
        view.backgroundColor = .clear
        view.isScrollEnabled = false
        view.textContainerInset = .zero
        view.delegate = context.coordinator
        // A unit dragged out would go as a picture.
        view.textDragInteraction?.isEnabled = false
        if #available(iOS 18, *) { view.writingToolsBehavior = .none }
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.accessibilityLabel = label
        view.accessibilityIdentifier = identifier
        return view
    }

    func updateUIView(_ view: WorkflowFillInView, context: Context) { update(view) }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: WorkflowFillInView, context: Context) -> CGSize? { size(proposal, uiView) }

    @MainActor final class Coordinator: NSObject, UITextViewDelegate {
        func textViewDidChange(_ view: UITextView) { (view as? WorkflowFillInView)?.noteChange() }

        // A unit is words, not a picture to copy or save. Without these a press on it is a press on the text.
        func textView(_ view: UITextView, primaryActionFor item: UITextItem, defaultAction: UIAction) -> UIAction? { nil }
        func textView(_ view: UITextView, menuConfigurationFor item: UITextItem, defaultMenu: UIMenu) -> UITextItem.MenuConfiguration? { nil }

        func textView(_ view: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard text == "\n", let view = view as? WorkflowFillInView, !view.style.long, !view.saved.contains(where: \.isNewline) else { return true }
            view.resignFirstResponder()
            return false
        }
    }
}
#endif

/// What can be filled in at this step, in the words the blocks use.
struct WorkflowInsertMenu: View {
    let label: String
    let fillIns: WorkflowFillIns
    let handle: WorkflowFillInHandle
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Menu {
            WorkflowBlockMenu {
                AnyView(ForEach(fillIns.offered(), id: \.raw) { one in
                    Button { handle.view?.insert(one) } label: { Text(verbatim: one.words) }
                })
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "plus").imageScale(.small).accessibilityHidden(true)
                Text("Insert")
            }
                .font(DesignTokens.typeFootnote).foregroundStyle(.tint)
                #if os(iOS)
                .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch, alignment: .trailing)
                #endif
                .contentShape(Rectangle())
        }
        #if os(macOS)
        .menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain).tint(.accentColor)
        #else
        .buttonStyle(.borderless)
        // The touch area reaches into the card's own margin, so the label stays at its usual height.
        .padding(.top, -12)
        #endif
        .fixedSize()
        .opacity(enabled ? 1 : 0)
        .accessibilityHidden(!enabled)
        .accessibilityLabel(Text(verbatim: "Insert into " + label))
        .accessibilityIdentifier("workflow.insert")
    }
}
