import CryptoKit
import Foundation
import Security

/// Notification keys are independent of the Noise transport session. Only the
/// two derived keys may be shared with the notification extension.
public enum CompanionPushCrypto {
    public enum Kind: String, CaseIterable, Sendable { case alert, withdraw }

    private static func context(_ machine: String, _ kind: Kind) -> Data {
        Data("toolroll/push/ios/\(kind.rawValue)/v1\0\(machine)".utf8)
    }

    private static func valid(_ machine: String) -> Bool {
        machine.utf8.count == 26 && machine.utf8.allSatisfy { (97...122).contains($0) || (50...55).contains($0) }
    }

    public static func derive(psk: Data, machine: String, kind: Kind) -> SymmetricKey? {
        guard psk.count == 32, valid(machine) else { return nil }
        return HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: psk), salt: Data(machine.utf8),
                                      info: context(machine, kind), outputByteCount: 32)
    }

    public static func open(_ info: [AnyHashable: Any], kind: Kind, now: Date = Date(),
                            key: (String, Kind) -> SymmetricKey?) -> [AnyHashable: Any]? {
        guard info["tr_v"] as? Int == 1, let machine = info["tr_mid"] as? String, valid(machine),
              let text = info["tr_ct"] as? String, text.utf8.count == 1404,
              let bytes = Data(base64Encoded: text), bytes.count == 1052, bytes.base64EncodedString() == text,
              let key = key(machine, kind), key.bitCount == 256,
              let box = try? ChaChaPoly.SealedBox(combined: bytes),
              let plain = try? ChaChaPoly.open(box, using: key, authenticating: context(machine, kind)),
              let envelope = try? JSONSerialization.jsonObject(with: plain) as? [String: Any],
              let exp = envelope["exp"] as? Int64, exp > Int64(now.timeIntervalSince1970),
              let payload = envelope["payload"] as? [AnyHashable: Any] else { return nil }
        return payload
    }

    private static func query(_ machine: String, _ kind: Kind) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "dev.toolroll.push.preview.v1." + kind.rawValue,
            kSecAttrAccount as String: machine,
        ]
        // Without the shared entitlement the app can still open taps using its own group.
        if let group = Bundle.main.object(forInfoDictionaryKey: "PushKeyGroup") as? String,
           group.hasSuffix(".dev.toolroll.ios.push") {
            query[kSecAttrAccessGroup as String] = group
        }
        return query
    }

    public static func save(psk: Data, machine: String, device: String) {
        for kind in Kind.allCases {
            guard let key = derive(psk: psk, machine: machine, kind: kind) else { return }
            let match = query(machine, kind)
            let attributes: [String: Any] = [
                kSecValueData as String: key.withUnsafeBytes { Data($0) },
                kSecAttrGeneric as String: Data(device.utf8),
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]
            if SecItemUpdate(match as CFDictionary, attributes as CFDictionary) == errSecItemNotFound {
                SecItemAdd(match.merging(attributes) { _, new in new } as CFDictionary, nil)
            }
        }
    }

    public static func forget(machine: String, device: String) {
        for kind in Kind.allCases {
            var match = query(machine, kind)
            match[kSecAttrGeneric as String] = Data(device.utf8)
            SecItemDelete(match as CFDictionary)
        }
    }

    /// The expiry limits delivery. A later tap or removal uses the system delivery date,
    /// never a timestamp supplied by the sender in userInfo.
    public static func decrypt(_ info: [AnyHashable: Any], kind: Kind, deliveredAt: Date = Date()) -> [AnyHashable: Any]? {
        open(info, kind: kind, now: deliveredAt) { machine, purpose in
            var match = query(machine, purpose)
            match[kSecReturnData as String] = true
            match[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: CFTypeRef?
            guard SecItemCopyMatching(match as CFDictionary, &result) == errSecSuccess,
                  let data = result as? Data, data.count == 32 else { return nil }
            return SymmetricKey(data: data)
        }
    }
}
