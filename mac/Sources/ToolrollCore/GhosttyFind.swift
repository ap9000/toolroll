import AppKit

@MainActor
final class GhosttyFind: NSObject, NSSearchFieldDelegate, NSPopoverDelegate {
    private weak var view: GhosttyInputView?
    private let popover = NSPopover()
    private let field = NSSearchField()
    private let count = NSTextField(labelWithString: "")
    var total: Int? { didSet { updateCount() } }
    var selected: Int? { didSet { updateCount() } }

    init(view: GhosttyInputView) {
        self.view = view
        super.init()
        field.delegate = self
        field.placeholderString = "Find"
        field.widthAnchor.constraint(greaterThanOrEqualToConstant: 156).isActive = true
        count.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        count.textColor = .secondaryLabelColor
        count.setContentHuggingPriority(.required, for: .horizontal)
        let buttons = NSSegmentedControl(images: ["chevron.up", "chevron.down"].map {
            NSImage(systemSymbolName: $0, accessibilityDescription: $0 == "chevron.up" ? "Previous" : "Next")!
        }, trackingMode: .momentary, target: self, action: #selector(navigate(_:)))
        let stack = NSStackView(views: [field, count, buttons])
        stack.spacing = 6
        stack.edgeInsets = NSEdgeInsets(top: 8, left: 10, bottom: 8, right: 10)
        stack.setFrameSize(stack.fittingSize)
        let content = NSViewController()
        content.view = stack
        popover.contentViewController = content
        popover.behavior = .transient
        popover.animates = false
        popover.delegate = self
    }

    func show() {
        guard let view else { return }
        popover.show(relativeTo: view.bounds, of: view, preferredEdge: .maxY)
        field.window?.makeFirstResponder(field)
        view.performBindingAction("start_search")
    }

    func start(_ needle: String?) {
        if let needle { field.stringValue = needle }
        search()
    }

    private func updateCount() {
        count.stringValue = total.map { total in
            selected.map { "\($0 + 1) of \(total)" } ?? "\(total)"
        } ?? ""
    }

    func dismiss() { popover.close() }

    func popoverDidClose(_ notification: Notification) {
        view?.performBindingAction("end_search")
        if let view, let window = view.window, window.isKeyWindow {
            window.makeFirstResponder(view)
        }
    }

    func controlTextDidChange(_ obj: Notification) { search() }

    private func search() {
        guard !field.stringValue.utf8.contains(0) else { return }
        view?.performBindingAction("search:\(field.stringValue)")
    }

    @objc private func navigate(_ sender: NSSegmentedControl) {
        view?.performBindingAction(sender.selectedSegment == 0 ? "navigate_search:previous" : "navigate_search:next")
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        if selector == #selector(NSResponder.cancelOperation(_:)) { dismiss(); return true }
        guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
        view?.performBindingAction(NSEvent.modifierFlags.contains(.shift) ? "navigate_search:previous" : "navigate_search:next")
        return true
    }
}
