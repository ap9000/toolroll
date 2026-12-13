import Darwin
import Foundation

struct ComputerUseStream {
    let fd: Int32
    private var deadline = ContinuousClock.now + .seconds(3)
    private var buffer = Data()
    private var lines = ComputerUseLines()

    private let checkCancellation: () throws -> Void

    init(_ fd: Int32, checkCancellation: @escaping () throws -> Void = {}) throws {
        self.checkCancellation = checkCancellation
        self.fd = fd
        var enabled: Int32 = 1
        guard setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout.size(ofValue: enabled))) == 0,
              fcntl(fd, F_SETFL, O_NONBLOCK) == 0 else { throw BridgeError.unavailable }
    }

    mutating func authenticated() throws {
        try check()
        deadline = .now + .seconds(3)
    }

    func check() throws {
        try checkCancellation()
        guard ContinuousClock.now < deadline else { throw BridgeError.unavailable }
    }

    private func wait(_ event: Int32) throws {
        var item = pollfd(fd: fd, events: Int16(event), revents: 0)
        while true {
            try check()
            let duration = (deadline - .now).components
            let ms = duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000
            let result = poll(&item, 1, Int32(max(1, min(100, ms))))
            if result > 0 {
                guard item.revents & Int16(event) != 0 else { throw BridgeError.unavailable }
                return
            }
            if result < 0 && errno != EINTR { throw BridgeError.unavailable }
        }
    }

    mutating func pollLine() throws -> Data? {
        try check()
        lines.limit = 8 * 1024 * 1024
        if buffer.isEmpty {
            var item = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let count = poll(&item, 1, 25)
            if count == 0 || (count < 0 && errno == EINTR) { return nil }
            guard count > 0 else { throw BridgeError.unavailable }
        }
        repeat {
            let next = try byte()
            if let frame = try lines.append(next) { return frame }
        } while !buffer.isEmpty
        return nil
    }

    func write(_ data: Data, ticket: ComputerUseTicket? = nil, validate: () throws -> Void = {}) throws {
        try data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count {
                try wait(POLLOUT)
                try validate()
                func chunk() -> Int { Darwin.write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset) }
                let n = try ticket?.whileValid(chunk) ?? chunk()
                guard n > 0 else { throw BridgeError.unavailable }
                offset += n
            }
        }
    }

    mutating func byte() throws -> UInt8 {
        if buffer.isEmpty {
            try wait(POLLIN)
            var bytes = [UInt8](repeating: 0, count: 2049)
            let count = Darwin.read(fd, &bytes, bytes.count)
            guard count > 0 else { throw BridgeError.unavailable }
            buffer = Data(bytes.prefix(count))
        }
        return buffer.removeFirst()
    }

    mutating func line() throws -> Data {
        try check()
        while true {
            let next = try byte()
            if let frame = try lines.append(next) { return frame }
        }
    }

    mutating func headers() throws -> [String] {
        var data = Data()
        while data.count < 8192 {
            data.append(try byte())
            if data.suffix(4) == Data([13, 10, 13, 10]) {
                return String(decoding: data, as: UTF8.self).components(separatedBy: "\r\n")
            }
        }
        throw BridgeError.refused
    }
}
