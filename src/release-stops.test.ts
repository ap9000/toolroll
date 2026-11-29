/**
 * The stop-reason inventory (release-stops.ts): every reason `toolroll release` can stop for has one explicit policy,
 * read from the coordinator's own source so a reason written any way (a variable, a cast) can't slip past the type.
 * The supervisor runs again only what the table allows, within the journal's budget (release-supervise.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { RELEASE_LIMITS } from "./release.js";
import { STOP_POLICY, stopPolicy, TIMEOUT_POLICY } from "./release-stops.js";
import { budgetFor, exhausted, HEAL_DEADLINE_MS, HEAL_MAX, HEAL_MAX_TOTAL, nextRun, superviseRelease } from "./release-supervise.js";
import type { ReleaseJournal, ReleaseOutcome } from "./release.js";

const source = readFileSync(join(import.meta.dirname, "release.ts"), "utf8");

describe("every stop has a policy", () => {
  test("each reason release.ts stops with is in the table, and the table names nothing it never stops with", () => {
    const thrown = new Set([...source.matchAll(/\b(?:new Stop|deployStop)\(\s*"([a-z-]+)"/g)].map(match => match[1]!));
    // A Stop made from anything but a literal reason would escape this inventory: none may exist.
    expect([...source.matchAll(/\bnew Stop\(\s*([^"\s)][^,]*),/g)].map(match => match[1])).toEqual(["reason"]);
    expect([...thrown].filter(reason => !Object.hasOwn(STOP_POLICY, reason))).toEqual([]);
    expect(Object.keys(STOP_POLICY).filter(reason => !thrown.has(reason))).toEqual([]);
  });

  test("every waiting limit has a timeout policy, and waiting on a person or the check never runs again by itself", () => {
    expect(Object.keys(TIMEOUT_POLICY).sort()).toEqual(Object.keys(RELEASE_LIMITS).sort());
    expect(stopPolicy("timeout", "approval")).toBe("person");
    expect(stopPolicy("timeout", "check")).toBe("person");
    expect(stopPolicy("timeout", null)).toBe("person");
    expect(stopPolicy("timeout", "ci")).toBe("auto-wait");
  });

  // The security stops of the self-healing plan's invariants, and the irreversible ones: a person, always.
  test.each(["drift", "tree-mismatch", "lease", "merge-unknown", "write-unknown", "conflict", "github-auth", "mixed-runtime", "scope-changed", "approval",
    "release", "check-failed", "ci-failed", "error", "gate-held", "deploy", "deploy-recovery", "link", "something-new"])("%s stops for a person", reason => {
    expect(stopPolicy(reason)).toBe("person");
    expect(nextRun({ ok: false, reason, message: "m", step: "merge", journal: null, file: "f", resume: "r" })).toBeNull();
  });

  test("the transient and clears-with-time stops run again, each with a budget of its own", () => {
    for (const reason of ["network", "checkout-busy", "github-unreadable", "operation-in-flight", "ci-missing", "deploy-busy", "superseding"]) {
      expect(stopPolicy(reason)).not.toBe("person");
      expect(HEAL_MAX[reason]).toBeGreaterThan(0);
    }
  });
});

describe("the journal's budget", () => {
  const journal = (sha: string, heal: ReleaseJournal["heal"] = null) => ({ id: "j1", candidate: { sha, tree: "t" }, heal } as unknown as ReleaseJournal);
  const NOW = new Date("2026-11-29T12:00:00.000Z");

  test("it is kept for the same journal and candidate, and only a new candidate (or journal) starts a new one", () => {
    const kept = { journal: "j1", candidate: "a", since: NOW.toISOString(), deadline: new Date(NOW.getTime() + HEAL_DEADLINE_MS).toISOString(), counts: { network: 3 }, total: 3, last: null };
    expect(budgetFor(journal("a", kept), NOW)).toBe(kept);
    expect(budgetFor(journal("b", kept), NOW)).toMatchObject({ candidate: "b", counts: {}, total: 0 });
    expect(budgetFor({ ...journal("a", kept), id: "j2" } as ReleaseJournal, NOW)).toMatchObject({ journal: "j2", total: 0 });
  });

  test("it ends at its deadline, its total and each reason's own count", () => {
    const fresh = budgetFor(journal("a"), NOW);
    expect(exhausted(fresh, "network", NOW)).toBeNull();
    expect(exhausted(fresh, "network", new Date(NOW.getTime() + HEAL_DEADLINE_MS))).toMatch(/limit/);
    expect(exhausted({ ...fresh, total: HEAL_MAX_TOTAL }, "network", NOW)).toMatch(/already ran itself again/);
    expect(exhausted({ ...fresh, counts: { network: HEAL_MAX["network"]! } }, "network", NOW)).toMatch(/already ran itself again/);
    expect(exhausted(fresh, "drift", NOW)).toMatch(/never run again/);
  });

  test("a published release with Homebrew pending is finished by itself; a failed tap change is a person's", () => {
    const done = (state: "pending" | "failed") => ({ ok: true, file: "f", journal: { step: "homebrew", published: { at: "x" }, homebrew: { state } } } as unknown as ReleaseOutcome);
    expect(nextRun(done("pending"))).toEqual({ key: "homebrew-pending", policy: "auto-wait" });
    expect(nextRun(done("failed"))).toBeNull();
  });
});

describe("the deadline the journal keeps", () => {
  test("no pause runs past it, and one that passed during the pause runs nothing again", async () => {
    let at = Date.parse("2026-11-29T12:00:00.000Z");
    // Ten seconds left on a budget kept in the journal.
    const heal = { journal: "j1", candidate: "a", since: new Date(at - HEAL_DEADLINE_MS + 10_000).toISOString(), deadline: new Date(at + 10_000).toISOString(), counts: {}, total: 0, last: null };
    let disk = { id: "j1", candidate: { sha: "a", tree: "t" }, step: "gate", heal } as unknown as ReleaseJournal;
    const slept: number[] = [];
    let again = 0;
    const stopped: ReleaseOutcome = { ok: false, reason: "network", message: "GitHub didn't answer a read.", step: "gate", journal: disk, file: "f", resume: "r" };
    const outcome = await superviseRelease(stopped, {
      again: async () => { again++; return stopped; }, now: () => new Date(at), sleep: async ms => { slept.push(ms); at += ms + 1; }, say: () => {},
      read: () => structuredClone(disk), write: (_file, journal) => { disk = journal; },
    });
    expect(outcome).toBe(stopped);
    expect(slept).toEqual([10_000]);
    expect(again).toBe(0);
  });
});
