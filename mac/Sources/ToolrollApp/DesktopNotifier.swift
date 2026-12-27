import AppKit
import Foundation
import UserNotifications

@MainActor
public final class DesktopNotifier: NSObject, @preconcurrency UNUserNotificationCenterDelegate {
    public static let shared = DesktopNotifier()
    public var onSelectTask: ((String) -> Void)?
    public var onSelectChatThread: ((String) -> Void)?

    private var isBundledApp: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    private override init() {
        super.init()
    }

    public func configure() {
        guard isBundledApp else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
    }

    public func updateDockBadge(needsCount: Int) {
        updateDockBadge(count: needsCount)
    }

    public func updateDockBadge(count: Int) {
        NSApplication.shared.dockTile.badgeLabel = count > 0 ? "\(count)" : nil
    }

    public func notify(taskId: String, title: String, subtitle: String, body: String, playSound: Bool = true) {
        guard isBundledApp else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = body
        content.sound = playSound ? .default : nil
        content.userInfo = ["taskId": taskId]

        let req = UNNotificationRequest(
            identifier: "toolroll-\(taskId)-\(Int(Date().timeIntervalSince1970))",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req)
    }

    public func notifyDirectChat(threadId: String, title: String, subtitle: String, body: String, playSound: Bool = true) {
        guard isBundledApp else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = body
        content.sound = playSound ? .default : nil
        content.userInfo = ["chatThreadId": threadId]

        let req = UNNotificationRequest(
            identifier: "toolroll-chat-\(threadId)-\(Int(Date().timeIntervalSince1970))",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req)
    }

    public func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        notification.request.content.sound != nil ? [.banner, .sound] : [.banner]
    }

    public func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let info = response.notification.request.content.userInfo
        if let chatId = info["chatThreadId"] as? String {
            NSApp.activate(ignoringOtherApps: true)
            onSelectChatThread?(chatId)
        } else if let taskId = info["taskId"] as? String {
            NSApp.activate(ignoringOtherApps: true)
            onSelectTask?(taskId)
        }
    }
}
