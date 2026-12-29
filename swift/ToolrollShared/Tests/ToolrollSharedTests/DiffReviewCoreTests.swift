import Foundation
import Testing
@testable import ToolrollShared

@Test("Feedback fits the trimmed UTF-16 note sent to the server", arguments: [
    (" \n\t", 0, false),
    ("\u{FEFF}" + String(repeating: "🌱", count: 250) + " ", 500, true),
    (String(repeating: "🌱", count: 250) + "\u{0085}", 501, true),
    ("\u{FEFF}" + String(repeating: "🌱", count: 2_000) + " ", 4_000, true),
    (String(repeating: "a", count: 3_999) + "🌱", 4_001, false),
    (String(repeating: "e\u{301}", count: 2_000), 4_000, true)
])
func feedbackBoundary(draft: String, units: Int, allowed: Bool) {
    let feedback = FeedbackNote(draft)
    #expect(feedback.count == units)
    #expect(feedback.text.utf16.count == units)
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
