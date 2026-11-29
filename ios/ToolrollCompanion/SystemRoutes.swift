import SwiftUI
import UIKit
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
    @Bindable private var router = SystemRouter.shared

    func body(content: Content) -> some View {
        content
            .onAppear(perform: handle)
            .onChange(of: router.generation) { _, _ in handle() }
            .alert("Your draft is too long to add this", isPresented: Binding(
                get: { !router.held.isEmpty },
                set: { if !$0, !router.held.isEmpty { router.held.removeFirst() } }
            ), presenting: router.held.first) { text in
                Button("Replace draft") { chat.draft = text }
                Button("Copy") { UIPasteboard.general.string = text }
                Button("Discard", role: .destructive) {}
            } message: { text in
                Text("Siri or Shortcuts asked to add this to the Lead tab, but with your unsent draft it's over \(CompanionLeadDraft.maxCharacters) characters. Nothing was sent.\n\n\(text)")
            }
    }

    private func handle() {
        guard !router.pending.isEmpty, let latest = router.latest else { return }
        let drafts = router.take { if case .lead = $0 { return true } else { return false } }
        if !drafts.isEmpty {
            chat.open(.lead)
            chat.tab = .lead
            for case .lead(let draft?) in drafts {
                switch CompanionLeadDraft.apply(existing: chat.draft, incoming: draft) {
                case .filled(let text): chat.draft = text
                case .held(let text):
                    if !router.held.add(text) {
                        chat.notice = "A message from Siri or Shortcuts didn't fit with your draft and couldn't be kept: too many are waiting."
                    }
                }
            }
        }
        switch latest {
        case .lead: chat.tab = .lead
        case .needsYou, .running, .task: chat.tab = .work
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
        // Several may have queued behind the cover: the last one decides where the Work tab ends up.
        let route = router.take {
            switch $0 {
            case .needsYou, .running, .task: return true
            case .lead: return false
            }
        }.last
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
