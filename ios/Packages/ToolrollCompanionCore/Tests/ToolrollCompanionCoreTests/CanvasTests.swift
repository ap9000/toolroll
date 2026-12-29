import CryptoKit
import Foundation
import Testing
@testable import ToolrollCompanionCore

private let pngHead: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

private func fakePNG(_ count: Int) -> Data {
    var data = Data(pngHead)
    data.append(Data((0..<max(0, count - pngHead.count)).map { UInt8(truncatingIfNeeded: $0 &* 31) }))
    return data
}

private func hex(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

private func pieces(of data: Data, key: String = "k1", size: Int = 1000) -> [CanvasImagePiece] {
    stride(from: 0, to: data.count, by: size).map { offset in
        let slice = data.subdata(in: offset..<min(data.count, offset + size))
        return CanvasImagePiece(key: key, digest: hex(data), mime: "image/png", offset: offset, length: slice.count, total: data.count, data: slice.base64EncodedString())
    }
}

@Test("canvas.list as the Mac sends it decodes: sections, variants, stale unknown, open enums")
func decodesListing() throws {
    let json = """
    {"project":{"id":"p0123456789abcdef","name":"toolroll","hasCanvas":true},"sections":[
      {"id":"web","kind":"web","title":"Web","device":null,"capturedAt":"2026-11-28T09:00:00.000Z","commit":null,"stale":false,
       "screens":[{"id":"web:work","title":"/work","path":"/work","stale":false,"pins":2,
         "variants":[{"variant":"desktop","key":"aaaaaaaaaaaaaaaaaaaaaaaa","capturedAt":"2026-11-28T09:00:00.000Z","commit":null,"bytes":1200,"width":1440,"height":900,"mime":"image/png"}]}]},
      {"id":"ios","kind":"app","title":"App · iPhone","device":"iPhone 17 Pro","capturedAt":"2026-11-28T09:00:00Z","commit":"0123456789","stale":null,
       "screens":[{"id":"app:ios/inbox","title":"Work","path":"ios/App.swift","stale":null,"pins":0,
         "variants":[{"variant":"light","key":"bbbbbbbbbbbbbbbbbbbbbbbb","capturedAt":"2026-11-28T09:00:00Z","commit":"0123456789","bytes":10,"width":1206,"height":2622,"mime":"image/png"},
                     {"variant":"sepia","key":"cccccccccccccccccccccccc","capturedAt":"2026-11-28T09:00:00Z","commit":null,"bytes":10,"width":null,"height":null,"mime":"image/png"}]}]},
      {"id":"x","kind":"watch","title":"Later","device":null,"capturedAt":null,"commit":null,"stale":true,"screens":[]}
    ]}
    """
    let listing = try JSONDecoder().decode(CanvasListing.self, from: Data(json.utf8))
    #expect(listing.sections.map(\.kind) == [.web, .app, .other])
    let inbox = try #require(listing.screen("app:ios/inbox"))
    #expect(inbox.stale == nil)
    #expect(inbox.variants.map(\.variant) == [.light, .other])
    #expect(inbox.preferred(dark: true)?.variant == .light)
    #expect(inbox.counterpart(of: .light) == nil)
    #expect(abs((inbox.variants[0].aspect ?? 0) - 1206.0 / 2622.0) < 0.0001)
    #expect(listing.sections[0].capturedCount == 1)
}

@Test("pins decode as data; a pin needs a matching variant; markers stay inside the image")
func decodesPins() throws {
    let json = """
    {"project":{"id":"p0123456789abcdef","name":"toolroll","hasCanvas":true},"more":false,"pins":[
      {"id":"r-0000000001","screen":"app:ios/inbox","variant":"dark","captureKey":"aaaaaaaaaaaaaaaaaaaaaaaa","kind":"change","status":"filed","body":"**not markdown** [link](https://x.invalid)","author":null,
       "element":null,"x":7,"y":-1,"createdAt":"2026-11-28T09:30:00Z","task":{"id":"t-1","title":"Bigger","status":"building"}},
      {"id":"r-0000000002","screen":null,"variant":null,"kind":"poll","status":"later","body":"b","author":"you","element":"Button","x":0.5,"y":0.5,"createdAt":null,"task":null}
    ]}
    """
    let pins = try JSONDecoder().decode(CanvasPins.self, from: Data(json.utf8)).pins
    #expect(pins[0].status == .filed)
    #expect(pins[0].task?.id == "t-1")
    #expect(pins[0].author == nil)
    #expect(pins[0].shows(on: .dark, key: "aaaaaaaaaaaaaaaaaaaaaaaa"))
    #expect(!pins[0].shows(on: .light, key: "aaaaaaaaaaaaaaaaaaaaaaaa"))
    #expect(!pins[0].shows(on: .dark, key: "bbbbbbbbbbbbbbbbbbbbbbbb"))
    #expect(!pins[0].shows(on: .dark))
    #expect(pins[0].clampedX == 0.98 && pins[0].clampedY == 0.02)
    #expect(pins[1].kind == .other && pins[1].status == .other)
    #expect(!pins[1].shows(on: .light) && !pins[1].shows(on: .dark))
}

@Test func pageActivityKeepsTheFirstWriter() {
    for (first, second) in [(PageActivity.ticking, PageActivity.writing), (.writing, .ticking)] {
        var activity = PageActivity.reading
        #expect(activity.begin(first) == true)
        #expect(activity.begin(second) == false)
        #expect(activity.begin(first) == false)
        #expect(activity == first)
        activity = .reading
        #expect(activity.begin(second) == true)
    }
}

@Test func recentPageAccess() {
    for error: Error in [CompanionConnectionError.closed, CompanionConnectionError.unreachable(.generic),
                         CompanionRPCError(code: "unavailable", message: ""), URLError(.timedOut)] {
        #expect(!RecentPages.lostAccess(error))
    }
    for code in ["standing_revoked", "route_not_allowed", "not_found"] {
        #expect(RecentPages.lostAccess(CompanionRPCError(code: code, message: "")))
    }
    #expect(RecentPages.lostAccess(CompanionConnectionError.damaged("pairing")))
    #expect(RecentPages.lostAccess(CompanionConnectionError.refused("removed")))
    #expect(!RecentPages.available(terminal: true, offline: false, features: nil))
    #expect(!RecentPages.available(terminal: true, offline: true, features: ["canvas.v4"]))
    #expect(RecentPages.available(terminal: false, offline: true, features: nil))
    #expect(!RecentPages.available(terminal: false, offline: false, features: ["canvas.v1"]))
}

@Test("RecentPages decodes old wire rows without status and filters by project, status, and search")
func recentPagesFilteringAndLegacyDecode() throws {
    let legacyJson = #"{"projects":[{"id":"p1","name":"Shop"}],"pages":[{"project":"p1","slug":"discounts","title":"Rounding rules"}],"truncated":false}"#
    let legacy = try JSONDecoder().decode(RecentPages.self, from: Data(legacyJson.utf8))
    #expect(legacy.pages.count == 1)
    #expect(legacy.pages[0].status == nil)
    #expect(legacy.availableStatuses.isEmpty)
    #expect(legacy.filtered(query: "shop", project: nil, status: nil).map(\.slug) == ["discounts"])

    let enriched = RecentPages(
        projects: [
            .init(id: "p1", name: "Shop", chat: "c1", draftScope: "s1"),
            .init(id: "p2", name: "Payments", chat: "c2", draftScope: nil),
        ],
        pages: [
            .init(project: "p1", slug: "discounts", title: "Discount rounding", status: "decided"),
            .init(project: "p1", slug: "notes", title: "Launch checklist", status: "active"),
            .init(project: "p2", slug: "retries", title: "Payment retries", status: "draft"),
            .init(project: "p2", slug: "old", title: "Old API", status: "archived"),
        ],
        truncated: false
    )
    #expect(enriched.availableStatuses == ["active", "archived", "decided", "draft"])
    #expect(enriched.filtered(query: "", project: "p1", status: nil).map(\.slug) == ["discounts", "notes"])
    #expect(enriched.filtered(query: "", project: nil, status: "draft").map(\.slug) == ["retries"])
    #expect(enriched.filtered(query: "round", project: "p1", status: "decided").map(\.slug) == ["discounts"])
    #expect(enriched.filtered(query: "round", project: "p2", status: "decided").isEmpty)
}

@Test("device.hello: features decode; an older Mac's hello has none and the Canvas says to update")
func helloFeatures() throws {
    let newer = try JSONDecoder().decode(DeviceHello.self, from: Data(#"{"workspaceId":"w","deviceId":"d","features":["canvas.v1","chat.v1"]}"#.utf8))
    #expect(CanvasFeature.supported(newer.features))
    let older = try JSONDecoder().decode(DeviceHello.self, from: Data(#"{"workspaceId":"w","deviceId":"d"}"#.utf8))
    #expect(older.features == nil)
    #expect(!CanvasFeature.supported(older.features))
    let odd = try JSONDecoder().decode(DeviceHello.self, from: Data(#"{"workspaceId":"w","deviceId":"d","features":"canvas.v1"}"#.utf8))
    #expect(odd.features == nil)
}

@Test("a capture read in pieces joins back to the Mac's digest")
func assemblesPieces() async throws {
    let image = fakePNG(4_321)
    let all = pieces(of: image)
    var asked: [(Int, String?)] = []
    let joined = try await LiveCanvasSource.assemble(key: nil) { offset, key in
        asked.append((offset, key))
        return try #require(all.first { $0.offset == offset })
    }
    #expect(joined.data == image)
    #expect(joined.key == "k1")
    #expect(asked.map(\.0) == [0, 1000, 2000, 3000, 4000])
    // Every piece after the first names the capture the first one started.
    #expect(asked.map(\.1) == [nil, "k1", "k1", "k1", "k1"])
}

@Test("a wrong digest, a piece out of order, a capture that changed, an oversize total and a non-image are refused")
func refusesBadPieces() throws {
    let image = fakePNG(3_000)
    var tampered = pieces(of: image)
    tampered[1] = CanvasImagePiece(key: "k1", digest: tampered[1].digest, mime: "image/png", offset: 1000, length: 1000, total: 3000,
                                   data: Data(repeating: 0, count: 1000).base64EncodedString())
    var a = CanvasImageAssembler()
    for piece in tampered { try a.add(piece) }
    #expect(throws: CanvasImageError.digestMismatch) { try a.finish() }

    var b = CanvasImageAssembler()
    #expect(throws: CanvasImageError.malformed) { try b.add(pieces(of: image)[1]) }

    var c = CanvasImageAssembler()
    try c.add(pieces(of: image)[0])
    #expect(throws: CanvasImageError.changed) { try c.add(pieces(of: image, key: "k2")[1]) }

    var d = CanvasImageAssembler()
    let huge = CanvasImagePiece(key: "k", digest: "x", mime: "image/png", offset: 0, length: 1, total: CanvasImageAssembler.maxBytes + 1, data: "AA==")
    #expect(throws: CanvasImageError.tooLarge) { try d.add(huge) }

    let text = Data("not an image at all".utf8)
    var e = CanvasImageAssembler()
    try e.add(CanvasImagePiece(key: "k", digest: hex(text), mime: "image/png", offset: 0, length: text.count, total: text.count, data: text.base64EncodedString()))
    #expect(throws: CanvasImageError.malformed) { try e.finish() }
}

@Test("the image cache keeps images by capture key, refuses non-images, trims the least recently used, and deletes all")
func imageCache() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("canvas-cache-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = CanvasImageCache(directory: dir, limitBytes: 40_000)
    let first = CanvasImageData(key: "k1", data: fakePNG(9_000))
    #expect(cache.save(first, scope: "pair", project: "p1", kind: .full, ticket: cache.ticket()))
    #expect(cache.load(scope: "pair", project: "p1", key: "k1", kind: .full) == first)
    #expect(cache.load(scope: "pair", project: "p1", key: "k1", kind: .thumb) == nil)
    #expect(cache.load(scope: "other", project: "p1", key: "k1", kind: .full) == nil)
    #expect(!cache.save(CanvasImageData(key: "k2", data: Data("plain".utf8)), scope: "pair", project: "p1", kind: .full, ticket: cache.ticket()))
    #expect(cache.load(scope: "pair", project: "p1", key: "k2", kind: .full) == nil)
    let old = cache.url(scope: "pair", project: "p1", key: "k1", kind: .full)
    try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -3600)], ofItemAtPath: old.path)
    for n in 3...7 { cache.save(CanvasImageData(key: "k\(n)", data: fakePNG(9_000)), scope: "pair", project: "p1", kind: .full, ticket: cache.ticket()) }
    #expect(!FileManager.default.fileExists(atPath: old.path))
    #expect(cache.load(scope: "pair", project: "p1", key: "k7", kind: .full) != nil)
    cache.deleteAll()
    #expect(cache.load(scope: "pair", project: "p1", key: "k7", kind: .full) == nil)
}

@Test("a read that began before the pairing was removed can't write its image back into the deleted cache")
func lateSaveAfterDelete() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("canvas-cache-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = CanvasImageCache(directory: dir)
    let started = cache.ticket()
    cache.deleteAll()
    let late = CanvasImageData(key: "k1", data: fakePNG(2_000))
    #expect(!cache.save(late, scope: "pair", project: "p1", kind: .thumb, ticket: started))
    #expect(cache.load(scope: "pair", project: "p1", key: "k1", kind: .thumb) == nil)
    #expect(!FileManager.default.fileExists(atPath: dir.path))
    // A read begun after the deletion saves as usual.
    #expect(cache.save(late, scope: "pair", project: "p1", kind: .thumb, ticket: cache.ticket()))
    #expect(cache.load(scope: "pair", project: "p1", key: "k1", kind: .thumb) == late)
}

@Test("the result gate: once retired it never reports current again, for a read begun before or after")
func resultGate() {
    let gate = CanvasResultGate()
    let before = gate.begin()
    #expect(gate.isCurrent(before))
    #expect(!gate.isRetired)
    gate.retire()
    #expect(gate.isRetired)
    #expect(!gate.isCurrent(before))
    let after = gate.begin()
    #expect(!gate.isCurrent(after))
    gate.retire()
    #expect(!gate.isCurrent(gate.begin()))
    #expect(gate.isRetired)
}

@Test("The phone can start only the surfaces offered by the Mac")
func canvasCaptureTargets() {
    let none = CanvasCaptureCapabilities(web: false, app: [])
    let web = CanvasCaptureCapabilities(web: true, app: [])
    let simulator = CanvasCaptureCapabilities(web: false, app: ["ios"])
    #expect(!none.canStart)
    #expect(web.canStart && web.permits(.web, id: "web"))
    #expect(!web.permits(.app, id: "ios"))
    #expect(simulator.canStart && simulator.permits(.app, id: "ios"))
    #expect(!simulator.permits(.app, id: "other"))
    #expect(!simulator.permits(.other, id: "ios"))
}

@Test("Pin creation carries the exact web layout and capture key")
func pinCaptureParams() throws {
    #expect(!CanvasFeature.supportsCapturePins(["canvas.v1", "canvas.v2"]))
    #expect(CanvasFeature.supportsWrites(["canvas.v2"]))
    #expect(CanvasFeature.supportsCapturePins(["canvas.v2", "canvas.v3"]))
    let encoder = JSONEncoder()
    let task = try encoder.encode(LiveCanvasSource.PinTaskParams(project: "p", pin: "r-0000000001"))
    let status = try encoder.encode(LiveCanvasSource.PinStatusParams(project: "p", pin: "r-0000000001", status: "open"))
    #expect(try JSONDecoder().decode([String: String].self, from: task) == ["project": "p", "pin": "r-0000000001"])
    #expect(try JSONDecoder().decode([String: String].self, from: status) == ["project": "p", "pin": "r-0000000001", "status": "open"])
    let draft = UUID().uuidString
    let input = LiveCanvasSource.CreatePinParams(project: "p", screen: "web:work", variant: "mobile", key: "aaaaaaaaaaaaaaaaaaaaaaaa",
                                                idempotencyKey: draft, kind: "change", body: "Align the filter", x: 0.4, y: 0.3, createTask: false)
    let wire = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(input)) as? [String: Any])
    #expect(wire["variant"] as? String == "mobile")
    #expect(wire["key"] as? String == input.key)
    #expect(wire["version"] as? Int == 3)
    #expect(wire["idempotencyKey"] as? String == draft)
    let retry = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(input)) as? [String: Any])
    #expect(retry["idempotencyKey"] as? String == wire["idempotencyKey"] as? String)
}

@Test("Older web notes without a layout are visible on both web layouts only")
func legacyWebPin() throws {
    let data = Data(#"{"id":"r-0000000001","screen":"web:work","variant":null,"author":null,"kind":"comment","status":"open","body":"More space","x":0.5,"y":0.4}"#.utf8)
    let pin = try JSONDecoder().decode(CanvasRemotePin.self, from: data)
    #expect(pin.author == nil)
    #expect(pin.layoutUnknown)
    #expect(pin.shows(on: .desktop))
    #expect(pin.shows(on: .mobile))
    #expect(!pin.shows(on: .dark))
}
