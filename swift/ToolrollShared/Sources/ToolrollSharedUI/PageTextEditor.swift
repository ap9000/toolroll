// Both endpoints use the original UTF-16 offsets, even across several lines.
func prefixShift(at offset: Int, line: Int, old: Int, new: Int) -> Int {
    offset < line ? 0 : new - min(old, offset - line)
}

#if os(iOS)
import SwiftUI
import UIKit

/// Keep the keyboard, selection and undo stack on the same native text view.
struct PageTextEditor: UIViewRepresentable {
    @Binding var text: String
    @Binding var selection: NSRange
    @Binding var focusRequested: Bool
    @Environment(\.isEnabled) private var enabled

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.keyboardDismissMode = .interactive
        view.accessibilityLabel = "Markdown"
        view.text = text
        view.selectedRange = selection
        view.delegate = context.coordinator
        view.inputAccessoryView = context.coordinator.bar(for: view)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        if view.isEditable != enabled { view.isEditable = enabled }
        if view.text != text, view.markedTextRange == nil {
            view.text = text
            view.selectedRange = selection
        }
        context.coordinator.updateHistory(view)
        if focusRequested {
            DispatchQueue.main.async { [weak view, weak coordinator = context.coordinator] in
                coordinator?.focusIfRequested(view)
            }
        }
    }

    @MainActor final class Coordinator: NSObject, UITextViewDelegate {
        var parent: PageTextEditor
        init(_ parent: PageTextEditor) { self.parent = parent }

        private weak var undo: UIButton?
        private weak var redo: UIButton?

        func focusIfRequested(_ view: UITextView?) {
            guard parent.focusRequested else { return }
            parent.focusRequested = false
            guard let view, view.window != nil, !view.isFirstResponder else { return }
            view.becomeFirstResponder()
        }

        func updateHistory(_ view: UITextView) {
            let enabled = view.isEditable && view.markedTextRange == nil
            undo?.isEnabled = enabled && view.undoManager?.canUndo == true
            redo?.isEnabled = enabled && view.undoManager?.canRedo == true
        }

        func textViewDidBeginEditing(_ view: UITextView) {
            parent.focusRequested = false
            updateHistory(view)
        }
        func textViewDidChangeSelection(_ view: UITextView) {
            if view.isFirstResponder, view.markedTextRange == nil { parent.selection = view.selectedRange }
        }
        func textViewDidChange(_ view: UITextView) {
            // Save the visible draft now. Only UIKit may rewrite an active composition.
            parent.text = view.text
            updateHistory(view)
            if view.markedTextRange == nil, parent.text != view.text {
                let at = min(view.selectedRange.location, parent.text.utf16.count)
                view.text = parent.text
                view.selectedRange = NSRange(location: at, length: 0)
            }
            parent.selection = view.selectedRange
        }

        func bar(for view: UITextView) -> UIView {
            let bar = UIInputView(frame: CGRect(x: 0, y: 0, width: 0, height: 48), inputViewStyle: .keyboard)
            bar.autoresizingMask = .flexibleWidth
            let scroll = UIScrollView()
            scroll.showsHorizontalScrollIndicator = false
            let tools = UIStackView()
            func button(_ label: String, _ icon: String, edits: Bool = true, _ action: @escaping (UITextView) -> Void) -> UIButton {
                let item = UIButton(type: .system, primaryAction: UIAction { [weak view, weak self] _ in
                    guard let view, !edits || (view.markedTextRange == nil && view.isEditable) else { return }
                    action(view)
                    self?.updateHistory(view)
                })
                item.accessibilityLabel = label
                item.showsLargeContentViewer = true
                item.largeContentTitle = label
                item.setImage(UIImage(systemName: icon), for: .normal)
                item.translatesAutoresizingMaskIntoConstraints = false
                item.widthAnchor.constraint(equalToConstant: 46).isActive = true
                return item
            }
            for tool in Format.allCases {
                tools.addArrangedSubview(button(tool.rawValue, tool.icon) { tool.apply(to: $0) })
            }
            let undo = button("Undo", "arrow.uturn.backward") { $0.undoManager?.undo() }
            let redo = button("Redo", "arrow.uturn.forward") { $0.undoManager?.redo() }
            tools.addArrangedSubview(undo)
            tools.addArrangedSubview(redo)
            self.undo = undo
            self.redo = redo
            updateHistory(view)
            let hide = button("Hide keyboard", "keyboard.chevron.compact.down", edits: false) { $0.resignFirstResponder() }
            bar.addInteraction(UILargeContentViewerInteraction())
            bar.addSubview(scroll)
            bar.addSubview(hide)
            scroll.addSubview(tools)
            tools.translatesAutoresizingMaskIntoConstraints = false
            scroll.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                hide.trailingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.trailingAnchor),
                hide.topAnchor.constraint(equalTo: bar.topAnchor), hide.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
                scroll.leadingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.leadingAnchor),
                scroll.trailingAnchor.constraint(equalTo: hide.leadingAnchor),
                scroll.topAnchor.constraint(equalTo: bar.topAnchor), scroll.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
                tools.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
                tools.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
                tools.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
                tools.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
                tools.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor)
            ])
            return bar
        }
    }
}

private enum Format: String, CaseIterable {
    case heading = "Heading", bold = "Bold", italic = "Italic", list = "List", checklist = "Checklist"
    case quote = "Quote", link = "Link", image = "Image"

    var icon: String {
        switch self {
        case .heading: "textformat.size"
        case .bold: "bold"
        case .italic: "italic"
        case .list: "list.bullet"
        case .checklist: "checklist"
        case .quote: "text.quote"
        case .link: "link"
        case .image: "photo"
        }
    }

    @MainActor func apply(to view: UITextView) {
        let source = view.text as NSString
        let selected = view.selectedRange
        var first = 0, end = 0
        source.getLineStart(&first, end: nil, contentsEnd: &end, for: selected)
        let lines = NSRange(location: first, length: end - first)
        let target = selected.length == 0 ? lines : selected
        let text = source.substring(with: target)

        func replace(_ range: NSRange, _ value: String, selecting next: NSRange) {
            view.selectedRange = range
            if value.isEmpty && range.length > 0 { view.deleteBackward() } else { view.insertText(value) }
            guard NSMaxRange(next) <= view.text.utf16.count else { return }
            view.selectedRange = next
            view.scrollRangeToVisible(next)
        }

        func wrap(_ marker: String) {
            let n = marker.utf16.count
            if target.location >= n, NSMaxRange(target) + n <= source.length,
               source.substring(with: NSRange(location: target.location - n, length: n)) == marker,
               source.substring(with: NSRange(location: NSMaxRange(target), length: n)) == marker {
                let span = NSRange(location: target.location - n, length: target.length + 2 * n)
                replace(span, text, selecting: NSRange(location: span.location, length: target.length))
            } else if target.length >= 2 * n, text.hasPrefix(marker), text.hasSuffix(marker) {
                let inner = NSRange(location: target.location + n, length: target.length - 2 * n)
                let offset = min(inner.length, max(0, selected.location - inner.location))
                replace(target, source.substring(with: inner), selecting: NSRange(location: target.location + offset,
                    length: selected.length == 0 ? 0 : inner.length))
            } else {
                replace(target, marker + text + marker, selecting: NSRange(location: selected.location + n, length: selected.length))
            }
        }

        func prefix(_ marker: String) {
            let original = source.substring(with: lines)
            // Work in UTF-16 so emoji, CRLF and repeated lines retain their original positions.
            let chunks = original.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            let remove = chunks.allSatisfy {
                $0.hasPrefix(marker) || (self == .checklist && ($0.hasPrefix("- [x] ") || $0.hasPrefix("- [X] ")))
            }
            var result = "", start = selected.location, finish = NSMaxRange(selected)
            var here = first
            for line in chunks {
                let count = line.utf16.count
                let old = ["- [ ] ", "- [x] ", "- [X] ", "## ", "- ", "> "].first { line.hasPrefix($0) } ?? ""
                let new = remove ? "" : marker
                start += prefixShift(at: selected.location, line: here, old: old.utf16.count, new: new.utf16.count)
                finish += prefixShift(at: NSMaxRange(selected), line: here, old: old.utf16.count, new: new.utf16.count)
                result += new + line.dropFirst(old.count)
                here += count
                if here < end {
                    let ending = source.character(at: here), next = here + 1 < end ? source.character(at: here + 1) : 0
                    let size = ending == 13 && next == 10 ? 2 : 1
                    result += source.substring(with: NSRange(location: here, length: size))
                    here += size
                }
            }
            replace(lines, result, selecting: NSRange(location: start, length: finish - start))
        }

        switch self {
        case .heading: prefix("## ")
        case .bold: wrap("**")
        case .italic: wrap("_")
        case .list: prefix("- ")
        case .checklist: prefix("- [ ] ")
        case .quote: prefix("> ")
        case .link, .image:
            let open = self == .image ? "![" : "["
            let pattern = self == .image ? #"!\[([^\]\n]*)\]\([^\)\n]*\)"# : #"(?<!!)\[([^\]\n]*)\]\([^\)\n]*\)"#
            if let match = (try? NSRegularExpression(pattern: pattern))?.matches(in: view.text, range: lines).first(where: {
                $0.range.location <= selected.location && NSMaxRange(selected) <= NSMaxRange($0.range)
            }) {
                let label = match.range(at: 1)
                replace(match.range, source.substring(with: label), selecting: NSRange(location: match.range.location, length: label.length))
            } else {
                // A selected existing image path is already a destination. Otherwise
                // select the destination field so the next paste replaces just that.
                let existing = self == .image && text.range(of: #"(?i)^[^\s()]+\.(png|jpe?g|gif|webp|heic|svg)$"#, options: .regularExpression) != nil
                let label = text.isEmpty ? rawValue : text
                let path = existing ? text : (self == .image ? "image.png" : "https://")
                let before = open + label + "]("
                let next = existing ? NSRange(location: target.location + open.utf16.count, length: label.utf16.count)
                    : NSRange(location: target.location + before.utf16.count, length: path.utf16.count)
                replace(target, before + path + ")", selecting: next)
            }
        }
    }
}
#endif
