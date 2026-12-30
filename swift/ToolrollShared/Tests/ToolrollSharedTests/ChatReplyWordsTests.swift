import Foundation
import Testing
import ToolrollShared

@Test func replyCountsNeverShowTheCacheShare() {
    #expect(ChatReplyWords.counts("read 0 · proposed 1 · 3 steps · 65% cached") == "read 0 · proposed 1 · 3 steps")
    #expect(ChatReplyWords.counts("read 3 · proposed 1 · 2 steps") == "read 3 · proposed 1 · 2 steps")
    #expect(ChatReplyWords.counts("100% cached") == nil)
    #expect(ChatReplyWords.counts("   ") == nil)
    #expect(ChatReplyWords.counts(nil) == nil)
}

@Test func workedSaysTheTimeOnlyWhenItMeansSomething() {
    let asked = Date(timeIntervalSince1970: 1_000)
    #expect(ChatReplyWords.worked(replyAt: asked.addingTimeInterval(1), askedAt: asked) == "1 s")
    #expect(ChatReplyWords.worked(replyAt: asked.addingTimeInterval(0.2), askedAt: asked) == "1 s")
    #expect(ChatReplyWords.worked(replyAt: asked.addingTimeInterval(40), askedAt: asked) == "40 s")
    #expect(ChatReplyWords.worked(replyAt: asked.addingTimeInterval(125), askedAt: asked) == "2 min")
    #expect(ChatReplyWords.worked(replyAt: asked.addingTimeInterval(3_600), askedAt: asked) == nil)
    #expect(ChatReplyWords.worked(replyAt: asked.addingTimeInterval(-5), askedAt: asked) == nil)
    #expect(ChatReplyWords.worked(replyAt: nil, askedAt: asked) == nil)
    #expect(ChatReplyWords.workedLine(replyAt: asked.addingTimeInterval(1), askedAt: asked) == "Worked 1 s")
    #expect(ChatReplyWords.workedLine(replyAt: nil, askedAt: nil) == "Worked")
}

@Test func cardStatesUseTheOneVocabulary() {
    #expect(ChatReplyWords.cardState("pending") == "Needs you")
    #expect(ChatReplyWords.cardState("confirming") == "Needs you")
    #expect(ChatReplyWords.cardState("confirmed") == "Confirmed")
    #expect(ChatReplyWords.cardState("refused") == "Not done")
    #expect(ChatReplyWords.cardState("dismissed") == "Dismissed")
    #expect(ChatReplyWords.cardState("expired") == "Expired")
    #expect(ChatReplyWords.cardState("drafting") == "Drafting")
}

@Test func stoppedNoticeSplitsCleanlyFromKeptReplyWords() {
    let onlyNotice = ChatReplyWords.splitStoppedNotice("You stopped this answer.")
    #expect(onlyNotice == .init(body: "", stoppedNotice: "You stopped this answer."))

    let withWords = ChatReplyWords.splitStoppedNotice("Checked two tasks so far.\n\nYou stopped this answer.")
    #expect(withWords == .init(body: "Checked two tasks so far.", stoppedNotice: "You stopped this answer."))

    let ordinary = ChatReplyWords.splitStoppedNotice("I checked everything and finished.")
    #expect(ordinary == .init(body: "I checked everything and finished.", stoppedNotice: nil))

    let midText = ChatReplyWords.splitStoppedNotice("You stopped this answer. Now let's continue.")
    #expect(midText == .init(body: "You stopped this answer. Now let's continue.", stoppedNotice: nil))
}

@Test func waitingAndNotSentDeliveryWordsKeepServerCopyClean() {
    #expect(ChatReplyWords.waitingDeliveryWords("Will be read next") == "Will be read next")
    #expect(ChatReplyWords.waitingDeliveryWords("Waiting for this answer to finish") == "Waiting for this answer to finish")
    #expect(ChatReplyWords.waitingDeliveryWords("chat is off. It runs once chat is on again.") == "Waiting: chat is off. It runs once chat is on again.")
    #expect(ChatReplyWords.waitingDeliveryWords(nil) == "Waiting for this answer to finish")

    let plain = ChatReplyWords.notSentDeliveryWords("Your session ended.")
    #expect(plain.shown == "Not sent · Your session ended.")
    #expect(plain.spoken == "Not sent: Your session ended.")

    let prefixed = ChatReplyWords.notSentDeliveryWords("Not sent: chat is disabled.")
    #expect(prefixed.shown == "Not sent: chat is disabled.")
    #expect(prefixed.spoken == "Not sent: chat is disabled.")

    let empty = ChatReplyWords.notSentDeliveryWords(nil)
    #expect(empty.shown == "Not sent")
}

@Test func joinedMessageIDsAndExpandableWorkGroups() {
    let parts: [LeadWorkPart] = [
        .say(id: "s1", text: "Checking."),
        .message(id: "m9", message: 9, text: "Also check commits"),
        .work(id: "w1", summary: "Read 1 task", calls: [LeadWorkCall(id: "c1", label: "Read 1 task", state: "succeeded")]),
        .message(id: "m12", message: 12, text: "Include releases too"),
    ]
    #expect(ChatReplyWords.joinedMessageIDs(in: parts) == [9, 12])

    let shortOne = [LeadWorkCall(id: "c1", label: "Read “Fix login”", state: "succeeded")]
    #expect(!ChatReplyWords.workGroupIsExpandable(summary: "Read “Fix login”", calls: shortOne))

    let longSummary = "Searched the web for T3 Code and Orca GitHub commits and releases"
    let longOne = [LeadWorkCall(id: "c2", label: longSummary, state: "succeeded")]
    #expect(ChatReplyWords.workGroupIsExpandable(summary: longSummary, calls: longOne))

    let withFound = [LeadWorkCall(id: "c3", label: "Read “Fix login”", found: "finished", state: "succeeded")]
    #expect(ChatReplyWords.workGroupIsExpandable(summary: "Read “Fix login”", calls: withFound))

    let onlyFailed = [LeadWorkCall(id: "c4", label: "Had trouble reading a task", state: "failed", reason: "Not found")]
    #expect(!ChatReplyWords.workGroupIsExpandable(summary: "Read something", calls: onlyFailed))
}

@Test func leadTaskMentionsFollowVisibleReplyOrder() throws {
    let cards = #"""
    [
        {"id":90,"kind":"task","state":"confirmed","label":"Refunds","taskHeadline":"Needs you","lines":[],"links":[],"data":false,"dismissable":false},
        {"id":11,"kind":"control","state":"pending","label":"Orders","taskHeadline":"Working","lines":[],"links":[],"data":false,"dismissable":false},
        {"id":12,"kind":"control","state":"pending","label":"Refunds","taskHeadline":"Needs you","lines":[],"links":[],"data":false,"dismissable":false,
         "taskNeed":{"sentence":"Round each item?","action":"Answer the question"}},
        {"id":13,"kind":"control","state":"pending","label":"Receipts","taskHeadline":"Needs you","lines":[],"links":[],"data":false,"dismissable":false}
    ]
    """#
    let decoded = try JSONDecoder().decode([LeadChatCard].self, from: Data(cards.utf8))
    let items = decoded.map { LeadTaskMention(id: $0.id, task: $0.label, title: $0.label, headline: $0.taskHeadline ?? "", need: $0.taskNeed) }
    let newest = LeadTaskMention.newest(items)
    #expect(!items[0].needsAttention(in: newest))
    #expect(items[2].needsAttention(in: newest))
    #expect(LeadTaskMention.ordered(items, newest: newest).map(\.id) == [12, 13, 90, 11])
    #expect(items[2].spokenLabel == "Needs you, Refunds, Round each item?")
    #expect(items[2].action == "Answer the question")
    #expect(items[3].spokenLabel == "Needs you, Receipts")
    #expect(items[3].action == "Review")
    let order = LeadTaskMention.ordered(items, newest: newest).map(\.id)
    let quiet = LeadTaskMention(id: 12, task: "Refunds", title: "Refunds", headline: "Building", need: nil)
    let refreshed = [items[0], items[1], quiet, items[3]]
    let kept = LeadTaskMention.ordered(refreshed, newest: newest, keeping: order)
    #expect(kept.map(\.id) == order)
    #expect(kept.first?.spokenLabel == "Building, Refunds")
    let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../test/fixtures/lead-needs.json")
    let routes = try JSONDecoder().decode([String: [String]].self, from: Data(contentsOf: file))
    let screens: [String: LeadTaskMention.Destination] = [
        "sign-in": .signIn, "select-agent": .agents, "start-worker": .builders, "waiting": .waiting,
        "inspect-decisions": .questions, "answer-decision": .question(77), "inspect-findings": .finding(7),
        "open-result": .result(8), "approve-scope": .task, "inspect-task": .task,
        "recheck-stopped": .page("/t/t#recheck-stopped"), "inspect-hold": .page("/t/t#holds"),
        "unhold": .page("/t/t#task-actions"), "place-task": .page("/t/t"), "write-scope": .page("/t/t#scope"),
        "repair-dependency": .page("/t/t#run-status"), "repair-capability": .page("/t/t"), "reconcile-run": .page("/r/8"),
        "retry-task": .page("/t/t"), "task-page": .page("/t/t")
    ]
    func mention(_ need: LeadTaskNeed?, _ href: String, phone: Bool) -> LeadTaskMention {
        LeadTaskMention(id: 1, task: "t", title: "Refunds", headline: "Needs you", need: need, href: href,
                        tab: href.hasSuffix("/diff") ? "diff" : nil, phone: phone)
    }
    for (key, pair) in routes {
        try #require(pair.count == 2)
        for (index, code) in pair.enumerated() {
            let phone = index == 1
            let need = LeadTaskNeed(sentence: "Waiting for a decision.", action: code == "waiting" ? "" : "Review",
                                    destination: code, run: 8, decision: 77, finding: 7)
            let target = try #require(screens[code])
            for href in ["/t/t?run=5", "/t/t#findings", "/t/t/diff"] {
                let item = mention(need, href, phone: phone)
                #expect(item.destination == target, "Incorrect destination for \(key)")
                #expect(item.showsAction == (code != "waiting"))
                if !item.showsAction {
                    #expect(item.action == "Open task")
                    #expect(item.spokenLabel == "Needs you, Refunds, Waiting for a decision.")
                }
                if phone && key == "sign-in" { #expect(item.action == "Check again") }
            }
        }
    }
    for phone in [true, false] {
        #expect(mention(nil, "/t/t?run=5", phone: phone).destination == .record(5))
        #expect(mention(nil, "/t/t#findings", phone: phone).destination == .finding(nil))
        #expect(mention(nil, "/t/t/diff", phone: phone).destination == .diff(nil))
        let legacy = LeadTaskNeed(sentence: "Round each item?", action: "Answer")
        #expect(mention(legacy, "/t/t?run=5", phone: phone).destination == .task)
    }
}
