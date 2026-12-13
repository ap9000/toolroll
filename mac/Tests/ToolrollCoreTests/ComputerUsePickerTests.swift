import Testing
@testable import ToolrollCore

@MainActor
struct ComputerUsePickerTests {
    @Test func noDisclosureBeforeAllow() async throws {
        let f = ViewFixture()
        try await f.pick("com.apple.Terminal")
        _ = try f.reply("cancel")
        #expect(f.mac.lists == 0)
        f.mac.permitted = false
        try await f.pick()
        #expect(f.mac.lists == 0 && f.channel.take() == nil)
        f.view.cancel()
        _ = try f.reply("cancel")
        f.mac.permitted = true
        let sheet = try await f.consent()
        f.view.allow(sheet, duration: "forever")
        #expect(f.channel.take() == nil)
        try f.send("cancel")
        f.view.allow(sheet, duration: "launch")
        #expect(f.channel.take() == nil && f.mac.trees == 0 && f.mac.pictures == 0)
    }

    @Test func stopRequiredBeforeAllow() async throws {
        let f = ViewFixture()
        let sheet = try await f.consent()
        f.mac.tapAvailable = false
        f.view.allow(sheet, duration: "launch")
        _ = try f.reply("cancel")
        #expect(f.mac.event == nil)
    }

    @Test func cannotSubstituteWindowOrExtendGrant() async throws {
        for key in ["windowId", "expiresAt"] {
            let f = ViewFixture()
            try await f.start()
            var target = f.bound
            if key == "windowId" { target[key] = 8 }
            try f.send("screenshot", ["target": target, "expiresAt": f.end + (key == "expiresAt" ? 1 : 0)])
            try f.interrupted(.owner)
            #expect(f.mac.pictures == 0 && f.mac.event == nil)
        }
    }

    @Test func readsOnlyWhileActive() async throws {
        let f = ViewFixture()
        try await f.start()
        for type in ["screenshot", "ax_tree"] {
            try f.send(type)
            await f.view.finishPendingRead()
            let data = try f.reply(type)
            #expect((data["target"] as? [String: Any])?["grantId"] as? String == f.grant)
        }
        #expect(f.mac.pictures == 1 && f.mac.trees == 1)
        try f.send("release")
        #expect(f.mac.event == nil)
    }
}
