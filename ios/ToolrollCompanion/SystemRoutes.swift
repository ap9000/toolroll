import SwiftUI
import ToolrollCompanionCore

// Where a widget, the Live Activity, a control, Siri or a deep link lands. The tabs only exist once the unlock cover is
// gone, so a route waits behind it. Routes navigate; the one that carries words ("Ask the lead") fills the composer,
// and sending still takes a tap.

extension View {
    /// On the root tabs: picks the tab and fills the Lead composer.
    func systemRoutes(chat: LeadChatModel) -> some View {
        modifier(RootSystemRoutes(chat: chat))
    }

    /// On the Work tab: picks the filter and opens the task.
    func systemInboxRoutes(filter: Binding<WorkFilter>, path: Binding<[Route]>) -> some View {
        modifier(InboxSystemRoutes(filter: filter, path: path))
    }
}

private struct RootSystemRoutes: ViewModifier {
    let chat: LeadChatModel
    private let router = SystemRouter.shared

    func body(content: Content) -> some View {
        content
            .onAppear(perform: handle)
            .onChange(of: router.generation) { _, _ in handle() }
    }

    private func handle() {
        guard router.pending != nil, let latest = router.latest else { return }
        switch latest {
        case .lead:
            guard case .lead(let draft) = router.take({ if case .lead = $0 { return true } else { return false } }) else { return }
            chat.open(.lead)
            chat.tab = .lead
            if let draft, let merged = CompanionLeadDraft.merged(existing: chat.draft, incoming: draft) {
                chat.draft = merged
            }
        case .needsYou, .running, .task:
            chat.tab = .work
        }
    }
}

private struct InboxSystemRoutes: ViewModifier {
    @Binding var filter: WorkFilter
    @Binding var path: [Route]
    private let router = SystemRouter.shared

    func body(content: Content) -> some View {
        content
            .onAppear(perform: handle)
            .onChange(of: router.generation) { _, _ in handle() }
    }

    private func handle() {
        let route = router.take {
            switch $0 {
            case .needsYou, .running, .task: return true
            case .lead: return false
            }
        }
        switch route {
        case .needsYou:
            filter = .needsYou
            path = []
        case .running:
            filter = .running
            path = []
        case .task(let id):
            path = [.task(id)]
        case .lead, .none:
            break
        }
    }
}
