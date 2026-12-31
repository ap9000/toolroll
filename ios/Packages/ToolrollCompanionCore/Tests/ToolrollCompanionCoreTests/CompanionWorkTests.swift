import Foundation
import Testing
@testable import ToolrollCompanionCore

@Test("Decision-card RPC models preserve task, note and receipt")
func decisionCardRPCModels() throws {
    let question = try JSONDecoder().decode(AgentQuestion.self, from: Data(#"{"id":9,"run":41,"text":"Keep the lock?","digest":"shown"}"#.utf8))
    let challenge = try JSONDecoder().decode(ApprovalChallengeResponse.self, from: Data(#"""
    {"verb":"flow","challenge":"signed","rpId":"test","wording":"Answer","expiresAt":"later","freshApproved":false,
     "binding":{"verb":"flow","action":"task-reply","taskId":"t-one","runId":41,"target":9,"sawDigest":"shown","noteHash":"c2a9fb02b6461214f58e033a696dd2c507aad51b7f2e1dd830b903e46223cdda"}}
    """#.utf8))
    #expect(TaskResponse(task: "t-one", question: question, answer: " Keep it. ").matches(challenge))
    #expect(!TaskResponse(task: "t-two", question: question, answer: "Keep it.").matches(challenge))
    #expect(!TaskResponse(task: "t-one", question: question, answer: "Remove it.").matches(challenge))
    #expect(!TaskResponse(task: "t-one", hold: 9, digest: "shown").matches(challenge))
    let key = "00000000-0000-4000-8000-000000000001"
    let replan = TaskReplanRequest(task: "t-plan", note: "Explain the migration.", idempotencyKey: key)
    let decline = TaskDeclineRequest(task: "t-plan", note: "No longer needed.", idempotencyKey: key)
    #expect(try JSONDecoder().decode(TaskReplanRequest.self, from: JSONEncoder().encode(replan)) == replan)
    #expect(try JSONDecoder().decode(TaskDeclineRequest.self, from: JSONEncoder().encode(decline)) == decline)
    let replanned = try JSONDecoder().decode(TaskReplanResult.self, from: Data(#"{"task":"t-plan","planning":true,"noteId":7,"replayed":false}"#.utf8))
    #expect(replanned.task == replan.task && replanned.planning && replanned.noteId == 7 && replanned.replayed == false)
    let declined = try JSONDecoder().decode(TaskDeclineResult.self, from: Data(#"{"task":"t-plan","declined":true,"replayed":true}"#.utf8))
    #expect(declined.task == decline.task && declined.declined && declined.replayed == true)
}

private func line(_ kind: DiffLineKind, _ text: String, old: Int?, new: Int?) -> DiffLine {
    DiffLine(kind: kind, text: text, oldLine: old, newLine: new)
}

private func body(path: String = "src/total.ts", hunks: [DiffHunk], lineCount: Int? = nil, meta: [String] = []) -> ResultDiffFileBody {
    ResultDiffFileBody(file: 0, path: path, oldPath: path, meta: meta, hunks: hunks, lineCount: lineCount)
}

private func text(_ source: String, _ token: SyntaxToken) -> String {
    let units = Array(source.utf16)[token.start..<(token.start + token.length)]
    return String(utf16CodeUnits: Array(units), count: units.count)
}

@Test("Syntax: keywords, strings, comments, numbers and types; a block comment carries to the next line")
func syntaxTokens() {
    var swift = SyntaxHighlighter(language: SyntaxLanguage.of(path: "Sources/App/Total.swift"))
    let source = #"let total: Decimal = 42 // "not a string""#
    let tokens = swift.tokens(source)
    #expect(tokens.map { text(source, $0) } == ["let", "Decimal", "42", #"// "not a string""#])
    #expect(tokens.map(\.kind) == [.keyword, .type, .number, .comment])

    var ts = SyntaxHighlighter(language: .of(path: "web/app.tsx"))
    let opening = "const a = `x${b}` /* starts"
    #expect(ts.tokens(opening).map(\.kind) == [.keyword, .string, .comment])
    #expect(ts.inBlockComment)
    let closing = "still */ return 'ok'"
    #expect(ts.tokens(closing).map { text(closing, $0) } == ["still */", "return", "'ok'"])
    #expect(!ts.inBlockComment)

    var shell = SyntaxHighlighter(language: .of(path: "scripts/release.sh"))
    let url = "curl https://x.dev/a#frag # fetch"
    #expect(shell.tokens(url).map { text(url, $0) } == ["# fetch"])
    var plain = SyntaxHighlighter(language: .of(path: "LICENSE"))
    #expect(plain.tokens("if true return 1").isEmpty)
}

@Test("Word changes: a removed line and its added line show only what changed; unrelated lines stay whole")
func wordChanges() {
    let lines = [
        line(.context, "function total() {", old: 1, new: 1),
        line(.deletion, "  return price * 1;", old: 2, new: nil),
        line(.addition, "  return price * taxRate;", old: nil, new: 2),
        line(.deletion, "abc", old: 3, new: nil),
        line(.addition, "completely different words here", old: nil, new: 3),
    ]
    let found = DiffWords.highlights(lines)
    let removed = Array("  return price * 1;".utf16)
    let added = Array("  return price * taxRate;".utf16)
    #expect(found[1]?.map { String(utf16CodeUnits: Array(removed[$0]), count: $0.count) } == ["1"])
    #expect(found[2]?.map { String(utf16CodeUnits: Array(added[$0]), count: $0.count) } == ["taxRate"])
    #expect(found[3] == nil && found[4] == nil)

    // An added comment line ahead of the real replacement doesn't take the pair.
    let commented = DiffWords.highlights([
        line(.deletion, "  return Math.round(cents * rate);", old: 41, new: nil),
        line(.addition, "  // Banker's rounding: half-cents went up.", old: nil, new: 41),
        line(.addition, "  return Math.round(cents * rate * 100) / 100;", old: nil, new: 42),
    ])
    #expect(commented[1] == nil && commented[2] != nil)
}

@Test("Layout: gaps between and around changes, read lines drawn in place, long unchanged runs folded, comment keys by side")
func reviewLayout() {
    let context = (0..<12).map { line(.context, "ctx \($0)", old: 21 + $0, new: 31 + $0) }
    let hunks = [
        DiffHunk(header: "@@ -10,3 +20,3 @@ func total()", lines: [
            line(.context, "a", old: 10, new: 20), line(.deletion, "b", old: 11, new: nil), line(.addition, "B", old: nil, new: 21), line(.context, "c", old: 12, new: 22),
        ]),
        DiffHunk(header: "@@ -21,12 +31,12 @@", lines: context),
    ]
    let file = body(hunks: hunks, lineCount: 50)
    let rows = DiffReviewLayout.rows(body: file, complete: true)
    let gaps = rows.compactMap { if case .gap(let gap) = $0 { return gap } else { return nil } }
    #expect(gaps.map(\.newRange) == [1...19, 23...30, 43...50])
    #expect(gaps[0].from == 1 && gaps[0].count == 19)
    #expect(gaps[0].delta == -10)
    #expect(rows.contains(.header(id: "h:0", text: "func total()")))
    let folds = rows.compactMap { if case .fold(_, let hidden) = $0 { return hidden } else { return nil } }
    #expect(folds == [9])
    let keys = rows.compactMap { if case .line(let one) = $0 { return one.key } else { return nil } }
    #expect(keys.contains(DiffLineKey(path: "src/total.ts", side: "old", line: 11)))
    #expect(keys.contains(DiffLineKey(path: "src/total.ts", side: "new", line: 21)))

    // Lines read for the first gap (nearest the change) are drawn; the rest of the gap stays one row above them.
    let known = Dictionary(uniqueKeysWithValues: (15...19).map { ($0, "line \($0)") })
    let more = DiffReviewLayout.rows(body: file, complete: true, unfolded: ["f:1:0"], known: known)
    let firstGap = more.compactMap { if case .gap(let gap) = $0 { return gap } else { return nil } }.first
    #expect(firstGap?.newRange == 1...14)
    #expect(firstGap?.from == 1)
    let drawn = more.compactMap { if case .line(let one) = $0, one.id.hasPrefix("k:") { return one.oldLine } else { return nil } }
    #expect(drawn == [5, 6, 7, 8, 9])
    #expect(!more.contains { if case .fold = $0 { return true } else { return false } })

    // Until every part is in, nothing is placed below the last change; a deleted file has no gaps.
    #expect(DiffReviewLayout.rows(body: file, complete: false).compactMap { if case .gap(let gap) = $0 { return gap.id } else { return nil } } == ["gap:0:1", "gap:1:23"])
    let deleted = body(hunks: [DiffHunk(header: "@@ -1,2 +0,0 @@", lines: [line(.deletion, "x", old: 1, new: nil)])], meta: ["+++ /dev/null"])
    #expect(!DiffReviewLayout.rows(body: deleted, complete: true).contains { if case .gap = $0 { return true } else { return false } })
}

@Test("Parts join in order: a hunk cut between parts is one hunk again")
func partsAssemble() {
    let first = ResultDiffFilePart(version: 1, task: "t", run: 2, file: body(hunks: [DiffHunk(header: "@@ -1,4 +1,4 @@", lines: [line(.context, "a", old: 1, new: 1), line(.context, "b", old: 2, new: 2)])]),
                                   linesTruncated: false, part: 0, parts: 2, continues: false)
    let second = ResultDiffFilePart(version: 1, task: "t", run: 2, file: body(hunks: [
        DiffHunk(header: "@@ -1,4 +1,4 @@", lines: [line(.context, "c", old: 3, new: 3)]),
        DiffHunk(header: "@@ -9,1 +9,1 @@", lines: [line(.addition, "z", old: nil, new: 9)]),
    ]), linesTruncated: true, part: 1, parts: 2, continues: true)
    var assembly = DiffFileAssembly()
    #expect(assembly.nextPart == 0)
    assembly.add(second)
    #expect(assembly.body == nil)
    assembly.add(first)
    #expect(assembly.nextPart == 1 && !assembly.complete)
    assembly.add(second)
    #expect(assembly.complete && assembly.nextPart == nil && assembly.linesTruncated)
    #expect(assembly.body?.hunks.map { $0.lines.map(\.text) } == [["a", "b", "c"], ["z"]])
}

@Test("Requests: the wire shape, and a retry with unchanged words reuses its key")
func workRequests() throws {
    let create = TaskCreateRequest(project: "p0123456789abcdef", title: "Round totals", description: nil, planFirst: true, link: nil, idempotencyKey: "k1")
    let json = try #require(String(data: try JSONEncoder().encode(create), encoding: .utf8))
    #expect(json.contains("\"planFirst\":true") && json.contains("\"idempotencyKey\":\"k1\"") && !json.contains("approve"))
    #expect(create.sameAsk(create.with(key: "k2")))
    #expect(!create.sameAsk(TaskCreateRequest(project: "p0123456789abcdef", title: "Round totals!", description: nil, planFirst: true, link: nil, idempotencyKey: "k1")))
    let revise = TaskReviseRequest(task: "t", run: 2, source: "none", comments: [ReviseComment(path: "a.ts", line: 3, side: "new", note: "Name it")], note: nil, idempotencyKey: "k")
    let decoded = try JSONDecoder().decode(TaskReviseRequest.self, from: try JSONEncoder().encode(revise))
    #expect(decoded == revise)
    // An older Mac refuses a key it doesn't know, so unmarked words send none.
    #expect(!(try #require(String(data: try JSONEncoder().encode(revise), encoding: .utf8))).contains("typed"))
    let diff = try JSONDecoder().decode(ResultDiff.self, from: Data(#"{"version":1,"task":"t","run":2,"totals":null,"files":[],"patchTruncated":false,"problem":null,"source":"abc","current":true}"#.utf8))
    #expect(diff.source == "abc" && diff.current == true)
}

@Test("A send back marks only what the person wrote, and marking it never files it twice")
func reviseMarksTypedWords() {
    let plain = TaskReviseRequest(task: "t", run: 2, source: "none", comments: [ReviseComment(path: "a.ts", line: 3, side: "new", note: "Name it")], note: "Add a test", idempotencyKey: "k1")
    let typed = plain.typedHere(filledIn: false)
    #expect(typed.typed == "Add a test" && typed.comments.map(\.typed) == ["Name it"])
    // The app wrote part of the note: none of the note counts, the line comments still do.
    let filled = plain.typedHere(filledIn: true)
    #expect(filled.typed == nil && filled.note == "Add a test" && filled.comments.map(\.typed) == ["Name it"])
    #expect(typed.with(key: "k2").typed == "Add a test")
    // One left waiting by an app that marked nothing is the same ask, so its key is used again.
    #expect(plain.sameAsk(typed.with(key: "k2")) && filled.sameAsk(typed))
    #expect(!plain.sameAsk(TaskReviseRequest(task: "t", run: 2, source: "none", comments: plain.comments, note: "Add two tests", idempotencyKey: "k1")))
}

@Test("A Mac's terminal key hint reads as the phone's words")
func phoneCopy() {
    #expect(DiffPhoneCopy.problem("The rest of this file can't be read here. Press w to see it in the browser.")
        == "The rest of this file can't be read here. Open the full result to see the rest.")
    #expect(DiffPhoneCopy.problem("This file was removed by the change.") == "This file was removed by the change.")
}

@Test("A context read decodes as the Mac's phone handler writes it (test/fixtures/companion-work-context.json)")
func contextFixtureDecodes() throws {
    let read = try JSONDecoder().decode(ResultDiffContext.self, from: repoFixture("companion-work-context.json"))
    #expect(read.lines.map(\.line) == [4, 5, 6])
    #expect(read.lines[1].text == "export function tax(items) {")
    #expect(read.lineCount == 7 && read.problem == nil)
}

@Test("Lines read for a gap that came back cut short leave the rest of the gap to show, on both sides")
func partialContextKeepsGaps() {
    let hunk = DiffHunk(header: "@@ -30,1 +30,1 @@", lines: [line(.deletion, "a", old: 30, new: nil), line(.addition, "b", old: nil, new: 30)])
    let file = body(hunks: [hunk], lineCount: 60)
    // The read nearest the change asked for 1...29 and got 1...12 back (the Mac cut it to fit a frame).
    let known = Dictionary(uniqueKeysWithValues: (1...12).map { ($0, "line \($0)") })
    let rows = DiffReviewLayout.rows(body: file, complete: true, known: known)
    let gaps = rows.compactMap { if case .gap(let gap) = $0 { return gap } else { return nil } }
    #expect(gaps.first?.newRange == 13...29)
    #expect(gaps.first.map { $0.from + $0.count - 1 } == 29)
    let drawn = rows.compactMap { if case .line(let one) = $0, one.id.hasPrefix("k:") { return one.newLine } else { return nil } }
    #expect(drawn == Array(1...12))
}

@Test("Wave 2: StepQuestion preserves reversible flags and PhoneChatCard strips actions whenever truncated")
func wave2ModelsAndTruncatedCardSafety() throws {
    let qJson = Data("""
    {
      "id": 7,
      "text": "How should we roll out?",
      "recap": "Migration ready.",
      "options": [
        { "id": "gradual", "label": "Gradual", "consequence": "24h overlap", "recommended": true, "reversible": true },
        { "id": "wipe", "label": "Wipe now", "consequence": "Signs everyone out", "recommended": false, "reversible": false }
      ]
    }
    """.utf8)
    let q = try JSONDecoder().decode(StepQuestion.self, from: qJson)
    #expect(q.id == 7)
    #expect(q.options.count == 2)
    #expect(q.options[0].recommended == true && q.options[0].reversible == true)
    #expect(q.options[1].recommended == false && q.options[1].reversible == false)

    let normalCard = try JSONDecoder().decode(PhoneChatCard.self, from: Data("""
    { "id": 1, "kind": "task", "label": "New task", "state": "pending", "lines": ["Add toggle"], "canConfirm": true, "actionLabel": "Create task" }
    """.utf8))
    #expect(normalCard.canConfirm == true)
    #expect(normalCard.actionLabel == "Create task")

    // ADR 0006 F7: a truncated card NEVER exposes canConfirm or actionLabel even if present on the wire.
    let truncatedCard = try JSONDecoder().decode(PhoneChatCard.self, from: Data("""
    { "id": 2, "kind": "task", "label": "Long task", "state": "pending", "lines": [], "truncated": true, "canConfirm": true, "actionLabel": "Create task" }
    """.utf8))
    #expect(truncatedCard.truncated == true)
    #expect(truncatedCard.canConfirm == false)
    #expect(truncatedCard.actionLabel == nil)
}

// MARK: - One key per user action (Wave 2's routes and the cards)

/// A Mac that keeps each key's first outcome (device_idempotency): the first try commits, then its answer is lost.
private actor ReplayingMac {
    private var outcomes: [String: String] = [:]
    private(set) var keys: [String] = []
    private var loseNext = 1
    func call(_ key: String) throws -> (outcome: String, replayed: Bool) {
        keys.append(key)
        if let seen = outcomes[key] { return (seen, true) }
        outcomes[key] = "answered #\(outcomes.count + 1)"
        if loseNext > 0 { loseNext -= 1; throw CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "") }
        return (outcomes[key]!, false)
    }
}

@Test("an unclear answer is tried again with the same key, and the Mac's original outcome comes back")
@MainActor
func workActionRetrySameKey() async throws {
    let submissions = SignedSubmissions()
    let signed = WebAuthnAssertion(credentialId: "id", clientDataJSON: "data", authenticatorData: "auth", signature: "sig", userHandle: "person")
    var signatures = 0
    func submit(_ words: String, lost: Bool) async throws -> String {
        try await submissions.run(["answer": words], key: "key-\(signatures)") {
            signatures += 1
            return ("proof-\(signatures)", signed)
        } send: { submission in
            if lost { throw CompanionConnectionError.closed }
            return submission.key + submission.challenge
        }
    }
    do {
        _ = try await submit("Keep it", lost: true)
        Issue.record("The connection should have dropped")
    } catch CompanionConnectionError.closed {}
    #expect(try await submit("Change it", lost: false) == "key-1proof-2")
    #expect(try await submit("Keep it", lost: false) == "key-0proof-1")
    let proof = ApprovalChallengeResponse(challenge: "answer", rpId: "toolroll.dev", allowCredentials: [], userVerification: "required",
        verb: "flow", wording: "Answer", expiresAt: "", sessionEligible: true)
    for alwaysAsk in [false, true] {
        var sent: [SignedSubmissions.Submission] = []
        func answer(retrying: Bool) async throws {
            try await submissions.submit(["answer": "Yes"], allowSession: { !retrying || !alwaysAsk }, challenge: { proof },
                confirm: { $0.sessionEligible == true ? .session : signed }) { submission in
                sent.append(submission)
                if !retrying { throw CompanionConnectionError.closed }
                if submission.assertion == .session { throw CompanionRPCError(code: ApprovalCopy.stepUpRequired, message: "") }
            }
        }
        await #expect(throws: CompanionConnectionError.closed) { try await answer(retrying: false) }
        try await answer(retrying: true)
        #expect(sent.map(\.assertion) == (alwaysAsk ? [.session, signed] : [.session, .session, signed]))
        #expect(Set(sent.dropLast().map(\.key)).count == 1)
        #expect(sent.first?.key != sent.last?.key)
    }
    #expect(ApprovalCopy.responseFailure(CompanionRPCError(code: "invalid_note", message: "Shorten the reply."))?.message == "Shorten the reply.")
    let mac = ReplayingMac()
    var n = 0
    let keys = ActionKeyLedger<WorkAction> { n += 1; return "key-\(n)" }
    let action = WorkAction.unhold(task: "t-1", hold: 7)
    let answer = try await ActionRetry.run(action, keys: keys, pause: .zero) { key in try await mac.call(key) }
    #expect(answer == ("answered #1", true))
    #expect(await mac.keys == ["key-1", "key-1"])
    // Settled: the next tap of the same action is a new act with a new key.
    #expect(keys.pendingKey(for: action) == nil)
    #expect(keys.key(for: action) == "key-2")
}

@Test("a key outlives an unclear end (the person's next tap of the same action reuses it); a definite refusal or a cancel drops it")
@MainActor
func workActionKeyLifetime() async {
    var n = 0
    let keys = ActionKeyLedger<WorkAction> { n += 1; return "key-\(n)" }
    let stop = WorkAction.stop(task: "t-1", run: 3)
    _ = keys.key(for: stop)
    keys.settle(stop, error: CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: ""))
    #expect(keys.key(for: stop) == "key-1")
    keys.settle(stop, error: CompanionRPCError(code: "refused", message: "Run #3 already ended."))
    #expect(keys.pendingKey(for: stop) == nil)
    let answer = WorkAction.answer(decision: 4, choice: "drop", note: nil, confirm: true)
    _ = keys.key(for: answer)
    keys.settle(answer, error: CancellationError())
    #expect(keys.pendingKey(for: answer) == nil)
    // Another action (another card, another run) never shares a key.
    #expect(keys.key(for: .cardConfirm(card: 1)) != keys.key(for: .cardConfirm(card: 2)))
}

/// Wave 2 controls and card acts reach the source's own implementation through `any CompanionDataSource`, the way the
/// app calls them (AppState runWorkControl, LeadChatModel cards). As protocol-extension-only methods they were
/// statically dispatched to the "Update Toolroll on your Mac" default, so every one failed against a real Mac (found
/// by the UI journeys: "Your Mac and this iPhone don't agree on this").
@Test("Wave 2 acts dispatch to the source's own implementation through the protocol")
func waveTwoActsDispatchDynamically() async throws {
    let source: any CompanionDataSource = DemoCompanionSource(latency: .zero)
    let key = "00000000-0000-4000-8000-000000000001"
    _ = try await source.answerDecision(DecisionAnswerRequest(decision: 1, choice: "exp", idempotencyKey: key))
    _ = try await source.unholdTask(TaskUnholdRequest(task: "t-1", hold: 1, idempotencyKey: key))
    _ = try await source.requeueTask(TaskRequeueRequest(task: "t-1", run: 2, digest: "d", idempotencyKey: key))
    _ = try await source.planTaskAgain(TaskPlanAgainRequest(task: "t-1", incident: 3, idempotencyKey: key))
    _ = try await source.steerTask(TaskSteerRequest(task: "t-1", run: 4, note: "Keep v1", idempotencyKey: key))
    _ = try await source.stopTask(TaskStopRequest(task: "t-1", run: 4, idempotencyKey: key))
    _ = try await source.confirmChatCard(ChatCardActRequest(card: 5, idempotencyKey: key))
    _ = try await source.dismissChatCard(ChatCardActRequest(card: 6, idempotencyKey: key))
}

@Test("the app names the device it runs on: iPad on an iPad, else iPhone")
func deviceKindWords() {
    #expect(CompanionDeviceName.kind(identifier: "iPad16,3") == "iPad")
    #expect(CompanionDeviceName.kind(identifier: "iPhone18,1") == "iPhone")
    #expect(CompanionDeviceName.kind(identifier: nil) == "iPhone")
    #expect(CompanionDeviceName.kind(identifier: "arm64") == "iPhone")
}

@Test("the acts that could ride an approvals window are the ones the lock barrier holds")
func actsThatRideTheWindow() {
    #expect(WorkAction.unhold(task: "t", hold: 1).ridesApprovalsWindow)
    #expect(WorkAction.answer(decision: 1, choice: "drop", note: nil, confirm: true).ridesApprovalsWindow)
    #expect(!WorkAction.answer(decision: 1, choice: "keep", note: nil, confirm: false).ridesApprovalsWindow)
    #expect(!WorkAction.requeue(task: "t", run: 1, digest: "d", note: nil).ridesApprovalsWindow)
    #expect(!WorkAction.stop(task: "t", run: 1).ridesApprovalsWindow)
    #expect(!WorkAction.steer(task: "t", run: 1, note: "n").ridesApprovalsWindow)
}

@Test("Filing keeps the same request for retry until the Mac names the created task")
func filingReceipt() async throws {
    let h = try Harness()
    _ = try await h.connect()
    let source = LiveCompanionSource(client: h.client)
    let draft = TaskCreateRequest(project: "checkout", title: "Fix totals", description: "Include tax.",
                                  planFirst: true, link: nil, idempotencyKey: UUID().uuidString)
    await h.mac.set("task.create", .result(#"{"task":" ","planning":true,"replayed":false}"#))
    await #expect(throws: CompanionRPCError.self) { _ = try await source.createTask(draft) }
    await h.mac.set("task.create", .result(#"{"task":"tax","planning":true,"replayed":true}"#))
    let receipt = try await source.createTask(draft)
    #expect(receipt.task == "tax")
    let sent = await h.mac.params.filter { $0["project"] != nil }
    #expect(sent.count == 2 && sent.first == sent.last)
    // A workflow files no task of its own: the run it started is the receipt, and without either nothing is confirmed.
    await h.mac.set("task.create", .result(#"{"title":"Fix totals","planning":false,"preset":"bug-fix","flow":3,"card":9,"flowHref":"/flows/3?card=9","replayed":false}"#))
    let started = try await source.createTask(draft)
    #expect(started.task == nil)
    #expect(flowCardRef(started.flowHref)?.card == 9)
    await h.mac.set("task.create", .result(#"{"title":"Fix totals","planning":false,"replayed":false}"#))
    await #expect(throws: CompanionRPCError.self) { _ = try await source.createTask(draft) }
}

@Test("Only the requested run's saved note confirms live steering")
func steeringReceipt() async throws {
    let h = try Harness()
    _ = try await h.connect()
    let source = LiveCompanionSource(client: h.client)
    let draft = TaskSteerRequest(task: "tax", run: 4, note: "Round only the final total.", idempotencyKey: UUID().uuidString)
    for bad in [#"{"task":"tax","run":4}"#, #"{"task":"tax","run":3,"noteId":9}"#, #"{"task":"other","run":4,"noteId":9}"#] {
        await h.mac.set("task.steer", .result(bad))
        await #expect(throws: CompanionRPCError.self) { _ = try await source.steerTask(draft) }
    }
    await h.mac.set("task.steer", .result(#"{"task":"tax","run":4,"noteId":9,"replayed":true}"#))
    let receipt = try await source.steerTask(draft)
    #expect(receipt.noteId == 9)
}

@Test("typed words travel only when the app says the person typed them")
func typedWordsOnTheWire() throws {
    func keys(_ request: some Encodable) throws -> [String: String] {
        let object = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        return object.compactMapValues { $0 as? String }
    }
    // A Mac from before the chat refuses a key it doesn't know, so without proof there is no key at all.
    #expect(try keys(TaskSteerRequest(task: "tax", run: 4, note: "Round once.", idempotencyKey: "k"))["typed"] == nil)
    #expect(try keys(TaskSteerRequest(task: "tax", run: 4, note: "Round once.", idempotencyKey: "k", typed: "Round once."))["typed"] == "Round once.")
}

@Test("Home hands a long or multiline prompt to New task without losing the goal")
func homeTaskPrompt() {
    let long = String(repeating: "å", count: WorkLimits.titleChars + 8)
    let prompt = HomeTaskPrompt(long)
    #expect(prompt.title.count == WorkLimits.titleChars)
    #expect(prompt.details == long)
    let multi = HomeTaskPrompt("Fix shipping\nKeep the saved address.\nCheck the total.")
    #expect(multi.title == "Fix shipping")
    #expect(multi.details == "Keep the saved address.\nCheck the total.")
    #expect(HomeTaskPrompt("Fix shipping").details.isEmpty)
    #expect(HomeTaskPrompt.left(in: "Fix shipping", sent: "Fix shipping") == "")
    #expect(HomeTaskPrompt.left(in: "Fix shipping and check the total", sent: "Fix shipping") == "and check the total")
    #expect(HomeTaskPrompt.left(in: "Fix late shipping", sent: "Fix shipping") == "Fix late shipping")
}

@Test("List preferences keep task, ask and chat identities separate and preserve order across pins and restore")
func listPreferencesRoundTrip() throws {
    let key = ListPreferences.digest("task:one")
    #expect(key.count == 64)
    let wire = try JSONEncoder().encode(["items": [key: "pinned"]])
    var list = try JSONDecoder().decode(ListPreferences.self, from: wire)
    let rows = ["ask:one", "task:two", "task:one", "chat:task:one"]
    list["task:two"] = .pinned
    #expect(list.ordered(rows) { $0 } == ["task:two", "task:one", "ask:one", "chat:task:one"])
    list["ask:one"] = .archived
    list["chat:task:one"] = .deleted
    #expect(rows.filter { list[$0].hidden } == ["ask:one", "chat:task:one"])
    list["ask:one"] = .normal
    #expect(!list["ask:one"].hidden && list["task:one"] == .pinned)
    #expect(WorkAction.filing(task: "one", stamp: "before", operation: .restore).ridesApprovalsWindow)
}
