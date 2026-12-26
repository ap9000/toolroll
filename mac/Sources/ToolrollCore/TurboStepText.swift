import Foundation
import ToolrollShared

public struct TurboStepText {
    public let preview: String
    public let full: String
    public let reason: String
    public let canAllow: Bool

    public init(_ request: TurboRequest) {
        guard !request.hidden,
              let object = try? JSONSerialization.jsonObject(with: Data(request.detail.utf8)) as? [String: Any],
              let tool = object["tool"] as? String, !tool.isEmpty,
              let input = object["input"], object.count == 2 else {
            preview = request.hidden ? request.title : "Requested a tool"
            full = preview
            reason = request.hidden ? request.reason : "Toolroll can’t show the full input."
            canAllow = false
            return
        }

        canAllow = true
        reason = request.reason
        var fields = input as? [String: Any] ?? [:]
        if tool == "Bash", let command = fields["command"] as? String, !command.isEmpty {
            preview = command
            fields.removeValue(forKey: "command")
        } else if let path = fields["file_path"] as? String, ["Read", "Write", "Edit", "MultiEdit"].contains(tool) {
            preview = "\(tool) \(path)"
            fields.removeValue(forKey: "file_path")
        } else {
            let lines = Self.lines(input)
            preview = lines.isEmpty ? tool : tool + "\n" + lines
            full = preview
            return
        }
        full = fields.isEmpty ? preview : preview + "\n" + Self.lines(fields)
    }

    private static func lines(_ value: Any, indent: String = "") -> String {
        if let fields = value as? [String: Any] {
            let priority = ["old_string": 0, "new_string": 1]
            return fields.sorted { (priority[$0.key] ?? 2, $0.key) < (priority[$1.key] ?? 2, $1.key) }.map { key, value in
                let label = ["old_string": "Before", "new_string": "After", "replace_all": "Replace all"][key] ?? key
                return field(label, value: value, indent: indent)
            }.joined(separator: "\n")
        }
        if let items = value as? [Any] {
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
        if nested && text.isEmpty { return indent + label + ": (empty)" }
        let separator = nested || text.contains("\n") ? ":\n" : ": "
        return indent + label + separator + text
    }
}
