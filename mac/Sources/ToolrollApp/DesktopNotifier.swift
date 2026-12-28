import AppKit
import SwiftUI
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

    public func notify(taskId: String, title: String, subtitle: String, body: String, playSound: Bool = true, scope: String? = nil) {
        guard isBundledApp else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = body
        content.sound = playSound ? .default : nil
        content.userInfo = ["taskId": taskId]
        content.userInfo["scope"] = scope

        let req = UNNotificationRequest(
            identifier: "toolroll-\(taskId)-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req)
    }

    public func notifyDirectChat(threadId: String, title: String, subtitle: String, body: String, playSound: Bool = true, scope: String? = nil) {
        guard isBundledApp else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = body
        content.sound = playSound ? .default : nil
        content.userInfo = ["chatThreadId": threadId]
        content.userInfo["scope"] = scope

        let req = UNNotificationRequest(
            identifier: "toolroll-chat-\(threadId)-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req)
    }

    func clear(scope: String, tasks: Set<String> = [], chats: Set<String> = []) {
        guard isBundledApp, !tasks.isEmpty || !chats.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        let cutoff = Date.now
        Task {
            let ids = await center.deliveredNotifications().compactMap { notification -> String? in
                let info = notification.request.content.userInfo
                guard notification.date <= cutoff, info["scope"] as? String == scope else { return nil }
                let matches = tasks.contains(info["taskId"] as? String ?? "") || chats.contains(info["chatThreadId"] as? String ?? "")
                return matches ? notification.request.identifier : nil
            }
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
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

struct VisibleThread: ViewModifier {
    let store: WorkbenchStore
    let opening: String?
    @Environment(\.controlActiveState) private var active
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        let shown = active == .key && phase == .active && !store.isCommandPaletteOpen && !store.isSetupOpen
            && !store.isNotificationBellOpen && !store.isSignInSheetOpen && !store.isChatShipSheetOpen && !store.isActivityOpen
        let revision = opening?.split(separator: "|").dropLast().joined(separator: "|")
        content.task(id: shown ? revision : nil) {
            guard shown, let opening, let client = store.client, !store.activeProfile.isDemo,
                  NSApp.isActive, let window = NSApp.keyWindow, window.isVisible,
                  window.occlusionState.contains(.visible), window.attachedSheet == nil, !Task.isCancelled else { return }
            try? await client.openedThread(opening)
        }
    }
}
