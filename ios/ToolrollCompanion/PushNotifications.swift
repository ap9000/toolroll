import Foundation
import ToolrollCompanionCore
import ToolrollShared
import UIKit
import UserNotifications

/// Coordinates APNs alert registration, Live Activity push token forwarding, and silent Lock Screen withdrawals.
///
/// Security / privacy invariants:
/// - Push tokens (alert & Live Activity) live strictly in memory — NEVER logged, NEVER persisted to
///   UserDefaults, Keychain, or the App Group container.
/// - Tokens are only sent to the paired Mac over the Noise IKpsk2 E2EE session (`push.register.v1`).
@MainActor
final class CompanionPushCoordinator {
    static let shared = CompanionPushCoordinator()

    /// Category identifier matching `APNS_DECISION_CATEGORY` on the Mac sender.
    static let decisionCategoryIdentifier = "TOOLROLL_DECISION"
    private static let openActionIdentifier = "TOOLROLL_OPEN_DECISION"

    private weak var appState: CompanionAppState?
    private var alertTokenHex: String?
    private var liveActivityTokens: [String: String] = [:]
    private(set) var isSandboxEnvironment: Bool

    private init() {
        isSandboxEnvironment = Self.detectSandboxEnvironment()
    }

    func attach(_ appState: CompanionAppState) {
        self.appState = appState
        Task { await appState.syncPushTokens() }
    }

    /// Registers notification categories at app launch so Lock Screen decision alerts have actions.
    func configureCategories() {
        let openAction = UNNotificationAction(
            identifier: Self.openActionIdentifier,
            title: "Open in Toolroll",
            options: [.foreground]
        )
        let decisionCategory = UNNotificationCategory(
            identifier: Self.decisionCategoryIdentifier,
            actions: [openAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        UNUserNotificationCenter.current().setNotificationCategories([decisionCategory])
    }

    /// Prompts for notification authorization once paired and registers with APNs for remote notifications.
    func requestAuthorizationAndRegister() {
        Task {
            let center = UNUserNotificationCenter.current()
            let settings = await center.notificationSettings()
            switch settings.authorizationStatus {
            case .notDetermined:
                let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
                if granted {
                    UIApplication.shared.registerForRemoteNotifications()
                }
            case .authorized, .provisional, .ephemeral:
                UIApplication.shared.registerForRemoteNotifications()
            case .denied:
                break
            @unknown default:
                break
            }
        }
    }

    /// Called by `ToolrollAppDelegate` when APNs returns a device token. Never logs the token.
    func didRegisterDeviceToken(_ deviceToken: Data) {
        let hex = CompanionPushHex.hexString(from: deviceToken)
        guard !hex.isEmpty else { return }
        alertTokenHex = hex
        isSandboxEnvironment = Self.detectSandboxEnvironment()
        let sandbox = isSandboxEnvironment
        Task { [weak self] in
            await self?.appState?.sendPushRegistration(
                PushRegisterRequest(action: .register, kind: .alert, tokenHex: hex, activityId: nil, sandbox: sandbox)
            )
        }
    }

    /// Called by `CompanionLiveActivityPushRegistrar` when ActivityKit emits a push token. Never logs the token.
    func registerLiveActivityToken(_ activityToken: Data, activityId: String) {
        let hex = CompanionPushHex.hexString(from: activityToken)
        guard !hex.isEmpty, !activityId.isEmpty else { return }
        liveActivityTokens[activityId] = hex
        let sandbox = isSandboxEnvironment
        Task { [weak self] in
            await self?.appState?.sendPushRegistration(
                PushRegisterRequest(action: .register, kind: .liveactivity, tokenHex: hex, activityId: activityId, sandbox: sandbox)
            )
        }
    }

    /// Called when a Live Activity ends so the paired Mac removes its stale token.
    func unregisterLiveActivity(activityId: String) {
        guard !activityId.isEmpty else { return }
        liveActivityTokens.removeValue(forKey: activityId)
        Task { [weak self] in
            await self?.appState?.sendPushRegistration(
                PushRegisterRequest(action: .unregister, kind: .liveactivity, tokenHex: nil, activityId: activityId, sandbox: nil)
            )
        }
    }

    /// Snapshot of currently held in-memory push registrations to flush whenever a Mac session connects.
    func pendingRegistrations() -> [PushRegisterRequest] {
        let sandbox = isSandboxEnvironment
        var requests: [PushRegisterRequest] = []
        if let alertTokenHex {
            requests.append(PushRegisterRequest(
                action: .register,
                kind: .alert,
                tokenHex: alertTokenHex,
                activityId: nil,
                sandbox: sandbox
            ))
        }
        for (activityId, tokenHex) in liveActivityTokens {
            requests.append(PushRegisterRequest(
                action: .register,
                kind: .liveactivity,
                tokenHex: tokenHex,
                activityId: activityId,
                sandbox: sandbox
            ))
        }
        return requests
    }

    /// Removes any delivered Lock Screen notification matching `withdrawId` (by identifier or `notificationId` payload).
    nonisolated static func withdrawDeliveredNotification(withdrawId: String, badge: Int?) async {
        let center = UNUserNotificationCenter.current()
        var idsToRemove = Set(CompanionPushWithdrawal.candidateIdentifiers(for: withdrawId))
        let delivered = await center.deliveredNotifications()
        for notification in delivered {
            let reqId = notification.request.identifier
            if idsToRemove.contains(reqId) {
                idsToRemove.insert(reqId)
                continue
            }
            if let payloadId = CompanionPushWithdrawal.notificationId(from: notification.request.content.userInfo),
               payloadId == withdrawId {
                idsToRemove.insert(reqId)
            }
        }
        center.removeDeliveredNotifications(withIdentifiers: Array(idsToRemove))
        if let badge {
            try? await center.setBadgeCount(max(0, badge))
        }
    }

    /// Detects whether this build uses APNs sandbox (`development`) or production (`TestFlight` / `App Store`).
    private static func detectSandboxEnvironment() -> Bool {
        if let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
           let data = try? Data(contentsOf: url),
           let raw = String(data: data, encoding: .isoLatin1) {
            if let keyRange = raw.range(of: "<key>aps-environment</key>") {
                let tail = raw[keyRange.upperBound...]
                if let strStart = tail.range(of: "<string>"), let strEnd = tail[strStart.upperBound...].range(of: "</string>") {
                    let env = String(tail[strStart.upperBound..<strEnd.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if env == "development" { return true }
                    if env == "production" { return false }
                }
            }
        }
        #if DEBUG
        return true
        #else
        return false
        #endif
    }
}

/// UIApplicationDelegate wired via `@UIApplicationDelegateAdaptor` in `ToolrollCompanionApp`.
@MainActor
final class ToolrollAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        CompanionPushCoordinator.shared.configureCategories()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        CompanionPushCoordinator.shared.didRegisterDeviceToken(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        // Expected on Simulator or when Push capability is unavailable; never crash or log sensitive details.
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        if let withdrawId = CompanionPushWithdrawal.withdrawId(from: userInfo) {
            let badge = CompanionPushWithdrawal.badge(from: userInfo)
            await CompanionPushCoordinator.withdrawDeliveredNotification(withdrawId: withdrawId, badge: badge)
            return .newData
        }
        return .noData
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let userInfo = notification.request.content.userInfo
        if let withdrawId = CompanionPushWithdrawal.withdrawId(from: userInfo) {
            let badge = CompanionPushWithdrawal.badge(from: userInfo)
            await CompanionPushCoordinator.withdrawDeliveredNotification(withdrawId: withdrawId, badge: badge)
            return []
        }
        let kind = Self.statusKind(from: userInfo, category: notification.request.content.categoryIdentifier)
        let channels = NotificationStatePreferences.load()[kind]
        var options: UNNotificationPresentationOptions = []
        if channels.systemNotification { options.insert(.banner) }
        if channels.sound { options.insert(.sound) }
        if channels.appBadge { options.insert(.badge) }
        return options
    }

    private nonisolated static func statusKind(from userInfo: [AnyHashable: Any], category: String) -> WorkStatusKind {
        let raw = ((userInfo["status"] as? String) ?? (userInfo["kind"] as? String) ?? category).lowercased()
        if raw.contains("fail") || raw.contains("error") { return .error }
        if raw.contains("done") || raw.contains("finish") || raw.contains("complete") { return .done }
        if raw.contains("work") || raw.contains("run") || raw.contains("build") { return .working }
        return .needsYou
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let route = CompanionPushWithdrawal.route(from: response.notification.request.content.userInfo)
        await MainActor.run {
            SystemRouter.shared.route(route)
        }
    }
}

/// Real Live Activity push registrar forwarding ActivityKit push tokens to `CompanionPushCoordinator` -> `AppState` -> `push.register.v1`.
/// Keeps tokens strictly in memory; never logs them and never writes them to disk or the App Group.
struct CompanionLiveActivityPushRegistrar: LiveActivityPushRegistrar {
    func register(activityToken: Data, activityId: String) async {
        await MainActor.run {
            CompanionPushCoordinator.shared.registerLiveActivityToken(activityToken, activityId: activityId)
        }
    }

    func unregister(activityId: String) async {
        await MainActor.run {
            CompanionPushCoordinator.shared.unregisterLiveActivity(activityId: activityId)
        }
    }
}
