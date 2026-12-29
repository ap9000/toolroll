import Foundation

/// Deterministic 2-letter monogram and palette index for a repository or project name.
public enum RepoPill {
    public static let paletteCount = 8

    /// Returns a concise 2-letter uppercase monogram for a project name (e.g. "toolroll" -> "TR",
    /// "acme" -> "AC", "mobile-sync" -> "MS", "api-gateway" -> "AG").
    public static func initials(for project: String?) -> String {
        guard let raw = project?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return "WS"
        }
        let leaf = lastPathComponent(raw)
        let normalized = leaf.lowercased()
        if normalized == "toolroll" {
            return "TR"
        }

        let tokens = splitTokens(leaf)
        if tokens.count >= 2,
           let first = tokens[0].first,
           let second = tokens[1].first {
            return String([first, second]).uppercased()
        }

        let alnum = leaf.filter { $0.isLetter || $0.isNumber }
        if alnum.count >= 2 {
            return String(alnum.prefix(2)).uppercased()
        }
        if let only = alnum.first {
            return String(only).uppercased()
        }
        return "WS"
    }

    /// Deterministic palette index in `0..<paletteCount` using stable FNV-1a 32-bit hashing with avalanche mixing.
    public static func tintIndex(for project: String?) -> Int {
        guard let raw = project?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return 0
        }
        let leaf = lastPathComponent(raw).lowercased()
        var hash: UInt32 = 2_166_136_261
        for byte in leaf.utf8 {
            hash ^= UInt32(byte)
            hash = hash &* 16_777_619
        }
        hash ^= hash >> 16
        hash = hash &* 0x85eb_ca6b
        hash ^= hash >> 13
        hash = hash &* 0xc2b2_ae35
        hash ^= hash >> 16
        return Int(hash % UInt32(paletteCount))
    }

    /// Formats a relative timestamp concisely for row trailing edges ("4m ago" -> "4m").
    public static func compactAge(_ raw: String?) -> String {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return ""
        }
        let lowered = trimmed.lowercased()
        if lowered == "just now" || lowered == "now" || lowered == "0s" || lowered == "0m" {
            return "now"
        }
        if trimmed.hasSuffix(" ago") {
            return String(trimmed.dropLast(4)).trimmingCharacters(in: .whitespaces)
        }
        return trimmed
    }

    private static func lastPathComponent(_ path: String) -> Substring {
        var trimmed = path[...]
        while trimmed.last == "/" && trimmed.count > 1 {
            trimmed = trimmed.dropLast()
        }
        if let slash = trimmed.lastIndex(of: "/") {
            let after = trimmed.index(after: slash)
            if after < trimmed.endIndex {
                return trimmed[after...]
            }
        }
        return trimmed
    }

    private static func splitTokens(_ input: Substring) -> [String] {
        var result: [String] = []
        var current = ""

        func flush() {
            let cleaned = current.filter { $0.isLetter || $0.isNumber }
            if !cleaned.isEmpty { result.append(cleaned) }
            current = ""
        }

        var previousWasLower = false
        for char in input {
            if char == "-" || char == "_" || char == "." || char == "/" || char.isWhitespace {
                flush()
                previousWasLower = false
                continue
            }
            if previousWasLower && char.isUppercase {
                flush()
            }
            current.append(char)
            previousWasLower = char.isLowercase
        }
        flush()
        return result
    }
}

/// Suppresses default/primary host labels on list rows and surfaces only non-default hosts.
public enum HostBadgePolicy {
    private static let localAliases: Set<String> = [
        "local",
        "localhost",
        "this mac",
        "127.0.0.1",
        "::1",
    ]

    /// Returns a concise host label only when `host` is present and differs from `defaultHost`.
    /// Returns `nil` when `host` matches `defaultHost`, is empty, or represents the local default machine.
    public static func nonDefaultHost(host: String?, defaultHost: String?) -> String? {
        guard let trimmedHost = host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmedHost.isEmpty else {
            return nil
        }

        let normalizedHost = normalize(trimmedHost)
        if localAliases.contains(normalizedHost) {
            return nil
        }

        if let trimmedDefault = defaultHost?.trimmingCharacters(in: .whitespacesAndNewlines),
           !trimmedDefault.isEmpty {
            let normalizedDefault = normalize(trimmedDefault)
            if normalizedHost == normalizedDefault {
                return nil
            }
        }

        return stripLocalSuffix(trimmedHost)
    }

    private static func normalize(_ value: String) -> String {
        stripLocalSuffix(value).lowercased()
    }

    private static func stripLocalSuffix(_ value: String) -> String {
        if value.lowercased().hasSuffix(".local"), value.count > 6 {
            return String(value.dropLast(6))
        }
        return value
    }
}

/// Canonical collapsible sidebar/list state buckets (no separate Idle bucket).
public enum ThreadBucket: String, CaseIterable, Identifiable, Sendable {
    case needsYou = "Needs you"
    case running = "Running"
    case waiting = "Waiting"
    case settled = "Settled"

    public var id: String { rawValue }

    /// Settled is collapsed by default; the rest start expanded.
    public var defaultExpanded: Bool {
        self != .settled
    }
}
