import Foundation
import Testing
@testable import ToolrollShared

@Suite("StepPresentation")
struct StepPresentationTests {
    private func makeStep(
        id: String,
        tool: String = "command",
        target: String?,
        why: String? = nil,
        startedAt: String = "2027-01-01T00:00:00Z",
        endedAt: String? = "2027-01-01T00:00:02Z",
        ok: Bool? = true,
        working: Bool = false
    ) -> TaskChatSteps.Step {
        TaskChatSteps.Step(
            id: id,
            tool: tool,
            target: target,
            webSearch: false,
            why: why,
            startedAt: startedAt,
            endedAt: endedAt,
            ok: ok,
            working: working
        )
    }

    @Test("parses compound cat and sed -n commands into Read file chips with line ranges")
    func parsesCompoundFileReads() {
        let group = TaskChatSteps(
            id: "g1",
            run: 1,
            steps: [
                makeStep(
                    id: "s1",
                    target: "cat docs/art/style-bible.md docs/art/art-direction.md && sed -n '1,240p' src/ui/CombatScreen.tsx && sed -n '1,220p' src/ui/MapScreen.tsx",
                    why: "Close the missing proof from build 31"
                ),
            ]
        )

        let other = TaskChatSteps(id: group.id, run: 1, steps: [makeStep(id: "s1", target: group.steps[0].target, why: "Other workspace")])
        _ = other.presented()
        let presented = group.presented()
        #expect(presented.items.first?.why != "Other workspace")
        #expect(presented.items.count == 1)
        let item = presented.items[0]
        #expect(item.kind == .read)
        #expect(item.verb == "Read")
        #expect(item.files.map(\.name) == ["style-bible.md", "art-direction.md", "CombatScreen.tsx", "MapScreen.tsx"])
        #expect(item.files[2].lineRange == "1–240")
        #expect(item.files[3].lineRange == "1–220")
        #expect(item.rawCommand != nil)
        #expect(presented.headerTitle == "Read 4 files")
    }

    @Test("deduplicates repeated step why notes across a group")
    func deduplicatesRepeatedWhy() {
        let shared = "Close the missing proof from build 31"
        let group = TaskChatSteps(
            id: "g2",
            run: 1,
            steps: [
                makeStep(id: "s1", target: "python3 - <<'PY'\nprint('hi')\nPY", why: shared),
                makeStep(id: "s2", target: "npm ci --no-audit --no-fund && npm ci --prefix evidence/browser --no-audit --no-fund && npm run build > evidence/revision-baseline-build.txt 2>&1", why: shared),
                makeStep(id: "s3", target: "cat src/state/store.ts src/ui/App.tsx && sed -n '240,400p' src/ui/CombatScreen.tsx && cat src/ui/styles.css", why: shared),
                makeStep(id: "s4", target: "rg --files -g 'AGENTS.md' -g 'PRODUCT.md' 2>/dev/null; git diff --stat 829724b -- src docs; cat .gitignore", why: shared),
            ]
        )

        let presented = group.presented()
        #expect(presented.sharedWhy == shared)
        #expect(presented.items.allSatisfy { $0.why == nil })

        #expect(presented.items[0].kind == .command)
        #expect(presented.items[0].badges == ["python3 script"])

        #expect(presented.items[1].kind == .build)
        #expect(presented.items[1].badges.contains("npm ci"))
        #expect(presented.items[1].badges.contains("npm run build"))

        #expect(presented.items[2].kind == .read)
        #expect(presented.items[2].files.map(\.name) == ["store.ts", "App.tsx", "CombatScreen.tsx", "styles.css"])
        #expect(presented.items[2].files[2].lineRange == "240–400")

        #expect(presented.items[3].kind == .search)
        #expect(presented.items[3].badges.contains("rg --files"))
        #expect(presented.items[3].badges.contains("git diff --stat"))
        #expect(presented.items[3].files.map(\.name).contains("AGENTS.md"))
        #expect(presented.items[3].files.map(\.name).contains(".gitignore"))
    }

    @Test("keeps distinct why notes when steps have different reasons")
    func keepsDistinctWhyNotes() {
        let group = TaskChatSteps(
            id: "g3",
            run: 1,
            steps: [
                makeStep(id: "s1", tool: "read", target: "src/app.ts", why: "Inspect router"),
                makeStep(id: "s2", tool: "edit", target: "src/app.ts", why: "Inspect router"),
                makeStep(id: "s3", tool: "command", target: "npx vitest run src/app.test.ts", why: "Verify fix"),
            ]
        )

        let presented = group.presented()
        #expect(presented.sharedWhy == nil)
        #expect(presented.items[0].why == "Inspect router")
        #expect(presented.items[1].why == nil)
        #expect(presented.items[2].why == "Verify fix")
        #expect(presented.items[2].kind == .test)
        #expect(presented.items[2].verb == "Tested")
    }

    @Test("collapsedHeader skips full step parsing for large groups and preserves preview files")
    func collapsedHeaderLargeGroupSkipsFullParse() {
        let steps = (0..<30).map { index in
            makeStep(
                id: "s\(index)",
                target: index == 0 ? "cat src/App.tsx src/Store.ts src/Theme.css" : "echo step-\(index)"
            )
        }
        let group = TaskChatSteps(id: "g-big", run: 4, steps: steps)
        let header = group.collapsedHeader()
        #expect(header.headerTitle == group.words)
        #expect(header.previewFiles.map(\.name) == ["App.tsx", "Store.ts", "Theme.css"])
        #expect(!header.isSingleSimple)
    }

    @Test("step-ID expansion tracking survives earlier steps joining a group")
    func expansionSurvivesPrependedSteps() {
        var openIDs: Set<String> = []
        let initial = TaskChatSteps(id: "s2", run: 1, steps: [
            makeStep(id: "s2", target: "cat src/App.tsx"),
            makeStep(id: "s3", target: "npm test"),
        ])
        openIDs.insert(initial.id)
        if let last = initial.steps.last { openIDs.insert(last.id) }

        let prepended = TaskChatSteps(id: "s1", run: 1, steps: [
            makeStep(id: "s1", target: "git status"),
            makeStep(id: "s2", target: "cat src/App.tsx"),
            makeStep(id: "s3", target: "npm test"),
        ])
        let stillOpen = openIDs.contains(prepended.id) || prepended.steps.contains { openIDs.contains($0.id) }
        #expect(stillOpen)
        openIDs.subtract(prepended.steps.map(\.id) + [prepended.id])
        #expect(openIDs.isEmpty)
    }
}
