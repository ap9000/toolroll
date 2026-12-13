/// The same four fields travel over the console form and the paired phone channel.
public struct AppearancePreference: Codable, Equatable, Sendable {
    public var theme: String
    public var scheme: String
    public var interface: String
    public var accent: String
    public var saved: Bool

    public init(theme: String = "system", scheme: String = "auto", interface: String = "glass",
                accent: String = "auto", saved: Bool = false) {
        self.theme = theme
        self.scheme = scheme
        self.interface = interface
        self.accent = accent
        self.saved = saved
    }

    public func fields(migrate: Bool) -> [String: String] {
        ["theme": theme, "scheme": scheme, "interface": interface, "accent": accent, "migrate": migrate ? "1" : "0"]
    }
}
