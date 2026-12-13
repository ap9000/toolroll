import Testing

struct ComputerUseSessionTests {
    @Test("CU26 · Fast user switching revokes every lease and grant on this Mac",
          .disabled("CU-0d needs two graphical login sessions and a signed app on the Mac lane."))
    func switchUsers() {
        Issue.record("Verify the new login inherits no access and switching back cannot resume the old grants.")
    }
}
