import AppKit
import ImageIO
import Observation
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.AppearancePreference

@MainActor
@Observable
public final class WorkspaceThemeEngine {
    public static let shared = WorkspaceThemeEngine()

    public let appearance = AppearanceModel()
    public var glass: Bool {
        appearance.value.style(reduced: NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency) == .glass
    }

    public func synchronize(_ client: ToolrollClient?, firstRun: Bool) async {
        guard !preview, let client else { return }
        let transport = await client.transport
        let legacy = AppearancePreference.legacy(theme: config.activeTheme, glass: config.glassChrome)
        let key = transport.origin + "/" + transport.account
        await appearance.connect(session: key, legacy: legacy == AppearancePreference() ? nil : legacy,
                                 firstRun: firstRun) { value, migrate in
            try await client.appearance(value, migrate: migrate)
        }
    }

    public private(set) var config: WorkspaceAppearanceConfig
    private var dirFD: Int32 = -1
    private var watchSource: DispatchSourceFileSystemObject?

    private let preview = CommandLine.arguments.contains("--demo")

    private init() {
        if preview {
            self.config = WorkspaceAppearanceConfig()
            #if DEBUG
            let args = CommandLine.arguments
            if args.contains("--screen"), let index = args.firstIndex(of: "--appearance"),
               args.indices.contains(index + 1), ["light", "dark"].contains(args[index + 1]) {
                config.activeTheme = args[index + 1]
            }
            #endif
            return
        }
        self.config = WorkspaceThemeStore.load()
        startWatchingConfigDirectory()
    }

    public func reload() {
        guard !preview else { return }
        let next = WorkspaceThemeStore.load()
        if next != config {
            config = next
        }
    }

    public func apply(
        theme: String? = nil,
        accent: String? = nil,
        density: String? = nil,
        listSide: String? = nil,
        showCosts: Bool? = nil,
        glassChrome: Bool? = nil,
        sidebarVibrancy: Bool? = nil,
        notifyAsks: Bool? = nil,
        notifyFinished: Bool? = nil
    ) {
        if preview {
            if let theme { config.activeTheme = theme }
            if let accent { config.accent = accent }
            if let density { config.density = density }
            if let listSide { config.listSide = listSide }
            if let showCosts { config.showCosts = showCosts }
            if let glassChrome { config.glassChrome = glassChrome }
            if let sidebarVibrancy { config.sidebarVibrancy = sidebarVibrancy }
            if let notifyAsks { config.notifyAsks = notifyAsks }
            if let notifyFinished { config.notifyFinished = notifyFinished }
            return
        }
        WorkspaceThemeStore.savePreferences(
            theme: theme,
            accent: accent,
            density: density,
            listSide: listSide,
            showCosts: showCosts,
            glassChrome: glassChrome,
            sidebarVibrancy: sidebarVibrancy,
            notifyAsks: notifyAsks,
            notifyFinished: notifyFinished
        )
        reload()
    }

    public func resetToSignal() {
        appearance.change(AppearancePreference())
        apply(
            density: "comfortable",
            listSide: "left",
            showCosts: true,
            sidebarVibrancy: false
        )
    }

    public var snappyAnimation: Animation? {
        config.reducedMotion ? nil : .snappy(duration: DesignTokens.motionFast)
    }

    public var preferredColorScheme: ColorScheme? {
        if !preview { return appearance.value.colorScheme }
        switch config.activeTheme.lowercased() {
        case "light": return .light
        case "dark", "high-contrast": return .dark
        default: return nil
        }
    }

    private func startWatchingConfigDirectory() {
        let dirURL = WorkspaceThemeStore.configDirectoryURL
        try? FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
        let fd = open(dirURL.path, O_EVTONLY)
        guard fd >= 0 else { return }
        dirFD = fd
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .rename, .extend, .attrib],
            queue: .main
        )
        src.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                self?.reload()
            }
        }
        src.setCancelHandler {
            close(fd)
        }
        watchSource = src
        src.resume()
    }
}

@MainActor
public enum ToolrollPalette {
    private static var theme: ToolrollSharedUI.Theme {
        WorkspaceThemeEngine.shared.appearance.value.palette
    }

    /// A workspace theme (saved palette or overrides) wins over the design tokens, key by key.
    private static var custom: CustomThemePalette? { WorkspaceThemeEngine.shared.config.effectiveCustomPalette }
    private static func pick(_ key: KeyPath<CustomThemePalette, String?>, _ token: Color) -> Color {
        themed(custom, key, token)
    }

    nonisolated static func themed(_ custom: CustomThemePalette?, _ key: KeyPath<CustomThemePalette, String?>, _ token: Color) -> Color {
        guard let custom, let hex = custom[keyPath: key], let color = Color(themeHex: hex) else { return token }
        return color
    }

    public static var ground: Color { pick(\.ground, DesignTokens.surfaceWindow) }
    public static var paper: Color { pick(\.paper, DesignTokens.surfaceCell) }
    public static var raised: Color { pick(\.raised, DesignTokens.surfaceRaised) }
    /// Text areas: a solid fill that contrasts with the page in light and dark, never an outline.
    public static var field: Color { pick(\.fill, DesignTokens.surfaceField) }
    public static var ink: Color { pick(\.ink, DesignTokens.textPrimary) }
    public static var inverseInk: Color { DesignTokens.surfaceContent }
    public static var muted: Color { pick(\.muted, DesignTokens.textSecondary) }
    public static var line: Color { pick(\.line, DesignTokens.separator) }
    public static var inputLine: Color { pick(\.line, DesignTokens.separator) }
    public static var live: Color { pick(\.live, DesignTokens.statusWorking) }
    public static var success: Color { pick(\.success, DesignTokens.statusDone) }
    public static var danger: Color { pick(\.danger, DesignTokens.statusFailed) }
    public static var warning: Color { pick(\.warning, DesignTokens.statusNeeds) }
    public static var signal: Color {
        WorkspaceThemeEngine.shared.appearance.value.action
    }
    public static var onSignal: Color {
        DesignTokens.tintOnAction
    }
    public static var signalSoft: Color {
        signal.opacity(0.16)
    }
    public static var codeBg: Color { theme.colors.surfaceContent }
    public static var composer: Color { DesignTokens.surfaceRaised }
    public static var selection: Color { pick(\.selection, WorkspaceThemeEngine.shared.appearance.value.accentChoice == .system ? DesignTokens.selection : signalSoft) }
    public static var chatBubble: Color { pick(\.chatBubble, theme == .system ? raised : theme.colors.surfaceContent) }
    public static var chatBubbleInk: Color { pick(\.chatBubbleInk, ink) }
    public static var chatBubbleBorder: Color { .clear }
    static var terminal: ThemeColors { theme.colors }
}

public struct HairlineDivider: View {
    public let vertical: Bool
    public init(vertical: Bool = false) {
        self.vertical = vertical
    }
    public var body: some View {
        ToolrollSharedUI.HairlineDivider(vertical: vertical, color: ToolrollPalette.line)
    }
}

struct StatusGlyph: View {
    let tone: TaskStatusTone

    var body: some View {
        WorkStatusSymbol(tone.workTone, animate: !WorkspaceThemeEngine.shared.config.reducedMotion)
    }
}

public struct StatusChip: View {
    public let tone: TaskStatusTone
    public let label: String

    public init(tone: TaskStatusTone, label: String? = nil) {
        self.tone = tone
        if let label, !label.isEmpty {
            self.label = label
        } else {
            switch tone {
            case .needs: self.label = Vocabulary.Status.needsYou.word
            case .running: self.label = Vocabulary.Marks.running.word
            case .queued: self.label = Vocabulary.Status.queued.word
            case .finished: self.label = "Finished"
            case .failed: self.label = Vocabulary.Status.failed.word
            case .unknown: self.label = "Task"
            }
        }
    }

    public var body: some View {
        HStack(spacing: 6) {
            StatusGlyph(tone: tone)
            Text(label).font(.callout)
        }
        .accessibilityElement(children: .combine)
    }
}

public enum KitButtonVariant {
    case primary
    case ghost
    case danger
}

public struct KitButtonStyle: ButtonStyle {
    public let variant: KitButtonVariant
    public let compact: Bool

    public init(_ variant: KitButtonVariant = .ghost, compact: Bool = false) {
        self.variant = variant
        self.compact = compact
    }

    public func makeBody(configuration: Configuration) -> some View {
        KitButtonBody(configuration: configuration, variant: variant, compact: compact)
    }
}

private struct KitButtonBody: View {
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered: Bool = false
    let configuration: ButtonStyleConfiguration
    let variant: KitButtonVariant
    let compact: Bool

    var body: some View {
        configuration.label
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .font(.system(size: compact ? 11.5 : 12.5, weight: variant == .primary ? .semibold : .medium))
            .padding(.horizontal, compact ? 9 : 12)
            .padding(.vertical, compact ? 4.5 : 6)
            .foregroundStyle(foreground)
            .background(background, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .opacity(isEnabled ? (configuration.isPressed ? 0.85 : 1.0) : 0.36)
            .onHover { hovering in
                isHovered = hovering
            }
    }

    private var foreground: Color {
        switch variant {
        case .primary: return ToolrollPalette.onSignal
        case .ghost: return ToolrollPalette.ink
        case .danger: return ToolrollPalette.danger
        }
    }

    private var background: Color {
        switch variant {
        case .primary:
            if configuration.isPressed { return ToolrollPalette.signal.opacity(0.85) }
            if isHovered && isEnabled { return ToolrollPalette.signal.opacity(0.92) }
            return ToolrollPalette.signal
        case .ghost:
            if configuration.isPressed { return ToolrollPalette.selection }
            return ToolrollPalette.ink.opacity(isHovered && isEnabled ? 0.14 : 0.09)
        case .danger:
            return configuration.isPressed ? ToolrollPalette.danger.opacity(0.18) : ToolrollPalette.danger.opacity(isHovered && isEnabled ? 0.13 : 0.08)
        }
    }
}

@MainActor
public final class CanvasThumbnailCache {
    public static let shared = CanvasThumbnailCache()
    private let cache = NSCache<NSString, NSImage>()

    private init() {
        cache.countLimit = 48
        cache.totalCostLimit = 96 * 1024 * 1024
    }

    public func image(key path: String, maxPixelDimension: Int? = nil, data load: () -> Data?) -> NSImage? {
        let mtime = (try? FileManager.default.attributesOfItem(atPath: path)[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        let key = "data:\(path)#\(Int(mtime))#\(maxPixelDimension ?? 0)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        guard let data = load(), let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelDimension ?? 4096,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary) else { return nil }
        let img = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        cache.setObject(img, forKey: key, cost: cg.bytesPerRow * cg.height)
        return img
    }

    public func image(atPath path: String, maxPixelDimension: Int? = nil) -> NSImage? {
        let mtime = (try? FileManager.default.attributesOfItem(atPath: path)[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        let key = "\(path)#\(Int(mtime))#\(maxPixelDimension ?? 0)" as NSString
        if let hit = cache.object(forKey: key) {
            return hit
        }

        let url = URL(fileURLWithPath: path)
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }

        let cgImage: CGImage?
        if let maxDim = maxPixelDimension {
            let opts: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: maxDim,
            ]
            cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary)
        } else {
            let opts: [CFString: Any] = [kCGImageSourceShouldCacheImmediately: true]
            cgImage = CGImageSourceCreateImageAtIndex(source, 0, opts as CFDictionary)
        }

        guard let cg = cgImage else { return nil }
        let img = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        let cost = cg.bytesPerRow * cg.height
        cache.setObject(img, forKey: key, cost: cost)
        return img
    }
}

public struct SidebarVibrancyBackground: NSViewRepresentable {
    public let material: NSVisualEffectView.Material
    public let blendingMode: NSVisualEffectView.BlendingMode

    public init(
        material: NSVisualEffectView.Material = .sidebar,
        blendingMode: NSVisualEffectView.BlendingMode = .behindWindow
    ) {
        self.material = material
        self.blendingMode = blendingMode
    }

    public func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = material
        v.blendingMode = blendingMode
        v.state = .followsWindowActiveState
        return v
    }

    public func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        if nsView.material != material { nsView.material = material }
        if nsView.blendingMode != blendingMode { nsView.blendingMode = blendingMode }
    }
}

public struct ToolrollGlassGroup<Content: View>: View {
    public let spacing: CGFloat
    @ViewBuilder public let content: () -> Content

    public init(spacing: CGFloat = 6, @ViewBuilder content: @escaping () -> Content) {
        self.spacing = spacing
        self.content = content
    }

    public var body: some View {
        if #available(macOS 26.0, *), WorkspaceThemeEngine.shared.glass {
            GlassEffectContainer(spacing: spacing) {
                HStack(spacing: spacing) {
                    content()
                }
            }
        } else {
            HStack(spacing: spacing) {
                content()
            }
        }
    }
}

public struct ToolrollHoverSurfaceModifier: ViewModifier {
    let cornerRadius: CGFloat
    let isSelected: Bool
    @State private var isHovered = false

    public func body(content: Content) -> some View {
        content
            .background(
                (isSelected ? ToolrollPalette.selection : (isHovered ? ToolrollPalette.raised.opacity(0.85) : Color.clear)),
                in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .onHover { hovering in
                isHovered = hovering
            }
    }
}

public struct ToolrollIconButtonStyle: ButtonStyle {
    public let size: CGFloat
    public let isActive: Bool

    public init(size: CGFloat = 26, isActive: Bool = false) {
        self.size = size
        self.isActive = isActive
    }

    public func makeBody(configuration: Configuration) -> some View {
        ToolrollIconButtonBody(configuration: configuration, size: size, isActive: isActive)
    }
}

private struct ToolrollIconButtonBody: View {
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered = false
    let configuration: ButtonStyleConfiguration
    let size: CGFloat
    let isActive: Bool

    var body: some View {
        configuration.label
            .frame(width: size, height: size)
            .background(
                isActive
                    ? ToolrollPalette.paper
                    : (isHovered && isEnabled ? ToolrollPalette.raised : Color.clear),
                in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .opacity(isEnabled ? (configuration.isPressed ? 0.78 : 1.0) : 0.35)
            .onHover { isHovered = $0 }
    }
}

public extension View {
    func toolrollHoverSurface(cornerRadius: CGFloat = 5, isSelected: Bool = false) -> some View {
        modifier(ToolrollHoverSurfaceModifier(cornerRadius: cornerRadius, isSelected: isSelected))
    }

    @ViewBuilder
    @MainActor
    func toolrollGlassCapsule(interactive: Bool = true) -> some View {
        if WorkspaceThemeEngine.shared.glass {
            if #available(macOS 26.0, *) {
                self.glassEffect(interactive ? .regular.interactive() : .regular, in: Capsule())
            } else {
                self
                    .background(.ultraThinMaterial, in: Capsule())
            }
        } else {
            self
                .background(ToolrollPalette.paper, in: Capsule())
        }
    }

    @ViewBuilder
    @MainActor
    func toolrollGlassPanel(cornerRadius: CGFloat = 10, interactive: Bool = false) -> some View {
        if WorkspaceThemeEngine.shared.glass {
            if #available(macOS 26.0, *) {
                self.glassEffect(interactive ? .regular.interactive() : .regular, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            } else {
                self
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            }
        } else {
            self
                .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        }
    }
}

public extension Color {
    @MainActor
    static func fromTerminal(_ tc: TerminalColor, isForeground: Bool) -> Color {
        switch tc {
        case .default:
            return isForeground ? ToolrollPalette.terminal.terminalForeground : .clear
        case .ansi(let code):
            let ansi = ToolrollPalette.terminal.terminalAnsi
            return ansi.indices.contains(Int(code)) ? ansi[Int(code)] : ToolrollPalette.terminal.terminalForeground
        case .palette(let idx):
            if idx < 16 { return fromTerminal(.ansi(idx), isForeground: isForeground) }
            if idx >= 232 {
                let v = Double(8 + Int(idx - 232) * 10) / 255.0
                return Color(red: v, green: v, blue: v)
            }
            let c = Int(idx - 16)
            let r = Double((c / 36) * 51) / 255.0
            let g = Double(((c / 6) % 6) * 51) / 255.0
            let b = Double((c % 6) * 51) / 255.0
            return Color(red: r, green: g, blue: b)
        case .rgb(let r, let g, let b):
            return Color(red: Double(r) / 255.0, green: Double(g) / 255.0, blue: Double(b) / 255.0)
        }
    }
}

private struct SheetOutsideClickObserver: NSViewRepresentable {
    let onDismiss: () -> Void

    @MainActor
    final class Coordinator {
        var onDismiss: () -> Void
        weak var anchorView: NSView?
        var monitor: Any?

        init(onDismiss: @escaping () -> Void) {
            self.onDismiss = onDismiss
        }

        func installIfNeeded() {
            guard monitor == nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
                guard let self,
                      let sheetWindow = self.anchorView?.window,
                      let parentWindow = sheetWindow.sheetParent,
                      sheetWindow.attachedSheet == nil,
                      event.window === parentWindow
                else {
                    return event
                }
                let dismissAction = self.onDismiss
                DispatchQueue.main.async {
                    dismissAction()
                }
                return nil
            }
        }

        func teardown() {
            if let monitor {
                NSEvent.removeMonitor(monitor)
                self.monitor = nil
            }
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onDismiss: onDismiss)
    }

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        context.coordinator.anchorView = view
        context.coordinator.installIfNeeded()
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.anchorView = nsView
        context.coordinator.onDismiss = onDismiss
        context.coordinator.installIfNeeded()
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.teardown()
    }
}

private struct DismissSheetOnOutsideClickModifier: ViewModifier {
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content.background(
            SheetOutsideClickObserver {
                dismiss()
            }
            .frame(width: 0, height: 0)
        )
    }
}

public extension View {
    func dismissSheetOnOutsideClick() -> some View {
        modifier(DismissSheetOnOutsideClickModifier())
    }
}

extension Color {
    /// "#rgb" or "#rrggbb" from a workspace theme file.
    init?(themeHex raw: String) {
        var hex = raw.trimmingCharacters(in: .whitespaces)
        if hex.hasPrefix("#") { hex.removeFirst() }
        if hex.count == 3 { hex = hex.map { "\($0)\($0)" }.joined() }
        guard hex.count == 6, let value = UInt32(hex, radix: 16) else { return nil }
        self.init(.sRGB, red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }
}
