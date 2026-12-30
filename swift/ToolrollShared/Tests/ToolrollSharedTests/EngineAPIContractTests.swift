import Foundation
import Testing
@testable import ToolrollShared

func engineFixture(_ name: String, file: String = #filePath) throws -> Data {
    var dir = URL(fileURLWithPath: file).deletingLastPathComponent()
    while dir.path != "/" {
        let candidate = dir.appendingPathComponent("test/fixtures/engine-api/\(name).json")
        if FileManager.default.fileExists(atPath: candidate.path) {
            return try Data(contentsOf: candidate)
        }
        dir = dir.deletingLastPathComponent()
    }
    throw CocoaError(.fileNoSuchFile)
}

@Test("The test/fixtures/engine-api/*.json response fixtures decode cleanly")
func allEngineAPIFixturesDecode() throws {
    let decoder = JSONDecoder()
    let old = try decoder.decode(StepSteer.self, from: Data(#"{"canSteer":true,"reason":null}"#.utf8))
    for steer in [old, nil] {
        let controls = LiveControls(run: 7, steer: steer)
        #expect(controls.pause && controls.canSteer && controls.changes)
        #expect(controls.stopRun == 7)
    }
    let review = LiveControls(run: 7, steer: StepSteer(canSteer: false, pause: false), changes: false)
    #expect(!review.pause && !review.canSteer && !review.changes)
    #expect(review.stopRun == nil)
    #expect(LiveControls(run: 7, pause: false, canSteer: false, stopRun: 5).stopRun == 5)
    let unknown = try decoder.decode(LiveRecord.self, from: Data(#"{"k":"future","t":["Part 1 of 2"]}"#.utf8))
    #expect(WatchActivity.rows([WatchEntry(unknown)], live: true).isEmpty)
    let progress = LiveRecord(kind: .progress, text: ["Part 1 of 2"])
    let reviewer = LiveRecord(kind: .reviewer, text: progress.text)
    let rows = WatchActivity.rows([WatchEntry(progress), WatchEntry(reviewer)], live: true)
    #expect(rows.map { $0.record.kind.author } == ["Toolroll", "Reviewer"])

    _ = try decoder.decode(AgentsReadResponse.self, from: engineFixture("agents-none-signed-in"))
    _ = try decoder.decode(AgentsReadResponse.self, from: engineFixture("agents"))
    _ = try decoder.decode(ApprovalCard.self, from: engineFixture("approval-card-problem"))
    _ = try decoder.decode(ApprovalCard.self, from: engineFixture("approval-card"))
    _ = try decoder.decode(AutomationsResponse.self, from: engineFixture("automations-every-kind"))
    _ = try decoder.decode(AutomationsResponse.self, from: engineFixture("automations"))
    _ = try decoder.decode(DirectChatAttachedResponse.self, from: engineFixture("direct-chat-attach-refused"))
    _ = try decoder.decode(DirectChatAttachedResponse.self, from: engineFixture("direct-chat-attached"))
    let chat = try decoder.decode(DirectChatDetailResponse.self, from: engineFixture("direct-chat-detail"))
    #expect(chat.guardrails == nil)
    _ = try decoder.decode(DirectChatStepsResponse.self, from: engineFixture("direct-chat-steps"))
    _ = try decoder.decode(DirectChatSecretChoicesResponse.self, from: engineFixture("direct-chat-secret-choices"))
    _ = try decoder.decode(DirectChatQueueChangedResponse.self, from: engineFixture("direct-chat-queue"))
    _ = try decoder.decode(DirectChatQueueChangedResponse.self, from: engineFixture("direct-chat-queue-refused"))
    _ = try decoder.decode(DirectChatMutatedResponse.self, from: engineFixture("direct-chat-mutate-refused"))
    _ = try decoder.decode(DirectChatMutatedResponse.self, from: engineFixture("direct-chat-mutated"))
    _ = try decoder.decode(DirectChatShipPreview.self, from: engineFixture("direct-chat-ship-preview"))
    _ = try decoder.decode(DirectChatShippedResponse.self, from: engineFixture("direct-chat-ship-refused"))
    _ = try decoder.decode(DirectChatShippedResponse.self, from: engineFixture("direct-chat-shipped"))
    _ = try decoder.decode(DirectChatStartedResponse.self, from: engineFixture("direct-chat-pasted-secret"))
    _ = try decoder.decode(DirectChatStartedResponse.self, from: engineFixture("direct-chat-start-refused"))
    _ = try decoder.decode(DirectChatStartedResponse.self, from: engineFixture("direct-chat-started"))
    _ = try decoder.decode(DirectChatsListResponse.self, from: engineFixture("direct-chats-list"))
    _ = try decoder.decode(WhatsNew.self, from: engineFixture("whats-new"))
    let hello = try decoder.decode(EngineHello.self, from: engineFixture("hello"))
    #expect(hello.contract.count == 64)
    #expect(EngineContractDigest.engineContractDigest.count == 64)
    _ = try decoder.decode(LeadChatResponse.self, from: engineFixture("lead-chat"))
    _ = try decoder.decode(LinkRedemption.self, from: engineFixture("link-redemption"))
    _ = try decoder.decode(LiveSessionWindow.self, from: engineFixture("live-session-window-sub-missing"))
    _ = try decoder.decode(LiveSessionWindow.self, from: engineFixture("live-session-window-thread"))
    _ = try decoder.decode(LiveSessionWindow.self, from: engineFixture("live-session-window"))
    _ = try decoder.decode(LiveThreads.self, from: engineFixture("live-threads"))
    _ = try decoder.decode(ModelsReadResponse.self, from: engineFixture("models"))
    _ = try decoder.decode(ProjectsResponse.self, from: engineFixture("projects"))
    _ = try decoder.decode(EngineRefusal.self, from: engineFixture("refusal"))
    _ = try decoder.decode(ResultDiffContext.self, from: engineFixture("result-diff-context"))
    _ = try decoder.decode(ResultDiffFile.self, from: engineFixture("result-diff-file"))
    _ = try decoder.decode(ResultDiff.self, from: engineFixture("result-diff-no-result"))
    _ = try decoder.decode(ResultDiff.self, from: engineFixture("result-diff"))
    _ = try decoder.decode(StepCards.self, from: engineFixture("step-cards-just-code"))
    _ = try decoder.decode(StepCards.self, from: engineFixture("step-cards-plan-first"))
    _ = try decoder.decode(StepCards.self, from: engineFixture("step-cards-plan-stopped"))
    _ = try decoder.decode(StepCards.self, from: engineFixture("step-cards-sent-back"))
    _ = try decoder.decode(TaskResultResponse.self, from: engineFixture("task-result"))
    _ = try decoder.decode(TermStartedResponse.self, from: engineFixture("term-start-refused"))
    _ = try decoder.decode(TermStartedResponse.self, from: engineFixture("term-started"))
    _ = try decoder.decode(TermStateResponse.self, from: engineFixture("term-state"))
    _ = try decoder.decode(WorkRows.self, from: engineFixture("work-rows-every-kind"))
    _ = try decoder.decode(WorkRows.self, from: engineFixture("work-rows"))
    let linked = try decoder.decode(WorkRows.self, from: engineFixture("work-rows-for-you"))
    #expect(linked.forYou?.groups.first?.waiting?.rows.map(\.line).first == "Approved, starts next")
    _ = try decoder.decode(RoadmapBoardResponse.self, from: engineFixture("roadmap-board"))
    _ = try decoder.decode(RoadmapColumnPageResponse.self, from: engineFixture("roadmap-column-page"))
    _ = try decoder.decode(RoadmapItemDetailResponse.self, from: engineFixture("roadmap-item-detail"))
    _ = try decoder.decode(RoadmapEventsResponse.self, from: engineFixture("roadmap-events"))
    _ = try decoder.decode(RoadmapSchemaResponse.self, from: engineFixture("roadmap-schema"))
    _ = try decoder.decode(RoadmapMutatedResponse.self, from: engineFixture("roadmap-mutated"))
    _ = try decoder.decode(RoadmapMutatedResponse.self, from: engineFixture("roadmap-mutated-refused"))
    _ = try decoder.decode(RoadmapPromotePreviewResponse.self, from: engineFixture("roadmap-promote-preview"))
    _ = try decoder.decode(RoadmapPromotedResponse.self, from: engineFixture("roadmap-promoted"))
    _ = try decoder.decode(RoadmapPromotedResponse.self, from: engineFixture("roadmap-promoted-refused"))
    _ = try decoder.decode(RoadmapViewsResponse.self, from: engineFixture("roadmap-views"))
    _ = try decoder.decode(RoadmapFilterPreviewResponse.self, from: engineFixture("roadmap-filter-preview"))
    _ = try decoder.decode(RoadmapImportPreviewResponse.self, from: engineFixture("roadmap-import"))
    _ = try decoder.decode(RoadmapSplitBoardResponse.self, from: engineFixture("roadmap-split"))
    _ = try decoder.decode(RoadmapSplitBoardResponse.self, from: engineFixture("roadmap-split-refused"))
    _ = try decoder.decode(DecideDeckResponse.self, from: engineFixture("decide-deck"))
    _ = try decoder.decode(DecideDeckResponse.self, from: engineFixture("decide-deck-empty"))
}

@Test("OpenWireEnum maps unknown enum strings to .other")
func openWireEnumFallback() throws {
    let record = try JSONDecoder().decode(LiveRecord.self, from: Data(#"{"k":"future-kind","at":"now"}"#.utf8))
    #expect(record.kind == .other)
    #expect(EngineAPIConstants.diffContextMax == 100)
}

@Test("An agent id this client doesn't know keeps its raw string and is sent back unchanged")
func agentIdsRoundTripLosslessly() throws {
    let json = #"{"provider":"futura","id":"m","label":"M","efforts":[],"defaultEffort":null,"contextWindow":null}"#
    let option = try JSONDecoder().decode(DirectChatModelOption.self, from: Data(json.utf8))
    #expect(option.provider.rawValue == "futura")
    #expect(!option.provider.isKnown)
    let again = try JSONSerialization.jsonObject(with: try JSONEncoder().encode(option)) as? [String: Any]
    #expect(again?["provider"] as? String == "futura")
    // Known ids, Pi and the ACP agents included, are themselves; nothing collapses to "other".
    for id in ["pi", "antigravity", "gemini", "opencode"] {
        let provider = try JSONDecoder().decode(DirectChatProvider.self, from: Data("\"\(id)\"".utf8))
        #expect(provider.rawValue == id)
        #expect(provider.isKnown)
    }
    #expect(DirectChatProvider.pi == DirectChatProvider(rawValue: "pi"))
}

@Test("An agents read carries each agent's chat and build uses, and still decodes without them")
func agentUsesDecode() throws {
    let base = try JSONDecoder().decode(AgentsReadResponse.self, from: engineFixture("agents"))
    #expect(base.agents.allSatisfy { $0.chat == nil && $0.build == nil })
    let row = #"{"id":"pi","name":"Pi","state":"signed-in","how":null,"signIn":null,"ready":false,"next":null,"setup":{"install":null,"canInstall":false,"signIn":null,"canSignIn":false,"key":null,"check":null,"note":null,"registry":null,"registryUnsure":false},"chat":{"supported":true,"ready":true,"mark":null,"reason":null,"fix":null},"build":{"supported":false,"ready":false,"mark":"not yet","reason":"Pi can't build tasks yet.","fix":null,"roles":[]}}"#
    let agent = try JSONDecoder().decode(AgentRow.self, from: Data(row.utf8))
    #expect(agent.chat?.ready == true)
    #expect(agent.build?.supported == false)
    #expect(agent.build?.mark == "not yet")
}

@Test("SharedDemoFixtures bundle resources decode consistently")
func sharedDemoFixturesDecode() throws {
    let rows = try SharedDemoFixtures.workRows()
    #expect(rows.rows.count == 4)
    #expect(rows.needsCount == rows.rows.filter { $0.rank == 0 }.count)
    for row in rows.rows {
        let steps = try SharedDemoFixtures.steps(task: row.id)
        #expect(steps.task.id == row.id)
        let diff = try SharedDemoFixtures.diff(task: row.id)
        for entry in diff.files {
            let file = try SharedDemoFixtures.diffFile(task: row.id, file: entry.file)
            #expect(file.file.path == entry.path)
        }
    }
    #expect(try SharedDemoFixtures.liveWindow(run: SharedDemoFixtures.runningRun).window.ok)
    #expect(throws: SharedDemoFixtures.FixtureError.missing("No such task")) {
        _ = try SharedDemoFixtures.steps(task: "missing")
    }
}

@Test("Home only shows a non-empty pair of counts for the same task and run")
func homeChangesMatchRun() {
    func totals(_ task: String, _ run: Int?, _ added: Int?, _ removed: Int?) -> HomeChanges? {
        HomeChanges(task: "task", expectedRun: 4, sourceTask: task, run: run, added: added, removed: removed)
    }
    #expect(totals("other", 4, 5, 3) == nil)
    #expect(totals("task", 3, 5, 3) == nil)
    #expect(totals("task", nil, 5, 3) == nil)
    #expect(totals("task", 4, nil, 3) == nil)
    #expect(totals("task", 4, -1, 3) == nil)
    #expect(totals("task", 4, 0, 0) == nil)
    #expect(totals("task", 4, 0, 3)?.removed == 3)
}

@Test("A Home preview belongs to the same waiting item, kind and candidate")
func homePreviewIdentity() throws {
    let deck = try JSONDecoder().decode(DecideDeckResponse.self, from: engineFixture("decide-deck"))
    let plan = try #require(deck.cards.first { $0.kind == "plan" })
    let task = try #require(plan.taskId)
    #expect(plan.homePreview(task: task, title: plan.title, at: plan.at, result: false)?.summary == plan.summary)
    #expect(plan.homePreview(task: task, title: plan.title, at: "earlier", result: false) == nil)
    #expect(plan.homePreview(task: task, title: plan.title, at: plan.at, result: true) == nil)
    #expect(plan.homePreview(task: "other", title: plan.title, at: plan.at, result: false) == nil)
    let choice = DecideChoice(id: "accept", label: "Accept", tone: "primary", destructive: false,
                              swipeAllowed: false, requiresAuth: "none", opensPrompt: "card",
                              actKind: "accept", taskId: task, runId: 22, withAcceptance: false)
    let result = DecideCard(id: "r", kind: "result", source: "needs-you", title: plan.title,
                            summary: "Version 1.2 works. See the log.", age: "2m",
                            href: plan.href, chip: "Ready", chipTone: "done", swipeAllowed: false,
                            requiresAuth: "none", mainChoice: choice, taskId: task, isPaid: false,
                            hasSecurityFinding: false, alreadyAnswered: false, hasUnansweredRequiredQuestion: false)
    #expect(result.homePreview(task: task, title: plan.title, at: nil, result: true) == nil)
    #expect(result.homePreview(task: task, title: plan.title, at: nil, result: true, run: 21) == nil)
    let matched = try #require(result.homePreview(task: task, title: plan.title, at: nil, result: true, run: 22))
    #expect(matched.summary == "Version 1.2 works.")
}

@Test("A decision keeps its displayed run, commit and receipt together")
func resultEvidenceIdentity() throws {
    let commit = String(repeating: "a", count: 40), receipt = String(repeating: "b", count: 64)
    let payload = """
    {"version":1,"task":"cart","deliverable":"code","run":17,"screenshots":[],
     "evidence":{"task":"cart","run":17,"commit":"\(commit)","receipt":"\(receipt)",
      "checks":{"status":"failed","level":"quick","exitCode":1,"logArtifactId":41,
       "skipped":true,"stale":false,"shortened":true,"omittedRows":2,
       "rows":[{"label":"Unit tests","result":"Failed (exit 1)","artifact":41}]},
      "screenshots":[{"artifact":42,"caption":"Cart","side":"main"}],"omittedScreenshots":1,"unavailableScreens":0,
      "files":[{"file":2,"path":"cart.swift","additions":1,"deletions":1,"binary":false,"hunks":1}],
      "hunks":[{"file":2,"header":"@@ -1 +1 @@","lines":["-old","+new…"]}],
      "omittedFiles":1,"omittedHunks":2,"omittedLines":5,"shortenedLines":1,"patchTruncated":true}}
    """
    let result = try JSONDecoder().decode(TaskResultResponse.self, from: Data(payload.utf8))
    let evidence = try #require(result.evidence)
    #expect(evidence.checks.status == "failed" && evidence.checks.exitCode == 1)
    #expect(evidence.checks.rows.first?.artifact == evidence.checks.logArtifactId)
    #expect(evidence.checks.skipped && evidence.checks.shortened && !evidence.checks.stale)
    #expect(evidence.checks.omittedRows == 2)
    #expect(evidence.screenshots.first?.artifact == 42)
    #expect(evidence.hunks.first?.lines == ["-old", "+new…"])
    #expect(evidence.files.first?.file == evidence.hunks.first?.file)
    #expect(evidence.matches(task: "cart", run: 17, commit: commit, receipt: receipt))
    #expect(!evidence.matches(task: "cart", run: 18, commit: commit, receipt: receipt))
    #expect(!evidence.matches(task: "cart", run: 17, commit: "changed", receipt: receipt))
    #expect(!evidence.matches(task: "cart", run: 17, commit: commit, receipt: "changed"))
    func card(_ digest: String) -> DecideCard {
        let accept = DecideChoice(id: "accept", label: "Accept", tone: "primary", destructive: false,
                                  swipeAllowed: false, requiresAuth: "passkey", opensPrompt: "card",
                                  actKind: "accept-result", taskId: "cart", runId: 17, digest: digest, withAcceptance: false)
        return DecideCard(evidence: evidence, id: "cart", kind: "result", source: "needs-you", title: "Cart", age: "2m",
                          href: "/t/cart", chip: "Ready", chipTone: "done", swipeAllowed: false, requiresAuth: "passkey",
                          mainChoice: accept, taskId: "cart", isPaid: false, hasSecurityFinding: false,
                          alreadyAnswered: false, hasUnansweredRequiredQuestion: false)
    }
    #expect(card(receipt).reviewEvidence == evidence)
    #expect(card("changed").reviewEvidence == nil)
}

@Test("Home preserves every distinct fact in urgency order and separates pull requests from build numbers")
func homeFacts() {
    let card = HomeDecision(summary: "Check the release. See the log.", facts: ["Build #72", "PR #14", "2 files", "2 files"],
                            caveats: ["Protected work"], passed: "All 3 checks passed")
    #expect(card.pr == 14)
    #expect(card.facts.map(\.level) == [.warning, .waiting, .waiting, .passed])
    let failed = HomeDecision(summary: nil, facts: ["Build #72", "Ready to accept", "Checks failed"],
                              caveats: ["One exception"], check: .failed, passed: "All 3 checks passed")
    #expect(failed.pr == nil)
    #expect(failed.facts.map(\.level) == [.failed, .warning, .waiting])
    #expect(failed.facts.last?.label == "Build #72")
    let blocked = HomeDecision(kind: .attention, summary: "Resolve the merge conflict.", facts: ["Ready to accept"])
    #expect(blocked.facts.isEmpty)
    let stale = HomeDecision(summary: nil, facts: ["Checks passed"], check: .stale)
    #expect(stale.facts.map(\.level) == [.warning])
}

@Test("Activity groups a task by its current state, even with a failed check on finished work")
func homeActivity() {
    func group(_ tone: WorkTone, waiting: Bool = false) -> WorkActivity.Section? {
        WorkActivity(task: "one", title: "Update the guide", project: "docs", tone: tone, waiting: waiting)?.section
    }
    #expect(group(.failed) == .blocked)
    #expect(group(.live, waiting: true) == .blocked)
    #expect(group(.needs) == .blocked)
    #expect(group(.live) == .working)
    #expect(group(.done) == .done)
    #expect(group(.neutral) == nil)
}

@Test("Home does not repeat failures, show an unsafe pass or turn a caveat into a pass")
func homeBlockers() {
    let failed = HomeDecision(summary: "Tests stopped. Check the output.", facts: ["Checks passed", "Ready to accept"],
                              passed: "Checks passed", failures: ["Build timed out", "Build timed out"])
    #expect(failed.failedChecks == ["Build timed out"])
    #expect(failed.facts.map(\.level) == [.failed])
    let warning = HomeDecision(summary: nil, facts: ["Protected work", "API key (paid)"],
                               caveats: ["Protected work requires two approvers.", "Uses paid API-key billing."])
    #expect(warning.facts.map(\.level) == [.warning, .warning])
}

@Test("A Home figure belongs to the displayed task and build and uses only its saved evidence")
func homeFigureIdentity() {
    func figure(_ path: String, task: String = "cart", run: Int? = 17) -> TaskResultScreenshot? {
        let shot = TaskResultScreenshot(caption: "After checkout", path: "cart.png", url: path)
        let result = TaskResultResponse(task: task, deliverable: "code", run: run, screenshots: [shot])
        return result.homeScreenshot(task: "cart", run: 17)
    }
    let path = "/r/17/evidence/42"
    let pair = TaskResultResponse(task: "cart", deliverable: "code", run: 17, screenshots: [
        TaskResultScreenshot(caption: "Before: clipped", path: "old.png", url: "/r/17/evidence/41"),
        TaskResultScreenshot(caption: "After: aligned", path: "cart.png", url: path)
    ])
    #expect(pair.homeScreenshot(task: "cart", run: 17)?.url == path)
    #expect(figure(path)?.url == path)
    #expect(figure(path, task: "other") == nil)
    #expect(figure(path, run: nil) == nil)
    #expect(figure(path, run: 16) == nil)
    #expect(figure("/r/16/evidence/42") == nil)
    #expect(figure("/r/17/evidence/42/other") == nil)
}

@Test func whatsNewDecodesPartialNotes() throws {
    let json = #"{"versions":[{"version":"1.2.3","date":"2026-12-21","extra":true,"actions":[{"sentence":["Read ",{"future":"ignored"},{"code":{"text":"x"}},{"strong":"x"},{"strong":[{"code":"**literal**"}]}]},{"title":["Only title"]}]}]}"#
    let page = try JSONDecoder().decode(WhatsNew.self, from: Data(json.utf8))
    let entry = try #require(page.versions.first)
    #expect(entry.improvements.isEmpty && entry.additions.isEmpty)
    #expect(entry.actions.first?.sentence == [.plain("Read "), .unknown, .unknown, .unknown, .strong([.code("**literal**")])])
    #expect(entry.actions.last?.sentence.isEmpty == true)
    #expect(page.earlier == nil)
}

@Test @MainActor func whatsNewPaging() async throws {
    let decoder = JSONDecoder()
    let first = try decoder.decode(WhatsNew.self, from: engineFixture("whats-new"))
    var feed = await WhatsNewFeed().loaded { _ in throw URLError(.notConnectedToInternet) }
    #expect(feed.phase == .failed)
    feed = await feed.loaded { before in
        #expect(before == nil)
        return first
    }
    #expect(feed.phase == .ready)
    #expect(feed.earlier == "0.9.213")
    #expect(throws: WhatsNewFeed.PagingError.self) { try feed.append(first) }
    #expect(feed.earlier == "0.9.213")
    for version in ["0.9.213", "0.9.214", "2026-12-22"] {
        let invalid = UpdateVersion(version: version, date: "2026-12-22", additions: first.versions[0].additions)
        #expect(throws: WhatsNewFeed.PagingError.self) { try feed.append(WhatsNew(versions: [invalid], before: first.earlier)) }
    }
    let next = #"{"before":"0.9.213","versions":[{"version":"0.9.99","date":"2026-12-22","improvements":[{"sentence":["Faster search."]}]}],"earlier":null}"#
    feed = await feed.loaded { _ in throw URLError(.networkConnectionLost) }
    #expect(feed.phase == .failed && feed.versions == first.versions)
    feed = await feed.loaded { before in
        #expect(before == first.earlier)
        return try decoder.decode(WhatsNew.self, from: Data(next.utf8))
    }
    #expect(feed.phase == .ready)
    #expect(feed.versions.map(\.version) == ["0.9.214", "0.9.213", "0.9.99"])
    #expect(feed.earlier == nil)
    let reopened = await WhatsNewFeed().loaded { before in
        #expect(before == nil)
        return first
    }
    #expect(reopened.versions == first.versions)
    let hidden = NoteItem(title: [.strong([.unknown])], sentence: [.unknown])
    var partial = WhatsNewFeed()
    let empty = UpdateVersion(version: "1.2.3", date: "2026-12-21", actions: [hidden], additions: [hidden], improvements: [hidden])
    try partial.append(WhatsNew(versions: [empty]))
    #expect(partial.versions.isEmpty)
}

@MainActor @Test("A Direct Chat answer can leave the masked field once, only for the chosen destination")
func directSecretCustody() async throws {
    let turn = UUID().uuidString
    func request(reuse: String? = nil, replaceAt: String? = nil, result: String? = nil) -> DirectChatSecretCard {
        DirectChatSecretCard(id: UUID().uuidString, name: "PAYMENTS_KEY", label: "Payments key", chat: "Shop", href: "",
                             localSaved: true, replaceAt: replaceAt, result: result, local: "macOS Keychain",
                             github: "shop/payments", replace: true, reuse: reuse)
    }
    let card = request()
    #expect(card.choice(nil)?.id == "local")
    #expect(request(replaceAt: "Project .env").choice(nil)?.id == "env")
    #expect(request(result: "Expired").choices.isEmpty)
    let entry = DirectSecretEntry()
    for option in card.choices {
        let sample = UUID().uuidString
        entry.value = sample
        entry.select(option.id)
        #expect(!entry.value.isEmpty)
        await entry.submit(option, card: card, turn: turn) { take in
            let fields = try take()
            let delivered = fields["secretValue"] == sample
            #expect(delivered && entry.value.isEmpty && entry.busy)
            #expect(fields["destination"] == option.id && fields["turn"] == turn)
            #expect((fields["replace"] == "yes") == option.replacing)
            #expect(fields["githubRepo"] == (option.id == "github" ? card.github : nil))
            do { _ = try take(); Issue.record("A second body was created") } catch is CancellationError {}
            throw NSError(domain: sample, code: 1)
        }
        #expect(entry.value.isEmpty && entry.problem == .unavailable && entry.result == nil && !entry.busy)
        // The answer may have arrived: nothing goes again until a fresh read shows the request still waiting.
        entry.value = UUID().uuidString
        await entry.submit(option, card: card, turn: turn) { _ in Issue.record("Sent again without checking") }
        entry.clear()
        entry.reopen()
        #expect(entry.problem == .open && !entry.unconfirmed)
    }
    let run = try #require(card.choice("run"))
    entry.value = UUID().uuidString
    await entry.submit(run, card: card, turn: turn) { take in
        entry.clear()
        _ = try take()
        Issue.record("Leaving during unlock allowed a send")
    }
    #expect(entry.value.isEmpty && entry.result == nil)
    let typed = UUID().uuidString
    entry.value = typed
    await entry.submit(run, card: card, turn: turn) { _ in throw DirectSecretFailure.unlock }
    #expect(entry.value == typed && entry.problem == .unlock, "A dismissed passkey sheet keeps what was typed")
    var shown = ""
    dump(entry, to: &shown)
    #expect(![shown, String(describing: entry), String(reflecting: entry)].contains { $0.contains(typed) })
    await entry.submit(run, card: card, turn: turn) { take in
        _ = try take()
        throw CancellationError()
    }
    #expect(entry.value.isEmpty && entry.unconfirmed, "Leaving after the answer left the field is not a refusal")
    entry.reopen()
    entry.value = UUID().uuidString
    await entry.submit(.decline, card: card, turn: turn) { take in
        let fields = try take()
        #expect(entry.value.isEmpty && fields["secretValue"] == nil && fields["destination"] == "decline")
    }
    #expect(entry.result == "Declined")
    await entry.submit(.decline, card: card, turn: turn) { _ in Issue.record("Repeated an answer") }
    for (store, use) in [("Project .env", "reuse-env"), ("macOS Keychain", "reuse-local"), ("GitHub repo secret · shop/payments", "reuse")] {
        let saved = request(reuse: store)
        let reuse = try #require(saved.choice(nil))
        #expect(reuse.id == use && !reuse.needsValue)
        let replace = try #require(saved.choices.last)
        #expect(replace.replacing && replace.needsValue)
        let fresh = DirectSecretEntry()
        fresh.select(replace.id)
        fresh.value = UUID().uuidString
        fresh.select(reuse.id)
        #expect(fresh.value.isEmpty)
        await fresh.submit(reuse, card: saved, turn: turn) { take in
            let fields = try take()
            #expect(fields["secretValue"] == nil && fields["replace"] == nil)
        }
        #expect(fresh.result == store)
    }
}

@MainActor @Test("Leaving wipes a secret that hasn't gone out and never cuts off one that has")
func directSecretLeaving() async throws {
    let card = DirectChatSecretCard(id: UUID().uuidString, name: "PAYMENTS_KEY", label: "Payments key", chat: "Shop", href: "")
    let run = try #require(card.choice("run"))
    for goesOut in [false, true] {
        let entry = DirectSecretEntry()
        entry.value = UUID().uuidString
        let (reached, arrive) = AsyncStream<Void>.makeStream()
        let (hold, letGo) = AsyncStream<Void>.makeStream()
        var cancelled = false
        let task = entry.start(run, card: card, turn: card.id) { take in
            // Before it goes out this is the passkey, after it the Mac saving behind its Keychain prompt.
            if goesOut { _ = try take() }
            arrive.yield()
            for await _ in hold { break }
            cancelled = Task.isCancelled
            if !goesOut { _ = try take() }
        }
        for await _ in reached { break }
        entry.leave()
        letGo.yield()
        await task?.value
        #expect(cancelled == !goesOut && entry.value.isEmpty && entry.problem == nil)
        #expect(entry.result == (goesOut ? "This run only" : nil))
    }
}
