import Foundation

public struct TerminalSize: Equatable, Sendable {
    public let columns, rows: Int
    public init(_ columns: Int, _ rows: Int) { self.columns = columns; self.rows = rows }
    var valid: Bool { (2...500).contains(columns) && (1...200).contains(rows) }
}

public enum TerminalEvent: Sendable {
    case meta(TerminalSize, shortened: Bool)
    case replay(Data)
    case ready(ended: Bool)
    case role(attachment: String, epoch: UInt64, occupied: Bool, deadline: Date?)
    case output(Data)
    case grid(TerminalSize)
    case accepted(epoch: UInt64, deadline: Date, grid: TerminalSize?)
    case stopped
    case exit(code: Int?, signal: Int?)
}

public enum TerminalFailure: Error, Sendable {
    case invalid, closed, slow, stopped, unavailable, controlChanged, unknown
}

public enum TerminalCommand: Sendable {
    case input(String), grid(TerminalSize), release
}

public final class TerminalPermit: Sendable {
    private let lock = NSLock()
    nonisolated(unsafe) private var active = true
    public init() {}
    public func cancel() { lock.withLock { active = false } }
    public var valid: Bool { lock.withLock { active } }
}

struct TerminalWire {
    let terminal: String
    private enum Phase { case meta, snapshot, role, live, exit }
    private var phase = Phase.meta
    private var snapshotBytes = 0
    private var ended = false
    private var revision: UInt64 = 0
    private var size = TerminalSize(0, 0)
    private var nonce = ""
    private(set) var epoch: UInt64 = 0
    private var deadline: Date?
    private var next: UInt32 = 1
    private var pending: [(seq: UInt32, count: Int, grid: TerminalSize?)] = []
    private var applied: TerminalSize?
    private var releasing = false
    var finished: Bool { phase == .exit }
    var writing: Bool { deadline != nil && !releasing }
    init(terminal: String) { self.terminal = terminal }

    private struct Record: Decodable {
        let attachment, terminal, role, owner: String?
        let revision, epoch, deadline: UInt64?
        let cols, rows, code, signal: Int?
        let seq: UInt32?
        let shortened, ended: Bool?
        var size: TerminalSize { .init(cols ?? 0, rows ?? 0) }
        var expiry: Date? { deadline.map { Date(timeIntervalSince1970: Double($0) / 1000) } }
    }

    private func decode(_ data: Data, keys: Set<String>) throws -> Record {
        guard data.count <= 1024, data.first == 123, data.last == 125,
              let text = String(data: data, encoding: .utf8), !text.contains("\\") else { throw TerminalFailure.invalid }
        let parts = text.dropFirst().dropLast().split(separator: ",")
        var remaining = keys
        for part in parts {
            let pair = part.split(separator: ":", omittingEmptySubsequences: false)
            guard pair.count == 2, pair[0].first == "\"", pair[0].last == "\"",
                  remaining.remove(String(pair[0].dropFirst().dropLast())) != nil else { throw TerminalFailure.invalid }
        }
        guard remaining.isEmpty else { throw TerminalFailure.invalid }
        return try JSONDecoder().decode(Record.self, from: data)
    }

    mutating func read(_ bytes: Data) throws -> TerminalEvent {
        guard (2...16385).contains(bytes.count), let tag = CompanionTerminalRecord(rawValue: bytes.first!) else {
            throw TerminalFailure.invalid
        }
        let body = Data(bytes.dropFirst())
        switch (phase, tag) {
        case (.meta, .meta):
            let r = try decode(body, keys: ["terminal","attachment","cols","rows","revision","shortened"])
            guard r.terminal == terminal, let id = r.attachment, id.isTerminalID,
                  let v = r.revision, v > 0, r.size.valid, let short = r.shortened else { throw TerminalFailure.invalid }
            nonce = id
            revision = v
            size = r.size
            phase = .snapshot
            return .meta(size, shortened: short)
        case (.snapshot, .snapshot):
            snapshotBytes += body.count
            guard snapshotBytes <= 192 * 1024 else { throw TerminalFailure.invalid }
            return .replay(body)
        case (.snapshot, .ready):
            guard let value = try decode(body, keys: ["ended"]).ended else { throw TerminalFailure.invalid }
            ended = value
            phase = .role
            return .ready(ended: value)
        case (.role, .control), (.live, .control):
            let r = try decode(body, keys: ["role","owner","epoch","deadline"])
            guard let e = r.epoch, e >= epoch, e > 0,
                  (r.role == "observer" && r.deadline == nil && (r.owner == nil || r.owner == "other")) ||
                  (r.role == "controller" && r.owner == "self" && r.deadline != nil && !ended && phase == .live),
                  e != epoch || (deadline != nil) == (r.deadline != nil) else { throw TerminalFailure.invalid }
            if e != epoch { pending.removeAll(); applied = nil; releasing = false }
            epoch = e
            phase = .live
            deadline = r.expiry
            return .role(attachment: nonce, epoch: e, occupied: r.owner != nil, deadline: releasing ? nil : deadline)
        case (.live, .data): return .output(body)
        case (.live, .grid):
            let r = try decode(body, keys: ["cols","rows","revision"])
            guard revision < .max, r.revision == revision + 1, r.size.valid else { throw TerminalFailure.invalid }
            revision += 1
            size = r.size
            return .grid(size)
        case (.live, .ack):
            let r = try decode(body, keys: ["seq","epoch","deadline"])
            guard deadline != nil, let expiry = r.expiry, r.epoch == epoch,
                  let index = pending.firstIndex(where: { $0.seq == r.seq }) else { throw TerminalFailure.invalid }
            let grid = pending[...index].compactMap(\.grid).last
            if let grid {
                guard grid == size else { throw TerminalFailure.stopped }
                applied = grid
            }
            pending.removeFirst(index + 1)
            deadline = expiry
            return .accepted(epoch: epoch, deadline: expiry, grid: grid)
        case (.live, .inputFull):
            _ = try decode(body, keys: [])
            releasing = true
            return .stopped
        case (.live, .exit):
            let r = try decode(body, keys: ["code","signal"])
            phase = .exit
            deadline = nil
            return .exit(code: r.code, signal: r.signal)
        default: throw TerminalFailure.invalid
        }
    }

    mutating func send(_ command: TerminalCommand, stream: UInt32, epoch expected: UInt64, now: Date) throws -> CompanionFrame {
        guard phase == .live, writing, epoch == expected, let deadline, now < deadline,
              deadline.timeIntervalSince(now) <= 65, next < .max else { throw TerminalFailure.closed }
        var data = Data([0])
        for offset in stride(from: 0, to: 32, by: 2) {
            data.append(UInt8(nonce.dropFirst(offset).prefix(2), radix: 16)!)
        }
        withUnsafeBytes(of: epoch.bigEndian) { data.append(contentsOf: $0) }
        var grid: TerminalSize?
        switch command {
        case .input(let text):
            guard applied == size, (1...16384).contains(text.utf8.count) else { throw TerminalFailure.stopped }
            data[0] = 1
            data.append(contentsOf: text.utf8)
        case .grid(let value):
            guard value.valid, !pending.contains(where: { $0.grid != nil }) else { throw TerminalFailure.stopped }
            data[0] = 2
            for n in [value.columns, value.rows] {
                withUnsafeBytes(of: UInt16(n).bigEndian) { data.append(contentsOf: $0) }
            }
            applied = nil
            grid = value
        case .release:
            data[0] = 3
            releasing = true
        }
        if !releasing {
            let count = data.count - 25
            guard pending.count < 16, pending.reduce(count, { $0 + $1.count }) <= 32768 else { throw TerminalFailure.stopped }
            pending.append((next, count, grid))
        }
        defer { next += 1 }
        return .init(type: .termIn, streamId: stream, seq: next, payload: data)
    }
}

extension String {
    package var isTerminalID: Bool { utf8.count == 32 && utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) } }
}

struct TerminalBudget {
    private var last = 0.0, outputGrants = 60.0
    private var frames = 110.0, bytes = 1_000_000.0, keys = 10.0
    mutating func charge(_ frame: CompanionFrame, terminalCredit: Bool, at now: Double) throws {
        let delta = max(0, now - last)
        last = max(last, now)
        frames = min(110, frames + delta * 10)
        bytes = min(1_000_000, bytes + delta * 69_000)
        keys = min(10, keys + delta * 6)
        outputGrants = min(60, outputGrants + delta * 7)
        let typing = frame.type == .termIn && frame.payload.first != 3
        let urgent = [.cancel, .pong, .ping].contains(frame.type) || (frame.type == .termIn && !typing)
        let cost = Double(frame.payload.count + 29)
        let reserve = urgent ? 0.0 : typing ? 16.0 : 10.0
        guard frames >= reserve + 1, bytes >= cost + (urgent ? 0 : typing ? 8192 : 4096),
              !terminalCredit || outputGrants >= 1, !typing || keys >= 1 else { throw TerminalFailure.slow }
        if terminalCredit { outputGrants -= 1 }
        frames -= 1
        bytes -= cost
        if typing { keys -= 1 }
    }
    var groupTyping: Bool { keys < 3 }
}
