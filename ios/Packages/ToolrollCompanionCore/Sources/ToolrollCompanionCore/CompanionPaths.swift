extension PairingPayloadError {
    /// What the person sees.
    public var userMessage: String {
        switch self {
        case .olderToolroll:
            return "This QR code is from an older Toolroll — update Toolroll on your Mac."
        case .newerToolroll:
            return "This QR code is from a newer Toolroll. Update this app, then scan again."
        case .expired:
            return "This pairing code has expired, or this \(CompanionDeviceName.current)'s date & time is off. Show a new code on your Mac, and check Settings → General → Date & Time."
        case .invalid:
            return "That isn't a Toolroll pairing code. On your Mac, open Settings → Phone → Pair an iPhone for a new one."
        }
    }
}
