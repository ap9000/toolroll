import { describe, expect, it } from "vitest";
import { assertContract, type SampleVerdict } from "../../test/contract-test.js";
import {
  desktopUpdateJournalSchema, readDesktopRecoveryView, readDesktopUpdateJournal, readRuntimeUpdateJournal, runtimeUpdateJournalSchema,
  stagedStartedAt, supervisorPidsOf, updateRequestIs, updaterStartingOf, type JournalRead,
} from "./update-journal.js";

const verdict = (read: JournalRead<unknown>): SampleVerdict => read.ok ? { ok: true } : { ok: false, lines: read.issues.map(issue => issue.line) };
const id = "8b0c6a1e-3f7d-4a52-9c1e-2d4f6b8a0c1e";
const bundle = (version: string, buildId: string) => ({ path: "/Applications/Standing Orders.app", hash: "a".repeat(64), buildId, version, bundleId: "com.standing-orders.desktop", schemaVersion: 1, development: false, providerBin: "/usr/local/bin/codex" });

/** A desktop update as 0.9.12 saved it (no recovery protocol, no stopped pids), and one from the current writer. */
const desktopLegacy = { version: 1, id, workDir: `/Applications/.standing-orders-updates/${id}`, old: bundle("0.9.11", "11111111-1111-4111-8111-111111111111"), next: bundle("0.9.12", "22222222-2222-4222-8222-222222222222"), configHash: "b".repeat(64), label: "com.standing-orders.desktop", stateDir: "/state", databaseFile: "/state/orders.db", wasRunning: true, phase: "complete", intended: "install", startedAt: "2026-10-02T10:00:00.000Z", updatedAt: "2026-10-02T10:05:00.000Z", detail: "Updated." };
const desktopCurrent = { ...desktopLegacy, next: { ...desktopLegacy.next, recoveryProtocol: 1 }, codingCatalogExpected: true, stoppedPids: [612, 613], waiting: { run: 7, on: "Run #7 is still running", action: null, since: "2026-10-02T10:01:00.000Z" }, codingOwnerReleased: { pid: 612, nativePid: null }, serviceInterrupted: true, replacementOccurred: false, retryableRecovery: true };

/** A `toolroll update` as 0.8.1 saved it (watches without `loaded`), and a rollback with every later field. */
const runtimeLegacy = { version: 1, id, kind: "update", stateDir: "/state", databaseFile: "/state/orders.db", stageDir: `/state/staged-upgrades/release-0.8.1-${id.slice(0, 8)}`, from: { version: "0.8.0", dist: "/rt/0.8.0/dist" }, to: { version: "0.8.1", dist: "/rt/0.8.1/dist" }, when: "now", at: null, actor: "operator", phase: "complete", detail: "Updated.", steps: [{ phase: "verifying", at: "2026-09-01T00:00:00.000Z" }, { phase: "complete", at: "2026-09-01T00:03:00.000Z" }], startedAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:03:00.000Z", finishedAt: "2026-09-01T00:03:00.000Z", watches: [{ unit: "/LaunchAgents/watch.plist", pids: [700] }] };
const runtimeCurrent = { ...runtimeLegacy, kind: "rollback", phase: "needs-attention", restoreFrom: { path: "/b/orders.backup.db", hash: "c", updateId: id }, rehearsal: { tables: 40, rows: 1200 }, service: { unit: "/LaunchAgents/service.plist", pids: [701] }, watches: [{ unit: "/w.plist", pids: [], loaded: true }], switched: { links: [{ path: "/bin/toolroll", previous: "/rt/0.8.1/bin.js" }], unit: null, watches: [], databaseRestored: true }, kept: [{ path: "/k/orders.kept.db", unreadable: false }], keptAside: "/k/orders.kept.db", restoredDatabase: true, seen: true, waiting: { run: 3, on: "Run #3 hasn't finished shutting down", action: "toolroll run settle 3", since: "2026-09-01T00:01:00.000Z" } };

describe("the update journal contracts", () => {
  it("desktop: saved and current journals read, unknown keys are ignored, a newer or malformed one is refused by path", () => {
    assertContract({
      read: input => verdict(readDesktopUpdateJournal(input)),
      valid: [
        { name: "saved by 0.9.12", input: desktopLegacy },
        { name: "current writer", input: desktopCurrent },
        { name: "a key a newer release added under version 1", input: { ...desktopCurrent, laterField: { kept: true } } },
      ],
      invalid: [
        { name: "newer version", input: { ...desktopLegacy, version: 2 }, paths: ["version"] },
        { name: "no next bundle", input: { ...desktopLegacy, next: undefined }, paths: ["next"] },
        { name: "unknown phase", input: { ...desktopLegacy, phase: "paused" }, paths: ["phase"] },
        { name: "wasRunning as text", input: { ...desktopLegacy, wasRunning: "yes" }, paths: ["wasRunning"] },
        { name: "stopped pids as text", input: { ...desktopLegacy, stoppedPids: ["612"] }, paths: ["stoppedPids[0]"] },
      ],
    });
    expect(readDesktopUpdateJournal({ ...desktopLegacy, version: 2 })).toMatchObject({ ok: false, issues: [{ line: expect.stringContaining("made by a newer Toolroll") }] });
    expect(Object.keys(desktopUpdateJournalSchema.shape)).toContain("codingOwnerReleased");
  });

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
      ],
    });
    expect(Object.keys(runtimeUpdateJournalSchema.shape)).toContain("waiting");
  });

  it("keeps unknown runtime values and unchecked informational fields byte for byte", () => {
    // Synthetic saved journals: undefined becomes a missing key, as it does on disk.
    for (const info of [undefined, null, 7, false, "legacy value", ["legacy", null], { laterField: true }]) {
      const bytes = JSON.stringify({
        ...runtimeCurrent, kind: "future-kind", when: "future-schedule", phase: "future-phase",
        steps: [{ phase: "future-step", at: runtimeLegacy.startedAt, laterField: true }],
        actor: info, detail: info, error: info, finishedAt: info, notes: info, seen: info, laterField: true,
      }, null, 2);
      const saved = JSON.parse(bytes);
      const read = readRuntimeUpdateJournal(saved);
      expect(read.ok && read.value, bytes).toBe(saved);
      expect(JSON.stringify(read.ok && read.value, null, 2)).toBe(bytes);
    }
  });

  it("keeps unchecked desktop information and bundle development values byte for byte", () => {
    for (const info of [undefined, null, 7, false, "legacy value", ["legacy", null], { laterField: true }]) {
      const bytes = JSON.stringify({
        ...desktopCurrent, detail: info, error: info, checkedAt: info,
        old: { ...desktopCurrent.old, development: info }, next: { ...desktopCurrent.next, development: info },
      }, null, 2);
      const saved = JSON.parse(bytes);
      const read = readDesktopUpdateJournal(saved);
      expect(read.ok && read.value, bytes).toBe(saved);
      expect(JSON.stringify(read.ok && read.value, null, 2)).toBe(bytes);
    }
  });

  it("returns the saved object itself, so a journal saved again keeps its bytes and key order", () => {
    for (const saved of [desktopCurrent, { ...runtimeCurrent, laterField: 1 }]) {
      const bytes = JSON.stringify(saved, null, 2);
      const input = JSON.parse(bytes) as unknown;
      const read = "old" in saved ? readDesktopUpdateJournal(input) : readRuntimeUpdateJournal(input);
      expect(read.ok && read.value).toBe(input);
      expect(JSON.stringify(read.ok && read.value, null, 2)).toBe(bytes);
    }
  });

  it("small control records read exactly as the old casts did", () => {
    expect(updaterStartingOf({ id, state: "launched", at: "2026-10-02T10:00:00.000Z" })).toEqual({ id, at: Date.parse("2026-10-02T10:00:00.000Z") });
    expect(updaterStartingOf(null)).toBeNull();
    expect(updaterStartingOf({ id })!.at).toBeNaN();
    expect(updateRequestIs({ id, action: "stop", extra: 1 }, id, "stop")).toBe(true);
    expect(updateRequestIs({ id, action: "restore" }, id, "stop")).toBe(false);
    expect(updateRequestIs([], id, "stop")).toBe(false);
    expect(supervisorPidsOf({ supervisorPid: 612, controllerPid: 1, buildId: "x" })).toEqual([612]);
    expect(supervisorPidsOf("not a status")).toEqual([]);
    expect(readDesktopRecoveryView({ id, state: "armed", attempts: 2, extra: true })).toEqual({ id, state: "armed", attempts: 2 });
    expect(readDesktopRecoveryView({ id, attempts: "2" })).toEqual({ id });
    expect(readDesktopRecoveryView(null)).toBeNull();
  });

  it("a staged release's partial update.json still says when it started; null and non-JSON fall back to the mtime", () => {
    expect(stagedStartedAt({ startedAt: "2026-10-02T10:00:00.000Z" })).toBe("2026-10-02T10:00:00.000Z");
    expect(stagedStartedAt({ version: 1 })).toBe("");
    expect(stagedStartedAt({ startedAt: 5 })).toBe("5");
    expect(stagedStartedAt([])).toBe("");
    expect(stagedStartedAt(null)).toBeNull();
  });
});
