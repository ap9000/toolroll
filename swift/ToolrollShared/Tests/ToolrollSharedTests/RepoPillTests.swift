import Testing
@testable import ToolrollShared

@Suite("RepoPill, HostBadgePolicy, and ThreadBucket")
struct RepoPillTests {
    @Test("2-letter repo pill monograms are concise and deterministic")
    func repoInitials() {
        #expect(RepoPill.initials(for: "toolroll") == "TR")
        #expect(RepoPill.initials(for: "Toolroll") == "TR")
        #expect(RepoPill.initials(for: "acme") == "AC")
        #expect(RepoPill.initials(for: "mobile-sync") == "MS")
        #expect(RepoPill.initials(for: "api-gateway") == "AG")
        #expect(RepoPill.initials(for: "standing_orders") == "SO")
        #expect(RepoPill.initials(for: "webConsole") == "WC")
        #expect(RepoPill.initials(for: "/Users/alex/Developer/mobile-sync") == "MS")
        #expect(RepoPill.initials(for: "") == "WS")
        #expect(RepoPill.initials(for: nil) == "WS")
    }

    @Test("Deterministic tint index is stable and normalized")
    func tintIndexStability() {
        let a = RepoPill.tintIndex(for: "toolroll")
        let b = RepoPill.tintIndex(for: "Toolroll")
        let c = RepoPill.tintIndex(for: "  toolroll  ")
        #expect(a == b)
        #expect(b == c)
        #expect((0..<RepoPill.paletteCount).contains(a))

        for name in ["toolroll", "api-gateway", "mobile-sync", "acme", "web-console", "payments-api"] {
            let idx = RepoPill.tintIndex(for: name)
            #expect((0..<RepoPill.paletteCount).contains(idx))
        }
    }

    @Test("Relative timestamps strip trailing 'ago' cleanly")
    func compactAges() {
        #expect(RepoPill.compactAge("4m ago") == "4m")
        #expect(RepoPill.compactAge("11m") == "11m")
        #expect(RepoPill.compactAge("2h ago") == "2h")
        #expect(RepoPill.compactAge("just now") == "now")
        #expect(RepoPill.compactAge("") == "")
        #expect(RepoPill.compactAge(nil) == "")
    }

    @Test("Default host suppression hides matching and local hosts, shows non-default hosts")
    func hostSuppression() {
        #expect(HostBadgePolicy.nonDefaultHost(host: nil, defaultHost: "Studio Mac") == nil)
        #expect(HostBadgePolicy.nonDefaultHost(host: "", defaultHost: "Studio Mac") == nil)
        #expect(HostBadgePolicy.nonDefaultHost(host: "Studio Mac", defaultHost: "Studio Mac") == nil)
        #expect(HostBadgePolicy.nonDefaultHost(host: "studio mac", defaultHost: "Studio Mac") == nil)
        #expect(HostBadgePolicy.nonDefaultHost(host: "studio-mac.local", defaultHost: "studio-mac") == nil)
        #expect(HostBadgePolicy.nonDefaultHost(host: "local", defaultHost: "Studio Mac") == nil)
        #expect(HostBadgePolicy.nonDefaultHost(host: "localhost", defaultHost: "Studio Mac") == nil)
        #expect(HostBadgePolicy.nonDefaultHost(host: "This Mac", defaultHost: "Studio Mac") == nil)

        #expect(HostBadgePolicy.nonDefaultHost(host: "Build Mac", defaultHost: "Studio Mac") == "Build Mac")
        #expect(HostBadgePolicy.nonDefaultHost(host: "linux-runner-01.local", defaultHost: "Studio Mac") == "linux-runner-01")
    }

    @Test("ThreadBucket has Needs you, Running, Waiting, and Settled (no Idle), with Settled collapsed by default")
    func bucketContract() {
        #expect(ThreadBucket.allCases.map(\.rawValue) == ["Needs you", "Running", "Waiting", "Settled"])
        #expect(ThreadBucket.needsYou.defaultExpanded == true)
        #expect(ThreadBucket.running.defaultExpanded == true)
        #expect(ThreadBucket.waiting.defaultExpanded == true)
        #expect(ThreadBucket.settled.defaultExpanded == false)
    }
}
