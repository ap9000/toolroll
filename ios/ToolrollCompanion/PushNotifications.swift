import Foundation
import ToolrollCompanionCore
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

    let badgeWriter = CompanionBadgeWriter { count, finish in
        Task.detached(priority: .utility) {
            do {
                try await UNUserNotificationCenter.current().setBadgeCount(count)
                await finish(true)
            } catch {
                await finish(false)
            }
        }
    }

    private weak var appState: CompanionAppState?
    private var alertTokenHex: String?
    private var liveActivityTokens: [String: (scope: String, hex: String)] = [:]
    private lazy var environment = Task.detached(priority: .utility) {
        CompanionPushCoordinator.detectSandboxEnvironment()
    }

    private init() {}

    func attach(_ appState: CompanionAppState) {
        self.appState = appState
        guard alertTokenHex != nil || !liveActivityTokens.isEmpty else { return }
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
        register(kind: .alert, hex: hex, activityId: nil)
    }

    func registerLiveActivityToken(_ activityToken: Data, activityId: String) {
        let hex = CompanionPushHex.hexString(from: activityToken)
        guard !hex.isEmpty, !activityId.isEmpty, let appState, !appState.usesDemoData,
              !appState.isTerminal, appState.macs.count == 1, let scope = appState.chatScope else { return }
        liveActivityTokens[activityId] = (scope, hex)
        register(kind: .liveactivity, hex: hex, activityId: activityId)
    }

    private func register(kind: CompanionPushTokenKind, hex: String, activityId: String?) {
        guard let appState, let ticket = appState.sessionTicket() else { return }
        Task { [weak appState, weak self] in
            guard let self else { return }
            let sandbox = await self.environment.value
            let request = PushRegisterRequest(kind: kind, tokenHex: hex, activityId: activityId, sandbox: sandbox)
            guard let appState, appState.isCurrent(ticket), self.isCurrent(request) else { return }
            await appState.sendPushRegistration(request)
        }
    }

    func isCurrent(_ request: PushRegisterRequest) -> Bool {
        guard let id = request.activityId else { return request.tokenHex == alertTokenHex }
        guard let registration = liveActivityTokens[id] else { return false }
        return registration.scope == appState?.chatScope && registration.hex == request.tokenHex
    }

    func forgetActivities(scope: String) {
        liveActivityTokens = liveActivityTokens.filter { $0.value.scope != scope }
    }

    func unregisterLiveActivity(activityId: String) {
        guard let old = liveActivityTokens.removeValue(forKey: activityId),
              let appState, old.scope == appState.chatScope, let ticket = appState.sessionTicket() else { return }
        Task { [weak appState, weak self] in
            guard let appState, appState.isCurrent(ticket), self?.liveActivityTokens[activityId] == nil else { return }
            await appState.sendPushRegistration(
                PushRegisterRequest(action: .unregister, kind: .liveactivity, tokenHex: nil, activityId: activityId, sandbox: nil)
            )
        }
    }

    func pendingRegistrations() async -> [PushRegisterRequest] {
        guard alertTokenHex != nil || !liveActivityTokens.isEmpty else { return [] }
        let sandbox = await environment.value
        var requests: [PushRegisterRequest] = []
        if let alertTokenHex {
            requests.append(PushRegisterRequest(kind: .alert, tokenHex: alertTokenHex, sandbox: sandbox))
        }
        for (id, token) in liveActivityTokens where token.scope == appState?.chatScope {
            requests.append(PushRegisterRequest(kind: .liveactivity, tokenHex: token.hex, activityId: id, sandbox: sandbox))
        }
        return requests
    }

    func badgeChangedByPush(_ count: Int? = nil) {
        if let appState { appState.invalidateAppBadge() } else { badgeWriter.reset() }
        if let count { badgeWriter.submit(appState?.badge(pushed: count) ?? count) }
    }

    /// Removes any delivered Lock Screen notification matching `withdrawId` (by identifier or `notificationId` payload).
    nonisolated static func withdrawDeliveredNotification(withdrawId: String, badge: Int?) async {
        if let badge { await shared.badgeChangedByPush(badge) }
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
        if badge != nil { await shared.badgeWriter.waitForWrites() }
    }

    private nonisolated static var defaultSandboxEnvironment: Bool {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }

    /// Detects whether this build uses APNs sandbox (`development`) or production (`TestFlight` / `App Store`).
    private nonisolated static func detectSandboxEnvironment() -> Bool {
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
        return defaultSandboxEnvironment
    }
}

/// UIApplicationDelegate wired via `@UIApplicationDelegateAdaptor` in `ToolrollCompanionApp`.
@MainActor
final class ToolrollAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, shouldAllowExtensionPointIdentifier identifier: UIApplication.ExtensionPointIdentifier) -> Bool {
        identifier != .keyboard || InteractiveGhosttyView.keyboardOwner == nil
    }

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

    // Each of these answers iOS itself, on the main thread. The async forms answer from another thread, and iOS
    // stops the app when a tapped notification is answered there.

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        guard let withdrawId = CompanionPushWithdrawal.withdrawId(from: userInfo) else { return completionHandler(.noData) }
        let badge = CompanionPushWithdrawal.badge(from: userInfo)
        Task { @MainActor in
            await CompanionPushCoordinator.withdrawDeliveredNotification(withdrawId: withdrawId, badge: badge)
            completionHandler(.newData)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let userInfo = notification.request.content.userInfo
        let withdrawId = CompanionPushWithdrawal.withdrawId(from: userInfo)
        let badge = CompanionPushWithdrawal.badge(from: userInfo)
        nonisolated(unsafe) let answer = completionHandler
        Task { @MainActor in
            if let withdrawId {
                await CompanionPushCoordinator.withdrawDeliveredNotification(withdrawId: withdrawId, badge: badge)
                answer([])
            } else {
                // The same in the foreground as in the background, where iOS shows the push as the Mac sent it.
                await CompanionPushCoordinator.shared.badgeChangedByPush()
                answer([.banner, .sound, .badge])
            }
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let route = CompanionPushWithdrawal.route(from: response.notification.request.content.userInfo)
        nonisolated(unsafe) let answer = completionHandler
        Task { @MainActor in
            SystemRouter.shared.route(route)
            answer()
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
