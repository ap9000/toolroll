/** Finish green results automatically (auto-finish.ts): in Fast mode, a Ready result with passing checks, an automatic
 * review that finished with no HIGH, and nothing only a person checks is finished as `task accept --finish` would, recorded as finished automatically,
 * and dispatch wakes. Everything a person's yes is needed for still waits for one. A throwaway store. */
import { changeCheckoutOnWrite, endedCheckout } from "../test/ended-checkout.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifyApproverByPassword } from "./principal.js";
import { mintCoordinator } from "./coordinator.js";
import { assignmentOf, claimAssignment, checkAssignment, checkAssignmentAsOperator, acceptAndCompleteAsOperator, finishAutomatically } from "./assignment.js";
import { AUTO_FINISH_ACTION, autoFinishApplies, autoFinishSetting, finishGreenResults, setAutoFinish } from "./auto-finish.js";
import { register } from "./runner.js";
import { reviewBeatPass } from "./operate.js";
import * as assignment from "./assignment.js";
import { setOwnerMode } from "./owner-mode.js";
import { AUTO_FINISH_ACTOR, COMPLETION_ACTION, COMPLETION_AUTOMATIC } from "./result-completion.js";
import { assignmentStatusFacts, taskStatusOf } from "./task-status.js";
import { storeEvidence } from "./evidence.js";
import { CHECKS_FINISHED, CHECKS_REQUESTED, FOLLOW_UP_LOG, FOLLOW_UP_RECEIPT } from "./result-follow-ups.js";
import { greenBuild, greenWorld, NOW, REPO, type GreenWorld } from "../test/green-result-world.js";
import { SWEEP_FALLBACK_MS } from "./sweep-gate.js";
import { isVerificationReceipt } from "./verification-evidence.js";

let world: GreenWorld;
beforeEach(() => { world = greenWorld("so-auto-finish-"); });
afterEach(() => world.close());

const access = () => ({ principal: "operator" as const, repos: [REPO] });
const snapshot = (id: string) => assignmentOf(world.store, id, NOW, access(), world.root)!;
const completions = () => world.store.handle.prepare("SELECT task_id, actor, detail FROM action_ledger WHERE action = ? ORDER BY id").all(COMPLETION_ACTION)
  .map(row => ({ task: String(row["task_id"]), actor: String(row["actor"]), detail: row["detail"] }));
const pass = () => finishGreenResults(world.store, NOW, [REPO], world.root);

function removeReceipt(run: number): () => void {
  const { store, root } = world;
  const file = join(root, store.artifactsFor(run).find(isVerificationReceipt)!.key);
  const bytes = readFileSync(file);
  unlinkSync(file);
  return () => writeFileSync(file, bytes);
}

test.each(["coordinator", "person", "accept", "automatic"])("a checkout left by a dead process does not block completion by %s", door => {
  const { store, root, dir, password } = world;
  const runId = greenBuild(world, "t1");
  endedCheckout(store, runId, dir);
  const receiptDigest = snapshot("t1").receipt!.digest;
  const auth = verifyApproverByPassword(store, "alex", password, [REPO]);
  if (!auth.ok) throw Error("sign in");
  if (door === "coordinator") {
    const lead = mintCoordinator(store, { name: "lead", repos: [REPO], by: "alex", now: NOW });
    if (!lead.ok) throw Error("coordinator");
    const owner = { kind: "coordinator" as const, id: lead.cid, label: "lead" };
    const claimed = claimAssignment(store, "t1", owner, NOW, root);
    expect.soft(claimed).toMatchObject({ ok: true, assignment: { state: "ready-to-check" } });
    expect(checkAssignment(store, "t1", receiptDigest, owner, NOW, root)).toMatchObject({ ok: true });
  } else if (door === "person") {
    expect(checkAssignmentAsOperator(store, "t1", receiptDigest, auth.who, NOW, root)).toMatchObject({ ok: true });
  } else if (door === "accept") {
    expect(acceptAndCompleteAsOperator(store, "t1", { runId, receiptDigest, note: null }, auth.who, NOW, root)).toMatchObject({ ok: true });
  } else expect(finishAutomatically(store, "t1", receiptDigest, NOW, root)).toMatchObject({ ok: true });
  expect(snapshot("t1").state).toBe("complete");
});

describe("the setting", () => {
  test("no row is on, only in Fast mode; off is recorded; an unreadable row is off", () => {
    expect(autoFinishSetting(world.store, REPO)).toMatchObject({ on: true, explicit: false });
    expect(autoFinishApplies(world.store, REPO, NOW)).toBe(true);
    setAutoFinish(world.store, REPO, false, "alex", NOW);
    expect(autoFinishApplies(world.store, REPO, NOW)).toBe(false);
    setAutoFinish(world.store, REPO, true, "alex", NOW);
    expect(autoFinishApplies(world.store, REPO, NOW)).toBe(true);
    world.store.recordAction({ at: NOW.toISOString(), actor: "alex", repo: REPO, taskId: null, runId: null, action: AUTO_FINISH_ACTION, outcome: "maybe", source: "policy" });
    expect(autoFinishApplies(world.store, REPO, NOW)).toBe(false);
  });

  test("Secure mode never finishes anything automatically", () => {
    setOwnerMode(world.store, "secure", "alex", NOW);
    expect(autoFinishApplies(world.store, REPO, NOW)).toBe(false);
    greenBuild(world, "t1");
    expect(pass().finished).toEqual([]);
    expect(snapshot("t1").state).toBe("ready-to-check");
  });
});

test("a changing checkout waits for the next review beat", async () => {
  const { store, dir, root } = world;
  const { token } = register(store, { name: "r", host: "test", repos: [REPO], now: NOW });
  const run = greenBuild(world, "t1");
  endedCheckout(store, run, dir);
  const beat = () => reviewBeatPass(store, { runner: "r", token, repos: [REPO], clock: () => NOW, evidenceRoot: root }, () => {});
  const restore = changeCheckoutOnWrite(store, run, dir);
  try { expect(await beat()).toEqual([]); }
  finally { restore(); }
  expect(await beat()).toEqual(["t1"]);
});

test("a busy second completion keeps the first task in the beat report", async () => {
  const { store, root } = world;
  const { token } = register(store, { name: "r", host: "test", repos: [REPO], now: new Date() });
  greenBuild(world, "t1");
  greenBuild(world, "t2");
  const finish = assignment.finishAutomatically;
  const spy = vi.spyOn(assignment, "finishAutomatically").mockImplementationOnce(finish)
    .mockImplementationOnce(() => { throw Object.assign(Error("busy"), { errcode: 5 }); });
  const beat = () => reviewBeatPass(store, { runner: "r", token, repos: [REPO], clock: () => NOW, evidenceRoot: root }, () => {});
  try {
    expect(await beat()).toEqual(["t1"]);
    expect(await beat()).toEqual(["t2"]);
  } finally { spy.mockRestore(); }
});

test("two green results finish automatically, recorded as such, and dispatch wakes", () => {
  greenBuild(world, "t1");
  greenBuild(world, "t2");
  expect(snapshot("t1").state).toBe("ready-to-check");
  const wake = world.store.wakeSeq();
  const report = pass();
  expect(report.finished.sort()).toEqual(["t1", "t2"]);
  expect(world.store.wakeSeq()).toBeGreaterThan(wake);
  expect(completions()).toEqual([
    { task: "t1", actor: AUTO_FINISH_ACTOR, detail: COMPLETION_AUTOMATIC },
    { task: "t2", actor: AUTO_FINISH_ACTOR, detail: COMPLETION_AUTOMATIC },
  ]);
  const done = snapshot("t1");
  expect(done.state).toBe("complete");
  expect(done.completion).toMatchObject({ actor: AUTO_FINISH_ACTOR, automatic: true });
  expect(done.completion?.person).toBeUndefined();
  expect(taskStatusOf(assignmentStatusFacts(done)).sentence).toBe("Finished automatically. Its checks passed.");
  // A second pass finishes nothing twice.
  expect(pass().finished).toEqual([]);
  expect(completions()).toHaveLength(2);
});

test.each(["review", "run"])("an unreadable %s is skipped once in the audit log and can finish after repair", kind => {
  greenBuild(world, "t1");
  const run = greenBuild(world, "t2");
  greenBuild(world, "t3");
  const { store, root } = world;
  const change = (bad: boolean) => {
    if (kind === "review") store.handle.prepare("UPDATE build_review SET findings_json = ? WHERE run = ?")
      .run(JSON.stringify({ version: 1, findings: bad ? [null] : [] }), run);
    else store.handle.prepare("UPDATE run SET tokens_in = ? WHERE id = ?").run(bad ? 9223372036854775807n : 12, run);
  };
  change(true);
  const report = pass();
  expect(report.finished).toEqual(["t1", "t3"]);
  expect(report.kept).toEqual([{ taskId: "t2", why: expect.any(String) }]);
  const skipped = () => store.actionLedger({ repos: [REPO], taskId: "t2", outcome: "skipped" });
  expect(skipped()).toMatchObject([{ actor: AUTO_FINISH_ACTOR, runId: run, detail: report.kept[0]!.why }]);
  // The completions woke the worker. After that cycle it sleeps until a wake or the fallback.
  expect(pass().kept).toEqual(report.kept);
  expect(pass()).toEqual({ finished: [], kept: [] });
  expect(skipped()).toHaveLength(1);
  change(false);
  expect(finishGreenResults(store, new Date(NOW.getTime() + SWEEP_FALLBACK_MS), [REPO], root).finished).toEqual(["t2"]);
  expect(completions().map(one => one.task)).toEqual(["t1", "t3", "t2"]);
});

test("a failed completion transaction is never reported as a skipped read", () => {
  const { store } = world;
  greenBuild(world, "t1");
  vi.spyOn(store, "transact").mockImplementationOnce(() => { throw new Error("write failed"); });
  expect(pass).toThrow("write failed");
  expect(store.actionLedger({ repos: [REPO], taskId: "t1", outcome: "skipped" })).toEqual([]);
  expect(pass().finished).toEqual(["t1"]);
});

test("an unreadable run on a full page cannot starve the next page before expiry", () => {
  const { store, root } = world;
  const bad = greenBuild(world, "broken");
  store.handle.prepare("UPDATE run SET tokens_in = ? WHERE id = ?").run(9223372036854775807n, bad);
  // Fill out the first page with tasks that are no longer done.
  for (let i = 1; i < 50; i++) {
    const id = "filler-" + i;
    store.createTask({ id, title: id }, NOW);
    const taskRef = store.refFor("built-in", id).id;
    store.placeTask(taskRef, REPO);
    const run = store.startRun({ taskRef, runner: "r", leaseId: id, branch: id, worktree: "/pool/" + id,
      route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: NOW });
    store.finishRun(run, { outcome: "built", now: NOW });
  }
  greenBuild(world, "last");
  const end = NOW.getTime() + 7 * 86_400_000;
  expect(finishGreenResults(store, new Date(end - 2), [REPO], root).kept.map(row => row.taskId)).toEqual(["broken"]);
  expect(finishGreenResults(store, new Date(end - 1), [REPO], root)).toEqual({ finished: ["last"], kept: [] });
});

test("a later unreadable run does not cancel a same-pass recheck of an earlier refusal", () => {
  const first = greenBuild(world, "t1");
  greenBuild(world, "t2");
  const bad = greenBuild(world, "t3");
  const { store, root } = world;
  const restore = removeReceipt(first);
  store.handle.prepare("UPDATE run SET tokens_in = ? WHERE id = ?").run(9223372036854775807n, bad);
  const stop = store.onCommit(() => {
    if (completions()[0]?.task !== "t2") return;
    stop();
    restore();
  });
  const report = finishGreenResults(store, new Date(NOW.getTime() + 7 * 86_400_000 - 1), [REPO], root);
  expect(report.finished).toEqual(["t2", "t1"]);
  expect(report.kept.map(one => one.taskId)).toEqual(["t3"]);
});

test.each(["pending", "not-reviewed"])("a %s review turning green during the page is seen before the cutoff", state => {
  const first = greenBuild(world, "t1");
  const second = greenBuild(world, "t2");
  const { store, root } = world;
  store.handle.prepare("UPDATE build_review SET state = ?, findings_json = NULL WHERE run IN (?, ?)").run(state, first, second);
  const artifacts = store.artifactsFor.bind(store);
  const read = vi.spyOn(store, "artifactsFor").mockImplementation(run => {
    if (run === second) {
      read.mockRestore();
      // Independent writer, after the first projection and the page's batched review read. No local write or wake.
      const other = new DatabaseSync(world.db);
      try {
        other.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ? WHERE run IN (?, ?)")
          .run(JSON.stringify({ version: 1, findings: [] }), first, second);
      } finally { other.close(); }
    }
    return artifacts(run);
  });
  const lastChance = new Date(NOW.getTime() + 7 * 86_400_000 - 1);
  const report = finishGreenResults(store, lastChance, [REPO], root);
  expect(report.finished.sort()).toEqual(["t1", "t2"]);
  expect(report.kept).toEqual([]);
  expect(completions()).toHaveLength(2);
});

test("a receipt restored when the first result finishes is read in the same pass before it expires", () => {
  greenBuild(world, "t1");
  const run = greenBuild(world, "t2");
  const { store, root } = world;
  const restore = removeReceipt(run);
  const stop = store.onCommit(() => {
    if (completions()[0]?.task !== "t1") return;
    stop();
    restore();
  });
  const lastChance = new Date(NOW.getTime() + 7 * 86_400_000 - 1);
  expect(finishGreenResults(store, lastChance, [REPO], root)).toEqual({ finished: ["t1", "t2"], kept: [] });
});

test("an older build with a queued revision never projects the whole assignment", () => {
  const run = greenBuild(world, "parent");
  const { store, root } = world;
  const brief = storeEvidence(store, root, run, "revision-brief", "brief.txt", Buffer.from("Revise"), "revision", NOW);
  store.createTask({ id: "child", title: "Revise" }, NOW);
  const child = store.refFor("built-in", "child").id;
  store.placeTask(child, REPO, {}, NOW);
  store.handle.prepare("UPDATE task_ref SET revision_of = 'parent', revision_brief_artifact = ? WHERE id = ?").run(brief, child);
  expect(store.taskFamilyOf("parent", [REPO], false)?.current.id).toBe("child");
  const artifacts = vi.spyOn(store, "artifactsFor");
  expect(pass()).toEqual({ finished: [], kept: [] });
  expect(artifacts).not.toHaveBeenCalled();
});

test("a missing check needs no writer lock, and restoring it is seen on the fallback pass", () => {
  const run = greenBuild(world, "t1");
  const { store, root } = world;
  const restore = removeReceipt(run);
  const writes = vi.spyOn(store, "transact");
  expect(pass().kept.map(one => one.taskId)).toEqual(["t1"]);
  expect(writes).not.toHaveBeenCalled();
  restore();
  expect(pass().finished).toEqual([]);
  expect(finishGreenResults(store, new Date(NOW.getTime() + SWEEP_FALLBACK_MS), [REPO], root).finished).toEqual(["t1"]);
});

test.each(["during the pass", "after a wake"])("a review pending at the write only permits completion once green %s", when => {
  const run = greenBuild(world, "t1");
  const { store } = world;
  const restore = (db: DatabaseSync | typeof store.handle) => db.prepare("UPDATE build_review SET state = 'reviewed', findings_json = ?, finished_at = ? WHERE run = ?")
    .run(JSON.stringify({ version: 1, findings: [] }), NOW.toISOString(), run);
  const transact = store.transact.bind(store);
  vi.spyOn(store, "transact").mockImplementationOnce(work => {
    // Another connection can commit within this turn without invalidating the page's in-process read cache.
    const other = new DatabaseSync(world.db);
    try {
      other.prepare("UPDATE build_review SET state = 'pending', findings_json = NULL, finished_at = NULL WHERE run = ?").run(run);
      const result = transact(work);
      expect(completions()).toEqual([]);
      if (when === "during the pass") restore(other);
      return result;
    } finally { other.close(); }
  });
  if (when === "during the pass") {
    expect(pass()).toEqual({ finished: ["t1"], kept: [] });
    expect(completions()).toHaveLength(1);
    return;
  }
  expect(pass().finished).toEqual([]);
  expect(completions()).toEqual([]);
  restore(store.handle);
  store.bumpWake();
  expect(pass().finished).toEqual(["t1"]);
});

describe("what stays for a person", () => {
  const MANUAL = 'criterion "c2" requires manual-review evidence — an operator must accept it before this can verify';
  const rows: Array<{ name: string; arrange: (run: number) => void; build?: { exit?: number; touches?: string[]; review?: boolean }; still?: string[] }> = [
    { name: "a failed check", arrange: () => {}, build: { exit: 1 } },
    { name: "no automatic review", arrange: () => {}, build: { review: false } },
    { name: "a review still pending", arrange: run => world.store.handle.prepare("UPDATE build_review SET state = 'pending', findings_json = NULL, finished_at = NULL WHERE run = ?").run(run), still: ["checking"] },
    { name: "a review that did not finish", arrange: run => world.store.handle.prepare("UPDATE build_review SET state = 'not-reviewed', findings_json = NULL, reason = 'The reviewer stopped.' WHERE run = ?").run(run) },
    { name: "an unresolved HIGH finding", arrange: run => world.store.handle.prepare("UPDATE build_review SET findings_json = ? WHERE run = ?")
      .run(JSON.stringify({ version: 1, findings: [{ severity: "HIGH", file: "src/a.ts", line: 1, scenario: "The change drops saved work." }] }), run) },
    { name: "manual-only criteria", arrange: run => world.store.saveProofVerdict(run, "short", [MANUAL], NOW, [
      { id: "c1", statement: "it works", requiredEvidence: ["check"], state: "pass", detail: [], answered: [{ kind: "check", ref: "true" }], review: null },
      { id: "c2", statement: "Reads well on a phone", requiredEvidence: ["manual-review"], state: "manual-review", detail: [MANUAL], answered: [], review: null }] as never, "short") },
    { name: "manual-only criteria while the review still owes its judgement", arrange: run => world.store.saveProofVerdict(run, "short", ["The saved evidence is awaiting independent goal assessment."], NOW, [
      { id: "c1", statement: "it works", requiredEvidence: ["check"], state: "pass", detail: [], answered: [{ kind: "check", ref: "true" }], review: null },
      { id: "c2", statement: "Reads well on a phone", requiredEvidence: ["manual-review"], state: "manual-review", detail: [MANUAL], answered: [], review: null }] as never, "short") },
    { name: "an unresolved requirement", arrange: run => world.store.saveProofVerdict(run, "short", ["no proof for c2"], NOW, [
      { id: "c1", statement: "it works", requiredEvidence: ["check"], state: "pass", detail: [], answered: [{ kind: "check", ref: "true" }], review: null },
      { id: "c2", statement: "Reads well on a phone", requiredEvidence: ["screenshot"], state: "missing", detail: ["no proof for c2"], answered: [], review: null }] as never, "short") },
    { name: "protected work (a machine is never the second person)", arrange: () => world.store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/"] }, "alex", NOW) },
    { name: "a fast start (a person accepts it)", arrange: () => world.store.handle.prepare("UPDATE task_ref SET fast_start_at = ? WHERE external_id = ?").run(NOW.toISOString(), "t1") },
    { name: "the setting off", arrange: () => setAutoFinish(world.store, REPO, false, "alex", NOW) },
  ];
  test.each(rows)("$name", ({ arrange, build, still }) => {
    const run = greenBuild(world, "t1", build ?? {});
    arrange(run);
    expect(pass().finished).toEqual([]);
    expect(completions()).toEqual([]);
    // A pending review shows as still checking: not Ready, and not finished.
    expect(still ?? ["ready-to-check", "needs-decision"]).toContain(snapshot("t1").state);
  });
});

// Review finding: the worker chose the project while Fast and on, then the mode or the setting changed before the
// completion. finishAutomatically reads both again in its own transaction and refuses.
describe("a change after the worker chose the project", () => {
  const changes: Array<{ name: string; change: () => void }> = [
    { name: "a switch to Secure mode", change: () => { setOwnerMode(world.store, "secure", "alex", NOW); } },
    { name: "the setting turned off", change: () => { setAutoFinish(world.store, REPO, false, "alex", NOW); } },
  ];
  test.each(changes)("$name refuses the stale finish", ({ change }) => {
    greenBuild(world, "t1");
    const read = snapshot("t1");
    expect(autoFinishApplies(world.store, REPO, NOW)).toBe(true);
    change();
    const done = finishAutomatically(world.store, read.rootId, read.receipt!.digest, NOW, world.root);
    expect(done).toMatchObject({ ok: false, reason: "off" });
    expect(completions()).toEqual([]);
    expect(snapshot("t1").state).toBe("ready-to-check");
  });
});

// Review finding: checks that ran again and failed after an automatic finish are said, never "Its checks passed".
describe("checks that failed after an automatic finish", () => {
  const failed = { status: "failed" as const, exitCode: 1, head: null };
  const merged = { state: "merged" as const, number: 7, url: null, ci: null, error: null };
  test.each([
    { name: "no pull request", pullRequest: null, sentence: "Finished automatically. Its checks failed when they ran again." },
    { name: "a merged pull request", pullRequest: merged, sentence: "Finished automatically. Pull request #7 merged. Its checks failed when they ran again." },
  ])("$name", ({ pullRequest, sentence }) => {
    const status = taskStatusOf({ stage: "complete", automatic: true, completedBy: null, checks: failed, pullRequest });
    expect(status.headline).toBe("Complete");
    expect(status.sentence).toBe(sentence);
    expect(status.sentence).not.toContain("passed");
  });

  test("a green world result whose check is recorded failed after it finished", () => {
    const run = greenBuild(world, "t1");
    expect(pass().finished).toEqual(["t1"]);
    // Run checks again after it finished, and they failed: the evidence and ledger lines result-follow-ups.ts writes.
    const later = new Date(NOW.getTime() + 60_000);
    const { store, root } = world;
    storeEvidence(store, root, run, "structured-output", "follow-up-check-1.log", Buffer.from("1 failed\n"), FOLLOW_UP_LOG, later, { captureStatus: "ok" });
    storeEvidence(store, root, run, "structured-output", "follow-up-check-1.json", Buffer.from("{}"), FOLLOW_UP_RECEIPT, later, { captureStatus: "ok" });
    const head = snapshot("t1").receipt!.head;
    const request = store.recordAction({ at: later.toISOString(), actor: "cli", repo: REPO, taskId: "t1", runId: run, action: CHECKS_REQUESTED, outcome: "full", source: "work", detail: `${head} · person · ${store.liveVerifyCommand(REPO)!.digest}` });
    store.recordAction({ at: later.toISOString(), actor: "system", repo: REPO, taskId: "t1", runId: run, action: CHECKS_FINISHED, outcome: `${request}:failed`, source: "work", detail: "exit 1" });
    const done = assignmentOf(store, "t1", later, access(), root)!;
    expect(done.state).toBe("complete");
    const sentence = taskStatusOf(assignmentStatusFacts(done)).sentence;
    expect(sentence).toContain("Its checks failed when they ran again.");
    expect(sentence).not.toContain("passed");
  });
});
