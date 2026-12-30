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

private extension TerminalPaste {
    var macPayload: String? {
        guard requiresReview else { return payload }
        guard let safe = TerminalPaste(singleLine, bracketed: bracketed), !safe.requiresReview else { return nil }
        return safe.payload
    }
}

@MainActor
func makeTerminalPasteAlert(for paste: TerminalPaste) -> NSAlert {
    let alert = NSAlert()
    let lines = paste.lineCount
    alert.messageText = lines > 1 ? "Paste \(lines) lines as one line?" : "Paste into terminal?"
    let changes = [
        paste.strippedMarkers ? "Hidden paste markers were removed." : nil,
        paste.singleLine != paste.text ? "Line breaks and tabs become spaces." : nil,
    ].compactMap { $0 }
    alert.informativeText = changes.joined(separator: " ")
    let scroll = NSTextView.scrollableTextView()
    scroll.frame.size = NSSize(width: 336, height: 88)
    if let preview = scroll.documentView as? NSTextView {
        preview.isEditable = false
        preview.isRichText = false
        preview.font = .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        preview.string = paste.singleLine
    }
    alert.accessoryView = scroll
    alert.addButton(withTitle: "Cancel")
    alert.addButton(withTitle: "Paste")
    return alert
}

@MainActor
func pasteTerminalText(_ source: String, bracketed: Bool, in window: NSWindow, send: @escaping @MainActor (String) -> Void) {
    guard window.attachedSheet == nil, !source.isEmpty else { return }
    guard let paste = TerminalPaste(source, bracketed: bracketed),
          let payload = paste.macPayload else {
        reportRejectedTerminalPaste(sourceBytes: source.utf8.count + (bracketed ? 12 : 0), in: window)
        return
    }
    guard paste.requiresReview else { return send(payload) }
    let alert = makeTerminalPasteAlert(for: paste)
    alert.beginSheetModal(for: window) { response in
        guard response == .alertSecondButtonReturn else { return }
        DispatchQueue.main.async { send(payload) }
    }
}

@MainActor
func reportRejectedTerminalPaste(sourceBytes: Int, in window: NSWindow) {
    guard window.isKeyWindow, window.attachedSheet == nil else { return }
    let alert = NSAlert()
    alert.messageText = "Can’t paste into terminal"
    alert.informativeText = sourceBytes > 16_384
        ? "Text is over 16 KB. Paste a smaller selection."
        : "Remove escape or hidden control characters before pasting."
    alert.addButton(withTitle: "OK")
    alert.beginSheetModal(for: window) { _ in }
}

@MainActor
protocol GhosttyInputTarget: AnyObject {
    var isReadyForOutput: Bool { get }
    var finished: Bool { get }
    var isControlling: Bool { get }
    var onBlockedObserverInput: (() -> Void)? { get }
    var inputEpoch: Int { get }
    var pasteRevision: UInt64 { get }
    var bracketedPaste: Bool { get }
    var applicationCursor: Bool { get }
    var isAlternateScreen: Bool { get }
    var mouseTracking: TerminalMouseTracking { get }
    var mouseSGR: Bool { get }
    var alternateScroll: Bool { get }
    var kittyKeyboardFlags: TerminalKittyKeyboardFlags { get }
    var cols: Int { get }
    var rows: Int { get }
    var mouseCellSize: NSSize? { get }
    var mousePadding: NSSize { get }
    var selectedText: String? { get }
    func send(_ text: String)
    func showFindBar()
}

public enum TerminalOptionAsMeta: String, Codable, CaseIterable, Sendable {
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

    private struct MouseCell: Equatable {
        let col: Int
        let row: Int
    }

    private static let maxScrollStepsPerEvent = 10
    private static let functionalKeyCodes: Set<UInt16> = [
        36, 48, 51, 53, 76, 96, 97, 98, 99, 100, 101, 103, 109, 111,
        114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126,
    ]

    weak var findBar: GhosttyFind?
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
    private var selectingLocally = false
    private var reportedMouseButton: TerminalMouseButton?
    private var reportedMouseEpoch: Int = -1
    private var lastMouseCell: MouseCell?
    private var scrollRemainderY: CGFloat = 0
    private var lastModifierFlags: NSEvent.ModifierFlags = []
    var optionAsMeta: () -> TerminalOptionAsMeta = { TerminalOptionAsMeta.preferred }
    var interpretEvents: (([NSEvent]) -> Void)?
    var readPaste: () -> String? = { NSPasteboard.general.string(forType: .string) }
    var onPromptJump: ((Int16) -> Void)?
    var onSearchNavigate: ((Bool) -> Void)?
    var onClearScreen: (() -> Void)?

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        attachmentChanged?()
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        guard window != nil else {
            unmarkText()
            resetPointerAndModifierState()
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
        resetPointerAndModifierState()
        return super.resignFirstResponder()
    }

    private func resetPointerAndModifierState() {
        selectingLocally = false
        reportedMouseButton = nil
        reportedMouseEpoch = -1
        lastMouseCell = nil
        scrollRemainderY = 0
        lastModifierFlags = []
    }

    private func activeOwner() -> (any GhosttyInputTarget)? {
        guard let owner, focused, owner.isReadyForOutput, !owner.finished else { return nil }
        guard owner.isControlling else {
            owner.onBlockedObserverInput?()
            return nil
        }
        return owner
    }

    private func mouseOwner() -> (any GhosttyInputTarget)? {
        guard let owner, focused, owner.isReadyForOutput, !owner.finished, owner.isControlling else { return nil }
        return owner
    }

    private func isMouseReportingActive(for owner: any GhosttyInputTarget) -> Bool {
        owner.mouseTracking != .none && (controller == nil || isMouseCaptured)
    }

    private func shouldBypassMouseReporting(_ event: NSEvent) -> Bool {
        event.modifierFlags.contains(.shift) || event.modifierFlags.contains(.command)
    }

    private func mouseCell(for event: NSEvent, owner: any GhosttyInputTarget) -> MouseCell {
        let local = convert(event.locationInWindow, from: nil)
        if let cell = viewportCell(at: local) {
            return MouseCell(col: cell.column + 1, row: cell.row + 1)
        }
        let pad = owner.mousePadding
        let cols = max(1, owner.cols), rows = max(1, owner.rows)
        let width = owner.mouseCellSize?.width ?? max(1, bounds.width - pad.width * 2) / CGFloat(cols)
        let height = owner.mouseCellSize?.height ?? max(1, bounds.height - pad.height * 2) / CGFloat(rows)
        return MouseCell(col: min(cols, max(1, Int((local.x - pad.width) / width) + 1)),
                         row: min(rows, max(1, Int((bounds.height - local.y - pad.height) / height) + 1)))
    }

    private func scrollSteps(for event: NSEvent, owner: any GhosttyInputTarget) -> Int {
        if event.phase == .began || event.phase == .ended || event.phase == .cancelled {
            scrollRemainderY = 0
        }
        let deltaY = event.scrollingDeltaY
        guard deltaY != 0 else { return 0 }
        let rawSteps: Int
        if event.hasPreciseScrollingDeltas {
            let cellHeight = max(1, owner.mouseCellSize?.height ?? (max(1, bounds.height - owner.mousePadding.height * 2) / CGFloat(max(1, owner.rows))))
            scrollRemainderY += deltaY
            let whole = Int(scrollRemainderY / cellHeight)
            scrollRemainderY -= CGFloat(whole) * cellHeight
            rawSteps = whole
        } else {
            scrollRemainderY = 0
            let rounded = Int(deltaY.rounded())
            rawSteps = rounded != 0 ? rounded : (deltaY > 0 ? 1 : -1)
        }
        if rawSteps == 0 { return 0 }
        let magnitude = min(abs(rawSteps), Self.maxScrollStepsPerEvent)
        return rawSteps > 0 ? magnitude : -magnitude
    }

    override func layout() {
        super.layout()
        if window != nil, bounds.width > 0, bounds.height > 0, controller != nil, owner?.isReadyForOutput == false {
            attachmentChanged?()
        }
    }

    private func report(_ event: NSEvent, _ button: TerminalMouseButton, _ phase: TerminalMousePhase) -> Bool {
        guard let owner = mouseOwner(), isMouseReportingActive(for: owner) else { return false }
        if phase == .release {
            guard reportedMouseButton == button, reportedMouseEpoch == owner.inputEpoch else { return false }
        } else {
            guard !shouldBypassMouseReporting(event) else { return false }
        }
        if phase == .motion {
            guard owner.mouseTracking == .anyEvent || (button != .none && owner.mouseTracking == .buttonEvent) else { return false }
            if button != .none && (reportedMouseButton != button || reportedMouseEpoch != owner.inputEpoch) { return false }
        }
        let cell = mouseCell(for: event, owner: owner)
        if phase == .motion, cell == lastMouseCell, owner.inputEpoch == reportedMouseEpoch { return true }
        guard let bytes = TerminalCodec.mouse(button: button, phase: phase, col: cell.col, row: cell.row,
            sgr: owner.mouseSGR, alt: event.modifierFlags.contains(.option), control: event.modifierFlags.contains(.control))
        else { return false }
        reportedMouseEpoch = owner.inputEpoch
        lastMouseCell = phase == .release ? nil : cell
        if phase == .press { reportedMouseButton = button }
        owner.send(bytes)
        return true
    }

    private func release(_ event: NSEvent, _ button: TerminalMouseButton) -> Bool {
        guard reportedMouseButton == button else { return false }
        defer { reportedMouseButton = nil }
        _ = report(event, button, .release)
        return true
    }

    private func selectionEvent(_ event: NSEvent) -> NSEvent {
        guard selectingLocally, !event.modifierFlags.contains(.shift), let copy = event.cgEvent?.copy() else { return event }
        copy.flags.insert(.maskShift)
        return NSEvent(cgEvent: copy) ?? event
    }

    override func mouseDown(with event: NSEvent) {
        selectingLocally = isMouseCaptured && (event.modifierFlags.contains(.shift) || mouseOwner() == nil)
        if selectingLocally || !report(event, .left, .press) { super.mouseDown(with: selectionEvent(event)) }
    }

    override func mouseUp(with event: NSEvent) {
        defer { selectingLocally = false }
        if !release(event, .left) { super.mouseUp(with: selectionEvent(event)) }
    }

    override func mouseDragged(with event: NSEvent) {
        if reportedMouseButton == .left { _ = report(event, .left, .motion) }
        else { super.mouseDragged(with: selectionEvent(event)) }
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        if let owner = mouseOwner(), isMouseReportingActive(for: owner), !shouldBypassMouseReporting(event) { return nil }
        return super.menu(for: event)
    }

    override func rightMouseDown(with event: NSEvent) {
        if !report(event, .right, .press) { super.rightMouseDown(with: event) }
    }

    override func rightMouseUp(with event: NSEvent) {
        if !release(event, .right) { super.rightMouseUp(with: event) }
    }

    override func rightMouseDragged(with event: NSEvent) {
        if reportedMouseButton == .right { _ = report(event, .right, .motion) }
        else { super.rightMouseDragged(with: event) }
    }

    override func otherMouseDown(with event: NSEvent) {
        if event.buttonNumber != 2 || !report(event, .middle, .press) { super.otherMouseDown(with: event) }
    }

    override func otherMouseUp(with event: NSEvent) {
        if event.buttonNumber != 2 || !release(event, .middle) { super.otherMouseUp(with: event) }
    }

    override func otherMouseDragged(with event: NSEvent) {
        if reportedMouseButton == .middle { _ = report(event, .middle, .motion) }
        else { super.otherMouseDragged(with: event) }
    }

    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        guard event.type == .mouseMoved, bounds.contains(convert(event.locationInWindow, from: nil)) else { return }
        _ = report(event, .none, .motion)
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        lastMouseCell = nil
    }

    override func scrollWheel(with event: NSEvent) {
        if let owner = mouseOwner(), !shouldBypassMouseReporting(event) {
            if isMouseReportingActive(for: owner) {
                let steps = scrollSteps(for: event, owner: owner)
                guard steps != 0 else { return }
                let cell = mouseCell(for: event, owner: owner)
                let button: TerminalMouseButton = steps > 0 ? .wheelUp : .wheelDown
                if let sequence = TerminalCodec.mouse(button: button, phase: .press, col: cell.col, row: cell.row,
                                                      sgr: owner.mouseSGR, alt: event.modifierFlags.contains(.option), control: event.modifierFlags.contains(.control)) {
                    owner.send(String(repeating: sequence, count: abs(steps)))
                }
                return
            }
            if owner.isAlternateScreen && owner.alternateScroll {
                let steps = scrollSteps(for: event, owner: owner)
                guard steps != 0 else { return }
                let sequence = TerminalCodec.alternateScroll(up: steps > 0, applicationCursor: owner.applicationCursor)
                owner.send(String(repeating: sequence, count: abs(steps)))
                return
            }
        }
        scrollRemainderY = 0
        super.scrollWheel(with: event)
    }

    override func keyDown(with event: NSEvent) {
        guard event.type == .keyDown, event.windowNumber == window?.windowNumber, !event.modifierFlags.contains(.command),
              !interpreting, let owner = activeOwner() else { return }
        let eventType: TerminalKeyEventType = (event.isARepeat && owner.kittyKeyboardFlags.contains(.reportEvents)) ? .repeatPress : .press
        if !hasMarkedText(), let special = encodedKey(event, owner: owner, eventType: eventType) {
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

    override func keyUp(with event: NSEvent) {
        guard event.type == .keyUp, event.windowNumber == window?.windowNumber, !event.modifierFlags.contains(.command),
              !hasMarkedText(), let owner = activeOwner(),
              owner.kittyKeyboardFlags.contains(.reportEvents) else { return }
        if let sequence = encodedKey(event, owner: owner, eventType: .release) {
            owner.send(sequence)
        }
    }

    override func flagsChanged(with event: NSEvent) {
        guard event.type == .flagsChanged, !hasMarkedText(), event.windowNumber == window?.windowNumber else { return }
        let previous = lastModifierFlags
        let current = event.modifierFlags
        lastModifierFlags = current
        guard let isDown = modifierTransition(keyCode: event.keyCode, previous: previous, current: current),
              let owner = activeOwner(),
              owner.kittyKeyboardFlags.contains(.reportAllKeys) else { return }
        let eventType: TerminalKeyEventType = isDown ? .press : .release
        if let sequence = TerminalCodec.modifierKey(
            event.keyCode,
            eventType: eventType,
            kittyFlags: owner.kittyKeyboardFlags,
            shift: current.contains(.shift),
            control: current.contains(.control),
            alt: current.contains(.option),
            superKey: current.contains(.command),
            capsLock: current.contains(.capsLock)
        ) {
            owner.send(sequence)
        }
    }

    private func modifierTransition(
        keyCode: UInt16,
        previous: NSEvent.ModifierFlags,
        current: NSEvent.ModifierFlags
    ) -> Bool? {
        let mask: NSEvent.ModifierFlags
        switch keyCode {
        case 56, 60: mask = .shift
        case 59, 62: mask = .control
        case 58, 61: mask = .option
        case 57: mask = .capsLock
        default: return nil
        }
        guard !current.contains(.command), previous.contains(mask) != current.contains(mask) else { return nil }
        return current.contains(mask)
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

    private func encodedKey(_ event: NSEvent, owner: any GhosttyInputTarget, eventType: TerminalKeyEventType) -> String? {
        let flags = event.modifierFlags
        let optionAsMeta = optionAsMeta().usesOptionAsMeta(flags)
        let isFunctional = Self.functionalKeyCodes.contains(event.keyCode)
        if !isFunctional && eventType != .release {
            if flags.contains(.option) && !optionAsMeta && !flags.contains(.control) {
                return nil
            }
            if (event.characters ?? "").isEmpty && !flags.contains(.control) && !optionAsMeta {
                return nil
            }
        }
        let unshifted = owner.kittyKeyboardFlags.isEmpty ? nil : event.characters(byApplyingModifiers: [])
        let shifted = flags.contains(.shift) ? event.charactersIgnoringModifiers : nil
        return TerminalCodec.key(
            event.keyCode,
            characters: event.charactersIgnoringModifiers,
            applicationCursor: owner.applicationCursor,
            shift: flags.contains(.shift),
            control: flags.contains(.control),
            alt: optionAsMeta,
            kittyFlags: owner.kittyKeyboardFlags,
            eventType: eventType,
            unshiftedCharacters: unshifted,
            shiftedCharacters: shifted,
            text: event.characters,
            capsLock: flags.contains(.capsLock),
            superKey: flags.contains(.command)
        )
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
        if findBar?.handle(event) == true { return true }
        guard event.type == .keyDown, event.windowNumber == window?.windowNumber, let owner, focused,
              !hasMarkedText() else { return false }
        let flags = event.modifierFlags.intersection([.command, .shift, .control, .option])
        let onlyCommand = flags == [.command]
        let commandShift = flags == [.command, .shift]
        let commandControl = flags == [.command, .control]
        if commandControl {
            let lowerIgnored = event.charactersIgnoringModifiers?.lowercased()
            let lowerChars = event.characters?.lowercased()
            if lowerIgnored == "k" || lowerChars == "k" {
                _ = performBindingAction("clear_screen")
                onClearScreen?()
                return true
            }
            return false
        }
        guard onlyCommand || commandShift else { return false }
        let key = event.commandKey
        if (onlyCommand || commandShift) && (key == "=" || key == "+") {
            performBindingAction("increase_font_size:1")
            return true
        }
        if commandShift && key == "g" {
            _ = performBindingAction("navigate_search:previous")
            onSearchNavigate?(false)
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
        case "g":
            _ = performBindingAction("navigate_search:next")
            onSearchNavigate?(true)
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
        case 125:
            _ = jumpToPrompt(by: 1)
            onPromptJump?(1)
            return true
        case 126:
            _ = jumpToPrompt(by: -1)
            onPromptJump?(-1)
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

    static func sanitizedPaste(_ text: String, bracketed: Bool) -> String? {
        TerminalPaste(text, bracketed: bracketed)?.macPayload
    }

    override func paste(_ sender: Any?) {
        guard !hasMarkedText(), let owner = activeOwner(), let window else { return }
        let epoch = owner.inputEpoch
        let revision = owner.pasteRevision
        let bracketed = owner.bracketedPaste
        guard let raw = readPaste(), !raw.isEmpty else { return }
        pasteTerminalText(raw, bracketed: bracketed, in: window) { [weak self, weak owner] payload in
            guard let self, let owner, owner.inputEpoch == epoch,
                  owner.pasteRevision == revision,
                  owner.bracketedPaste == bracketed, !self.hasMarkedText(),
                  self.activeOwner() === owner else { return }
            owner.send(payload)
        }
    }
}
