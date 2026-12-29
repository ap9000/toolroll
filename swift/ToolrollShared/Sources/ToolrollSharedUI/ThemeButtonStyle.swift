import SwiftUI

public struct ButtonTheme: Sendable, Equatable {
    public enum Shape: String, Sendable { case capsule, rounded, square }
    public enum Style: String, Sendable { case solid, soft, glass }
    public enum Role: String, Sendable { case primary, secondary, stop }

    private var values: [String: String] = [:]
    public var shape: Shape { values["buttons.shape"].flatMap(Shape.init) ?? .capsule }
    public var style: Style { values["buttons.style"].flatMap(Style.init) ?? .solid }

    var radius: CGFloat { shape == .square ? 0 : DesignTokens.radiusMd }
    var outline: AnyShape { shape == .capsule ? AnyShape(Capsule()) : AnyShape(RoundedRectangle(cornerRadius: radius)) }

    public init(_ settings: [String: String] = [:]) {
        for (key, value) in settings { set(key, value) }
    }

    public mutating func merge(_ overrides: Self) {
        values.merge(overrides.values) { _, new in new }
    }

    public mutating func set(_ key: String, _ value: String) {
        switch key {
        case "buttons.shape" where Shape(rawValue: value) != nil,
             "buttons.style" where Style(rawValue: value) != nil:
            values[key] = value
        default:
            guard key.wholeMatch(of: #/(?:(?:light|dark)\.)?button\.(?:primary|secondary|stop)\.(?:fill|text)/#) != nil,
                  value.wholeMatch(of: #/#[0-9a-fA-F]{6}/#) != nil else { return }
            if key.hasPrefix("button.") {
                values["light." + key] = value
                values["dark." + key] = value
            } else { values[key] = value }
        }
    }

    // Resolve after the accent and appearance are known. Composite washes on an
    // opaque cell so the label's contrast doesn't depend on what scrolls behind it.
    public func pair(_ role: Role, accent: Color, cell: Color, in env: EnvironmentValues) -> (fill: Color, text: Color) {
        func override(_ part: String) -> Color? {
            let mode = env.colorScheme == .dark ? "dark" : "light"
            guard let hex = values["\(mode).button.\(role.rawValue).\(part)"],
                  let rgb = UInt32(hex.dropFirst(), radix: 16) else { return nil }
            return ToolrollColor.hex(rgb)
        }
        func luminance(_ color: Color) -> Double {
            let c = color.resolve(in: env)
            return ToolrollColor.relativeLuminance(r: Double(c.red), g: Double(c.green), b: Double(c.blue))
        }
        let ink = DesignTokens.textPrimary
        let customFill = override("fill"), customText = override("text")
        let fill: Color
        let text: Color
        switch role {
        case .primary:
            fill = customFill ?? (style == .soft ? ToolrollColor.mix(cell, accent, 0.18, in: env) : accent)
            text = style == .soft ? accent : .white
        case .secondary:
            fill = customFill ?? ToolrollColor.mix(cell, ink, 0.09, in: env)
            text = ink
        case .stop:
            fill = customFill ?? ToolrollColor.mix(cell, DesignTokens.diffRemoved, 0.12, in: env)
            text = ToolrollColor.mix(DesignTokens.diffRemoved, ink, 0.32, in: env)
        }
        let label = customText ?? text
        let a = luminance(fill), b = luminance(label)
        if (max(a, b) + 0.05) / (min(a, b) + 0.05) >= 4.5 { return (fill, label) }
        if role == .primary, style != .soft, customFill == nil, customText == nil {
            // Keep bright accents like mint and yellow intact. System blue gets a white label in both appearances.
            if a >= 0.40 { return (fill, .black) }
            return (darkenedForWhite(fill, in: env), .white)
        }
        return (fill, (a + 0.05) / 0.05 >= 1.05 / (a + 0.05) ? .black : .white)
    }

    // Find the brightest passing shade, scaling all sRGB channels together to preserve hue.
    private func darkenedForWhite(_ fill: Color, in env: EnvironmentValues) -> Color {
        let rgb = fill.resolve(in: env)
        func rounded(_ x: Double) -> Double { (x * 255).rounded() / 255 }
        var low = 0.0, high = 1.0
        for _ in 0..<12 {
            let scale = (low + high) / 2
            let r = Double(rgb.red) * scale, g = Double(rgb.green) * scale, b = Double(rgb.blue) * scale
            let exact = ToolrollColor.relativeLuminance(r: r, g: g, b: b)
            let displayed = ToolrollColor.relativeLuminance(r: rounded(r), g: rounded(g), b: rounded(b))
            if 1.05 / (max(exact, displayed) + 0.05) >= 4.5 { low = scale } else { high = scale }
        }
        return ToolrollColor.mix(.black, fill, low, in: env)
    }
}

public extension EnvironmentValues {
    @Entry var toolrollButtonAccent = DesignTokens.tintAction
    @Entry var inlineCardActions = false
}

/// A native button in both paths, including keyboard activation and focus.
public struct ThemeButtonStyle: PrimitiveButtonStyle {
    private let role: ButtonTheme.Role
    private let compact, plain, expand, busy: Bool
    @Environment(\.self) private var env

    public init(_ role: ButtonTheme.Role = .primary, compact: Bool = true, plain: Bool = false,
                expand: Bool = true, busy: Bool = false) {
        self.role = role
        self.compact = compact
        self.plain = plain
        self.expand = expand
        self.busy = busy
    }

    public func makeBody(configuration: Configuration) -> some View {
        let colors = env.toolrollThemeColors
        let theme = colors.buttons
        let pair = theme.pair(configuration.role == .destructive ? .stop : role,
                              accent: env.toolrollButtonAccent, cell: colors.surfaceCell, in: env)
        let shape = theme.outline
        let label = face(configuration.label, text: pair.text, theme: theme, inline: env.inlineCardActions)
        if #available(iOS 26, macOS 26, *), theme.style == .glass, env.isEnabled, !env.accessibilityReduceTransparency, !plain {
            // The colors already say "destructive": passing the role too would repaint the glass system red under them.
            Button(action: configuration.trigger) { label }
                .buttonStyle(.glassProminent)
                .buttonBorderShape(theme.shape == .capsule ? .capsule : .roundedRectangle(radius: theme.radius))
                .tint(pair.fill)
        } else {
            Button(role: configuration.role, action: configuration.trigger) {
                label.background(plain ? Color.clear : pair.fill, in: shape)
            }
            .buttonStyle(PressFeedback())
            .opacity(env.isEnabled || busy ? 1 : 0.48)
        }
    }

    func face(_ content: some View, text: Color, theme: ButtonTheme, inline: Bool) -> some View {
        content
            .lineLimit(nil)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            #if os(iOS)
            .font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
            .padding(.horizontal, 12)
            .frame(minWidth: 44, maxWidth: expand && !(role == .secondary && inline) ? .infinity : nil, minHeight: compact ? 44 : 52)
            #else
            .font(.system(size: compact ? 11.5 : 12.5, weight: role == .primary ? .semibold : .medium))
            .padding(.horizontal, compact ? 9 : 12)
            .padding(.vertical, compact ? 4.5 : 6)
            #endif
            .opacity(busy ? 0 : 1)
            .overlay { if busy { ProgressView().controlSize(.small).tint(text) } }
            .foregroundStyle(plain ? DesignTokens.textPrimary : text)
            .contentShape(theme.outline)
            .accessibilityValue(busy ? "In progress" : "")
    }
}

private struct PressFeedback: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.toolrollScrolling) private var scrolling
    @State private var hovered = false
    func makeBody(configuration: Configuration) -> some View {
        let opacity = configuration.isPressed ? 0.72 : hovered ? 0.91 : 1
        return configuration.label
            .opacity(opacity)
            .animation(reduced || scrolling ? nil : .easeOut(duration: DesignTokens.motionFast), value: opacity)
            .onHover { hovered = $0 }
    }
}
