import ToolrollSharedUI
import AppKit
import ApplicationServices
import Observation
import ToolrollCore
import UserNotifications

enum MacPermission: String, CaseIterable, Identifiable {
    case disk = "Full Disk Access"
    case screen = "Screen & System Audio Recording"
    case accessibility = "Accessibility"
    case notifications = "Notifications"
    case network = "Local Network"

    var id: Self { self }

    static func available(localEngine: Bool, macCapture: Bool, localNetwork: Bool) -> [Self] {
        allCases.filter {
            switch $0 {
            case .disk: localEngine
            case .screen: macCapture
            case .network: localNetwork && localEngine
            default: true
            }
        }
    }

    var symbol: String {
        switch self {
        case .disk: Vocabulary.Symbols.disk
        case .screen: Vocabulary.Symbols.screen
        case .accessibility: Vocabulary.Symbols.accessibility
        case .notifications: Vocabulary.Symbols.alerts
        case .network: Vocabulary.Symbols.network
        }
    }

    var reason: String {
        switch self {
        case .disk: "Allows link checks in protected app folders."
        case .screen: "Allows Canvas to capture Mac app windows."
        case .accessibility: "Allows the dictation shortcut across apps."
        case .notifications: "Allows alerts when agents finish or need you."
        case .network: "Allows iPhone pairing over your local network."
        }
    }

    var detail: String {
        switch self {
        case .disk: "Full Disk Access covers private files across your Mac. Without it, Toolroll blocks agents from entire folders it can’t check."
        case .screen: "Mac window captures can include sensitive information. Simulator screenshots and web previews work without this permission."
        case .accessibility: "This lets Toolroll control your Mac. Toolroll listens for the right Option key so you can dictate while another app is active."
        case .notifications: "You can still see tasks that need you in Toolroll if alerts are off."
        case .network: "Status is based on the last local pairing connection. A QR code or a connection through a relay can’t confirm local access."
        }
    }

    var pane: URL {
        let target: String = switch self {
        case .disk: "Privacy_AllFiles"
        case .screen: "Privacy_ScreenCapture"
        case .accessibility: "Privacy_Accessibility"
        case .network: "Privacy_LocalNetwork"
        case .notifications: ""
        }
        if self == .notifications {
            return URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.toolroll.mac")!
        }
        return URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?\(target)")!
    }

    func steps(item: URL?) -> [String] {
        let name = item.map { $0.pathExtension == "app" ? $0.deletingPathExtension().lastPathComponent : $0.lastPathComponent }
        switch self {
        case .screen:
            return ["Turn on the app running the capture script, such as Terminal.",
                    "Reopen that app if macOS asks, then run the capture again."]
        case .disk, .accessibility:
            guard let name else {
                return self == .disk
                    ? ["Connect to Toolroll on this Mac.", "Return here to see which app to add."]
                    : ["Open the installed Toolroll app.", "Choose Settings → Computers → Manage permissions…"]
            }
            return [
                "In \(rawValue), click + below the list if \(name) isn’t there.",
                "Drag the \(name) icon above into the file picker.",
                "Click Add.",
                "Turn on \(name). Reopen it if macOS asks."
            ]
        case .notifications:
            return ["In Notifications, select Toolroll.", "Turn on Allow Notifications."]
        case .network:
            guard let name else {
                return ["Connect to Toolroll on this Mac.", "Start iPhone pairing and allow local access if asked."]
            }
            return ["In Local Network, turn on \(name) if listed.",
                    "Pair your iPhone on the same Wi-Fi network. Allow local access if asked."]
        }
    }
}

@MainActor
struct PermissionProbes {
    let service: () async -> ServicePermissions?
    let screen: () -> Bool
    let accessibility: () -> Bool
    let notifications: () async -> UNAuthorizationStatus?
    let requestNotifications: () async throws -> Void
    let open: (URL) -> Bool

    static func live(store: WorkbenchStore) -> Self {
        let bundled = Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
        return Self(
            service: {
                guard let client = store.client, store.isLocalSession else { return nil }
                let access = await client.servicePermissions()
                return store.client === client ? access : nil
            },
            screen: { CGPreflightScreenCaptureAccess() },
            accessibility: { AXIsProcessTrusted() },
            notifications: {
                guard bundled else { return nil }
                return await withCheckedContinuation { continuation in
                    UNUserNotificationCenter.current().getNotificationSettings { settings in
                        continuation.resume(returning: settings.authorizationStatus)
                    }
                }
            },
            requestNotifications: {
                if bundled { _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) }
            },
            open: { NSWorkspace.shared.open($0) }
        )
    }
}

@MainActor
@Observable
final class PermissionGuide {
    private let probes: PermissionProbes
    private let bundle: URL
    let permissions: [MacPermission]
    let computerUse: Bool
    private(set) var selected: MacPermission?
    private(set) var granted = Set<MacPermission>()
    private(set) var service: ServicePermissions?
    private var selectedDiskItem: URL?
    var serviceChanged: Bool { selected == .disk && selectedDiskItem != nil && service?.item != selectedDiskItem }
    private(set) var openFailed = false
    private(set) var notificationError = false
    private(set) var checking = true

    init(probes: PermissionProbes, bundle: URL, permissions: [MacPermission], computerUse: Bool = false) {
        self.computerUse = computerUse
        self.probes = probes
        self.bundle = bundle
        self.permissions = permissions
    }

    var dragItem: URL? {
        if selected == .screen && !computerUse { return nil }
        if selected == .disk { return serviceChanged ? nil : service?.item }
        if selected == nil && permissions.contains(.disk) && service?.item != bundle { return nil }
        return bundle.pathExtension == "app" ? bundle : nil
    }

    var panelHeight: CGFloat {
        guard let selected else { return 480 }
        if serviceChanged || granted.contains(selected) { return 244 }
        if openFailed || notificationError { return 480 }
        switch selected {
        case .disk: return service?.item == nil ? 300 : 480
        case .notifications: return 300
        case .network: return 388
        case .screen, .accessibility: return 418
        }
    }

    var steps: [String] {
        guard let selected, !serviceChanged else { return [] }
        if selected == .disk, let service, service.item == nil {
            return ["Toolroll can’t identify which app needs access.", "Restart the local service from Toolroll and try again."]
        }
        if computerUse && selected == .screen {
            return ["Turn on Toolroll in Screen & System Audio Recording.",
                    "Reopen Toolroll if macOS asks, then request the window again."]
        }
        return selected.steps(item: selected == .network ? service?.item : dragItem)
    }

    func check() async {
        if permissions.contains(.disk) || permissions.contains(.network) {
            let current = await probes.service()
            guard !Task.isCancelled else { return }
            if selected == .disk && selectedDiskItem == nil { selectedDiskItem = current?.item }
            if service != current { service = current }
        }
        var updated = Set<MacPermission>()
        for permission in permissions {
            let allowed: Bool
            switch permission {
            case .disk: allowed = service?.granted == true
            case .screen: allowed = probes.screen()
            case .accessibility: allowed = probes.accessibility()
            case .notifications:
                let status = await probes.notifications()
                guard !Task.isCancelled else { return }
                allowed = status == .authorized || status == .provisional
            case .network: allowed = service?.phoneReached == true
            }
            if allowed { updated.insert(permission) }
        }
        if granted != updated { granted = updated }
        if checking { checking = false }
    }

    func grant(_ permission: MacPermission) async {
        guard permissions.contains(permission), !granted.contains(permission) else { return }
        selectedDiskItem = permission == .disk ? service?.item : nil
        selected = permission
        openFailed = false
        notificationError = false
        if permission == .notifications, await probes.notifications() == .notDetermined {
            guard !Task.isCancelled, selected == permission else { return }
            do { try await probes.requestNotifications() }
            catch { notificationError = true }
        }
        guard !Task.isCancelled, selected == permission else { return }
        openFailed = !probes.open(permission.pane)
    }

    func back() {
        selected = nil
        selectedDiskItem = nil
        openFailed = false
        notificationError = false
    }
}
