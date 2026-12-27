#if DEBUG && targetEnvironment(simulator)
import AuthenticationServices
import CryptoKit
import Foundation
import ToolrollCompanionCore

/// DEBUG Simulator builds only (`--soft-passkey`): a software WebAuthn authenticator for UI tests, since the Simulator
/// has no passkey sheet the app can use for `toolroll.dev`. A device build (Debug or Release) never contains it, so it
/// can never stand in for a person's passkey against a real paired Mac. It makes real ES256 registrations and
/// assertions (origin `https://toolroll.dev`, the rpId hash, UP and UV set, `attestation: "none"`), so the Mac verifies
/// them exactly as it verifies an iPhone's: only the authenticator is simulated, never the Mac's checks. Its keys live in
/// this build's UserDefaults and never leave the Simulator. check-release-hooks.sh proves it's only behind this guard,
/// and absent from a Release binary and from a Debug device binary.
@MainActor
enum DebugSoftPasskey {
    static var isOn: Bool { ProcessInfo.processInfo.arguments.contains("--soft-passkey") }
    /// `--soft-passkey-decline-first`: the first assertion of this launch is cancelled, as a person dismissing the sheet.
    private static var declined = false

    /// `--soft-passkey-delay <seconds>`: each assertion waits this long first, as a person looking at the sheet (a UI
    /// test switches Macs meanwhile).
    static func pause() async {
        let args = ProcessInfo.processInfo.arguments
        if args.contains("--soft-passkey-sheet") { await coverWithSystemAlert() }
        guard let i = args.firstIndex(of: "--soft-passkey-delay"), i + 1 < args.count, let seconds = Double(args[i + 1]) else { return }
        try? await Task.sleep(for: .seconds(seconds))
    }

    /// `--soft-passkey-sheet`: each assertion first puts one of iOS's own alerts over the app and answers once it's
    /// dismissed. The app is inactive under it, and for a moment after, exactly as with the real passkey sheet.
    private static func coverWithSystemAlert() async {
        let anchor = Anchor()
        var alert: ASWebAuthenticationSession?
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            let session = ASWebAuthenticationSession(url: URL(string: "https://passkey.invalid")!, callbackURLScheme: nil) { _, _ in done.resume() }
            session.presentationContextProvider = anchor
            alert = session
            if !session.start() { done.resume() }
        }
        withExtendedLifetime((alert, anchor)) {}
    }

    private final class Anchor: NSObject, ASWebAuthenticationPresentationContextProviding {
        func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
            UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first ?? ASPresentationAnchor()
        }
    }

    static let marker = "Simulated passkey for UI tests"

    private static let storeKey = "debug.softPasskeys.v1"
    private static let origin = "https://toolroll.dev"

    private struct Saved: Codable {
        let credentialId: String
        let rpId: String
        let userHandle: String
        let privateKey: String
    }

    private static func saved() -> [Saved] {
        guard let data = UserDefaults.standard.data(forKey: storeKey) else { return [] }
        return (try? JSONDecoder().decode([Saved].self, from: data)) ?? []
    }

    private static func save(_ list: [Saved]) {
        if let data = try? JSONEncoder().encode(list) { UserDefaults.standard.set(data, forKey: storeKey) }
    }

    private static func clientData(type: String, challenge: Data) -> Data {
        let json = "{\"type\":\"\(type)\",\"challenge\":\"\(CompanionRelayAuth.base64UrlEncode(challenge))\",\"origin\":\"\(origin)\",\"crossOrigin\":false}"
        return Data(json.utf8)
    }

    private static func cborBytesHeader(_ count: Int) -> [UInt8] {
        if count < 24 { return [0x40 | UInt8(count)] }
        if count < 256 { return [0x58, UInt8(count)] }
        return [0x59, UInt8(count >> 8), UInt8(count & 0xff)]
    }

    static func register(challenge: Data, rpId: String, userId: Data) -> PasskeyManager.RegistrationOutput {
        let key = P256.Signing.PrivateKey()
        var credentialId = Data(count: 16)
        for i in 0..<16 { credentialId[i] = UInt8.random(in: 0...255) }
        let raw = key.publicKey.rawRepresentation // x || y, 64 bytes
        var cose: [UInt8] = [0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]
        cose += raw.prefix(32)
        cose += [0x22, 0x58, 0x20]
        cose += raw.suffix(32)
        var authData = Data(SHA256.hash(data: Data(rpId.utf8)))
        authData.append(0x45) // UP | UV | AT
        authData.append(contentsOf: [0, 0, 0, 0])
        authData.append(Data(count: 16)) // AAGUID: none
        authData.append(contentsOf: [UInt8(credentialId.count >> 8), UInt8(credentialId.count & 0xff)])
        authData.append(credentialId)
        authData.append(contentsOf: cose)
        var att: [UInt8] = [0xa3, 0x63] + Array("fmt".utf8) + [0x64] + Array("none".utf8)
        att += [0x67] + Array("attStmt".utf8) + [0xa0]
        att += [0x68] + Array("authData".utf8) + cborBytesHeader(authData.count)
        att += authData
        let id = CompanionRelayAuth.base64UrlEncode(credentialId)
        var list = saved().filter { !($0.rpId == rpId && $0.userHandle == CompanionRelayAuth.base64UrlEncode(userId)) }
        list.append(Saved(credentialId: id, rpId: rpId, userHandle: CompanionRelayAuth.base64UrlEncode(userId), privateKey: key.rawRepresentation.base64EncodedString()))
        save(list)
        return PasskeyManager.RegistrationOutput(
            credentialId: id,
            clientDataJSON: CompanionRelayAuth.base64UrlEncode(clientData(type: "webauthn.create", challenge: challenge)),
            attestationObject: CompanionRelayAuth.base64UrlEncode(Data(att))
        )
    }

    static func assert(challenge: Data, rpId: String, allowCredentialIds: [String]) throws -> WebAuthnAssertion {
        if ProcessInfo.processInfo.arguments.contains("--soft-passkey-decline-first"), !declined {
            declined = true
            throw PasskeyManager.PasskeyError.cancelled
        }
        let candidates = saved().filter { $0.rpId == rpId && (allowCredentialIds.isEmpty || allowCredentialIds.contains($0.credentialId)) }
        guard let one = candidates.last,
              let keyData = Data(base64Encoded: one.privateKey),
              let key = try? P256.Signing.PrivateKey(rawRepresentation: keyData) else {
            throw PasskeyManager.PasskeyError.authorizationFailed("\(marker): none saved for this Mac. Set up approvals again.")
        }
        var authData = Data(SHA256.hash(data: Data(rpId.utf8)))
        authData.append(0x05) // UP | UV
        authData.append(contentsOf: [0, 0, 0, 0])
        let client = clientData(type: "webauthn.get", challenge: challenge)
        var signed = authData
        signed.append(Data(SHA256.hash(data: client)))
        let signature = try key.signature(for: signed).derRepresentation
        return WebAuthnAssertion(
            credentialId: one.credentialId,
            clientDataJSON: CompanionRelayAuth.base64UrlEncode(client),
            authenticatorData: CompanionRelayAuth.base64UrlEncode(authData),
            signature: CompanionRelayAuth.base64UrlEncode(signature),
            userHandle: one.userHandle
        )
    }
}
#endif
