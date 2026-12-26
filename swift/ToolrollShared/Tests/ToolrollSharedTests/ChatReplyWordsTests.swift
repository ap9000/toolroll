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
