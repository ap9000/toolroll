import ApplicationServices
import AXorcist
import Foundation

@MainActor
enum ComputerUseAX {
    private static let roles: Set<String> = [
        "AXTextField", "AXTextArea", "AXComboBox", "AXButton", "AXCheckBox", "AXRadioButton",
        "AXMenuItem", "AXPopUpButton", "AXLink", "AXCell", "AXRow", "AXStaticText", "AXGroup",
        "AXImage", "AXScrollArea"
    ]

    private static func number(_ element: AXUIElement) throws -> CGWindowID {
        typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else {
            throw ComputerUseCause.focus
        }
        let getWindow = unsafeBitCast(symbol, to: GetWindow.self)
        var id: CGWindowID = 0
        guard getWindow(element, &id) == .success, id != 0 else { throw ComputerUseCause.focus }
        return id
    }

    static func secureSubrole(_ name: String) -> Bool { name == kAXSecureTextFieldSubrole }

    private static func secure(_ item: Element) throws -> Bool {
        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(item.underlyingElement, kAXSubroleAttribute as CFString, &value) {
        case .success:
            guard let name = value as? String else { throw ComputerUseCause.focus }
            return secureSubrole(name)
        case .attributeUnsupported, .noValue: return false
        default: throw ComputerUseCause.focus
        }
    }

    private static func belongs(_ item: Element, to root: Element, _ pid: pid_t) -> Bool {
        guard item.pid() == pid else { return false }
        if item == root { return true }
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(item.underlyingElement, kAXWindowAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return false }
        return CFEqual(value, root.underlyingElement)
    }

    @discardableResult
    static func check(_ window: ComputerUseWindow) throws -> Element {
        let raw = AXUIElementCreateApplication(window.pid)
        AXUIElementSetMessagingTimeout(raw, 0.15)
        let app = Element(raw)
        guard let root = app.focusedWindow(), root.pid() == window.pid,
              try number(root.underlyingElement) == window.id, let focused = app.focusedUIElement(),
              belongs(focused, to: root, window.pid) else { throw ComputerUseCause.focus }
        if try secure(focused) { throw ComputerUseCause.secure }
        guard let role = focused.role(), roles.contains(role), focused.isEnabled() == true else { throw ComputerUseCause.focus }
        return root
    }

    static func tree(_ window: ComputerUseWindow, validate: () throws -> Void) async throws -> [[String: Any]] {
        try validate()
        let root = try check(window)
        var stack: [(Element, Int?)] = [(root, nil)]
        var seen = Set<Element>()
        var rows: [[String: Any]] = []
        var remaining = 600_000
        while let (item, parent) = stack.popLast(), rows.count < 2048, seen.count < 4096 {
            await Task.yield()
            try Task.checkCancellation()
            if seen.count.isMultiple(of: 32) { try validate() }
            guard seen.insert(item).inserted, belongs(item, to: root, window.pid), try !secure(item),
                  let role = item.role(), role != "AXApplication" else { continue }
            var next = parent
            if roles.contains(role) {
                var row: [String: Any] = ["role": role, "parent": parent as Any? ?? NSNull()]
                for (key, text) in [("title", item.title()), ("value", item.value() as? String)] {
                    guard let text, text.utf16.count <= 8192, text.utf8.count <= remaining else { continue }
                    remaining -= text.utf8.count
                    row[key] = text
                }
                guard belongs(item, to: root, window.pid), try !secure(item) else { throw ComputerUseCause.secure }
                next = rows.count
                rows.append(row)
            }
            if let children = item.children(strict: true) {
                for child in children.prefix(4096 - stack.count).reversed() { stack.append((child, next)) }
            }
        }
        return rows
    }
}
