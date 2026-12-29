import CoreGraphics
import Foundation
import ImageIO
import enum ToolrollShared.ChatImageLimits
import Testing
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif
@testable import ToolrollCompanionCore

// MARK: - Fixtures

/// A plain RGB image of `width` × `height`.
private func makeImage(width: Int, height: Int) -> CGImage {
    let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    context.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.setFillColor(CGColor(red: 0.9, green: 0.3, blue: 0.1, alpha: 1))
    context.fill(CGRect(x: width / 4, y: height / 4, width: width / 2, height: height / 2))
    return context.makeImage()!
}

/// The image encoded as `type` (HEIC when this Mac can write it, else JPEG) with a GPS position and Exif in its metadata.
private func photoWithLocation(width: Int, height: Int, type: UTType) -> Data {
    let out = NSMutableData()
    let destination = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil)!
    let properties: [CFString: Any] = [
        kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 25.2048, kCGImagePropertyGPSLatitudeRef: "N",
                                        kCGImagePropertyGPSLongitude: 55.2708, kCGImagePropertyGPSLongitudeRef: "E"],
        kCGImagePropertyExifDictionary: [kCGImagePropertyExifUserComment: "taken at home"],
        kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFModel: "iPhone"],
    ]
    CGImageDestinationAddImage(destination, makeImage(width: width, height: height), properties as CFDictionary)
    // ImageIO can advertise HEIC even when its encoder service is unavailable.
    if !CGImageDestinationFinalize(destination), type == .heic {
        return photoWithLocation(width: width, height: height, type: .jpeg)
    }
    return out as Data
}

private var heicOrJPEG: UTType {
    let writable = (CGImageDestinationCopyTypeIdentifiers() as? [String]) ?? []
    return writable.contains(UTType.heic.identifier) ? .heic : .jpeg
}

private func gps(of data: Data) -> [CFString: Any]? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return nil }
    return properties[kCGImagePropertyGPSDictionary] as? [CFString: Any]
}

// MARK: - Photos

@Test("A photo with a location (HEIC where this Mac writes it) comes out as a JPEG with no GPS, Exif or XMP segment")
func photoLosesLocation() throws {
    let original = photoWithLocation(width: 800, height: 600, type: heicOrJPEG)
    #expect(gps(of: original) != nil)
    let prepared = try ChatImagePrep.prepare(original, filename: "IMG_0042.HEIC")
    #expect(prepared.mime == "image/jpeg")
    #expect(prepared.filename == "IMG_0042.jpg")
    #expect(prepared.data.starts(with: Data([0xff, 0xd8, 0xff])))
    #expect(gps(of: prepared.data) == nil)
    #expect(!JPEGMetadata.carriesMetadata(prepared.data))
    #expect(!JPEGMetadata.segments(prepared.data).contains { $0.marker == 0xe1 })
    #expect(prepared.sha256 == ChatAttachmentHash.sha256(prepared.data))
}

@Test("The downscale bound holds: at most 2,048 px on the long edge and at most 4 MiB")
func photoDownscaleBound() throws {
    let big = photoWithLocation(width: 4_032, height: 3_024, type: .jpeg)
    let prepared = try ChatImagePrep.prepare(big)
    let full = try ChatImagePrep.prepare(big, fullResolution: true)
    #expect(full.pixelSize == CGSize(width: 4032, height: 3024))
    #expect(!JPEGMetadata.carriesMetadata(full.data))
    let size = try #require(prepared.pixelSize)
    #expect(max(size.width, size.height) <= CGFloat(ChatImagePrep.maxPixels))
    #expect(max(size.width, size.height) == 2_048)
    #expect(prepared.data.count <= ChatAttachmentLimits.imageBytes)
    // A small photo is not enlarged.
    let small = try ChatImagePrep.prepare(photoWithLocation(width: 300, height: 200, type: .jpeg))
    #expect(small.pixelSize == CGSize(width: 300, height: 200))
}

@Test("Stripping keeps the frame, its tables and a colour profile, and drops Exif, XMP, IPTC and comments")
func jpegStripPolicy() {
    func seg(_ marker: UInt8, _ body: Data) -> Data {
        var out = Data([0xff, marker, UInt8((body.count + 2) >> 8), UInt8((body.count + 2) & 0xff)])
        out.append(body)
        return out
    }
    var jpeg = Data([0xff, 0xd8])
    jpeg.append(seg(0xe0, Data("JFIF\u{0}\u{1}\u{1}\u{0}\u{0}\u{1}\u{0}\u{1}\u{0}\u{0}".utf8)))
    jpeg.append(seg(0xe1, Data("Exif\u{0}\u{0}GPS".utf8)))
    jpeg.append(seg(0xe1, Data("http://ns.adobe.com/xap/1.0/\u{0}<x/>".utf8)))
    jpeg.append(seg(0xe2, Data("ICC_PROFILE\u{0}\u{1}\u{1}prof".utf8)))
    jpeg.append(seg(0xed, Data("Photoshop 3.0\u{0}8BIM".utf8)))
    jpeg.append(seg(0xfe, Data("comment".utf8)))
    jpeg.append(seg(0xdb, Data(repeating: 1, count: 65)))
    jpeg.append(Data([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 63, 0, 0xab, 0xcd, 0xff, 0xd9]))
    #expect(JPEGMetadata.carriesMetadata(jpeg))
    let stripped = JPEGMetadata.strip(jpeg)
    #expect(!JPEGMetadata.carriesMetadata(stripped))
    #expect(JPEGMetadata.segments(stripped).map(\.marker) == [0xe0, 0xe2])
    // The scan and everything after it are untouched.
    #expect(stripped.suffix(14) == jpeg.suffix(14))
}

// MARK: - Files

@Test("Files: text kinds by name, PDFs by their bytes; anything else, or binary text, can't be attached")
func fileKinds() throws {
    #expect(ChatFilePrep.mime(filename: "build.log", data: Data("ok\n".utf8)) == "text/plain")
    #expect(ChatFilePrep.mime(filename: "notes.md", data: Data("# hi".utf8)) == "text/markdown")
    #expect(ChatFilePrep.mime(filename: "a.json", data: Data("{}".utf8)) == "application/json")
    #expect(ChatFilePrep.mime(filename: "a.zip", data: Data("PK".utf8)) == nil)
    #expect(ChatFilePrep.mime(filename: "a.txt", data: Data([0x61, 0x00, 0x62])) == nil)
    #expect(throws: ChatPrepError.tooLarge(limitMB: 1)) { try ChatFilePrep.prepare(Data(repeating: 0x61, count: ChatAttachmentLimits.textBytes + 1), filename: "big.txt") }
}

@Test("A PDF's first pages are rendered as stripped JPEGs, at most four")
func pdfPagesRendered() throws {
    let out = NSMutableData()
    var box = CGRect(x: 0, y: 0, width: 612, height: 792)
    let consumer = CGDataConsumer(data: out as CFMutableData)!
    let context = CGContext(consumer: consumer, mediaBox: &box, nil)!
    for index in 0..<6 {
        context.beginPDFPage(nil)
        context.setFillColor(CGColor(red: CGFloat(index) / 6, green: 0.4, blue: 0.4, alpha: 1))
        context.fill(CGRect(x: 72, y: 72, width: 300, height: 300))
        context.endPDFPage()
    }
    context.closePDF()
    let prepared = try ChatFilePrep.prepare(out as Data, filename: "plan.pdf")
    #expect(prepared.mime == "application/pdf")
    #expect(prepared.pages.count == 4)
    for page in prepared.pages {
        #expect(page.starts(with: Data([0xff, 0xd8, 0xff])))
        #expect(!JPEGMetadata.carriesMetadata(page))
        #expect(page.count <= ChatAttachmentLimits.imageBytes)
    }
}

// MARK: - The upload

/// A Mac that keeps the bytes it was given, and can lose an answer after applying a part.
private actor UploadMac {
    var data = Data()
    var begins = 0
    var parts = 0
    var loseAnswerOfPart: Set<Int> = []
    var refuseFinish: String?
    let promise: ChatUploadPromise

    init(promise: ChatUploadPromise, loseAnswerOfPart: Set<Int> = [], refuseFinish: String? = nil) {
        self.promise = promise
        self.loseAnswerOfPart = loseAnswerOfPart
        self.refuseFinish = refuseFinish
    }

    func begin(_ asked: ChatUploadPromise) throws -> ChatUploadState {
        begins += 1
        guard asked == promise else { throw CompanionRPCError(code: ChatErrorCode.keyConflict, message: "different") }
        return ChatUploadState(uploadId: "u1", partBytes: ChatAttachmentLimits.partBytes, received: data.count)
    }

    func part(_ offset: Int, _ bytes: Data) throws -> ChatUploadPartResult {
        parts += 1
        guard offset == data.count else { throw CompanionRPCError(code: ChatErrorCode.wrongOffset, message: "continue from \(data.count)") }
        data.append(bytes)
        // Applied, but the answer is lost on the way back (the phone can't tell it arrived).
        if loseAnswerOfPart.contains(parts) { throw CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "no answer") }
        return ChatUploadPartResult(received: data.count)
    }

    func finish() throws -> ChatUploadFinishResult {
        if let code = refuseFinish { throw CompanionRPCError(code: code, message: "That photo still carries its details.") }
        guard ChatAttachmentHash.sha256(data) == promise.sha256 else { throw CompanionRPCError(code: ChatErrorCode.hashMismatch, message: "bad") }
        return ChatUploadFinishResult(attachment: PhoneChatAttachment(id: "a1", kind: promise.kind, mime: promise.mime, bytes: data.count, sha256: promise.sha256, filename: promise.filename))
    }
}

private func uploader(_ mac: UploadMac) -> ChatUploader {
    ChatUploader(begin: { try await mac.begin($0) }, part: { _, offset, data in try await mac.part(offset, data) },
                 finish: { _ in try await mac.finish() }, pace: { _ in }, retries: 3)
}

@Test("A chunked upload resumes where the Mac got to after a lost answer: no byte twice, none missing")
func chunkedResume() async throws {
    let bytes = Data((0..<(ChatAttachmentLimits.partBytes * 3 + 1_234)).map { UInt8($0 % 251) })
    let promise = ChatUploadPromise(idempotencyKey: "k", kind: "image", mime: "image/jpeg", filename: "a.jpg", sha256: ChatAttachmentHash.sha256(bytes), bytes: bytes.count)
    let mac = UploadMac(promise: promise, loseAnswerOfPart: [2])
    let seen = ProgressLog()
    let attachment = try await uploader(mac).upload(bytes, promise: promise, progress: { seen.add($0) })
    #expect(attachment.id == "a1")
    #expect(await mac.data == bytes)
    // The lost answer cost one extra begin (to learn the Mac's offset), and no part was sent at a wrong offset.
    #expect(await mac.begins == 2)
    #expect(await mac.parts == 4)
    #expect(seen.values.last == 1)
}

@Test("A refusal of the file itself is final (attach again); the same key resumes, never restarts")
func uploadRefusal() async throws {
    let bytes = Data(repeating: 7, count: 100)
    let promise = ChatUploadPromise(idempotencyKey: "k", kind: "image", mime: "image/jpeg", filename: "a.jpg", sha256: ChatAttachmentHash.sha256(bytes), bytes: bytes.count)
    let mac = UploadMac(promise: promise, refuseFinish: ChatErrorCode.photoMetadata)
    await #expect(throws: ChatUploadError.refused(code: ChatErrorCode.photoMetadata, message: "That photo still carries its details.")) {
        _ = try await uploader(mac).upload(bytes, promise: promise)
    }
}

@Test("The begin and part params are exactly what the Mac reads; a send names attachments only when there are some")
func attachmentParams() throws {
    let page = ChatUploadPromise(idempotencyKey: "k", kind: "page", mime: "image/jpeg", filename: "p-1.jpg", sha256: "s", bytes: 3, source: "pdf", page: 1)
    let pageJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(page)) as! [String: Any]
    #expect(Set(pageJSON.keys) == ["idempotencyKey", "kind", "mime", "filename", "sha256", "bytes", "source", "page"])
    let photo = ChatUploadPromise(idempotencyKey: "k", kind: "image", mime: "image/jpeg", filename: "a.jpg", sha256: "s", bytes: 3)
    let photoJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(photo)) as! [String: Any]
    #expect(photoJSON["source"] == nil && photoJSON["page"] == nil)
    let plain = try JSONSerialization.jsonObject(with: JSONEncoder().encode(LiveCompanionSource.chatSendParams(thread: .lead, text: "hi", idempotencyKey: "K"))) as! [String: Any]
    #expect(plain["attachments"] == nil)
    let with = try JSONSerialization.jsonObject(with: JSONEncoder().encode(LiveCompanionSource.chatSendParams(thread: .lead, text: "", idempotencyKey: "K", attachments: ["a", "b"]))) as! [String: Any]
    #expect(with["attachments"] as? [String] == ["a", "b"])
}

@Test("Pacing stays under the relay's phone-up allowance: a burst, then the steady rate")
func uploadPacing() {
    let start = Date(timeIntervalSince1970: 0)
    var pacer = ChatUploadPacer(now: start)
    var waited: TimeInterval = 0
    var at = start
    var sent = 0
    // Ten megabytes sent as fast as the pacer allows.
    while sent < 10 * 1024 * 1024 {
        let wait = pacer.reserve(size: ChatAttachmentLimits.partBytes, now: at)
        waited += wait
        at = at.addingTimeInterval(wait)
        sent += ChatAttachmentLimits.partBytes
    }
    let encoded = Double(sent) * 4 / 3
    // Over the whole run, never faster than 3.5 MiB a minute plus the burst (the relay allows 4 MiB and 1 MiB).
    #expect(encoded <= ChatUploadPacer.burstBytes + ChatUploadPacer.bytesPerMinute * (waited / 60) + Double(ChatAttachmentLimits.partBytes) * 2)
    #expect(waited > 60)
}

@Test("A download is joined and checked against the Mac's hash; a piece from a changed file is refused")
func downloadJoin() async throws {
    let file = Data((0..<(ChatAttachmentLimits.pieceBytes + 999)).map { UInt8($0 % 13) })
    let sha = ChatAttachmentHash.sha256(file)
    let read = try await ChatAttachmentDownload.read(id: "a", variant: .full) { offset in
        let end = min(file.count, offset + ChatAttachmentLimits.pieceBytes)
        return ChatAttachmentPiece(sha256: sha, bytes: file.count, mime: "image/jpeg", offset: offset, length: end - offset, data: file.subdata(in: offset..<end).base64EncodedString())
    }
    #expect(read.data == file)
    await #expect(throws: CompanionRPCError.self) {
        _ = try await ChatAttachmentDownload.read(id: "a", variant: .full) { offset in
            ChatAttachmentPiece(sha256: offset == 0 ? sha : "other", bytes: file.count, mime: "image/jpeg", offset: offset,
                                length: min(ChatAttachmentLimits.pieceBytes, file.count - offset),
                                data: file.subdata(in: offset..<min(file.count, offset + ChatAttachmentLimits.pieceBytes)).base64EncodedString())
        }
    }
}

// MARK: - Models

@Test("Messages read their attachments (a bad one is dropped, never the message); an old saved send has none")
func attachmentModels() throws {
    let json = #"""
    { "id": 5, "role": "operator", "text": "", "createdAt": "", "attachments": [
      { "id": "a1", "kind": "image", "mime": "image/jpeg", "bytes": 10, "sha256": "s", "filename": "photo.jpg" },
      { "kind": "broken" },
      { "id": "evidence:4:0", "kind": "image", "mime": "image/png", "bytes": 3, "sha256": "t", "filename": "r.png", "caption": "Login page" } ] }
    """#
    let message = try JSONDecoder().decode(PhoneChatMessage.self, from: Data(json.utf8))
    #expect(message.attachments.map(\.id) == ["a1", "evidence:4:0"])
    #expect(message.attachments[1].isEvidence && message.attachments[1].isImage)
    let old = #"{"key":"k","threadKey":"lead","text":"hi","createdAt":0,"state":{"sending":{}},"attempts":1}"#
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .millisecondsSince1970
    let entry = try decoder.decode(ChatOutboxEntry.self, from: Data(old.utf8))
    #expect(entry.attachments.isEmpty)
    let pdf = ChatOutboxAttachment(id: "f", kind: "file", mime: "application/pdf", bytes: 1, sha256: "s", filename: "p.pdf", pages: ["p1", "p2"])
    let withFiles = ChatOutboxEntry(key: "k", threadKey: "lead", text: "", createdAt: Date(), attachments: [pdf])
    #expect(withFiles.attachmentIds == ["f", "p1", "p2"])
}

private final class ProgressLog: @unchecked Sendable {
    private let lock = NSLock()
    private var log: [Double] = []
    func add(_ value: Double) { lock.withLock { log.append(value) } }
    var values: [Double] { lock.withLock { log } }
}

// MARK: - Files written for Quick Look

@Test("A downloaded file is written only inside its folder: a bad hash, a traversal name or a planted link writes nothing outside")
func attachmentFilesStayInside() throws {
    let fm = FileManager.default
    let sandbox = fm.temporaryDirectory.appendingPathComponent("chatfiles-\(UUID().uuidString)", isDirectory: true)
    let root = sandbox.appendingPathComponent("ChatFiles", isDirectory: true)
    let outside = sandbox.appendingPathComponent("outside", isDirectory: true)
    try fm.createDirectory(at: outside, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: sandbox) }
    let data = Data("step 3 failed\n".utf8)
    let sha = ChatAttachmentHash.sha256(data)

    // The Mac's hash is used as a folder name only when it is a hash.
    #expect(throws: ChatAttachmentFiles.Refusal.badHash) { try ChatAttachmentFiles.write(data, sha256: "../../x", filename: "a.log", mime: "text/plain", root: root) }
    #expect(throws: ChatAttachmentFiles.Refusal.badHash) { try ChatAttachmentFiles.write(data, sha256: "../" + String(sha.dropFirst(3)), filename: "a.log", mime: "text/plain", root: root) }
    // Bytes that don't hash to the attachment's hash are never handed on.
    #expect(throws: ChatAttachmentFiles.Refusal.changedBytes) { try ChatAttachmentFiles.write(Data("other".utf8), sha256: sha, filename: "a.log", mime: "text/plain", root: root) }

    // A traversal name keeps only its last component, inside the hash's folder.
    let url = try ChatAttachmentFiles.write(data, sha256: sha, filename: "../../Library/x", mime: "text/plain", root: root)
    #expect(url.lastPathComponent == "x.txt")
    #expect(url.deletingLastPathComponent().lastPathComponent == sha)
    #expect(url.resolvingSymlinksInPath().path.hasPrefix(root.resolvingSymlinksInPath().path + "/"))
    #expect(ChatAttachmentFiles.safeName("..", mime: "application/pdf") == "Attachment.pdf")
    #expect(ChatAttachmentFiles.safeName(".hidden.log", mime: "text/plain") == "hidden.log.txt")

    // A link planted at the target is replaced, never written through.
    let victim = outside.appendingPathComponent("victim.txt")
    try Data("keep".utf8).write(to: victim)
    let target = root.appendingPathComponent(sha).appendingPathComponent("build.log.txt")
    try? fm.removeItem(at: target)
    try fm.createSymbolicLink(at: target, withDestinationURL: victim)
    let written = try ChatAttachmentFiles.write(data, sha256: sha, filename: "build.log", mime: "text/plain", root: root)
    #expect(try Data(contentsOf: victim) == Data("keep".utf8))
    #expect(try Data(contentsOf: written) == data)
    #expect((try fm.attributesOfItem(atPath: written.path)[.type] as? FileAttributeType) == .typeRegular)

    // A link planted as the hash's folder is replaced too.
    let other = Data("other file".utf8)
    let otherSha = ChatAttachmentHash.sha256(other)
    try fm.createSymbolicLink(at: root.appendingPathComponent(otherSha), withDestinationURL: outside)
    let inside = try ChatAttachmentFiles.write(other, sha256: otherSha, filename: "n.txt", mime: "text/plain", root: root)
    #expect(!fm.fileExists(atPath: outside.appendingPathComponent("n.txt").path))
    #expect(inside.resolvingSymlinksInPath().path.hasPrefix(root.resolvingSymlinksInPath().path + "/"))
}

// MARK: - Review round 1

/// A decodable progressive JPEG (ImageIO writes several scans) with an Exif GPS segment put between its first two scans.
private func progressiveWithGPSBetweenScans() -> (clean: Data, evil: Data) {
    let out = NSMutableData()
    let destination = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, makeImage(width: 64, height: 48),
                               [kCGImagePropertyJFIFDictionary: [kCGImagePropertyJFIFIsProgressive: true]] as CFDictionary)
    CGImageDestinationFinalize(destination)
    let clean = [UInt8](JPEGMetadata.strip(out as Data))
    var scans: [Int] = []
    for index in 0..<(clean.count - 1) where clean[index] == 0xff && clean[index + 1] == 0xda { scans.append(index) }
    let body = Array("Exif\u{0}\u{0}MM\u{0}*GPSLatitude 25.2048 GPSLongitude 55.2708".utf8)
    let segment: [UInt8] = [0xff, 0xe1, UInt8((body.count + 2) >> 8), UInt8((body.count + 2) & 0xff)] + body
    let evil = Array(clean[..<scans[1]]) + segment + Array(clean[scans[1]...])
    return (Data(clean), Data(evil))
}

@Test("F1: Exif GPS between progressive scans is found and stripped; the image still decodes; nothing is kept after the end")
func stripBetweenScans() throws {
    let (clean, evil) = progressiveWithGPSBetweenScans()
    #expect(!JPEGMetadata.carriesMetadata(clean))
    #expect(JPEGMetadata.carriesMetadata(evil))
    let stripped = JPEGMetadata.strip(evil)
    #expect(!JPEGMetadata.carriesMetadata(stripped))
    #expect(stripped == clean)
    let source = try #require(CGImageSourceCreateWithData(stripped as CFData, nil))
    #expect(CGImageSourceCreateImageAtIndex(source, 0, nil) != nil)
    // Bytes after the end of the image go too.
    #expect(JPEGMetadata.strip(clean + Data("trailing Exif GPS".utf8)) == clean)
    // Through the whole preparation: what goes to the Mac carries none.
    #expect(!JPEGMetadata.carriesMetadata(try ChatImagePrep.prepare(evil).data))
}

@Test("F6: the uploader names the Mac's upload id before any part (also for an upload that is then interrupted); the ledger cancels every one a removed file began, and keeps failed ones")
func uploadIdsForCancel() async throws {
    let bytes = Data(repeating: 1, count: 100)
    let promise = ChatUploadPromise(idempotencyKey: "k", kind: "image", mime: "image/jpeg", filename: "a.jpg", sha256: ChatAttachmentHash.sha256(bytes), bytes: bytes.count)
    let seen = IdLog()
    let interrupted = ChatUploader(begin: { _ in ChatUploadState(uploadId: "up-1", partBytes: 43_000, received: 0) },
                                   part: { _, _, _ in throw CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "gone") },
                                   finish: { _ in throw CancellationError() }, pace: { _ in }, retries: 0)
    await #expect(throws: ChatUploadError.interrupted) { _ = try await interrupted.upload(bytes, promise: promise, begun: { seen.add($0) }) }
    #expect(seen.values == ["up-1"])
    // A PDF and its pages: every upload id it began is cancelled when it is removed; an unconfirmed one stays listed.
    var ledger = ChatUploadLedger()
    let pdf = UUID(), photo = UUID()
    ledger.began("up-pdf", for: pdf)
    ledger.began("up-page-1", for: pdf)
    ledger.began("up-page-2", for: pdf)
    ledger.began("up-photo", for: photo)
    #expect(ledger.remove(pdf) == ["up-pdf", "up-page-1", "up-page-2"])
    ledger.confirmed("up-pdf")
    ledger.confirmed("up-page-1")
    #expect(ledger.unconfirmed == ["up-page-2"])
    ledger.sent(photo)
    #expect(ledger.remove(photo) == ["up-page-2"])
}

@Test("F7: a picked file is read with a bound: a huge (sparse) file is refused by its size, one byte over is refused, the limit itself is read")
func boundedFileRead() throws {
    let fm = FileManager.default
    let folder = fm.temporaryDirectory.appendingPathComponent("chatread-\(UUID().uuidString)", isDirectory: true)
    try fm.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: folder) }
    let huge = folder.appendingPathComponent("huge.log")
    fm.createFile(atPath: huge.path, contents: nil)
    let handle = try FileHandle(forWritingTo: huge)
    try handle.truncate(atOffset: 3 * 1024 * 1024 * 1024)
    try handle.close()
    #expect(throws: ChatPrepError.tooLarge(limitMB: 10)) { _ = try ChatFileReader.read(huge, limit: ChatAttachmentLimits.pdfBytes) }
    let over = folder.appendingPathComponent("over.txt")
    try Data(repeating: 0x61, count: 1_025).write(to: over)
    #expect(throws: ChatPrepError.self) { _ = try ChatFileReader.read(over, limit: 1_024) }
    let exact = folder.appendingPathComponent("exact.txt")
    try Data(repeating: 0x61, count: 1_024).write(to: exact)
    #expect(try ChatFileReader.read(exact, limit: 1_024).count == 1_024)
}

private final class IdLog: @unchecked Sendable {
    private let lock = NSLock()
    private var log: [String] = []
    func add(_ value: String) { lock.withLock { log.append(value) } }
    var values: [String] { lock.withLock { log } }
}

// MARK: - Review round 2

private actor CancelLog {
    var calls: [String] = []
    var gate: CheckedContinuation<Void, Never>?
    var failing: Set<String> = []
    func record(_ id: String) { calls.append(id) }
    func park() async { await withCheckedContinuation { gate = $0 } }
    func open() { gate?.resume(); gate = nil }
    var parked: Bool { gate != nil }
    func fail(_ id: String) { failing.insert(id) }
    func heal() { failing = [] }
    func fails(_ id: String) -> Bool { failing.contains(id) }
}

@Test("R4: a file removed while another's cancellation is awaiting the Mac is cancelled by the same worker; a failed one is kept and retried")
func cancelDrainRace() async throws {
    let canceller = ChatUploadCanceller()
    let log = CancelLog()
    let a = UUID(), b = UUID()
    await canceller.began("up-a", for: a)
    await canceller.began("up-b", for: b)
    await canceller.remove(a)
    let worker = Task {
        await canceller.drain { id in
            await log.record(id)
            if id == "up-a" { await log.park() }
            return !(await log.fails(id))
        }
    }
    while !(await log.parked) { await Task.yield() }
    // B is removed while A's cancellation waits on the Mac; a second worker is refused, the first picks B up.
    await canceller.remove(b)
    #expect(await canceller.drain { _ in true }.isEmpty)
    await log.fail("up-b")
    await log.open()
    let failed = await worker.value
    #expect(await log.calls == ["up-a", "up-b"])
    #expect(failed == ["up-b"])
    #expect(await canceller.unconfirmed == ["up-b"])
    // The Mac is back: the kept one goes.
    await log.heal()
    #expect(await canceller.drain { id in await log.record(id); return true }.isEmpty)
    #expect(await canceller.unconfirmed.isEmpty)
}

@Test("Full resolution checks both the long edge and total pixel count before encoding")
func fullResolutionLimits() throws {
    #expect(ChatImageLimits.accepts(width: 8_192, height: 1))
    #expect(ChatImageLimits.accepts(width: 8_000, height: 5_000))
    #expect(!ChatImageLimits.accepts(width: 8_000, height: 5_001))
    #expect(!ChatImageLimits.accepts(width: 1, height: 8_193))
    let wide = photoWithLocation(width: 8_193, height: 16, type: .jpeg)
    #expect(throws: ChatPrepError.dimensions) { try ChatImagePrep.prepare(wide, fullResolution: true) }
    #expect(try ChatImagePrep.prepare(wide).pixelSize?.width == 2_048)
}

#if canImport(UIKit)
@Test("Camera and pasted photos use oriented pixels, including the image scale")
func cameraAndClipboardLimits() throws {
    let image = UIImage(cgImage: makeImage(width: 8_193, height: 16), scale: 3, orientation: .right)
    #expect(throws: ChatPrepError.dimensions) { try ChatImagePrep.prepare(image, filename: "photo.jpg", fullResolution: true) }
    let reduced = try ChatImagePrep.prepare(image, filename: "pasted.png", fullResolution: false)
    #expect(reduced.pixelSize == CGSize(width: 4, height: 2_048))
}
#endif

@Test("One disappearing chat thumbnail cannot cancel another reader or poison a restart")
@MainActor
func sharedAttachmentCancellation() async {
    let reads = AttachmentReads()
    let (gate, release) = AsyncStream<Void>.makeStream()
    let first = Task {
        await reads.load("same") {
            for await _ in gate { break }
            return Task.isCancelled ? nil : Data([1])
        }
    }
    while reads.readers("same") != 1 { await Task.yield() }
    let other = Task { await reads.load("same") { nil } }
    while reads.readers("same") != 2 { await Task.yield() }
    first.cancel()
    while reads.readers("same") == 2 { await Task.yield() }
    release.finish()
    let cancelled = await first.value
    let shared = await other.value
    #expect(cancelled == nil && shared == Data([1]))

    let (paused, finish) = AsyncStream<Void>.makeStream()
    let last = Task {
        await reads.load("same") {
            for await _ in paused { break }
            return Data([2])
        }
    }
    while reads.readers("same") == 0 { await Task.yield() }
    last.cancel()
    while reads.readers("same") != 0 { await Task.yield() }
    let replacement = await reads.load("same") { Data([3]) }
    finish.finish()
    let stale = await last.value
    #expect(stale == nil && replacement == Data([3]))
}
