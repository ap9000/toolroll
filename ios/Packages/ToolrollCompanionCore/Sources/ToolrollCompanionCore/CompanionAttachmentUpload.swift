import CryptoKit
import Foundation

// MARK: - Wire shapes (chat.attach.v1)

/// What one upload promises the Mac (`chat.upload.begin`). The same key with the same promise resumes; another promise
/// under the same key is a conflict.
public struct ChatUploadPromise: Codable, Equatable, Sendable {
    public let idempotencyKey: String
    public let kind: String
    public let mime: String
    public let filename: String
    public let sha256: String
    public let bytes: Int
    /// A PDF page: its PDF's sha256 and its number (1-based).
    public let source: String?
    public let page: Int?

    public init(idempotencyKey: String, kind: String, mime: String, filename: String, sha256: String, bytes: Int, source: String? = nil, page: Int? = nil) {
        self.idempotencyKey = idempotencyKey
        self.kind = kind
        self.mime = mime
        self.filename = filename
        self.sha256 = sha256
        self.bytes = bytes
        self.source = source
        self.page = page
    }

    private enum CodingKeys: String, CodingKey { case idempotencyKey, kind, mime, filename, sha256, bytes, source, page }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(idempotencyKey, forKey: .idempotencyKey)
        try c.encode(kind, forKey: .kind)
        try c.encode(mime, forKey: .mime)
        try c.encode(filename, forKey: .filename)
        try c.encode(sha256, forKey: .sha256)
        try c.encode(bytes, forKey: .bytes)
        try c.encodeIfPresent(source, forKey: .source)
        try c.encodeIfPresent(page, forKey: .page)
    }
}

/// `chat.upload.begin`'s answer: where the upload stands on the Mac.
public struct ChatUploadState: Codable, Equatable, Sendable {
    public let uploadId: String
    public let partBytes: Int
    public let received: Int
    /// Set when it already finished (a repeat of a finished upload).
    public let attachment: PhoneChatAttachment?

    public init(uploadId: String, partBytes: Int, received: Int, attachment: PhoneChatAttachment? = nil) {
        self.uploadId = uploadId
        self.partBytes = partBytes
        self.received = received
        self.attachment = attachment
    }
}

public struct ChatUploadPartResult: Codable, Equatable, Sendable {
    public let received: Int
    public init(received: Int) { self.received = received }
}

public struct ChatUploadFinishResult: Codable, Equatable, Sendable {
    public let attachment: PhoneChatAttachment
    public init(attachment: PhoneChatAttachment) { self.attachment = attachment }
}

/// One piece of an attachment (`chat.attachment.read`), with the whole file's hash to check the join.
public struct ChatAttachmentPiece: Codable, Equatable, Sendable {
    public let sha256: String
    public let bytes: Int
    public let mime: String
    public let offset: Int
    public let length: Int
    public let data: String

    public init(sha256: String, bytes: Int, mime: String, offset: Int, length: Int, data: String) {
        self.sha256 = sha256
        self.bytes = bytes
        self.mime = mime
        self.offset = offset
        self.length = length
        self.data = data
    }
}

public enum ChatAttachmentVariant: String, Codable, Sendable {
    case full
    case thumb
}

public enum ChatAttachmentLimits {
    /// One part's bytes: base64 of this plus the request around it fits one 60,000-byte frame.
    public static let partBytes = 43_000
    /// One read piece.
    public static let pieceBytes = 256 * 1024
    /// The Mac's ceilings (it checks again).
    public static let imageBytes = 4 * 1024 * 1024
    public static let textBytes = 1024 * 1024
    public static let pdfBytes = 10 * 1024 * 1024
    /// Uploads at a time from this phone.
    public static let concurrentUploads = 2
}

// MARK: - Pacing

/// Upload pacing, under the relay's phone-up allowance (4 MiB a minute, 1 MiB burst, 600 frames a minute — exceeding it
/// closes the connection), with room left for everything else the phone sends. One pacer for all uploads.
public struct ChatUploadPacer: Sendable {
    public static let bytesPerMinute: Double = 3.5 * 1024 * 1024
    public static let burstBytes: Double = 768 * 1024
    public static let framesPerMinute: Double = 480
    public static let burstFrames: Double = 96

    private var bytes: Double
    private var frames: Double
    private var at: Date

    public init(now: Date) {
        bytes = Self.burstBytes
        frames = Self.burstFrames
        at = now
    }

    /// How long to wait before sending a part of `size` bytes (encrypted size ≈ base64 of it), then takes it.
    public mutating func reserve(size: Int, now: Date) -> TimeInterval {
        refill(now: now)
        let cost = Double((size + 2) / 3 * 4 + 200)
        let byteWait = bytes >= cost ? 0 : (cost - bytes) / (Self.bytesPerMinute / 60)
        let frameWait = frames >= 1 ? 0 : (1 - frames) / (Self.framesPerMinute / 60)
        let wait = max(byteWait, frameWait)
        // Taken now (going negative): the next reservation waits for it to refill.
        bytes -= cost
        frames -= 1
        return wait
    }

    private mutating func refill(now: Date) {
        let elapsed = max(0, now.timeIntervalSince(at))
        at = now
        bytes = min(Self.burstBytes, bytes + elapsed * Self.bytesPerMinute / 60)
        frames = min(Self.burstFrames, frames + elapsed * Self.framesPerMinute / 60)
    }
}

/// The one pacer every upload of this app shares.
public actor ChatUploadPacing {
    public static let shared = ChatUploadPacing()
    private var pacer = ChatUploadPacer(now: Date())

    public func wait(for size: Int) async throws {
        let delay = pacer.reserve(size: size, now: Date())
        if delay > 0 { try await Task.sleep(for: .milliseconds(Int(delay * 1000))) }
    }
}

// MARK: - The upload

public enum ChatUploadError: Error, Equatable, Sendable {
    /// The Mac refused the file, in its words (final: attaching again makes a new upload).
    case refused(code: String, message: String)
    /// The connection kept failing (retry later with the same key: the Mac keeps what it has).
    case interrupted
}

/// Sends one prepared file: begin (or resume), the remaining parts at the Mac's offset, then finish. A part refused for
/// its offset (a part that did arrive while its answer was lost) begins again with the same key to learn where the Mac
/// is. Network trouble retries a few times, then gives up as `.interrupted` with nothing lost on the Mac.
public struct ChatUploader: Sendable {
    public typealias Call<T> = @Sendable () async throws -> T

    public let begin: @Sendable (ChatUploadPromise) async throws -> ChatUploadState
    public let part: @Sendable (_ uploadId: String, _ offset: Int, _ data: Data) async throws -> ChatUploadPartResult
    public let finish: @Sendable (_ uploadId: String) async throws -> ChatUploadFinishResult
    public let pace: @Sendable (_ size: Int) async throws -> Void
    public let retries: Int

    public init(begin: @escaping @Sendable (ChatUploadPromise) async throws -> ChatUploadState,
                part: @escaping @Sendable (String, Int, Data) async throws -> ChatUploadPartResult,
                finish: @escaping @Sendable (String) async throws -> ChatUploadFinishResult,
                pace: @escaping @Sendable (Int) async throws -> Void = { try await ChatUploadPacing.shared.wait(for: $0) },
                retries: Int = 4) {
        self.begin = begin
        self.part = part
        self.finish = finish
        self.pace = pace
        self.retries = retries
    }

    /// The codes that mean the file itself was refused (attach it again), not that the connection failed.
    static func isRefusal(_ code: String) -> Bool {
        switch code {
        case CompanionRPCError.deadlineExceeded, CompanionRPCError.invalidResponse, "handler_error", "memory_limit", "busy", ChatErrorCode.wrongOffset, ChatErrorCode.incomplete:
            return false
        default:
            return true
        }
    }

    /// `begun` is told the Mac's upload id as soon as the Mac names it (before any part), so a removed or abandoned upload
    /// can be cancelled on the Mac by that id — never by the attachment id it may later become.
    public func upload(_ data: Data, promise: ChatUploadPromise, begun: @escaping @Sendable (String) -> Void = { _ in },
                       progress: @escaping @Sendable (Double) -> Void = { _ in }) async throws -> PhoneChatAttachment {
        var failures = 0
        while true {
            try Task.checkCancellation()
            do {
                let state = try await begin(promise)
                begun(state.uploadId)
                if let done = state.attachment { progress(1); return done }
                var offset = state.received
                let size = max(1, min(state.partBytes, ChatAttachmentLimits.partBytes))
                progress(Double(offset) / Double(max(1, data.count)))
                while offset < data.count {
                    try Task.checkCancellation()
                    let end = min(data.count, offset + size)
                    let piece = data.subdata(in: offset..<end)
                    try await pace(piece.count)
                    let answer = try await part(state.uploadId, offset, piece)
                    offset = answer.received
                    failures = 0
                    progress(Double(offset) / Double(max(1, data.count)))
                }
                let finished = try await finish(state.uploadId)
                progress(1)
                return finished.attachment
            } catch let error as CompanionRPCError {
                if Self.isRefusal(error.code) { throw ChatUploadError.refused(code: error.code, message: error.message) }
                // A wrong offset or an incomplete file: begin again with the same key (the Mac says where it is).
                if error.code == ChatErrorCode.wrongOffset || error.code == ChatErrorCode.incomplete { continue }
                failures += 1
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                failures += 1
            }
            if failures > retries { throw ChatUploadError.interrupted }
            try await Task.sleep(for: .milliseconds(400 * (1 << min(failures, 4))))
        }
    }
}

public enum ChatAttachmentHash {
    public static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

/// Reads a whole attachment in pieces and checks the join against the Mac's hash.
public enum ChatAttachmentDownload {
    public static func read(id: String, variant: ChatAttachmentVariant,
                            piece: @Sendable (_ offset: Int) async throws -> ChatAttachmentPiece) async throws -> (data: Data, mime: String) {
        var data = Data()
        var offset = 0
        var expected: (sha: String, bytes: Int, mime: String)?
        repeat {
            let next = try await PictureReads.retry { try await piece(offset) }
            guard next.offset == offset, let chunk = Data(base64Encoded: next.data), chunk.count == next.length else {
                throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "That attachment didn't arrive intact.")
            }
            if let expected, expected.sha != next.sha256 || expected.bytes != next.bytes {
                throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "That attachment changed while it was read.")
            }
            expected = (next.sha256, next.bytes, next.mime)
            data.append(chunk)
            offset += chunk.count
            if chunk.isEmpty { break }
        } while offset < (expected?.bytes ?? 0)
        guard let expected, data.count == expected.bytes, ChatAttachmentHash.sha256(data) == expected.sha else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "That attachment didn't arrive intact.")
        }
        return (data, expected.mime)
    }
}

// MARK: - Files for Quick Look and Share

/// Writes a downloaded attachment where Quick Look and Share can open it, inside one private folder only. Everything that
/// names the file came from the Mac, so none of it is trusted as a path: the folder is the attachment's hash only when it
/// is exactly 64 lowercase hex characters (anything else is refused), the name is a sanitized last path component
/// (no separators, no "..", no leading dot, at most 120 characters) with an extension Quick Look reads for its type, the
/// final path is checked to be inside the root after resolving links, an existing link at the target is never followed,
/// and the bytes must hash to the attachment's own hash.
public enum ChatAttachmentFiles {
    public enum Refusal: Error, Equatable, Sendable {
        case badHash
        case changedBytes
        case outsideFolder
    }

    /// A name safe to write under: the last component, no control or reserved characters, no leading dots, capped.
    public static func safeName(_ raw: String, mime: String) -> String {
        let last = raw.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        var name = String(last.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) && !":*?\"<>|".unicodeScalars.contains($0) })
        while name.hasPrefix(".") { name.removeFirst() }
        name = name.trimmingCharacters(in: .whitespaces)
        if name.isEmpty || name == ".." { name = "Attachment" }
        if name.count > 120 { name = String(name.prefix(120)) }
        // Quick Look previews by extension: give each type one it reads.
        let ext = (name as NSString).pathExtension.lowercased()
        let wanted: [String]
        switch mime {
        case "application/pdf": wanted = ["pdf"]
        case "image/jpeg": wanted = ["jpg", "jpeg"]
        case "image/png": wanted = ["png"]
        case "application/json": wanted = ["json"]
        case "text/markdown": wanted = ["md", "markdown"]
        default: wanted = ["txt"]
        }
        return wanted.contains(ext) ? name : name + "." + wanted[0]
    }

    @discardableResult
    public static func write(_ data: Data, sha256: String, filename: String, mime: String, root: URL) throws -> URL {
        guard sha256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { throw Refusal.badHash }
        guard ChatAttachmentHash.sha256(data) == sha256 else { throw Refusal.changedBytes }
        let fm = FileManager.default
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        let base = root.resolvingSymlinksInPath().standardizedFileURL
        let folder = base.appendingPathComponent(sha256, isDirectory: true)
        // The folder is ours: never a link someone left there.
        if let kind = try? fm.attributesOfItem(atPath: folder.path)[.type] as? FileAttributeType, kind != .typeDirectory { try fm.removeItem(at: folder) }
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent(safeName(filename, mime: mime))
        let resolvedFolder = url.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path
        guard resolvedFolder == folder.standardizedFileURL.path, resolvedFolder.hasPrefix(base.path + "/") else { throw Refusal.outsideFolder }
        // An existing entry at the target (a file or a planted link) is replaced, never written through.
        if (try? fm.attributesOfItem(atPath: url.path)) != nil { try fm.removeItem(at: url) }
        #if os(iOS)
        try data.write(to: url, options: [.withoutOverwriting, .completeFileProtection])
        #else
        try data.write(to: url, options: [.withoutOverwriting])
        #endif
        return url
    }
}

// MARK: - Cancelling uploads

/// The Mac's upload ids of the files in the composer (a file's own and each of its PDF pages'), and the cancellations the
/// Mac hasn't confirmed yet. Removing a file cancels every upload it began — finished, under way or interrupted — and a
/// cancellation that fails is kept to try again (never silently dropped).
public struct ChatUploadLedger: Equatable, Sendable {
    private var byItem: [UUID: [String]] = [:]
    public private(set) var unconfirmed: [String] = []

    public init() {}

    /// The Mac named an upload for this composer item.
    public mutating func began(_ uploadId: String, for item: UUID) {
        if !(byItem[item] ?? []).contains(uploadId) { byItem[item, default: []].append(uploadId) }
    }

    public func uploads(of item: UUID) -> [String] { byItem[item] ?? [] }

    /// The item was removed: every upload it began is to be cancelled (with any still unconfirmed from before).
    public mutating func remove(_ item: UUID) -> [String] {
        let ids = byItem.removeValue(forKey: item) ?? []
        for id in ids where !unconfirmed.contains(id) { unconfirmed.append(id) }
        return unconfirmed
    }

    /// The item was sent: its uploads are the message's now, not to be cancelled.
    public mutating func sent(_ item: UUID) { byItem.removeValue(forKey: item) }

    /// The Mac confirmed this cancellation (or the upload is gone there already).
    public mutating func confirmed(_ uploadId: String) { unconfirmed.removeAll { $0 == uploadId } }

    public mutating func forgetAll() { byItem = [:]; unconfirmed = [] }
}

// MARK: - Reading a picked file

/// A file picked in Files, read with a bound: its size is checked first (when the file system says it), then at most
/// `limit + 1` bytes are read, so a multi-gigabyte log is refused without ever being loaded. Run it off the main actor.
public enum ChatFileReader {
    public static func read(_ url: URL, limit: Int) throws -> Data {
        if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > limit {
            throw ChatPrepError.tooLarge(limitMB: max(1, limit / (1024 * 1024)))
        }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var data = Data()
        while data.count <= limit {
            let want = min(256 * 1024, limit + 1 - data.count)
            guard want > 0, let chunk = try handle.read(upToCount: want), !chunk.isEmpty else { break }
            data.append(chunk)
        }
        if data.count > limit { throw ChatPrepError.tooLarge(limitMB: max(1, limit / (1024 * 1024))) }
        return data
    }
}

/// The ledger behind one cancellation worker. `drain` cancels every unconfirmed upload id — including ones a removal adds
/// while a cancellation is awaiting the Mac — and only stops once none is left that it hasn't tried this time. Failed ids
/// stay in the ledger for the next drain (the Mac coming back). A second drain while one runs returns at once: the running
/// one picks up whatever was added.
public actor ChatUploadCanceller {
    private var ledger = ChatUploadLedger()
    private var draining = false

    public init() {}

    public func began(_ uploadId: String, for item: UUID) { ledger.began(uploadId, for: item) }
    public func uploads(of item: UUID) -> [String] { ledger.uploads(of: item) }
    public func remove(_ item: UUID) { _ = ledger.remove(item) }
    public func sent(_ item: UUID) { ledger.sent(item) }
    public func forgetAll() { ledger.forgetAll() }
    public var unconfirmed: [String] { ledger.unconfirmed }

    /// `cancel` answers whether the Mac confirmed it (or it is gone there). Returns the ids that failed this time.
    @discardableResult
    public func drain(_ cancel: @Sendable (String) async -> Bool) async -> [String] {
        guard !draining else { return [] }
        draining = true
        defer { draining = false }
        var failed: [String] = []
        while let next = ledger.unconfirmed.first(where: { !failed.contains($0) }) {
            if await cancel(next) { ledger.confirmed(next) } else { failed.append(next) }
        }
        return failed
    }
}

@MainActor
public final class AttachmentReads {
    private struct Flight {
        let id: UUID
        let task: Task<Data?, Never>
        var readers: Int
    }

    private var flights: [String: Flight] = [:]
    public init() {}

    func readers(_ key: String) -> Int { flights[key]?.readers ?? 0 }

    public func load(_ key: String, read: @escaping @Sendable () async -> Data?) async -> Data? {
        guard !Task.isCancelled else { return nil }
        let flight: Flight
        if let running = flights[key] {
            flight = running
            flights[key]?.readers += 1
        } else {
            let id = UUID()
            let task = Task {
                let result = await read()
                if flights[key]?.id == id { flights[key] = nil }
                return result
            }
            flight = Flight(id: id, task: task, readers: 1)
            flights[key] = flight
        }
        return await withTaskCancellationHandler {
            let result = await flight.task.value
            return Task.isCancelled || flight.task.isCancelled ? nil : result
        } onCancel: {
            Task { @MainActor in
                guard self.flights[key]?.id == flight.id else { return }
                self.flights[key]?.readers -= 1
                if self.readers(key) == 0 {
                    self.flights[key] = nil
                    flight.task.cancel()
                }
            }
        }
    }

    public func cancel(_ key: String) {
        flights.removeValue(forKey: key)?.task.cancel()
    }

    public func cancelAll() {
        let old = flights
        flights.removeAll()
        for flight in old.values { flight.task.cancel() }
    }
}
