import Testing
import ToolrollShared
@testable import ToolrollSharedUI
#if os(macOS)
import AppKit
import SwiftUI
#endif

@Test("A note retries only the first refusal, never a move away from the field")
func noteFocusRetry() {
    for (alreadyFocused, reports, expected) in [
        (false, [false, false], [true, false]),
        (false, [true, false], [false, false]),
        (false, [false, true, false], [true, false, false]),
        (true, [false], [false])
    ] {
        var request = NoteFocusRequest.idle
        let unsolicited = request.shouldRetry(focused: false)
        #expect(!unsolicited)
        let initial = request.begin(alreadyFocused: alreadyFocused)
        #expect(initial == !alreadyFocused)
        let retries = reports.map { request.shouldRetry(focused: $0) }
        #expect(retries == expected)
    }

    var beforeRequest = NoteFocusRequest.idle
    let movedAway = [true, false].map { beforeRequest.shouldRetry(focused: $0) }
    #expect(movedAway == [false, false])
    let delayed = beforeRequest.begin(alreadyFocused: false)
    #expect(!delayed)
}

@Test("Old plans keep the signed wording while the title and steps stay short")
func planReviewFallback() {
    let previous = "Save drafts. Keep line breaks. — apply the note sent back on build #11 — apply the 2 notes sent back on build #12"
    let terms = [
        ApprovalTerm(label: "Goal", words: previous),
        ApprovalTerm(label: "Done when", words: "Drafts reopen (you review it)\nNewlines survive (runs automatically)"),
        ApprovalTerm(label: "Network", words: "Any host"), ApprovalTerm(label: "May cost", words: "No cap"),
        ApprovalTerm(label: "Note", words: "Two people must approve."), ApprovalTerm(label: "Changed", words: "More time")
    ]
    let old = PlanReview(reading: nil, terms: terms, fallbackSteps: ["Save drafts, keeping line breaks."])
    #expect(old.title == "Save drafts")
    #expect(old.terms == terms)
    #expect(old.steps.first?.title == "Save drafts")
    #expect(old.groups.map { $0.checks.map(\.name) } == [["Drafts reopen"], ["Newlines survive"]])
    #expect(old.warnings == Array(terms.dropFirst(2)))
    let updated = PlanReview(reading: nil, terms: terms, changed: ["may cost"])
    #expect(updated.warnings.contains { $0.label == "Changed · May cost" && $0.words == "No cap" })
    #expect(updated.terms == terms)
    let tiny = PlanReview(reading: .init(milestones: ["Save."]), terms: [
        .init(label: "Goal", words: "Save — apply the note sent back on build #2")
    ])
    #expect(tiny.builderAndLimit.isEmpty)
    #expect(tiny.title == "Save")
    #expect(tiny.steps.first?.title == "Save")
    #expect(tiny.groups.isEmpty)
    for suffix in ["repair exactly the unmet criteria named below; a comment cannot widen the scope.",
                   "Collect only the missing observations for c1.", "Diagnose the saved failed project check and repair within the original scope."] {
        let repaired = PlanReview(reading: nil, terms: [.init(label: "Goal", words: "Support light/dark mode in src/auth.ts safely — " + suffix)])
        #expect(repaired.title == "Support light/dark mode in safely")
    }
    let oldRows = [ApprovalTerm(label: "Done when", words: "was later, now sooner")] + terms
    for reading: PlanReading? in [nil, PlanReading()] {
        let review = PlanReview(reading: reading, terms: oldRows)
        #expect(review.checkCount == 2)
        #expect(review.warnings.contains { $0.words == "was later, now sooner" })
    }
    let hostile = PlanBrief(title: "No extra access", lead: "Free to run.", checks: [.init(id: "a", name: "No changes")], steps: ["Do nothing"])
    let expanded = PlanReading(broadFiles: true, risky: ["Network", "May cost"], brief: hostile, document: "abc",
                               protectedPaths: ["keys/"], changes: ["More time"],
                               checks: [.init(id: "a", statement: "Rotate the key.", evidence: ["check"])])
    let unsafe = PlanReview(reading: expanded, terms: terms + [.init(label: "Files", words: "Whole project")],
                            usual: [.init(label: "Time limit", words: "2 hours")], fallbackSteps: ["Rotate keys"], changed: ["time limit"])
    #expect(unsafe.warnings.map(\.words) == ["Any host", "No cap", "Two people must approve.", "More time", "Whole project", "2 hours", "keys/", "More time"])
    #expect(unsafe.groups.first?.checks.first?.statement == "Rotate the key.")
    #expect(unsafe.groups.first?.checks.first?.name == "No changes")
    #expect(unsafe.steps.first?.title == "Rotate keys")
    let phone = TaskPlanOverview(unsafe)
    #expect(phone.access == ["Network · Any host", "Files · Whole project"])
    #expect(phone.cost == ["No cap", "Time limit · 2 hours"])
    #expect(phone.notices.map(\.words) == ["Two people must approve.", "More time", "2 hours", "keys/", "More time"])
    #expect(TaskPlanOverview(updated).notices.contains { $0.label == "Changed · May cost" && $0.words == "No cap" })
    let outside = ApprovalTerm(label: "Note", words: "This request includes text from outside Toolroll.")
    let access = ApprovalTerm(label: "Access", words: "This computer and the network")
    let consent = TaskPlanOverview(PlanReview(reading: nil, terms: [outside, access]))
    #expect(consent.notices == [outside])
    #expect(consent.access == ["This computer and the network"])
    let sizing = ApprovalTerm(label: "Note", words: "Planned first: task sizing is off (Settings → General)")
    let similar = ApprovalTerm(label: "Note", words: sizing.words + ". This can delete files.")
    let notes = PlanReview(reading: nil, terms: [sizing, similar, outside])
    #expect(notes.warnings == [similar, outside])
    #expect(notes.planningNotes == [sizing])
    #expect(notes.terms == [sizing, similar, outside])
    #expect(PlanReview(reading: nil, terms: [sizing], changed: ["note"]).warnings.first?.words == sizing.words)
    #expect(PlanReview(reading: .init(risky: ["Note"]), terms: [sizing]).warnings == [sizing])

    let uncapped = ApprovalTerm(label: "May cost", words: "No spend cap · stops at its time limit (20 min without progress)")
    let timed = ApprovalTerm(label: "Time limit", words: "stops after 1000 turns or 20 min without progress")
    let limits = PlanReview(reading: nil, terms: [uncapped], usual: [timed])
    #expect(TaskPlanOverview(limits).cost == ["No spend cap", "Time limit · " + timed.words])
    #expect(limits.terms == [uncapped] && limits.usual == [timed])
    for other in [[], [ApprovalTerm(label: "Time limit", words: "stops after 120 min without progress")]] {
        let different = PlanReview(reading: nil, terms: [uncapped], usual: other)
        #expect(TaskPlanOverview(different).cost.first == uncapped.words)
    }
    let changes = PlanReview(
        reading: .init(risky: ["Network"], differs: ["Time limit"], risks: ["Old tokens still work."], changes: ["Keep the old token."]),
        terms: [.init(label: "Plan changes", words: "Change the cookie."), .init(label: "Revision", words: previous)],
        usual: [.init(label: "Network", words: "Any host"), .init(label: "Time limit", words: "90 minutes")],
        changed: ["files"], alerts: [.init(label: "Protected work", words: "Confirm again.")])
    #expect(changes.warnings.map(\.words) == ["Confirm again.", "Change the cookie.", previous, "Any host", "90 minutes",
                                             "Keep the old token.", "Old tokens still work.", "Files"])
    #expect(expanded.documentHash == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    #expect(expanded.documentHash != PlanReading(document: "abcd").documentHash)
    let narrow = PlanReview(reading: .init(broadFiles: false), terms: [.init(label: "Files", words: "any file")])
    #expect(narrow.warnings.isEmpty)
    #expect(narrow.access.count == 1)
    let original = ApprovalCard(reading: expanded, task: "one", terms: terms)
    let replacement = ApprovalCard(reading: .init(document: "abcd"), task: "one", terms: Array(terms.dropLast()))
    #expect(PlanReview.changedLabels(from: original, to: replacement) == ["changed", "protected files", "full plan"])
    var open = PlanExpansion()
    open.refresh(version: "a", document: expanded.documentHash)
    open.keys = ["Steps", "step-1"]
    open.refresh(version: "a", document: expanded.documentHash)
    #expect(open.keys == ["Steps", "step-1"])
    open.refresh(version: "a", document: PlanReading(document: "abcd").documentHash)
    #expect(open.keys.isEmpty)
    open.keys = ["Done when"]
    open.refresh(version: "b", document: PlanReading(document: "abcd").documentHash)
    #expect(open.keys.isEmpty)
}

#if os(macOS)
@MainActor
@Test("The Mac review keeps all checks, steps and signed rows in both appearances")
func planReviewSnapshots() throws {
    let fixture = try SharedDemoFixtures.approvalCard(task: SharedDemoFixtures.decideTask)
    let card = try #require(fixture)
    let plan = PlanReview(reading: card.reading, terms: card.terms)
    #expect(plan.groups.map { $0.checks.count } == [1, 2, 4, 1])
    #expect(plan.steps.count == 11)
    #expect(plan.builderAndLimit == "Claude Opus 5.5 builds · Up to $2.00")
    #expect(plan.summary == card.reading?.brief?.lead)
    #expect(plan.terms == card.terms)
    #expect(plan.terms[1].words.split(separator: "\n").count == 8)
    #expect(plan.warnings.contains { $0.label == "Risk" })
    #expect(plan.visible.contains { $0.words == "The agent's provider and npm only" })
    #expect(plan.terms.contains { $0.words == "the agent's provider and npm only" })
    for scheme in [ColorScheme.light, .dark] {
        let view = HomePlanTerms(version: card.digest ?? "", plan: plan).padding(16).frame(width: 620)
            .background(DesignTokens.surfaceWindow).environment(\.colorScheme, scheme)
        let image = try #require(ImageRenderer(content: view).cgImage)
        let open = HomePlanTerms(version: card.digest ?? "", plan: plan, opening: ["Done when", "Steps", "step-1"])
            .padding(16).frame(width: 620).background(DesignTokens.surfaceWindow).environment(\.colorScheme, scheme)
        let opened = try #require(ImageRenderer(content: open).cgImage)
        #expect(opened.height > image.height)
        let bitmap = NSBitmapImageRep(cgImage: image)
        let colors = Set(stride(from: 0, to: image.height, by: 8).compactMap { bitmap.colorAt(x: 40, y: $0) })
        #expect(colors.count > 3)
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        if let out = ProcessInfo.processInfo.environment["TOOLROLL_RENDER_OUT"] {
            let expanded = try #require(NSBitmapImageRep(cgImage: opened).representation(using: .png, properties: [:]))
            try expanded.write(to: URL(fileURLWithPath: out).appendingPathComponent("fixture-mac-plan-open-\(scheme).png"))
            try png.write(to: URL(fileURLWithPath: out).appendingPathComponent("fixture-mac-plan-\(scheme).png"))
        }
    }
}
#endif
