import Foundation
import Testing
@testable import ToolrollCore

@Suite("Needs you order")
struct NeedsOrderTests {
    private func row(_ id: String, rank: Int, at: String? = nil) -> String {
        let need = at.map { #","need":{"id":"\#(id)","at":"\#($0)","state":"needs"}"# } ?? ""
        return #"{"id":"\#(id)","title":"\#(id)","status":{"label":"x","tone":"\#(rank == 0 ? "attention" : "live")","token":"x"},"word":"x","group":"\#(rank == 0 ? "decide" : "building")","rank":\#(rank)\#(need)}"#
    }
    private static func at(_ n: Int) -> String { "2026-11-29T10:0\(n):00.000Z" }
    private func page(_ rows: [String], next: String?) -> String {
        #"{"version":1,"project":null,"projectName":"All","needsCount":5,"rows":[\#(rows.joined(separator: ","))],"room":"workspace","spend":null,"needs":[],"next":\#(next.map { "\"\($0)\"" } ?? "null")}"#
    }

    @Test("The workbench's list reads every page of what waits on the person, in the chosen order, none twice")
    func everyWaitingPage() async throws {
        let server = StubServer { request, _ in
            switch (request.query ?? "") {
            case "order=oldest": return .json(200, page([row("n0", rank: 0, at: Self.at(0)), row("n1", rank: 0, at: Self.at(1))], next: "/?cursor=all2&order=oldest"))
            case "view=needs-you&order=oldest": return .json(200, page([row("n0", rank: 0, at: Self.at(0)), row("n1", rank: 0, at: Self.at(1))], next: "/?view=needs-you&cursor=c2&order=oldest"))
            case "view=needs-you&cursor=c2&order=oldest": return .json(200, page([row("n2", rank: 0, at: Self.at(2))], next: "/?view=needs-you&cursor=c3&order=oldest"))
            case "view=needs-you&cursor=c3&order=oldest": return .json(200, page([row("n3", rank: 0, at: Self.at(3))], next: nil))
            default: return .json(404, #"{"error":"nope"}"#)
            }
        }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let read = try await client.fetchWorkRows(order: .oldest)
        #expect(read.rows.map(\.id) == ["n0", "n1", "n2", "n3"])
        #expect(server.requests.map { $0.query ?? "" } == ["order=oldest", "view=needs-you&order=oldest", "view=needs-you&cursor=c2&order=oldest", "view=needs-you&cursor=c3&order=oldest"])
        #expect(ToolrollClient.workRowsPath(view: nil, order: .newest, cursor: nil) == "/work/rows")
    }

    @Test("Newest / Oldest first sorts by when each was raised; one with no time keeps its place last")
    func sortsByRaised() {
        let items = [("x", nil), ("b", "2026-01-02"), ("a", "2026-01-01"), ("y", nil)] as [(String, String?)]
        #expect(NeedsOrder.newest.sorted(items) { $0.1 }.map(\.0) == ["b", "a", "x", "y"])
        #expect(NeedsOrder.oldest.sorted(items) { $0.1 }.map(\.0) == ["a", "b", "x", "y"])
        #expect(NeedsOrder.allCases.map(\.title) == ["Newest first", "Oldest first"])
        let decoded = try? JSONDecoder().decode(NeedRow.self, from: Data(#"{"id":"a","at":"2026-01-01T00:00:00.000Z","state":"needs"}"#.utf8))
        #expect(decoded?.at == "2026-01-01T00:00:00.000Z")
        #expect((try? JSONDecoder().decode(NeedRow.self, from: Data(#"{"id":"b","state":"needs"}"#.utf8)))?.at == nil)
    }
}
