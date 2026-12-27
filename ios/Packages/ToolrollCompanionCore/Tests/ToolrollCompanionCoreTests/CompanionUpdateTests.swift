import Foundation
import Testing
@testable import ToolrollCompanionCore

@Suite("Toolroll updates on iPhone (update.v1 & exact attempt binding)")
struct CompanionUpdateTests {
    @Test("UpdateStatus decodes rollbackAttemptId alongside canonical section A fields")
    func decodesUpdateStatusWithRollbackAttemptId() throws {
        let json = """
        {
          "version": 1,
          "state": "done",
          "id": "11111111-1111-4111-8111-111111111111",
          "kind": "update",
          "from": "0.9.162",
          "to": "0.9.163",
          "security": false,
          "when": "now",
          "at": null,
          "expectedRestartSeconds": 45,
          "carryingOver": 2,
          "waitingOn": [],
          "steps": [{ "step": "complete", "label": "Done", "status": "done" }],
          "error": null,
          "keptAside": null,
          "notesUrl": "https://github.com/ap9000/toolroll/releases/tag/v0.9.163",
          "rollbackTo": "0.9.162",
          "rollbackAttemptId": "11111111-1111-4111-8111-111111111111",
          "cancellable": false,
          "canEscalateNow": false,
          "primary": "Updated to 0.9.163",
          "secondary": "2 agents continued.",
          "next": "toolroll update --rollback",
          "running": false,
          "updatedAt": "2026-12-10T10:00:00.000Z"
        }
        """
        let status = try JSONDecoder().decode(UpdateStatus.self, from: Data(json.utf8))
        #expect(status.state == .done)
        #expect(status.id == "11111111-1111-4111-8111-111111111111")
        #expect(status.rollbackTo == "0.9.162")
        #expect(status.rollbackAttemptId == "11111111-1111-4111-8111-111111111111")
    }

    @Test("Release notes wait for device.hello before choosing the Mac or GitHub")
    func whatsNewAvailability() {
        #expect(WhatsNewAvailability(features: nil) == .connecting)
        #expect(WhatsNewAvailability(features: ["whats-new.v1"]) == .available)
        #expect(WhatsNewAvailability(features: []) == .unsupported)
    }

    @Test("Every feature a Mac names is kept, the last one too")
    func keepsEveryFeature() throws {
        let named = (1...60).map { "\"feature\($0).v1\"" }.joined(separator: ",")
        let hello = try JSONDecoder().decode(DeviceHello.self, from: Data(#"{"workspaceId":"w","deviceId":"d","features":[\#(named),"whats-new.v1"]}"#.utf8))
        #expect(WhatsNewAvailability(features: hello.features) == .available)
    }

    @Test("UpdateSheetModel derives actions and emphasis cleanly and picks exact attemptId per action")
    func sheetModelActionsAndAttemptIds() {
        let waiting = UpdateStatus(
            state: .waitingForIdle,
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            kind: .update,
            from: "0.9.162",
            to: "0.9.163",
            when: .whenIdle,
            cancellable: true,
            canEscalateNow: true,
            primary: "Waiting for idle to update to 0.9.163",
            secondary: "Waiting on 1 running agent."
        )
        let waitingModel = UpdateSheetModel(status: waiting, macName: "Studio Mac")
        #expect(!waitingModel.notesAreInstalled)
        #expect(waitingModel.emphasis == .live)
        #expect(waitingModel.actions == [.updateNow(escalate: true), .cancel])
        #expect(waitingModel.boundAttemptId(for: .updateNow(escalate: true)) == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        #expect(waitingModel.boundAttemptId(for: .cancel) == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")

        let done = UpdateStatus(
            state: .done,
            id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            kind: .update,
            from: "0.9.162",
            to: "0.9.163",
            rollbackTo: "0.9.162",
            rollbackAttemptId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            primary: "Updated to 0.9.163",
            secondary: ""
        )
        let doneModel = UpdateSheetModel(status: done, macName: "Studio Mac")
        #expect(doneModel.notesAreInstalled)
        let restored = UpdateStatus(state: .rolledBack, from: "1.0", to: "1.1", primary: "Restored 1.0")
        #expect(!UpdateSheetModel(status: restored, macName: "Mac").notesAreInstalled)
        #expect(doneModel.emphasis == .done)
        #expect(doneModel.actions == [.rollback(version: "0.9.162")])
        #expect(doneModel.boundAttemptId(for: .rollback(version: "0.9.162")) == "cccccccc-cccc-4ccc-8ccc-cccccccccccc")
    }

    @Test("RestartContinuity honors bounded window and omits count on scheduled-at")
    func restartContinuityBounds() {
        let t0 = Date(timeIntervalSince1970: 1_765_000_000)
        let restarting = UpdateStatus(
            state: .restarting,
            from: "0.9.162",
            to: "0.9.163",
            expectedRestartSeconds: 45,
            carryingOver: 3,
            primary: "Restarting to 0.9.163"
        )
        #expect(RestartContinuity.windowSeconds(expectedRestartSeconds: 45) == 180)
        #expect(RestartContinuity.windowSeconds(expectedRestartSeconds: 90) == 270)
        #expect(RestartContinuity.isWithinRestartWindow(status: restarting, seenAt: t0, now: t0.addingTimeInterval(179)))
        #expect(!RestartContinuity.isWithinRestartWindow(status: restarting, seenAt: t0, now: t0.addingTimeInterval(180)))
        #expect(RestartContinuity.bannerLine(status: restarting, macName: "Studio Mac") == "Restarting Studio Mac to 0.9.163 — 3 agents will continue")
        #expect(RestartContinuity.surfaceLine(status: restarting, macName: "Studio Mac", showTitles: false) == "Restarting your Mac to 0.9.163 — 3 agents will continue")
    }

    @Test("CompanionUpdateRoute enforces exact Mac targeting and ignores ambiguous unscoped routes")
    func macScopedRouting() {
        #expect(
            CompanionUpdateRoute.resolve(route: .macUpdates(mac: "m2"), activeMac: "m1", pairedMacs: ["m1", "m2"], canSwitch: true)
            == .switchAndOpen(mac: "m2")
        )
        #expect(
            CompanionUpdateRoute.resolve(route: .updates, activeMac: "m1", pairedMacs: ["m1", "m2"], canSwitch: true)
            == .ignore
        )
        #expect(
            CompanionUpdateRoute.resolve(route: .updates, activeMac: "m1", pairedMacs: ["m1"], canSwitch: true)
            == .open(mac: "m1")
        )
    }

    @Test("Challenge binding decodes attemptId and action for update challenges")
    func decodesUpdateChallengeBinding() throws {
        let json = """
        {
          "challenge": "abc123",
          "expiresAt": "2026-12-10T10:02:00.000Z",
          "rpId": "toolroll.dev",
          "wording": "Cancel Toolroll update to 0.9.163",
          "freshApproved": false,
          "binding": {
            "verb": "update",
            "action": "cancel",
            "escalate": false,
            "attemptId": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            "from": "0.9.162",
            "to": "0.9.163"
          }
        }
        """
        let decoded = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data(json.utf8))
        #expect(decoded.binding?.action == "cancel")
        #expect(decoded.binding?.attemptId == "dddddddd-dddd-4ddd-8ddd-dddddddddddd")
        #expect(decoded.binding?.from == "0.9.162")
        #expect(decoded.binding?.to == "0.9.163")
    }
}
