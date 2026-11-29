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
    public static let version = 1
    /// Rows kept per list (the large widget shows three).
    public static let maxItems = 3
    public static let maxTitle = 80
    public static let maxWord = 32
    public static let maxLabel = 40
    /// The workspace name shown while titles are off: the Mac's own name can be a person's or a client's.
    public static let genericLabel = "Your Mac"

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

        public init(id: String, taskId: String?, title: String?, project: String?, status: String, age: String?) {
            self.id = id
            self.taskId = taskId
            self.title = title
            self.project = project
            self.status = status
            self.age = age
        }
    }

    public var v: Int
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

    public init(
        savedAt: Date, workspaceLabel: String, showsTitles: Bool, needsCount: Int, needs: [Item], runningCount: Int,
        runningMore: Bool, running: [Item], lastResult: Item?
    ) {
        v = Self.version
        self.savedAt = savedAt
        self.workspaceLabel = workspaceLabel
        self.showsTitles = showsTitles
        self.needsCount = needsCount
        self.needs = needs
        self.runningCount = runningCount
        self.runningMore = runningMore
        self.running = running
        self.lastResult = lastResult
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
        out.workspaceLabel = Self.genericLabel
        out.needs = needs.map(strip)
        out.running = running.map(strip)
        out.lastResult = lastResult.map(strip)
        return out
    }

    /// What may be shown or spoken right now: while the iPhone is locked, counts only whatever the setting says (Siri
    /// answers and the Shortcuts picker aren't covered by the Lock Screen's redaction).
    public func visible(locked: Bool) -> CompanionGlance {
        locked && showsTitles ? hidingTitles() : self
    }

    /// Every row that opens a task, once each (for the Shortcuts task picker).
    public var openableTasks: [Item] {
        var seen = Set<String>()
        return (needs + running + [lastResult].compactMap { $0 }).filter { item in
            guard let task = item.taskId else { return false }
            return seen.insert(task).inserted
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

        var needs = (needsPage?.rows ?? []).map { Self.item($0, showTitles: showTitles) }
        needs += (needsPage?.otherNeeds ?? []).map { Self.item($0, showTitles: showTitles) }
        if needsPage == nil {
            // Only the All view was loaded: its rows that wait on a person.
            needs = (allPage?.rows ?? []).filter { $0.rank == 0 }.map { Self.item($0, showTitles: showTitles) }
        }
        let needsCount = max(snapshot.needsCount ?? 0, needsPage == nil ? needs.count : (needsPage?.rows.count ?? 0) + (needsPage?.otherNeeds.count ?? 0))

        let runningRows = runningPage?.rows ?? (allPage?.rows ?? []).filter { $0.rank == 1 }
        let running = runningRows.map { Self.item($0, showTitles: showTitles) }

        let finished = donePage?.rows.first ?? (allPage?.rows ?? []).first { $0.rank == 3 }

        self.init(
            savedAt: snapshot.savedAt,
            workspaceLabel: showTitles
                ? CompanionSecretRedactor.displayLine(snapshot.workspaceLabel, limit: Self.maxLabel) ?? Self.genericLabel
                : Self.genericLabel,
            showsTitles: showTitles,
            needsCount: needsCount,
            needs: Array(needs.prefix(Self.maxItems)),
            runningCount: runningRows.count,
            runningMore: runningPage?.next != nil,
            running: Array(running.prefix(Self.maxItems)),
            lastResult: finished.map { Self.item($0, showTitles: showTitles) }
        )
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

/// The glance file in the App Group container. Written atomically, readable after the iPhone's first unlock (widgets
/// refresh on the Lock Screen), excluded from backups. `delete()` runs whenever the snapshot is dropped (remove,
/// refused, damaged, pair again).
public struct CompanionGlanceStore: Sendable {
    public static let fileName = "glance-v1.json"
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

    var fileURL: URL { directory.appendingPathComponent(Self.fileName) }

    public func save(_ glance: CompanionGlance) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        let data = try encoder.encode(glance)
        var target = fileURL
        #if os(iOS)
        try data.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: target, options: [.atomic])
        #endif
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? target.setResourceValues(values)
    }

    /// The glance, or nil (none, unreadable, another version).
    public func load() -> CompanionGlance? {
        guard let data = try? Data(contentsOf: fileURL) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        guard let glance = try? decoder.decode(CompanionGlance.self, from: data), glance.v == CompanionGlance.version
        else { return nil }
        return glance
    }

    /// Removes the file. A missing file is fine; any other failure is reported (the caller keeps the scrub pending).
    public func delete() throws {
        do {
            try FileManager.default.removeItem(at: fileURL)
        } catch let error as CocoaError where error.code == .fileNoSuchFile {
            return
        }
    }
}

extension CompanionGlanceStore: CompanionGlanceFiles {}

// MARK: - Writing without ever leaving old titles behind

/// Where the glance lives (the App Group file in the app, a fake in tests).
public protocol CompanionGlanceFiles: Sendable {
    func save(_ glance: CompanionGlance) throws
    func delete() throws
    func load() -> CompanionGlance?
}

/// "Show nothing": set when an old glance could be neither replaced nor removed. Readers honour it; the next good
/// write or removal clears it. Kept apart from the file (the app uses the App Group's preferences).
public protocol CompanionScrubFlag: AnyObject {
    var pending: Bool { get set }
}

public enum CompanionGlanceWriter {
    public enum Outcome: Equatable, Sendable {
        case written
        case removed
        /// The write failed, so the old file was removed: readers show nothing until the next write.
        case removedAfterFailure
        /// Neither the write nor the removal worked: readers show nothing (the flag) until one does.
        case scrubPending
    }

    /// Writes `glance`. If that fails, the old glance (which may hold titles the person just turned off) is removed;
    /// if that fails too, the scrub flag makes every reader show nothing.
    public static func write(_ glance: CompanionGlance, files: some CompanionGlanceFiles, flag: some CompanionScrubFlag) -> Outcome {
        do {
            try files.save(glance)
            flag.pending = false
            return .written
        } catch {
            return remove(files: files, flag: flag) == .removed ? .removedAfterFailure : .scrubPending
        }
    }

    /// Removes the glance (unpaired, refused, damaged, paired again).
    public static func remove(files: some CompanionGlanceFiles, flag: some CompanionScrubFlag) -> Outcome {
        do {
            try files.delete()
            flag.pending = false
            return .removed
        } catch {
            flag.pending = true
            return .scrubPending
        }
    }

    /// What a widget or intent may read: nothing while a scrub is pending.
    public static func read(files: some CompanionGlanceFiles, flag: some CompanionScrubFlag) -> CompanionGlance? {
        flag.pending ? nil : files.load()
    }
}
