import Testing
@testable import ToolrollCompanionCore

private func output(_ lines: [String], status: String = "failed", cut: Bool = false) -> ResultCheckOutput {
    ResultCheckOutput(status: status, exitCode: status == "failed" ? 1 : 0, command: "npm test", detail: nil, failingLine: lines.count,
                      lines: lines.enumerated().map { .init(line: $0.offset + 1, text: $0.element) }, cut: cut)
}

@Test("A failed test is named with what it said")
func failureNamesTheTest() throws {
    let failure = try #require(ResultFailure(output([" ✓ a.test.ts (2 tests)", " FAIL  src/totals.test.ts > totals > the total rounds half up",
                                                     "AssertionError: expected '$1,204.04' to be '$1,204.05'"])))
    #expect(failure.headline == "1 test failed")
    #expect(failure.test == "the total rounds half up")
    #expect(failure.reason == "Expected '$1,204.04' to be '$1,204.05'")
    #expect(!failure.timedOut)
}

@Test("A timeout is said as a timeout")
func failureSaysTimeout() throws {
    let failure = try #require(ResultFailure(output(["⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯", "", " FAIL  src/reads.test.ts > reads > terms keep their data",
                                                     "Error: Hook timed out in 10000ms."], cut: true)))
    #expect(failure.headline == "1 test timed out")
    #expect(failure.timedOut)
}

@Test("The count is the runner's, and never guessed from a cut log")
func failureCounts() {
    let fail = [" FAIL  a.test.ts > one", "Error: no"]
    #expect(ResultFailure(output(["Failed Tests 3"] + fail, cut: true))?.headline == "3 tests failed")
    #expect(ResultFailure(output(fail, cut: true))?.headline == "Some tests failed")
    #expect(ResultFailure(output(fail + [" FAIL  a.test.ts > two", "Error: no"]))?.headline == "2 tests failed")
}

@Test("A failure that isn't a test shows its own line; a pass has none")
func failureWithoutATest() {
    let failure = ResultFailure(output(["src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'."]))
    #expect(failure?.headline == "The checks didn't pass")
    #expect(failure?.test == nil)
    #expect(failure?.reason?.contains("TS2322") == true)
    #expect(ResultFailure(output([], status: "passed")) == nil)
    #expect(ResultFailure(nil) == nil)
}

@Test("A test runner's colours never show as words, or hide the failing test")
func failureReadsThroughColours() throws {
    let esc = "\u{1B}"
    let coloured = output(["\(esc)[41m\(esc)[1m FAIL \(esc)[22m\(esc)[49m src/reads.test.ts\(esc)[2m > \(esc)[22mterms keep their data", "\(esc)[31m\(esc)[1mError\(esc)[22m: Hook timed out in 10000ms.\(esc)[39m"])
    let failure = try #require(ResultFailure(coloured))
    #expect(failure.headline == "1 test timed out")
    #expect(failure.test == "terms keep their data")
    #expect(failure.reason == "It ran out of time after 10 seconds.")
}

@Test("A screenshot without a caption is named by its file, in words")
func screenshotTitles() {
    let bare = ResultScreenshot(artifact: 1, caption: "evidence/phone-dark.png", path: "evidence/phone-dark.png", mime: "image/png", size: 1)
    #expect(bare.title == "Phone dark")
    #expect(ResultScreenshot(artifact: 1, caption: "Every row lines up", path: "evidence/a.png", mime: "image/png", size: 1).title == "Every row lines up")
}

@Test("An assertion about a timeout, or a timeout among other failures, is not excused as a busy computer")
func failureNeverExcusesMore() {
    let assertion = ResultFailure(output([" FAIL  a.test.ts > connects", "AssertionError: expected 'timed out' to equal 'connected'"]))
    #expect(assertion?.timedOut == false)
    #expect(assertion?.reason == "Expected 'timed out' to equal 'connected'")
    let among = ResultFailure(output([" FAIL  a.test.ts > one", "AssertionError: no", " FAIL  a.test.ts > two", "Error: Test timed out in 5000ms."]))
    #expect(among?.headline == "2 tests failed")
    #expect(among?.timedOut == false)
}

@Test("Accept is offered only when it could succeed")
func acceptOnlyWhenItCould() {
    func review(_ owed: String?, _ blockers: [String]) -> StepReview {
        StepReview(run: 1, receipt: "r", source: "s", accept: .init(owed: owed, blockers: blockers, needs: nil))
    }
    #expect(!review(nil, []).cannotAccept)
    #expect(!review("person-check", []).cannotAccept)
    #expect(!review("exception", ["1 requirement isn't met yet."]).cannotAccept)
    #expect(review("exception", ["1 requirement isn't met yet.", "The automatic review found a high-severity problem. Send it back before accepting it."]).cannotAccept)
    let failed = review(nil, ["Checks failed (exit 1). Fix them and run checks again, or send it back."])
    #expect(failed.cannotAccept && failed.checksFailed)
    let waiting = review("person-check", ["Its project check hasn't finished yet. Accept it once it passes."])
    #expect(waiting.cannotAccept && !waiting.checksFailed)
}
