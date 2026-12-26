import SwiftUI
import ToolrollShared
import ToolrollSharedUI

public enum RoadmapColors {
    public static let ink = DesignTokens.textPrimary
    public static let inverseInk = DesignTokens.surfaceContent
    public static let line = DesignTokens.separator
    public static let inputLine = DesignTokens.separator
    public static let selection = DesignTokens.selection
    public static let danger = DesignTokens.statusFailed
    public static let success = DesignTokens.statusDone
    public static let live = DesignTokens.statusWorking
}

public struct RoadmapButtonStyle: PrimitiveButtonStyle {
    public enum Variant {
        case primary
        case outline
        case ghost
    }

    let variant: Variant
    let compact: Bool

    public init(_ variant: Variant = .outline, compact: Bool = false) {
        self.variant = variant
        self.compact = compact
    }

    public func makeBody(configuration: Configuration) -> some View {
        Button(configuration).buttonStyle(ThemeButtonStyle(
            variant == .primary ? .primary : .secondary, compact: compact, plain: variant == .ghost))
    }
}

public struct RoadmapColumnGlyph: View {
    public let role: String

    public init(role: String) {
        self.role = role
    }

    public var body: some View {
        switch role {
        case "in_progress": StatusGlyph(.live)
        case "done": StatusGlyph(.done)
        case "needs", "blocked": StatusGlyph(.needs)
        case "failed", "error": StatusGlyph(.failed)
        default: StatusGlyph(.neutral)
        }
    }
}

public struct RoadmapPriorityBars: View {
    public let priority: Int

    public init(priority: Int) {
        self.priority = priority
    }

    public var body: some View {
        if priority > 0 {
            HStack(alignment: .bottom, spacing: 1.5) {
                ForEach(1...3, id: \.self) { level in
                    RoundedRectangle(cornerRadius: 0.75)
                        .fill(barColor(level: level))
                        .frame(width: 2.2, height: CGFloat(level * 3 + 1))
                }
            }
            .accessibilityLabel("Priority \(priority)")
        }
    }

    private func barColor(level: Int) -> Color {
        guard priority >= level else { return RoadmapColors.line }
        return priority == 3 ? RoadmapColors.danger : RoadmapColors.ink
    }
}

public func roadmapShortDate(_ iso: String?) -> String {
    guard let iso, iso.count >= 10 else { return "" }
    let parts = iso.prefix(10).split(separator: "-")
    guard parts.count == 3,
          let month = Int(parts[1]),
          let day = Int(parts[2]),
          (1...12).contains(month)
    else { return "" }
    let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    return "\(months[month - 1]) \(day)"
}

public func roadmapActorText(_ actor: RoadmapActor) -> String {
    if let agent = actor.agent, !agent.isEmpty {
        return "\(agent) via \(actor.person)"
    }
    return actor.person
}
