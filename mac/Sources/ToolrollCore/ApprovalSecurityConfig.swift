import Foundation

public struct ApprovalSecuritySettings: Codable, Sendable, Equatable {
    public var requireConfirmation: Bool

    public static let `default` = ApprovalSecuritySettings(requireConfirmation: false)

    public init(requireConfirmation: Bool = false) {
        self.requireConfirmation = requireConfirmation
    }
}

public enum ApprovalSecuritySettingsStore {
    public static func defaultURL(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
        home
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent("toolroll", isDirectory: true)
            .appendingPathComponent("approval-security.json")
    }

    public static func load(from url: URL = defaultURL()) -> ApprovalSecuritySettings {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(ApprovalSecuritySettings.self, from: data)
        else {
            return .default
        }
        return decoded
    }

    public static func save(_ settings: ApprovalSecuritySettings, to url: URL = defaultURL()) {
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(settings) else { return }
        try? data.write(to: url, options: .atomic)
    }
}
