import SwiftUI
import ToolrollShared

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

/// Thread detail header breadcrumb: the project, then the title.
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
