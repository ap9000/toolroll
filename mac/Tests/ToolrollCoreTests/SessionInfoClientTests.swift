import Foundation
import Testing
import struct ToolrollShared.SessionInfoModel
@testable import ToolrollCore

struct SessionInfoClientTests {
    @Test func readOnlySessionRoutes() async throws {
        let id = String(repeating: "a", count: 32)
        let server = StubServer { request, _ in
            guard request.method == "GET", request.body.isEmpty else { return .json(405, "{}") }
            if request.path == "/engine/hello" {
                return .json(200, #"{"version":1,"toolroll":"0.9.264","contract":"abc","responses":["hello","sessionInfo"],"mode":"solo","defaultChain":"just-code"}"#)
            }
            guard request.query == "session=1" else { return .json(400, "{}") }
            switch request.path {
            case "/agents/live/run/42":
                return .json(200, #"{"version":1,"run":42,"live":true,"folder":"/work/Shop","processes":[{"pid":4200001,"group":true,"cpuPercent":12.5}]}"#)
            case "/engine/direct-chats/\(id)":
                return .json(200, #"{"version":1,"threadId":"\#(id)","live":false,"latestTurnOnly":true,"elapsedMs":65000}"#)
            default: return .json(404, "{}")
            }
        }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let hello = try await client.engineHello()
        #expect(hello.responses.contains("sessionInfo"))
        #expect(hello.toolroll == "0.9.264")
        let run = try await client.fetchSessionInfo(for: .run(42))
        #expect(run.folder == "/work/Shop")
        let process = try #require(SessionInfoModel(run).facts.first { $0.kind == .process(4200001) })
        #expect(process.copyValue == "4200001")
        #expect(process.value.contains("CPU"))
        let chat = try await client.fetchSessionInfo(for: .directChat(id))
        #expect(chat.threadId == id && chat.latestTurnOnly == true)
        for invalid in [SessionInfoTarget.run(0), .run(-1), .directChat(id + "/other")] {
            await #expect(throws: ToolrollClientError.self) { try await client.fetchSessionInfo(for: invalid) }
        }
        #expect(server.requests.count == 3)

        let profile = ConnectionProfile(name: "test", origin: "https://example.invalid:\(port)", account: "alex", token: "")
        let remote = ToolrollClient(profile: profile, session: StubURLProtocol.session())
        await #expect(throws: ToolrollClientError.self) { try await remote.fetchSessionInfo(for: .run(42)) }
        #expect(try await remote.fetchSessionInfo(for: .directChat(id)) == chat)
    }

    @Test func refusesUnrelatedAndLegacyReplies() async {
        let id = String(repeating: "a", count: 32)
        for body in [
            #"{"version":1,"live":true,"run":43}"#,
            #"{"version":1,"live":true,"run":42,"threadId":"\#(id)"}"#,
            #"{"version":2,"live":true,"run":42}"#,
            #"{"version":1,"live":true,"file":"main","window":{"lines":[]}}"#,
            #"{"version":1,"thread":{"id":"\#(id)"},"turns":[]}"#
        ] {
            let port = StubRegistry.register(StubServer { _, _ in .json(200, body) })
            defer { StubRegistry.bind(port: port, to: nil) }
            let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
            for target in [SessionInfoTarget.run(42), .directChat(id)] {
                await #expect(throws: ToolrollClientError.self) { try await client.fetchSessionInfo(for: target) }
            }
        }
    }
}
