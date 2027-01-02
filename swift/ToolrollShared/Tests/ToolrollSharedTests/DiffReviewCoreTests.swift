import Foundation
import Testing
@testable import ToolrollShared

@Test("Feedback fits the trimmed UTF-16 note sent to the server", arguments: [
    (" \n\t", 0, false),
    (String(repeating: "a", count: 3_599), 3_599, true),
    (String(repeating: "🌱", count: 1_800), 3_600, true),
    ("\u{FEFF}" + String(repeating: "🌱", count: 250) + " ", 500, true),
    (String(repeating: "🌱", count: 250) + "\u{0085}", 501, true),
    ("\u{FEFF}" + String(repeating: "🌱", count: 2_000) + " ", 4_000, true),
    (String(repeating: "a", count: 3_999) + "🌱", 4_001, false),
    (String(repeating: "e\u{301}", count: 2_000), 4_000, true)
] as [(String, Int, Bool)])
func feedbackBoundary(draft: String, units: Int, allowed: Bool) {
    let feedback = FeedbackNote(draft)
    #expect(feedback.count == units)
    #expect(feedback.text.utf16.count == units)
    #expect((feedback.status != nil) == (units >= 3_600))
    if units > 4_000 { #expect(feedback.status?.contains(FeedbackNote.limit.formatted()) == true) }
    #expect(feedback.canSend == allowed)
    #expect(feedback.fitsDecline == (units <= 500))
    #expect(feedback.tooLong == (units > 4_000))
}

@Test("DiffReviewEngine parses unified git diff and formats inline comment batch")
func diffReviewEngineUnifiedParse() {
    let patch = """
    diff --git a/src/auth.ts b/src/auth.ts
    --- a/src/auth.ts
    +++ b/src/auth.ts
    @@ -10,3 +10,4 @@ export function refresh() {
     const now = Date.now();
    -return oldToken();
    +if (!token) return null;
    +return renew(token, now);
    """
    let files = DiffReviewEngine.parseUnifiedDiff(patch)
    #expect(files.count == 1)
    #expect(files[0].path == "src/auth.ts")
    #expect(files[0].added == 2)
    #expect(files[0].removed == 1)
    let snippet = DiffReviewEngine.extractSnippet(from: files[0].hunks[0].lines, startLine: 11, endLine: 12)
    #expect(snippet?.contains("renew") == true)
    let comment = InlineDiffComment(path: "src/auth.ts", line: 12, endLine: 11, snippet: snippet, text: "Check expiry")
    #expect(comment.lineRangeLabel == "11-12")
    let prompt = DiffReviewEngine.formatBatchPrompt(comments: [comment])
    #expect(prompt.contains("src/auth.ts:11-12"))

    let lines = files[0].hunks[0].lines
    let removed = DiffReviewEngine.messageQuote(path: files[0].path, range: 11...11, old: true, lines: lines)
    let added = DiffReviewEngine.messageQuote(path: files[0].path, range: 11...11, old: false, lines: lines)
    let batch = DiffReviewEngine.formatBatchPrompt(comments: [
        InlineDiffComment(path: files[0].path, line: 11, snippet: removed, text: "Keep this.", old: true, scope: .branch, patch: patch),
        InlineDiffComment(path: files[0].path, line: 11, snippet: added, text: "Explain this.", scope: .branch, patch: "later")
    ]) { $0.patch != "later" }
    #expect(batch.contains("The diff changed since this comment.\nsrc/auth.ts:11 (old)\n```\nreturn oldToken();\n```\nKeep this."))
    #expect(batch.contains("\n\nsrc/auth.ts:11\n```\nif (!token) return null;\n```\nExplain this."))
}

@Test("DiffReviewLayout folds unchanged runs, SyntaxHighlighter tracks block comments, and DiffWords pairs edits")
func diffLayoutSyntaxWordsAndCompanionText() {
    var ts = SyntaxHighlighter(language: .of(path: "web/app.tsx"))
    _ = ts.tokens("const x = 1 /* open")
    #expect(ts.inBlockComment)
    _ = ts.tokens("close */ return 'ok'")
    #expect(!ts.inBlockComment)

    let highlights = DiffWords.highlights([
        DiffLine(kind: .deletion, text: "  return price * 1;", oldLine: 2, newLine: nil),
        DiffLine(kind: .addition, text: "  return price * taxRate;", oldLine: nil, newLine: 2),
    ])
    #expect(highlights[0] != nil && highlights[1] != nil)

    let context = (0..<12).map { DiffLine(kind: .context, text: "ctx \($0)", oldLine: 10 + $0, newLine: 10 + $0) }
    let body = ResultDiffFileBody(file: 0, path: "a.ts", hunks: [DiffHunk(header: "@@ -10,12 +10,12 @@", lines: context)], lineCount: 30)
    let rows = DiffReviewLayout.rows(body: body, complete: true)
    #expect(rows.contains { if case .fold = $0 { return true } else { return false } })

    let md = CompanionText.inlineMarkdown("Run `npm test` and [click](https://evil.example)")
    #expect(md.runs.allSatisfy { $0.link == nil && $0.imageURL == nil })
    #expect(String(md.characters) == "Run npm test and click")
}

@Test("A deleted line and its replacement have distinct quotes")
func quoteSides() {
    let lines = [DiffLine(kind: "-", text: "```", oldLine: 3), DiffLine(kind: "+", text: "new", newLine: 3)]
    #expect(DiffReviewEngine.messageQuote(path: "a", range: 3...3, old: true, lines: lines) == "a:3 (old)\n````\n```\n````\n")
    #expect(DiffReviewEngine.messageQuote(path: "a", range: 3...4, old: false, lines: lines) == nil)
}

@Test func replyFilePaths() {
    #expect(DiffReviewEngine.mentions("src/a.swift", in: "See `src/a.swift:3`."))
    #expect(!DiffReviewEngine.mentions("a.swift", in: "See src/a.swift."))
    #expect(!DiffReviewEngine.mentions("src/a.swift", in: "See src/a.swift.old"))
}

@Test("Long insertions preserve later pairings and UTF-16 word ranges")
func diffWordsAcrossInsertions() {
    let before = ["🍎 total = old", "return first", "a + x + b"]
    let after = ["🍎 total = updated", "return second", "a + y + b"]
    let inserted = (0..<20).map { DiffLine(kind: .addition, text: "unrelated\($0)") }
    let lines = before.map { DiffLine(kind: .deletion, text: $0) } + inserted
        + after.map { DiffLine(kind: .addition, text: $0) }
    let highlights = DiffWords.highlights(lines)
    #expect(highlights == [0: [11..<14], 1: [7..<12], 2: [4..<5], 23: [11..<18], 24: [7..<13], 25: [4..<5]])
    #expect(DiffWords.compare(removed: "x", added: "x plus many more characters") == nil)
    let decomposed = "e\u{301}e\u{301}e\u{301}e\u{301}e\u{301}e\u{301}"
    let equivalent = DiffWords.compare(removed: decomposed + " abcdefghijk", added: "éééééé!")
    #expect(equivalent == DiffWords.Pair(removed: [12..<24], added: [6..<7]))
}

@Test("DiffReviewLayout tracks one-sided block comments across context and folded runs")
func diffReviewLayoutBlockCommentTracking() async {
    var lines: [DiffLine] = [
        DiffLine(kind: .deletion, text: "/* old-only comment", oldLine: 1, newLine: nil),
        DiffLine(kind: .addition, text: "let active = true", oldLine: nil, newLine: 1),
    ]
    for i in 0..<12 {
        let text = i == 5 ? "close old */ let middle = \(i)" : "let middle\(i) = \(i)"
        lines.append(DiffLine(kind: .context, text: text, oldLine: 2 + i, newLine: 2 + i))
    }
    lines.append(DiffLine(kind: .deletion, text: "let afterOld = 1", oldLine: 14, newLine: nil))
    lines.append(DiffLine(kind: .addition, text: "let afterNew = 2", oldLine: nil, newLine: 14))

    let body = ResultDiffFileBody(
        file: 0,
        path: "App.swift",
        hunks: [DiffHunk(header: "@@ -1,14 +1,14 @@", lines: lines)],
        lineCount: 14
    )
    let rows = DiffReviewLayout.rows(body: body, complete: true)
    #expect(rows.contains { if case .fold = $0 { return true } else { return false } })
    let afterOld = rows.compactMap { row -> DiffRowLine? in
        if case .line(let line) = row, line.text == "let afterOld = 1" { return line }
        return nil
    }.first
    #expect(afterOld?.tokens.first?.kind == .keyword)

    let first = DiffHunk(header: "@@ -1,1 +1,1 @@ top", lines: Array(lines.prefix(2)))
    let tail = DiffHunk(header: "@@ -2,13 +2,13 @@", lines: Array(lines.dropFirst(2).prefix(4)))
    let partial = DiffReviewLayout.Input(body: .init(file: 0, path: body.path, hunks: [first, tail]), complete: false)
    let initial = await partial.prepare()
    #expect(initial.revision == partial.id)
    let appended = DiffHunk(header: tail.header, lines: Array(lines.dropFirst(2)) + [
        DiffLine(kind: .addition, text: "\tlet name = \"A much wider line 🙂\"", newLine: 15)
    ])
    let final = ResultDiffFileBody(file: 0, path: body.path, hunks: [first, appended])
    let input = DiffReviewLayout.Input(body: final, complete: true)
    let prepared = await input.prepare(reusing: initial)
    #expect(prepared.revision != initial.revision)
    #expect(prepared.rows == DiffReviewLayout.rows(body: final, complete: true))
    #expect(prepared.widest == "    let name = \"A much wider line 🙂\"".count)
    let open = DiffReviewLayout.Input(body: final, complete: true, unfolded: ["f:1:0"], known: [16: "tail"])
    let expanded = await open.prepare(reusing: prepared)
    #expect(expanded.rows == DiffReviewLayout.rows(body: final, complete: true, unfolded: ["f:1:0"], known: [16: "tail"]))
    #expect(expanded.widest == prepared.widest)
}

@Test("Side-by-side layout pairs edits, targetLine isolates old vs new sides, and find/hunk helpers locate rows")
func sideBySideAndSideMatching() {
    let lines = [
        DiffLine(kind: .context, text: "let base = 1", oldLine: 9, newLine: 9),
        DiffLine(kind: .deletion, text: "return oldTotal", oldLine: 10, newLine: nil),
        DiffLine(kind: .deletion, text: "let extra = 2", oldLine: 11, newLine: nil),
        DiffLine(kind: .addition, text: "return newTotal", oldLine: nil, newLine: 10),
        DiffLine(kind: .context, text: "print(done)", oldLine: 12, newLine: 11),
    ]
    let body = ResultDiffFileBody(file: 0, path: "Sources/Price.swift", hunks: [
        DiffHunk(header: "@@ -9,4 +9,3 @@ func compute()", lines: lines)
    ])
    let unified = DiffReviewLayout.rows(body: body, complete: false)
    let rowLines = unified.compactMap { row -> DiffRowLine? in
        if case .line(let l) = row { return l }
        return nil
    }
    let deleted10 = rowLines.first { $0.kind == .deletion && $0.oldLine == 10 }!
    let added10 = rowLines.first { $0.kind == .addition && $0.newLine == 10 }!
    let context12 = rowLines.first { $0.kind == .context && $0.oldLine == 12 }!
    #expect(deleted10.targetLine(forOldSide: true) == 10)
    #expect(deleted10.targetLine(forOldSide: false) == nil)
    #expect(added10.targetLine(forOldSide: true) == nil)
    #expect(added10.targetLine(forOldSide: false) == 10)
    #expect(context12.targetLine(forOldSide: true) == 12)
    #expect(context12.targetLine(forOldSide: false) == 11)

    let sbs = DiffReviewLayout.sideBySideRows(from: unified)
    let pairs = sbs.compactMap { row -> (DiffRowLine?, DiffRowLine?)? in
        if case .pair(_, let l, let r) = row { return (l, r) }
        return nil
    }
    #expect(pairs.count == 4)
    #expect(pairs[0].0?.text == "let base = 1" && pairs[0].1?.text == "let base = 1")
    #expect(pairs[1].0?.text == "return oldTotal" && pairs[1].1?.text == "return newTotal")
    #expect(pairs[2].0?.text == "let extra = 2" && pairs[2].1 == nil)
    #expect(pairs[3].0?.text == "print(done)" && pairs[3].1?.text == "print(done)")

    #expect(DiffReviewLayout.matchingRowIDs(in: unified, query: "total").count == 2)
    #expect(DiffReviewLayout.matchingRowIDs(in: sbs, query: "total").count == 1)
    #expect(DiffReviewLayout.hunkAnchorIDs(in: unified).count == 1)
    #expect(DiffReviewLayout.hunkAnchorIDs(in: sbs).count == 1)
}
