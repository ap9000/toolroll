import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertContract, type SampleVerdict } from "../../test/contract-test.js";
import { updateActivationGated } from "../update-primitives.js";
import { readRuntimeUpdateJournal, runtimeUpdateJournalSchema, stagedStartedAt, updaterStartingOf, type JournalRead } from "./update-journal.js";

const verdict = (read: JournalRead<unknown>): SampleVerdict => read.ok ? { ok: true } : { ok: false, lines: read.issues.map(issue => issue.line) };
const id = "8b0c6a1e-3f7d-4a52-9c1e-2d4f6b8a0c1e";
/** A `toolroll update` as 0.8.1 saved it (watches without `loaded`), and a rollback with every later field. */
const runtimeLegacy = { version: 1, id, kind: "update", stateDir: "/state", databaseFile: "/state/orders.db", stageDir: `/state/staged-upgrades/release-0.8.1-${id.slice(0, 8)}`, from: { version: "0.8.0", dist: "/rt/0.8.0/dist" }, to: { version: "0.8.1", dist: "/rt/0.8.1/dist" }, when: "now", at: null, actor: "operator", phase: "complete", detail: "Updated.", steps: [{ phase: "verifying", at: "2026-09-01T00:00:00.000Z" }, { phase: "complete", at: "2026-09-01T00:03:00.000Z" }], startedAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:03:00.000Z", finishedAt: "2026-09-01T00:03:00.000Z", watches: [{ unit: "/LaunchAgents/watch.plist", pids: [700] }] };
const runtimeCurrent = { ...runtimeLegacy, kind: "rollback", phase: "needs-attention", restoreFrom: { path: "/b/orders.backup.db", hash: "c", updateId: id }, rehearsal: { tables: 40, rows: 1200 }, service: { unit: "/LaunchAgents/service.plist", pids: [701] }, watches: [{ unit: "/w.plist", pids: [], loaded: true }], switched: { links: [{ path: "/bin/toolroll", previous: "/rt/0.8.1/bin.js" }], unit: null, watches: [], databaseRestored: true }, kept: [{ path: "/k/orders.kept.db", unreadable: false }], keptAside: "/k/orders.kept.db", restoredDatabase: true, seen: true, waiting: { run: 3, on: "Run #3 hasn't finished shutting down", action: "toolroll run settle 3", since: "2026-09-01T00:01:00.000Z" }, switchRunHosts: [{ runId: 3, pid: 702, started: "darwin:boot-1:1700000000:0" }] };

describe("the update journal contracts", () => {
  it("runtime: 0.8.1 and current journals read; partial and newer ones are refused by path", () => {
    assertContract({
      read: input => verdict(readRuntimeUpdateJournal(input)),
      valid: [
        { name: "saved by 0.8.1", input: runtimeLegacy },
        { name: "current rollback", input: runtimeCurrent },
        { name: "a key a newer release added under version 1 (read by a rolled-back runtime)", input: { ...runtimeCurrent, laterField: 1 } },
      ],
      invalid: [
        { name: "newer version", input: { ...runtimeLegacy, version: 2 }, paths: ["version"] },
        { name: "a stage's partial file", input: { version: 1, id, startedAt: runtimeLegacy.startedAt }, paths: ["stateDir", "stageDir", "steps"] },
        { name: "not an object", input: null, paths: ["payload"] },
        ...["kind", "when", "phase"].map(field => ({ name: `${field} must still be text`, input: { ...runtimeLegacy, [field]: null }, paths: [field] })),
        { name: "step phase must still be text", input: { ...runtimeLegacy, steps: [{ phase: null, at: runtimeLegacy.startedAt }] }, paths: ["steps[0].phase"] },
        { name: "step time must still be text", input: { ...runtimeLegacy, steps: [{ phase: "future-step", at: null }] }, paths: ["steps[0].at"] },
        { name: "missing source runtime", input: { ...runtimeLegacy, from: null }, paths: ["from"] },
        { name: "removed quick mode is refused", input: { ...runtimeLegacy, when: "quick" }, paths: ["when"] },
        { name: "unknown when mode is refused", input: { ...runtimeLegacy, when: "future-schedule" }, paths: ["when"] },
      ],
    });
    expect(Object.keys(runtimeUpdateJournalSchema.shape)).toContain("waiting");
  });

  it("keeps unknown runtime values and unchecked informational fields byte for byte", () => {
    // Synthetic saved journals: undefined becomes a missing key, as it does on disk.
    for (const info of [undefined, null, 7, false, "legacy value", ["legacy", null], { laterField: true }]) {
      const bytes = JSON.stringify({
        ...runtimeCurrent, kind: "future-kind", when: "now", phase: "future-phase",
        steps: [{ phase: "future-step", at: runtimeLegacy.startedAt, laterField: true }],
        actor: info, detail: info, error: info, finishedAt: info, notes: info, seen: info, laterField: true,
      }, null, 2);
      const saved = JSON.parse(bytes);
      const read = readRuntimeUpdateJournal(saved);
      expect(read.ok && read.value, bytes).toBe(saved);
      expect(JSON.stringify(read.ok && read.value, null, 2)).toBe(bytes);
    }
  });

  it("returns the saved object itself, so a journal saved again keeps its bytes and key order", () => {
    for (const saved of [{ ...runtimeCurrent, laterField: 1 }]) {
      const bytes = JSON.stringify(saved, null, 2);
      const input = JSON.parse(bytes) as unknown;
      const read = readRuntimeUpdateJournal(input);
      expect(read.ok && read.value).toBe(input);
      expect(JSON.stringify(read.ok && read.value, null, 2)).toBe(bytes);
    }
  });

  it("small control records read exactly as the old casts did", () => {
    expect(updaterStartingOf({ id, state: "launched", at: "2026-10-02T10:00:00.000Z" })).toEqual({ id, at: Date.parse("2026-10-02T10:00:00.000Z") });
    expect(updaterStartingOf(null)).toBeNull();
    expect(updaterStartingOf({ id })!.at).toBeNaN();
  });

  it("a staged release's partial update.json still says when it started; null and non-JSON fall back to the mtime", () => {
    expect(stagedStartedAt({ startedAt: "2026-10-02T10:00:00.000Z" })).toBe("2026-10-02T10:00:00.000Z");
    expect(stagedStartedAt({ version: 1 })).toBe("");
    expect(stagedStartedAt({ startedAt: 5 })).toBe("5");
    expect(stagedStartedAt([])).toBe("");
    expect(stagedStartedAt(null)).toBeNull();
  });

  it("updateActivationGated ignores an empty owner-only agent-fence placeholder but fails closed on corrupt or symlink journals", () => {
    const dir = mkdtempSync(join(tmpdir(), "so-gate-placeholder-"));
    try {
      const file = join(dir, "toolroll-update.json");
      expect(updateActivationGated(dir)).toBe(false);
      writeFileSync(file, "", { mode: 0o600 });
      expect(updateActivationGated(dir)).toBe(false);
      writeFileSync(file, "{corrupt", { mode: 0o600 });
      expect(updateActivationGated(dir)).toBe(true);
      rmSync(file);
      const target = join(dir, "real.json");
      writeFileSync(target, "", { mode: 0o600 });
      symlinkSync(target, file);
      expect(updateActivationGated(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
