import Foundation

public enum CompanionDeviceName {
    public static func sanitized(_ name: String) -> String? {
        let cleaned = String(String.UnicodeScalarView(name.unicodeScalars.filter { scalar in
            !CharacterSet.controlCharacters.contains(scalar) && !(0x202A...0x202E).contains(scalar.value)
                && !(0x2066...0x2069).contains(scalar.value)
        })).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        return String(cleaned.prefix(CompanionWire.maxDeviceNameLength))
    }
}
