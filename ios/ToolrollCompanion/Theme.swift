import SwiftUI
import UIKit
import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI
import WidgetKit

typealias RelativeTime = ToolrollShared.RelativeTime

/// Appearance preference persisted per device (`UserDefaults`), mirroring `so-theme` on Web & Desktop.
enum AppearanceScheme: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }

    var title: String {
        switch self {
        case .system: return "System"
        case .light: return "Light"
        case .dark: return "Dark"
        }
    }

    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

/// Follow the system unless the person saved a scheme or accent on this device.
@Observable
final class ToolrollAppearance: @unchecked Sendable {
    static let shared = ToolrollAppearance()
    static let themeStorageKey = "appearance.theme.v1"
    static let accentStorageKey = "appearance.accentHex.v1"
    static let swipeToDecideStorageKey = "appearance.swipeToDecide.v1"

    var scheme: AppearanceScheme {
        didSet {
            UserDefaults.standard.set(scheme.rawValue, forKey: Self.themeStorageKey)
        }
    }

    var accentHex: String {
        didSet {
            let clean = SignalAccent.normalHex(accentHex) ?? SignalAccent.defaultHex
            if accentHex != clean {
                accentHex = clean
                return
            }
            UserDefaults.standard.set(clean, forKey: Self.accentStorageKey)
            ToolrollAppGroup.saveSharedAccent(clean)
            WidgetCenter.shared.reloadAllTimelines()
        }
    }

    var swipeToDecide: Bool {
        didSet {
            UserDefaults.standard.set(swipeToDecide, forKey: Self.swipeToDecideStorageKey)
        }
    }

    init() {
        let savedScheme = UserDefaults.standard.string(forKey: Self.themeStorageKey)
        scheme = savedScheme.flatMap(AppearanceScheme.init(rawValue:)) ?? .system
        let savedAccent = SignalAccent.normalHex(UserDefaults.standard.string(forKey: Self.accentStorageKey)) ?? SignalAccent.defaultHex
        accentHex = savedAccent
        swipeToDecide = UserDefaults.standard.bool(forKey: Self.swipeToDecideStorageKey)
        ToolrollAppGroup.saveSharedAccent(savedAccent)
    }

    var isDefaultInk: Bool { SignalAccent.isDefaultInk(accentHex) }

    var accentLabel: String { isDefaultInk ? "System" : SignalAccent.label(for: accentHex) }

    var signal: Color {
        ToolrollColor.signal(for: accentHex, fallback: DesignTokens.tintAction)
    }

    /// Readable label color over `signal`.
    var onSignal: Color {
        ToolrollColor.onSignal(for: accentHex, fallback: DesignTokens.tintOnAction)
    }

    /// Accent text on paper.
    var signalText: Color { signal }

    /// Soft tinted wash behind accent callouts.
    var signalSoft: Color {
        ToolrollColor.signalSoft(for: accentHex, fallback: DesignTokens.tint.opacity(0.12))
    }

    /// Switch tint: system tint by default, or the chosen Signal accent.
    var toggleTint: Color {
        isDefaultInk ? ToolrollTheme.toggleOn : signal
    }

    /// Converts a SwiftUI `Color` from `ColorPicker` into normalized `#rrggbb`.
    static func hexString(from color: Color) -> String? {
        let ui = UIColor(color)
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard ui.getRed(&r, green: &g, blue: &b, alpha: &a) else { return nil }
        return SignalAccentRGB(r: Double(r), g: Double(g), b: Double(b)).hex
    }

    /// Swatch color for the raw chosen hex (used by the picker UI).
    var swatchColor: Color {
        guard !isDefaultInk, let rgb = SignalAccent.parseRGB(accentHex) else { return DesignTokens.tint }
        return Color(red: rgb.r, green: rgb.g, blue: rgb.b)
    }
}

extension EnvironmentValues {
    @Entry var toolrollAppearance = ToolrollAppearance.shared
    /// What's on screen is cached from an earlier visit (the Mac can't be reached). Borders and state accents fade;
    /// text keeps full contrast, and a "Last updated" banner says how old it is.
    @Entry var showsStaleData = false
}

/// Native surfaces and semantic status colors.
enum ToolrollTheme {
    static let paper = DesignTokens.surfaceWindow
    static let surface = DesignTokens.surfaceCell
    static let raised = DesignTokens.surfaceRaised
    static let subtleFill = DesignTokens.surfaceField
    static let border = DesignTokens.separator
    static let hairline = DesignTokens.separator
    static let controlLine = DesignTokens.separator
    static let ink = DesignTokens.textPrimary
    static let onInk = DesignTokens.surfaceContent
    static let body = DesignTokens.textPrimary
    static let muted = DesignTokens.textSecondary
    static let subtle = DesignTokens.textTertiary
    static let toggleOn = DesignTokens.tint
    static let disabledFill = DesignTokens.surfaceRaised
    static let neutralInk = DesignTokens.textSecondary
    static let neutralSoft = DesignTokens.surfaceRaised
    static let changedMark = DesignTokens.selection.opacity(0.18)
    static let danger = DesignTokens.statusFailed
    static let dangerSoft = DesignTokens.diffRemovedFill
    static let dangerInk = DesignTokens.textPrimary
    static let success = DesignTokens.statusDone
    static let successSoft = DesignTokens.diffAddedFill
    static let successInk = DesignTokens.textPrimary
    static let info = DesignTokens.statusWorking
    static let infoSoft = DesignTokens.statusWorking.opacity(0.15)
    static let diffAddFill = DesignTokens.diffAddedFill
    static let diffDelFill = DesignTokens.diffRemovedFill
    static let terminalBg = DesignTokens.terminalBackground
    static let terminalSurface = DesignTokens.surfaceField
    static let terminalBorder = DesignTokens.separator
    static let terminalInk = DesignTokens.terminalForeground
    static let terminalMuted = DesignTokens.syntaxComment
    static let terminalBlue = DesignTokens.terminalAnsi[4]
    static let terminalGreen = DesignTokens.terminalAnsi[2]
    static let terminalRed = DesignTokens.terminalAnsi[1]
}

/// An uppercase section label ("DONE WHEN", "PLAN", "PAIRED MAC").
struct SectionLabel: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text.uppercased())
            .font(.caption.weight(.semibold))
            .tracking(0.4)
            .foregroundStyle(ToolrollTheme.muted)
            .accessibilityAddTraits(.isHeader)
    }
}

/// Grouped content is separated from the window by its fill.
struct CardBackground: ViewModifier {
    var radius: CGFloat = DesignTokens.radiusSheet

    func body(content: Content) -> some View {
        content.background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
    }
}

/// Terminal output keeps its own opaque surface.
struct TerminalCardBackground: ViewModifier {
    var radius: CGFloat = 12

    func body(content: Content) -> some View {
        content.background(ToolrollTheme.terminalBg, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
    }
}

/// Over cached data while the Mac can't be reached: how old it is, kept current by the minute.
struct StaleDataBanner: View {
    let lastUpdated: Date?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            HStack(spacing: 8) {
                Image(systemName: Vocabulary.Status.waiting.sf)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .accessibilityHidden(true)
                Text(lastUpdated.map { "Cached · last updated \(RelativeTime.ago($0, now: context.date))" } ?? "Showing cached data from last visit")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.ink)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card(radius: 10)
        }
        .accessibilityElement(children: .combine)
    }
}

extension View {
    func card(radius: CGFloat = DesignTokens.radiusSheet) -> some View {
        modifier(CardBackground(radius: radius))
    }

    func terminalCard(radius: CGFloat = 12) -> some View {
        modifier(TerminalCardBackground(radius: radius))
    }
}

/// Primary act: system tint or saved accent, 52pt tall (44 compact), 12pt corners.
struct SignalButtonStyle: ButtonStyle {
    var compact = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.toolrollAppearance) private var appearance

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: compact ? 44 : 52)
            .padding(.horizontal, 16)
            .foregroundStyle(isEnabled ? appearance.onSignal : ToolrollTheme.muted)
            .background(isEnabled ? appearance.signal : ToolrollTheme.disabledFill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .scaleEffect(configuration.isPressed ? 0.98 : 1.0)
            .opacity(configuration.isPressed ? 0.88 : 1)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

/// Protected work and exceptions still require a passkey.
struct DeliberateButtonStyle: ButtonStyle {
    var compact = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.toolrollAppearance) private var appearance

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: compact ? 44 : 52)
            .padding(.horizontal, 12)
            .foregroundStyle(isEnabled ? ToolrollTheme.ink : ToolrollTheme.subtle)
            .background(isEnabled ? appearance.signalSoft : ToolrollTheme.disabledFill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .scaleEffect(configuration.isPressed ? 0.98 : 1.0)
            .opacity(configuration.isPressed ? 0.84 : 1)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

/// Secondary actions use a quiet fill.
struct OutlineButtonStyle: ButtonStyle {
    var compact = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: compact ? 44 : 52)
            .padding(.horizontal, 16)
            .foregroundStyle(isEnabled ? ToolrollTheme.ink : ToolrollTheme.subtle)
            .background(ToolrollTheme.ink.opacity(0.09), in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .scaleEffect(configuration.isPressed ? 0.98 : 1.0)
            .opacity(configuration.isPressed ? 0.84 : 1)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

/// A small pill button ("Lock now", "Paste", "Done").
struct PillButtonStyle: ButtonStyle {
    var filled = false
    @Environment(\.toolrollAppearance) private var appearance

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(filled ? .semibold : .medium))
            .padding(.horizontal, 14)
            .frame(minHeight: 34)
            .foregroundStyle(filled ? appearance.onSignal : ToolrollTheme.ink)
            .background(RoundedRectangle(cornerRadius: DesignTokens.radiusMd).fill(filled ? appearance.signal : ToolrollTheme.ink.opacity(0.09)))
            .opacity(configuration.isPressed ? 0.8 : 1)
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
    }
}

/// A round 44pt icon button on paper (Settings, Back, Open on Mac).
struct RoundIconButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            .foregroundStyle(ToolrollTheme.ink)
            .frame(width: 44, height: 44)
            .background(Circle().fill(ToolrollTheme.ink.opacity(0.09)))
            .opacity(configuration.isPressed ? 0.75 : 1)
            .contentShape(Circle())
    }
}

/// Alias kept for existing call sites that adopt the primary style.
typealias InkButtonStyle = SignalButtonStyle

/// The brand mark: three skewed bars, the middle one taller (DESIGN.md).
struct BrandMark: View {
    var size: CGFloat = 64
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ToolrollBrandTile(
            size: size,
            background: colorScheme == .dark ? DesignTokens.surfaceCell : ToolrollTheme.ink,
            foreground: colorScheme == .dark ? DesignTokens.textPrimary : ToolrollTheme.onInk,
            borderTopOpacity: 0,
            borderBottomOpacity: 0
        )
    }
}
