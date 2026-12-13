import CryptoKit
import Foundation
import Security

enum ComputerUseCode {
    static let team = "R2LSGQ532L"
    static let bundle = "com.toolroll.mac"
    static let group = "\(team).\(bundle)"

    static func requirement() -> SecRequirement? {
        var requirement: SecRequirement?
        let flags = SecCSFlags(rawValue: 0)
        let rule = """
            identifier "\(bundle)" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
            and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "\(team)"
            """
        guard SecRequirementCreateWithString(rule as CFString, flags, &requirement) == errSecSuccess else { return nil }
        return requirement
    }

    static func build() -> String? {
        var code: SecCode?
        var signed: SecStaticCode?
        var info: CFDictionary?
        let flags = SecCSFlags(rawValue: 0)
        guard SecCodeCopySelf(flags, &code) == errSecSuccess, let code, let requirement = requirement(),
              SecCodeCheckValidity(code, flags, requirement) == errSecSuccess,
              SecCodeCopyStaticCode(code, flags, &signed) == errSecSuccess, let signed,
              SecCodeCopySigningInformation(signed, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let values = info as? [String: Any],
              let bits = values[kSecCodeInfoFlags as String] as? UInt32,
              bits & SecCodeSignatureFlags.runtime.rawValue != 0, bits & SecCodeSignatureFlags.adhoc.rawValue == 0,
              let hash = values[kSecCodeInfoUnique as String] as? Data, hash.count == 20
        else { return nil }
        return hash.cuHex
    }

    static func login() throws -> String {
        var session: SecuritySessionId = 0
        guard SessionGetInfo(callerSecuritySession, &session, nil) == errSecSuccess,
              session > 0, session < UInt32.max else { throw BridgeError.refused }
        return String(session)
    }
}

struct ComputerUseKey {
    let spki: String
    let sign: (Data) throws -> Data

    static func load(create: Bool) throws -> Self? {
        guard ComputerUseCode.build() != nil else { throw BridgeError.refused }
        let tag = Data("com.toolroll.mac.cu.v1".utf8)
        let query: [CFString: Any] = [
            kSecClass: kSecClassKey, kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeyClass: kSecAttrKeyClassPrivate, kSecAttrApplicationTag: tag,
            kSecAttrAccessGroup: ComputerUseCode.group, kSecUseDataProtectionKeychain: true,
            kSecAttrSynchronizable: false, kSecReturnRef: true
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        let key: SecKey
        if status == errSecItemNotFound {
            guard create else { return nil }
            var attributes: [CFString: Any] = [
                kSecUseDataProtectionKeychain: true, kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrKeySizeInBits: 256
            ]
            var item: [CFString: Any] = [
                kSecAttrApplicationTag: tag, kSecAttrAccessGroup: ComputerUseCode.group,
                kSecAttrIsPermanent: true, kSecAttrIsExtractable: false, kSecAttrSynchronizable: false
            ]
            if SecureEnclave.isAvailable {
                attributes[kSecAttrTokenID] = kSecAttrTokenIDSecureEnclave
                guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                                  .privateKeyUsage, nil) else { throw BridgeError.keyUnavailable }
                item[kSecAttrAccessControl] = access
            } else {
                item[kSecAttrAccessible] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            }
            attributes[kSecPrivateKeyAttrs] = item
            guard let generated = SecKeyCreateRandomKey(attributes as CFDictionary, nil) else { throw BridgeError.keyUnavailable }
            key = generated
        } else {
            guard status == errSecSuccess, let result, CFGetTypeID(result) == SecKeyGetTypeID()
            else { throw BridgeError.keyUnavailable }
            key = result as! SecKey
        }
        guard let attributes = SecKeyCopyAttributes(key) as? [String: Any],
              let publicKey = SecKeyCopyPublicKey(key),
              let point = SecKeyCopyExternalRepresentation(publicKey, nil) as Data?
        else { throw BridgeError.keyUnavailable }
        let enclave = attributes[kSecAttrTokenID as String] as? String == kSecAttrTokenIDSecureEnclave as String
        guard enclave || (!SecureEnclave.isAvailable && attributes[kSecAttrIsExtractable as String] as? Bool == false)
        else { throw BridgeError.keyUnavailable }
        let spki = try P256.Signing.PublicKey(x963Representation: point).derRepresentation.base64EncodedString()
        return Self(spki: spki) { bytes in
            guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, bytes as CFData, nil)
            else { throw BridgeError.keyUnavailable }
            return signature as Data
        }
    }
}
