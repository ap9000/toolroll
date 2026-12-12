import SwiftUI
import ToolrollShared
import ToolrollSharedUI

public enum RoadmapSignal {
    public static let ground = NativeTokens.ground
    public static let paper = NativeTokens.paper
    public static let raised = NativeTokens.raised
    public static let ink = NativeTokens.ink
    public static let inverseInk = NativeTokens.onSignal
    public static let muted = NativeTokens.muted
    public static let line = NativeTokens.line
    public static let inputLine = NativeTokens.inputLine
    public static let selection = NativeTokens.selection
    public static let danger = NativeTokens.danger
    public static let success = NativeTokens.success
    public static let live = NativeTokens.live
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
            case .primary: return RoadmapSignal.ink.opacity(configuration.isPressed ? 0.85 : 1)
            case .outline: return configuration.isPressed ? RoadmapSignal.selection : RoadmapSignal.paper
            case .ghost: return configuration.isPressed ? RoadmapSignal.selection : Color.clear
            }
        }()
        let border: Color = variant == .outline ? RoadmapSignal.line : Color.clear
        return configuration.label
            .font(.system(size: compact ? 11.5 : 12.5, weight: variant == .primary ? .semibold : .medium))
            .foregroundStyle(fg)
            .padding(.horizontal, compact ? 8 : 12)
            .padding(.vertical, compact ? 4 : 6)
            .background(bg, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.sm, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: NativeTokens.Radius.sm, style: .continuous)
                    .strokeBorder(border, lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: NativeTokens.Radius.sm, style: .continuous))
    }
}

public struct RoadmapColumnGlyph: View {
    public let role: String

    public init(role: String) {
        self.role = role
    }

    public var body: some View {
        switch role {
        case "inbox": Image(systemName: "tray").accessibilityHidden(true)
        case "next_up": Image(systemName: "text.line.first.and.arrowtriangle.forward").accessibilityHidden(true)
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
