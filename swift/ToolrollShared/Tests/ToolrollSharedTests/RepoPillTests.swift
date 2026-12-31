import Testing
@testable import ToolrollShared

@Suite("RepoPill, HostBadgePolicy, and ThreadBucket")
struct RepoPillTests {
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
