import Foundation
import Testing
@testable import ToolrollApp

struct PermissionPanelTests {
    @Test("Quartz coordinates use the primary screen even when Settings is on a higher display")
    func coordinateSpace() {
        let bounds = CGRect(x: -1440, y: -700, width: 680, height: 660)
        #expect(PermissionPlacement.appKitFrame(bounds, primaryTop: 900)
                == CGRect(x: -1440, y: 940, width: 680, height: 660))
    }

    @Test("A compact guide fits on either side and stays on screen if neither side fits")
    func beside() {
        let screen = CGRect(x: -1280, y: 35, width: 1280, height: 742)
        for x in [-1280, -988, -690] {
            let settings = CGRect(x: x, y: 120, width: 688, height: 620)
            let panel = PermissionPlacement.beside(settings, in: screen)
            #expect(screen.contains(panel))
            #expect(!panel.intersects(settings))
            #expect(panel.midY == settings.midY)
        }
        let small = CGRect(x: 0, y: 0, width: 900, height: 410)
        #expect(small.contains(PermissionPlacement.beside(small, in: small)))
    }

    @MainActor
    @Test("Switching between Computer Use and full Manage Permissions recreates the panel instead of reusing the wrong rows")
    func panelModeRecreation() {
        #expect(PermissionPanel.shouldRecreatePanel(currentComputerUse: true, requestedComputerUse: false))
        #expect(PermissionPanel.shouldRecreatePanel(currentComputerUse: false, requestedComputerUse: true))
        #expect(PermissionPanel.shouldRecreatePanel(currentComputerUse: true, requestedComputerUse: true))
        #expect(!PermissionPanel.shouldRecreatePanel(currentComputerUse: false, requestedComputerUse: false))
    }
}
