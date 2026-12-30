import Foundation

/// Short words for a list row.
public enum RepoPill {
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
