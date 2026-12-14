import AppKit
import GhosttyTerminal

@MainActor
func confirmTerminalLink(_ link: String, in window: NSWindow?, open: @escaping (URL) -> Void) {
    guard let window, window.isKeyWindow, window.attachedSheet == nil,
          link.utf8.count <= 2048, !link.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
          let url = URL(string: link, encodingInvalidCharacters: false),
          ["https", "http"].contains(url.scheme?.lowercased()), url.host != nil,
          url.user == nil, url.password == nil else { return }
    let alert = NSAlert()
    alert.messageText = "Open link in browser?"
    alert.informativeText = url.absoluteString
    alert.addButton(withTitle: "Cancel")
    alert.addButton(withTitle: "Open")
    alert.beginSheetModal(for: window) { response in
        if response == .alertSecondButtonReturn { open(url) }
    }
}

@MainActor
protocol GhosttyInputTarget: AnyObject {
    var isReadyForOutput: Bool { get }
    var finished: Bool { get }
    var isControlling: Bool { get }
    var onBlockedObserverInput: (() -> Void)? { get }
    var inputEpoch: Int { get }
    var bracketedPaste: Bool { get }
    var applicationCursor: Bool { get }
    var selectedText: String? { get }
    func send(_ text: String)
    func showFindBar()
}

@MainActor
final class GhosttyInputView: AppTerminalView {
    weak var owner: (any GhosttyInputTarget)?
    var attachmentChanged: (() -> Void)?
    private var focused: Bool {
        guard let window else { return false }
        return window.isKeyWindow && window.isVisible && window.firstResponder === self
            && !isHiddenOrHasHiddenAncestor && window.attachedSheet == nil
    }
    private var interpreting = false
    private var monitor: Any?
    var readPaste: () -> String? = { NSPasteboard.general.string(forType: .string) }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        attachmentChanged?()
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        guard window != nil else { return }
        unregisterDraggedTypes()
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.focused, event.window === self.window,
                  !event.modifierFlags.contains(.command) else { return event }
            self.keyDown(with: event)
            return nil
        }
    }

    isolated deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }

    private func activeOwner() -> (any GhosttyInputTarget)? {
        guard let owner, focused, owner.isReadyForOutput, !owner.finished else { return nil }
        guard owner.isControlling else {
            owner.onBlockedObserverInput?()
            return nil
        }
        return owner
    }

    override func layout() {
        super.layout()
        if window != nil, bounds.width > 0, bounds.height > 0, controller != nil, owner?.isReadyForOutput == false {
            attachmentChanged?()
        }
    }

    override func keyDown(with event: NSEvent) {
        guard event.type == .keyDown, event.windowNumber == window?.windowNumber, !event.modifierFlags.contains(.command),
              !interpreting, let owner = activeOwner() else { return }
        if !hasMarkedText(), let special = encodedKey(event, applicationCursor: owner.applicationCursor) {
            owner.send(special)
            return
        }
        interpreting = true
        defer { interpreting = false }
        interpretKeyEvents([event])
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        guard interpreting, let owner = activeOwner(),
              let text = (string as? NSAttributedString)?.string ?? string as? String else { return }
        unmarkText()
        owner.send(text)
    }

    override func doCommand(by selector: Selector) {}

    private func encodedKey(_ event: NSEvent, applicationCursor: Bool) -> String? {
        let flags = event.modifierFlags
        let modifier = 1 + (flags.contains(.shift) ? 1 : 0) + (flags.contains(.option) ? 2 : 0)
            + (flags.contains(.control) ? 4 : 0)
        let meta = flags.contains(.option) ? "\u{1b}" : ""
        switch event.keyCode {
        case 36, 76: return meta + "\r"
        case 48: return flags.contains(.shift) ? "\u{1b}[Z" : meta + "\t"
        case 51: return meta + (flags.contains(.control) ? "\u{08}" : "\u{7f}")
        case 53: return "\u{1b}"
        default: break
        }
        let arrows: [UInt16: String] = [123: "D", 124: "C", 125: "B", 126: "A", 115: "H", 119: "F"]
        let functions: [UInt16: String] = [122: "P", 120: "Q", 99: "R", 118: "S"]
        if let final = arrows[event.keyCode] ?? functions[event.keyCode] {
            if modifier > 1 { return "\u{1b}[1;\(modifier)\(final)" }
            return (applicationCursor || functions[event.keyCode] != nil ? "\u{1b}O" : "\u{1b}[") + final
        }
        let numbered: [UInt16: Int] = [114: 2, 117: 3, 116: 5, 121: 6, 96: 15, 97: 17, 98: 18,
                                      100: 19, 101: 20, 109: 21, 103: 23, 111: 24]
        if let code = numbered[event.keyCode] {
            return "\u{1b}[\(code)" + (modifier == 1 ? "~" : ";\(modifier)~")
        }
        if flags.contains(.control), let key = event.charactersIgnoringModifiers?.uppercased().utf8.first {
            if key == 63 { return meta + "\u{7f}" }
            if key == 32 || (64...95).contains(key) { return meta + String(UnicodeScalar(key & 31)) }
            if key == 47 { return meta + "\u{1f}" }
        }
        return nil
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.type == .keyDown, event.windowNumber == window?.windowNumber, let owner, focused,
              event.modifierFlags.contains(.command),
              event.modifierFlags.isDisjoint(with: [.option, .control]), !hasMarkedText() else { return false }
        switch event.charactersIgnoringModifiers?.lowercased() {
        case "c": copy(self)
        case "v": paste(self)
        case "a": selectAll(self)
        case "f": owner.showFindBar()
        case "=", "+": performBindingAction("increase_font_size:1")
        case "-": performBindingAction("decrease_font_size:1")
        case "0": performBindingAction("reset_font_size")
        default: return false
        }
        return true
    }

    override func copy(_ sender: Any?) {
        guard let text = owner?.selectedText, !text.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    override func paste(_ sender: Any?) {
        guard !hasMarkedText(), let owner = activeOwner(), let window,
              let text = readPaste(), !text.isEmpty else { return }
        let epoch = owner.inputEpoch
        let send = { [weak self, weak owner] in
            guard let self, let owner, owner.inputEpoch == epoch, self.activeOwner() === owner else { return }
            owner.send(owner.bracketedPaste ? "\u{1b}[200~\(text)\u{1b}[201~" : text)
        }
        guard text.rangeOfCharacter(from: .controlCharacters) != nil else { return send() }
        let alert = NSAlert()
        alert.messageText = "Paste into terminal?"
        alert.informativeText = "Line breaks or control characters can run commands."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Paste")
        alert.beginSheetModal(for: window) { response in
            if response == .alertSecondButtonReturn { send() }
        }
    }
}
