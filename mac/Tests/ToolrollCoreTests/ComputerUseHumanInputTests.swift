import Testing
@testable import ToolrollCore

@MainActor
struct ComputerUseHumanInputTests {
    @Test func retireAndPreview() async throws {
        for cause in [ComputerUseCause.input, .locked, .sleep] {
            let f = ViewFixture()
            try await f.start()
            f.mac.duringRead = { [weak mac = f.mac] in mac?.event?(cause) }
            try f.send("ax_tree")
            await f.view.finishPendingRead()
            try f.interrupted(cause)
            f.mac.duringRead = nil
            f.view.resume()
            _ = try f.reply("resume", signal: true)
            try f.send("preview")
            await f.view.finishPendingRead()
            #expect(f.channel.take() == nil && f.mac.pictures == 1)
            f.view.handBack()
            _ = try f.reply("continued")
            try f.send("active")
            try f.send("screenshot")
            await f.view.finishPendingRead()
            f.mac.event?(.input)
            try f.interrupted(.input)
        }
    }

    @Test func bothTakeoversNeedLocalHandback() async throws {
        for remote in [true, false] {
            let f = ViewFixture()
            try await f.start()
            if remote { try f.send("pause", ["reason": "takeover", "message": "Check the total."]) }
            else { f.view.takeOver(); try f.interrupted(.takeover) }
            guard case .takeover = f.view.screen else { throw BridgeError.refused }
            f.view.handBack()
            #expect(f.channel.take() == nil)
            f.view.resume()
            _ = try f.reply("resume", signal: true)
            try f.send("preview")
            await f.view.finishPendingRead()
            f.view.stop()
            _ = try f.reply("cancel")
            #expect(f.mac.event == nil)
        }
    }
}

extension ComputerUseHumanInputTests {
    @Test func decisionRetiresQueuedReplyAndReconnectStaysPaused() async throws {
        let f = ViewFixture()
        try await f.start()
        try f.send("screenshot")
        await f.view.finishPendingRead()
        try f.send("pause", ["reason": "decision_open"])
        #expect(f.channel.take() == nil)
        f.view.disconnected()
        f.channel = ComputerUseChannel(login: "44", person: "alex") { _, _, _ in }
        try f.send("restore", ["reason": "heartbeat_lost"])
        try f.send("ax_tree")
        _ = try f.reply("interrupted")
        #expect(f.mac.trees == 0)
        f.view.resume()
        _ = try f.reply("resume", signal: true)
        try f.send("preview")
        await f.view.finishPendingRead()
        f.view.handBack()
        _ = try f.reply("continued")
        try f.send("ax_tree")
        _ = try f.reply("interrupted")
        #expect(f.mac.trees == 0)
    }
}
