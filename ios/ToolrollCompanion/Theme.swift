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

/// Theme (System / Light / Dark) and customizable Signal Accent (default Ink, or any color perceptually adjusted for
/// WCAG contrast in both Light and Dark modes — identical to Web `src/accent-colors.ts` and Mac `SignalAccent`).
/// Status hues stay reserved: blue = running, green = success, red = problem. Zero amber anywhere.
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

    var accentLabel: String { SignalAccent.label(for: accentHex) }

    var signal: Color {
        ToolrollColor.signal(for: accentHex, fallback: ToolrollTheme.ink)
    }

    /// Readable label color over `signal`.
    var onSignal: Color {
        ToolrollColor.onSignal(for: accentHex, fallback: ToolrollTheme.onInk)
    }

    /// Accent text on paper.
    var signalText: Color { signal }

    /// Soft tinted wash behind accent callouts.
    var signalSoft: Color {
        ToolrollColor.signalSoft(for: accentHex, fallback: ToolrollTheme.raised)
    }

    /// Switch tint: ink/green for default Ink, or the chosen Signal accent.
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
        guard let rgb = SignalAccent.parseRGB(accentHex) else { return ToolrollTheme.ink }
        return Color(red: rgb.r, green: rgb.g, blue: rgb.b)
    }
}

extension EnvironmentValues {
    @Entry var toolrollAppearance = ToolrollAppearance.shared
    /// What's on screen is cached from an earlier visit (the Mac can't be reached). Borders and state accents fade;
    /// text keeps full contrast, and a "Last updated" banner says how old it is.
    @Entry var showsStaleData = false
}

/// Unified Signal Design Language for iOS: calm graphite/paper neutrals, machined 1px hairlines with dark top-edge
/// light catch, one customizable Signal accent (Ink by default), dedicated dark terminal surface, and semantic status hues.
/// No amber or yellow anywhere.
enum ToolrollTheme {
    private static func dynamic(_ light: UInt32, _ dark: UInt32, lightAlpha: Double = 1, darkAlpha: Double = 1) -> Color {
        ToolrollColor.dynamic(light: light, dark: dark, lightAlpha: lightAlpha, darkAlpha: darkAlpha)
    }

    /// Canvas (Light #F5F5F3 / Dark #0E0E10).
    static let paper = dynamic(0xF5F5F3, 0x0E0E10)
    /// Card / sheet surface (Light #FFFFFF / Dark #18181B).
    static let surface = dynamic(0xFFFFFF, 0x18181B)
    /// Raised well / segmented track / hunk header.
    static let raised = dynamic(0xEFEFEC, 0x222226)
    static let subtleFill = raised
    /// Card border (Light #E4E4E0 / Dark #2A2A2E).
    static let border = dynamic(0xE4E4E0, 0x2A2A2E)
    /// Row divider inside a card.
    static let hairline = dynamic(0xEFEFEC, 0x242428)
    /// Outline of a secondary control (Light #CFCFCA / Dark #3A3A3F).
    static let controlLine = dynamic(0xCFCFCA, 0x3A3A3F)
    static let topHighlight = dynamic(0xFFFFFF, 0xFFFFFF, lightAlpha: 0.0, darkAlpha: 0.06)

    static let ink = dynamic(0x111113, 0xEDEDEA)
    static let onInk = dynamic(0xFFFFFF, 0x0E0E10)
    /// Body text a step down from ink.
    static let body = dynamic(0x3B3B38, 0xC9C9C4)
    static let muted = dynamic(0x5F5F5B, 0xA1A19B)
    static let subtle = dynamic(0x8A8A86, 0x76767A)
    /// A switch that's on: ink on paper; in dark, green (a light knob on a light track would vanish).
    static let toggleOn = dynamic(0x111113, 0x2FB574)
    /// A disabled primary button.
    static let disabledFill = dynamic(0xD9D9D5, 0x2C2C30)

    static let neutralInk = dynamic(0x525257, 0xB4B4BC)
    static let neutralSoft = dynamic(0xEFEFEC, 0x222226)
    /// A highlight behind changed words (stale plan).
    static let changedMark = dynamic(0xE6E6E1, 0x34343A)
    /// Decision card risk bars: low, medium and high differ in both length and lightness (zero amber).
    static let riskTrack = dynamic(0xEAEAE6, 0x25252A)
    static let riskLow = dynamic(0xA6A6A0, 0x575760)
    static let riskMedium = dynamic(0x5E5E59, 0xA3A3AD)
    static let riskHigh = dynamic(0x7A1A12, 0xFFC2B8)

    static let danger = dynamic(0xB42318, 0xFF8A7A)
    static let dangerSoft = dynamic(0xFBEAE8, 0xFF8A7A, darkAlpha: 0.14)
    static let dangerInk = dynamic(0x7A1A12, 0xFFB4A8)
    static let success = dynamic(0x1A7348, 0x3DD68C)
    static let successSoft = dynamic(0xE7F3EC, 0x3DD68C, darkAlpha: 0.13)
    static let successInk = dynamic(0x14583A, 0x8BE5B6)
    /// Running / live only.
    static let info = dynamic(0x1D5FD1, 0x6EA2FF)
    static let infoSoft = dynamic(0xDCE7FA, 0x6EA2FF, darkAlpha: 0.18)

    // Diff line backgrounds calibrated for crisp light & dark readability.
    static let diffAddFill = dynamic(0xEBF9F0, 0x3DD68C, darkAlpha: 0.13)
    static let diffDelFill = dynamic(0xFEF0EE, 0xFF977D, darkAlpha: 0.13)

    // Dedicated dark terminal / agent output palette (consistent across light & dark system schemes).
    static let terminalBg = dynamic(0x111113, 0x09090B)
    static let terminalSurface = dynamic(0x1A1A1D, 0x141417)
    static let terminalBorder = dynamic(0xFFFFFF, 0xFFFFFF, lightAlpha: 0.10, darkAlpha: 0.09)
    static let terminalHighlight = Color.white.opacity(0.09)
    static let terminalInk = ToolrollColor.hex(0xEDEDEA)
    static let terminalMuted = ToolrollColor.hex(0x9A9A95)
    static let terminalBlue = ToolrollColor.hex(0x8FB4F5)
    static let terminalGreen = ToolrollColor.hex(0x3DD68C)
    static let terminalRed = ToolrollColor.hex(0xFF977D)
}

/// The one state tone a row or task carries. What waits on a person uses the Signal accent; only running/live is blue.
enum StateTone {
    case needs
    case live
    case done
    case failed
    case neutral

    func hue(appearance: ToolrollAppearance) -> Color {
        switch self {
        case .needs: return appearance.signal
        case .live: return ToolrollTheme.info
        case .done: return ToolrollTheme.success
        case .failed: return ToolrollTheme.danger
        case .neutral: return ToolrollTheme.muted
        }
    }

    var hue: Color {
        switch self {
        case .needs: return ToolrollTheme.ink
        case .live: return ToolrollTheme.info
        case .done: return ToolrollTheme.success
        case .failed: return ToolrollTheme.danger
        case .neutral: return ToolrollTheme.muted
        }
    }
}

/// What waits on a person: a solid Signal chip ("Approve plan", "Review result"). Outlined when the data is saved, not live.
struct InkChip: View {
    let text: String
    var outlined = false
    @Environment(\.showsStaleData) private var stale
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        let hollow = outlined || stale
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundStyle(hollow ? appearance.signalText : appearance.onSignal)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background {
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(hollow ? Color.clear : appearance.signal)
            }
            .overlay {
                if hollow {
                    RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(appearance.signal, lineWidth: 1)
                }
            }
    }
}

/// Running: a blue dot with a soft halo.
struct LiveDot: View {
    var body: some View {
        Circle()
            .fill(ToolrollTheme.info)
            .frame(width: 8, height: 8)
            .padding(4)
            .background(Circle().fill(ToolrollTheme.infoSoft))
            .accessibilityHidden(true)
    }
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

/// Quiet inline status indicator: 7pt semantic/accent dot + sentence-case label. No boxed sticker badges.
struct StatusDotLabel: View {
    let word: String
    let tone: StateTone
    var size: Font = .caption
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.showsStaleData) private var stale

    var body: some View {
        let color = tone.hue(appearance: appearance)
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)
            Text(word)
                .font(size.weight(.medium))
                .foregroundStyle(tone == .neutral ? ToolrollTheme.muted : color)
        }
        .opacity(stale ? 0.6 : 1)
    }
}

/// Quiet machined surface card: 12pt radius, subtle 1px hairline (never a bright white wireframe box),
/// plus a razor-thin dark-mode top-edge light catch.
struct CardBackground: ViewModifier {
    var radius: CGFloat = 14
    @Environment(\.showsStaleData) private var stale

    func body(content: Content) -> some View {
        content
            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(ToolrollTheme.border, lineWidth: 1)
                    .opacity(stale ? 0.6 : 1)
            )
    }
}

/// Dedicated dark terminal surface with quiet hairline and machined top-edge light catch.
struct TerminalCardBackground: ViewModifier {
    var radius: CGFloat = 12

    func body(content: Content) -> some View {
        content
            .background(ToolrollTheme.terminalBg, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(
                        LinearGradient(
                            colors: [Color.white.opacity(0.14), Color.white.opacity(0.06)],
                            startPoint: .top,
                            endPoint: .bottom
                        ),
                        lineWidth: 1
                    )
            )
    }
}

/// Over cached data while the Mac can't be reached: how old it is, kept current by the minute.
struct StaleDataBanner: View {
    let lastUpdated: Date?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            HStack(spacing: 8) {
                Image(systemName: "clock")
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
    func card(radius: CGFloat = 14) -> some View {
        modifier(CardBackground(radius: radius))
    }

    func terminalCard(radius: CGFloat = 12) -> some View {
        modifier(TerminalCardBackground(radius: radius))
    }
}

/// Primary act: Signal accent fill (Ink by default), 52pt tall (44 compact), 12pt corners.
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
            .background(isEnabled ? appearance.signal : ToolrollTheme.disabledFill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .scaleEffect(configuration.isPressed ? 0.98 : 1.0)
            .opacity(configuration.isPressed ? 0.88 : 1)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

/// A deliberate act that always asks for the passkey (protected work, exceptions): a Signal outline, not a fill, so the
/// hand slows down.
struct DeliberateButtonStyle: ButtonStyle {
    var compact = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.toolrollAppearance) private var appearance

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: compact ? 44 : 52)
            .padding(.horizontal, 12)
            .foregroundStyle(isEnabled ? appearance.signalText : ToolrollTheme.subtle)
            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(isEnabled ? appearance.signal : ToolrollTheme.controlLine, lineWidth: 2))
            .scaleEffect(configuration.isPressed ? 0.98 : 1.0)
            .opacity(configuration.isPressed ? 0.84 : 1)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

/// Secondary: surface fill, a thin control outline, ink label.
struct OutlineButtonStyle: ButtonStyle {
    var compact = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: compact ? 44 : 52)
            .padding(.horizontal, 16)
            .foregroundStyle(isEnabled ? ToolrollTheme.ink : ToolrollTheme.subtle)
            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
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
            .background(Capsule().fill(filled ? appearance.signal : ToolrollTheme.surface))
            .overlay { if !filled { Capsule().strokeBorder(ToolrollTheme.controlLine, lineWidth: 1) } }
            .opacity(configuration.isPressed ? 0.8 : 1)
            .contentShape(Capsule())
    }
}

/// A round 44pt icon button on paper (Settings, Back, Open on Mac).
struct RoundIconButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            .foregroundStyle(ToolrollTheme.ink)
            .frame(width: 44, height: 44)
            .background(Circle().fill(ToolrollTheme.surface))
            .overlay(Circle().strokeBorder(ToolrollTheme.border, lineWidth: 1))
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
            background: colorScheme == .dark ? Color(uiColor: UIColor(white: 0.12, alpha: 1)) : ToolrollTheme.ink,
            foreground: colorScheme == .dark ? Color(uiColor: UIColor(white: 0.94, alpha: 1)) : ToolrollTheme.onInk,
            borderTopOpacity: colorScheme == .dark ? 0.18 : 0,
            borderBottomOpacity: colorScheme == .dark ? 0.06 : 0
        )
    }
}
