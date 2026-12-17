import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { acquire, finalize } from "./claim.js";
import { codexLimitsPass } from "./codex-limits.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { classifyTerminal } from "./exhaustion.js";
import { fileTaskProposal } from "./proposal.js";
import { askLimits, setLimitAsker } from "./provider-limits.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, type Store } from "./store.js";

let root: string, repo: string, store: Store, token: string;
const t0 = new Date("2026-10-11T12:00:00.000Z");
const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
const reading = (reached: boolean) => ({ provider: "codex" as const, plan: "pro", windows: [{ window: "seven_day", usedPercent: reached ? 100 : 60, windowMinutes: 10_080, resetsAt: at(24 * 60).toISOString(), reached }] });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "plan-used-up-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  store = openStore(join(root, "state.db"));
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "codex", "gpt-5", "test", t0);
  register(store, { name: "builder-1", host: "h", capacity: 4, repos: [repo], now: t0, newToken: () => "tok-builder-1" });
  const added = addApprover(store, "operator", t0);
  if (!added.ok) throw Error("account");
  token = added.token;
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

/** A run of this task that Codex ended by naming a limit, not yet sealed. */
const ended = (role: "builder" | "planner", said = "You've hit your usage limit. Try again later.") => {
  const made = fileTaskProposal(store, { id: "work", title: "Fix checkout", repo, filedVia: "cli", planning: role === "planner" ? "required" : "skip" }, t0);
  if (!made.ok) throw Error(made.message);
  if (role === "builder") {
    propose(store, { taskId: "work", goal: "fix checkout", now: t0 });
    const yes = approve(store, "work", "operator", t0, store.getScope("work")!.digest, token);
    if (!yes.ok) throw Error(JSON.stringify(yes));
  }
  const ref = store.lookupRef("work")!.id;
  if (!acquire(store, ref, "builder-1", { token: "tok-builder-1", now: t0, ttlMs: 60 * 60_000, newLeaseId: () => "lease" }).ok) throw Error("claim");
  const authority = store.routeAuthorityFor(ref, role) ?? store.routeAuthorityFor(ref, role, { provider: "codex", model: "gpt-5" });
  if (!authority?.ok) throw Error("route");
  const runId = store.startRun({ taskRef: ref, leaseId: "lease", runner: "builder-1", role, provider: "codex", model: "gpt-5", branch: "so/work", worktree: "/pool/work", route: authority.stamp, now: t0 });
  store.stampTerminalClass(runId, "subscription", classifyTerminal({ terminal: { failed: true, text: said, code: null }, run: { provider: "codex", authMode: "subscription", version: null } }));
  return { ref, runId };
};
const seal = (role: "builder" | "planner", runId: number) => role === "builder"
  ? finalize(store, "lease", { kind: "failure", runId, taskId: "work", failureClass: "agent-error", message: "limit", worktree: "/pool/work", now: at(1) })
  : finalize(store, "lease", { kind: "plan-failure", runId, taskId: "work", failure: "failure", message: "limit", code: "agent", now: at(1) });

test.each(["builder", "planner"] as const)("a %s cut off by a used-up plan waits for the reset, with no try spent and nobody alerted", role => {
  const { ref, runId } = ended(role);
  store.recordProviderLimits(reading(true), at(1));
  expect(seal(role, runId)).toMatchObject({ ok: true, disposition: "out-of-quota" });
  expect(store.getTask("work")!.state).toBe("queued");
  expect(store.lookupRef("work")).toMatchObject({ strikes: 0, planStrikes: 0 });
  expect(store.openIncidents()).toEqual([]);
  expect(store.listNotifications("pending").filter(one => one.pushClass === "attention")).toEqual([]);
  expect(diagnoseTaskDispatch(store, "work", at(2))).toMatchObject({ code: "provider-quota", summary: expect.stringContaining("gpt-5 is out of weekly quota until") });
  expect(store.activeHolds(ref, at(24 * 60 + 1))).toEqual([]);
});

test.each(["builder", "planner"] as const)("a %s whose plan still has room keeps the ordinary retry, whatever the message said", role => {
  const { runId } = ended(role);
  store.recordProviderLimits(reading(false), at(1));
  expect(seal(role, runId)).toMatchObject({ ok: true, disposition: "backoff", strikes: 1 });
});

test("a limit nobody could confirm waits 30 minutes with no try spent, but not forever", () => {
  const { ref, runId } = ended("builder");
  expect(seal("builder", runId)).toMatchObject({ ok: true, disposition: "out-of-quota" });
  expect(store.lookupRef("work")).toMatchObject({ strikes: 0 });
  expect(store.activeHolds(ref, at(2))).toMatchObject([{ reason: expect.stringContaining("said it reached a usage limit") }]);
  expect(store.activeHolds(ref, at(32))).toEqual([]);

  // Eight in a row is a failure like any other.
  const copy = store.handle.prepare("SELECT * FROM run WHERE id = ?").get(runId)!;
  const columns = Object.keys(copy).filter(name => name !== "id");
  for (let n = 1; n < 8; n++) store.handle.prepare(`INSERT INTO run(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(...columns.map(name => copy[name]!));
  if (!acquire(store, ref, "builder-1", { token: "tok-builder-1", now: at(40), ttlMs: 60 * 60_000, newLeaseId: () => "lease-2" }).ok) throw Error("claim");
  const authority = store.routeAuthorityFor(ref, "builder")!;
  if (!authority.ok) throw Error("route");
  const last = store.startRun({ taskRef: ref, leaseId: "lease-2", runner: "builder-1", role: "builder", provider: "codex", model: "gpt-5", branch: "so/work", worktree: "/pool/work", route: authority.stamp, now: at(40) });
  store.stampTerminalClass(last, "subscription", "transient-throttle");
  expect(finalize(store, "lease-2", { kind: "failure", runId: last, taskId: "work", failureClass: "agent-error", message: "limit", worktree: "/pool/work", now: at(41) }))
    .toMatchObject({ ok: true, disposition: "backoff", strikes: 1 });
});

test("one worker's own quota record, which its next probe also writes, never excuses a failure", () => {
  const { runId } = ended("builder", "The tests failed.");
  store.stampQuota({ runner: "builder-1", provider: "codex", scope: "gpt-5", reason: "probe", resetAt: at(5), authMode: "subscription" }, t0);
  expect(seal("builder", runId)).toMatchObject({ ok: true, strikes: 1 });
});

test("only Codex's own failure naming a limit asks for a reading", () => {
  const classed = (provider: string, text: string, failed = true) => classifyTerminal({ terminal: { failed, text, code: null }, run: { provider, authMode: "subscription", version: null } });
  expect(classed("codex", "You've hit your usage limit. Try again later.")).toBe("transient-throttle");
  expect(classed("codex", "The tests failed.")).toBe("not-exhausted");
  expect(classed("codex", "You've hit your usage limit.", false)).toBe("unknown");
  // Claude's ending can be the agent's own last message.
  expect(classed("claude", "I fixed the rate limit test")).toBe("not-exhausted");
});

test("Codex is asked although the run that just ended is still open, and never while another one runs", async () => {
  const { ref, runId } = ended("builder");
  const started = new Date().toISOString();
  store.handle.prepare("UPDATE run SET started_at = ? WHERE id = ?").run(started, runId);
  let asked = 0;
  const read = async () => { asked += 1; return reading(true); };
  const done = setLimitAsker(async (_provider, endedRun) => { await codexLimitsPass(store, { signedIn: async () => true, read, endedRun }); });
  try {
    await askLimits("codex", runId);
    expect(asked).toBe(1);
    expect(store.providerLimits()).toMatchObject([{ provider: "codex", reached: true }]);
    store.handle.prepare("INSERT INTO run(task_ref,role,provider,lease_id,runner,branch,worktree,started_at) VALUES(?,'builder','codex','other','builder-1','b','/w',?)").run(ref, started);
    await askLimits("codex", runId);
    expect(asked).toBe(1);
  } finally { done(); }
});
