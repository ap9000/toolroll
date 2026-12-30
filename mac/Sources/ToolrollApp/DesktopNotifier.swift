import AppKit
import class ToolrollShared.ThreadOpening
import SwiftUI
import Foundation
import UserNotifications

@MainActor
public final class DesktopNotifier: NSObject, @preconcurrency UNUserNotificationCenterDelegate {
    public static let shared = DesktopNotifier()
    enum Selection: Equatable {
        case alert(Int), task(String, String? = nil), chat(String), requests, home

        init(_ info: [AnyHashable: Any], scope: String) {
            guard info["scope"] as? String == scope else { self = .home; return }
            if let id = info["alertId"] as? Int, id > 0 { self = .alert(id) }
            else if let id = info["chatThreadId"] as? String { self = .chat(id) }
            else if let id = info["taskId"] as? String { self = .task(id, info["decision"] as? String) }
            else if info["requests"] as? Bool == true { self = .requests }
            else { self = .home }
        }
    }

    private let now: () -> ContinuousClock.Instant
    private var pending: (id: UUID, info: [AnyHashable: Any], expires: ContinuousClock.Instant)?
    private var opening: UUID?
    var active = false {
        didSet { if oldValue && !active { discardTap() } }
    }
    var currentTap: UUID? {
        guard let pending else { return nil }
        guard now() < pending.expires else { discardTap(); return nil }
        return pending.id
    }
    var hasPendingTap: Bool { currentTap != nil }
    var onSelect: (@MainActor ([AnyHashable: Any]) async -> Bool)?

    func discardTap() { pending = nil }

    func receive(_ info: [AnyHashable: Any]) async {
        pending = (UUID(), info, now() + .seconds(30))
        await deliver()
    }

    func deliver() async {
        guard active, let id = currentTap, opening != id, let pending, let onSelect else { return }
        opening = id
        let opened = await onSelect(pending.info)
        if opening == id { opening = nil }
        if opened && currentTap == id { discardTap() }
    }

    private var isBundledApp: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    init(now: @escaping () -> ContinuousClock.Instant = { .now }) {
        self.now = now
        super.init()
    }

    public func configure() {
        guard isBundledApp else { return }
        active = NSApp.isActive
        let center = UNUserNotificationCenter.current()
        center.delegate = self
    }

    public func updateDockBadge(needsCount: Int) {
        updateDockBadge(count: needsCount)
    }

    public func updateDockBadge(count: Int) {
        NSApplication.shared.dockTile.badgeLabel = count > 0 ? "\(count)" : nil
    }

    func notifyAlert(id: Int?, scope: String, playSound: Bool = true) {
        guard isBundledApp else { return }
        let content = UNMutableNotificationContent()
        content.title = "Toolroll"
        content.body = id == nil ? "Approval requested" : "Toolroll needs your attention"
        content.sound = playSound ? .default : nil
        content.userInfo = ["scope": scope]
        if let id { content.userInfo["alertId"] = id }
        else { content.userInfo["requests"] = true }
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    public func notify(taskId: String, decision: String? = nil, title: String, subtitle: String, body: String, playSound: Bool = true, scope: String? = nil) {
        guard isBundledApp else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = body
        content.sound = playSound ? .default : nil
        content.userInfo = ["taskId": taskId]
        content.userInfo["decision"] = decision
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

    func clear(scope: String, before cutoff: Date, tasks: Set<String> = [], chats: Set<String> = []) {
        guard isBundledApp, !tasks.isEmpty || !chats.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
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
        NSApp.activate(ignoringOtherApps: true)
        ToolrollWindowCoordinator.shared.showMainWindow()
        guard ToolrollAppDelegate.activeStore?.activeProfile.isDemo != true else { return }
        await receive(response.notification.request.content.userInfo)
    }
}

struct VisibleThread: ViewModifier {
    let store: WorkbenchStore
    let opening: String?
    var chat: String? = nil
    @Environment(\.controlActiveState) private var active
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        let shown = active == .key && phase == .active && !store.isCommandPaletteOpen && !store.isSetupOpen
            && !store.isNotificationBellOpen && !store.isSignInSheetOpen && !store.isChatShipSheetOpen && !store.isActivityOpen
        content.background(ThreadWindow(store: store, refresh: store.threadRefresh, opening: shown ? opening : nil, chat: shown ? chat : nil))
    }
}

private struct ThreadWindow: NSViewRepresentable {
    let store: WorkbenchStore
    let refresh: Int
    let opening: String?

    let chat: String?

    final class Observer: NSView {
        var chat: String?
        let reporter = ThreadOpening()
        var show: (() -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            let center = NotificationCenter.default
            center.removeObserver(self)
            if let window {
                for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification,
                             NSWindow.didChangeOcclusionStateNotification, NSWindow.didEndSheetNotification,
                             NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification] {
                    center.addObserver(self, selector: #selector(changed(_:)), name: name,
                                       object: name == NSApplication.didBecomeActiveNotification || name == NSApplication.didResignActiveNotification ? nil : window)
                }
                center.addObserver(self, selector: #selector(covered(_:)), name: NSWindow.willBeginSheetNotification, object: window)
            }
            changed(nil)
        }

        @objc private func covered(_ note: Notification) { reporter.update(nil) {} }
        @objc private func changed(_ note: Notification?) {
            Task { @MainActor [weak self] in self?.show?() }
        }

        var visible: Bool {
            guard let window else { return false }
            return NSApp.isActive && window.isKeyWindow && window.isVisible && !isHiddenOrHasHiddenAncestor
                && window.occlusionState.contains(.visible) && window.attachedSheet == nil
        }
    }

    func makeNSView(context: Context) -> Observer { Observer() }

    func updateNSView(_ view: Observer, context: Context) {
        view.chat = chat
        if let chat, store.selectedChatThreadId == chat {
            store.legacyChatVisible = { [weak view] id in view?.chat == id && view?.visible == true }
        }
        view.show = { [weak view] in
            guard let view else { return }
            view.reporter.update(view.visible ? opening : nil, refresh: refresh) { [weak view] in
                guard view?.visible == true, let opening, let client = store.client,
                      !store.activeProfile.isDemo else { throw CancellationError() }
                try await client.openedThread(opening)
            }
        }
        view.show?()
    }

    static func dismantleNSView(_ view: Observer, coordinator: ()) {
        view.chat = nil
        view.show = nil
        view.reporter.update(nil) {}
    }
}
