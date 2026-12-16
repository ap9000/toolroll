import SwiftUI
import ToolrollShared

/// Identity and expression belong to the face. The small status symbol remains independent.
public struct AgentFace: View {
    let agent: String
    let status: ThreadStatus
    var size: CGFloat = 46
    var badge = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var tint: Color {
        switch agent.lowercased() {
        case "lead": DesignTokens.faceLead
        case "codex": DesignTokens.faceCodex
        case "claude": DesignTokens.faceClaude
        case "gemini": DesignTokens.faceGemini
        default: .secondary
        }
    }

    public init(agent: String, status: ThreadStatus, size: CGFloat = 46, badge: Bool = true) {
        self.agent = agent
        self.status = status
        self.size = size
        self.badge = badge
    }

    public var body: some View {
        Canvas { context, bounds in
            context.scaleBy(x: bounds.width / 46, y: bounds.height / 46)
            var shape = Path()
            switch agent.lowercased() {
            case "lead":
                shape.addRoundedRect(in: CGRect(x: 7, y: 4, width: 32, height: 38),
                                     cornerSize: CGSize(width: 16, height: 16))
                shape.addRoundedRect(in: CGRect(x: 7, y: 21, width: 32, height: 21),
                                     cornerSize: CGSize(width: 2, height: 2))
            case "codex", "claude", "gemini":
                let count = agent.lowercased() == "codex" ? 6 : agent.lowercased() == "claude" ? 20 : 8
                for i in 0..<count {
                    let angle = 2 * Double.pi * Double(i) / Double(count) - Double.pi / 2
                    let radius = count == 6 ? 21.0 : i.isMultiple(of: 2) ? 22.0 : count == 8 ? 11.0 : 17.0
                    let point = CGPoint(x: 23 + radius * cos(angle), y: 23 + radius * sin(angle))
                    if i == 0 { shape.move(to: point) } else { shape.addLine(to: point) }
                }
                shape.closeSubpath()
            default:
                shape.addRoundedRect(in: CGRect(x: 4, y: 4, width: 38, height: 38), cornerSize: CGSize(width: 12, height: 12))
            }
            context.fill(shape, with: .color(tint))
            var face = Path()
            for x: CGFloat in [18, 28] {
                if status == .fine || status == .stuck {
                    face.move(to: CGPoint(x: x - 2.5, y: 21))
                    face.addQuadCurve(to: CGPoint(x: x + 2.5, y: 21), control: CGPoint(x: x, y: status == .fine ? 17 : 21))
                } else {
                    face.addEllipse(in: CGRect(x: x - 1.2, y: 19, width: 2.4, height: 2.4))
                }
            }
            if status == .asking {
                // Questioning: one brow up, and a small mouth pulled to that side.
                face.move(to: CGPoint(x: 25, y: 15.5))
                face.addQuadCurve(to: CGPoint(x: 31, y: 14.5), control: CGPoint(x: 28, y: 12))
                face.move(to: CGPoint(x: 15.5, y: 16.5))
                face.addLine(to: CGPoint(x: 20, y: 16.5))
                face.addEllipse(in: CGRect(x: 23, y: 26.5, width: 3.2, height: 3.2))
            } else {
                face.move(to: CGPoint(x: 19, y: 27))
                face.addQuadCurve(to: CGPoint(x: 27, y: 27), control: CGPoint(x: 23, y: status == .fine ? 33 : status == .stuck ? 21 : 27))
            }
            context.stroke(face, with: .color(.white), style: StrokeStyle(lineWidth: 2.3, lineCap: .round))
        }
        .frame(width: size, height: size)
        .overlay(alignment: .bottomTrailing) {
            if badge && status != .unknown {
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
