import Foundation
import Testing
@testable import ToolrollCore

@MainActor
struct ComputerUseSignInPauseTests {
    @Test func revalidationDuringRead() async throws {
        for cause in [ComputerUseCause.secure, .excluded, .focus, .gone, .session, .permissions, .owner] {
            let f = ViewFixture()
            try await f.start()
            f.mac.duringRead = { [mac = f.mac] in
                if cause == .owner { mac.hash = Data([2]) }
                else if cause == .permissions { mac.permitted = false }
                else { mac.changed = cause }
            }
            try f.send("screenshot")
            await f.view.finishPendingRead()
            f.mac.duringRead = nil
            try f.interrupted(cause)
            #expect((f.mac.event == nil) == cause.revokes)
            if !cause.revokes {
                let before = f.mac.focusReads
                f.view.check()
                try f.send("ax_tree")
                _ = try f.reply("interrupted")
                #expect(f.mac.focusReads == before && f.mac.trees == 0)
            }
        }
    }

    @Test func focusedSecureFieldPausesWithoutRequest() async throws {
        let f = ViewFixture()
        try await f.start()
        f.mac.changed = .secure
        f.mac.event?(.focus)
        try f.interrupted(.secure)
        #expect(f.mac.pictures == 0)
    }
}
