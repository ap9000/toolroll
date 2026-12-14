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
    #expect(ChatReplyWords.cardState("confirmed") == "Done")
    #expect(ChatReplyWords.cardState("refused") == "Not done")
    #expect(ChatReplyWords.cardState("dismissed") == "Dismissed")
    #expect(ChatReplyWords.cardState("expired") == "Expired")
    #expect(ChatReplyWords.cardState("drafting") == "Drafting")
}
