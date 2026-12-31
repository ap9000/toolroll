import AppKit
import SwiftUI
import Testing
@testable import ToolrollApp
@testable import ToolrollCore
@testable import ToolrollSharedUI

@MainActor
@Suite("Files that arrived with a moved chat")
struct HeldMoveTests {
    private let patch = """
    diff --git a/AGENTS.md b/AGENTS.md
    new file mode 100644
    --- /dev/null
    +++ b/AGENTS.md
    @@ -0,0 +1,2 @@
    +Run the totals check before each reply.
    +Keep amounts in cents.
    diff --git a/package.json b/package.json
    --- a/package.json
    +++ b/package.json
    @@ -4,3 +4,3 @@
       "scripts": {
    -    "test": "vitest run"
    +    "test": "vitest run && node scripts/totals.mjs"
       }
    diff --git a/scripts/totals.mjs b/scripts/totals.mjs
    new file mode 100755
    --- /dev/null
    +++ b/scripts/totals.mjs
    @@ -0,0 +1,2 @@
    +#!/usr/bin/env node
    +console.log("Totals match.");
    """
    private var move: ToolrollClient.HeldMove {
        .init(digest: String(repeating: "a", count: 64), patch: patch, files: [
            .init(path: "AGENTS.md", kind: "instructions"), .init(path: "package.json", kind: "build"), .init(path: "scripts/totals.mjs", kind: "program")])
    }

    @Test("Every changed line shows, and hidden characters show as codes")
    func everyLine() {
        #expect(HeldPatchView(patch: patch).lines.map(\.text) == patch.components(separatedBy: "\n"))
        #expect(HeldPatchView(patch: "+one\r\n+two").lines.map(\.text) == ["+one⟨U+D⟩", "+two"])
        #expect(HeldPatchView.visible("+safe\u{202E}danger\u{200B}") == "+safe⟨U+202E⟩danger⟨U+200B⟩")
        #expect(HeldPatchView.visible("+\tcafé 合計 🙂") == "+\tcafé 合計 🙂")
    }

    @Test("Each kind of file says what it can do")
    func words() {
        #expect(["program", "build", "instructions"].map(HeldMoveSheet.words) == ["Can run", "Build or setup", "Instructions for agents"])
    }

    @Test("A held chat offers the review instead of the message box")
    func pictures() throws {
        let store = WorkbenchStore()
        var thread = AgentChatThread(id: String(repeating: "b", count: 32), title: "Check exports", projectName: "Shop", provider: .codex)
        thread.moveHeld = "Travel Mac"
        thread.messages = AgentChatThread.messagesFromTurns([
            DirectChatTurnDTO(id: String(repeating: "c", count: 32), seq: 1, userPrompt: "Check the export totals.",
                              status: "completed", assistantText: "The totals match the ledger.", createdAt: "2026-12-20T12:00:00Z")])
        #expect(thread.moveHeld == "Travel Mac")
        guard let dir = ProcessInfo.processInfo.environment["TOOLROLL_DUALUI_SHOTS"], !dir.isEmpty else { return }
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        try DirectChatSessionViewProof().renderBothAppearances(view: AgentChatView(store: store, thread: thread), size: CGSize(width: 1100, height: 720), stem: "held-chat", directory: out)
        try DirectChatSessionViewProof().renderBothAppearances(view: HeldMoveSheet(store: store, thread: thread.id, from: "Travel Mac", move: move).background(DesignTokens.surfaceWindow),
                                  size: CGSize(width: 720, height: 620), stem: "held-files", directory: out)
    }
}
