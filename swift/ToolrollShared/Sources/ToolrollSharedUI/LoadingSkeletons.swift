import SwiftUI

/// Smooth, theme-aware luminance sweep masked strictly to placeholder shapes.
/// Falls back to a calm static fill when Reduce Motion is enabled or loading stops.
public struct ToolrollShimmer: ViewModifier {
    let active: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollThemeColors) private var colors
    @State private var phase: CGFloat = -1

    public init(active: Bool = true) {
        self.active = active
    }

    public func body(content: Content) -> some View {
        if reduceMotion || !active {
            content
        } else {
            content
                .overlay {
                    GeometryReader { proxy in
                        let width = max(proxy.size.width, 1)
                        LinearGradient(
                            stops: [
                                .init(color: .clear, location: 0),
                                .init(color: colors.surfaceContent.opacity(0.45), location: 0.45),
                                .init(color: .clear, location: 0.9),
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .frame(width: width * 0.85)
                        .offset(x: phase * width * 1.45)
                    }
                    .allowsHitTesting(false)
                    .mask { content }
                }
                .clipped()
                .onAppear {
                    phase = -1
                    withAnimation(.easeInOut(duration: 1.35).repeatForever(autoreverses: false)) {
                        phase = 1.2
                    }
                }
        }
    }
}

public extension View {
    func toolrollShimmer(active: Bool = true) -> some View {
        modifier(ToolrollShimmer(active: active))
    }
}

/// A single rounded placeholder bar using the active theme's raised surface.
public struct SkeletonBar: View {
    @Environment(\.toolrollThemeColors) private var colors
    public var width: CGFloat?
    public var height: CGFloat
    public var cornerRadius: CGFloat

    public init(width: CGFloat? = nil, height: CGFloat = 12, cornerRadius: CGFloat = 6) {
        self.width = width
        self.height = height
        self.cornerRadius = cornerRadius
    }

    public var body: some View {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            .fill(colors.surfaceRaised)
            .frame(maxWidth: width == nil ? .infinity : width, minHeight: height, maxHeight: height)
    }
}

/// Realistic grouped thread list placeholders matching `ThreadRowLabel` proportions so rows cross-fade cleanly.
public struct ThreadListSkeleton: View {
    @Environment(\.toolrollThemeColors) private var colors
    public var count: Int

    public init(count: Int = 6) {
        self.count = count
    }

    private static let titleFractions: [CGFloat] = [0.74, 0.58, 0.82, 0.64, 0.78, 0.52, 0.68]
    private static let detailFractions: [CGFloat] = [0.46, 0.38, 0.54, 0.42, 0.50, 0.34, 0.44]

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            SkeletonBar(width: 96, height: 14, cornerRadius: 7)
                .padding(.top, 4)
            VStack(spacing: 0) {
                ForEach(0..<max(1, count), id: \.self) { index in
                    row(index: index)
                    if index < count - 1 {
                        Divider()
                            .overlay(DesignTokens.separator)
                            .padding(.leading, 56)
                    }
                }
            }
            .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
        }
        .toolrollShimmer()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading threads")
    }

    private func row(index: Int) -> some View {
        let titleRatio = Self.titleFractions[index % Self.titleFractions.count]
        let detailRatio = Self.detailFractions[index % Self.detailFractions.count]
        return HStack(alignment: .center, spacing: DesignTokens.spaceMd) {
            Circle()
                .fill(colors.surfaceRaised)
                .frame(width: 30, height: 30)
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 12) {
                    GeometryReader { proxy in
                        SkeletonBar(width: max(80, proxy.size.width * titleRatio), height: 13, cornerRadius: 6.5)
                    }
                    .frame(height: 13)
                    SkeletonBar(width: 24, height: 10, cornerRadius: 5)
                }
                GeometryReader { proxy in
                    SkeletonBar(width: max(64, proxy.size.width * detailRatio), height: 11, cornerRadius: 5.5)
                }
                .frame(height: 11)
            }
        }
        .padding(.horizontal, DesignTokens.spaceLg)
        .padding(.vertical, 10)
        .frame(minHeight: 54)
    }
}

/// Smooth conversation placeholder used while Direct Chat or Task Detail loads its messages.
public struct ConversationSkeleton: View {
    @Environment(\.toolrollThemeColors) private var colors

    public init() {}

    public var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            // Operator prompt bubble on trailing edge
            HStack {
                Spacer(minLength: 64)
                VStack(alignment: .trailing, spacing: 8) {
                    SkeletonBar(width: 210, height: 13, cornerRadius: 6.5)
                    SkeletonBar(width: 140, height: 13, cornerRadius: 6.5)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
            }

            // Assistant reply block
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(colors.surfaceRaised)
                        .frame(width: 20, height: 20)
                    SkeletonBar(width: 72, height: 11, cornerRadius: 5.5)
                }
                SkeletonBar(height: 13, cornerRadius: 6.5)
                SkeletonBar(height: 13, cornerRadius: 6.5)
                SkeletonBar(width: 220, height: 13, cornerRadius: 6.5)
            }

            // Compact tool/status card placeholder
            VStack(alignment: .leading, spacing: 10) {
                SkeletonBar(width: 130, height: 12, cornerRadius: 6)
                SkeletonBar(height: 11, cornerRadius: 5.5)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))

            Spacer(minLength: 0)
        }
        .padding(.horizontal, DesignTokens.phoneGutter)
        .padding(.top, 20)
        .toolrollShimmer()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading conversation")
    }
}

/// Smooth terminal list placeholder matching `TerminalSessionRow`.
public struct TerminalListSkeleton: View {
    @Environment(\.toolrollThemeColors) private var colors
    public var count: Int

    public init(count: Int = 3) {
        self.count = count
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            SkeletonBar(width: 110, height: 12, cornerRadius: 6)
                .padding(.horizontal, 4)
            VStack(spacing: 0) {
                ForEach(0..<max(1, count), id: \.self) { index in
                    HStack(spacing: 12) {
                        RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous)
                            .fill(colors.surfaceRaised)
                            .frame(width: 32, height: 32)
                        VStack(alignment: .leading, spacing: 7) {
                            SkeletonBar(width: index.isMultiple(of: 2) ? 140 : 110, height: 13, cornerRadius: 6.5)
                            SkeletonBar(width: index.isMultiple(of: 2) ? 200 : 170, height: 11, cornerRadius: 5.5)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    if index < count - 1 {
                        Divider()
                            .overlay(DesignTokens.separator)
                            .padding(.leading, 60)
                    }
                }
            }
            .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
            Spacer(minLength: 0)
        }
        .padding(DesignTokens.phoneGutter)
        .toolrollShimmer()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Connecting to terminals")
    }
}

/// Smooth subagent tree placeholder while subagent records load.
public struct SubagentsListSkeleton: View {
    @Environment(\.toolrollThemeColors) private var colors
    public var count: Int

    public init(count: Int = 3) {
        self.count = count
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(0..<max(1, count), id: \.self) { index in
                HStack(spacing: 12) {
                    Circle()
                        .fill(colors.surfaceRaised)
                        .frame(width: 24, height: 24)
                    VStack(alignment: .leading, spacing: 7) {
                        SkeletonBar(width: index == 1 ? 150 : 190, height: 13, cornerRadius: 6.5)
                        SkeletonBar(width: index == 1 ? 210 : 140, height: 11, cornerRadius: 5.5)
                    }
                    Spacer(minLength: 0)
                }
                .padding(14)
                .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
                .padding(.leading, index == 1 ? 18 : 0)
            }
        }
        .toolrollShimmer()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading subagents")
    }
}
