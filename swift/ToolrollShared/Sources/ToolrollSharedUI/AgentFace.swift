import SwiftUI
import ToolrollShared

public struct FaceIdentity: Codable, Equatable, Sendable {
    public let shape: AvatarShape
    public let color: AvatarColor
    public let accessory: AvatarAccessory

    public init(shape: AvatarShape, color: AvatarColor, accessory: AvatarAccessory = .none) {
        self.shape = shape
        self.color = color
        self.accessory = accessory
    }

    public init(pin: LeadPin) {
        self.init(shape: pin.shape.flatMap(AvatarShape.init(rawValue:)) ?? .arch,
                  color: pin.color.flatMap(AvatarColor.init(rawValue:)) ?? .lead,
                  accessory: pin.accessory.flatMap(AvatarAccessory.init(rawValue:)) ?? .none)
    }

    public static let lead = Self(shape: .arch, color: .lead)
    public static func legacy(_ agent: String) -> Self {
        switch agent.lowercased() {
        case "codex": Self(shape: .hex, color: .codex)
        case "claude": Self(shape: .starburst, color: .claude)
        case "gemini": Self(shape: .sparkle, color: .gemini)
        case "lead": .lead
        default: Self(shape: .capsule, color: .slate)
        }
    }
}

/// The badge reports work independently of the character's identity.
public struct AgentFace: View {
    let identity: FaceIdentity
    let status: ThreadStatus
    let size: CGFloat
    let badge: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(agent: String, status: ThreadStatus, size: CGFloat = 46, badge: Bool = true) {
        self.init(identity: .legacy(agent), status: status, size: size, badge: badge)
    }

    public init(identity: FaceIdentity, status: ThreadStatus, size: CGFloat = 46, badge: Bool = true) {
        self.identity = identity
        self.status = status
        self.size = size
        self.badge = badge
    }

    public var body: some View {
        Canvas { context, bounds in
            context.scaleBy(x: bounds.width / 46, y: bounds.height / 46)
            context.fill(FaceGeometry.body(identity.shape), with: .color(FaceGeometry.tint(identity.color)))
            context.stroke(FaceGeometry.expression(status), with: .color(DesignTokens.statusOnFill),
                           style: StrokeStyle(lineWidth: FaceGeometry.strokeWidth, lineCap: .round, lineJoin: .round))
            if size >= FaceGeometry.minAccessorySize, identity.accessory != .none {
                let path = FaceGeometry.accessory(identity.accessory)
                if !FaceGeometry.outlined.contains(identity.accessory) {
                    context.fill(path, with: .color(FaceGeometry.detail))
                }
                context.stroke(path, with: .color(FaceGeometry.ink),
                               style: StrokeStyle(lineWidth: FaceGeometry.outlineWidth, lineCap: .round, lineJoin: .round))
                context.stroke(path, with: .color(FaceGeometry.detail),
                               style: StrokeStyle(lineWidth: FaceGeometry.detailWidth, lineCap: .round, lineJoin: .round))
            }
        }
        .frame(width: size, height: size)
        .overlay(alignment: .bottomTrailing) {
            if badge && size >= FaceGeometry.minBadgeSize && status != .unknown {
                Group {
                    switch status {
                    case .working:
                        if reduceMotion { Image(systemName: "clock.fill").foregroundStyle(Color.accentColor) }
                        else { ProgressView().controlSize(.small).tint(Color.accentColor) }
                    case .fine: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                    case .asking: StatusGlyph(.needs, animate: false, size: 17)
                    case .stuck: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red)
                    case .waiting: Image(systemName: "clock").foregroundStyle(.secondary)
                    case .unknown: EmptyView()
                    }
                }.font(.system(size: 16, weight: .bold)).frame(width: 21, height: 21)
                    // The badge is drawn on the face, which keeps its size: the symbol in it does too.
                    .dynamicTypeSize(.large)
                    .background(DesignTokens.surfaceCell, in: Circle()).offset(x: 4, y: 4)
            }
        }
        .accessibilityHidden(true)
    }
}
