import Testing
@testable import ToolrollCore

@MainActor
struct ComputerUseStopTests {
    @Test func nodeGone() async throws {
        let f = ViewFixture()
        try await f.start()
        try f.send("screenshot")
        await f.view.finishPendingRead()
        f.view.disconnected()
        #expect(f.channel.take() == nil)
        f.mac.event?(ComputerUseInput.cause(type: .keyDown, key: 53, flags: .maskCommand))
        #expect(f.mac.event == nil)
        f.channel = ComputerUseChannel(login: "44", person: "alex") { _, _, _ in }
        try f.send("restore", ["reason": "heartbeat_lost"])
        try f.interrupted(.stopped)
        f.view.resume()
        #expect(f.channel.take() == nil)
    }

    @Test func stopDuringCapture() async throws {
        let f = ViewFixture()
        try await f.start()
        f.mac.duringRead = { [weak view = f.view] in view?.stop() }
        try f.send("screenshot")
        await f.view.finishPendingRead()
        try f.interrupted(.stopped)
        #expect(f.mac.event == nil)
    }

    @Test func consoleStopDiscardsQueuedAnswer() async throws {
        let f = ViewFixture()
        try await f.start()
        try f.send("ax_tree")
        await f.view.finishPendingRead()
        try f.send("stop")
        _ = try f.reply("stopped")
        #expect(f.channel.take() == nil && f.mac.event == nil)
    }
}
