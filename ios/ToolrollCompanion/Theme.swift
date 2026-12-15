import SwiftUI
import UIKit
import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI
import WidgetKit

typealias RelativeTime = ToolrollShared.RelativeTime
typealias StatusGlyph = ToolrollSharedUI.StatusGlyph

@Observable
final class ToolrollAppearance: @unchecked Sendable {
    static let shared = ToolrollAppearance()
    @MainActor static let current: AppearanceModel = {
        let model = AppearanceModel()
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        var pref = AppearancePreference()
        var overridden = false
        if let i = args.firstIndex(of: "--theme"), i + 1 < args.count, let choice = Theme(rawValue: args[i + 1]) {
            pref.select(choice)
            overridden = true
        }
        if let i = args.firstIndex(of: "--scheme"), i + 1 < args.count, ["auto", "light", "dark"].contains(args[i + 1]) {
            pref.scheme = args[i + 1]
            overridden = true
        }
        if overridden { model.preview(pref) }
        #endif
        return model
    }()
    @MainActor var model: AppearanceModel { Self.current }
    static let swipeToDecideStorageKey = "appearance.swipeToDecide.v1"
    var swipeToDecide = UserDefaults.standard.bool(forKey: swipeToDecideStorageKey) {
        didSet { UserDefaults.standard.set(swipeToDecide, forKey: Self.swipeToDecideStorageKey) }
    }

    @MainActor func synchronize(_ app: CompanionAppState) async {
        guard !app.usesDemoData, app.activeMacID != nil else { return }
        let key = app.canvasSession
        let old = UserDefaults.standard.string(forKey: "appearance.theme.v1")
        let legacy = old.map { AppearancePreference.legacy(theme: $0, glass: true) }
        await model.connect(session: key, legacy: legacy, firstRun: app.pairedCount > 0) { [weak app] value, migrate in
            guard let app else { throw CompanionMacRoutingError.notActive }
            return try await app.appearance(value, migrate: migrate, pairing: key)
        }
        if model.value.saved {
            UserDefaults.standard.removeObject(forKey: "appearance.theme.v1")
            UserDefaults.standard.removeObject(forKey: "appearance.accentHex.v1")
        }
    }

    @MainActor var signal: Color { model.value.action }
    var onSignal: Color { DesignTokens.tintOnAction }
    @MainActor var signalText: Color { signal }
    @MainActor var signalSoft: Color { signal.opacity(0.12) }
    @MainActor var toggleTint: Color { model.value.accentChoice == .system ? ToolrollTheme.toggleOn : signal }
}

extension EnvironmentValues {
    @Entry var toolrollAppearance = ToolrollAppearance.shared
    /// What's on screen is cached from an earlier visit (the Mac can't be reached). Borders and state accents fade;
    /// text keeps full contrast, and a "Last updated" banner says how old it is.
    @Entry var showsStaleData = false
}

/// Native surfaces and semantic status colors.
enum ToolrollTheme {
    @MainActor static var isSystemTheme: Bool { ToolrollAppearance.current.value.palette == .system }
    @MainActor static var colors: ThemeColors { ToolrollAppearance.current.value.palette.colors }
    @MainActor static var paper: Color { colors.surfaceWindow }
    @MainActor static var surface: Color { colors.surfaceCell }
    @MainActor static var raised: Color { colors.surfaceRaised }
    @MainActor static var subtleFill: Color { colors.surfaceField }
    static let border = DesignTokens.separator
    static let hairline = DesignTokens.separator
    static let controlLine = DesignTokens.separator
    static let ink = DesignTokens.textPrimary
    static let onInk = DesignTokens.surfaceContent
    static let body = DesignTokens.textPrimary
    static let muted = DesignTokens.textSecondary
    static let subtle = DesignTokens.textTertiary
    static let toggleOn = DesignTokens.tint
    @MainActor static var disabledFill: Color { colors.surfaceRaised }
    static let neutralInk = DesignTokens.textSecondary
    @MainActor static var neutralSoft: Color { colors.surfaceRaised }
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
    @MainActor static var content: Color { colors.surfaceContent }
    @MainActor static var terminalBg: Color { colors.terminalBackground }
    @MainActor static var terminalSurface: Color { colors.terminalBackground }
    static let terminalBorder = DesignTokens.separator
    @MainActor static var terminalInk: Color { colors.terminalForeground }
    @MainActor static var terminalMuted: Color { colors.syntaxComment }
    @MainActor static var terminalBlue: Color { colors.terminalAnsi[4] }
    @MainActor static var terminalGreen: Color { colors.terminalAnsi[2] }
    @MainActor static var terminalRed: Color { colors.terminalAnsi[1] }
}

/// An uppercase section label ("DONE WHEN", "PLAN", "PAIRED MAC").
struct SectionLabel: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.footnote.weight(.semibold))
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

    func themedSheetBackground() -> some View {
        modifier(ThemedSheetBackground())
    }

    func themedGroupedSurface() -> some View {
        modifier(ThemedGroupedSurface())
    }

    func themedRowSurface() -> some View {
        modifier(ThemedRowSurface())
    }

    func themedProminentForeground() -> some View {
        modifier(ThemedProminentForeground())
    }
}

/// Applies the active theme's window surface to presented sheets; System keeps native sheet elevation.
/// Emits the preference from a background child so switching themes never recreates a NavigationStack.
private struct ThemedSheetBackground: ViewModifier {
    @Environment(\.toolrollAppearance) private var appearance

    func body(content: Content) -> some View {
        content
            .tint(appearance.signalText)
            .background {
                if appearance.model.value.palette != .system {
                    Color.clear.presentationBackground(ToolrollTheme.paper)
                }
            }
    }
}

/// Applies the active theme's window surface behind grouped Lists and Forms; System keeps native grouped styling.
private struct ThemedGroupedSurface: ViewModifier {
    @Environment(\.toolrollAppearance) private var appearance

    func body(content: Content) -> some View {
        let themed = appearance.model.value.palette != .system
        content
            .scrollContentBackground(themed ? .hidden : .automatic)
            .background {
                if themed { ToolrollTheme.paper.ignoresSafeArea() }
            }
    }
}

/// Applies the active theme's grouped cell fill to List and Form rows; System keeps native cell fills.
private struct ThemedRowSurface: ViewModifier {
    @Environment(\.toolrollAppearance) private var appearance

    func body(content: Content) -> some View {
        let themed = appearance.model.value.palette != .system
        content.listRowBackground(themed ? ToolrollTheme.surface : nil)
    }
}

/// Keeps prominent button labels at AA+ contrast on bright dark-mode theme accents; System keeps native white-on-blue.
private struct ThemedProminentForeground: ViewModifier {
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.isEnabled) private var isEnabled

    @ViewBuilder func body(content: Content) -> some View {
        if !isEnabled || appearance.model.value.accentChoice == .system {
            content
        } else {
            content.foregroundStyle(appearance.onSignal)
        }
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
            .animation(interactionSpring, value: configuration.isPressed)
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
            .animation(interactionSpring, value: configuration.isPressed)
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
            .animation(interactionSpring, value: configuration.isPressed)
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
            .frame(minHeight: 44)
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
            background: colorScheme == .dark ? ToolrollTheme.surface : ToolrollTheme.ink,
            foreground: colorScheme == .dark ? DesignTokens.textPrimary : ToolrollTheme.onInk,
            borderTopOpacity: 0,
            borderBottomOpacity: 0
        )
    }
}

@MainActor
var interactionSpring: Animation? {
    UIAccessibility.isReduceMotionEnabled ? nil : .spring()
}

@MainActor
func dismissKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
}

// Measure the unconstrained content, never the keyboard-constrained viewport.
struct FittedSheet<Content: View>: View {
    @Environment(\.toolrollThemeColors) private var colors
    @ViewBuilder let content: () -> Content
    @State private var height: CGFloat = 280

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12, content: content)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.top, 24)
                .padding(.bottom, 12)
                .onGeometryChange(for: CGFloat.self) { ceil($0.size.height) } action: {
                    if $0 > 0 { height = $0 }
                }
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .background(colors.surfaceWindow.ignoresSafeArea())
        .themedSheetBackground()
        .presentationDetents([.height(height)])
        .presentationDragIndicator(.visible)
    }
}
