import Testing

struct ComputerUseBridgeTests {
    @Test("CU1 · Refuse an ad-hoc app with the instance secret and reject a replayed signed hello",
          .disabled("CU-0d needs a signed app, an ad-hoc fixture and the real relay on the Mac lane."))
    func requireSignedPeerAndFreshHello() {
        Issue.record("Also verify the app refuses a different console PID or an invalid instance record.")
    }

    @Test("CU7 · Reject a replacement signed by another team with the same bundle ID",
          .disabled("CU-0d needs distinct signing identities on the Mac lane."))
    func rejectReplacement() {
        Issue.record("Verify the designated requirement fails before the app can connect.")
    }

    @Test("CU12 · Console death drops the lease within three seconds and preserves local Stop",
          .disabled("CU-0d needs the signed app heartbeat, offline log and a disposable console."))
    func loseConsole() {
        Issue.record("Verify the app stops locally and replays its outstanding log after reconnection.")
    }

    @Test("CU13 · Revoking macOS access revokes the grant on the next check",
          .disabled("CU-0d needs the signed Mac permissions fixture."))
    func revokePermission() {
        Issue.record("Verify the app reports Permissions changed and cannot continue.")
    }
}
