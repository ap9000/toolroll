import SwiftUI
import ToolrollShared

public enum ActiveWorkTimer {
    public static func format(elapsedSeconds raw: Int) -> String {
        let total = max(0, raw)
        if total < 60 {
            return "\(total)s"
        }
        let minutes = total / 60
        let seconds = total % 60
        if minutes < 60 {
            return seconds == 0 ? "\(minutes)m" : "\(minutes)m \(seconds)s"
        }
        let hours = minutes / 60
        let remMinutes = minutes % 60
        return String(format: "%dh %02dm", hours, remMinutes)
    }

    public static func format(since start: Date, now: Date = .now) -> String {
        format(elapsedSeconds: Int(now.timeIntervalSince(start)))
    }
}

public struct ActiveWorkRing: View {
    public var size: CGFloat
    public var lineWidth: CGFloat
    public var color: Color
    public var animate: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var spinning = false

    public init(
        size: CGFloat = 14,
        lineWidth: CGFloat = 1.6,
        color: Color = DesignTokens.statusWorking,
        animate: Bool = true
    ) {
        self.size = size
        self.lineWidth = lineWidth
        self.color = color
        self.animate = animate
    }

    private var shouldSpin: Bool { animate && !reduceMotion }

    public var body: some View {
        let dash = max(2.2, size * 0.22)
        Circle()
            .stroke(
                color,
                style: StrokeStyle(lineWidth: lineWidth, lineCap: .round, dash: [dash, dash * 1.15])
            )
            .frame(width: size, height: size)
            .rotationEffect(.degrees(shouldSpin && spinning ? 360 : 0))
            .onAppear { updateSpin(shouldSpin) }
            .onDisappear { spinning = false }
            .onChange(of: shouldSpin) { _, active in updateSpin(active) }
            .accessibilityHidden(true)
    }

    private func updateSpin(_ active: Bool) {
        if active {
            spinning = false
            withAnimation(.linear(duration: 1.8).repeatForever(autoreverses: false)) {
                spinning = true
            }
        } else {
            withAnimation(nil) {
                spinning = false
            }
        }
    }
}

public struct LiveElapsedLabel: View {
    public let since: Date
    public var showRing: Bool
    public var prefix: String?
    public var color: Color

    public init(
        since: Date,
        showRing: Bool = false,
        prefix: String? = nil,
        color: Color = DesignTokens.textSecondary
    ) {
        self.since = since
        self.showRing = showRing
        self.prefix = prefix
        self.color = color
    }

    public var body: some View {
        LiveShelfTime { now in
            HStack(spacing: 5) {
                if showRing {
                    ActiveWorkRing(size: 11, lineWidth: 1.5, color: DesignTokens.statusWorking)
                }
                if let prefix, !prefix.isEmpty {
                    Text(prefix)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(DesignTokens.textWorking)
                }
                Text(ActiveWorkTimer.format(since: since, now: now))
                    .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                    .foregroundStyle(color)
            }
            .accessibilityElement(children: .combine)
        }
    }
}
