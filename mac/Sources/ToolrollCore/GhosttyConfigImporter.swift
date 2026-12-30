import Darwin
import Foundation
import GhosttyTheme

public struct GhosttyConfigImporter {
    public let settings: TerminalSettings
    public let imported: [String: String]
    public let ignored: [String]
    private static let limit = 128 * 1024

    public enum Failure: LocalizedError {
        case invalidFile
        public var errorDescription: String? {
            "Choose a UTF-8 config file up to 128 KB. Links and folders aren’t supported."
        }
    }

    @MainActor public static func preview(_ url: URL, over base: TerminalSettings) throws -> Self {
        guard url.isFileURL, !url.path.utf8.contains(0) else { throw Failure.invalidFile }
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw Failure.invalidFile }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_size >= 0, info.st_size <= limit else { throw Failure.invalidFile }
        let data = try file.read(upToCount: limit + 1) ?? Data()
        guard data.count == info.st_size, let source = String(data: data, encoding: .utf8),
              !source.utf8.contains(0) else { throw Failure.invalidFile }
        var s = base.validated()
        var imported = [String: String]()
        var ignored = Set<String>()
        for line in source.split(whereSeparator: \.isNewline) {
            let parts = line.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespaces) }
            let key = parts[0]
            if key.isEmpty || key.hasPrefix("#") { continue }
            guard key.utf8.count <= 64, key.utf8.allSatisfy({ (97...122).contains($0) || $0 == 45 || (48...57).contains($0) })
            else { ignored.insert("Invalid setting"); continue }
            guard parts.count == 2, parts[1].utf8.count <= 256 else { ignored.insert(key); continue }
            var value = parts[1]
            if value.count >= 2, value.first == "\"", value.last == "\"" { value = String(value.dropFirst().dropLast()) }
            let accepted: String
            switch key {
            case "font-family":
                guard TerminalSettings.installedFamily(value) else { ignored.insert(key); continue }
                s.fontFamily = value
                accepted = value
            case "font-size":
                guard let size = Double(value), size.isFinite else { ignored.insert(key); continue }
                s.fontSize = min(24, max(10, size))
                accepted = "\(s.fontSize) pt"
            case "font-feature":
                guard ["-liga", "-calt", "-dlig", "+liga", "+calt", "+dlig"].contains(value) else { ignored.insert(key); continue }
                s.ligatures = value.first == "+"
                accepted = s.ligatures ? "Ligatures on" : "Ligatures off"
            case "adjust-cell-height":
                guard value.last == "%", let n = Int(value.dropLast()) else { ignored.insert(key); continue }
                s.lineHeightPercent = min(50, max(0, n))
                accepted = "\(s.lineHeightPercent)%"
            case "cursor-style":
                guard let cursor = TerminalSettings.Cursor(rawValue: value) else { ignored.insert(key); continue }
                s.cursor = cursor
                accepted = value
            case "cursor-style-blink":
                guard let blink = Bool(value) else { ignored.insert(key); continue }
                s.blink = blink
                accepted = value
            case "window-padding-x", "window-padding-y":
                guard let n = Int(value) else { ignored.insert(key); continue }
                let padding = min(32, max(0, n))
                if key == "window-padding-x" { s.paddingX = padding } else { s.paddingY = padding }
                accepted = "\(padding) pt"
            case "scrollback-limit":
                guard let n = Int(value) else { ignored.insert(key); continue }
                s.scrollbackBytes = min(32 << 20, max(1 << 20, n))
                accepted = "\(s.scrollbackBytes) bytes"
            case "copy-on-select":
                guard value == "false" || value == "clipboard" else { ignored.insert(key); continue }
                s.copyOnSelect = value == "clipboard"
                accepted = value
            case "macos-option-as-alt":
                switch value {
                case "true": s.optionAsMeta = .both
                case "false": s.optionAsMeta = .off
                case "left": s.optionAsMeta = .left
                case "right": s.optionAsMeta = .right
                default: ignored.insert(key); continue
                }
                accepted = s.optionAsMeta.rawValue
            case "theme":
                guard let pair = themes(value) else { ignored.insert(key); continue }
                s.useGhosttyTheme = true
                (s.lightTheme, s.darkTheme) = pair
                accepted = value
            case "bell-features":
                switch value {
                case "audio": s.bell = .visualAndSound
                case "no-audio": s.bell = .visual
                case "none": s.bell = .off
                default: ignored.insert(key); continue
                }
                accepted = s.bell == .visualAndSound ? "Visual and sound" : s.bell.rawValue
            default: ignored.insert(key); continue
            }
            imported[key] = accepted
        }
        return Self(settings: s, imported: imported, ignored: ignored.sorted())
    }

    private static func themes(_ value: String) -> (String, String)? {
        if let name = GhosttyThemeCatalog.theme(named: value)?.name { return (name, name) }
        let parts = value.split(separator: ",", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        guard parts.count == 2, let light = parts.first(where: { $0.hasPrefix("light:") }),
              let dark = parts.first(where: { $0.hasPrefix("dark:") }),
              let a = GhosttyThemeCatalog.theme(named: String(light.dropFirst(6))),
              let b = GhosttyThemeCatalog.theme(named: String(dark.dropFirst(5))) else { return nil }
        return (a.name, b.name)
    }
}
