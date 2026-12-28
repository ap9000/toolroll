import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

/// A failed save is called unsaved only when that is known.
@Suite struct WorkflowSaveFailureTests {
    private func said(_ error: any Error, sent: Bool) -> String? { (workflowSaveFailure(error, sent: sent) as? WorkflowEditError)?.said }

    @Test func aPasskeyThatFailedIsNotTheConnection() {
        let words = "Your passkey couldn't be used. Try again, or add a passkey in Settings."
        #expect(said(ApprovalLocalRefusal(words), sent: false) == words)
    }

    @Test func whatWasNeverSentIsNotSaved() {
        #expect(said(CompanionConnectionError.closed, sent: false) == "Couldn’t reach your Mac. Nothing was saved.")
        #expect(workflowSaveFailure(CancellationError(), sent: false) is CancellationError, "Face ID was closed")
    }

    @Test(arguments: [CompanionConnectionError.closed, CancellationError(), CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "Too slow."),
                      CompanionRPCError(code: CompanionRPCError.invalidResponse, message: ""), URLError(.networkConnectionLost)] as [any Error])
    func sentWithNoAnswerIsUnknown(_ error: any Error) {
        let failure = workflowSaveFailure(error, sent: true)
        #expect(!(failure is WorkflowEditError) && !(failure is CancellationError))
    }

    @Test func theMacsOwnRefusalIsAnAnswer() {
        let stale = #"{"path":"revision","said":"This workflow changed. Reload it."}"#
        #expect(said(CompanionRPCError(code: "conflict", message: stale), sent: true) == "This workflow changed. Reload it.")
        #expect((workflowSaveFailure(CompanionRPCError(code: "refused", message: "Not from here."), sent: true) as? WorkflowEditError)?.onMac == true)
        #expect(said(CompanionRPCError(code: "not_approver", message: "Only approvers can do that."), sent: true) == "Only approvers can do that.")
        #expect(said(CompanionRPCError(code: "handler_error", message: "TypeError: x"), sent: true) == "Your Mac couldn’t save this. Try again.")
    }
}
