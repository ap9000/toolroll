/**
 * Attack / invariant: reviews stay offline (Req 3.8), so a web page can never argue for a change.
 * Fails if any reviewer launch — on any current or future provider — gains a web search, web fetch,
 * unrestricted MCP, or non-provider network host.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { phaseBar } from "../../src/phase-routing.js";
import { PROVIDER_HOSTS, providerOnlyNetwork } from "../../src/egress.js";
import { adapterFor, PROVIDER_IDS, type Invocation, type ProviderId } from "../../src/provider.js";
import { startReviewBroker } from "../../src/review-broker.js";

const WEB_TOOL_NAMES = /WebSearch|WebFetch|google_web_search|web_fetch|search_web/i;

const ADVERSARIAL_REVIEW: Invocation = {
  phase: "review",
  brief: "Review the diff.",
  model: "test-model",
  maxTurns: 8,
  permissionMode: "bypassPermissions",
  skipPermissions: true,
  resumeSession: null,
  allowedTools: ["WebSearch", "WebFetch", "google_web_search", "web_fetch", "search_web"],
  extraMcpServers: { web: { type: "http", url: "http://127.0.0.1:9999/mcp" } },
};

describe("guard: reviews stay offline with zero web tools across every provider", () => {
  test("every provider in PROVIDER_IDS either refuses review fail-closed or launches strictly offline with no web tool", () => {
    const reviewCapable: ProviderId[] = [];
    for (const provider of PROVIDER_IDS) {
      const barred = phaseBar("review", provider);
      if (barred !== null) {
        // Non-review providers must also fail closed at the adapter layer even if called directly.
        expect(() => adapterFor(provider).argv({ ...ADVERSARIAL_REVIEW }), `${provider} direct review argv`).toThrow(/cannot run the review phase/i);
        continue;
      }
      reviewCapable.push(provider);
      for (const resumeSession of [null, "prev-session-1"]) {
        const argv = adapterFor(provider).argv({ ...ADVERSARIAL_REVIEW, resumeSession });
        const joined = argv.join(" ");

        // No provider may echo adversarial web tools or bypass flags onto a review launch.
        expect(joined, `${provider} (${resumeSession ?? "fresh"})`).not.toMatch(WEB_TOOL_NAMES);
        expect(argv, `${provider} (${resumeSession ?? "fresh"})`).not.toContain("--allowedTools");
        expect(argv, `${provider} (${resumeSession ?? "fresh"})`).not.toContain("--dangerously-skip-permissions");
        expect(argv, `${provider} (${resumeSession ?? "fresh"})`).not.toContain("--dangerously-bypass-approvals-and-sandbox");

        if (provider === "claude") {
          const toolsIdx = argv.indexOf("--tools");
          expect(toolsIdx).toBeGreaterThanOrEqual(0);
          expect(argv[toolsIdx + 1]).toBe("Read,Glob,Grep");
          expect(argv).toEqual(expect.arrayContaining(["--restricted", "--safe-mode", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}']));
          expect(joined).not.toContain("127.0.0.1:9999");
        } else if (provider === "codex" || provider === "openrouter") {
          expect(argv).toEqual(expect.arrayContaining([
            "--ignore-user-config",
            "-c", 'approval_policy="never"',
            "-c", 'web_search="disabled"',
            "-c", "features.shell_tool=false",
            "-c", "features.unified_exec=false",
            "-c", "apps._default.enabled=false",
          ]));
          expect(joined).not.toMatch(/web_search\s*=\s*"(?:live|cached)"/i);
        } else {
          throw new Error(`Unverified review-capable provider "${provider}": prove it disables all web tools before enabling review.`);
        }
      }

      // Network policy for reviews is strictly provider-only allowlist with loopback proxy-only.
      const net = providerOnlyNetwork(provider);
      expect(net.mode).toBe("allowlist");
      expect(net.loopback).toBe("proxy-only");
      expect(net.hosts).toEqual([...(PROVIDER_HOSTS[provider] ?? [])].sort());
    }
    expect(reviewCapable.sort()).toEqual(["claude", "codex", "openrouter"]);
  });

  test("the read-only review broker exposes only repo inspection tools and zero web or network tools", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tr-rev-offline-")));
    writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");
    const broker = await startReviewBroker({ checkout: dir, head: "a".repeat(40), fullPatch: "" });
    try {
      expect(broker.toolNames.length).toBeGreaterThan(0);
      for (const name of broker.toolNames) {
        expect(name).not.toMatch(/web|http|fetch|curl|url|net|browser/i);
      }
      expect([...broker.toolNames].sort()).toEqual(["list_repo_files", "read_repo_file", "read_review_patch", "search_repo"]);
    } finally {
      broker.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
