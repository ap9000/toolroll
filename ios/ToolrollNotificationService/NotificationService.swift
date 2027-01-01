import Foundation
import ToolrollCompanionCore
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private let lock = NSLock()
    private var pending: ((UNNotificationContent?) -> Void)?

    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler handler: @escaping (UNNotificationContent) -> Void) {
        let original = request.content
        lock.withLock { pending = { handler($0 ?? original) } }
        guard let payload = CompanionPushCrypto.decrypt(original.userInfo, kind: .alert),
              let aps = payload["aps"] as? [String: Any], let alert = aps["alert"] as? [String: String],
              let title = alert["title"], title.count <= 100,
              let body = alert["body"], body.count <= 180,
              let content = original.mutableCopy() as? UNMutableNotificationContent else {
            finish(nil)
            return
        }
        content.title = title
        content.body = body
        content.categoryIdentifier = "TOOLROLL_DECISION"
        content.sound = .default
        if aps["interruption-level"] as? String == "time-sensitive" { content.interruptionLevel = .timeSensitive }
        // The app merges badges across Macs. Leave navigation encrypted until a tap.
        finish(content)
    }

    override func serviceExtensionTimeWillExpire() { finish(nil) }

    private func finish(_ value: UNNotificationContent?) {
        let handler = lock.withLock {
            defer { pending = nil }
            return pending
        }
        handler?(value)
    }
}
