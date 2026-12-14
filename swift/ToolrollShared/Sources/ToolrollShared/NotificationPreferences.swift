import Foundation

/// Per-state delivery channels for status notifications across Mac and iPhone.
public struct NotificationChannelSettings: Codable, Equatable, Sendable {
    public var listBadge: Bool
    public var systemNotification: Bool
    public var appBadge: Bool
    public var sound: Bool

    public init(listBadge: Bool, systemNotification: Bool, appBadge: Bool, sound: Bool) {
        self.listBadge = listBadge
        self.systemNotification = systemNotification
        self.appBadge = appBadge
        self.sound = sound
    }
}

/// Notification channel preferences keyed by the four active status states.
public struct NotificationStatePreferences: Codable, Equatable, Sendable {
    public var needsYou: NotificationChannelSettings
    public var error: NotificationChannelSettings
    public var done: NotificationChannelSettings
    public var working: NotificationChannelSettings

    public init(
        needsYou: NotificationChannelSettings,
        error: NotificationChannelSettings,
        done: NotificationChannelSettings,
        working: NotificationChannelSettings
    ) {
        self.needsYou = needsYou
        self.error = error
        self.done = done
        self.working = working
    }

    /// Defaults: Needs you and Error get all four channels, Done gets a notification,
    /// Working gets the list badge only.
    public static let `default` = NotificationStatePreferences(
        needsYou: NotificationChannelSettings(listBadge: true, systemNotification: true, appBadge: true, sound: true),
        error: NotificationChannelSettings(listBadge: true, systemNotification: true, appBadge: true, sound: true),
        done: NotificationChannelSettings(listBadge: false, systemNotification: true, appBadge: false, sound: false),
        working: NotificationChannelSettings(listBadge: true, systemNotification: false, appBadge: false, sound: false)
    )

    public subscript(_ kind: WorkStatusKind) -> NotificationChannelSettings {
        get {
            switch kind {
            case .needsYou: needsYou
            case .error: error
            case .done: done
            case .working: working
            }
        }
        set {
            switch kind {
            case .needsYou: needsYou = newValue
            case .error: error = newValue
            case .done: done = newValue
            case .working: working = newValue
            }
        }
    }

    public func showsListBadge(for tone: WorkTone) -> Bool {
        guard let kind = tone.statusKind else { return false }
        return self[kind].listBadge
    }

    public static let storageKey = "toolroll.notifications.states.v1"

    public static func load(from defaults: UserDefaults = .standard) -> NotificationStatePreferences {
        guard let data = defaults.data(forKey: storageKey),
              let decoded = try? JSONDecoder().decode(NotificationStatePreferences.self, from: data)
        else { return .default }
        return decoded
    }

    public func save(to defaults: UserDefaults = .standard) {
        if let data = try? JSONEncoder().encode(self) {
            defaults.set(data, forKey: Self.storageKey)
        }
    }
}
