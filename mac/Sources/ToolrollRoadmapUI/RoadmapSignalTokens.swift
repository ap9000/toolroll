import SwiftUI
import ToolrollShared
import ToolrollSharedUI

public enum RoadmapSignal {
    public static let ground = ToolrollColor.dynamic(light: 0xF7F7F7, dark: 0x0A0A0A)
    public static let paper = ToolrollColor.dynamic(light: 0xFFFFFF, dark: 0x111111)
    public static let raised = ToolrollColor.dynamic(light: 0xF2F2F2, dark: 0x191919)
    public static let ink = ToolrollColor.dynamic(light: 0x171717, dark: 0xEDEDED)
    public static let inverseInk = ToolrollColor.dynamic(light: 0xFFFFFF, dark: 0x0A0A0A)
    public static let muted = ToolrollColor.dynamic(light: 0x6B6B6B, dark: 0x8F8F8F)
    public static let line = ToolrollColor.dynamic(light: 0xE6E6E6, dark: 0x262626)
    public static let inputLine = ToolrollColor.dynamic(light: 0xCFCFCF, dark: 0x3A3A3A)
    public static let selection = ToolrollColor.dynamic(light: 0xEAEAEA, dark: 0x242424)
    public static let danger = ToolrollColor.dynamic(light: 0xDC2626, dark: 0xEF4444)
    public static let success = ToolrollColor.dynamic(light: 0x15803D, dark: 0x4ADE80)
    public static let live = ToolrollColor.dynamic(light: 0x2563EB, dark: 0x60A5FA)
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
            .background(bg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(border, lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
}

public struct RoadmapColumnGlyph: View {
    public let role: String

    public init(role: String) {
        self.role = role
    }

    public var body: some View {
        Image(systemName: symbolName)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(glyphColor)
            .accessibilityHidden(true)
    }

    private var symbolName: String {
        switch role {
        case "inbox": return "circle.dashed"
        case "next_up": return "circle"
        case "in_progress": return "circle.lefthalf.filled"
        case "done": return "checkmark.circle"
        default: return "square"
        }
    }

    private var glyphColor: Color {
        switch role {
        case "in_progress": return RoadmapSignal.live
        case "done": return RoadmapSignal.success
        default: return RoadmapSignal.muted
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
