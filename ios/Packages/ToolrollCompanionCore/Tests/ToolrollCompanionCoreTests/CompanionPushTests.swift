import Foundation
import Testing
import struct ToolrollShared.AlertTarget
@testable import ToolrollCompanionCore

@Suite("CompanionPush")
struct CompanionPushTests {
    @Test("A late badge write cannot displace the latest count, suppress a retry or cross sessions")
    @MainActor
    func badgeWrites() async {
        var counts: [Int] = []
        var finish: CompanionBadgeWriter.Completion?
        let badge = CompanionBadgeWriter { count, done in
            counts.append(count)
            finish = done
        }
        badge.submit(2)
        finish?(true)
        badge.submit(2)
        badge.submit(5)
        badge.submit(3)
        badge.submit(2)
        #expect(counts == [2, 5])
        finish?(true)
        #expect(counts == [2, 5, 2])
        badge.submit(7)
        badge.reset()
        badge.submit(2)
        finish?(true)
        #expect(counts == [2, 5, 2, 2])
        finish?(false)
        badge.submit(2)
        #expect(counts == [2, 5, 2, 2, 2])
        finish?(true)
        badge.reset()
        badge.submit(0)
        badge.submit(3)
        finish?(true)
        finish?(true)
        await badge.waitForWrites()
        #expect(counts.suffix(2) == [0, 3])
    }

    @Test("both apps cover the server's destinations and reject unknown places and unchecked links")
    func alertPlaces() async throws {
        let places = try JSONDecoder().decode([String: [String]].self, from: repoFixture("alert-places.json"))
        #expect(Set(places.values.compactMap(\.first)) == Set(AlertTarget.Place.allCases.map(\.rawValue)))
        let unknown = Data(#"{"id":7,"place":"future","href":"https://evil.example"}"#.utf8)
        #expect((try? JSONDecoder().decode(AlertTarget.self, from: unknown)) == nil)
        for url in ["//evil.example/flows/3?card=6", "https://evil.example/t/task-7", "/flows/3?card=6&next=/"] {
            #expect(AlertTarget.cardReference(url) == nil)
            #expect(CompanionPushWithdrawal.route(from: ["url": url]) == .needsYou)
        }
        let scope = CompanionPushWithdrawal.scope(device: "phone", id: 7)
        #expect(scope == "1089188efeb348e54cca9fe2")
        #expect(CompanionPushWithdrawal.route(from: ["notificationId": "7", "alertScope": scope]) == .alert(id: 7, scope: scope))
        #expect(CompanionPushWithdrawal.route(from: ["notificationId": "7", "alertScope": "other"]) == .needsYou)
        let task = CompanionPushWithdrawal.route(from: ["notificationId": "7", "taskId": "task-7", "taskScope": scope, "url": "/n/3"])
        #expect(task == .taskAlert(task: "task-7", id: 7, scope: scope))
        #expect(CompanionPushWithdrawal.route(from: ["taskId": "task-7", "notificationId": "7", "taskScope": "other"]) == .needsYou)
        let reply = try JSONDecoder().decode(AlertTarget.TaskReply.self, from: Data(
            #"{"id":7,"task":"task-7","about":"note","target":12,"settled":"Already answered."}"#.utf8))
        #expect(reply.match(id: 7, task: "task-7")?.target == 12)
        #expect(reply.match(id: 7, task: "task-7")?.settled == "Already answered.")
        #expect(reply.match(id: 7, task: "task-8") == nil)
        #expect(reply.match(id: 8, task: "task-7") == nil)
        for old in ["{}", #"{"id":7,"place":"workflow"}"#] {
            let fallback = try JSONDecoder().decode(AlertTarget.TaskReply.self, from: Data(old.utf8))
            #expect(fallback.match(id: 7, task: "task-7") == nil)
        }
        let scoped = try JSONDecoder().decode(CompanionAlert.self, from: Data(
            #"{"id":7,"task":"task-7","about":"note","target":12,"settled":"Already answered."}"#.utf8))
        #expect(scoped.task == "task-7")
        #expect(scoped.destination?.target == 12 && scoped.destination?.settled == "Already answered.")
        let source = DemoCompanionSource(latency: .zero)
        let target = try await source.alertTarget(7)
        let ref = try #require(AlertTarget.cardReference(target?.cardPath))
        let read = try await source.flowCard(flow: ref.flow, card: ref.card)
        #expect(read.flow.id == 3 && read.card.id == 6)
        #expect(try await source.alertTarget(8) == nil)
    }

    @Test("encodes APNs token bytes to lowercase hex")
    func hexEncoding() {
        let bytes = Data([0x00, 0x0f, 0xa5, 0xff, 0x10])
        #expect(CompanionPushHex.hexString(from: bytes) == "000fa5ff10")
        #expect(CompanionPushHex.hexString(from: Data()) == "")
    }

    @Test("encodes push.register.v1 request and decodes response")
    func requestAndResponseCoding() throws {
        let req = PushRegisterRequest(
            action: .register,
            kind: .liveactivity,
            tokenHex: String(repeating: "a", count: 64),
            activityId: "act-42",
            sandbox: true
        )
        let encoded = try JSONEncoder().encode(req)
        let json = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        #expect(json?["action"] as? String == "register")
        #expect(json?["kind"] as? String == "liveactivity")
        #expect(json?["activityId"] as? String == "act-42")
        #expect(json?["sandbox"] as? Bool == true)

        let rawResponse = #"{"ok":true,"registered":true,"kind":"liveactivity","activityId":"act-42","sandbox":true}"#
        let decoded = try JSONDecoder().decode(PushRegisterResponse.self, from: Data(rawResponse.utf8))
        #expect(decoded == PushRegisterResponse(ok: true, registered: true, kind: "liveactivity", activityId: "act-42", sandbox: true))
    }

    @Test("extracts withdrawId, badge, candidate identifiers, and tap route from userInfo")
    func withdrawalAndRouteParsing() {
        let info: [AnyHashable: Any] = [
            "aps": ["content-available": 1, "badge": 0],
            "withdrawId": "42",
        ]
        #expect(CompanionPushWithdrawal.withdrawId(from: info) == "42")
        #expect(CompanionPushWithdrawal.badge(from: info) == 0)
        #expect(CompanionPushWithdrawal.candidateIdentifiers(for: "42") == ["42", "toolroll-42", "so-42"])

        let numericWithdraw: [AnyHashable: Any] = ["withdrawId": 99]
        #expect(CompanionPushWithdrawal.withdrawId(from: numericWithdraw) == "99")

        let tap = CompanionPushWithdrawal.route(from: ["taskId": "task-7", "notificationId": "42"])
        #expect(tap == .taskAlert(task: "task-7", id: 42))
        #expect(CompanionSystemRoute(url: tap.url) == .task("task-7"))
        for invalid in ["07", "0", "-1", "1234567890123456"] {
            #expect(CompanionPushWithdrawal.route(from: ["taskId": "task-7", "notificationId": invalid]) == .taskAlert(task: "task-7", id: 0))
        }
        #expect(CompanionPushWithdrawal.route(from: ["taskId": "task-7"]) == .taskAlert(task: "task-7", id: 0))
        #expect(CompanionPushWithdrawal.route(from: ["url": "/t/task-9"]) == .taskAlert(task: "task-9", id: 0))
        #expect(CompanionPushWithdrawal.route(from: ["url": "/t/task-7", "notificationId": "42"]) == tap)
        #expect(CompanionPushWithdrawal.route(from: ["taskId": "task-7", "notificationId": "42", "alertScope": 42]) == .needsYou)
        #expect(CompanionPushWithdrawal.route(from: [:]) == .needsYou)
    }
}

@Test("Node alert opens only for the paired Mac, purpose and validity window")
func encryptedPreview() throws {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    let file = root.appendingPathComponent("../../../../../relay/push/test/alert.json")
    let wire = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    let machine = "abcdefghijklmnopqrstuvwxyz"
    let psk = Data(0..<32)
    func open(_ info: [String: Any], seconds: TimeInterval = 2_000_000_000,
              kind: CompanionPushCrypto.Kind = .alert, secret: Data = psk) -> [AnyHashable: Any]? {
        CompanionPushCrypto.open(info, kind: kind, now: Date(timeIntervalSince1970: seconds)) {
            CompanionPushCrypto.derive(psk: secret, machine: $0, kind: $1)
        }
    }
    let result = try #require(open(wire))
    let aps = try #require(result["aps"] as? [String: [String: String]])
    #expect(aps["alert"]?["body"] == "Review résumé 🧪")
    #expect(result["notificationId"] as? String == "42")
    #expect(open(wire, seconds: 2_000_000_299)?["notificationId"] as? String == "42")
    #expect(open(wire, seconds: 2_000_000_300) == nil)
    #expect(open(wire, kind: .withdraw) == nil)
    #expect(open(wire, secret: Data(repeating: 0, count: 32)) == nil)
    var damaged = wire
    damaged["tr_mid"] = String(machine.reversed())
    #expect(open(damaged) == nil)
    damaged = wire
    let encoded = try #require(wire["tr_ct"] as? String)
    var bytes = try #require(Data(base64Encoded: encoded))
    bytes[20] ^= 1
    damaged["tr_ct"] = bytes.base64EncodedString()
    #expect(open(damaged) == nil)
    #expect(CompanionPushCrypto.open(wire, kind: .alert) { _, _ in nil } == nil)
}
