import Foundation
import Testing
import UserNotifications
import ToolrollCore
@testable import ToolrollApp

@MainActor
struct PermissionGuideTests {
    private let bundle = URL(fileURLWithPath: "/Applications/Toolroll.app")
    private let node = URL(fileURLWithPath: "/opt/homebrew/Cellar/node/26/bin/node")

    @Test("The shipping Mac surface offers screen recording for the capture script")
    func captureManifest() throws {
        let root = (0..<4).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let data = try Data(contentsOf: root.appendingPathComponent(".youi/screens/app.json"))
        let manifest = try #require(AppSurfaceStorage.parseManifest(data))
        let capture = PermissionPanel.hasMacCapture(manifest.surfaces)
        #expect(MacPermission.available(localEngine: true, macCapture: capture, localNetwork: false).contains(.screen))
        #expect(!PermissionPanel.hasMacCapture(manifest.surfaces.filter { $0.kind == "ios" }))
    }

    @Test("Only an explicit grant opens the matching pane, with guidance for that item")
    func guides() async {
        let fake = PermissionFixture()
        let guide = PermissionGuide(probes: fake.probes, bundle: bundle, permissions: MacPermission.allCases)
        await guide.check()
        #expect(fake.opened.isEmpty && fake.requests == 0)
        let anchors: [MacPermission: String] = [
            .disk: "Privacy_AllFiles", .screen: "Privacy_ScreenCapture", .accessibility: "Privacy_Accessibility",
            .notifications: "Notifications-Settings.extension", .network: "Privacy_LocalNetwork",
        ]
        for permission in MacPermission.allCases {
            await guide.grant(permission)
            #expect(fake.opened.last?.scheme == "x-apple.systempreferences")
            #expect(fake.opened.last?.absoluteString.contains(anchors[permission]!) == true)
            #expect(guide.selected == permission)
            #expect(guide.steps.count >= 2)
            if permission == .disk {
                #expect(guide.dragItem == node)
                #expect(guide.steps[0].contains("+"))
                #expect(guide.steps[1].contains("Drag") && guide.steps[1].contains("node"))
                #expect(guide.steps[2].contains("Add"))
                #expect(guide.steps.last?.contains("node") == true)
            } else if permission == .screen {
                #expect(guide.dragItem == nil)
                #expect(guide.steps.joined().contains("Terminal"))
            } else if permission == .network {
                #expect(guide.steps.joined().contains("node"))
                #expect(!guide.steps.joined().contains("Turn on Toolroll"))
            } else {
                #expect(guide.dragItem == bundle)
                #expect(guide.steps.joined().contains("Toolroll"))
            }
            guide.back()
        }
        #expect(fake.opened.count == MacPermission.allCases.count)
        #expect(fake.requests == 1)
    }

    @Test("Polling reflects grants and revocations without prompting or confusing app and service")
    func polling() async {
        let fake = PermissionFixture()
        let guide = PermissionGuide(probes: fake.probes, bundle: bundle, permissions: MacPermission.allCases)
        await guide.check()
        #expect(guide.granted.isEmpty)
        fake.accessible = true
        fake.screen = true
        fake.notifications = .authorized
        fake.disk = ServicePermissions(item: node, granted: true, phoneReached: true)
        await guide.check()
        #expect(guide.granted == Set(MacPermission.allCases))
        fake.disk = nil
        fake.accessible = false
        fake.screen = false
        fake.notifications = .denied
        await guide.check()
        #expect(guide.granted.isEmpty)
        #expect(fake.opened.isEmpty && fake.requests == 0)
        fake.canOpen = false
        await guide.grant(.disk)
        #expect(guide.dragItem == nil)
        #expect(!guide.steps.joined().contains("Drag"))
        #expect(guide.openFailed)
        fake.canOpen = true
        await guide.grant(.notifications)
        #expect(!guide.openFailed)
        #expect(fake.requests == 0)
    }

    @Test("Network status reflects the last iPhone connection even when disk access is unknown")
    func phone() async {
        let fake = PermissionFixture()
        let guide = PermissionGuide(probes: fake.probes, bundle: bundle, permissions: [.network, .disk])
        fake.disk = ServicePermissions(item: nil, granted: nil, phoneReached: true)
        await guide.check()
        #expect(guide.granted == [.network])
        await guide.grant(.disk)
        #expect(guide.dragItem == nil)
        #expect(!guide.steps.contains("Connect to Toolroll on this Mac."))
        guide.back()
        fake.disk = ServicePermissions(item: node, granted: true, phoneReached: false)
        await guide.check()
        #expect(guide.granted == [.disk])
        #expect(fake.diskChecks == 2)
    }

    @Test("A change to the service invalidates the previous disk drag before consent")
    func serviceChanges() async {
        let fake = PermissionFixture()
        let guide = PermissionGuide(probes: fake.probes, bundle: bundle, permissions: [.disk])
        await guide.check()
        #expect(guide.dragItem == nil)
        await guide.grant(.disk)
        #expect(guide.dragItem == node)
        fake.disk = ServicePermissions(item: bundle, granted: false)
        await guide.check()
        #expect(guide.dragItem == nil)
        #expect(guide.serviceChanged)
        guide.back()
        await guide.grant(.disk)
        #expect(guide.dragItem == bundle)
    }

    @Test("Only completed setup in a real workspace consumes the introduction")
    func introduction() throws {
        let name = UUID().uuidString
        let prefs = try #require(UserDefaults(suiteName: name))
        defer { prefs.removePersistentDomain(forName: name) }
        let demo = WorkbenchStore(demoMode: true, preferences: prefs)
        demo.completeSetup()
        #expect(!demo.takePermissionsIntroduction())
        let profile = ProfileStore(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent(name))
        let store = WorkbenchStore(profileStore: profile, preferences: prefs)
        #expect(!store.takePermissionsIntroduction())
        store.completeSetup()
        #expect(store.takePermissionsIntroduction())
        store.completeSetup()
        #expect(!store.takePermissionsIntroduction())
        #expect(!WorkbenchStore(profileStore: profile, preferences: prefs).takePermissionsIntroduction())
    }

    @Test("Grant checks only active capabilities and no notification request is made during discovery")
    func capabilities() async {
        let fake = PermissionFixture()
        let rows = MacPermission.available(localEngine: false, macCapture: false, localNetwork: false)
        let guide = PermissionGuide(probes: fake.probes, bundle: bundle, permissions: rows)
        fake.notifications = .provisional
        await guide.check()
        #expect(guide.granted == [.notifications])
        #expect(fake.screenChecks == 0 && fake.diskChecks == 0)
        #expect(fake.requests == 0)
        #expect(!rows.contains(.network))
        await guide.grant(.screen)
        #expect(fake.opened.isEmpty)
    }
}

@MainActor
private final class PermissionFixture {
    var disk: ServicePermissions? = ServicePermissions(item: URL(fileURLWithPath: "/opt/homebrew/Cellar/node/26/bin/node"), granted: false)
    var notifications = UNAuthorizationStatus.notDetermined
    var screen = false
    var accessible = false
    var requests = 0
    var diskChecks = 0
    var screenChecks = 0
    var canOpen = true
    var opened: [URL] = []

    var probes: PermissionProbes {
        PermissionProbes(service: { self.diskChecks += 1; return self.disk },
            screen: { self.screenChecks += 1; return self.screen }, accessibility: { self.accessible },
            notifications: { self.notifications },
            requestNotifications: { self.requests += 1 }, open: { self.opened.append($0); return self.canOpen })
    }
}

extension PermissionGuideTests {
    @Test func computerUsePermissionsOnly() async {
        let fake = PermissionFixture()
        let guide = PermissionGuide(probes: fake.probes, bundle: bundle, permissions: [.screen, .accessibility], computerUse: true)
        await guide.check()
        #expect(fake.opened.isEmpty && fake.diskChecks == 0)
        for permission in [MacPermission.screen, .accessibility] {
            await guide.grant(permission)
            #expect(guide.dragItem == bundle)
            #expect(fake.opened.last == permission.pane)
            guide.back()
        }
    }
}
