import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

struct CrewRecipientLine: View {
    let crew: CrewChatModel
    let box: CrewBox

    var body: some View {
        CrewTo(crew).environment(\.providerMark) { id, size in AnyView(ProviderBrandGlyph(provider: id, size: size)) }
        if let note = box.note {
            Text(verbatim: note).font(.callout).foregroundStyle(ToolrollPalette.muted)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("crew.to.note")
        }
    }
}

struct CrewDraftFollow: ViewModifier {
    let crew: CrewChatModel
    @Binding var text: String
    let focus: () -> Void

    func body(content: Content) -> some View {
        content
            .onChange(of: crew.chosen) { _, _ in focus() }
            .onChange(of: crew.told) { _, told in
                if let told, told.text == text.trimmingCharacters(in: .whitespacesAndNewlines) { text = "" }
            }
            .onChange(of: text, initial: true) { _, words in crew.typed(words) }
    }
}

extension CrewChatModel {
    func send(_ box: CrewBox, setup: SendSetup?, draft: Binding<ComposerDraft>, store: WorkbenchStore, project: String? = nil, onSent: (() -> Void)? = nil) {
        guard box.sends else { return }
        if let agent = box.agent {
            let words = draft.wrappedValue.text
            guard !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            Task { await tell(agent, words) }
            return
        }
        store.submitLeadDraft(draft, project: project, setup: setup, crew: box.crew) { [weak self] in
            self?.sentToCrew()
            onSent?()
        }
    }
}
