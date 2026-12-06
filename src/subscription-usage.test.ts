import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { capabilitiesOf } from "./lead-capabilities.js";
import { headroomFrom, recommendRoute } from "./phase-routing.js";
import { openStore } from "./store.js";
import { readGeminiSubscription, refreshSubscriptions } from "./subscription-usage.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function makeFakeAgy(usagePayload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "so-sub-usage-"));
  dirs.push(dir);
  const bin = join(dir, "agy");
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "models" ]; then
  echo "gemini-4-neon  Gemini 4 Neon"
  exit 0
fi
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  printf '%s\\n' '${JSON.stringify(usagePayload)}'
  exit 0
fi
exit 1
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("subscription-usage headroom attribution", () => {
  test("agy usage --json readings record as provider 'antigravity' and are visible to headroom routing and lead capabilities", async () => {
    const now = new Date("2026-12-04T12:00:00.000Z");
    const reset = "2026-12-04T17:00:00.000Z";
    const agy = makeFakeAgy({
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            { name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.1, reset_time: reset }, { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.75, reset_time: reset }] },
            { name: "Partner", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time: reset }] },
          ],
        },
      },
    });

    const reading = await readGeminiSubscription({ command: agy, now });
    expect(reading.connected).toBe(true);
    expect(reading.provider).toBe("antigravity");
    expect(reading.limits?.provider).toBe("antigravity");

    const store = openStore(":memory:");
    try {
      await refreshSubscriptions(store, null, {
        skipCodex: true,
        forceClaude: false,
        forceGemini: true,
        now,
        readers: { gemini: async () => reading },
      });
      // Stored under "antigravity", never "gemini".
      expect(store.providerLimits().filter(one => one.provider === "antigravity").length).toBe(3);
      expect(store.providerLimits().filter(one => one.provider === "gemini")).toEqual([]);

      // headroomFrom sees antigravity's 5h/weekly windows, and its partner bucket apart (only non-Gemini models count it).
      const rooms = headroomFrom(store.providerLimits(), now);
      expect(rooms).toEqual([{ provider: "antigravity", fiveHour: 90, weekly: 25, partner: { fiveHour: 100, weekly: null } }]);

      // withHeadroom (via recommendRoute) sees antigravity is past 80% 5h and moves to an alternate with room.
      const route = recommendRoute({
        qualityMode: "default",
        evidence: [],
        publication: "none",
        overrides: [],
        size: { size: "medium", risky: false, source: "heuristic", reason: "" },
        candidates: {
          plan: { routine: { provider: "claude", model: "claude-opus-4-6", source: "installation" }, strong: null },
          build: {
            routine: { provider: "antigravity", model: "gemini-4-neon", source: "installation" },
            strong: null,
            alternates: { routine: [{ provider: "claude", model: "claude-sonnet-4-6", source: "installation" }] },
          },
          repair: { routine: null, strong: null },
          review: { routine: { provider: "codex", model: "gpt-5.4", source: "installation" }, strong: null },
        },
        headroom: [...rooms, { provider: "claude", fiveHour: 10, weekly: 10 }],
      });
      expect(route.legs.find(one => one.phase === "build")?.provider).toBe("claude");

      // Gemini CLI readings recorded under "gemini" stay "gemini".
      store.recordProviderLimits({ provider: "gemini", plan: null, windows: [{ window: "five_hour", usedPercent: 20, windowMinutes: 300, resetsAt: reset, reached: false }] }, now);
      expect(headroomFrom(store.providerLimits(), now)).toEqual(
        expect.arrayContaining([
          { provider: "gemini", fiveHour: 20, weekly: null },
          { provider: "antigravity", fiveHour: 90, weekly: 25, partner: { fiveHour: 100, weekly: null } },
        ]),
      );

      // lead-capabilities ignores partner window exhaustion, and sees an exhausted antigravity window as Out of plan budget.
      const repo = "/repo-cap";
      store.setPhaseConfig("installation", "plan", "claude", "claude-opus-4-6", "alex", now);
      store.setPhaseConfig("installation", "build", "antigravity", "gemini-4-neon", "alex", now);
      store.setPhaseConfig("installation", "review", "codex", "gpt-5.4", "alex", now);
      const beforeExhaust = capabilitiesOf(store, { repos: [repo], admitted: [repo], actor: "alex", integrations: [], authMode: () => "subscription", now });
      expect(beforeExhaust.projects[0]?.agents.find(one => one.provider === "antigravity")?.state).not.toBe("Out of plan budget");
      store.recordProviderLimits({ provider: "antigravity", plan: null, partial: true, windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: reset, reached: true }] }, now);
      const caps = capabilitiesOf(store, { repos: [repo], admitted: [repo], actor: "alex", integrations: [], authMode: () => "subscription", now });
      const agyAgent = caps.projects[0]?.agents.find(one => one.provider === "antigravity");
      expect(agyAgent).toMatchObject({ state: "Out of plan budget", ok: false });
    } finally {
      store.close();
    }
  });
});
