import Foundation

public enum CanvasSlides {
    /// Match slides.ts, including the separators in the original deck template.
    public static func split(title: String, body: String) -> [String] {
        var result = [String](), lines = [String]()
        var fence: PageCitations.Fence?
        var heading = false
        func slide() -> String {
            while lines.last?.trimmingCharacters(in: .whitespaces).isEmpty == true { lines.removeLast() }
            return lines.joined(separator: "\n")
        }
        for raw in body.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r" || $0 == "\r\n" }) {
            let line = String(raw)
            let marker = PageCitations.Fence(line)
            if let open = fence {
                if marker?.closes(open) == true { fence = nil }
            } else if let marker {
                fence = marker
            } else {
                if !heading && lines.isEmpty && (line.trimmingCharacters(in: .whitespaces).isEmpty || line == "# " + title) { continue }
                if line.prefixMatch(of: /[ ]{0,3}##(?:[ \t]|$)/) != nil {
                    if heading { result.append(slide()); lines.removeAll() }
                    heading = true
                }
                if line.wholeMatch(of: /[ ]{0,3}---[ \t]*/) != nil { continue }
            }
            lines.append(line)
        }
        result.append(slide())
        return result
    }
}
