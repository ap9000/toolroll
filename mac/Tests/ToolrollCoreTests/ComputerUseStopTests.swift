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

extension ComputerUseStopTests {
    @Test func keyboardAndMousePauseUntilCommandEscape() async throws {
        let f = ViewFixture()
        try await f.start()
        #expect(ComputerUseInput.cause(type: .mouseMoved, key: 0, flags: []) == .input)
        #expect(ComputerUseInput.cause(type: .keyDown, key: 53, flags: []) == .input)
        f.mac.event?(ComputerUseInput.cause(type: .keyDown, key: 8, flags: .maskCommand))
        try f.interrupted(.input)
        f.mac.event?(ComputerUseInput.cause(type: .keyDown, key: 53, flags: .maskCommand))
        f.view.stop()
        try f.interrupted(.stopped)
    }
}

extension ComputerUseStopTests {
    @Test func pauseAfterDequeuePreventsTheWrite() throws {
        let link = ComputerUseChannel(login: "44", person: "alex") { _, _, _ in }
        let ticket = ComputerUseTicket()
        link.post(["type": "screenshot"], reply: 7, ticket: ticket)
        let packet = try #require(link.take())
        let queued = try #require(packet.ticket)
        ticket.discard()
        var wrote = false
        #expect(throws: BridgeError.self) {
            try queued.whileValid {
                wrote = true
                return 1
            }
        }
        #expect(!wrote)
    }
}
