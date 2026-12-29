import AppKit
import ToolrollSharedUI

@MainActor
final class GhosttyFind: NSObject, NSSearchFieldDelegate {
    private weak var view: GhosttyInputView?
    private let field = NSSearchField()
    private let count = NSTextField(labelWithString: "")
    private let stack = NSStackView()
    private var bar: NSView?
    private let buttons = NSSegmentedControl(images: ["chevron.up", "chevron.down"].map {
        NSImage(systemSymbolName: $0, accessibilityDescription: $0 == "chevron.up" ? "Previous match" : "Next match")!
    }, trackingMode: .momentary, target: nil, action: nil)
    var total: Int? { didSet { updateCount() } }
    var selected: Int? { didSet { updateCount() } }

    init(view: GhosttyInputView) {
        self.view = view
        super.init()
        field.delegate = self
        field.placeholderString = "Find"
        field.setAccessibilityLabel("Find in terminal")
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let readable = field.widthAnchor.constraint(greaterThanOrEqualToConstant: 88)
        readable.priority = .defaultHigh
        readable.isActive = true
        count.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        count.font = .monospacedDigitSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        count.textColor = .secondaryLabelColor
        count.lineBreakMode = .byTruncatingTail
        buttons.target = self
        buttons.action = #selector(navigate(_:))
        let close = NSButton(image: NSImage(systemSymbolName: "xmark", accessibilityDescription: "Close Find")!,
                             target: self, action: #selector(dismiss))
        close.isBordered = false
        close.widthAnchor.constraint(equalToConstant: DesignTokens.space2xl).isActive = true
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = DesignTokens.spaceXs
        stack.detachesHiddenViews = true
        stack.edgeInsets = NSEdgeInsets(top: 0, left: DesignTokens.spaceSm, bottom: 0, right: DesignTokens.spaceSm)
        for item in [field, count, buttons, close] as [NSView] { stack.addArrangedSubview(item) }
        view.findBar = self
    }

    func show(glass: Bool) {
        guard let view, let window = view.window else { return }
        if bar == nil {
            let background: NSView
            let radius = DesignTokens.spaceXl
            if !glass || NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency {
                let panel = NSView()
                panel.wantsLayer = true
                panel.layer?.cornerRadius = radius
                panel.layer?.backgroundColor = NSColor.controlBackgroundColor.cgColor
                panel.addSubview(stack)
                background = panel
            } else if #available(macOS 26, *) {
                let glass = NSGlassEffectView()
                glass.cornerRadius = radius
                glass.contentView = stack
                background = glass
            } else {
                let material = NSVisualEffectView()
                material.material = .popover
                material.blendingMode = .withinWindow
                material.wantsLayer = true
                material.layer?.cornerRadius = radius
                material.layer?.masksToBounds = true
                material.addSubview(stack)
                background = material
            }
            bar = background
            background.wantsLayer = true
            background.translatesAutoresizingMaskIntoConstraints = false
            stack.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(background)
            let width = background.widthAnchor.constraint(equalToConstant: 340)
            width.priority = .defaultHigh
            NSLayoutConstraint.activate([
                width, background.heightAnchor.constraint(equalToConstant: radius * 2),
                background.topAnchor.constraint(equalTo: view.topAnchor, constant: DesignTokens.spaceSm),
                background.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -DesignTokens.spaceSm),
                background.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: DesignTokens.spaceSm),
                stack.leadingAnchor.constraint(equalTo: background.leadingAnchor),
                stack.trailingAnchor.constraint(equalTo: background.trailingAnchor),
                stack.centerYAnchor.constraint(equalTo: background.centerYAnchor),
            ])
            if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                let spring = CASpringAnimation(perceptualDuration: DesignTokens.motionQuick, bounce: 0)
                spring.keyPath = "transform.translation.x"
                spring.fromValue = DesignTokens.spaceSm
                spring.toValue = 0
                spring.duration = spring.settlingDuration
                background.layer?.add(spring, forKey: "find")
            }
            view.performBindingAction("start_search")
        }
        window.makeFirstResponder(field)
        field.selectText(nil)
    }

    func start(_ needle: String?) {
        if let needle { field.stringValue = needle }
        search()
    }

    static func accepts(_ text: String) -> Bool {
        text.utf8.count <= 1024 && !text.utf8.contains(0)
    }

    private func updateCount() {
        let valid = Self.accepts(field.stringValue)
        buttons.isEnabled = valid && !field.stringValue.isEmpty && total != 0
        count.stringValue = valid ? total.map { total in
            selected.map { "\($0 + 1) of \(total)" } ?? "\(total)"
        } ?? "" : "Shorten search"
        count.isHidden = count.stringValue.isEmpty
    }

    @objc func dismiss() {
        guard bar != nil else { return }
        dismissFromEngine()
        view?.performBindingAction("end_search")
    }

    func dismissFromEngine() {
        guard let bar else { return }
        self.bar = nil
        let restore = field.currentEditor() != nil || (view?.window?.firstResponder as? NSView)?.isDescendant(of: bar) == true
        bar.removeFromSuperview()
        stack.removeFromSuperview()
        if restore, let view, let window = view.window, window.isKeyWindow { window.makeFirstResponder(view) }
    }

    func controlTextDidChange(_ obj: Notification) { search() }

    private func search() {
        guard bar != nil else { return }
        total = nil
        selected = nil
        let text = field.stringValue
        view?.performBindingAction("search:\(Self.accepts(text) ? text : "")")
    }

    func handle(_ event: NSEvent) -> Bool {
        guard bar != nil, field.currentEditor() != nil, event.type == .keyDown, event.window === view?.window else { return false }
        let flags = event.modifierFlags.intersection([.command, .option, .control, .shift])
        if flags == .command && event.commandKey == "f" { field.selectText(nil); return true }
        guard flags == .command || flags == [.command, .shift], event.commandKey == "g" else { return false }
        step(previous: flags.contains(.shift))
        return true
    }

    @objc private func navigate(_ sender: NSSegmentedControl) { step(previous: sender.selectedSegment == 0) }

    private func step(previous: Bool) {
        guard buttons.isEnabled else { return }
        view?.performBindingAction(previous ? "navigate_search:previous" : "navigate_search:next")
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        if selector == #selector(NSResponder.cancelOperation(_:)) { dismiss(); return true }
        guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
        step(previous: NSEvent.modifierFlags.contains(.shift))
        return true
    }
}
