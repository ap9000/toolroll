import Foundation
import SwiftUI
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

#if os(macOS)
import AppKit

@MainActor private final class Typed: ObservableObject {
    let edit: WorkflowEdit
    @Published var draft: WorkflowEdit.Draft
    @Published var open: WorkflowWord?
    init(_ edit: WorkflowEdit, _ draft: WorkflowEdit.Draft) { self.edit = edit; self.draft = draft }
}

private struct TypedSentence: View {
    @ObservedObject var typed: Typed
    var body: some View {
        let step = typed.draft.stages[0]
        WorkflowSentenceView(parts: typed.edit.sentence(of: step, in: typed.draft).parts, step: step.id,
                             words: WorkflowWords(open: $typed.open) { _ in AnyView(Text(verbatim: step["instructions"]?.text ?? "").frame(width: 320, height: 60)) })
            .workflowTaps(nil)
            .frame(width: 400, height: 200)
    }
}

@MainActor @Test func aWordsSettingStaysOpenWhileItIsTyped() async throws {
    let edit = try JSONDecoder().decode(WorkflowEdit.self, from: engineFixture("../workflow-edit"))
    let steps = #"{"name":"Fix","owner":"sam","start":"a","stages":[{"id":"a","kind":"task","title":"Build something","instructions":"{{card.title}}"}]}"#
    let typed = Typed(edit, try JSONDecoder().decode(WorkflowEdit.Draft.self, from: Data(steps.utf8)))
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 200), styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let host = NSHostingView(rootView: TypedSentence(typed: typed))
    window.contentView = host
    window.orderBack(nil)
    defer { window.childWindows?.forEach { $0.close() }; window.close() }
    func popover(turns: Int = 400, _ ready: (NSWindow?) -> Bool) async -> NSWindow? {
        for _ in 0..<turns where !ready(window.childWindows?.first { $0.isVisible }) {
            host.layoutSubtreeIfNeeded()
            try? await Task.sleep(for: .milliseconds(5))
        }
        return window.childWindows?.first { $0.isVisible }
    }
    _ = await popover { _ in host.fittingSize.width > 0 }
    typed.open = WorkflowWord(step: "a", path: "instructions")
    let first = try #require(await popover { $0 != nil })
    // One word, two, a sentence of its own, only a fill-in, nothing at all and back again.
    let shapes = ["F", "Fi", "Fix", "Fix ", "Fix t", "Fix the b", "Fix the bug. Then stop", "", "{{card.title}}", "{{card.title}} F", "fix {{note}}", "A", "Add a line\nand more"]
    for words in shapes {
        typed.draft.stages[0]["instructions"] = .string(words)
        _ = await popover(turns: 20) { $0 !== first }
        #expect(window.childWindows?.first { $0.isVisible } === first && typed.open != nil, "after “\(words)”")
    }
}
#endif
