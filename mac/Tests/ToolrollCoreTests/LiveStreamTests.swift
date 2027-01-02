import Foundation
import os
import Testing
@testable import ToolrollCore

@Suite("Live room stream (GET /live)")
struct LiveStreamTests {
    @Test("SSEParser reads the frames stream: hello, tick, gone and ended, beside change, turn and reload")
    func framesStream() {
        #expect(SSEParser.parseFrame(event: "hello", data: #"{"incarnation":"abc","tick":15000}"#) == .hello)
        #expect(SSEParser.parseFrame(event: "tick", data: "{}") == .tick)
        #expect(SSEParser.parseFrame(event: "gone", data: #"{"room":"task:t-1","seq":1}"#) == .gone(room: "task:t-1"))
        #expect(SSEParser.parseFrame(event: "ended", data: "{}") == .ended)
        #expect(SSEParser.parseFrame(event: "change", data: #"{"room":"workspace","at":"7:0","seq":2}"#) == .change(room: "workspace"))
        #expect(SSEParser.parseFrame(event: "synced", data: "{}") == nil)
        #expect(SSEParser.parseFrame(event: "here", data: #"{"room":"task:t-1","people":[]}"#) == nil)
    }

    @Test("each room event reads again only what it names")
    func routes() {
        #expect(LiveRoomRoute.of(.change(room: "workspace")) == .workList)
        let receipt = SSEParser.parseFrame(event: "change", data: #"{"room":"workspace","delta":{"kind":"noop"},"cursor":2,"seq":2}"#)
        #expect(receipt.flatMap(LiveRoomRoute.of) == .workList)
        #expect(LiveRoomRoute.of(.change(room: "task:t-1")) == .task("t-1"))
        #expect(LiveRoomRoute.of(.gone(room: "task:t-1")) == .task("t-1"))
        #expect(LiveRoomRoute.of(.change(room: "agent:42")) == .run(42))
        #expect(LiveRoomRoute.of(.change(room: "agents-live")) == .fleet)
        #expect(LiveRoomRoute.of(.turn(room: "chat")) == .leadChat)
        #expect(LiveRoomRoute.of(.change(room: "direct-chat:0123456789abcdef0123456789abcdef")) == .directChat("0123456789abcdef0123456789abcdef"))
        #expect(LiveRoomRoute.of(.reload) == .everything)
        #expect(LiveRoomRoute.of(.tick) == nil)
        #expect(LiveRoomRoute.of(.hello) == nil)
    }

    @Test("a write pushed on the stream reaches the workbench as a re-read of what changed, with no poll; the stream asks for named frames")
    func pushedWriteReadsAgain() async throws {
        let body = [
            "event: hello\ndata: {\"incarnation\":\"abc\",\"tick\":15000}\n\n",
            "event: change\ndata: {\"room\":\"workspace\",\"at\":\"1:0\",\"seq\":1}\n\n",
            "event: tick\ndata: {}\n\n",
            "event: change\ndata: {\"room\":\"task:t-1\",\"at\":\"2\",\"seq\":2}\n\n",
            "event: gone\ndata: {\"room\":\"agent:42\",\"seq\":3}\n\n",
        ].joined()
        let server = StubServer { _, _ in StubReply(status: 200, body: Data(body.utf8), headers: ["Content-Type": "text/event-stream"]) }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        var signals: [LiveSignal] = []
        let receipts = OSAllocatedUnfairLock(initialState: 0)
        let stream = await client.streamLive(rooms: ["workspace", "task:t-1", "agent:42"]) {
            receipts.withLock { $0 += 1 }
        }
        for await signal in stream {
            signals.append(signal)
            if signal != .ended { #expect(receipts.withLock { $0 } == signals.count) }
        }
        #expect(signals == [.hello, .change(room: "workspace"), .tick, .change(room: "task:t-1"), .gone(room: "agent:42"), .ended])
        #expect(signals.compactMap(LiveRoomRoute.of) == [.workList, .task("t-1"), .run(42)])
        let request = try #require(server.requests.first)
        #expect(request.path == "/live")
        #expect(request.query == "room=workspace&room=task:t-1&room=agent:42")
        #expect(request.header("x-toolroll-live") == "1")
        #expect(request.header("Accept") == "text/event-stream")
    }
}
