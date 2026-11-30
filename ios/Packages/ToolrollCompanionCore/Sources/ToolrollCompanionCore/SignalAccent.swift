import Foundation

/// Shared Signal Accent system mirroring Web (`src/accent-colors.ts`) and Mac (`mac/Sources/ToolrollCore/SignalAccent.swift`).
/// Default is Ink (`#171717`): monochrome graphite/paper with hue reserved for status, or any user-chosen color
/// perceptually adjusted in OKLab so light mode meets 4.5:1 on its soft wash and dark mode meets 6:1 on dark paper.
public struct SignalAccentPreset: Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let hex: String

    public init(id: String, name: String, hex: String) {
        self.id = id
        self.name = name
        self.hex = hex
    }
}

public struct SignalAccentRGB: Equatable, Hashable, Sendable {
    public let r: Double
    public let g: Double
    public let b: Double

    public init(r: Double, g: Double, b: Double) {
        self.r = min(1, max(0, r))
        self.g = min(1, max(0, g))
        self.b = min(1, max(0, b))
    }

    public var hex: String {
        String(format: "#%02x%02x%02x", Int((r * 255).rounded()), Int((g * 255).rounded()), Int((b * 255).rounded()))
    }
}

public struct SignalAccentPalette: Equatable, Sendable {
    public let signal: SignalAccentRGB
    public let on: SignalAccentRGB
    public let soft: SignalAccentRGB
}

public struct SignalAccentTokens: Equatable, Sendable {
    public let light: SignalAccentPalette
    public let dark: SignalAccentPalette
}

public enum SignalAccent {
    public static let defaultHex = "#171717"

    /// Core curated presets identical across Web, Mac, and iOS (zero amber/yellow).
    public static let presets: [SignalAccentPreset] = [
        SignalAccentPreset(id: "ink", name: "Ink", hex: defaultHex),
        SignalAccentPreset(id: "signal-blue", name: "Signal blue", hex: "#3b82f6"),
        SignalAccentPreset(id: "chart-magenta", name: "Chart magenta", hex: "#c0267e"),
        SignalAccentPreset(id: "built-mint", name: "Built mint", hex: "#16a34a"),
        SignalAccentPreset(id: "violet", name: "Violet", hex: "#6e56cf"),
    ]

    private static let paperLight = SignalAccentRGB(r: 1, g: 1, b: 1)
    private static let frameLight = SignalAccentRGB(r: 0xef / 255.0, g: 0xef / 255.0, b: 0xef / 255.0)
    private static let paperDark = SignalAccentRGB(r: 0x16 / 255.0, g: 0x16 / 255.0, b: 0x16 / 255.0)
    private static let inkDark = SignalAccentRGB(r: 0x0a / 255.0, g: 0x0a / 255.0, b: 0x0a / 255.0)
    private static let white = SignalAccentRGB(r: 1, g: 1, b: 1)

    public static func normalHex(_ raw: String?) -> String? {
        guard let raw else { return nil }
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s.hasPrefix("#") { s.removeFirst() }
        if s.count == 3, s.allSatisfy(\.isHexDigit) {
            s = s.map { "\($0)\($0)" }.joined()
        }
        guard s.count == 6, s.allSatisfy(\.isHexDigit) else { return nil }
        return "#\(s)"
    }

    public static func isDefaultInk(_ raw: String?) -> Bool {
        guard let hex = normalHex(raw) else { return true }
        return hex == defaultHex || hex == "#111113"
    }

    public static func label(for raw: String?) -> String {
        guard let hex = normalHex(raw), !isDefaultInk(hex) else { return "Ink (default)" }
        if let preset = presets.first(where: { $0.hex == hex }) { return preset.name }
        return hex.uppercased()
    }

    public static func parseRGB(_ raw: String) -> SignalAccentRGB? {
        guard let hex = normalHex(raw), let val = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        return SignalAccentRGB(
            r: Double((val >> 16) & 0xff) / 255.0,
            g: Double((val >> 8) & 0xff) / 255.0,
            b: Double(val & 0xff) / 255.0
        )
    }

    public static func tokens(for raw: String?) -> SignalAccentTokens? {
        guard let hex = normalHex(raw), !isDefaultInk(hex), let rgb = parseRGB(hex) else { return nil }
        let (l0, c, h) = toOklch(rgb)

        var light = rgb
        func readsLight(_ candidate: SignalAccentRGB) -> Bool {
            contrast(candidate, mix(candidate, paperLight, weight: 0.12)) >= 4.5 && contrast(candidate, frameLight) >= 3.0
        }
        var lLight = l0
        while !readsLight(light) && lLight > 0.02 {
            lLight -= 0.005
            light = atLightness(lLight, c: c, h: h)
        }

        var dark = rgb
        func readsDark(_ candidate: SignalAccentRGB) -> Bool {
            contrast(candidate, paperDark) >= 6.0 && contrast(candidate, mix(candidate, paperDark, weight: 0.13)) >= 4.5
        }
        var lDark = l0
        while !readsDark(dark) && lDark < 0.99 {
            lDark += 0.005
            dark = atLightness(lDark, c: c, h: h)
        }

        let lightOn = contrast(light, white) >= 4.5 ? white : inkDark
        let darkOn = contrast(dark, inkDark) >= 4.5 ? inkDark : white
        return SignalAccentTokens(
            light: SignalAccentPalette(signal: light, on: lightOn, soft: mix(light, paperLight, weight: 0.12)),
            dark: SignalAccentPalette(signal: dark, on: darkOn, soft: mix(dark, paperDark, weight: 0.13))
        )
    }

    // MARK: - OKLab / WCAG math (mirrors src/accent-colors.ts)

    private static func lin(_ c: Double) -> Double {
        c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
    }

    private static func gam(_ c: Double) -> Double {
        c <= 0.0031308 ? 12.92 * c : 1.055 * pow(max(0, c), 1.0 / 2.4) - 0.055
    }

    private static func toOklch(_ rgb: SignalAccentRGB) -> (Double, Double, Double) {
        let r = lin(rgb.r), g = lin(rgb.g), b = lin(rgb.b)
        let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        let L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
        let A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
        let B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
        let C = hypot(A, B)
        let H = (atan2(B, A) * 180.0 / .pi + 360.0).truncatingRemainder(dividingBy: 360.0)
        return (L, C, H)
    }

    private static func fromOklch(_ L: Double, c: Double, h: Double) -> SignalAccentRGB? {
        let rad = h * .pi / 180.0
        let A = c * cos(rad), B = c * sin(rad)
        let l = pow(L + 0.3963377774 * A + 0.2158037573 * B, 3)
        let m = pow(L - 0.1055613458 * A - 0.0638541728 * B, 3)
        let s = pow(L - 0.0894841775 * A - 1.2914855480 * B, 3)
        let r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
        let g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
        let b = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
        guard r >= -0.0001 && r <= 1.0001 && g >= -0.0001 && g <= 1.0001 && b >= -0.0001 && b <= 1.0001 else { return nil }
        return SignalAccentRGB(r: gam(r), g: gam(g), b: gam(b))
    }

    private static func atLightness(_ L: Double, c: Double, h: Double) -> SignalAccentRGB {
        var cur = c
        while cur >= 0 {
            if let rgb = fromOklch(L, c: cur, h: h) { return rgb }
            cur -= 0.002
        }
        return fromOklch(L, c: 0, h: h) ?? SignalAccentRGB(r: L, g: L, b: L)
    }

    public static func contrast(_ a: SignalAccentRGB, _ b: SignalAccentRGB) -> Double {
        func lum(_ c: SignalAccentRGB) -> Double { 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b) }
        let la = lum(a), lb = lum(b)
        return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
    }

    private static func mix(_ a: SignalAccentRGB, _ b: SignalAccentRGB, weight: Double) -> SignalAccentRGB {
        SignalAccentRGB(
            r: a.r * weight + b.r * (1 - weight),
            g: a.g * weight + b.g * (1 - weight),
            b: a.b * weight + b.b * (1 - weight)
        )
    }
}
