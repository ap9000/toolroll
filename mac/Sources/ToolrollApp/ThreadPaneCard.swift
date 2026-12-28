import SwiftUI
import ToolrollCore
import ToolrollSharedUI

public struct ThreadPaneCard<Content: View, ExtraActions: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    let symbol: String
    let name: String
    let folder: String?
    let isFocused: Bool
    let isZoomed: Bool
    let canClose: Bool
    let onFocus: () -> Void
    let onSplitRight: (() -> Void)?
    let onSplitDown: (() -> Void)?
    let onToggleZoom: (() -> Void)?
    let onClose: (() -> Void)?
    @ViewBuilder let extraActions: () -> ExtraActions
    @ViewBuilder let content: () -> Content

    public init(
        symbol: String,
        name: String,
        folder: String? = nil,
        isFocused: Bool = true,
        isZoomed: Bool = false,
        canClose: Bool = false,
        onFocus: @escaping () -> Void = {},
        onSplitRight: (() -> Void)? = nil,
        onSplitDown: (() -> Void)? = nil,
        onToggleZoom: (() -> Void)? = nil,
        onClose: (() -> Void)? = nil,
        @ViewBuilder extraActions: @escaping () -> ExtraActions = { EmptyView() },
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.symbol = symbol
        self.name = name
        self.folder = folder
        self.isFocused = isFocused
        self.isZoomed = isZoomed
        self.canClose = canClose
        self.onFocus = onFocus
        self.onSplitRight = onSplitRight
        self.onSplitDown = onSplitDown
        self.onToggleZoom = onToggleZoom
        self.onClose = onClose
        self.extraActions = extraActions
        self.content = content
    }

    private var showTrailingControls: Bool {
        isFocused || isHovered
    }

    private var animation: Animation? {
        reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion
            ? nil
            : .easeOut(duration: DesignTokens.motionFast)
    }

    public var body: some View {
        VStack(spacing: 0) {
            header
            HairlineDivider()
            content()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .simultaneousGesture(
                    TapGesture().onEnded {
                        if !isFocused { onFocus() }
                    }
                )
        }
        .toolrollFloatingInsetSurface(kind: .pane, cornerRadius: DesignTokens.radiusCard)
        .onHover { hovering in
            withAnimation(animation) {
                isHovered = hovering
            }
        }
    }

    private var header: some View {
        HStack(spacing: 7) {
            HStack(spacing: 7) {
                if let folder, !folder.isEmpty {
                    RepoPillView(project: folder, size: .header)
                } else {
                    Image(systemName: symbol)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(isFocused ? ToolrollPalette.ink : DesignTokens.textTertiary)
                        .frame(width: 15)
                        .accessibilityHidden(true)
                }

                if let folder, !folder.isEmpty {
                    Text(folder)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(isFocused ? ToolrollPalette.muted : DesignTokens.textTertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(DesignTokens.textTertiary)
                        .accessibilityHidden(true)
                }

                Text(name)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(isFocused ? ToolrollPalette.ink : DesignTokens.textTertiary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 8)
            }
            .contentShape(Rectangle())
            .onTapGesture {
                if !isFocused { onFocus() }
            }

            HStack(spacing: 2) {
                extraActions()

                if let onSplitRight {
                    paneControlButton(
                        symbol: "rectangle.split.2x1",
                        label: "Split Right",
                        help: "Split Right (⌘D)",
                        action: onSplitRight
                    )
                }
                if let onSplitDown {
                    paneControlButton(
                        symbol: "rectangle.split.1x2",
                        label: "Split Down",
                        help: "Split Down (⌘⇧D)",
                        action: onSplitDown
                    )
                }
                if let onToggleZoom {
                    paneControlButton(
                        symbol: isZoomed
                            ? "arrow.down.right.and.arrow.up.left"
                            : "arrow.up.left.and.arrow.down.right",
                        label: isZoomed ? "Restore Pane Size" : "Zoom Pane",
                        help: isZoomed ? "Restore Pane Size (⌥⌘Z)" : "Zoom Pane (⌥⌘Z)",
                        action: onToggleZoom
                    )
                }
                if canClose, let onClose {
                    paneControlButton(
                        symbol: "xmark",
                        label: "Close Pane",
                        help: "Close Pane (⌘⇧W)",
                        action: onClose
                    )
                }
            }
            .opacity(showTrailingControls ? 1 : 0)
            .allowsHitTesting(showTrailingControls)
            .accessibilityHidden(!showTrailingControls)
            .animation(animation, value: showTrailingControls)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(ToolrollPalette.paper)
    }

    private func paneControlButton(
        symbol: String,
        label: String,
        help: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ToolrollPalette.muted)
                .frame(width: 24, height: 22)
                .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .help(help)
    }
}
