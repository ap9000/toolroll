import ToolrollShared
import AppKit
import GhosttyTerminal

extension NSEvent {
    var commandKey: String {
        let printed = charactersIgnoringModifiers ?? ""
        return ["=", "+", "-", "0"].contains(printed) ? printed : characters?.lowercased() ?? ""
    }
}

@MainActor
func confirmTerminalLink(_ link: String, in window: NSWindow?, open: @escaping (URL) -> Void) {
    guard let window, window.isKeyWindow, window.attachedSheet == nil,
          let url = TerminalCodec.link(link) else { return }
    let alert = NSAlert()
    alert.messageText = "Open link in browser?"
    alert.informativeText = url.absoluteString
    alert.addButton(withTitle: "Cancel")
    alert.addButton(withTitle: "Open")
    alert.beginSheetModal(for: window) { response in
        if response == .alertSecondButtonReturn, TerminalCodec.link(link) == url { open(url) }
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

public enum TerminalOptionAsMeta: String, CaseIterable, Sendable {
    case left, right, both, off

    public static let preferenceKey = "terminalOptionAsMeta"
    public static var preferred: Self {
        Self(rawValue: UserDefaults.standard.string(forKey: preferenceKey) ?? "") ?? .left
    }

    public func usesOptionAsMeta(_ flags: NSEvent.ModifierFlags) -> Bool {
        guard flags.contains(.option) else { return false }
        let left = flags.rawValue & UInt(NX_DEVICELALTKEYMASK) != 0
        let right = flags.rawValue & UInt(NX_DEVICERALTKEYMASK) != 0
        switch self {
        case .off: return false
        case .both: return true
        case .left: return left || !right
        case .right: return right
        }
    }
}

@MainActor
final class GhosttyInputView: AppTerminalView, NSUserInterfaceValidations {
    private struct InputBinding {
        let owner: ObjectIdentifier
        let epoch: Int
    }

    weak var owner: (any GhosttyInputTarget)?
    var attachmentChanged: (() -> Void)?
    private var focused: Bool {
        guard let window else { return false }
        return window.isKeyWindow && window.isVisible && window.firstResponder === self
            && !isHiddenOrHasHiddenAncestor && window.attachedSheet == nil
    }
    private var interpreting = false
    private var activeBinding: InputBinding?
    private var compositionBinding: InputBinding?
    private var monitor: Any?
    var optionAsMeta: () -> TerminalOptionAsMeta = { TerminalOptionAsMeta.preferred }
    var interpretEvents: (([NSEvent]) -> Void)?
    var readPaste: () -> String? = { NSPasteboard.general.string(forType: .string) }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        attachmentChanged?()
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        guard window != nil else {
            unmarkText()
            return
        }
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

    override func resignFirstResponder() -> Bool {
        unmarkText()
        return super.resignFirstResponder()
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
        activeBinding = InputBinding(owner: ObjectIdentifier(owner), epoch: owner.inputEpoch)
        defer {
            interpreting = false
            activeBinding = nil
        }
        if let interpretEvents {
            interpretEvents([event])
        } else {
            interpretKeyEvents([event])
        }
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        if interpreting {
            guard let binding = activeBinding,
                  let owner = activeOwner(),
                  ObjectIdentifier(owner) == binding.owner,
                  owner.inputEpoch == binding.epoch else {
                unmarkText()
                return
            }
            super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
            compositionBinding = hasMarkedText() ? binding : nil
            return
        }
        guard hasMarkedText(), let binding = compositionBinding else { return }
        guard let owner = activeOwner(),
              ObjectIdentifier(owner) == binding.owner,
              owner.inputEpoch == binding.epoch else {
            unmarkText()
            return
        }
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        if !hasMarkedText() { compositionBinding = nil }
    }

    override func unmarkText() {
        compositionBinding = nil
        super.unmarkText()
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        guard let text = (string as? NSAttributedString)?.string ?? string as? String else { return }
        if interpreting {
            guard let binding = activeBinding,
                  let owner = activeOwner(),
                  ObjectIdentifier(owner) == binding.owner,
                  owner.inputEpoch == binding.epoch else {
                unmarkText()
                return
            }
            unmarkText()
            if !text.isEmpty { owner.send(text) }
            return
        }
        guard hasMarkedText(), let binding = compositionBinding else { return }
        unmarkText()
        guard let owner = activeOwner(),
              ObjectIdentifier(owner) == binding.owner,
              owner.inputEpoch == binding.epoch else { return }
        if !text.isEmpty { owner.send(text) }
    }

    override func doCommand(by selector: Selector) {}

    private func encodedKey(_ event: NSEvent, applicationCursor: Bool) -> String? {
        let flags = event.modifierFlags
        let optionAsMeta = optionAsMeta().usesOptionAsMeta(flags)
        return TerminalCodec.key(event.keyCode, characters: event.charactersIgnoringModifiers,
                                 applicationCursor: applicationCursor, shift: flags.contains(.shift),
                                 control: flags.contains(.control), alt: optionAsMeta)
    }

    func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
        switch item.action {
        case #selector(copy(_:)):
            return focused && owner?.selectedText?.isEmpty == false
        case #selector(paste(_:)):
            return focused && owner?.isReadyForOutput == true && owner?.finished == false && owner?.isControlling == true
        case #selector(selectAll(_:)):
            return focused && owner?.isReadyForOutput == true
        default:
            return responds(to: item.action)
        }
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.type == .keyDown, event.windowNumber == window?.windowNumber, let owner, focused,
              !hasMarkedText() else { return false }
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let onlyCommand = flags == [.command]
        let commandShift = flags == [.command, .shift]
        guard onlyCommand || commandShift else { return false }
        let key = event.commandKey
        if (onlyCommand || commandShift) && (key == "=" || key == "+") {
            performBindingAction("increase_font_size:1")
            return true
        }
        guard onlyCommand else { return false }
        switch key {
        case "c":
            guard owner.selectedText?.isEmpty == false else { return false }
            copy(self)
            return true
        case "v":
            paste(self)
            return true
        case "a":
            selectAll(self)
            return true
        case "f":
            owner.showFindBar()
            return true
        case "-":
            performBindingAction("decrease_font_size:1")
            return true
        case "0":
            performBindingAction("reset_font_size")
            return true
        default:
            break
        }
        switch event.keyCode {
        case 51:
            activeOwner()?.send("\u{15}")
            return true
        case 123:
            activeOwner()?.send("\u{01}")
            return true
        case 124:
            activeOwner()?.send("\u{05}")
            return true
        default:
            return false
        }
    }

    override func copy(_ sender: Any?) {
        guard let text = owner?.selectedText, !text.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    static func sanitizedPaste(_ text: String, bracketed: Bool) -> String {
        guard bracketed else { return text }
        let cleaned = text
            .replacingOccurrences(of: "\u{1b}[200~", with: "")
            .replacingOccurrences(of: "\u{1b}[201~", with: "")
        return "\u{1b}[200~\(cleaned)\u{1b}[201~"
    }

    override func paste(_ sender: Any?) {
        guard !hasMarkedText(), let owner = activeOwner(), let window,
              let text = readPaste(), !text.isEmpty else { return }
        let epoch = owner.inputEpoch
        let send = { [weak self, weak owner] in
            guard let self, let owner, owner.inputEpoch == epoch, self.activeOwner() === owner else { return }
            owner.send(Self.sanitizedPaste(text, bracketed: owner.bracketedPaste))
        }
        guard text.rangeOfCharacter(from: .controlCharacters) != nil else { return send() }
        let alert = NSAlert()
        alert.messageText = "Paste into terminal?"
        alert.informativeText = "Line breaks or control characters can run commands."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Paste")
        alert.beginSheetModal(for: window) { response in
            guard response == .alertSecondButtonReturn else { return }
            DispatchQueue.main.async { send() }
        }
    }
}
