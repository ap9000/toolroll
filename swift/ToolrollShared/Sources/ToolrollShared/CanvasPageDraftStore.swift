import CryptoKit
import Foundation

public struct CanvasPageDraft: Codable, Equatable, Sendable {
    public var edit: CanvasPageEdit
    public var earlier: String?

    public init(edit: CanvasPageEdit, earlier: String? = nil) {
        self.edit = edit
        self.earlier = earlier
    }

    var fits: Bool {
        edit.title.utf16.count <= 200 && edit.body.utf8.count <= 256 * 1024 &&
            (earlier?.utf8.count ?? 0) <= 256 * 1024 + 601
    }
}

/// One directory per pairing, or per Mac app with a separate prefix for each sign-in.
@MainActor public final class CanvasPageDraftStore {
    private let directory: URL
    private let session: String
    private let whileLive: (() throws -> Void) throws -> Bool
    private var ended = false
    public init(directory: URL, session: String = "", whileLive: @escaping (() throws -> Void) throws -> Bool = { try $0(); return true }) {
        self.directory = directory
        self.session = SHA256.hash(data: Data(session.utf8)).map { String(format: "%02x", $0) }.joined()
        self.whileLive = whileLive
    }

    private func file(_ owner: String, _ project: String, _ slug: String?) -> URL {
        let digest = SHA256.hash(data: Data("\(owner)\u{0}\(project)\u{0}\(slug ?? "")".utf8))
        return directory.appendingPathComponent(session + "-" + digest.map { String(format: "%02x", $0) }.joined() + ".json")
    }

    private func prune(now: Date, keeping: URL? = nil) throws {
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey, .isRegularFileKey]
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys))
        var live: [(URL, Date)] = []
        for url in files where url.pathExtension == "json" && url != keeping {
            let info = try url.resourceValues(forKeys: keys)
            if url.lastPathComponent.hasPrefix(session + "-"), info.isRegularFile == true, let size = info.fileSize, size <= 4 * 1024 * 1024,
               let date = info.contentModificationDate, (0..<86400).contains(now.timeIntervalSince(date)) {
                live.append((url, date))
            } else {
                try FileManager.default.removeItem(at: url)
            }
        }
        for (url, _) in live.sorted(by: { $0.1 > $1.1 }).dropFirst(keeping == nil ? 8 : 7) {
            try FileManager.default.removeItem(at: url)
        }
    }

    public func load(owner: String, project: String, slug: String?, now: Date = Date()) -> CanvasPageDraft? {
        guard !ended else { return nil }
        var result: CanvasPageDraft?
        _ = try? whileLive {
            try prune(now: now)
            let data = try Data(contentsOf: file(owner, project, slug))
            let draft = try JSONDecoder().decode(CanvasPageDraft.self, from: data)
            guard draft.fits, draft.edit.owner == owner, draft.edit.project == project,
                  (draft.edit.expectedDigest == nil ? nil : draft.edit.slug) == slug else { return }
            result = draft
        }
        return result
    }

    /// Keep the current file as the save base, including when the version predates its attachments.
    public func stageVersion(_ version: CanvasPageHistory, ref: String, for detail: CanvasPageDetail) throws {
        guard detail.canEdit == true, let owner = detail.draftScope else { throw CanvasPageHistory.Failure("invalid") }
        let text = try version.document(for: ref)
        let project = detail.project.id, page = detail.page
        guard load(owner: owner, project: project, slug: page.slug) == nil,
              !FileManager.default.fileExists(atPath: file(owner, project, page.slug).path) else {
            throw CanvasPageHistory.Failure("draft")
        }
        let edit = CanvasPageEdit(project: project, owner: owner, slug: page.slug,
                                  title: text.title, body: text.body, expectedDigest: page.digest)
        do { try save(CanvasPageDraft(edit: edit)) }
        catch { throw CanvasPageHistory.Failure("storage") }
    }

    public func save(_ draft: CanvasPageDraft) throws {
        guard !ended, draft.fits, try whileLive({ try write(draft) }) else { throw CancellationError() }
    }

    private func write(_ draft: CanvasPageDraft) throws {
        let edit = draft.edit
        var url = file(edit.owner, edit.project, edit.expectedDigest == nil ? nil : edit.slug)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        var folder = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
        if !FileManager.default.fileExists(atPath: url.path) { try prune(now: Date(), keeping: url) }
        let data = try JSONEncoder().encode(draft)
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        #endif
        try url.setResourceValues(values)
    }

    // Another window may have continued the draft while this one was saving.
    public func removeIfMatching(_ draft: CanvasPageDraft) {
        guard !ended else { return }
        let edit = draft.edit
        let url = file(edit.owner, edit.project, edit.expectedDigest == nil ? nil : edit.slug)
        _ = try? whileLive {
            let info = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            guard info.isRegularFile == true, let size = info.fileSize, size <= 4 * 1024 * 1024,
                  try JSONDecoder().decode(CanvasPageDraft.self, from: Data(contentsOf: url)) == draft else { return }
            try FileManager.default.removeItem(at: url)
        }
    }

    public func remove(owner: String, project: String, slug: String?) {
        guard !ended else { return }
        _ = try? whileLive { try FileManager.default.removeItem(at: file(owner, project, slug)) }
    }

    public func endSession() {
        guard !ended else { return }
        ended = true
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        for url in files where url.lastPathComponent.hasPrefix(session + "-") {
            try? FileManager.default.removeItem(at: url)
        }
    }
}
