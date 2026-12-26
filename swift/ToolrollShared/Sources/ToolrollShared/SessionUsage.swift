import Foundation

/// A foreground reading, present only while the local process group is running.
public struct SessionUsage: Codable, Hashable, Sendable {
    public let cpuPercent: Double
    public let rssBytes: Int

    public var label: String {
        String(format: "%.1f%% CPU  %.0f MB", cpuPercent, Double(rssBytes) / 1_000_000)
    }
}
