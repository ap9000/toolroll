import SwiftUI
import ToolrollShared
import ToolrollSharedUI

public enum RoadmapSignal {
    public static let ground = DesignTokens.surfaceWindow
    public static let paper = DesignTokens.surfaceCell
    public static let raised = DesignTokens.surfaceRaised
    public static let field = DesignTokens.surfaceField
    public static let ink = DesignTokens.textPrimary
    public static let inverseInk = DesignTokens.tintOnAction
    public static let muted = DesignTokens.textSecondary
    public static let line = DesignTokens.separator
    public static let inputLine = DesignTokens.separator
    public static let selection = DesignTokens.selection
    public static let danger = DesignTokens.statusFailed
    public static let success = DesignTokens.statusDone
    public static let live = DesignTokens.statusWorking
}

public struct RoadmapButtonStyle: ButtonStyle {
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
        let fg: Color = {
            switch variant {
            case .primary: return RoadmapSignal.inverseInk
            case .outline, .ghost: return RoadmapSignal.ink
            }
        }()
        let bg: Color = {
            switch variant {
            case .primary: return DesignTokens.tintAction.opacity(configuration.isPressed ? 0.85 : 1)
            case .outline: return configuration.isPressed ? RoadmapSignal.selection : RoadmapSignal.raised
            case .ghost: return configuration.isPressed ? RoadmapSignal.selection : Color.clear
            }
        }()
        return configuration.label
            .font(.system(size: compact ? 11.5 : 12.5, weight: variant == .primary ? .semibold : .medium))
            .foregroundStyle(fg)
            .padding(.horizontal, compact ? 8 : 12)
            .padding(.vertical, compact ? 4 : 6)
            .background(bg, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
    }
}

public struct RoadmapColumnGlyph: View {
    public let role: String

    public init(role: String) {
        self.role = role
    }

    public var body: some View {
        switch role {
        case "inbox": Image(systemName: Vocabulary.Symbols.inbox).accessibilityHidden(true)
        case "next_up": Image(systemName: Vocabulary.Symbols.nextUp).accessibilityHidden(true)
        case "in_progress": WorkStatusSymbol(.live)
        case "done": WorkStatusSymbol(.done)
        case "needs": WorkStatusSymbol(.needs)
        default: WorkStatusSymbol(.neutral)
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
        guard priority >= level else { return RoadmapSignal.line }
        return priority == 3 ? RoadmapSignal.danger : RoadmapSignal.ink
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
