import Foundation
import Testing
@testable import ToolrollCompanionCore

@Suite("Push enrollment")
struct CompanionPushEnrollTests {
    private let now = Date(timeIntervalSince1970: 1900000000)
    private let challenge = CompanionPushEnroll.Challenge(
        challenge: "1900000000." + String(repeating: "a", count: 32) + "." + String(repeating: "b", count: 43),
        exp: 1900000060
    )

    private func client(_ origin: String = "https://push.toolroll.dev", tokenSize: Int = 32) throws -> CompanionPushEnroll {
        try CompanionPushEnroll(origin: origin, environment: .production, relayMachinePub: Data(repeating: 2, count: 32),
                                deviceToken: Data(repeating: 0xab, count: tokenSize),
                                keyId: Data(repeating: 1, count: 32).base64EncodedString())
    }

    @Test("Worker transcript, initial proof and renewal use the same destination")
    func contract() throws {
        let sender = try client()
        let request = try sender.challengeRequest()
        #expect(request.url?.absoluteString == "https://push.toolroll.dev/v1/ios/enroll/challenge")
        #expect(request.httpMethod == "POST")
        #expect(!request.httpShouldHandleCookies)
        #expect(request.value(forHTTPHeaderField: "Accept") == "application/json")
        let target = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
        #expect(target.count == 3)
        #expect(target["deviceToken"] == String(repeating: "ab", count: 32))
        let hash = try sender.clientDataHash(challenge, now: now)
        #expect(CompanionPushHex.hexString(from: hash) == "4c91dbdc1c2d169687be1320aea20d15f5950b78f5dc8f4ab7619c6c52f9b360")
        let receipt = "key." + String(repeating: "z", count: 43)
        for proof in [CompanionPushEnroll.Proof.initial(attestation: Data([1])), .renewal(keyReceipt: receipt)] {
            let post = try sender.enrollmentRequest(challenge, proof: proof, assertion: Data([2]), now: now)
            #expect(post.url?.absoluteString == "https://push.toolroll.dev/v1/ios/enroll")
            var fields = try JSONDecoder().decode([String: String].self, from: #require(post.httpBody))
            #expect(fields.removeValue(forKey: "assertion") == "Ag==")
            #expect(fields.removeValue(forKey: "challenge") == challenge.challenge)
            switch proof {
            case .initial: #expect(fields.removeValue(forKey: "attestation") == "AQ==")
            case .renewal: #expect(fields.removeValue(forKey: "keyReceipt") == receipt)
            }
            #expect(fields == target)
        }
    }

    @Test("No credentials in origins, malformed token, bad grant or expired proof")
    func invalid() throws {
        for origin in ["http://test.dev", "https://a@b.dev", "https://a.dev/path", "https://a.dev?x", "https://a.dev#x",
                       "https://..", "https://a..b", "https://-bad.dev", "https://127.0.0.1", "https://localhost"] {
            #expect(throws: CompanionPushEnroll.Failure.invalidTarget) { try client(origin) }
        }
        #expect(throws: CompanionPushEnroll.Failure.invalidTarget) { try client(tokenSize: 31) }
        let sender = try client()
        #expect(throws: CompanionPushEnroll.Failure.invalidChallenge) {
            try sender.clientDataHash(challenge, now: now.addingTimeInterval(60))
        }
        #expect(throws: CompanionPushEnroll.Failure.invalidEvidence) {
            try sender.enrollmentRequest(challenge, proof: .initial(attestation: Data()), assertion: Data([1]), now: now)
        }
        let receipt = "key." + String(repeating: "z", count: 43)
        let cap = String(repeating: "c", count: 64)
        let good = Data(#"{"cap":"\#(cap)","exp":1900086400,"keyReceipt":"\#(receipt)"}"#.utf8)
        let grant = try sender.parseGrant(good, now: now)
        #expect(grant.cap == cap && grant.keyReceipt == receipt)
        for bad in [
            Data(#"{"cap":"short","exp":1900086400,"keyReceipt":"\#(receipt)"}"#.utf8),
            Data(#"{"cap":"\#(cap)","exp":1900000000,"keyReceipt":"\#(receipt)"}"#.utf8),
            Data(#"{"cap":"\#(cap)","exp":1903000000,"keyReceipt":"\#(receipt)"}"#.utf8),
            Data(#"{"cap":"\#(cap)","exp":1900086400,"keyReceipt":"bad"}"#.utf8),
        ] {
            #expect(throws: CompanionPushEnroll.Failure.invalidEvidence) { try sender.parseGrant(bad, now: now) }
        }
    }
}
