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

        #expect(CompanionPushWithdrawal.route(from: ["taskId": "task-7"]) == .task("task-7"))
        #expect(CompanionPushWithdrawal.route(from: ["url": "/t/task-9"]) == .task("task-9"))
        #expect(CompanionPushWithdrawal.route(from: [:]) == .needsYou)
    }
}
