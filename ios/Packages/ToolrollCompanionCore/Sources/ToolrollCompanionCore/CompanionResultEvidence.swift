import CryptoKit
import Foundation
import ToolrollShared

/// What a result's review shows besides its changes (`work.result.v1`, src/companion/reads.ts `task.result`): the proof
/// screenshots and the check's output the web's result shows, read from the same saved evidence. An older Mac doesn't
/// list the feature, and the phone then shows nothing new.
public enum ResultEvidenceFeature {
    public static let flag = "work.result.v1"
    public static let thumbnail = "work.result.thumbnail.v1"
}

// Refreshes must not tear down an open task and its draft when the latest build changes.
public enum LinkedResultSelection: Equatable, Sendable {
    case loading, current, historical

    public mutating func resolve(run: Int, latest: Int?, failed: Bool) {
        guard self == .loading else { return }
        self = !failed && latest == run ? .current : .historical
    }
}

/// `task.result`: one result run's screenshots and its check.
public struct TaskResultEvidence: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let run: Int?
    public let screenshots: [ResultScreenshot]
    public let checks: ResultCheckOutput?
    public private(set) var evidence: ResultEvidenceSummary?
    public private(set) var revision: String?
    public private(set) var proof: [ResultCheckRow]?
    public private(set) var outputArtifact: Int?
    public private(set) var otherOutputs: [String: ResultCheckOutput]?
    public private(set) var unavailableScreens: Int?
    /// Before and after, as the Mac pairs them (CompanionBeforeAfter.swift); nil from an older Mac, or with nothing to pair.
    public private(set) var beforeAfter: [ResultComparison]?

    public init(version: Int, task: String, run: Int?, screenshots: [ResultScreenshot], checks: ResultCheckOutput?, beforeAfter: [ResultComparison]? = nil) {
        self.version = version
        self.task = task
        self.run = run
        self.screenshots = screenshots
        self.checks = checks
        self.beforeAfter = beforeAfter
    }

    public func homeScreenshot(task: String, run: Int) -> ResultScreenshot? {
        guard self.task == task, self.run == run else { return nil }
        return HomeDecision.leadScreenshot(screenshots, caption: \.caption)
    }

    public var isEmpty: Bool {
        screenshots.isEmpty && (beforeAfter?.isEmpty ?? true) && checks == nil && (proof?.isEmpty ?? true) && (unavailableScreens ?? 0) == 0
    }
}

/// When the phone reads a result's evidence again, and how its check shows next to the review's own "checks passed" line.
public enum ResultEvidenceDisplay {
    /// The read's identity. With `run` nil the Mac picks the task's current result, so the task's latest result run is
    /// part of the key too: a retry that ends in another result reads that result's evidence, not the old one's.
    public static func loadKey(scope: String?, task: String, run: Int?, latestRun: Int?, supported: Bool) -> String {
        "\(scope ?? "-")#\(task)#\(run.map(String.init) ?? "-")#\(latestRun.map(String.init) ?? "-")#\(supported)"
    }

    /// The check's output row shows whenever the Mac sent it, passed or failed: open, it gives the command and exit.
    public static func showsChecks(_ evidence: TaskResultEvidence?) -> Bool {
        evidence?.checks != nil
    }

    /// The check's output row stands in for the review's plain "All N checks passed" line, so it is said once and can
    /// be opened. Until (or unless) the Mac sends the output, the plain line stays.
    public static func replacesPassedSummary(_ evidence: TaskResultEvidence?, passedSummary: String?) -> Bool {
        passedSummary != nil && showsChecks(evidence)
    }

    /// The check row's one line: the review's own passed sentence when it stands in for it, else the check's label.
    public static func checksTitle(_ checks: ResultCheckOutput, passedSummary: String?) -> String {
        if checks.status == "passed", let passedSummary { return passedSummary }
        return checks.label
    }
}

/// One verified proof screenshot of the run; its bytes come from `task.result.image` by `artifact`.
public struct ResultScreenshot: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let artifact: Int
    public let caption: String
    public let path: String
    public let mime: String
    public let size: Int

    public var id: Int { artifact }

    /// The agent's caption, or the file's name as words when it wrote none ("evidence/phone-dark.png" is "Phone dark").
    public var title: String {
        guard caption == path else { return caption }
        let name = (path as NSString).lastPathComponent
        let words = (name as NSString).deletingPathExtension.replacingOccurrences(of: #"[-_]+"#, with: " ", options: .regularExpression)
        return words.isEmpty ? caption : words.prefix(1).uppercased() + words.dropFirst()
    }

    public init(artifact: Int, caption: String, path: String, mime: String, size: Int) {
        self.artifact = artifact
        self.caption = caption
        self.path = path
        self.mime = mime
        self.size = size
    }
}

/// The run's check as the result's Checks section reads it, with the saved log's lines up to the one it failed on.
public struct ResultCheckOutput: Codable, Equatable, Sendable {
    public struct Line: Codable, Equatable, Hashable, Sendable {
        public let line: Int
        public let text: String

        public init(line: Int, text: String) {
            self.line = line
            self.text = text
        }

        /// The line as a terminal would show it: a test runner's colour codes are never words.
        public var plain: String {
            text.replacingOccurrences(of: #"\x1B\[[0-9;?]*[ -/]*[@-~]"#, with: "", options: .regularExpression)
        }
    }

    /// `passed`, `failed`, `not-run`, `off`, `running` or `unavailable` (assignment.ts AssignmentChecks).
    public let status: String
    public let exitCode: Int?
    public let command: String?
    public let detail: String?
    /// The saved log's line the check failed on (the last of `lines`).
    public let failingLine: Int?
    public let lines: [Line]
    /// Earlier lines or long lines were left out (the whole log is on the Mac).
    public let cut: Bool

    public init(status: String, exitCode: Int?, command: String?, detail: String?, failingLine: Int?, lines: [Line], cut: Bool) {
        self.status = status
        self.exitCode = exitCode
        self.command = command
        self.detail = detail
        self.failingLine = failingLine
        self.lines = lines
        self.cut = cut
    }

    public var failed: Bool { status == "failed" }

    /// The disclosure's one line, saying the status once: "Check failed · exit 1", "Check passed".
    public var label: String {
        let exit = exitCode.map { " · exit \($0)" } ?? ""
        switch status {
        case "passed": return "Check passed"
        case "failed": return "Check failed\(exit)"
        case "running": return "Check running"
        case "not-run": return "Check didn't finish"
        case "off": return "Checks were off"
        default: return "Check output unavailable"
        }
    }

    /// The opened row's exit line, for every check that has one, a pass included: "Exit 0", "Exit 1".
    public var exitLine: String? { exitCode.map { "Exit \($0)" } }
}

/// One piece of a screenshot (`task.result.image`); `digest` is the whole file's SHA-256.
public struct ResultImagePiece: Codable, Equatable, Sendable {
    public let artifact: Int
    public let mime: String
    public let digest: String
    public let offset: Int
    public let length: Int
    public let total: Int
    public let data: String

    public init(artifact: Int, mime: String, digest: String, offset: Int, length: Int, total: Int, data: String) {
        self.artifact = artifact
        self.mime = mime
        self.digest = digest
        self.offset = offset
        self.length = length
        self.total = total
        self.data = data
    }
}

public enum ResultImageError: Error, Equatable {
    case malformed
}

/// Joins a screenshot's pieces in order; the result is checked against the digest every piece names.
public struct ResultImageAssembler: Sendable {
    /// The Mac's largest piece (reads.ts RESULT_IMAGE_PIECE_BYTES).
    public static let pieceBytes = 256 * 1024
    /// A screenshot is at most this big (evidence.ts SCREENSHOT_BYTE_CAP is far below it).
    public static let maxBytes = 32 * 1024 * 1024

    private var data = Data()
    private var digest: String?
    private var total: Int?

    public init() {}

    public var nextOffset: Int { data.count }
    public var isComplete: Bool { total.map { data.count >= $0 } ?? false }

    public mutating func add(_ piece: ResultImagePiece) throws {
        guard piece.offset == data.count, piece.total >= 0, piece.total <= Self.maxBytes,
              digest == nil || digest == piece.digest, total == nil || total == piece.total,
              let bytes = Data(base64Encoded: piece.data), bytes.count == piece.length,
              data.count + bytes.count <= piece.total else { throw ResultImageError.malformed }
        digest = piece.digest
        total = piece.total
        data.append(bytes)
    }

    public func finish() throws -> Data {
        guard isComplete, let digest else { throw ResultImageError.malformed }
        let actual = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard actual == digest else { throw ResultImageError.malformed }
        return data
    }

    public static func load(thumbnail: Bool, read: (Int, Bool) async throws -> ResultImagePiece) async throws -> Data {
        if thumbnail {
            do { return try await assemble { try await read($0, true) } }
            catch let error as CompanionRPCError where [CompanionRPCError.notFound, "busy"].contains(error.code) {
                // Long captures can exceed the Mac's preview bounds. Start the original with its own digest.
            }
        }
        return try await assemble { try await read($0, false) }
    }

    /// Reads pieces one after another until the screenshot is whole.
    public static func assemble(read: (Int) async throws -> ResultImagePiece) async throws -> Data {
        var assembler = ResultImageAssembler()
        repeat {
            try Task.checkCancellation()
            let piece = try await PictureReads.retry { try await read(assembler.nextOffset) }
            try assembler.add(piece)
            if piece.length == 0 { break }
        } while !assembler.isComplete
        return try assembler.finish()
    }
}

public actor PictureReads {
    public static let shared = PictureReads()
    private var active = 0
    private var queue: [(UUID, CheckedContinuation<Void, Error>)] = []

    public func load<T: Sendable>(opened: Bool = false, _ read: @Sendable () async throws -> T) async throws -> T {
        if active < 2 {
            active += 1
        } else {
            let id = UUID()
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (wait: CheckedContinuation<Void, Error>) in
                    queue.insert((id, wait), at: opened ? 0 : queue.count)
                }
            } onCancel: { Task { await self.cancel(id) } }
        }
        defer {
            if queue.isEmpty { active -= 1 } else { queue.removeFirst().1.resume() }
        }
        try Task.checkCancellation()
        return try await read()
    }

    private func cancel(_ id: UUID) {
        if let index = queue.firstIndex(where: { $0.0 == id }) {
            queue.remove(at: index).1.resume(throwing: CancellationError())
        }
    }

    public struct Offline: Error { public init() {} }

    public static func checkForeground(_ active: Bool) throws {
        try Task.checkCancellation()
        if !active { throw CancellationError() }
    }

    static func retry<T>(_ read: () async throws -> T) async throws -> T {
        var delay = 250
        while true {
            try Task.checkCancellation()
            do { return try await read() }
            catch {
                switch error {
                case is Offline, CompanionConnectionError.closed, CompanionConnectionError.unreachable: break
                case let rpc as CompanionRPCError where [CompanionRPCError.deadlineExceeded, CompanionRPCError.idleTimeout, CompanionRPCError.tooManyStreams, "busy"].contains(rpc.code): break
                default: throw error
                }
                guard delay <= 1000 else { throw error }
                try await Task.sleep(for: .milliseconds(delay))
                delay *= 2
            }
        }
    }
}
