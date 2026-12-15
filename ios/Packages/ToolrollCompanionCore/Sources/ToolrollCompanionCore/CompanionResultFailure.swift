import Foundation

/// Why a result's checks failed, in words a person can decide on: read from the saved log's lines the Mac sends
/// (`task.result`), so it needs nothing new from the Mac. Anything it can't read stays nil rather than guessed.
public struct ResultFailure: Equatable, Sendable {
    /// "1 test failed", "3 tests failed", "1 test timed out", "Some tests failed", or "The checks didn't pass".
    public let headline: String
    /// The last failing test's own name, without its file ("the total rounds half up").
    public let test: String?
    /// What it said ("Expected '$1,204.04' to be '$1,204.05'").
    public let reason: String?
    /// The only failing test ran out of time, which a busy computer can cause on its own.
    public let timedOut: Bool

    public init?(_ checks: ResultCheckOutput?) {
        guard let checks, checks.failed else { return nil }
        let lines = checks.lines.map { $0.plain.trimmingCharacters(in: .whitespaces) }
        let failures = lines.indices.filter { lines[$0].hasPrefix("FAIL ") && lines[$0].contains(" > ") }
        guard let last = failures.last else {
            headline = "The checks didn't pass"
            test = nil
            reason = checks.failingLine.flatMap { at in checks.lines.first { $0.line == at } }.flatMap { Self.said($0.plain) }
            timedOut = false
            return
        }
        test = lines[last].components(separatedBy: " > ").last.flatMap { $0.isEmpty ? nil : $0 }
        let told = lines[(last + 1)...].prefix(4).first { $0.range(of: #"^\w*Error: "#, options: .regularExpression) != nil }
        // The runner's own count; without it, the names listed, unless earlier lines were left out.
        let counted = lines.lazy.compactMap { line -> Int? in
            guard let match = line.range(of: #"Failed Tests \d+"#, options: .regularExpression) else { return nil }
            return Int(line[match].split(separator: " ").last ?? "")
        }.first ?? (checks.cut ? nil : Set(failures.map { lines[$0] }).count)
        // Only the runner's own words, and only when nothing else failed: an assertion about a timeout is a real failure.
        timedOut = counted == 1 && told?.range(of: #"^Error: (Test|Hook) timed out in \d+ms"#, options: .regularExpression) != nil
        reason = timedOut ? Self.ranOut(told ?? "") : told.flatMap(Self.said)
        switch counted {
        case 1?: headline = timedOut ? "1 test timed out" : "1 test failed"
        case let many?: headline = "\(many) tests failed"
        case nil: headline = "Some tests failed"
        }
    }

    /// "Hook timed out in 10000ms." is "It ran out of time after 10 seconds."
    private static func ranOut(_ line: String) -> String {
        guard let found = line.range(of: #"\d+(?=ms)"#, options: .regularExpression), let ms = Int(line[found]), ms >= 1000 else { return "It ran out of time." }
        let seconds = ms / 1000
        return "It ran out of time after \(seconds) second\(seconds == 1 ? "" : "s")."
    }

    private static func said(_ line: String) -> String? {
        var text = line.trimmingCharacters(in: .whitespaces)
        if let kind = text.range(of: #"^\w*Error: "#, options: .regularExpression) { text.removeSubrange(kind) }
        guard let first = text.first else { return nil }
        return first.uppercased() + text.dropFirst()
    }
}

extension StepReview {
    /// Completing is refused and no acceptance of this person's can change that, so Accept is not offered. An exception
    /// with a reason can (an open requirement); a failed check can't.
    public var cannotAccept: Bool {
        guard let accept else { return false }
        // A high-severity finding refuses even an exception (task-status.ts completionBlockersOf).
        return !accept.blockers.isEmpty && (accept.owed != "exception" || accept.blockers.contains { $0.hasPrefix("The automatic review found") })
    }

    /// Its checks failed (task-status.ts completionBlockersOf's own words), rather than are missing or still running.
    public var checksFailed: Bool {
        cannotAccept && accept?.blockers.contains { $0.hasPrefix("Checks failed") } == true
    }
}
