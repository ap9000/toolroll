import SwiftUI
import ToolrollShared

/// Deterministic tinted 2-letter repository pill backed by Apple's system presence palette.
public struct RepoPillView: View, Equatable {
    public enum Size: Equatable, Sendable {
        case compact
        case header
    }

    public let project: String?
    public let size: Size

    @Environment(\.colorScheme) private var colorScheme

    public init(project: String?, size: Size = .compact) {
        self.project = project
        self.size = size
    }

    public nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.project == rhs.project && lhs.size == rhs.size
    }

    private static let palette: [Color] = [
        DesignTokens.presence1,
        DesignTokens.presence2,
        DesignTokens.presence3,
        DesignTokens.presence4,
        DesignTokens.presence5,
        DesignTokens.presence6,
        DesignTokens.presence7,
        DesignTokens.presence8,
    ]

    /// Pre-mixed foreground colors per (palette index, ColorScheme) so `RepoPillView` never reads
    /// `@Environment(\.self)` or resolves dynamic colors on every list row body pass.
    private static let lightForegrounds: [Color] = {
        var env = EnvironmentValues()
        env.colorScheme = .light
        return palette.map { ToolrollColor.mix($0, DesignTokens.textPrimary, 0.30, in: env) }
    }()

    private static let darkForegrounds: [Color] = {
        var env = EnvironmentValues()
        env.colorScheme = .dark
        return palette.map { ToolrollColor.mix($0, .white, 0.28, in: env) }
    }()

    private var paletteIndex: Int {
        RepoPill.tintIndex(for: project) % Self.palette.count
    }

    private var baseColor: Color {
        Self.palette[paletteIndex]
    }

    private var foregroundColor: Color {
        colorScheme == .dark ? Self.darkForegrounds[paletteIndex] : Self.lightForegrounds[paletteIndex]
    }

    private var fillColor: Color {
        baseColor.opacity(colorScheme == .dark ? 0.22 : 0.14)
    }

    private var strokeColor: Color {
        baseColor.opacity(colorScheme == .dark ? 0.30 : 0.20)
    }

    public var body: some View {
        let code = RepoPill.initials(for: project)
        let fontSize: CGFloat = size == .header ? 10.5 : 9.5
        let minWidth: CGFloat = size == .header ? 24 : 21
        let height: CGFloat = size == .header ? 19 : 16
        let radius: CGFloat = size == .header ? 5.5 : 4.5

        Text(code)
            .font(.system(size: fontSize, weight: .bold, design: .rounded))
            .tracking(0.2)
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, 4)
            .frame(minWidth: minWidth, minHeight: height, maxHeight: height)
            .background(fillColor, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(strokeColor, lineWidth: 0.5)
            )
            .fixedSize()
            .accessibilityHidden(true)
    }
}

/// Subtle badge shown only when a thread belongs to a non-default host.
public struct HostBadgeView: View {
    public let host: String

    public init(host: String) {
        self.host = host
    }

    public var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "desktopcomputer")
                .font(.system(size: 8.5, weight: .medium))
                .accessibilityHidden(true)
            Text(host)
                .font(.system(size: 10, weight: .medium))
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .foregroundStyle(DesignTokens.textSecondary)
        .padding(.horizontal, 5)
        .padding(.vertical, 1.5)
        .background(DesignTokens.surfaceRaised.opacity(0.65), in: Capsule())
        .fixedSize(horizontal: true, vertical: true)
        .accessibilityLabel("Host \(host)")
    }
}

/// Thread detail header breadcrumb mirroring the sidebar/list tinted 2-letter repo pill.
public struct ThreadBreadcrumbView: View {
    public let project: String?
    public let title: String
    public var subtitle: String? = nil
    public var host: String? = nil
    public var compact: Bool = false

    public init(project: String?, title: String, subtitle: String? = nil, host: String? = nil, compact: Bool = false) {
        self.project = project
        self.title = title
        self.subtitle = subtitle
        self.host = host
        self.compact = compact
    }

    private var cleanedProject: String? {
        guard let p = project?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty else { return nil }
        return p
    }

    public var body: some View {
        if compact {
            HStack(spacing: 7) {
                if let repo = cleanedProject {
                    RepoPillView(project: repo, size: .header)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(DesignTokens.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if let meta = compactSubtitle {
                        HStack(spacing: 5) {
                            Text(meta)
                                .font(.caption)
                                .foregroundStyle(DesignTokens.textSecondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            if let host, !host.isEmpty {
                                HostBadgeView(host: host)
                            }
                        }
                    }
                }
            }
            .accessibilityElement(children: .combine)
        } else {
            HStack(spacing: 6) {
                if let repo = cleanedProject {
                    RepoPillView(project: repo, size: .header)
                    Text(repo)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(DesignTokens.textTertiary)
                        .accessibilityHidden(true)
                }
                Text(title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(DesignTokens.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let host, !host.isEmpty {
                    HostBadgeView(host: host)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    private var compactSubtitle: String? {
        let parts = [cleanedProject, subtitle?.trimmingCharacters(in: .whitespacesAndNewlines)]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// Collapsible state bucket header with disclosure chevron and live item count.
public struct CollapsibleBucketHeader: View {
    public let title: String
    public let count: Int
    @Binding public var isExpanded: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(title: String, count: Int, isExpanded: Binding<Bool>) {
        self.title = title
        self.count = count
        self._isExpanded = isExpanded
    }

    public var body: some View {
        Button {
            if reduceMotion {
                isExpanded.toggle()
            } else {
                withAnimation(.easeOut(duration: DesignTokens.motionQuick)) {
                    isExpanded.toggle()
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "chevron.right")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(DesignTokens.textTertiary)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    .frame(width: 12, height: 12)
                    .accessibilityHidden(true)
                Text(title)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(DesignTokens.textSecondary)
                Text("\(count)")
                    .font(.system(size: 10.5, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(DesignTokens.textSecondary)
                    .padding(.horizontal, 5.5)
                    .padding(.vertical, 1)
                    .background(DesignTokens.surfaceRaised.opacity(0.65), in: Capsule())
                    .contentTransition(.numericText(countsDown: true))
                    .animation(reduceMotion ? nil : .snappy(duration: DesignTokens.motionFast), value: count)
                Spacer(minLength: 4)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title), \(count)")
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
        .accessibilityAddTraits(.isHeader)
    }
}
