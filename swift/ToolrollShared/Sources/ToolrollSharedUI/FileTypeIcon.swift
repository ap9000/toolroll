import SwiftUI
#if os(macOS)
import AppKit
#endif

public struct FileTypeDescriptor: Equatable, Sendable {
    public let symbol: String
    public let color: Color
    public let isAppBundle: Bool

    public init(symbol: String, color: Color, isAppBundle: Bool = false) {
        self.symbol = symbol
        self.color = color
        self.isAppBundle = isAppBundle
    }

    public static func cleanPath(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.hasPrefix("file://"), let url = URL(string: text) {
            text = url.path
        }
        if let hash = text.firstIndex(of: "#") {
            text = String(text[..<hash])
        }
        if let colonRange = text.range(of: ":\\d+(?:-\\d+)?$", options: .regularExpression) {
            text.removeSubrange(colonRange)
        }
        return text
    }

    public static func known(for rawPath: String) -> FileTypeDescriptor? {
        let cleaned = cleanPath(rawPath)
        guard !cleaned.isEmpty, !cleaned.contains("\n") else { return nil }
        let name = (cleaned as NSString).lastPathComponent
        let lowerName = name.lowercased()
        let ext = (name as NSString).pathExtension.lowercased()

        if lowerName.hasSuffix(".app") {
            return FileTypeDescriptor(symbol: "app.badge.fill", color: .blue, isAppBundle: true)
        }
        switch lowerName {
        case "dockerfile", "containerfile":
            return FileTypeDescriptor(symbol: "shippingbox.fill", color: .cyan)
        case "makefile":
            return FileTypeDescriptor(symbol: "wrench.and.screwdriver.fill", color: .purple)
        case "package.json", "package-lock.json":
            return FileTypeDescriptor(symbol: "shippingbox", color: .red)
        case "cargo.toml", "cargo.lock":
            return FileTypeDescriptor(symbol: "gearshape.2.fill", color: .orange)
        default:
            break
        }

        switch ext {
        case "swift":
            return FileTypeDescriptor(symbol: "swift", color: .orange)
        case "ts", "mts", "cts":
            return FileTypeDescriptor(symbol: "chevron.left.forwardslash.chevron.right", color: .blue)
        case "tsx", "jsx":
            return FileTypeDescriptor(symbol: "atom", color: .cyan)
        case "js", "mjs", "cjs":
            return FileTypeDescriptor(symbol: "curlybraces", color: .yellow)
        case "rs":
            return FileTypeDescriptor(symbol: "gearshape.2.fill", color: .orange)
        case "py":
            return FileTypeDescriptor(symbol: "chevron.left.forwardslash.chevron.right", color: .blue)
        case "go":
            return FileTypeDescriptor(symbol: "chevron.left.forwardslash.chevron.right", color: .teal)
        case "json", "jsonc":
            return FileTypeDescriptor(symbol: "curlybraces.square", color: .yellow)
        case "md", "mdx", "markdown":
            return FileTypeDescriptor(symbol: "doc.richtext", color: .blue)
        case "css", "scss", "less":
            return FileTypeDescriptor(symbol: "paintbrush.fill", color: .indigo)
        case "html", "htm":
            return FileTypeDescriptor(symbol: "globe", color: .orange)
        case "sh", "zsh", "bash":
            return FileTypeDescriptor(symbol: "terminal.fill", color: .green)
        case "yml", "yaml", "toml", "ini", "env":
            return FileTypeDescriptor(symbol: "slider.horizontal.3", color: .purple)
        case "sql", "db", "sqlite":
            return FileTypeDescriptor(symbol: "cylinder.split.1x2", color: .cyan)
        case "png", "jpg", "jpeg", "webp", "svg", "gif", "heic", "icns":
            return FileTypeDescriptor(symbol: "photo", color: .pink)
        case "xcodeproj", "xcworkspace", "pbxproj", "plist", "entitlements":
            return FileTypeDescriptor(symbol: "hammer.fill", color: .blue)
        case "c", "cc", "cpp", "h", "hpp", "m", "mm":
            return FileTypeDescriptor(symbol: "cpu", color: .indigo)
        default:
            return nil
        }
    }

    public static func descriptor(for rawPath: String) -> FileTypeDescriptor {
        known(for: rawPath) ?? FileTypeDescriptor(symbol: "doc.text", color: DesignTokens.textSecondary)
    }

    public static func looksLikeFileReference(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains(" "), !trimmed.contains("\n"), trimmed.count <= 260 else { return false }
        return known(for: trimmed) != nil
    }
}

#if os(macOS)
private final class AppBundleIconCache: @unchecked Sendable {
    static let shared = AppBundleIconCache()
    private let cache = NSCache<NSString, NSImage>()

    func icon(for rawPath: String, size: CGFloat) -> NSImage? {
        let cleaned = FileTypeDescriptor.cleanPath(rawPath)
        guard cleaned.lowercased().hasSuffix(".app") else { return nil }
        let key = "\(cleaned)#\(Int(size.rounded()))" as NSString
        if let hit = cache.object(forKey: key) { return hit }

        let fm = FileManager.default
        let resolved: String?
        if fm.fileExists(atPath: cleaned) {
            resolved = cleaned
        } else {
            let candidate = "/Applications/\((cleaned as NSString).lastPathComponent)"
            resolved = fm.fileExists(atPath: candidate) ? candidate : nil
        }
        guard let resolved else { return nil }
        let raw = NSWorkspace.shared.icon(forFile: resolved)
        let target = NSSize(width: size, height: size)
        let rendered = NSImage(size: target)
        rendered.lockFocus()
        raw.draw(in: NSRect(origin: .zero, size: target), from: .zero, operation: .sourceOver, fraction: 1.0)
        rendered.unlockFocus()
        rendered.isTemplate = false
        cache.setObject(rendered, forKey: key)
        return rendered
    }
}
#endif

public struct FileTypeIcon: View {
    public let path: String
    public var size: CGFloat

    public init(path: String, size: CGFloat = 13) {
        self.path = path
        self.size = size
    }

    public var body: some View {
        let info = FileTypeDescriptor.descriptor(for: path)
        #if os(macOS)
        if info.isAppBundle, let appIcon = AppBundleIconCache.shared.icon(for: path, size: size + 2) {
            Image(nsImage: appIcon)
                .resizable()
                .interpolation(.high)
                .aspectRatio(contentMode: .fit)
                .frame(width: size + 1, height: size + 1)
                .accessibilityHidden(true)
        } else {
            Image(systemName: info.symbol)
                .font(.system(size: max(10, size - 1), weight: .medium))
                .foregroundStyle(info.color)
                .frame(width: size + 1, height: size + 1)
                .accessibilityHidden(true)
        }
        #else
        Image(systemName: info.symbol)
            .font(.system(size: max(10, size - 1), weight: .medium))
            .foregroundStyle(info.color)
            .frame(width: size + 1, height: size + 1)
            .accessibilityHidden(true)
        #endif
    }

    public static func inlinePrefix(for path: String, size: CGFloat = 13) -> Text? {
        guard let info = FileTypeDescriptor.known(for: path) else { return nil }
        #if os(macOS)
        if info.isAppBundle, let appIcon = AppBundleIconCache.shared.icon(for: path, size: size + 1) {
            return Text(Image(nsImage: appIcon)).baselineOffset(-2) + Text("\u{00A0}")
        }
        #endif
        return Text(Image(systemName: info.symbol))
            .font(.system(size: max(10, size - 1), weight: .medium))
            .foregroundColor(info.color)
            .baselineOffset(-0.5) + Text("\u{00A0}")
    }
}
