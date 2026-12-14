import Foundation
import Testing
@testable import ToolrollShared

@Test("Notification preferences default channels match the four-state policy")
func notificationDefaults() {
    let prefs = NotificationStatePreferences.default
    #expect(prefs.needsYou == NotificationChannelSettings(listBadge: true, systemNotification: true, appBadge: true, sound: true))
    #expect(prefs.error == NotificationChannelSettings(listBadge: true, systemNotification: true, appBadge: true, sound: true))
    #expect(prefs.done == NotificationChannelSettings(listBadge: false, systemNotification: true, appBadge: false, sound: false))
    #expect(prefs.working == NotificationChannelSettings(listBadge: true, systemNotification: false, appBadge: false, sound: false))

    #expect(prefs.showsListBadge(for: .needs) == true)
    #expect(prefs.showsListBadge(for: .failed) == true)
    #expect(prefs.showsListBadge(for: .done) == false)
    #expect(prefs.showsListBadge(for: .live) == true)
    #expect(prefs.showsListBadge(for: .neutral) == false)
}

@Test("Notification preferences persist per-state toggles cleanly")
func notificationPersistence() {
    let suite = "toolroll.tests.notifications.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }

    var prefs = NotificationStatePreferences.default
    prefs[.done].listBadge = true
    prefs[.needsYou].sound = false
    prefs.save(to: defaults)

    let loaded = NotificationStatePreferences.load(from: defaults)
    #expect(loaded == prefs)
    #expect(loaded.showsListBadge(for: .done) == true)
    #expect(loaded.needsYou.sound == false)
}
