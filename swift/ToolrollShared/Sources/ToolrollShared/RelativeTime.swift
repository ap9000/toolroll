import Foundation

public enum RelativeTime {
    nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    nonisolated(unsafe) private static let whole = ISO8601DateFormatter()
    nonisolated(unsafe) private static let relative: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .short
        return formatter
    }()

    private enum FastUTCParse {
        case parsed(Date)
        case invalid
        case fallback
    }

    public static func date(_ string: String?) -> Date? {
        guard let string, !string.isEmpty else { return nil }
        switch parseUTCISO8601(string) {
        case .parsed(let date):
            return date
        case .invalid:
            return nil
        case .fallback:
            return fractional.date(from: string) ?? whole.date(from: string)
        }
    }

    /// Fast pure-Swift parser for standard UTC ISO-8601 timestamps (`YYYY-MM-DDTHH:MM:SS(.sss)?Z`),
    /// avoiding slow `ISO8601DateFormatter` double-parsing on list and thread cards.
    private static func parseUTCISO8601(_ raw: String) -> FastUTCParse {
        let bytes = Array(raw.utf8)
        let count = bytes.count
        guard count >= 20, bytes[count - 1] == UInt8(ascii: "Z"),
              bytes[4] == UInt8(ascii: "-"),
              bytes[7] == UInt8(ascii: "-"),
              bytes[10] == UInt8(ascii: "T"),
              bytes[13] == UInt8(ascii: ":"),
              bytes[16] == UInt8(ascii: ":") else {
            return .fallback
        }
        func digit(_ index: Int) -> Int? {
            let v = Int(bytes[index]) - 48
            return (v >= 0 && v <= 9) ? v : nil
        }
        func two(_ i: Int) -> Int? {
            guard let a = digit(i), let b = digit(i + 1) else { return nil }
            return a * 10 + b
        }
        func four(_ i: Int) -> Int? {
            guard let a = two(i), let b = two(i + 2) else { return nil }
            return a * 100 + b
        }
        guard let year = four(0),
              let month = two(5), (1...12).contains(month),
              let day = two(8),
              let hour = two(11), (0...23).contains(hour),
              let minute = two(14), (0...59).contains(minute),
              let second = two(17), (0...59).contains(second) else {
            return .invalid
        }
        let maxDay: Int
        switch month {
        case 2:
            let leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
            maxDay = leap ? 29 : 28
        case 4, 6, 9, 11:
            maxDay = 30
        default:
            maxDay = 31
        }
        guard (1...maxDay).contains(day) else { return .invalid }
        var fracSeconds = 0.0
        if count > 20 {
            guard bytes[19] == UInt8(ascii: "."), count > 21 else { return .invalid }
            var scale = 0.1
            for i in 20..<(count - 1) {
                guard let d = digit(i) else { return .invalid }
                fracSeconds += Double(d) * scale
                scale *= 0.1
            }
        }
        // Civil days since Unix epoch (Howard Hinnant's exact proleptic Gregorian formula).
        let y = month <= 2 ? year - 1 : year
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let m = month > 2 ? month - 3 : month + 9
        let doy = (153 * m + 2) / 5 + day - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        let days = era * 146_097 + doe - 719_468
        let secs = Double(days) * 86_400.0 + Double(hour * 3600 + minute * 60 + second) + fracSeconds
        return .parsed(Date(timeIntervalSince1970: secs))
    }

    public static func ago(_ date: Date, now: Date = Date()) -> String {
        if now.timeIntervalSince(date) < 60 { return "just now" }
        return relative.localizedString(for: date, relativeTo: now)
    }
}
