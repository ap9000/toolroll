import Foundation

public struct TurboInput: Equatable, Sendable {
    public let step: String
    public let more: String?
    public var full: String { more.map { step + "\n" + $0 } ?? step }

    public init?(_ request: TurboRequest) {
        guard !request.hidden,
              let object = try? JSONSerialization.jsonObject(with: Data(request.detail.utf8)) as? [String: Any],
              object.count == 2, let tool = object["tool"] as? String,
              !tool.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let input = object["input"] else { return nil }

        var fields = input as? [String: Any] ?? [:]
        if tool == "Bash", let command = fields["command"] as? String, !command.isEmpty {
            step = command.visibleLines
            fields.removeValue(forKey: "command")
        } else if ["Read", "Write", "Edit", "MultiEdit"].contains(tool),
                  let path = fields["file_path"] as? String, !path.isEmpty {
            step = "\(tool) \(path)".visibleLines
            fields.removeValue(forKey: "file_path")
        } else {
            step = (tool + "\n" + Self.lines(input)).visibleLines
            more = nil
            return
        }
        more = fields.isEmpty ? nil : Self.lines(fields).visibleLines
    }

    private static func lines(_ value: Any, indent: String = "") -> String {
        if let fields = value as? [String: Any] {
            if fields.isEmpty { return "{}" }
            let priority = ["old_string": 0, "new_string": 1]
            return fields.sorted { (priority[$0.key] ?? 2, $0.key) < (priority[$1.key] ?? 2, $1.key) }.map { key, value in
                let label = ["old_string": "Before", "new_string": "After", "replace_all": "Replace all"][key] ?? key
                return field(label, value: value, indent: indent)
            }.joined(separator: "\n")
        }
        if let items = value as? [Any] {
            if items.isEmpty { return "[]" }
            return items.enumerated().map { field("\($0.offset + 1)", value: $0.element, indent: indent) }.joined(separator: "\n")
        }
        if let text = value as? String { return text.isEmpty ? "\"\"" : text }
        if let number = value as? NSNumber {
            return CFGetTypeID(number) == CFBooleanGetTypeID() ? String(number.boolValue) : number.stringValue
        }
        return "null"
    }

    private static func field(_ label: String, value: Any, indent: String) -> String {
        let nested = value is [String: Any] || value is [Any]
        let text = lines(value, indent: indent + "  ")
        let separator = nested || text.contains("\n") ? ":\n" : ": "
        return indent + label + separator + text
    }
}
