import Foundation
import Testing
@testable import ToolrollApp
@testable import ToolrollCore

private final class PlanConsole: URLProtocol, @unchecked Sendable {
    struct State { var digest = "one", stale = false, approved: [String] = [], late: (() -> Void)? }
    static let port = 47_088
    private static let lock = NSLock()
    nonisolated(unsafe) private static var state = State()

    static func with<T>(_ body: (inout State) -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return body(&state)
    }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.port == port }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let parts = request.url!.path.split(separator: "/").map(String.init)
        let (status, reply): (Int, [String: Any]) = Self.with { state in
            guard parts.count == 3, parts[0] == "t" else { return (404, ["outcome": "refused", "words": "Not found."]) }
            if parts[1] == "slow", parts[2] == "steps" { return (200, Self.waitingPlan()) }
            if parts[2] == "approval" {
                return (200, ["version": 1, "task": parts[1], "digest": state.digest, "nonce": "n", "terms": []])
            }
            guard parts[2] == "approve" else { return (404, ["outcome": "refused", "words": "Not found."]) }
            if state.stale {
                state.stale = false
                state.digest = "two"
                return (409, ["outcome": "refused", "words": "That approval is stale."])
            }
            state.approved.append(parts[1] + ":" + state.digest)
            return (200, ["outcome": "approved", "words": "Approved."])
        }
        // The slow task's plan arrives when the test says so.
        guard parts != ["t", "slow", "approval"] else {
            let finish = FinishLate(owner: self)
            return Self.with { $0.late = { finish.owner.send(status, reply) } }
        }
        send(status, reply)
    }

    private struct FinishLate: @unchecked Sendable { let owner: PlanConsole }

    private static func waitingPlan() -> [String: Any] {
        ["version": 1, "task": ["id": "slow", "root": "slow", "title": "Slow plan", "state": "queued"],
         "cards": [["key": "approve", "label": "Approve", "state": "now", "mark": "hand", "sentence": "Waiting for you",
                    "needsYou": true, "inChain": true, "runs": [], "terms": ["digest": "one", "rows": []]]]]
    }

    private func send(_ status: Int, _ reply: [String: Any]) {
        let answer = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: answer, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: reply))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@Test("The Mac approves only the plan it shows, for the task that was pressed")
@MainActor
func approvesOnlyThePlanOnScreen() async throws {
    URLProtocol.registerClass(PlanConsole.self)
    defer { URLProtocol.unregisterClass(PlanConsole.self) }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles")),
                               pageDraftDirectory: root.appendingPathComponent("drafts"))
    await store.adoptConnectedLocalSession(.init(origin: "http://127.0.0.1:\(PlanConsole.port)", account: "alex",
        cookieHeader: "session=one", csrf: "csrf", key: "key", epoch: "epoch",
        databasePath: root.appendingPathComponent("orders.db").path), silent: true)
    func approved() -> [String] { PlanConsole.with { $0.approved } }

    await store.selectTask("a")
    try #require(store.selectedTaskId == "a" && store.approvalCard == nil)
    await store.approveSelectedTask()
    #expect(approved().isEmpty)
    #expect(store.approvalCard?.task == "a")

    PlanConsole.with { $0.stale = true }
    await store.approveSelectedTask(password: "typed")
    #expect(approved().isEmpty)
    #expect(store.approvalCard?.digest == "two")
    #expect(store.notice?.message == WorkbenchStore.planChangedWords)

    await store.selectTask("b")
    #expect(store.approvalCard == nil)
    await store.approveSelectedTask(password: "typed", task: "a")
    #expect(approved().isEmpty)
    #expect(store.approvalCard == nil)

    await store.approveSelectedTask(password: "typed")
    #expect(approved().isEmpty)
    await store.approveSelectedTask(password: "typed")
    #expect(approved() == ["b:two"])

    // A plan that arrives after another task was opened stays off that task.
    let opening = Task { await store.selectTask("slow") }
    while PlanConsole.with({ $0.late == nil }) { try await Task.sleep(for: .milliseconds(5)) }
    await store.selectTask("a")
    PlanConsole.with { $0.late }?()
    await opening.value
    #expect(store.selectedTaskId == "a")
    #expect(store.approvalCard == nil)
}
