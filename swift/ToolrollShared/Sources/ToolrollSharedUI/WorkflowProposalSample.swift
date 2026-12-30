import SwiftUI
import ToolrollShared

public struct WorkflowProposalSample: View {
    private let status: ProposalStatus
    private let offline: Bool
    @State private var demo: DemoProposal
    private let onConfirm: (WorkflowInput) -> Void

    public init(state: String = "draft", onConfirm: @escaping (WorkflowInput) -> Void = { _ in }) {
        _demo = State(initialValue: DemoProposal(state: state))
        offline = state == "offline"
        status = switch state {
        case "waiting": .waitingForPasskey
        case "approved": .approvedElsewhere
        case "expired": .expired
        case "replaced": .replaced
        case "refused": .refused("Crew chat is unavailable. Send again with Drafted workflow.")
        default: .pending
        }
        self.onConfirm = onConfirm
    }

    public var body: some View {
        ScrollView {
            WorkflowProposalCard(proposal: DemoProposal.id, title: DemoProposal.title, draft: demo.summary,
                offline: offline, status: status, preview: { demo.preview($0) },
                confirm: { input, _ in
                    onConfirm(input)
                    return demo.confirm(input)
                }, openWorkflowSteps: { _ in }, refresh: {})
                .padding(DesignTokens.spaceLg)
        }.background(DesignTokens.surfaceWindow)
    }
}
