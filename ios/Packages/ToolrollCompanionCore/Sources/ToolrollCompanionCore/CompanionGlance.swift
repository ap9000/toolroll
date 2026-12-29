import Foundation

/// What the iPhone's system surfaces (widgets, the Lock Screen, Live Activities, Siri and Shortcuts) may show: a small,
/// display-only digest of the last-seen snapshot, written to the App Group so the widget extension can read it.
///
/// - It is derived from `CompanionSnapshot` only. Widgets and intents never open a connection of their own.
/// - No keys, ids of the pairing, console address, plans, diffs or step details: counts, a few rows' words, and task
///   ids (safe characters only) so a tap can open the task in the app.
/// - Titles and project names are kept only when the person turned on "Show task titles" (off by default); every kept
///   string has secret-shaped runs hidden and is cut to one short line.
public struct CompanionGlance: Codable, Equatable, Sendable {
    /// 2: adds `generation` (round 2). A version-1 file never decodes, so it never shows.
    public static let version = 2
    /// Rows kept per list (the large widget shows three).
    public static let maxItems = 3
    public static let maxTitle = 80
    public static let maxWord = 32
    public static let maxLabel = 40
    /// The workspace name shown while titles are off: the Mac's own name can be a person's or a client's.
    public static let genericLabel = "Your Mac"

    /// "Your Mac" for one Mac, "2 Macs" for several: never a Mac's own name.
    public static func genericLabel(macs count: Int?) -> String {
        guard let count, count > 1 else { return genericLabel }
        return "\(count) Macs"
    }

    public struct Item: Codable, Equatable, Sendable, Identifiable {
        /// The row's id (a task id, or a waiting ask's id), safe characters only.
        public var id: String
        /// Set when the row is a task the app can open.
        public var taskId: String?
        /// Nil when titles are hidden.
        public var title: String?
        /// Nil when titles are hidden.
        public var project: String?
        /// The state in a few words ("Plan ready", "Running", "Landed").
        public var status: String
        /// How long ago, in the Mac's words ("4m").
        public var age: String?
        /// Which paired Mac the row is on (this iPhone's own slot id, never the Mac's ids); nil in a one-Mac glance
        /// written by an older build.
        public var mac: String?

        public init(id: String, taskId: String?, title: String?, project: String?, status: String, age: String?, mac: String? = nil) {
            self.id = id
            self.taskId = taskId
            self.title = title
            self.project = project
            self.status = status
            self.age = age
            self.mac = mac
        }

        /// Where a tap on this row goes: its task on its own Mac, else nil.
        public var route: CompanionSystemRoute? {
            guard let taskId else { return nil }
            if let mac = CompanionTaskId.valid(mac) { return .macTask(mac: mac, task: taskId) }
            return .task(taskId)
        }
    }

    public struct RoadmapNextUp: Codable, Equatable, Sendable {
        public struct Item: Codable, Equatable, Sendable, Identifiable {
            public var id: String
            /// Nil whenever `showsTitles` is false or the device is locked.
            public var title: String?
            public var priority: Int
            /// Nil whenever `showsTitles` is false or the device is locked.
            public var project: String?
            public var needsYou: Bool
            public var mac: String?

            public init(id: String, title: String?, priority: Int = 0, project: String? = nil, needsYou: Bool = false, mac: String? = nil) {
                self.id = id
                self.title = title
                self.priority = priority
                self.project = project
                self.needsYou = needsYou
                self.mac = mac
            }

            public var route: CompanionSystemRoute {
                guard let validId = CompanionTaskId.valid(id) else { return .roadmap(draft: nil) }
                if let validMac = CompanionTaskId.valid(mac) {
                    return .macRoadmapItem(mac: validMac, item: validId)
                }
                return .roadmapItem(validId)
            }
        }

        public var count: Int
        public var items: [Item]

        public init(count: Int, items: [Item]) {
            self.count = count
            self.items = items
        }
    }

    public var v: Int
    /// Set by CompanionGlanceWriter on each write; readers show the glance only when it equals the allowed marker.
    public var generation: UInt64
    /// When the snapshot behind this was last fresh.
    public var savedAt: Date
    public var workspaceLabel: String
    public var showsTitles: Bool
    public var needsCount: Int
    public var needs: [Item]
    public var runningCount: Int
    /// More running work exists than was loaded (the count is a floor).
    public var runningMore: Bool
    public var running: [Item]
    public var lastResult: Item?
    /// How many Macs this summarizes (nil or 1: one).
    public var macCount: Int?
    /// Roadmap Next-up column digest for the optional Next-up widget; obeys `showsTitles` and is scrubbed on unpair.
    public var roadmapNextUp: RoadmapNextUp?

    public init(
        savedAt: Date, workspaceLabel: String, showsTitles: Bool, needsCount: Int, needs: [Item], runningCount: Int,
        runningMore: Bool, running: [Item], lastResult: Item?, roadmapNextUp: RoadmapNextUp? = nil
    ) {
        v = Self.version
        generation = 0
        self.savedAt = savedAt
        self.workspaceLabel = workspaceLabel
        self.showsTitles = showsTitles
        self.needsCount = needsCount
        self.needs = needs
        self.runningCount = runningCount
        self.runningMore = runningMore
        self.running = running
        self.lastResult = lastResult
        self.roadmapNextUp = roadmapNextUp
    }

    /// The first task a tap should open: what needs you first, then what runs.
    public var topTask: Item? {
        needs.first { $0.taskId != nil } ?? running.first { $0.taskId != nil }
    }

    /// The same glance with every title and project name removed ("Show task titles" turned off).
    public func hidingTitles() -> CompanionGlance {
        func strip(_ item: Item) -> Item {
            var item = item
            item.title = nil
            item.project = nil
            return item
        }
        var out = self
        out.showsTitles = false
        out.workspaceLabel = Self.genericLabel(macs: macCount)
        out.needs = needs.map(strip)
        out.running = running.map(strip)
        out.lastResult = lastResult.map(strip)
        if let nextUp = roadmapNextUp {
            out.roadmapNextUp = RoadmapNextUp(
                count: nextUp.count,
                items: nextUp.items.map {
                    RoadmapNextUp.Item(id: $0.id, title: nil, priority: $0.priority, project: nil, needsYou: $0.needsYou, mac: $0.mac)
                }
            )
        }
        return out
    }

    /// What may be shown or spoken right now: while the iPhone is locked, counts only whatever the setting says (Siri
    /// answers and the Shortcuts picker aren't covered by the Lock Screen's redaction).
    public func visible(locked: Bool) -> CompanionGlance {
        locked && showsTitles ? hidingTitles() : self
    }

    /// Every row that opens a task, once each (for the Shortcuts task picker). Two Macs may use the same task id: a
    /// row is one per Mac and task.
    public var openableTasks: [Item] {
        var seen = Set<String>()
        return (needs + running + [lastResult].compactMap { $0 }).filter { item in
            guard let task = item.taskId else { return false }
            return seen.insert("\(item.mac ?? "")\u{0}\(task)").inserted
        }
    }
}

// MARK: - Building from the snapshot

extension CompanionGlance {
    /// The digest of `snapshot`. `showTitles` is the person's "Show task titles" setting.
    public init(snapshot: CompanionSnapshot, showTitles: Bool) {
        let needsPage = snapshot.inbox[WorkView.needsYou.rawValue]
        let runningPage = snapshot.inbox[WorkView.running.rawValue]
        let allPage = snapshot.inbox[WorkView.all.rawValue]
        let donePage = snapshot.inbox[WorkView.completed.rawValue]
        let needsAt = snapshot.inboxSavedAt?[WorkView.needsYou.rawValue]
        let runningAt = snapshot.inboxSavedAt?[WorkView.running.rawValue]
        let allAt = snapshot.inboxSavedAt?[WorkView.all.rawValue]
        let doneAt = snapshot.inboxSavedAt?[WorkView.completed.rawValue]

        func allIsFresher(than otherPage: InboxPage?, otherAt: Date?) -> Bool {
            guard allPage != nil else { return false }
            guard otherPage != nil else { return true }
            guard let allAt else { return false }
            guard let otherAt else { return true }
            return allAt > otherAt
        }

        // Only the All view was loaded, or All was refreshed more recently than Needs you.
        let useAllForNeeds = allIsFresher(than: needsPage, otherAt: needsAt)
        let source = useAllForNeeds ? allPage : needsPage
        var needs = (source?.groups?.groups ?? []).map { Self.item($0, showTitles: showTitles) }
        needs += (source?.otherRows ?? []).filter { !useAllForNeeds || $0.isWaiting }.map { Self.item($0, showTitles: showTitles) }
        needs += (source?.otherNeeds ?? []).map { Self.item($0, showTitles: showTitles) }
        // The Mac's own figure once it groups linked tasks: its rows can be more than the things to do.
        let needsCount = source?.forYou.map { snapshot.needsCount ?? $0.count } ?? max(snapshot.needsCount ?? 0, useAllForNeeds ? needs.count : (needsPage?.rows.count ?? 0) + (needsPage?.otherNeeds.count ?? 0))

        // Running comes from the Running page when it is at least as fresh as All (or when All
        // truncated before finishing rank 1). Never derive runningMore from All's later pages of
        // completed work, and never keep Live Activity alive when nothing is running.
        let allCoversRunning: Bool = {
            guard let allPage else { return false }
            if allPage.next == nil { return true }
            return allPage.rows.contains { ($0.rank ?? 0) > 1 }
        }()
        let useAllForRunning = (runningPage == nil || allCoversRunning) && allIsFresher(than: runningPage, otherAt: runningAt)
        let runningRows = useAllForRunning
            ? (allPage?.rows ?? []).filter { $0.rank == 1 }
            : (runningPage?.rows ?? [])
        let runningMore = !useAllForRunning && !runningRows.isEmpty && (runningPage?.next != nil)
        let running = runningRows.map { Self.item($0, showTitles: showTitles) }

        let useAllForDone = allIsFresher(than: donePage, otherAt: doneAt)
        let finished = useAllForDone
            ? ((allPage?.rows ?? []).first { $0.rank == 3 } ?? donePage?.rows.first)
            : (donePage?.rows.first ?? (allPage?.rows ?? []).first { $0.rank == 3 })

        let roadmapNextUp: RoadmapNextUp? = snapshot.roadmapNextUp.map { nextUp in
            let items = nextUp.items.prefix(Self.maxItems).map { entry in
                RoadmapNextUp.Item(
                    id: CompanionTaskId.valid(entry.id) ?? "item",
                    title: showTitles ? CompanionSecretRedactor.displayLine(entry.title, limit: Self.maxTitle) : nil,
                    priority: entry.priority,
                    project: showTitles ? CompanionSecretRedactor.displayLine(entry.project, limit: Self.maxLabel) : nil,
                    needsYou: entry.needsYou
                )
            }
            return RoadmapNextUp(count: max(0, nextUp.count), items: Array(items))
        }

        self.init(
            savedAt: snapshot.savedAt,
            workspaceLabel: showTitles
                ? CompanionSecretRedactor.displayLine(snapshot.workspaceLabel, limit: Self.maxLabel) ?? Self.genericLabel
                : Self.genericLabel,
            showsTitles: showTitles,
            needsCount: needsCount,
            needs: Array(needs.prefix(Self.maxItems)),
            runningCount: runningRows.count,
            runningMore: runningMore,
            running: Array(running.prefix(Self.maxItems)),
            lastResult: finished.map { Self.item($0, showTitles: showTitles) },
            roadmapNextUp: roadmapNextUp
        )
    }

    /// The digest of several Macs' snapshots, `sources` in the order the rows should come (the Mac on screen first).
    /// Counts add up; rows keep their Mac (a tap opens the task on the Mac it belongs to); the label is the one Mac's
    /// name with titles on, else "Your Mac" / "2 Macs"; `savedAt` is the oldest of them, so nothing reads fresher than it is.
    public init?(sources: [(mac: String, snapshot: CompanionSnapshot)], showTitles: Bool) {
        guard !sources.isEmpty else { return nil }
        let parts = sources.map { source -> CompanionGlance in
            var one = CompanionGlance(snapshot: source.snapshot, showTitles: showTitles)
            let tag: (Item) -> Item = { var item = $0; item.mac = source.mac; return item }
            one.needs = one.needs.map(tag)
            one.running = one.running.map(tag)
            one.lastResult = one.lastResult.map(tag)
            if var nextUp = one.roadmapNextUp {
                nextUp.items = nextUp.items.map { var item = $0; item.mac = source.mac; return item }
                one.roadmapNextUp = nextUp
            }
            return one
        }
        if parts.count == 1, var only = parts.first {
            only.macCount = 1
            self = only
            return
        }
        let nextUpParts = parts.compactMap(\.roadmapNextUp)
        let mergedNextUp: RoadmapNextUp? = nextUpParts.isEmpty ? nil : RoadmapNextUp(
            count: nextUpParts.reduce(0) { $0 + $1.count },
            items: Array(nextUpParts.flatMap(\.items).prefix(Self.maxItems))
        )
        self.init(
            savedAt: parts.map(\.savedAt).min() ?? Date(),
            workspaceLabel: Self.genericLabel(macs: parts.count),
            showsTitles: showTitles,
            needsCount: parts.reduce(0) { $0 + $1.needsCount },
            needs: Array(parts.flatMap(\.needs).prefix(Self.maxItems)),
            runningCount: parts.reduce(0) { $0 + $1.runningCount },
            runningMore: parts.contains { $0.runningMore },
            running: Array(parts.flatMap(\.running).prefix(Self.maxItems)),
            lastResult: parts.lazy.compactMap(\.lastResult).first,
            roadmapNextUp: mergedNextUp
        )
        macCount = parts.count
    }

    static func item(_ row: WorkRow, showTitles: Bool) -> Item {
        let id = CompanionTaskId.valid(row.id) ?? "row"
        return Item(
            id: id,
            taskId: CompanionTaskId.valid(row.id),
            title: showTitles ? CompanionSecretRedactor.displayLine(row.title, limit: maxTitle) : nil,
            project: showTitles ? CompanionSecretRedactor.displayLine(row.project, limit: maxLabel) : nil,
            status: CompanionSecretRedactor.displayLine(row.status.label, limit: maxWord)
                ?? CompanionSecretRedactor.displayLine(row.word.word, limit: maxWord) ?? "Task",
            age: CompanionSecretRedactor.displayLine(row.age, limit: 12)
        )
    }

    static func item(_ group: ForYouGroup, showTitles: Bool) -> Item {
        let id = CompanionTaskId.valid(group.id)
        let status = switch group.kind {
        case .approve: needWord(.approve)
        case .answer: needWord(.answer)
        case .review: needWord(.review)
        case .failed: "Failed"
        default: needWord(nil)
        }
        return Item(
            id: id ?? "group",
            taskId: id,
            title: showTitles ? CompanionSecretRedactor.displayLine(group.title, limit: maxTitle) : nil,
            project: showTitles ? CompanionSecretRedactor.displayLine(group.project, limit: maxLabel) : nil,
            status: status,
            age: nil
        )
    }

    static func item(_ need: NeedRow, showTitles: Bool) -> Item {
        let task = CompanionTaskId.fromHref(need.href)
        return Item(
            id: CompanionTaskId.valid(need.id) ?? task ?? "need",
            taskId: task,
            title: showTitles ? CompanionSecretRedactor.displayLine(need.title, limit: maxTitle) : nil,
            project: showTitles ? CompanionSecretRedactor.displayLine(need.project, limit: maxLabel) : nil,
            status: Self.needWord(need.ask),
            age: CompanionSecretRedactor.displayLine(need.age, limit: 12)
        )
    }

    /// A waiting ask in a few fixed words (never the Mac's free text, which may quote anything).
    static func needWord(_ ask: WorkAsk?) -> String {
        switch ask {
        case .release: return "Release waiting"
        case .approve: return "Needs approval"
        case .answer: return "Question for you"
        case .flow: return "Flow waiting"
        case .wrong: return "Something's wrong"
        case .review: return "Ready to review"
        case .setup: return "Setup step"
        case .other, .none: return "Needs you"
        }
    }
}

/// Task ids that may travel to a system surface and back (the same rule Handoff uses).
public enum CompanionTaskId {
    /// Every character checked, so nothing (a trailing newline included) rides along after a valid prefix.
    public static func valid(_ id: String?) -> String? {
        guard let id, (1...128).contains(id.unicodeScalars.count),
              id.unicodeScalars.allSatisfy({ $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == "-") })
        else { return nil }
        return id
    }

    /// `/t/<id>` (the console's task path, optionally with a fragment or query) → `<id>`.
    public static func fromHref(_ href: String?) -> String? {
        guard let href, href.hasPrefix("/t/") else { return nil }
        let rest = href.dropFirst(3)
        let id = rest.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
        return valid(String(id))
    }
}

// MARK: - Storage in the App Group

/// The glance and its "allowed generation" marker in the App Group container. Both are written atomically, readable
/// after the iPhone's first unlock (widgets refresh on the Lock Screen) and excluded from backups. A reader shows the
/// glance only when both read cleanly and their generations match (CompanionGlanceWriter), so a write or delete that
/// fails part-way leaves nothing readable.
public struct CompanionGlanceStore: Sendable {
    public static let glanceName = "glance-v2.json"
    public static let markerName = "glance-allowed-v1.json"
    /// Earlier formats' files: removed on every save and delete (never read).
    public static let legacyNames = ["glance-v1.json"]
    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    /// The App Group's store, or nil when the app isn't entitled to the group (an unsigned build).
    public static func appGroup(_ identifier: String?) -> CompanionGlanceStore? {
        guard let identifier, !identifier.isEmpty, !identifier.hasPrefix("$("),
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)
        else { return nil }
        return CompanionGlanceStore(directory: container.appendingPathComponent("Glance", isDirectory: true))
    }

    var glanceURL: URL { directory.appendingPathComponent(Self.glanceName) }
    var markerURL: URL { directory.appendingPathComponent(Self.markerName) }

    private func write(_ data: Data, to url: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: [.atomic])
        #endif
        var target = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? target.setResourceValues(values)
    }

    private func remove(_ url: URL) throws {
        do {
            try FileManager.default.removeItem(at: url)
        } catch let error as CocoaError where error.code == .fileNoSuchFile {
            return
        }
    }
}

private struct GlanceMarker: Codable {
    var generation: UInt64
}

extension CompanionGlanceStore: CompanionGlanceFiles {
    public func saveGlance(_ glance: CompanionGlance) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        try write(try encoder.encode(glance), to: glanceURL)
        removeLegacy()
    }

    private func removeLegacy() {
        for name in Self.legacyNames { try? remove(directory.appendingPathComponent(name)) }
    }

    /// The glance, or nil (none, unreadable, another version).
    public func loadGlance() -> CompanionGlance? {
        guard let data = try? Data(contentsOf: glanceURL) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        guard let glance = try? decoder.decode(CompanionGlance.self, from: data), glance.v == CompanionGlance.version
        else { return nil }
        return glance
    }

    public func glanceExists() -> Bool {
        FileManager.default.fileExists(atPath: glanceURL.path)
    }

    /// A missing file is fine; any other failure is reported.
    public func deleteGlance() throws {
        removeLegacy()
        try remove(glanceURL)
    }

    /// Written, then read back: a marker that doesn't read back as written counts as a failed write.
    public func saveMarker(_ generation: UInt64) throws {
        try write(try JSONEncoder().encode(GlanceMarker(generation: generation)), to: markerURL)
        guard loadMarker() == generation else { throw CocoaError(.fileWriteUnknown) }
    }

    public func loadMarker() -> UInt64? {
        guard let data = try? Data(contentsOf: markerURL),
              let marker = try? JSONDecoder().decode(GlanceMarker.self, from: data)
        else { return nil }
        return marker.generation
    }

    public func deleteMarker() throws {
        try remove(markerURL)
    }
}

// MARK: - Writing without ever leaving old titles behind

/// Where the glance and its marker live (the App Group in the app, a fake in tests).
public protocol CompanionGlanceFiles: Sendable {
    func saveGlance(_ glance: CompanionGlance) throws
    func loadGlance() -> CompanionGlance?
    func glanceExists() -> Bool
    func deleteGlance() throws
    func saveMarker(_ generation: UInt64) throws
    func loadMarker() -> UInt64?
    func deleteMarker() throws
}

/// A second, best-effort "show nothing" (the app keeps it in the App Group's preferences). The files are what make a
/// failure fail closed; this only covers the case where neither file could be changed at all.
public protocol CompanionScrubFlag: AnyObject {
    var pending: Bool { get set }
}

/// Writes and removes the glance so that a reader only ever sees a glance the app finished writing:
/// - write: the glance gets a new, higher generation and is saved, then the marker is set to it. A failed glance save
///   removes the marker (and tries the file); a failed marker save leaves old marker vs new glance, which no reader
///   shows.
/// - remove: the marker goes first, then the file.
/// - read: nothing unless both read cleanly and the generations match, and the flag isn't up.
public enum CompanionGlanceWriter {
    public enum Outcome: Equatable, Sendable {
        /// Readers see the new glance.
        case written
        /// Nothing is left.
        case removed
        /// Readers see nothing, but a file is left to clean up (retry).
        case hidden
        /// Nothing on disk could be changed: only the flag stands between readers and the old glance.
        case exposed

        /// Settings should say something went wrong (and offer Try again).
        public var needsAttention: Bool { self == .hidden || self == .exposed }
    }

    public static func write(
        _ glance: CompanionGlance, files: some CompanionGlanceFiles, flag: some CompanionScrubFlag, now: Date = Date()
    ) -> Outcome {
        var next = glance
        let known = max(files.loadMarker() ?? 0, files.loadGlance()?.generation ?? 0)
        let clock = UInt64(max(0, now.timeIntervalSince1970 * 1000))
        next.generation = max(clock, known + 1)
        do {
            try files.saveGlance(next)
        } catch {
            let markerGone = (try? files.deleteMarker()) != nil
            let glanceGone = (try? files.deleteGlance()) != nil
            return settle(markerGone: markerGone, glanceGone: glanceGone, flag: flag)
        }
        do {
            try files.saveMarker(next.generation)
        } catch {
            // Old marker, new glance: nothing is shown until a write gets through.
            flag.pending = true
            return .hidden
        }
        flag.pending = false
        return .written
    }

    /// Removes the glance (unpaired, refused, damaged, paired again, titles turned off with nothing fresh to show).
    public static func remove(files: some CompanionGlanceFiles, flag: some CompanionScrubFlag) -> Outcome {
        let markerGone = (try? files.deleteMarker()) != nil
        let glanceGone = (try? files.deleteGlance()) != nil
        return settle(markerGone: markerGone, glanceGone: glanceGone, flag: flag)
    }

    private static func settle(markerGone: Bool, glanceGone: Bool, flag: some CompanionScrubFlag) -> Outcome {
        switch (markerGone, glanceGone) {
        case (true, true):
            flag.pending = false
            return .removed
        case (false, false):
            flag.pending = true
            return .exposed
        default:
            flag.pending = true
            return .hidden
        }
    }

    /// Settings → Try again, and turning titles off: write `fresh` (a glance from a snapshot read since the app was
    /// last paired), or, with none, only remove. The old file is never read back and rewritten, so a glance from a
    /// removed pairing can't come back.
    public static func refresh(
        fresh: CompanionGlance?, files: some CompanionGlanceFiles, flag: some CompanionScrubFlag
    ) -> Outcome {
        guard let fresh else { return remove(files: files, flag: flag) }
        return write(fresh, files: files, flag: flag)
    }

    /// What a widget, intent or the Live Activity may show.
    public static func read(files: some CompanionGlanceFiles, flag: some CompanionScrubFlag) -> CompanionGlance? {
        guard !flag.pending, let marker = files.loadMarker(), let glance = files.loadGlance(),
              glance.generation == marker
        else { return nil }
        return glance
    }

    /// A glance file is on disk that readers can't use (a write or removal stopped part-way), or the flag is up: the app
    /// shows the problem in Settings from launch and retries.
    public static func needsCleanup(files: some CompanionGlanceFiles, flag: some CompanionScrubFlag) -> Bool {
        flag.pending || (files.glanceExists() && read(files: files, flag: flag) == nil)
    }
}

/// One ordered, lock-serialized writer for the App Group glance and marker files.
/// Checks the claimed revision inside the lock before touching disk so a delayed detached write can never
/// overwrite a newer write or resurrect a glance after `remove()` / `refresh(fresh: nil)`.
public final class CompanionGlanceOrderedWriter: @unchecked Sendable {
    private let lock = NSLock()
    private var issued: UInt64 = 0
    private var committed: UInt64 = 0

    public init() {}

    /// Claims the next strictly increasing revision for a detached glance write.
    public func nextRevision() -> UInt64 {
        lock.withLock {
            let next = max(issued, committed) &+ 1
            issued = next
            return next
        }
    }

    /// Writes `glance` only if `revision` is still the latest claimed revision and newer than the
    /// last committed write or removal. Returns `nil` without touching disk if superseded.
    @discardableResult
    public func writeIfCurrent(
        _ glance: CompanionGlance,
        revision: UInt64,
        files: some CompanionGlanceFiles,
        flag: some CompanionScrubFlag,
        now: Date = Date()
    ) -> CompanionGlanceWriter.Outcome? {
        lock.withLock {
            guard revision > committed, revision >= issued else { return nil }
            if revision > issued { issued = revision }
            let outcome = CompanionGlanceWriter.write(glance, files: files, flag: flag, now: now)
            committed = revision
            return outcome
        }
    }

    /// Serializes glance removal with all in-flight writes and advances the revision watermark so
    /// no earlier write can recreate the file afterward.
    @discardableResult
    public func remove(
        files: some CompanionGlanceFiles,
        flag: some CompanionScrubFlag
    ) -> CompanionGlanceWriter.Outcome {
        lock.withLock {
            let next = max(issued, committed) &+ 1
            issued = next
            committed = next
            return CompanionGlanceWriter.remove(files: files, flag: flag)
        }
    }

    /// Serializes a synchronous refresh (write `fresh`, or remove when nil) and advances the
    /// revision watermark so no earlier detached write can land afterward.
    @discardableResult
    public func refresh(
        fresh: CompanionGlance?,
        files: some CompanionGlanceFiles,
        flag: some CompanionScrubFlag,
        now: Date = Date()
    ) -> CompanionGlanceWriter.Outcome {
        lock.withLock {
            let next = max(issued, committed) &+ 1
            issued = next
            committed = next
            guard let fresh else { return CompanionGlanceWriter.remove(files: files, flag: flag) }
            return CompanionGlanceWriter.write(fresh, files: files, flag: flag, now: now)
        }
    }

    /// Reads the current glance under the same lock so readers never race a write or removal.
    public func read(
        files: some CompanionGlanceFiles,
        flag: some CompanionScrubFlag
    ) -> CompanionGlance? {
        lock.withLock {
            CompanionGlanceWriter.read(files: files, flag: flag)
        }
    }
}
