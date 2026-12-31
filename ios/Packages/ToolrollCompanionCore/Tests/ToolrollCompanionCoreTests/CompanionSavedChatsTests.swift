import Foundation
import Security
import Testing
@testable import ToolrollCompanionCore

@Suite("Chats kept on the phone")
struct CompanionSavedChatsTests {
    /// Keys in memory that can be locked away, as the Keychain's are while the phone is locked.
    private final class Drawer: @unchecked Sendable {
        private let lock = NSLock()
        private var kept: [String: Data] = [:]
        private var locked = false

        var count: Int { lock.withLock { kept.count } }
        func setLocked(_ now: Bool) { lock.withLock { locked = now } }
        var keys: CompanionSavedChats.Keys {
            .init(read: { name in self.lock.withLock { self.locked ? .unreadable : self.kept[name].map { .key($0) } ?? .none } },
                  make: { name in
                      self.lock.withLock {
                          guard !self.locked, self.kept[name] == nil else { return nil }
                          let key = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
                          self.kept[name] = key
                          return key
                      }
                  },
                  delete: { name in self.lock.withLock { self.kept[name] = nil } })
        }
    }

    private struct Page: Codable, Equatable { let words: String }
    private let mac = CompanionSavedChats.Pairing(machineId: "studio", deviceId: "phone")
    private let other = CompanionSavedChats.Pairing(machineId: "mini", deviceId: "phone")

    private func place() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent("saved-chats-\(UUID().uuidString)", isDirectory: true) }

    private func files(_ directory: URL) -> [URL] {
        let all = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.isRegularFileKey])?.allObjects as? [URL] ?? []
        return all.filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }
    }

    private func save(_ store: CompanionSavedChats, _ words: String, _ id: String, of pairing: CompanionSavedChats.Pairing) throws -> Bool {
        try store.save(Page(words: words), .task, id, of: pairing, revision: store.nextRevision(.task, id, of: pairing))
    }

    @Test("What is kept can be read back, and the file itself tells nothing")
    func nothingReadableOnDisk() throws {
        let directory = place(), drawer = Drawer()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = CompanionSavedChats(directory: directory, keys: drawer.keys, tombstones: .init())
        #expect(try save(store, "Private customer notes", "fix-checkout", of: mac))
        #expect(store.load(Page.self, .task, "fix-checkout", of: mac) == Page(words: "Private customer notes"))

        let written = files(directory)
        #expect(written.count == 1)
        let raw = try Data(contentsOf: #require(written.first))
        for hidden in ["Private", "customer", "notes", "words", "fix-checkout", "studio", "phone"] {
            #expect(raw.range(of: Data(hidden.utf8)) == nil, "\(hidden) can be read in the file")
            #expect(!written[0].path.dropFirst(directory.path.count).contains(hidden), "\(hidden) can be read in the file's name")
        }
        #expect(try written[0].resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
        #if os(iOS) && !targetEnvironment(simulator)
        #expect(try FileManager.default.attributesOfItem(atPath: written[0].path)[.protectionKey] as? FileProtectionType == .complete)
        #endif
        // The same words again don't look the same.
        #expect(try save(store, "Private customer notes", "fix-checkout", of: mac))
        #expect(try Data(contentsOf: written[0]) != raw)
    }

    @Test("The key is there only while the phone is unlocked, and never leaves it")
    func keyRule() {
        let item = CompanionSavedChats.Keys.item(Data(repeating: 1, count: 32), "a")
        #expect(item[kSecAttrAccessible as String] as? String == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)
        #expect(item[kSecAttrSynchronizable as String] == nil)
    }

    @Test("While the phone is locked nothing is read, written or lost")
    func locked() throws {
        let directory = place(), drawer = Drawer()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = CompanionSavedChats(directory: directory, keys: drawer.keys, tombstones: .init())
        #expect(try save(store, "one", "a", of: mac))
        drawer.setLocked(true)
        #expect(store.load(Page.self, .task, "a", of: mac) == nil && store.ids(.task, of: mac) == nil)
        #expect(try !save(store, "two", "a", of: mac))
        drawer.setLocked(false)
        #expect(store.load(Page.self, .task, "a", of: mac) == Page(words: "one"))
        #expect(store.ids(.task, of: mac) == ["a"] && store.ids(.task, of: other) == [])

        // One that may no longer be seen never waits for the phone to be unlocked.
        drawer.setLocked(true)
        store.delete(.task, "a", of: mac)
        #expect(files(directory).isEmpty)
    }

    @Test("A pairing opens only its own chats, and they go with its key when it is removed")
    func pairings() throws {
        let directory = place(), drawer = Drawer()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = CompanionSavedChats(directory: directory, keys: drawer.keys, tombstones: .init())
        #expect(try save(store, "studio", "a", of: mac))
        #expect(try save(store, "mini", "a", of: other))
        #expect(store.load(Page.self, .task, "a", of: mac) == Page(words: "studio") && store.load(Page.self, .task, "a", of: other) == Page(words: "mini"))

        // One still being written when the pairing goes doesn't bring it back.
        let late = store.nextRevision(.task, "b", of: mac)
        store.delete(mac)
        #expect(try !store.save(Page(words: "late"), .task, "b", of: mac, revision: late))
        #expect(store.load(Page.self, .task, "a", of: mac) == nil && drawer.count == 1 && files(directory).count == 1)
        #expect(store.load(Page.self, .task, "a", of: other) == Page(words: "mini"))
    }

    @Test("A chat goes at once when it may no longer be seen, and an older save doesn't bring it back")
    func oneChat() throws {
        let directory = place(), drawer = Drawer()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = CompanionSavedChats(directory: directory, keys: drawer.keys, tombstones: .init())
        #expect(try save(store, "a", "a", of: mac))
        #expect(try save(store, "b", "b", of: mac))
        #expect(store.ids(.task, of: mac)?.sorted() == ["a", "b"])
        let late = store.nextRevision(.task, "a", of: mac)
        store.delete(.task, "a", of: mac)
        #expect(try !store.save(Page(words: "late"), .task, "a", of: mac, revision: late))
        #expect(store.ids(.task, of: mac) == ["b"])
        // An older save loses to a newer one too.
        let old = store.nextRevision(.task, "b", of: mac)
        #expect(try save(store, "new", "b", of: mac))
        #expect(try !store.save(Page(words: "old"), .task, "b", of: mac, revision: old))
        #expect(store.load(Page.self, .task, "b", of: mac) == Page(words: "new"))
    }

    @Test("Only the chats saved last are kept")
    func limit() throws {
        let directory = place(), drawer = Drawer()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = CompanionSavedChats(directory: directory, keys: drawer.keys, tombstones: .init())
        let limit = CompanionSavedChats.Kind.task.limit
        #expect(limit == 30)
        for index in 0..<limit { #expect(try save(store, "\(index)", "t\(index)", of: mac)) }
        // Their times are set apart: files made at once can share one.
        for file in files(directory) { try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -100)], ofItemAtPath: file.path) }
        #expect(try save(store, "again", "t0", of: mac))
        #expect(try save(store, "new", "new", of: mac))
        #expect(files(directory).count == limit)
        #expect(store.load(Page.self, .task, "t0", of: mac) == Page(words: "again") && store.load(Page.self, .task, "new", of: mac) == Page(words: "new"))
        #expect(try !save(store, String(repeating: "x", count: CompanionSavedChats.maxBytes), "large", of: mac))
    }

    @Test("A file that was changed or moved is not shown")
    func tampered() throws {
        let directory = place(), drawer = Drawer()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = CompanionSavedChats(directory: directory, keys: drawer.keys, tombstones: .init())
        #expect(try save(store, "a", "a", of: mac))
        let first = try #require(files(directory).first)
        #expect(try save(store, "b", "b", of: mac))
        let second = try #require(files(directory).first { $0 != first })
        let good = try Data(contentsOf: first)
        try Data(contentsOf: second).write(to: first)
        #expect(store.load(Page.self, .task, "a", of: mac) == nil)
        try (good.dropLast() + [good.last! ^ 1]).write(to: first)
        #expect(store.load(Page.self, .task, "a", of: mac) == nil)
    }
}
