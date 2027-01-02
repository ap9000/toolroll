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
        let legacy = config.localAppearance
        let key = transport.origin + "/" + transport.account
        await appearance.connect(session: key, legacy: legacy == AppearancePreference() ? nil : legacy,
                                 firstRun: firstRun) { value, migrate in
            try await client.appearance(value, migrate: migrate)
        }
    }

    public private(set) var config: WorkspaceAppearanceConfig
    private var fileWatch: DispatchSourceFileSystemObject?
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
        appearance.preview(config.localAppearance)
        startWatchingConfigDirectory()
    }

    public func reload() {
        guard !preview else { return }
        let next = WorkspaceThemeStore.load()
        if next != config {
            if next.activeTheme != config.activeTheme, !appearance.value.saved,
               !appearance.customizing, appearance.problem == nil {
                appearance.preview(next.localAppearance)
            }
            config = next
        }
    }

    public func apply(
        theme: String? = nil,
        listSide: String? = nil,
        density: String? = nil,
        reducedMotion: Bool? = nil
    ) {
        if preview {
            if let theme { config.activeTheme = theme }
            if let listSide { config.listSide = listSide }
            if let density { config.density = density }
            if let reducedMotion { config.reducedMotion = reducedMotion }
            return
        }
        WorkspaceThemeStore.savePreferences(theme: theme, density: density, listSide: listSide, reducedMotion: reducedMotion)
        reload()
    }

    public func setColorOverride(key: String, value: String?) {
        if preview {
            var ov = config.colorOverrides ?? CustomThemePalette(name: "overrides")
            applyOverrideValue(&ov, key: key, value: value)
            config.colorOverrides = ov
            return
        }
        WorkspaceThemeStore.saveColorOverride(key: key, value: value)
        reload()
    }

    public func clearColorOverrides() {
        if preview {
            config.colorOverrides = nil
            return
        }
        WorkspaceThemeStore.clearColorOverrides()
        reload()
    }

    public func applyStudioPreset(_ preset: CustomThemePalette) {
        let slug = WorkspaceThemeStore.sanitizeThemeSlug(preset.name)
        var next = appearance.value
        next.theme = "system"
        next.scheme = preset.base == "light" ? "light" : "dark"
        appearance.change(next)
        if preview {
            var saved = preset
            saved.name = slug
            config.savedThemes[slug] = saved
            config.activeTheme = slug
            config.colorOverrides = nil
            return
        }
        WorkspaceThemeStore.clearColorOverrides()
        WorkspaceThemeStore.saveCustomTheme(preset)
        WorkspaceThemeStore.savePreferences(theme: slug)
        reload()
    }

    public func selectCustomTheme(named slug: String) {
        let baseScheme = config.savedThemes[slug]?.base
        var next = appearance.value
        next.theme = "system"
        if baseScheme == "light" || baseScheme == "dark" {
            next.scheme = baseScheme ?? "auto"
        }
        appearance.change(next)
        if preview {
            config.activeTheme = slug
            config.colorOverrides = nil
            return
        }
        WorkspaceThemeStore.clearColorOverrides()
        WorkspaceThemeStore.savePreferences(theme: slug)
        reload()
    }

    public func saveCurrentAsTheme(name: String) {
        let slug = WorkspaceThemeStore.sanitizeThemeSlug(name)
        guard !slug.isEmpty else { return }
        var palette = config.effectiveCustomPalette ?? CustomThemePalette(name: slug, base: appearance.value.scheme == "light" ? "light" : "dark")
        palette.name = slug
        if preview {
            config.savedThemes[slug] = palette
            config.activeTheme = slug
            config.colorOverrides = nil
            return
        }
        WorkspaceThemeStore.saveCustomTheme(palette)
        WorkspaceThemeStore.clearColorOverrides()
        WorkspaceThemeStore.savePreferences(theme: slug)
        reload()
    }

    public func deleteCustomTheme(named slug: String) {
        if preview {
            config.savedThemes.removeValue(forKey: slug)
            if config.activeTheme == slug { config.activeTheme = "system" }
            return
        }
        WorkspaceThemeStore.deleteCustomTheme(named: slug)
        if config.activeTheme == slug {
            WorkspaceThemeStore.savePreferences(theme: "system")
        }
        reload()
    }

    public func importThemeTOML(_ raw: String) -> CustomThemePalette? {
        if preview {
            let normalized = raw.contains("[themes.") ? raw : "[themes.imported]\n\(raw)"
            guard let pal = WorkspaceThemeStore.parse(toml: normalized).savedThemes.values.first else { return nil }
            applyStudioPreset(pal)
            return pal
        }
        guard let imported = WorkspaceThemeStore.importThemeTOML(raw) else { return nil }
        reload()
        selectCustomTheme(named: imported.name)
        return imported
    }

    private func applyOverrideValue(_ pal: inout CustomThemePalette, key: String, value: String?) {
        switch key {
        case "ground": pal.ground = value
        case "paper": pal.paper = value
        case "raised": pal.raised = value
        case "fill": pal.fill = value
        case "ink": pal.ink = value
        case "muted": pal.muted = value
        case "line": pal.line = value
        case "tint": pal.tint = value
        case "selection": pal.selection = value
        case "chat-bubble": pal.chatBubble = value
        case "live": pal.live = value
        case "success": pal.success = value
        case "warning": pal.warning = value
        case "danger": pal.danger = value
        default:
            if let value { pal.buttons.set(key, value) }
        }
    }

    public func resetAppearance() {
        appearance.change(AppearancePreference())
        clearColorOverrides()
        apply(theme: "system", listSide: "left", density: "comfortable", reducedMotion: false)
    }

    var reducedMotion: Bool {
        config.reducedMotion || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    }

    public var snappyAnimation: Animation? {
        reducedMotion ? nil : .spring(response: DesignTokens.motionFast, dampingFraction: 1)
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
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .rename, .extend, .attrib],
            queue: .main
        )
        src.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                self?.watchConfigFile()
                self?.reload()
            }
        }
        src.setCancelHandler {
            close(fd)
        }
        watchSource = src
        src.resume()
        watchConfigFile()
    }

    private func watchConfigFile() {
        fileWatch?.cancel()
        fileWatch = nil
        let fd = open(WorkspaceThemeStore.configURL.path, O_EVTONLY)
        guard fd >= 0 else { return }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .extend], queue: .main)
        source.setEventHandler { [weak self] in
            MainActor.assumeIsolated { self?.reload() }
        }
        source.setCancelHandler { close(fd) }
        fileWatch = source
        source.resume()
    }
}

extension WorkspaceAppearanceConfig {
    var localAppearance: AppearancePreference {
        .legacy(theme: activeTheme, glass: glassChrome)
    }
}

@MainActor
public enum ToolrollPalette {
    private static let palettes = Dictionary(uniqueKeysWithValues: Theme.allCases.map { ($0, $0.colors) })
    private static var base: ThemeColors { palettes[theme] ?? theme.colors }
    static var isThemed: Bool {
        if theme != .system { return true }
        guard let custom else { return false }
        return [custom.ground, custom.paper, custom.raised, custom.fill, custom.tint].contains { WorkspaceThemeStore.parseHex($0) != nil }
    }

    static var colors: ThemeColors {
        guard let custom else { return base }
        return applying(custom, to: base)
    }

    nonisolated static func applying(_ custom: CustomThemePalette, to base: ThemeColors) -> ThemeColors {
        let windowColor = themed(custom, \.ground, base.surfaceWindow)
        let cellColor = themed(custom, \.paper, base.surfaceCell)
        var colors = base.withSurfaces(
            window: windowColor,
            cell: cellColor,
            raised: themed(custom, \.raised, base.surfaceRaised),
            field: themed(custom, \.fill, base.surfaceField),
            content: cellColor,
            tint: themed(custom, \.tint, base.tint),
            terminalBackground: themed(custom, \.ground, base.terminalBackground),
            terminalForeground: themed(custom, \.ink, base.terminalForeground)
        )
        colors.buttons.merge(custom.buttons)
        return colors
    }

    private static var theme: ToolrollSharedUI.Theme {
        WorkspaceThemeEngine.shared.appearance.value.palette
    }

    private static var custom: CustomThemePalette? { WorkspaceThemeEngine.shared.config.effectiveCustomPalette }
    private static func pick(_ key: KeyPath<CustomThemePalette, String?>, _ token: Color) -> Color {
        themed(custom, key, token)
    }

    nonisolated static func themed(_ custom: CustomThemePalette?, _ key: KeyPath<CustomThemePalette, String?>, _ token: Color) -> Color {
        guard let custom, let hex = custom[keyPath: key], let color = Color(themeHex: hex) else { return token }
        return color
    }

    static var usesInsetCanvas: Bool { theme.usesInsetCanvas && custom == nil }

    static func workspaceFrame(_ scheme: ColorScheme) -> Color {
        usesInsetCanvas && scheme == .dark ? paper : ground
    }

    static var workspaceCanvas: Color {
        if usesInsetCanvas { return colors.surfaceContent }
        return isThemed ? paper : DesignTokens.surfaceContent
    }

    public static var ground: Color { colors.surfaceWindow }
    public static var paper: Color { colors.surfaceCell }
    public static var raised: Color { colors.surfaceRaised }
    public static var field: Color { colors.surfaceField }
    private static let label = Color(nsColor: NSColor(name: nil) { appearance in
        let variant = appearance.bestMatch(from: [.darkAqua, .aqua]) ?? .aqua
        var color = NSColor.labelColor
        NSAppearance(named: variant)?.performAsCurrentDrawingAppearance {
            color = NSColor.labelColor.usingColorSpace(.sRGB) ?? .labelColor
        }
        return color
    })
    public static var ink: Color { pick(\.ink, theme == .system ? DesignTokens.textPrimary : label) }
    public static var inverseInk: Color { base.surfaceContent }
    public static var muted: Color { pick(\.muted, theme == .system ? DesignTokens.textSecondary : ink.opacity(0.8)) }
    static var seenTitle: Color { pick(\.muted, theme == .system ? DesignTokens.textSecondaryOpaque : ink.opacity(0.8)) }
    static func secondary(_ opacity: Double) -> Color {
        theme == .system ? muted.opacity(opacity) : muted
    }
    static var cautionText: Color { theme == .system ? warning : ink }
    public static var line: Color { pick(\.line, DesignTokens.separator) }
    public static var inputLine: Color { pick(\.line, DesignTokens.separator) }
    public static var live: Color { pick(\.live, DesignTokens.statusWorking) }
    public static var success: Color { pick(\.success, DesignTokens.statusDone) }
    public static var danger: Color { pick(\.danger, DesignTokens.statusFailed) }
    public static var warning: Color { pick(\.warning, DesignTokens.statusNeeds) }
    public static var tint: Color {
        if let hex = custom?.tint, let color = Color(themeHex: hex) { return color }
        return WorkspaceThemeEngine.shared.appearance.value.accentChoice == .theme ? base.tint : WorkspaceThemeEngine.shared.appearance.value.action
    }
    public static var onTint: Color {
        if let hex = custom?.tint, let rgb = WorkspaceThemeStore.parseHex(hex) {
            let lum = ToolrollColor.relativeLuminance(r: rgb.r, g: rgb.g, b: rgb.b)
            return ButtonTheme.contrastingInk(luminance: lum)
        }
        let choice = WorkspaceThemeEngine.shared.appearance.value.accentChoice
        return choice == .ink || (choice == .theme && theme != .system) ? base.surfaceWindow : DesignTokens.tintOnAction
    }
    public static var tintSoft: Color {
        tint.opacity(0.16)
    }
    public static var codeBg: Color { colors.surfaceContent }
    public static var composer: Color { isThemed ? field : DesignTokens.surfaceRaised }
    public static var selection: Color { pick(\.selection, WorkspaceThemeEngine.shared.appearance.value.accentChoice == .system ? DesignTokens.selection : tintSoft) }
    public static var chatBubble: Color { pick(\.chatBubble, theme == .system ? raised : colors.surfaceContent) }
    public static var chatBubbleInk: Color { pick(\.chatBubbleInk, ink) }
    public static var chatBubbleBorder: Color { .clear }
    static var terminal: ThemeColors { colors }
    static var card: AnyShapeStyle { isThemed ? AnyShapeStyle(paper) : AnyShapeStyle(.background) }
}

private struct WindowChromeThemeBridge: NSViewRepresentable {
    let mainWindow: Bool
    let isThemed: Bool
    let backgroundColor: Color

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        DispatchQueue.main.async { apply(to: view.window) }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        DispatchQueue.main.async { apply(to: nsView.window) }
    }

    private func apply(to window: NSWindow?) {
        guard let window else { return }
        let workspace = mainWindow && window.styleMask.contains(.titled)
        if workspace && !window.styleMask.contains(.fullSizeContentView) {
            window.styleMask.insert(.fullSizeContentView)
        }
        if workspace || isThemed { window.isOpaque = true }
        window.backgroundColor = isThemed ? NSColor(backgroundColor) : .windowBackgroundColor
        window.titlebarAppearsTransparent = workspace || isThemed
        if workspace { window.titlebarSeparatorStyle = .none }
    }
}

private struct WorkspaceThemeModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let mainWindow: Bool

    func body(content: Content) -> some View {
        let _ = WorkspaceThemeEngine.shared.config
        let appearance = WorkspaceThemeEngine.shared.appearance.value
        let themed = ToolrollPalette.isThemed
        let ground = mainWindow ? ToolrollPalette.workspaceFrame(colorScheme) : ToolrollPalette.ground
        content
            .environment(\.toolrollInterface, appearance.style(reduced: reduceTransparency))
            .environment(\.toolrollThemeColors, ToolrollPalette.colors)
            .environment(\.toolrollButtonAccent, ToolrollPalette.tint)
            .environment(\.toolrollThemedSurfaces, themed)
            .environment(\.toolrollSecondary, ToolrollPalette.muted)
            .tint(ToolrollPalette.tint)
            .background(
                WindowChromeThemeBridge(mainWindow: mainWindow, isThemed: themed, backgroundColor: ground)
                    .allowsHitTesting(false)
            )
    }
}

@MainActor
extension View {
    func workspaceTheme(mainWindow: Bool = false) -> some View {
        modifier(WorkspaceThemeModifier(mainWindow: mainWindow))
    }

    func workspaceBackground() -> some View {
        background { if ToolrollPalette.isThemed { ToolrollPalette.ground.ignoresSafeArea() } }
    }

    func pageColumn(gutter: CGFloat = DesignTokens.space2xl) -> some View {
        padding(.horizontal, gutter)
            .frame(maxWidth: 800 + 2 * gutter, alignment: .leading)
            .frame(maxWidth: .infinity)
    }

    func workspaceStrip(_ color: Color) -> some View {
        background(color, ignoresSafeAreaEdges: [])
    }

    func workspaceList() -> some View {
        scrollContentBackground(ToolrollPalette.isThemed ? .hidden : .automatic)
            .workspaceBackground()
    }
}

struct WorkspaceForm<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        Form {
            content().listRowBackground(ToolrollPalette.isThemed ? ToolrollPalette.paper : nil)
        }
        .formStyle(.grouped)
        .workspaceList()
    }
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

public typealias StatusGlyph = ToolrollSharedUI.StatusGlyph

extension ToolrollSharedUI.StatusGlyph {
    @MainActor
    init(tone: TaskStatusTone, bounce: Int = 0, size: CGFloat = 16) {
        self.init(
            tone.workTone,
            animate: !WorkspaceThemeEngine.shared.reducedMotion,
            bounce: bounce,
            size: size
        )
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

public struct KitButtonStyle: PrimitiveButtonStyle {
    public let variant: KitButtonVariant
    public let compact: Bool

    public init(_ variant: KitButtonVariant = .ghost, compact: Bool = false) {
        self.variant = variant
        self.compact = compact
    }

    public func makeBody(configuration: Configuration) -> some View {
        Button(configuration).buttonStyle(ThemeButtonStyle(
            variant == .primary ? .primary : variant == .danger ? .stop : .secondary, compact: compact))
    }
}

struct CanvasPinSource: Sendable {
    let root: String
    let project: String
    let recorded: [ProjectRef]
}

private actor CanvasImageDecoder {
    struct Stamp: Equatable, Sendable {
        let modified: Date?
        let size: Int?
        let inode: UInt64?
    }

    enum Result {
        case unchanged
        case decoded(CGImage, Stamp)
        case unavailable
    }

    func decode(path: String, pixels: Int, captureFolder: String?, pin: CanvasPinSource?, previous: Stamp?) -> Result {
        autoreleasepool {
            let url: URL
            if let pin {
                guard CanvasProjectRoot.resolve(projectName: pin.project, recorded: pin.recorded) == pin.root else { return .unavailable }
                let folder = URL(fileURLWithPath: pin.root, isDirectory: true).resolvingSymlinksInPath()
                url = URL(fileURLWithPath: path, relativeTo: folder).resolvingSymlinksInPath()
                guard url.path.hasPrefix(folder.path + "/") else { return .unavailable }
            } else {
                url = URL(fileURLWithPath: path)
            }
            guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path) else { return .unavailable }
            let stamp = Stamp(modified: attrs[.modificationDate] as? Date, size: attrs[.size] as? Int,
                              inode: attrs[.systemFileNumber] as? UInt64)
            if previous == stamp { return .unchanged }
            let source: CGImageSource?
            if let captureFolder {
                guard let data = AppSurfaceStorage.captureImage(path: path, within: captureFolder) else { return .unavailable }
                source = CGImageSourceCreateWithData(data as CFData, nil)
            } else {
                source = CGImageSourceCreateWithURL(url as CFURL, nil)
            }
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: pixels
            ]
            guard let source, let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
                return .unavailable
            }
            return .decoded(image, stamp)
        }
    }
}

@MainActor
public final class CanvasThumbnailCache {
    public static let shared = CanvasThumbnailCache()

    @Observable fileprivate final class Entry {
        var image: NSImage?
        var waiting = true
        @ObservationIgnored var stamp: CanvasImageDecoder.Stamp?
        @ObservationIgnored var checked = ContinuousClock.now
        @ObservationIgnored var loading: Task<Void, Never>?
    }

    private let decoder = CanvasImageDecoder()
    private let cache = NSCache<NSString, Entry>()
    private var pending: [NSString: Entry] = [:]

    private init() {
        cache.countLimit = 48
        cache.totalCostLimit = 96 * 1024 * 1024
    }

    func image(atPath path: String, maxPixelDimension: Int, revision: String? = nil,
               captureFolder: String? = nil, pin: CanvasPinSource? = nil) -> NSImage? {
        entry(path, maxPixelDimension, revision, captureFolder, pin).image
    }

    func waiting(for path: String, pixels: Int, revision: String?, captureFolder: String? = nil) -> Bool {
        entry(path, pixels, revision, captureFolder, nil).waiting
    }

    func load(atPath path: String, maxPixelDimension: Int, revision: String? = nil) async -> NSImage? {
        let item = entry(path, maxPixelDimension, revision, nil, nil)
        await item.loading?.value
        return Task.isCancelled ? nil : item.image
    }

    private func entry(_ path: String, _ pixels: Int, _ revision: String?, _ captureFolder: String?, _ pin: CanvasPinSource?) -> Entry {
        let key = [path, String(pixels), revision, captureFolder, pin?.root, pin?.project].map { part in
            part.map { "\($0.utf8.count):\($0)" } ?? "-"
        }.joined() as NSString
        if let item = pending[key] { return item }
        let hit = cache.object(forKey: key)
        if let hit, (revision != nil && hit.image != nil) || hit.checked.duration(to: .now) < .seconds(2) {
            return hit
        }
        let item = hit ?? Entry()
        pending[key] = item
        item.loading = Task {
            let result = await decoder.decode(path: path, pixels: pixels, captureFolder: captureFolder,
                                              pin: pin, previous: item.stamp)
            item.waiting = false
            item.checked = .now
            item.loading = nil
            pending[key] = nil
            switch result {
            case .unchanged:
                break
            case .unavailable:
                item.stamp = nil
                if item.image != nil { item.image = nil }
                cache.setObject(item, forKey: key)
            case .decoded(let cg, let stamp):
                item.stamp = stamp
                item.image = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
                cache.setObject(item, forKey: key, cost: cg.bytesPerRow * cg.height)
            }
        }
        return item
    }
}

private struct WorkspaceControlGlass<S: Shape>: ViewModifier {
    @Environment(\.toolrollInterface) private var style
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let shape: S
    let interactive: Bool

    func body(content: Content) -> some View {
        if style == .classic || reduceTransparency {
            content.background(ToolrollPalette.paper, in: shape)
        } else if #available(macOS 26.0, *) {
            content.glassEffect(interactive ? .regular.interactive() : .regular, in: shape)
        } else {
            content.background(.regularMaterial, in: shape)
        }
    }
}

public struct ToolrollGlassGroup<Content: View>: View {
    @Environment(\.toolrollInterface) private var style
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    public let spacing: CGFloat
    @ViewBuilder public let content: () -> Content

    public init(spacing: CGFloat = 6, @ViewBuilder content: @escaping () -> Content) {
        self.spacing = spacing
        self.content = content
    }

    public var body: some View {
        if #available(macOS 26.0, *), style == .glass, !reduceTransparency {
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
    @MainActor
    internal func composerSurface(dropping: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: DesignTokens.radiusComposer, style: .continuous)
        return background(ToolrollPalette.paper, in: shape)
            .overlay {
                if dropping {
                    shape.strokeBorder(ToolrollPalette.live, style: StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                        .allowsHitTesting(false)
                }
            }
    }

    func toolrollHoverSurface(cornerRadius: CGFloat = 5, isSelected: Bool = false) -> some View {
        modifier(ToolrollHoverSurfaceModifier(cornerRadius: cornerRadius, isSelected: isSelected))
    }

    @MainActor
    func toolrollGlassCapsule(interactive: Bool = true) -> some View {
        modifier(WorkspaceControlGlass(shape: Capsule(), interactive: interactive))
    }

    @MainActor
    func toolrollGlassPanel(cornerRadius: CGFloat = 10, interactive: Bool = false) -> some View {
        modifier(WorkspaceControlGlass(
            shape: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous),
            interactive: interactive
        ))
    }

    @MainActor
    func toolrollFloatingInsetSurface(kind: FloatingInsetKind, cornerRadius: CGFloat = DesignTokens.radiusCard) -> some View {
        modifier(FloatingInsetSurfaceModifier(kind: kind, cornerRadius: cornerRadius))
    }
}

public enum FloatingInsetKind {
    case sidebar
    case pane
}

private struct FloatingInsetSurfaceModifier: ViewModifier {
    @Environment(\.toolrollInterface) private var style
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let kind: FloatingInsetKind
    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        let shadowOpacity = colorScheme == .dark ? 0.28 : 0.06
        content
            .background {
                if kind == .sidebar && style == .glass && !reduceTransparency && !ToolrollPalette.isThemed {
                    shape.fill(.regularMaterial)
                } else if kind == .pane {
                    shape.fill(ToolrollPalette.workspaceCanvas)
                } else {
                    shape.fill(ToolrollPalette.usesInsetCanvas ? ToolrollPalette.workspaceFrame(colorScheme) : ToolrollPalette.paper)
                }
            }
            .clipShape(shape)
            .shadow(color: kind == .sidebar ? Color.black.opacity(shadowOpacity) : .clear, radius: 6, y: 1.5)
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
    init?(themeHex raw: String) {
        var hex = raw.trimmingCharacters(in: .whitespaces)
        if hex.hasPrefix("#") { hex.removeFirst() }
        if hex.count == 3 { hex = hex.map { "\($0)\($0)" }.joined() }
        guard hex.count == 6, let value = UInt32(hex, radix: 16) else { return nil }
        self.init(.sRGB, red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }
}
